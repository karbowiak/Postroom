use image::{ExtendedColorType, ImageEncoder as _, codecs::png::PngEncoder};
use rand::{Rng as _, SeedableRng as _, rngs::StdRng};
use reqwest::{Method, header};
use serde_json::json;

use crate::{
    openapi::elements,
    support::{App, User, response},
};

const LIMIT: usize = 4 * 1024 * 1024;
const PDF: &[u8] = b"%PDF-1.7\nSynthetic download fixture\n%%EOF\n";

fn png(width: u32, height: u32, color: ExtendedColorType, bytes: &[u8]) -> Vec<u8> {
    let mut image = Vec::new();
    PngEncoder::new(&mut image)
        .write_image(bytes, width, height, color)
        .unwrap();
    image
}

fn noisy_png() -> Vec<u8> {
    let mut pixels = vec![0; 1024 * 1024 * 3];
    StdRng::seed_from_u64(37).fill_bytes(&mut pixels);
    let bytes = png(1024, 1024, ExtendedColorType::Rgb8, &pixels);
    assert!((2 * 1024 * 1024..=LIMIT).contains(&bytes.len()));
    bytes
}

fn part(app: &App, path: &str, user: &User) -> reqwest::RequestBuilder {
    app.request(Method::GET, path)
        .header(header::COOKIE, &user.cookie)
}

#[tokio::test]
async fn cached_attachment_preview_limits_headers_and_isolation() {
    let mut app = App::new();
    app.start("--http-only").await;
    let (owner, other) = app.users().await;
    for (user, message) in [(&owner, 101), (&other, 202)] {
        app.get("/api/messages", Some(user), 200).await;
        let db = app.db(Some(user)).await;
        sqlx::raw_sql("INSERT INTO accounts(id,type,label) VALUES(1,'mail','fixture');
            INSERT INTO folders(id,account_id,path,name,role,uid_validity) VALUES(1,1,'INBOX','Inbox','inbox',1);").execute(&db).await.unwrap();
        sqlx::query(
            "INSERT INTO messages(id,identity,size,has_attachments) VALUES(?,'preview',1,1)",
        )
        .bind(message)
        .execute(&db)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO placements(message_id,folder_id,uid_validity,uid) VALUES(?,1,1,1)",
        )
        .bind(message)
        .execute(&db)
        .await
        .unwrap();
    }
    let image = png(2, 1, ExtendedColorType::L8, &[0x20, 0xff]);
    // The preview checks the encoded length before decoding the raster.
    let mut oversized = image.clone();
    oversized.resize(LIMIT + 1, b'X');
    let excessive = png(5001, 4000, ExtendedColorType::L8, &vec![0; 5001 * 4000]);
    assert!(excessive.len() < LIMIT);
    let files = [
        (3, "démo/preview.html", "text/html", image),
        (
            4,
            "forged.png",
            "image/png",
            b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>".to_vec(),
        ),
        (
            5,
            "invalid.png",
            "image/png",
            b"\x89PNG\r\n\x1a\nbad".to_vec(),
        ),
        (6, "oversize.png", "image/png", oversized),
        (7, "too-many-pixels.png", "image/png", excessive),
        (8, "noisy.png", "image/png", noisy_png()),
        (9, "document.pdf", "application/pdf", PDF.to_vec()),
        (10, "empty.jpg", "image/jpeg", vec![]),
    ];
    let db = app.db(Some(&owner)).await;
    for (index, name, mime, contents) in &files {
        sqlx::query("INSERT INTO attachments(message_id,part,filename,content_type,inline,data) VALUES(101,?,?,?,0,?)")
            .bind(index).bind(name).bind(mime).bind(contents).execute(&db).await.unwrap();
    }
    let listing = app.get("/api/files", Some(&owner), 200).await;
    let example = elements(&listing["files"])
        .iter()
        .find(|item| item["filename"] == "démo/preview.html")
        .unwrap();
    let path = format!(
        "/api/messages/{}/attachments/{}",
        example["messageId"], example["part"]
    );
    let preview = format!("{path}?preview=1");
    let reply = response(part(&app, &preview, &owner), 200).await;
    for (name, value) in [
        ("content-type", "image/webp"),
        ("content-disposition", "inline"),
        ("x-content-type-options", "nosniff"),
        ("referrer-policy", "no-referrer"),
        ("cross-origin-resource-policy", "same-origin"),
        (
            "content-security-policy",
            "default-src 'none'; sandbox; frame-ancestors 'none'",
        ),
        ("x-frame-options", "DENY"),
    ] {
        assert_eq!(reply.headers()[name], value);
    }
    let body = reply.bytes().await.unwrap();
    assert_eq!(&body[..4], b"RIFF");
    assert_eq!(&body[8..12], b"WEBP");
    assert_eq!(
        u32::from_le_bytes(body[4..8].try_into().unwrap()) as usize + 8,
        body.len()
    );
    response(app.request(Method::GET, &preview), 401).await;
    response(part(&app, &preview, &other), 404).await;
    response(part(&app, &path, &other), 404).await;
    for (key, value) in [
        ("Sec-Fetch-Site", "cross-site"),
        ("Sec-Purpose", "prefetch"),
    ] {
        response(part(&app, &preview, &owner).header(key, value), 404).await;
    }
    for flag in ["0", "unexpected"] {
        response(part(&app, &format!("{path}?preview={flag}"), &owner), 400).await;
    }
    response(
        part(&app, "/api/messages/101/attachments/99?preview=1", &owner),
        404,
    )
    .await;
    for (index, _, _, bytes) in files {
        let path = format!("/api/messages/101/attachments/{index}");
        if example["part"] != index {
            assert_eq!(
                app.get(&format!("{path}?preview=1"), Some(&owner), 415)
                    .await,
                json!({"message":"Attachment preview is unavailable."})
            );
        }
        let reply = response(part(&app, &path, &owner), 200).await;
        assert_eq!(
            reply.headers()[header::CONTENT_TYPE],
            "application/octet-stream"
        );
        assert_eq!(reply.headers()["x-content-type-options"], "nosniff");
        let disposition = reply.headers()[header::CONTENT_DISPOSITION]
            .to_str()
            .unwrap();
        assert!(disposition.starts_with("attachment; filename*=UTF-8''"));
        if example["part"] == index {
            assert_eq!(
                disposition,
                "attachment; filename*=UTF-8''d%C3%A9mo_preview.html"
            );
        }
        if index == 9 {
            assert_eq!(disposition, "attachment; filename*=UTF-8''document.pdf");
        }
        assert_eq!(&reply.bytes().await.unwrap()[..], bytes);
    }
}

/// A local draft and its server mirror count once, even when the provider rewrites
/// its Message-ID. Independent server copies still expose their own attachments.
#[tokio::test]
async fn combined_drafts_and_outbox_include_unmirrored_provider_files() {
    let mut app = App::new();
    app.start("--http-only").await;
    let (owner, other) = app.users().await;
    let drafts = "/api/mail-queue?queue=drafts";
    let outbox = "/api/mail-queue?queue=outbox";
    app.get(drafts, None, 401).await;
    app.get(drafts, Some(&owner), 200).await;
    let db = app.db(Some(&owner)).await;
    sqlx::raw_sql(r#"
        INSERT INTO accounts(id,type,label) VALUES(1,'mail','fixture');
        INSERT INTO folders(id,account_id,path,name,role,uid_validity) VALUES
          (10,1,'Drafts','Drafts','drafts',42),(20,1,'Outbox','Outbox','outbox',42);
        INSERT INTO drafts(id,account_id,fields,message_id,state,created_at,updated_at,mirror_folder_id,mirror_uid_validity,mirror_uid,mirror_phase)
        VALUES ('local',1,'{"to":["one@example.test"],"subject":"Local note","text":"Local"}',
                '<draft@example.test>','draft',1000,2000,10,42,3,'confirmed'),
               ('scheduled',1,'{"to":["two@example.test"],"subject":"Waiting","text":"Queued"}',
                '<send@example.test>','queued',1000,3000,NULL,NULL,NULL,NULL);
        INSERT INTO draft_attachments(id,draft_id,filename,content_type,data)
          VALUES('part','local','local.txt','text/plain',x'41');
        INSERT INTO messages(id,identity,message_id,subject,size) VALUES
          (1,'one','provider@example.test','Provider note',1),
          (2,'two','pending@example.test','Provider pending',1),
          (3,'three','rewritten@example.test','Remote mirror',1),
          (4,'four','send@example.test','Outgoing copy',1);
        INSERT INTO placements(id,message_id,folder_id,uid_validity,uid,sent_at)
          VALUES(11,1,10,42,1,5),(12,2,20,42,2,1),(13,3,10,42,3,7),(14,4,20,42,4,8);
        INSERT INTO message_addresses(message_id,role,position,address) VALUES(1,'cc',0,'copied@example.test');
        INSERT INTO attachments(message_id,part,filename,content_type,inline,data)
          VALUES(1,0,'provider.txt','text/plain',0,x'42');
    "#).execute(&db).await.unwrap();
    let first = app
        .get(&format!("{drafts}&limit=1"), Some(&owner), 200)
        .await;
    assert_eq!(first["total"], 2);
    assert_eq!(first["nextOffset"], 1);
    let provider = &first["messages"][0];
    assert_eq!(provider["kind"], "message");
    assert_eq!(provider["placementId"], 11);
    assert_eq!(provider["messageId"], 1);
    assert_eq!(provider["attachmentCount"], 1);
    let second = app
        .get(&format!("{drafts}&offset=1"), Some(&owner), 200)
        .await;
    assert_eq!(second["messages"][0]["draftId"], "local");
    assert_eq!(second["messages"][0]["attachmentCount"], 1);
    assert!(second["nextOffset"].is_null());
    let matched = app
        .get(&format!("{drafts}&query=COPIED"), Some(&owner), 200)
        .await;
    assert_eq!(matched["total"], 1);
    assert_eq!(matched["messages"][0], *provider);
    let sending = app.get(outbox, Some(&owner), 200).await;
    assert_eq!(sending["total"], 2);
    assert_eq!(sending["messages"][0]["state"], "queued");
    assert_eq!(sending["messages"][0]["draftId"], "scheduled");
    assert_eq!(sending["messages"][1]["placementId"], 12);
    for path in [drafts, outbox] {
        assert_eq!(app.get(path, Some(&other), 200).await["total"], 0);
        app.get(&format!("{path}&limit=0"), Some(&owner), 400).await;
    }
}

#[tokio::test]
async fn copies_share_the_cache_and_disappear_when_no_current_placement_remains() {
    let mut app = App::new();
    app.start("--http-only").await;
    let owner = app.register("copies").await;
    app.get("/api/messages", Some(&owner), 200).await;
    let db = app.db(Some(&owner)).await;
    sqlx::raw_sql(r#"
        INSERT INTO accounts(id,type,label) VALUES(1,'mail','fixture');
        INSERT INTO folders(id,account_id,path,name,role,uid_validity) VALUES
          (2,1,'INBOX','Inbox','inbox',42),(3,1,'Archive','Archive','archive',42);
        INSERT INTO messages(id,identity,size,text,headers,from_name,from_address,has_attachments,body_cached)
          VALUES(7,'shared',2,'Hi','{"x-extra":["one","two"]}','Test','test@example.test',1,1);
        INSERT INTO message_addresses(message_id,role,position,name,address)
          VALUES(7,'to',0,'Reader','reader@example.test'),(7,'reply_to',0,'','reply@example.test');
        INSERT INTO placements(id,message_id,folder_id,uid_validity,uid,sent_at,seen,flagged,keywords)
          VALUES(81,7,2,42,1,1,0,1,'["Project","tag-mirror"]'),(82,7,3,42,2,2,1,0,'[]');
        INSERT INTO attachments(message_id,part,filename,content_type,inline,data)
          VALUES(7,0,'shared.txt','text/plain',0,x'4869');
        INSERT INTO message_sources(message_id,raw) VALUES(7,x'4869');
        INSERT INTO tags(id,name,color,mirror_keyword) VALUES(1,'Sample','blue','TAG-MIRROR');
        INSERT INTO message_tags(message_id,tag_id,source,state) VALUES(7,1,'manual','accepted');
        INSERT INTO message_search(rowid,sender,recipients,text)
          VALUES(7,'Test','Reader reader@example.test','Hi');
    "#).execute(&db).await.unwrap();
    let page = app
        .get(
            "/api/messages?tagId=1&query=read&mode=keyword",
            Some(&owner),
            200,
        )
        .await;
    assert_eq!(page["total"], 2);
    assert_eq!(page["unread"], 1);
    let list = elements(&page["messages"]);
    assert_eq!(list[0]["id"], 7);
    assert_eq!(list[0]["placementId"], 81);
    assert_eq!(list[0]["serverKeywords"], json!(["Project"]));
    assert_eq!(list[1]["placementId"], 82);
    assert_eq!(list[0]["attachments"], list[1]["attachments"]);
    assert_eq!(list[0]["tags"], list[1]["tags"]);
    // Embeddings default to disabled. A semantic-only query reports the conflict
    // while hybrid search still returns the local index results.
    app.get("/api/messages?query=read&mode=semantic", Some(&owner), 409)
        .await;
    let hybrid = app
        .get(
            "/api/messages?tagId=1&query=read&mode=hybrid",
            Some(&owner),
            200,
        )
        .await;
    assert_eq!(hybrid["mode"], "keyword");
    assert_eq!(hybrid["messages"], page["messages"]);
    assert_eq!(elements(&hybrid["warnings"]).len(), 1);
    let selected = app.get(
        "/api/messages?accountId=1&folderId=2&flagged=true&unread=true&hasAttachments=true&keyword=project",
        Some(&owner),
        200,
    ).await;
    assert_eq!(selected["messages"], json!([list[0]]));
    let detail = app.get("/api/messages/7?length=1", Some(&owner), 200).await;
    assert_eq!(detail["nextOffset"], 1);
    assert_eq!(detail["headers"]["x-extra"], json!(["one", "two"]));
    assert_eq!(detail["placements"][0]["seen"], false);
    assert_eq!(detail["placements"][1]["seen"], true);
    assert_eq!(elements(&detail["addresses"]).len(), 2);
    assert_eq!(detail["addresses"][0]["role"], "reply_to");
    let folders = app.get("/api/folders", Some(&owner), 200).await;
    assert_eq!(folders[0]["unread"], 1);
    assert_eq!(folders[1]["unread"], 0);
    sqlx::raw_sql(
        "DELETE FROM placements WHERE id=81; UPDATE folders SET uid_validity=99 WHERE id=3;",
    )
    .execute(&db)
    .await
    .unwrap();
    for suffix in [
        "",
        "/source",
        "/attachments/0",
        "/attachments/0?preview=1",
        "/inspect",
        "/card-images",
    ] {
        app.get(&format!("/api/messages/7{suffix}"), Some(&owner), 404)
            .await;
    }
    assert_eq!(
        app.get("/api/messages?query=read", Some(&owner), 200).await["total"],
        0
    );
    assert_eq!(app.get("/api/files", Some(&owner), 200).await["total"], 0);
}
