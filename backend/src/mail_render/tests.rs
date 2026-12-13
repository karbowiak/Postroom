use base64::engine::general_purpose::STANDARD;
use image::{ExtendedColorType, ImageEncoder as _, codecs::png::PngEncoder};
use reqwest::{Client, Method};
use serde_json::{Value, json};

use super::*;
use crate::{auth, mail_api::seed_session, storage::Store};

const SESSION: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER_SESSION: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const ALT_SESSION: &str = "ccccccccccccccccccccccccccccccccccccccccccc";

fn png() -> Vec<u8> {
    let mut bytes = Vec::new();
    PngEncoder::new(&mut bytes)
        .write_image(&[255, 0, 0, 255], 1, 1, ExtendedColorType::Rgba8)
        .unwrap();
    bytes
}

fn fixture() -> Vec<u8> {
    format!(
        "From: Alice <Alice@Example.Test>\r\nReply-To: Replies <reply@example.test>\r\n\
         Authentication-Results: mx.viewer.test; dkim=pass header.d=example.test\r\n\
         Message-ID: <fixture@example.test>\r\nMIME-Version: 1.0\r\n\
         Content-Type: multipart/related; boundary=mime\r\n\r\n\
         --mime\r\nContent-Type: text/html; charset=utf-8\r\n\r\n\
         <div style=\"color:#123456;background-image:url(https://css.example.test/track)\">Fixture body</div>\
         <img src=\"cid:picture%40example.test\" alt=\"embedded\">\
         <img src=\"https://pixel.example.test/read\" srcset=\"https://pixel.example.test/other 2x\" onerror=\"bad()\">\
         <img src=\"https://127.0.0.1/forbidden\">\
         <a href=\"javascript:bad()\">Unsafe link</a>\
         <a href=\"https://links.example.test/\" title=\"false destination\">Safe link</a>\
         <style>@import 'https://css.example.test/bad';</style><script>drop-active-content</script>\
         <svg><script>drop-svg-content</script></svg><form><input name=\"secret\"></form>\r\n\
         --mime\r\nContent-Type: image/png\r\nContent-ID: <picture@example.test>\r\n\
         Content-Transfer-Encoding: base64\r\n\r\n{}\r\n--mime--\r\n",
        STANDARD.encode(png())
    ).into_bytes()
}

#[test]
fn offline_document_has_bounded_rasters_and_inert_markup() {
    let raw = fixture();
    let message = MessageParser::default().parse(&raw).unwrap();
    let offline = document::render(&message, false, None);
    assert_eq!(offline.external_count, 1);
    let html = offline.html.unwrap();
    for allowed in [
        "Fixture body",
        "color:#123456",
        "data:image/webp;base64,",
        "https://links.example.test/",
        "noopener noreferrer",
    ] {
        assert!(html.contains(allowed), "{allowed} missing from {html}");
    }
    for removed in [
        "<script",
        "drop-active-content",
        "drop-svg-content",
        "<svg",
        "<form",
        "<input",
        "onerror",
        "javascript:",
        "srcset",
        "pixel.example.test",
        "css.example.test",
        "127.0.0.1",
        "false destination",
    ] {
        assert!(!html.contains(removed), "{removed} survived in {html}");
    }
    let online = document::render(&message, true, None).html.unwrap();
    assert!(online.contains("https://pixel.example.test/read"));
    assert!(!online.contains("127.0.0.1"));
    assert!(!online.contains("css.example.test"));
    assert!(media::raster(&png(), "image/gif", false).is_none());
    assert!(
        media::raster(
            b"<svg xmlns='http://www.w3.org/2000/svg'/>",
            "image/svg+xml",
            false
        )
        .is_none()
    );
    assert!(media::raster(&vec![0; media::MAX_IMAGE_INPUT + 1], "image/png", false).is_none());

    let plain = MessageParser::default()
        .parse(b"Content-Type: text/plain\r\n\r\nPlain <example>")
        .unwrap();
    assert!(document::render(&plain, false, None).html.is_none());
    let big = format!(
        "Content-Type: text/html\r\n\r\n<p>{}</p>",
        "x".repeat(2 * 1024 * 1024)
    );
    let big = MessageParser::default().parse(big.as_bytes()).unwrap();
    assert!(document::render(&big, false, None).fallback.is_some());
}

#[test]
fn receiving_report_uses_the_topmost_header_and_ignores_quoted_claims() {
    let raw = b"From: Sender <User@EXAMPLE.TEST>\r\n\
        Authentication-Results: mx.viewer.test (receiver); dkim=pass reason=\"opaque text header.d=example.test\"\r\n\
        Authentication-Results: forged.test; dmarc=pass header.from=example.test\r\n\r\nbody";
    let parsed = prepare_message(Some(raw.to_vec()));
    assert_eq!(parsed.sender_address.as_deref(), Some("User@example.test"));
    let report = serde_json::to_value(parsed.report).unwrap();
    assert_eq!(report["authservId"], "mx.viewer.test");
    assert_eq!(report["results"].as_array().unwrap().len(), 1);
    assert_eq!(report["results"][0]["aligned"], false);

    let multiple_from = b"From: a@example.test\r\nFrom: b@example.test\r\n\r\nbody";
    assert!(
        prepare_message(Some(multiple_from.to_vec()))
            .sender_address
            .is_none()
    );
}

async fn seed_mail(db: &SqlitePool, raw: &[u8]) {
    sqlx::query("INSERT INTO accounts(id,type,label,email) VALUES (1,'mail','Fixture','viewer@example.test')")
        .execute(db).await.unwrap();
    sqlx::query(
        "INSERT INTO folders (id,account_id,path,name,selectable,role,uid_validity)
                 VALUES (1,1,'INBOX','Inbox',1,'inbox',1)",
    )
    .execute(db)
    .await
    .unwrap();
    for (id, text) in [
        (1_i64, "Fixture plain fallback"),
        (2, "Old text-only cache"),
    ] {
        sqlx::query("INSERT INTO messages(id,identity,subject,from_address,snippet,text,has_attachments,size,body_cached)
                     VALUES (?1,'fixture:'||?1,'Fixture','Alice@Example.Test','Fixture',?2,1,?3,1)")
            .bind(id).bind(text).bind(raw.len() as i64).execute(db).await.unwrap();
        sqlx::query(
            "INSERT INTO placements(id,message_id,folder_id,uid_validity,uid) VALUES(?1,?1,1,1,?1)",
        )
        .bind(id)
        .execute(db)
        .await
        .unwrap();
    }
    sqlx::query("INSERT INTO message_sources (message_id,raw) VALUES (1,?)")
        .bind(raw)
        .execute(db)
        .await
        .unwrap();
    for (index, mime, cid, inline, contents) in [
        (
            0_i64,
            "image/png",
            Some("picture@example.test"),
            true,
            png(),
        ),
        (1, "image/png", None, false, png()),
        (
            2,
            "image/svg+xml",
            Some("unsafe@example.test"),
            true,
            b"<svg/>".to_vec(),
        ),
    ] {
        sqlx::query(
            "INSERT INTO attachments (message_id,part,content_type,content_id,inline,data)
                     VALUES (1,?,?,?,?,?)",
        )
        .bind(index)
        .bind(mime)
        .bind(cid)
        .bind(inline)
        .bind(contents)
        .execute(db)
        .await
        .unwrap();
    }
}

#[tokio::test]
async fn rendering_api_isolates_tickets_sources_grants_and_images() {
    let temp = tempfile::tempdir().unwrap();
    let store = Store::open(temp.path().to_path_buf()).await.unwrap();
    seed_session(&store, 1, SESSION, "session-a").await.unwrap();
    seed_session(&store, 2, OTHER_SESSION, "session-b")
        .await
        .unwrap();
    seed_session(&store, 1, ALT_SESSION, "alternate-a")
        .await
        .unwrap();
    let mailbox = store.mailbox(1).await.unwrap();
    let raw = fixture();
    seed_mail(&mailbox.db, &raw).await;

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    auth::validate_config(address).unwrap();
    let origin = auth::public_origin().unwrap();
    let base = format!("http://{address}");
    let queue = riverqueue::Client::builder(store.server.clone())
        .build()
        .unwrap();
    let app = crate::api::router(Server {
        store: store.clone(),
        queue,
    });
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let client = Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let request = |method: Method, path: &str, cookie: Option<&str>| {
        let builder = client
            .request(method, format!("{base}{path}"))
            .header(header::ORIGIN, origin);
        match cookie {
            Some(cookie) => builder.header(header::COOKIE, format!("imapmcp_session={cookie}")),
            None => builder,
        }
    };
    let render = |id, session, mode| {
        request(
            Method::POST,
            &format!("/api/messages/{id}/render"),
            Some(session),
        )
        .json(&json!({"external": mode}))
    };
    let spec: Value = request(Method::GET, "/openapi.json", None)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let schemas = &spec["components"]["schemas"];
    let format_schema = &schemas["RenderRequest"]["properties"]["format"];
    assert!(
        format_schema
            .to_string()
            .contains("#/components/schemas/RenderFormat"),
        "{format_schema}"
    );
    assert_eq!(schemas["RenderFormat"]["enum"], json!(["frame", "native"]));
    assert_eq!(
        schemas["RenderResponse"]["properties"]["nativeHtml"]["type"],
        "string"
    );

    let response = render(1, SESSION, "default").send().await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let metadata: Value = response.json().await.unwrap();
    assert_eq!(metadata["text"], "Fixture plain fallback");
    assert_eq!(metadata["externalCount"], 1);
    assert_eq!(metadata["externalAllowed"], false);
    assert_eq!(metadata["senderAddress"], "Alice@example.test");
    assert_eq!(metadata["replyAddresses"]["replyTo"], "reply@example.test");
    assert!(metadata.get("nativeHtml").is_none());
    let shortcut_token = metadata["shortcutToken"].as_str().unwrap();
    let frame_url = metadata["frameUrl"].as_str().unwrap();

    let native = |id, session, mode| {
        request(Method::POST, &format!("/api/messages/{id}/render"), session)
            .json(&json!({"format":"native","external":mode}))
    };
    // The frame's document for the app's own web view: its policy in a meta element (no sandbox,
    // which a meta element cannot carry) and only the bridge script. Remote images stay out unless
    // allowed; allowed, the web view loads them from the listed origins.
    for (mode, allowed) in [("default", false), ("once", true)] {
        let response = native(1, Some(SESSION), mode).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body: Value = response.json().await.unwrap();
        assert_eq!(body["text"], metadata["text"]);
        assert_eq!(body["replyAddresses"], metadata["replyAddresses"]);
        assert_eq!(body["externalCount"], 1);
        assert_eq!(body["externalAllowed"], allowed);
        assert!(body["frameUrl"].is_null());
        let token = body["shortcutToken"].as_str().unwrap();
        let document = body["nativeHtml"].as_str().unwrap();
        assert!(document.starts_with("<!doctype html>"));
        assert!(
            document.contains("<meta http-equiv=\"Content-Security-Policy\" content=\"default-src")
        );
        assert!(!document.contains("sandbox"));
        assert_eq!(document.matches("<script").count(), 1);
        assert!(document.contains(&format!("data-postroom-shortcuts=\"{token}\"")));
        assert!(document.contains("Fixture body"));
        assert!(document.contains("data:image/webp;base64,"));
        assert!(document.contains("https://links.example.test/"));
        assert_eq!(
            document.contains("src=\"https://pixel.example.test/read\""),
            allowed
        );
        assert_eq!(
            document.contains("img-src data: https://pixel.example.test;"),
            allowed
        );
        for removed in [
            "pixel.example.test/other",
            "css.example.test",
            "<form",
            "onerror",
        ] {
            assert!(!document.contains(removed));
        }
    }
    for (cookie, status) in [
        (None, StatusCode::UNAUTHORIZED),
        (Some(OTHER_SESSION), StatusCode::NOT_FOUND),
    ] {
        assert_eq!(
            native(1, cookie, "default").send().await.unwrap().status(),
            status
        );
    }
    let native_fallback: Value = native(2, Some(SESSION), "default")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(native_fallback.get("nativeHtml").is_none());
    assert_eq!(native_fallback["text"], "Old text-only cache");

    for (method, path, cookie) in [
        (
            Method::GET,
            frame_url.replacen("/messages/1/", "/messages/2/", 1),
            None,
        ),
        (Method::GET, frame_url.to_owned(), Some(OTHER_SESSION)),
        (Method::GET, frame_url.to_owned(), Some(ALT_SESSION)),
        (Method::GET, frame_url.to_owned(), Some("invalid")),
        (Method::HEAD, frame_url.to_owned(), None),
    ] {
        assert_eq!(
            request(method, &path, cookie)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::NOT_FOUND
        );
    }
    let first = request(Method::GET, frame_url, None)
        .header("sec-fetch-dest", "iframe")
        .send()
        .await
        .unwrap();
    assert_eq!(first.status(), StatusCode::OK);
    assert_eq!(
        first.headers()[header::CONTENT_TYPE],
        "text/html; charset=utf-8"
    );
    assert_eq!(first.headers()[header::REFERRER_POLICY], "no-referrer");
    assert_eq!(first.headers()[header::X_FRAME_OPTIONS], "SAMEORIGIN");
    let policy = first.headers()[header::CONTENT_SECURITY_POLICY]
        .to_str()
        .unwrap()
        .to_owned();
    assert!(policy.contains("frame-ancestors 'self'"));
    assert!(policy.contains("img-src data:;"));
    assert!(!policy.contains("allow-same-origin"));
    let html = first.text().await.unwrap();
    assert!(html.contains("data:image/webp;base64,"));
    assert!(!html.contains("pixel.example.test"));
    let (script, _) = html.split_once("</script>").unwrap();
    let (attributes, source) = script
        .split_once("<script ")
        .unwrap()
        .1
        .split_once('>')
        .unwrap();
    assert!(attributes.contains(shortcut_token));
    let bridge_hash = STANDARD.encode(Sha256::digest(source.as_bytes()));
    assert!(policy.contains(&format!("'sha256-{bridge_hash}'")));
    assert_eq!(
        request(Method::GET, frame_url, None)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        render(1, OTHER_SESSION, "default")
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );

    let fallback: Value = render(2, SESSION, "default")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(fallback["frameUrl"].is_null());
    assert_eq!(fallback["text"], "Old text-only cache");
    assert!(fallback["fallback"].as_str().is_some());

    let original = request(Method::GET, "/api/messages/1/source", Some(SESSION))
        .send()
        .await
        .unwrap();
    assert_eq!(original.headers()[header::CONTENT_TYPE], "message/rfc822");
    assert_eq!(
        original.headers()[header::CONTENT_DISPOSITION],
        "attachment; filename=\"message-1.eml\""
    );
    assert_eq!(&original.bytes().await.unwrap()[..], raw.as_slice());
    assert_eq!(
        request(Method::GET, "/api/messages/1/source", Some(OTHER_SESSION))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    let inspected: Value = request(Method::GET, "/api/messages/1/inspect", Some(SESSION))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        inspected["html"]
            .as_str()
            .unwrap()
            .contains("drop-active-content")
    );
    assert!(
        !inspected["sanitizedHtml"]
            .as_str()
            .unwrap()
            .contains("drop-active-content")
    );

    let sender = request(Method::PUT, "/api/messages/1/sender-policy", Some(SESSION))
        .json(&json!({"allow": true}))
        .send()
        .await
        .unwrap();
    assert_eq!(sender.status(), StatusCode::OK);
    let pin = request(Method::PUT, "/api/accounts/1/reporter", Some(SESSION))
        .json(&json!({"action":"pin","id":"mx.viewer.test"}))
        .send()
        .await
        .unwrap();
    assert_eq!(pin.status(), StatusCode::OK);
    // An allowed sender's images load by a plain lookup; verification is reported, not required.
    let allowed: Value = render(1, SESSION, "default")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(allowed["alwaysAllowed"], true);
    assert_eq!(allowed["allowedBy"], "Alice@example.test");
    assert_eq!(allowed["senderVerified"], false);
    assert_eq!(allowed["externalAllowed"], true);
    assert_eq!(allowed["senderNotice"], "unknown-delivery");
    let another_tenant: Value = request(Method::GET, "/api/allowed-senders", Some(OTHER_SESSION))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(another_tenant["senders"], json!([]));

    // This fixture represents explicit evidence from a trusted ingest boundary.
    sqlx::query(
        "INSERT INTO reporter_observations
                 (account_id,generation,digest,observed_at,sender,reporter)
                 VALUES (1,1,?,?,'Alice@example.test','mx.viewer.test')",
    )
    .bind(data_encoding::HEXLOWER.encode(&Sha256::digest(&raw)))
    .bind(now())
    .execute(&mailbox.db)
    .await
    .unwrap();
    let verified: Value = render(1, SESSION, "default")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(verified["senderVerified"], true);
    assert_eq!(verified["externalAllowed"], true);
    // The same bytes can also appear in a different account. Only the known delivery verifies,
    // and an ambiguous request does not; the sender's grant allows every copy.
    sqlx::raw_sql("INSERT INTO accounts(id,type,label) VALUES(2,'mail','Other');
        INSERT INTO folders(id,account_id,path,name,role,uid_validity) VALUES(2,2,'INBOX','Inbox','inbox',2);
        INSERT INTO placements(id,message_id,folder_id,uid_validity,uid) VALUES(3,1,2,2,1);")
        .execute(&mailbox.db).await.unwrap();
    for (copy, verified) in [(None, false), (Some(1), true), (Some(3), false)] {
        let selected: Value = request(Method::POST, "/api/messages/1/render", Some(SESSION))
            .json(&json!({"placementId":copy}))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(selected["senderVerified"], verified);
        assert_eq!(selected["externalAllowed"], true);
    }
    // A whole domain allows every address in it, and Block removes whatever allowed the sender.
    let policy = |body: Value| {
        request(Method::PUT, "/api/messages/1/sender-policy", Some(SESSION)).json(&body)
    };
    let blocked: Value = policy(json!({"allow": false}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(blocked["alwaysAllowed"], false);
    let domain: Value = policy(json!({"allow": true, "domain": true}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(domain["allowedBy"], "example.test");
    let by_domain: Value = render(1, SESSION, "default")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        (
            by_domain["externalAllowed"].clone(),
            by_domain["allowedBy"].clone()
        ),
        (json!(true), json!("example.test"))
    );
    policy(json!({"allow": false}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let after_block: Value = render(1, SESSION, "default")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(after_block["externalAllowed"], false);
    policy(json!({"allow": true}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    // The second removal finds no entry and says so.
    for expected in [true, false] {
        let removed: Value = request(Method::DELETE, "/api/allowed-senders", Some(SESSION))
            .json(&json!({"address":"Alice@example.test"}))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(removed, json!({"removed": expected}));
    }
    let once: Value = render(1, SESSION, "once")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(once["alwaysAllowed"], false);
    assert_eq!(once["externalAllowed"], true);
    let once_frame = request(Method::GET, once["frameUrl"].as_str().unwrap(), None)
        .send()
        .await
        .unwrap();
    assert!(
        once_frame.headers()[header::CONTENT_SECURITY_POLICY]
            .to_str()
            .unwrap()
            .contains("img-src data: https://pixel.example.test;")
    );
    assert!(
        once_frame
            .text()
            .await
            .unwrap()
            .contains("https://pixel.example.test/read")
    );
    let next: Value = render(1, SESSION, "default")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(next["externalAllowed"], false);
    let raced: Value = render(1, SESSION, "default")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let raced_url = raced["frameUrl"].as_str().unwrap();
    let (left, right) = tokio::join!(
        request(Method::GET, raced_url, None).send(),
        request(Method::GET, raced_url, None).send()
    );
    let mut statuses = [left.unwrap().status(), right.unwrap().status()];
    statuses.sort_unstable();
    assert_eq!(statuses, [StatusCode::OK, StatusCode::NOT_FOUND]);

    let inline = request(Method::GET, "/api/messages/1/inline/0", Some(SESSION))
        .send()
        .await
        .unwrap();
    assert_eq!(inline.headers()[header::CONTENT_TYPE], "image/webp");
    assert_eq!(
        image::guess_format(&inline.bytes().await.unwrap()).unwrap(),
        image::ImageFormat::WebP
    );
    assert_eq!(
        request(Method::GET, "/api/messages/1/inline/2", Some(SESSION))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    let cards: Value = request(Method::GET, "/api/messages/1/card-images", Some(SESSION))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cards["items"].as_array().unwrap().len(), 1);
    let card = format!(
        "/api/messages/1/card-images/{}",
        cards["items"][0]["id"].as_str().unwrap()
    );
    let image = request(Method::GET, &card, Some(SESSION))
        .send()
        .await
        .unwrap();
    assert_eq!(image.headers()[header::CONTENT_TYPE], "image/webp");
    assert_eq!(
        request(Method::GET, &card, Some(OTHER_SESSION))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        request(Method::GET, &card, Some(SESSION))
            .header("sec-fetch-site", "cross-site")
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );

    let spec: Value = request(Method::GET, "/openapi.json", None)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    for (path, method, media) in [
        ("/api/messages/{id}/render", "post", "application/json"),
        ("/api/messages/{id}/frame", "get", "text/html"),
        ("/api/messages/{id}/source", "get", "message/rfc822"),
        ("/api/messages/{id}/inspect", "get", "application/json"),
        ("/api/messages/{id}/inline/{part}", "get", "image/webp"),
        (
            "/api/messages/{id}/card-images/{image}",
            "get",
            "image/webp",
        ),
    ] {
        let response = &spec["paths"][path][method]["responses"]["200"];
        assert!(
            response["content"][media].is_object(),
            "{method} {path}: {response}"
        );
    }

    sqlx::query("DELETE FROM sessions WHERE id='session-a'")
        .execute(&store.server)
        .await
        .unwrap();
    let revoked_frame = next["frameUrl"].as_str().unwrap();
    assert_eq!(
        request(Method::GET, revoked_frame, None)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    sqlx::query("UPDATE accounts SET generation=generation+1 WHERE id=1")
        .execute(&mailbox.db)
        .await
        .unwrap();
    let reset = reporter::status(&mailbox.db, 1, now(), true)
        .await
        .unwrap()
        .unwrap();
    assert!(reset.active_id.is_none());
    server.abort();
}

#[tokio::test]
async fn accepting_the_first_reporter_publishes_a_settings_event() {
    let temp = tempfile::tempdir().unwrap();
    let store = Store::open(temp.path().to_path_buf()).await.unwrap();
    seed_session(&store, 1, SESSION, "session-a").await.unwrap();
    let mailbox = store.mailbox(1).await.unwrap();
    let db = mailbox.db.clone();
    sqlx::query("INSERT INTO accounts(id,type,label) VALUES (1,'mail','Fixture')")
        .execute(&db)
        .await
        .unwrap();
    let at = now();
    for domain in ["one", "two", "three", "four", "five"] {
        sqlx::query(
            "INSERT INTO reporter_observations(account_id,generation,digest,observed_at,sender,reporter)
             VALUES (1,1,?,?,?,'mx.viewer.test')",
        )
        .bind(domain)
        .bind(at)
        .bind(format!("sender@{domain}.example.test"))
        .execute(&db)
        .await
        .unwrap();
    }
    let events = || {
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM live_events WHERE topic='settings'")
            .fetch_one(&db)
    };
    let before = events().await.unwrap();
    // The first status read accepts the reporter; later reads find it accepted and write nothing.
    for published in [1, 1] {
        let status = reporter::status(&db, 1, at, false).await.unwrap().unwrap();
        assert_eq!(status.active_id.as_deref(), Some("mx.viewer.test"));
        assert_eq!(events().await.unwrap() - before, published);
    }
}
