use std::{future::Future, io, sync::Arc};

use axum::{
    body::{Bytes, to_bytes},
    http::{HeaderMap, HeaderName, HeaderValue, Method, Uri, header},
    response::Response,
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use sqlx::SqlitePool;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};

use crate::{
    dav::{PASSWORD, USERNAME},
    provider::{HOST, HttpRequest, Peer},
    support::{App, User, fixture_secrets},
};

pub const CAL: &str = "urn:ietf:params:xml:ns:caldav";
pub const CARD: &str = "urn:ietf:params:xml:ns:carddav";
pub const CS: &str = "http://calendarserver.org/ns/";
pub const NC: &str = "http://nextcloud.com/ns";
pub const ALL_SCOPES: [&str; 7] = [
    "calendar.read",
    "calendar.write",
    "contacts.read",
    "contacts.write",
    "mail.read",
    "mail.send",
    "mail.write",
];

pub fn basic(user: &str, password: &str) -> String {
    format!("Basic {}", STANDARD.encode(format!("{user}:{password}")))
}

pub fn authorized(request: &HttpRequest) -> bool {
    request
        .headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        == Some(&basic(USERNAME, PASSWORD))
}

pub fn xml_with_ns(namespace: &str, rows: impl IntoIterator<Item = String>) -> Response {
    use axum::{http::StatusCode, response::IntoResponse};
    let rows: String = rows.into_iter().collect();
    (StatusCode::MULTI_STATUS,[(header::CONTENT_TYPE,"application/xml")],
        format!(r#"<d:multistatus xmlns:d="DAV:" xmlns:c="{CAL}" xmlns:a="{CARD}" {namespace}>{rows}</d:multistatus>"#)).into_response()
}

pub fn escape(raw: &str) -> String {
    quick_xml::escape::escape(raw).into_owned()
}

pub fn tls_origin(peer: &Peer) -> String {
    format!("https://{HOST}:{}", peer.port)
}

/// Insert a login into the disposable mailbox using the same scope as db::accounts.
pub async fn seed_account(
    app: &App,
    user: &User,
    kind: &str,
    url: &str,
    parent: Option<i64>,
) -> i64 {
    app.get("/api/calendars", Some(user), 200).await;
    let db = app.db(Some(user)).await;
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await.unwrap();
    let id: i64 = sqlx::query_scalar(
        "INSERT INTO accounts(type,label,url,parent_id,username) VALUES (?,?,?,?,?) RETURNING id",
    )
    .bind(kind)
    .bind(kind)
    .bind(url)
    .bind(parent)
    .bind(USERNAME)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    let login = serde_json::to_vec(&json!({"username":USERNAME,"password":PASSWORD})).unwrap();
    let sealed = fixture_secrets::seal(
        app.path(),
        user.id.parse().unwrap(),
        &format!("account:{id}"),
        &login,
    )
    .unwrap();
    sqlx::query("UPDATE accounts SET secret=? WHERE id=?")
        .bind(sealed)
        .bind(id)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    id
}

pub async fn register(app: &App, user: &User, kind: &str, url: &str) -> i64 {
    seed_account(app, user, kind, url, None).await
}

pub async fn seed_collection(db: &SqlitePool, service: i64, url: &str, writable: bool) -> i64 {
    sqlx::query_scalar(
        "INSERT INTO collections(account_id,kind,url,name,writable,generation)
        SELECT ?1,CASE type WHEN 'caldav' THEN 'calendar' WHEN 'carddav' THEN 'address_book' END,?2,'Fixture',?3,0 FROM accounts WHERE id=?1 RETURNING id",
    )
    .bind(service)
    .bind(url)
    .bind(writable)
    .fetch_one(db)
    .await
    .unwrap()
}

pub fn changed(value: &Value, patch: Value) -> Value {
    let mut result = value.clone();
    result
        .as_object_mut()
        .unwrap()
        .extend(patch.as_object().unwrap().clone());
    result
}

pub async fn tls_http<F>(handle: impl Fn(HttpRequest) -> F + Send + Sync + 'static) -> Peer
where
    F: Future<Output = Option<Response>> + Send + 'static,
{
    let handler = Arc::new(handle);
    Peer::tls(move |stream| {
        let handler = handler.clone();
        async move {
            if let Err(error) = handle_connection(stream, handler.as_ref()).await {
                assert!(matches!(
                    error.kind(),
                    io::ErrorKind::BrokenPipe
                        | io::ErrorKind::ConnectionReset
                        | io::ErrorKind::UnexpectedEof
                ));
            }
        }
    })
    .await
}

async fn handle_connection<F>(
    stream: impl AsyncRead + AsyncWrite + Unpin,
    handle: &(impl Fn(HttpRequest) -> F + Sync),
) -> io::Result<()>
where
    F: Future<Output = Option<Response>>,
{
    let mut io = BufReader::new(stream);
    let mut line = String::new();
    if io.read_line(&mut line).await? == 0 {
        return Ok(());
    }
    let mut request = line.split_whitespace();
    let method = request.next().unwrap().parse::<Method>().unwrap();
    let uri = request.next().unwrap().parse::<Uri>().unwrap();
    assert_eq!(request.next(), Some("HTTP/1.1"));
    let head = method == Method::HEAD;
    let mut headers = HeaderMap::new();
    loop {
        line.clear();
        assert_ne!(io.read_line(&mut line).await?, 0);
        if line == "\r\n" {
            break;
        }
        let (name, value) = line.split_once(':').unwrap();
        headers.append(
            HeaderName::from_bytes(name.as_bytes()).unwrap(),
            HeaderValue::from_str(value.trim()).unwrap(),
        );
    }
    let length = headers.get(header::CONTENT_LENGTH).map_or(0, |length| {
        length.to_str().unwrap().parse::<usize>().unwrap()
    });
    assert!(length <= 4 * 1024 * 1024, "oversized test provider request");
    let mut body = vec![0; length];
    io.read_exact(&mut body).await?;
    let Some(reply) = handle(HttpRequest {
        method,
        uri,
        headers,
        body: Bytes::from(body),
    })
    .await
    else {
        return Ok(());
    };
    let (parts, body) = reply.into_parts();
    let body = to_bytes(body, 6 * 1024 * 1024).await.unwrap();
    let mut wire = format!("HTTP/1.1 {}\r\nConnection: close\r\n", parts.status);
    if !parts.headers.contains_key(header::CONTENT_LENGTH) {
        wire.push_str(&format!("Content-Length: {}\r\n", body.len()));
    }
    for (name, value) in &parts.headers {
        wire.push_str(&format!("{name}: {}\r\n", value.to_str().unwrap()));
    }
    wire.push_str("\r\n");
    io.write_all(wire.as_bytes()).await?;
    if !head {
        io.write_all(&body).await?;
    }
    io.shutdown().await
}

pub async fn seed_object(db: &SqlitePool, collection: i64, url: &str, tag: &str, raw: &str) -> i64 {
    sqlx::query_scalar(
        "INSERT INTO items(collection_id,url,etag,raw,summary,search_text,generation)
        VALUES(?,?,?,?,'{}','',0) RETURNING id",
    )
    .bind(collection)
    .bind(url)
    .bind(tag)
    .bind(raw)
    .fetch_one(db)
    .await
    .unwrap()
}

#[derive(Debug)]
pub struct Xml {
    pub ns: String,
    pub name: String,
    pub text: String,
    pub children: Vec<Xml>,
    pub attrs: std::collections::BTreeMap<String, String>,
}

impl Xml {
    pub fn is(&self, ns: &str, name: &str) -> bool {
        self.ns == ns && self.name == name
    }

    pub fn child(&self, ns: &str, name: &str) -> &Self {
        self.children
            .iter()
            .find(|node| node.is(ns, name))
            .unwrap_or_else(|| panic!("missing {{{ns}}}{name} under {self:?}"))
    }
}

pub fn parse_xml(body: &[u8]) -> Xml {
    use quick_xml::{events::Event, name::ResolveResult};
    let mut reader = quick_xml::NsReader::from_reader(body);
    let mut nodes = Vec::<Xml>::new();
    let mut result = None;
    loop {
        let (ns, event) = reader.read_resolved_event().unwrap();
        let node = |ns, start: quick_xml::events::BytesStart<'_>| Xml {
            ns: match ns {
                ResolveResult::Bound(ns) => ns.0.to_owned(),
                ResolveResult::Unbound => String::new(),
                ResolveResult::Unknown(_) => panic!("unknown prefix"),
            },
            name: start.local_name().as_ref().to_owned(),
            text: String::new(),
            children: Vec::new(),
            attrs: start
                .attributes()
                .map(|attribute| {
                    let attribute = attribute.unwrap();
                    (
                        attribute.key.as_ref().to_owned(),
                        attribute
                            .normalized_value(quick_xml::XmlVersion::Implicit1_0)
                            .unwrap()
                            .into_owned(),
                    )
                })
                .collect(),
        };
        let add = |nodes: &mut Vec<Xml>, result: &mut Option<Xml>, node| {
            if let Some(parent) = nodes.last_mut() {
                parent.children.push(node);
            } else {
                assert!(result.replace(node).is_none());
            }
        };
        match event {
            Event::Start(start) => nodes.push(node(ns, start)),
            Event::Empty(start) => add(&mut nodes, &mut result, node(ns, start)),
            Event::End(_) => {
                let finished = nodes.pop().unwrap();
                add(&mut nodes, &mut result, finished);
            }
            Event::Text(text) => {
                if let Some(active) = nodes.last_mut() {
                    active
                        .text
                        .push_str(&text.xml_content(quick_xml::XmlVersion::Implicit1_0));
                }
            }
            Event::GeneralRef(entity) => {
                let active = nodes.last_mut().unwrap();
                if let Some(ch) = entity.resolve_char_ref().unwrap() {
                    active.text.push(ch);
                } else {
                    active
                        .text
                        .push_str(quick_xml::escape::resolve_xml_entity(entity.as_ref()).unwrap());
                }
            }
            Event::Eof => break,
            Event::Decl(_) => {}
            other => panic!("unexpected fixture XML {other:?}"),
        }
    }
    assert!(nodes.is_empty());
    result.unwrap()
}
