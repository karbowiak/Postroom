use std::collections::BTreeMap;

use axum::{
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};

use crate::{
    dav::{collection, report, row},
    dav_remote::{NC, authorized, escape, xml_with_ns},
    provider::HttpRequest,
    support::{App, User},
};

pub const SITE: &str = "/cloud/";
pub const ROOT: &str = "/cloud/remote.php/dav/";
pub const PRINCIPAL: &str = "/cloud/remote.php/dav/principals/users/real%40fixture/";
pub const HOME: &str = "/cloud/remote.php/dav/calendars/real%40fixture/";
pub const CALENDAR: &str = "/cloud/remote.php/dav/calendars/real%40fixture/personal/";
pub const CARD_HOME: &str = "/cloud/remote.php/dav/addressbooks/users/real%40fixture/";
pub const BOOK: &str = "/cloud/remote.php/dav/addressbooks/users/real%40fixture/contacts/";
pub const TRASH: &str = "/cloud/remote.php/dav/calendars/real%40fixture/trashbin/";
pub const OBJECTS: &str = "/cloud/remote.php/dav/calendars/real%40fixture/trashbin/objects";
pub const RESTORE: &str = "/cloud/remote.php/dav/calendars/real%40fixture/trashbin/restore/";
pub const DETAIL: &str = "private synthetic provider payload";
pub const DAV: &str = "DAV:";

pub fn origin(request: &HttpRequest) -> String {
    format!(
        "https://{}",
        request.headers[header::HOST].to_str().unwrap()
    )
}

pub fn nc_xml(rows: impl IntoIterator<Item = String>) -> Response {
    xml_with_ns(&format!(r#"xmlns:n="{NC}""#), rows)
}

#[derive(Default)]
pub struct Nextcloud {
    pub home: Option<String>,
    pub objects: BTreeMap<String, (String, String)>,
    pub calls: Vec<(String, String, Option<String>)>,
}

impl Nextcloud {
    pub fn authorize(&mut self, request: &HttpRequest) -> bool {
        self.calls.push((
            request.method.to_string(),
            request.uri.path().to_owned(),
            request
                .headers
                .get(header::IF_MATCH)
                .map(|v| v.to_str().unwrap().to_owned()),
        ));
        authorized(request)
    }

    pub fn ordinary(&self, request: &HttpRequest, extensions: &str) -> Response {
        let path = request.uri.path();
        match (request.method.as_str(), path) {
            ("PROPFIND", ROOT) => report([row(
                ROOT,
                &format!(
                    "<d:current-user-principal><d:href>{PRINCIPAL}</d:href></d:current-user-principal>"
                ),
            )]),
            ("PROPFIND", PRINCIPAL) => report([row(
                PRINCIPAL,
                &format!(
                    "<c:calendar-home-set><d:href>{}</d:href></c:calendar-home-set><a:addressbook-home-set><d:href>{CARD_HOME}</d:href></a:addressbook-home-set>",
                    escape(self.home.as_deref().unwrap_or(HOME))
                ),
            )]),
            ("PROPFIND", HOME | CARD_HOME) if request.headers["depth"] == "1" => {
                let (folder, kind) = if path == HOME {
                    (CALENDAR, "<c:calendar/>")
                } else {
                    (BOOK, "<a:addressbook/>")
                };
                report([
                    collection(path, "", "", false),
                    collection(folder, kind, "Fixture", true),
                ])
            }
            ("PROPFIND", HOME | CALENDAR | CARD_HOME | BOOK) => {
                let kind = if path == CALENDAR {
                    "<c:calendar/>"
                } else if path == BOOK {
                    "<a:addressbook/>"
                } else {
                    ""
                };
                report([collection(path, kind, "Fixture", true)])
            }
            ("OPTIONS", _) => (
                StatusCode::OK,
                [
                    ("DAV", extensions),
                    ("Allow", "GET, HEAD, OPTIONS, PROPFIND, REPORT, MOVE"),
                ],
            )
                .into_response(),
            ("REPORT", CALENDAR | BOOK) => report(
                self.objects
                    .iter()
                    .filter(|(href, _)| href.starts_with(path))
                    .map(|(href, (tag, _))| {
                        row(href, &format!("<d:getetag>{}</d:getetag>", escape(tag)))
                    }),
            ),
            ("GET", _) => {
                let Some((tag, raw)) = self.objects.get(path) else {
                    return StatusCode::NOT_FOUND.into_response();
                };
                if request
                    .headers
                    .get(header::IF_MATCH)
                    .is_some_and(|expected| expected != tag)
                {
                    return (StatusCode::PRECONDITION_FAILED, DETAIL).into_response();
                }
                ([(header::ETAG, tag.clone())], raw.clone()).into_response()
            }
            _ => (StatusCode::NOT_FOUND, DETAIL).into_response(),
        }
    }
}

pub async fn link(app: &App, owner: &User, base: &str) -> Value {
    let account =
        crate::dav_remote::seed_account(app, owner, "nextcloud", &format!("{base}{SITE}"), None)
            .await;
    let mut children = Vec::new();
    for kind in ["caldav", "carddav"] {
        let id = crate::dav_remote::seed_account(
            app,
            owner,
            kind,
            &format!("{base}{ROOT}"),
            Some(account),
        )
        .await;
        children.push(json!({"type":kind,"id":id}));
    }
    json!({"id":account,"type":"nextcloud","children":children})
}

pub fn linked(account: &Value, kind: &str) -> i64 {
    crate::openapi::elements(&account["children"])
        .iter()
        .find(|row| row["type"] == kind)
        .unwrap()["id"]
        .as_i64()
        .unwrap()
}
