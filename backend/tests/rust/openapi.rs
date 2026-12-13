use std::collections::BTreeSet;

use percent_encoding::percent_decode_str;
use reqwest::{Method, header};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::support::{App, response, string};

const JSON: &str = "application/json";

/// Inventory of HTTP methods and paths, independent of operation IDs and schema names.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Expectations {
    session: BTreeSet<String>,
    bearer: BTreeSet<String>,
    public: BTreeSet<String>,
    bodyless_posts: BTreeSet<String>,
}

pub fn members(value: &Value) -> impl Iterator<Item = (&str, &Value)> {
    value
        .as_object()
        .into_iter()
        .flatten()
        .map(|(key, value)| (key.as_str(), value))
}

pub fn elements(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

pub fn names(value: &Value) -> BTreeSet<&str> {
    members(value).map(|(key, _)| key).collect()
}

pub fn strings(value: &Value) -> BTreeSet<&str> {
    elements(value).iter().map(string).collect()
}

pub fn resolve<'a>(spec: &'a Value, mut value: &'a Value) -> &'a Value {
    let mut seen = BTreeSet::new();
    while let Some(reference) = value.get("$ref").map(string) {
        assert!(seen.insert(reference), "cyclic chain at {reference}");
        let pointer = reference
            .strip_prefix("#/")
            .unwrap_or_else(|| panic!("nonlocal reference {reference}"));
        let pointer = format!("/{}", percent_decode_str(pointer).decode_utf8().unwrap());
        value = spec
            .pointer(&pointer)
            .unwrap_or_else(|| panic!("unresolved reference {reference}"));
    }
    assert!(value.is_object(), "expected an OpenAPI object, got {value}");
    value
}

fn check_references(spec: &Value, node: &Value) {
    if node.get("$ref").is_some() {
        resolve(spec, node);
    }
    for (_, child) in members(node) {
        check_references(spec, child);
    }
    for child in elements(node) {
        check_references(spec, child);
    }
}

fn check_parameters(path: &str, operation: &Value) {
    let expected: BTreeSet<_> = path
        .split('/')
        .filter_map(|s| s.strip_prefix('{')?.strip_suffix('}'))
        .collect();
    let mut actual = BTreeSet::new();
    for parameter in elements(&operation["parameters"]) {
        let name = string(&parameter["name"]);
        assert!(parameter["schema"].is_object(), "{path} {name}");
        if parameter["in"] == "path" {
            assert_eq!(parameter["required"], true, "{path} {name}");
            assert!(actual.insert(name), "{path} duplicates {name}");
        }
    }
    assert_eq!(actual, expected, "{path}");
}

fn check_body(operation: &Value, method: &str, path: &str, required: &Expectations) {
    let expects_body = match method {
        "post" => !required.bodyless_posts.contains(path),
        "patch" | "put" => true,
        "delete" => matches!(path, "/api/account/notifications" | "/api/allowed-senders"),
        _ => false,
    };
    let body = &operation["requestBody"];
    assert_eq!(!body.is_null(), expects_body, "{method} {path}");
    if expects_body {
        assert_eq!(body["required"], true, "{method} {path}");
        let content = &body["content"];
        assert!(content[JSON]["schema"].is_object(), "{method} {path}");
        if matches!(
            path,
            "/oauth/token" | "/oauth/revoke" | "/api/oauth/approve"
        ) {
            assert_eq!(
                content["application/x-www-form-urlencoded"]["schema"],
                content[JSON]["schema"]
            );
        }
    }
}

fn check_responses(operation: &Value, method: &str, path: &str) {
    let responses = &operation["responses"];
    let rpc = matches!(path, "/mcp" | "/mcp/" | "/");
    let oauth = path.starts_with("/.well-known/")
        || matches!(path, "/oauth/register" | "/oauth/token" | "/oauth/revoke");
    let (status, media) = match (method, path) {
        ("options", _) => ("204", None),
        ("get", "/") => ("307", None),
        ("get", "/docs/") => ("308", None),
        ("get", "/oauth/authorize") => ("302", None),
        ("get", "/live") => ("101", None),
        (
            "get",
            "/.well-known/oauth-authorization-server/mcp" | "/.well-known/openid-configuration/mcp",
        ) => ("404", Some(JSON)),
        ("get" | "delete", "/mcp" | "/mcp/") => ("405", Some(JSON)),
        ("get", "/health") => ("200", Some("text/plain; charset=utf-8")),
        ("get", "/docs" | "/oauth/consent" | "/api/messages/{id}/frame") => {
            ("200", Some("text/html"))
        }
        ("get", "/docs/scalar.js") => ("200", Some("application/javascript")),
        ("get", "/oauth/consent/sign-in.js") => ("200", Some("text/javascript")),
        ("get", "/api/messages/{id}/source") => ("200", Some("message/rfc822")),
        ("get", "/api/account/export/{id}/download") => ("200", Some("application/zip")),
        ("get", "/api/messages/{id}/attachments/{part}") => {
            ("200", Some("application/octet-stream"))
        }
        (
            "get",
            "/api/messages/{id}/inline/{part}"
            | "/api/messages/{id}/card-images/{image}"
            | "/api/contacts/{id}/photo",
        ) => ("200", Some("image/webp")),
        (
            "post",
            "/api/accounts/{id}/dav-sync-runs"
            | "/api/sync"
            | "/api/account/export"
            | "/api/admin/backups",
        ) => ("202", Some(JSON)),
        (
            "post",
            "/api/events" | "/api/calendars/{id}/events" | "/api/contacts" | "/oauth/register",
        ) => ("201", Some(JSON)),
        _ => ("200", Some(JSON)),
    };
    let expected = &responses[status];
    assert!(expected.is_object(), "{method} {path} lacks {status}");
    if let Some(media) = media {
        assert!(
            expected["content"].get(media).is_some(),
            "{method} {path} lacks {media}"
        );
    }
    if method == "post" && rpc {
        assert!(responses["202"].is_object(), "{method} {path}");
    }
    let error = if rpc {
        "#/components/schemas/RpcFailure"
    } else if oauth {
        "#/components/schemas/OAuthProblem"
    } else {
        "#/components/schemas/Problem"
    };
    for (code, response) in members(responses) {
        let schema = &response["content"][JSON]["schema"];
        if code.starts_with(['4', '5']) {
            // A non-MCP POST to the docs root returns only the Allow header.
            if (method, path, code) != ("post", "/", "405") {
                assert_eq!(schema["$ref"], error, "{method} {path} {code}");
            }
        } else if response["content"].get(JSON).is_some() {
            assert!(
                schema.is_object(),
                "{method} {path} {code} lacks a JSON schema"
            );
        }
    }
}

fn check_contract(spec: &Value, required: &Expectations) {
    assert_eq!(spec["openapi"], "3.1.0");
    assert_eq!(spec["info"]["title"], "Postroom");
    let schemes = &spec["components"]["securitySchemes"];
    assert_eq!(schemes["session"]["type"], "apiKey");
    assert_eq!(schemes["session"]["in"], "cookie");
    assert_eq!(schemes["session"]["name"], "imapmcp_session");
    assert_eq!(schemes["mcpBearer"]["type"], "http");
    assert_eq!(schemes["mcpBearer"]["scheme"], "bearer");
    let problem = &spec["components"]["schemas"]["Problem"];
    assert!(strings(&problem["required"]).contains("message"));
    assert_eq!(problem["properties"]["message"]["type"], "string");
    check_references(spec, spec);

    let mut ids = BTreeSet::new();
    let mut operations = BTreeSet::new();
    for (path, item) in members(&spec["paths"]) {
        for (method, op) in members(item) {
            let key = format!("{} {path}", method.to_uppercase());
            let id = string(&op["operationId"]);
            assert!(
                !id.is_empty() && ids.insert(id),
                "{key} has missing or repeated operation ID {id}"
            );
            if required.session.contains(&key) || required.bearer.contains(&key) {
                let scheme = if required.session.contains(&key) {
                    "session"
                } else {
                    "mcpBearer"
                };
                assert_eq!(op["security"], json!([{(scheme):[]}]), "{key}");
                assert!(op["responses"]["401"].is_object(), "{key} lacks 401");
            } else {
                assert!(required.public.contains(&key), "Unexpected operation {key}");
                assert!(op["security"].is_null(), "{key}");
            }
            check_parameters(path, op);
            check_body(op, method, path, required);
            check_responses(op, method, path);
            operations.insert(key);
        }
    }
    let expected: BTreeSet<_> = required
        .session
        .iter()
        .chain(&required.public)
        .chain(&required.bearer)
        .cloned()
        .collect();
    assert_eq!(operations, expected);
    // Sandboxed frames redeem a single-use ticket, even without the browser cookie.
    let frame = &spec["paths"]["/api/messages/{id}/frame"]["get"];
    assert!(
        elements(&frame["parameters"])
            .iter()
            .any(|p| p["name"] == "t" && p["in"] == "query" && p["required"] == true)
    );
    let search = &spec["paths"]["/api/messages"]["get"];
    let query: BTreeSet<_> = elements(&search["parameters"])
        .iter()
        .filter(|p| p["in"] == "query")
        .map(|p| string(&p["name"]))
        .collect();
    assert!(
        query.is_superset(&["query", "accountId", "folderId", "tagId", "limit", "offset"].into())
    );
}

#[tokio::test]
async fn published_openapi_contract() {
    let mut app = App::new();
    app.start("--http-only").await;
    let spec = response(app.request(Method::GET, "/openapi.json"), 200).await;
    assert_eq!(spec.headers()[header::CONTENT_TYPE], JSON);
    let spec: Value = spec.json().await.unwrap();
    let required =
        serde_json::from_str(include_str!("../fixtures/openapi-expectations.json")).unwrap();
    check_contract(&spec, &required);

    for (method, path, status, media) in [
        (Method::GET, "/health", 200, Some("text/plain")),
        (Method::GET, "/api/account", 401, Some(JSON)),
        (Method::GET, "/", 307, None),
        (Method::GET, "/docs", 200, Some("text/html")),
        (Method::GET, "/docs/", 308, None),
        (
            Method::GET,
            "/docs/scalar.js",
            200,
            Some("application/javascript"),
        ),
        (Method::OPTIONS, "/mcp", 204, None),
        (
            Method::GET,
            "/.well-known/oauth-authorization-server/mcp",
            404,
            Some(JSON),
        ),
        (
            Method::GET,
            "/.well-known/openid-configuration/mcp",
            404,
            Some(JSON),
        ),
    ] {
        let reply = response(app.request(method, path), status).await;
        if let Some(media) = media {
            let actual = reply.headers()[header::CONTENT_TYPE].to_str().unwrap();
            assert_eq!(actual.split(';').next().unwrap(), media, "{path}");
        }
        if path == "/api/account" {
            let problem: Value = reply.json().await.unwrap();
            assert!(problem["message"].is_string());
        } else if status == 204 {
            assert!(reply.bytes().await.unwrap().is_empty());
        } else if matches!(status, 307 | 308) {
            assert_eq!(reply.headers()[header::LOCATION], "/docs");
        }
    }
}
