use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    http::{StatusCode, header},
    response::IntoResponse,
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
    time::timeout,
};

use super::{
    PASSWORD,
    provider::{HttpRequest, Peer, ca_file},
};

type Events = Arc<Mutex<BTreeMap<String, Vec<&'static str>>>>;

fn record(events: &Events, email: &str, service: &'static str) -> bool {
    let name = email
        .strip_suffix("@example.test")
        .expect("synthetic preset identity");
    events
        .lock()
        .unwrap()
        .entry(name.into())
        .or_default()
        .push(service);
    name != format!("{service}-reject")
}

async fn imap(events: Events) -> Peer {
    Peer::tls(move |stream| {
        let events = events.clone();
        async move {
            let mut io = BufReader::new(stream);
            io.write_all(b"* OK fixture ready\r\n").await.unwrap();
            let mut line = String::new();
            while matches!(io.read_line(&mut line).await,Ok(n) if n>0) {
                let (tag, command) = line.trim_end().split_once(' ').unwrap();
                let completion = if let Some(credentials) = command.strip_prefix("LOGIN \"") {
                    let (email, password) = credentials
                        .strip_suffix('"')
                        .unwrap()
                        .split_once("\" \"")
                        .unwrap();
                    assert_eq!(password, PASSWORD);
                    if record(&events, email, "imap") {
                        "OK login"
                    } else {
                        "NO synthetic login detail"
                    }
                } else {
                    assert_eq!(command, "EXAMINE \"INBOX\"");
                    io.write_all(b"* OK [UIDVALIDITY 1] fixture validity\r\n")
                        .await
                        .unwrap();
                    "OK [READ-ONLY] opened"
                };
                io.write_all(format!("{tag} {completion}\r\n").as_bytes())
                    .await
                    .unwrap();
                line.clear();
            }
        }
    })
    .await
}

async fn smtp(events: Events) -> Peer {
    Peer::tls(move |stream| {
        let events = events.clone();
        async move {
            let mut io = BufReader::new(stream);
            io.write_all(b"220 fixture ready\r\n").await.unwrap();
            let mut line = String::new();
            while matches!(io.read_line(&mut line).await,Ok(n) if n>0) {
                match line.trim_end() {
                    "EHLO postroom.local" => io
                        .write_all(b"250-fixture\r\n250 AUTH PLAIN\r\n")
                        .await
                        .unwrap(),
                    "QUIT" => {
                        io.write_all(b"221 bye\r\n").await.unwrap();
                        break;
                    }
                    auth => {
                        let encoded = auth
                            .strip_prefix("AUTH PLAIN ")
                            .expect("preset verification only performs SMTP login");
                        let credentials = STANDARD.decode(encoded).unwrap();
                        let credentials = std::str::from_utf8(&credentials).unwrap();
                        let fields: Vec<_> = credentials.split('\0').collect();
                        let ["", email, password] = fields.as_slice() else {
                            panic!("expected AUTH PLAIN credentials")
                        };
                        assert_eq!(*password, PASSWORD);
                        let reply = if record(&events, email, "smtp") {
                            &b"235 authenticated\r\n"[..]
                        } else {
                            b"535 synthetic SMTP provider detail\r\n"
                        };
                        io.write_all(reply).await.unwrap();
                    }
                }
                line.clear();
            }
        }
    })
    .await
}

async fn dav(events: Events) -> Peer {
    Peer::http(move |request:HttpRequest| {
        let events=events.clone();
        async move {
            assert_eq!(request.method.as_str(),"PROPFIND");
            assert!(!request.body.is_empty());
            let auth=request.headers[header::AUTHORIZATION].to_str().unwrap().strip_prefix("Basic ").unwrap();
            let clear=STANDARD.decode(auth).unwrap();
            let (email,password)=std::str::from_utf8(&clear).unwrap().split_once(':').unwrap();
            assert_eq!(password,PASSWORD);
            let path=request.uri.path();
            let props=match path {
                "/dav/" => "<c:calendar-home-set><d:href>/homes/calendar/</d:href></c:calendar-home-set><a:addressbook-home-set><d:href>/homes/contacts/</d:href></a:addressbook-home-set>",
                "/homes/calendar/" | "/homes/contacts/" => {
                    let (kind,resource)=if path=="/homes/calendar/" { ("caldav","<c:calendar/>") } else { ("carddav","<a:addressbook/>") };
                    if !record(&events,email,kind) {
                        return (StatusCode::SERVICE_UNAVAILABLE,"synthetic discovery detail").into_response();
                    }
                    return dav_report([
                        dav_row(path,"<d:resourcetype><d:collection/></d:resourcetype>"),
                        dav_row(&format!("{path}fixture/"),&format!("<d:resourcetype><d:collection/>{resource}</d:resourcetype><d:displayname>Fixture</d:displayname>")),
                    ]);
                }
                _ => return StatusCode::NOT_FOUND.into_response(),
            };
            dav_report([dav_row(path,props)])
        }
    }).await
}

fn dav_row(path: &str, props: &str) -> String {
    format!(
        "<d:response><d:href>{path}</d:href><d:propstat><d:prop>{props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>"
    )
}

fn dav_report(rows: impl IntoIterator<Item = String>) -> axum::response::Response {
    let rows = rows.into_iter().collect::<String>();
    (StatusCode::MULTI_STATUS,[(header::CONTENT_TYPE,"application/xml")],
        format!(r#"<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:a="urn:ietf:params:xml:ns:carddav">{rows}</d:multistatus>"#))
        .into_response()
}

#[tokio::test]
async fn loopback_setup_with_rust_fixtures() {
    let events = Events::default();
    let (imap, smtp, dav) = tokio::join!(
        imap(events.clone()),
        smtp(events.clone()),
        dav(events.clone())
    );
    let mut child = Command::new(std::env::current_exe().unwrap());
    for (key, _) in std::env::vars_os() {
        if key.to_string_lossy().starts_with("POSTROOM_") {
            child.env_remove(key);
        }
    }
    let output = timeout(
        Duration::from_secs(30),
        child
            .args([
                "--exact",
                "connected_accounts::presets::tests::loopback_setup",
                "--ignored",
                "--nocapture",
            ])
            .kill_on_drop(true)
            .env("POSTROOM_PRIVATE_SERVERS", "127.0.0.1")
            .env("POSTROOM_PROVIDER_CA_FILE", ca_file())
            .env("POSTROOM_PRESET_TEST_IMAP_PORT", imap.port.to_string())
            .env("POSTROOM_PRESET_TEST_SMTP_PORT", smtp.port.to_string())
            .env(
                "POSTROOM_PRESET_TEST_DAV_URL",
                format!("{}/dav/", dav.origin()),
            )
            .output(),
    )
    .await
    .expect("preset acceptance child timed out")
    .unwrap();
    assert!(
        output.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
    let all = ["imap", "smtp", "caldav", "carddav"];
    assert_eq!(
        *events.lock().unwrap(),
        BTreeMap::from([
            ("imap-reject".into(), all[..1].to_vec()),
            ("smtp-reject".into(), all[..2].to_vec()),
            ("caldav-reject".into(), all[..3].to_vec()),
            ("carddav-reject".into(), all.to_vec()),
            ("store-reject".into(), all.to_vec()),
            ("all".into(), all.repeat(2)),
            ("mail-only".into(), all[..2].to_vec()),
            ("dav-only".into(), vec!["carddav"]),
        ])
    );
    for peer in [imap, smtp, dav] {
        peer.assert_running();
    }
}
