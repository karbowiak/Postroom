use std::{
    collections::BTreeMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use axum::{
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use tokio::sync::Notify;

use crate::{
    dav::{BOOK, CALENDAR, OTHER, collection, report, row},
    dav_remote::{authorized, escape, tls_http},
    provider::{HttpRequest, Peer},
};

pub const PRIVATE: &str = "private upstream response body";

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum Mode {
    #[default]
    Normal,
    Normalized,
    Folded,
    Collision,
    StaleDuringPut,
    Unreadable,
    Altered,
    LoseAck,
}

#[derive(Clone, Debug)]
pub struct Call {
    pub ordinal: usize,
    pub method: String,
    pub path: String,
    pub if_match: Option<String>,
    pub if_none_match: Option<String>,
}

#[derive(Default)]
pub struct Writable {
    pub objects: BTreeMap<String, (String, String)>,
    pub calls: Vec<Call>,
    pub sequence: Arc<AtomicUsize>,
    pub mode: Mode,
    pub rewrite: Vec<(&'static str, &'static str)>,
    pub fail_write: Option<StatusCode>,
    pub fail_get: Option<String>,
    pub fail_delete: Option<String>,
    pub refuse_delete: Option<String>,
    pub disconnect_delete: Option<String>,
    pub strip_note: Option<String>,
    pub hold_put: Option<(String, Arc<Notify>)>,
    pub omit_tag: Option<String>,
    pub hold_get: Option<(String, Arc<Notify>, Arc<Notify>)>,
    version: usize,
    last_put: Option<String>,
}

impl Writable {
    pub fn insert(&mut self, path: &str, etag: &str, body: &str) {
        self.objects.insert(path.into(), (etag.into(), body.into()));
    }

    pub fn count(&self, method: &str, path: &str) -> usize {
        self.calls
            .iter()
            .filter(|call| call.method == method && call.path == path)
            .count()
    }
}

pub async fn writable(state: &Arc<Mutex<Writable>>, tls: bool) -> Peer {
    let state = state.clone();
    if tls {
        tls_http(move |request| handle(state.clone(), request)).await
    } else {
        Peer::http(move |request| {
            let state = state.clone();
            async move { handle(state, request).await.unwrap() }
        })
        .await
    }
}

fn provider_error(status: StatusCode) -> Response {
    (status, PRIVATE).into_response()
}

pub async fn handle(state: Arc<Mutex<Writable>>, request: HttpRequest) -> Option<Response> {
    if !authorized(&request) {
        return Some(provider_error(StatusCode::UNAUTHORIZED));
    }
    let path = request.uri.path();
    let method = request.method.as_str();
    let read = |key| {
        request
            .headers
            .get(key)
            .map(|value| value.to_str().unwrap().to_owned())
    };
    let if_match = read(header::IF_MATCH);
    let if_none_match = read(header::IF_NONE_MATCH);
    let (result, pause) = {
        let mut state = state.lock().unwrap();
        let ordinal = state.sequence.fetch_add(1, Ordering::Relaxed);
        state.calls.push(Call {
            ordinal,
            method: method.into(),
            path: path.into(),
            if_match: if_match.clone(),
            if_none_match: if_none_match.clone(),
        });
        let mut pause = None;
        let result = match method {
            "OPTIONS" => (StatusCode::OK, [("DAV", "1, 2, calendar-access, addressbook"), ("Allow", "OPTIONS, PROPFIND, REPORT, GET, PUT, DELETE")]).into_response(),
            "PROPFIND" => match path {
                BOOK => report([collection(path, "<a:addressbook/>", "People", true)]),
                CALENDAR => report([collection(path, "<c:calendar/>", "Work &amp; home", true)]),
                OTHER => report([collection(path, "<c:calendar/>", "Other", true)]),
                "/homes/calendar/" => report([collection(path, "", "", false), collection(CALENDAR, "<c:calendar/>", "Work &amp; home", true),collection(OTHER, "<c:calendar/>", "Other", false)]),
                "/homes/contacts/" => report([collection(path, "", "", false),collection(BOOK,"<a:addressbook/>","People",true)]),
                "/cloud/remote.php/dav/" | "/dav/" => report([row(path, "<c:calendar-home-set><d:href>/homes/calendar/</d:href></c:calendar-home-set><a:addressbook-home-set><d:href>/homes/contacts/</d:href></a:addressbook-home-set>")]),
                _ => StatusCode::NOT_FOUND.into_response(),
            },
            "REPORT" => report(state.objects.iter().filter(|(href,_)| href.starts_with(path)).map(|(href,(tag,_))| {
                let href = escape(href);
                if state.omit_tag.as_deref()==Some(href.as_str()) {
                    format!("<d:response><d:href>{href}</d:href><d:propstat><d:prop><d:getetag/></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat></d:response>")
                } else {
                    row(&href,&format!("<d:getetag>{}</d:getetag>",escape(tag)))
                }
            })),
            "GET" => {
                if state.fail_get.as_deref() == Some(path) || (state.mode == Mode::Unreadable && state.last_put.as_deref() == Some(path)) {
                    return Some(provider_error(StatusCode::SERVICE_UNAVAILABLE));
                }
                let Some((etag, raw)) = state.objects.get(path) else {
                    return Some(provider_error(StatusCode::NOT_FOUND));
                };
                if if_match.as_ref().is_some_and(|expected| expected != etag) {
                    return Some(provider_error(StatusCode::PRECONDITION_FAILED));
                }
                if let Some((held, entered, release)) = &state.hold_get && held == path {
                    pause = Some((entered.clone(), release.clone()));
                }
                ([(header::ETAG, etag.clone())], raw.clone()).into_response()
            }
            "PUT" => {
                state.last_put = Some(path.to_owned());
                let card = path.ends_with(".vcf");
                let mime = if card { "text/vcard; charset=utf-8" } else { "text/calendar; charset=utf-8" };
                assert_eq!(request.headers[header::CONTENT_TYPE], mime);
                if let Some(status) = state.fail_write {
                    return Some(provider_error(status));
                }
                let mode = state.mode.clone();
                if mode == Mode::Collision {
                    assert!(if_match.is_none());
                    state.insert(path, "\"collision\"", PRIVATE);
                }
                if mode == Mode::StaleDuringPut {
                    state.objects.get_mut(path).unwrap().0 = "\"changed\"".into();
                }
                let exists = state.objects.contains_key(path);
                if if_match.as_ref() != state.objects.get(path).map(|pair| &pair.0)
                    || if_none_match.as_deref() != (!exists).then_some("*") {
                    return Some(provider_error(StatusCode::PRECONDITION_FAILED));
                }
                let mut raw = String::from_utf8(request.body.to_vec()).unwrap();
                for (submitted, saved) in &state.rewrite {
                    assert!(raw.contains(submitted));
                    raw = raw.replace(submitted, saved);
                }
                if mode == Mode::Normalized {
                    let marker = if card { "END:VCARD" } else { "END:VEVENT" };
                    raw = raw.replacen(marker, &format!("X-NORMALIZED:provider\r\n{marker}"), 1);
                }
                if mode == Mode::Folded {
                    raw = raw.replace("\r\n", "\n").replace("Example", "Exa\n mple");
                }
                if mode == Mode::Altered {
                    raw = raw.replace("X-UNKNOWN:preserved", "X-UNKNOWN:altered");
                }
                if state.strip_note.as_deref() == Some(path) {
                    raw = raw.split("\r\n").filter(|line| !line.starts_with("NOTE:")).collect::<Vec<_>>().join("\r\n");
                }
                state.version += 1;
                let tag = if mode == Mode::Folded { state.objects.get(path).map_or_else(|| format!("\"modified-{}\"",state.version), |entry| entry.0.clone()) } else { format!("\"modified-{}\"", state.version) };
                state.insert(path, &tag, &raw);
                if mode == Mode::LoseAck { return None; }
                if let Some((held, release)) = &state.hold_put && held == path {
                    pause = Some((Arc::new(Notify::new()), release.clone()));
                }
                let code = if exists { StatusCode::NO_CONTENT } else { StatusCode::CREATED };
                if matches!(mode, Mode::Normalized | Mode::Folded) { code.into_response() }
                else { (code, [(header::ETAG, tag)]).into_response() }
            }
            "DELETE" => {
                if state.refuse_delete.as_deref() == Some(path) {
                    return Some(provider_error(StatusCode::FORBIDDEN));
                }
                if state.fail_delete.as_deref() == Some(path) {
                    return Some(provider_error(StatusCode::SERVICE_UNAVAILABLE));
                }
                let Some((etag, _)) = state.objects.get(path) else {
                    return Some(provider_error(StatusCode::NOT_FOUND));
                };
                if if_match.as_ref() != Some(etag) {
                    return Some(provider_error(StatusCode::PRECONDITION_FAILED));
                }
                state.objects.remove(path);
                if state.disconnect_delete.as_deref() == Some(path) { return None; }
                StatusCode::NO_CONTENT.into_response()
            }
            _ => panic!("unexpected {method} {path}"),
        };
        (result, pause)
    };
    if let Some((entered, release)) = pause {
        entered.notify_one();
        tokio::time::timeout(Duration::from_secs(12), release.notified())
            .await
            .unwrap();
    }
    Some(result)
}
