//! The data export: one ZIP archive of the user's own mail (mbox), calendars (iCalendar) and
//! contacts (vCard), encrypted while it waits on the server and bound to its user.

use std::{io::Read as _, path::PathBuf, time::Duration};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use flate2::read::DeflateDecoder;
use mail_parser::{MessageParser, mailbox::mbox::MessageIterator};
use reqwest::{Method, header};
use serde_json::{Value, json};

use crate::support::{App, PASSWORD, Process, User, eventually, fixture_secrets, response, string};

const EXPORT: &str = "/api/account/export";
const IMAP_PASSWORD: &str = "export-fixture-imap-password";
const SMTP_PASSWORD: &str = "export-fixture-smtp-password";
const DAV_PASSWORD: &str = "export-fixture-dav-password";
const TENANT_SUBJECT: &str = "Tenant-only synthetic subject";
const TIMEOUT: Duration = Duration::from_secs(40);

/// Bytes of every value, so a changed byte anywhere shows.
fn attachment() -> Vec<u8> {
    (0..4096_u32).map(|n| (n * 7 % 256) as u8).collect()
}

/// A message with a text part whose lines mbox must quote, and a binary attachment.
fn source_with_attachment() -> Vec<u8> {
    let encoded = STANDARD.encode(attachment());
    let lines: Vec<&str> = encoded
        .as_bytes()
        .chunks(76)
        .map(|chunk| std::str::from_utf8(chunk).unwrap())
        .collect();
    format!(
        "From: Alice Example <alice@example.test>\r\n\
         To: owner@example.test\r\n\
         Subject: Quarterly figures\r\n\
         Message-ID: <export-1@example.test>\r\n\
         Date: Mon, 07 Dec 2026 10:00:00 +0000\r\n\
         MIME-Version: 1.0\r\n\
         Content-Type: multipart/mixed; boundary=\"b1\"\r\n\
         \r\n\
         --b1\r\n\
         Content-Type: text/plain; charset=utf-8\r\n\
         \r\n\
         From the start of this line, mbox needs a quote.\r\n\
         >From an already quoted line.\r\n\
         --b1\r\n\
         Content-Type: application/octet-stream; name=\"figures.bin\"\r\n\
         Content-Disposition: attachment; filename=\"figures.bin\"\r\n\
         Content-Transfer-Encoding: base64\r\n\
         \r\n\
         {}\r\n\
         --b1--\r\n",
        lines.join("\r\n")
    )
    .into_bytes()
}

const ARCHIVED: &[u8] =
    b"From: Bob Example <bob@example.test>\r\nSubject: Archived note\r\n\r\nKept.\r\n";

fn event(uid: &str, summary: &str) -> String {
    format!(
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Fixture//EN\r\n\
         BEGIN:VTIMEZONE\r\nTZID:Europe/Copenhagen\r\nBEGIN:STANDARD\r\nDTSTART:19701025T030000\r\n\
         TZOFFSETFROM:+0200\r\nTZOFFSETTO:+0100\r\nEND:STANDARD\r\nEND:VTIMEZONE\r\n\
         BEGIN:VEVENT\r\nUID:{uid}\r\nDTSTAMP:20261201T090000Z\r\n\
         DTSTART;TZID=Europe/Copenhagen:20261207T100000\r\nSUMMARY:{summary}\r\nEND:VEVENT\r\n\
         END:VCALENDAR\r\n"
    )
}

fn card(uid: &str, name: &str) -> String {
    format!(
        "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:{uid}\r\nFN:{name}\r\nEMAIL:{uid}@example.test\r\nEND:VCARD\r\n"
    )
}

/// The owner's synthetic data: a mail account with sealed passwords, a message with an
/// attachment, a message whose body Postroom never downloaded, an archived message, and a
/// Nextcloud account's calendar and address book.
async fn seed_owner(app: &App, owner: &User) -> Vec<Vec<u8>> {
    app.get(EXPORT, Some(owner), 200).await;
    let id: i64 = owner.id.parse().unwrap();
    let seal = |scope: &str, secret: &str| {
        fixture_secrets::seal(app.path(), id, scope, secret.as_bytes()).unwrap()
    };
    let sealed = vec![
        seal("account:1", IMAP_PASSWORD),
        seal("account-smtp:1", SMTP_PASSWORD),
        seal("account:2", DAV_PASSWORD),
    ];
    let db = app.db(Some(owner)).await;
    sqlx::query(
        "INSERT INTO accounts(id,type,label,email,username,secret,smtp_username,smtp_secret,next_sync_at)
         VALUES (1,'mail','Work mail','owner@example.test','owner-login',?,'owner-login',?,unixepoch()+86400)",
    )
    .bind(&sealed[0])
    .bind(&sealed[1])
    .execute(&db)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO accounts(id,type,label,url,username,secret,next_sync_at)
         VALUES (2,'nextcloud','Cloud','https://cloud.example.test/','owner-login',?,unixepoch()+86400)",
    )
    .bind(&sealed[2])
    .execute(&db)
    .await
    .unwrap();
    sqlx::raw_sql(
        "INSERT INTO folders(id,account_id,path,name,delimiter,role,uid_validity) VALUES
           (1,1,'INBOX','INBOX','/','inbox',11),(2,1,'Archive/2026','Archive/2026','/','archive',12);
         INSERT INTO messages(id,identity,size,body_cached,subject,from_address,sent_at) VALUES
           (1,'with-attachment',6000,1,'Quarterly figures','alice@example.test',1796634000),
           (2,'header:10:never-downloaded',10,0,'Not downloaded','carol@example.test',1796634000),
           (3,'archived',80,1,'Archived note','bob@example.test',1796634000);
         INSERT INTO placements(message_id,folder_id,uid_validity,uid) VALUES
           (1,1,11,1),(2,1,11,2),(3,2,12,1);
         INSERT INTO collections(id,account_id,kind,url,name,writable) VALUES
           (1,2,'calendar','/cal/work/','Work & home',1),(2,2,'address_book','/card/people/','People',1);",
    )
    .execute(&db)
    .await
    .unwrap();
    for (message, raw) in [(1, source_with_attachment()), (3, ARCHIVED.to_vec())] {
        sqlx::query("INSERT INTO message_sources(message_id,raw) VALUES (?,?)")
            .bind(message)
            .bind(raw)
            .execute(&db)
            .await
            .unwrap();
    }
    for (collection, url, raw) in [
        (1, "/cal/work/a.ics", event("planning", "Planning")),
        (1, "/cal/work/b.ics", event("review", "Review")),
        (2, "/card/people/ase.vcf", card("ase", "Åse Example")),
        (2, "/card/people/bob.vcf", card("bob", "Bob Example")),
    ] {
        sqlx::query("INSERT INTO items(collection_id,url,raw,summary) VALUES (?,?,?,'{}')")
            .bind(collection)
            .bind(url)
            .bind(raw)
            .execute(&db)
            .await
            .unwrap();
    }
    sealed
}

/// The tenant's own message, which must never reach the owner's archive.
async fn seed_tenant(app: &App, tenant: &User) {
    app.get(EXPORT, Some(tenant), 200).await;
    let db = app.db(Some(tenant)).await;
    sqlx::raw_sql(
        "INSERT INTO accounts(id,type,label,next_sync_at) VALUES (1,'mail','Tenant mail',unixepoch()+86400);
         INSERT INTO folders(id,account_id,path,name,role,uid_validity) VALUES (1,1,'INBOX','INBOX','inbox',5);
         INSERT INTO messages(id,identity,size,body_cached,subject) VALUES (1,'tenant',60,1,'Tenant-only synthetic subject');
         INSERT INTO message_sources(message_id,raw) VALUES (1,CAST('Subject: Tenant-only synthetic subject' || char(13,10,13,10) || 'Private.' || char(13,10) AS BLOB));
         INSERT INTO placements(message_id,folder_id,uid_validity,uid) VALUES (1,1,5,1);",
    )
    .execute(&db)
    .await
    .unwrap();
}

/// The entries of a ZIP archive, from its central directory, checked against their checksums.
fn unzip(archive: &[u8]) -> Vec<(String, Vec<u8>)> {
    let u16_at = |at: usize| usize::from(u16::from_le_bytes([archive[at], archive[at + 1]]));
    let u32_at = |at: usize| u32::from_le_bytes(archive[at..at + 4].try_into().unwrap());
    let end = archive.len() - 22;
    assert_eq!(u32_at(end), 0x0605_4b50, "end of central directory");
    let mut at = u32_at(end + 16) as usize;
    let mut entries = Vec::new();
    for _ in 0..u16_at(end + 10) {
        assert_eq!(u32_at(at), 0x0201_4b50, "central directory header");
        let (crc, compressed, size) = (u32_at(at + 16), u32_at(at + 20), u32_at(at + 24));
        let (name, extra, comment) = (u16_at(at + 28), u16_at(at + 30), u16_at(at + 32));
        let local = u32_at(at + 42) as usize;
        let data = local + 30 + u16_at(local + 26) + u16_at(local + 28);
        let mut plain = Vec::new();
        DeflateDecoder::new(&archive[data..data + compressed as usize])
            .read_to_end(&mut plain)
            .unwrap();
        assert_eq!(plain.len(), size as usize);
        assert_eq!(crc32fast::hash(&plain), crc);
        let name = String::from_utf8(archive[at + 46..at + 46 + name].to_vec()).unwrap();
        entries.push((name, plain));
        at += 46 + u16_at(at + 28) + extra + comment;
    }
    entries
}

/// The messages of an mboxrd file, as mail-parser's mbox reader gives them back: the envelope
/// sender and time of each `From ` line, and the message with one `>` off each quoted `From `
/// line. A blank line ends each message.
fn mbox_messages(mbox: &[u8]) -> Vec<(String, u64, Vec<u8>)> {
    MessageIterator::new(mbox)
        .map(|message| {
            let message = message.unwrap();
            let mut contents = message.contents().to_vec();
            assert_eq!(
                contents.pop(),
                Some(b'\n'),
                "a blank line ends each message"
            );
            (message.from().to_owned(), message.internal_date(), contents)
        })
        .collect()
}

/// Checks an iCalendar or vCard file's structure: CRLF line ends, and BEGIN and END lines that
/// pair up. Returns how many of each component it holds.
fn components(text: &str) -> std::collections::BTreeMap<String, usize> {
    assert!(text.ends_with("\r\n"));
    assert!(
        !text.replace("\r\n", "").contains(['\r', '\n']),
        "bare line ends"
    );
    let mut open = Vec::new();
    let mut counts = std::collections::BTreeMap::new();
    for line in text.split("\r\n").filter(|line| !line.is_empty()) {
        if let Some(name) = line.strip_prefix("BEGIN:") {
            open.push(name);
            *counts.entry(name.to_owned()).or_default() += 1;
        } else if let Some(name) = line.strip_prefix("END:") {
            assert_eq!(open.pop(), Some(name), "{text}");
        } else {
            assert!(!open.is_empty(), "a line outside every component: {line}");
            assert!(
                line.contains(':') || line.starts_with([' ', '\t']),
                "{line}"
            );
        }
    }
    assert!(open.is_empty(), "{text}");
    counts
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack
        .windows(needle.len())
        .any(|window| window == needle)
}

fn export_file(app: &App, user: &User, id: &str) -> PathBuf {
    app.path()
        .join("users")
        .join(&user.id)
        .join("exports")
        .join(format!("{id}.zip.sealed"))
}

fn download(app: &App, user: &User, id: &str) -> reqwest::RequestBuilder {
    app.request(Method::GET, &format!("{EXPORT}/{id}/download"))
        .header(header::COOKIE, &user.cookie)
}

#[tokio::test]
async fn a_users_export_holds_their_data_in_standard_formats_and_only_they_can_reach_it() {
    let mut app = App::new();
    app.start("--http-only").await;
    let (owner, tenant) = app.users().await;
    let sealed = seed_owner(&app, &owner).await;
    seed_tenant(&app, &tenant).await;
    app.write(
        Method::PATCH,
        "/api/mcp/access",
        Some(&owner),
        json!({"enabled": true}),
        200,
    )
    .await;
    let token = app
        .write(Method::POST, "/api/mcp/token", Some(&owner), json!({}), 200)
        .await;
    let token = string(&token["token"]).to_owned();
    assert_eq!(app.get(EXPORT, Some(&owner), 200).await, Value::Null);

    // Starting an export needs a proof of identity from the last ten minutes.
    let server = app.db(None).await;
    sqlx::query("UPDATE sessions SET verified_at = 0")
        .execute(&server)
        .await
        .unwrap();
    let refused = app
        .write(Method::POST, EXPORT, Some(&owner), json!({}), 403)
        .await;
    assert_eq!(refused["code"], "verification-required");
    assert_eq!(app.get(EXPORT, Some(&owner), 200).await, Value::Null);
    app.write(
        Method::POST,
        "/api/account/verify",
        Some(&owner),
        json!({"password": PASSWORD}),
        200,
    )
    .await;
    let started = app
        .write(Method::POST, EXPORT, Some(&owner), json!({}), 202)
        .await;
    assert_eq!(started["state"], "building");
    let id = string(&started["id"]).to_owned();
    // One export at a time.
    let busy = app
        .write(Method::POST, EXPORT, Some(&owner), json!({}), 409)
        .await;
    assert!(string(&busy["message"]).contains("already being built"));
    let audited: i64 =
        sqlx::query_scalar("SELECT count(*) FROM audit_log WHERE action='account.export'")
            .fetch_one(&server)
            .await
            .unwrap();
    assert_eq!(audited, 1);

    let mut worker = Process::spawn(
        app.command(["queue:work"]),
        app.path().join("export-worker.log"),
    );
    worker.ready("Worker ready").await;
    let ready = eventually("the export", TIMEOUT, || async {
        let export = app.get(EXPORT, Some(&owner), 200).await;
        (export["state"] == "ready").then_some(export)
    })
    .await;
    assert_eq!(ready["id"], id.as_str());
    assert!(ready["progress"].is_null() && ready["error"].is_null());
    assert!(
        ready["expiresAt"].as_i64().unwrap() - ready["finishedAt"].as_i64().unwrap()
            == 7 * 86_400_000
    );
    let file_name = string(&ready["fileName"]).to_owned();
    assert!(
        file_name.starts_with("postroom-export-")
            && file_name.ends_with(".zip")
            && file_name.len() == 30,
        "{file_name}"
    );

    // The other user sees nothing of it, and cannot download or delete it.
    assert_eq!(app.get(EXPORT, Some(&tenant), 200).await, Value::Null);
    response(download(&app, &tenant, &id), 404).await;
    app.write(
        Method::DELETE,
        &format!("{EXPORT}/{id}"),
        Some(&tenant),
        json!({}),
        404,
    )
    .await;
    response(
        app.request(Method::GET, &format!("{EXPORT}/{id}/download")),
        401,
    )
    .await;

    // On the server the archive is encrypted, under a name without the user's address.
    let path = export_file(&app, &owner, &id);
    let names: Vec<String> = std::fs::read_dir(path.parent().unwrap())
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    assert_eq!(names, [format!("{id}.zip.sealed")]);
    let stored = std::fs::read(&path).unwrap();
    for plain in [
        b"From ".as_slice(),
        b"BEGIN:VCARD",
        b"BEGIN:VCALENDAR",
        b"Quarterly figures",
        b"README",
        b"PK\x03\x04",
    ] {
        assert!(
            !contains(&stored, plain),
            "{}",
            String::from_utf8_lossy(plain)
        );
    }
    let db = app.db(Some(&owner)).await;
    let wrapped: Vec<u8> = sqlx::query_scalar("SELECT wrapped_key FROM exports")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(wrapped.len(), 61);

    // The download is the archive in the clear, as often as the user wants it.
    let reply = response(download(&app, &owner, &id), 200).await;
    let headers = reply.headers().clone();
    assert_eq!(headers[header::CONTENT_TYPE], "application/zip");
    assert_eq!(
        headers[header::CONTENT_DISPOSITION],
        format!("attachment; filename=\"{file_name}\"").as_str()
    );
    assert_eq!(headers[header::CACHE_CONTROL], "no-store");
    let archive = reply.bytes().await.unwrap().to_vec();
    assert_eq!(archive.len() as i64, ready["size"].as_i64().unwrap());
    let again = response(download(&app, &owner, &id), 200).await;
    assert_eq!(again.bytes().await.unwrap().as_ref(), archive.as_slice());
    let downloaded: Option<i64> = sqlx::query_scalar("SELECT downloaded_at FROM exports")
        .fetch_one(&db)
        .await
        .unwrap();
    assert!(downloaded.is_some());

    let entries = unzip(&archive);
    let entry = |name: &str| {
        &entries
            .iter()
            .find(|(entry, _)| entry == name)
            .unwrap_or_else(|| {
                panic!(
                    "{name} in {:?}",
                    entries.iter().map(|e| &e.0).collect::<Vec<_>>()
                )
            })
            .1
    };
    assert_eq!(entries.len(), 5);

    // Mail: one mbox per folder, each message its original source, attachments intact. The
    // message without a stored body is left out.
    let inbox = mbox_messages(entry("mail/Work mail/INBOX.mbox"));
    assert_eq!(
        inbox,
        [(
            "alice@example.test".to_owned(),
            1_796_634_000,
            source_with_attachment()
        )]
    );
    let message = MessageParser::default().parse(&inbox[0].2).unwrap();
    assert_eq!(message.subject(), Some("Quarterly figures"));
    let text = message.body_text(0).unwrap();
    assert!(text.contains("\nFrom the start of this line") || text.starts_with("From the start"));
    assert!(text.contains(">From an already quoted line."), "{text}");
    let attached = message.attachments().next().unwrap();
    assert_eq!(attached.attachment_name(), Some("figures.bin"));
    assert_eq!(&*attached.decoded(), attachment().as_slice());
    let archived = mbox_messages(entry("mail/Work mail/Archive/2026.mbox"));
    assert_eq!(archived.len(), 1);
    assert_eq!(archived[0].2, ARCHIVED);

    // Calendars and contacts.
    let calendar = String::from_utf8(entry("calendars/Work & home.ics").clone()).unwrap();
    assert!(calendar.starts_with("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:"));
    assert!(calendar.contains("X-WR-CALNAME:Work & home\r\n"));
    let counts = components(&calendar);
    assert_eq!(counts["VCALENDAR"], 1);
    assert_eq!(counts["VEVENT"], 2);
    assert_eq!(counts["VTIMEZONE"], 1, "one copy of each time zone");
    assert!(calendar.contains("SUMMARY:Planning\r\n") && calendar.contains("SUMMARY:Review\r\n"));
    let contacts = String::from_utf8(entry("contacts/People.vcf").clone()).unwrap();
    assert_eq!(components(&contacts)["VCARD"], 2);
    assert!(contacts.contains("FN:Åse Example\r\n") && contacts.contains("FN:Bob Example\r\n"));

    // The README reports the message left out.
    let readme = String::from_utf8(entry("README.txt").clone()).unwrap();
    assert!(readme.contains(&format!("Postroom version: {}", env!("CARGO_PKG_VERSION"))));
    assert!(readme.contains("Snapshot taken: "));
    assert!(
        readme.contains(
            "INBOX: 1 message, 1 message left out (no stored body) -> mail/Work mail/INBOX.mbox"
        ),
        "{readme}"
    );
    assert!(readme.contains("1 message was left out"), "{readme}");

    // No credential, token or other user's data anywhere in it.
    let cookie = owner.cookie.split_once('=').unwrap().1;
    let mut texts: Vec<&[u8]> = vec![&archive];
    texts.extend(entries.iter().map(|(_, data)| data.as_slice()));
    for text in texts {
        for secret in [
            IMAP_PASSWORD.as_bytes(),
            SMTP_PASSWORD.as_bytes(),
            DAV_PASSWORD.as_bytes(),
            token.as_bytes(),
            cookie.as_bytes(),
            b"owner-login",
            TENANT_SUBJECT.as_bytes(),
        ] {
            assert!(
                !contains(text, secret),
                "{}",
                String::from_utf8_lossy(secret)
            );
        }
        for blob in &sealed {
            assert!(!contains(text, blob));
        }
    }

    // Expiry deletes the archive and its key; the export then shows as expired.
    sqlx::query("UPDATE exports SET expires_at = 1")
        .execute(&db)
        .await
        .unwrap();
    assert_eq!(app.get(EXPORT, Some(&owner), 200).await["state"], "expired");
    response(download(&app, &owner, &id), 409).await;
    assert!(app.run(&["cron:run", "--once"]).await.status.success());
    let (state, key): (String, Option<Vec<u8>>) =
        sqlx::query_as("SELECT state,wrapped_key FROM exports")
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!((state.as_str(), key), ("expired", None));
    assert!(!path.exists());
    let expired = app.get(EXPORT, Some(&owner), 200).await;
    assert_eq!(expired["state"], "expired");
    assert!(expired["size"].is_null());

    // Deleting it clears it.
    let removed = app
        .write(
            Method::DELETE,
            &format!("{EXPORT}/{id}"),
            Some(&owner),
            json!({}),
            200,
        )
        .await;
    assert_eq!(removed["removed"], true);
    assert_eq!(app.get(EXPORT, Some(&owner), 200).await, Value::Null);

    // A cancelled build leaves no file, key or row behind.
    let started = app
        .write(Method::POST, EXPORT, Some(&owner), json!({}), 202)
        .await;
    let cancelled = string(&started["id"]).to_owned();
    app.write(
        Method::DELETE,
        &format!("{EXPORT}/{cancelled}"),
        Some(&owner),
        json!({}),
        200,
    )
    .await;
    assert_eq!(app.get(EXPORT, Some(&owner), 200).await, Value::Null);
    eventually("the cancelled build to end", TIMEOUT, || async {
        let state: String = sqlx::query_scalar(
            "SELECT state FROM river_job WHERE kind='account_export' ORDER BY id DESC LIMIT 1",
        )
        .fetch_one(&server)
        .await
        .unwrap();
        matches!(state.as_str(), "cancelled" | "completed").then_some(())
    })
    .await;
    let left = std::fs::read_dir(path.parent().unwrap()).unwrap().count();
    assert_eq!(left, 0);
    let rows: i64 = sqlx::query_scalar("SELECT count(*) FROM exports")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(rows, 0);
}
