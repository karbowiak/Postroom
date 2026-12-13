use std::{collections::HashSet, io::Read as _};

use anyhow::Result;
use flate2::read::DeflateDecoder;
use tokio_util::sync::CancellationToken;

use super::{
    archive::ZipWriter,
    content::{self, Names},
    sealed::{self, CHUNK, Sealer},
    *,
};

/// The entries of a ZIP archive, by name, read from its central directory and checked against
/// their checksums. Reads the ZIP64 records too.
pub(super) fn unzip(archive: &[u8]) -> Vec<(String, Vec<u8>)> {
    let u16_at = |at: usize| u16::from_le_bytes(archive[at..at + 2].try_into().unwrap());
    let u32_at = |at: usize| u32::from_le_bytes(archive[at..at + 4].try_into().unwrap());
    let u64_at = |at: usize| u64::from_le_bytes(archive[at..at + 8].try_into().unwrap());
    let end = archive.len() - 22;
    assert_eq!(u32_at(end), 0x0605_4b50, "end of central directory");
    let (mut count, mut offset) = (u64::from(u16_at(end + 10)), u64::from(u32_at(end + 16)));
    if count == 0xFFFF || offset == 0xFFFF_FFFF {
        assert_eq!(u32_at(end - 20), 0x0706_4b50, "ZIP64 locator");
        let record = u64_at(end - 12) as usize;
        assert_eq!(u32_at(record), 0x0606_4b50, "ZIP64 end record");
        count = u64_at(record + 32);
        offset = u64_at(record + 48);
    }
    let mut at = offset as usize;
    let mut entries = Vec::new();
    for _ in 0..count {
        assert_eq!(u32_at(at), 0x0201_4b50, "central header");
        assert_eq!(u16_at(at + 10), 8, "deflated");
        let crc = u32_at(at + 16);
        let (mut compressed, mut size, mut local) = (
            u64::from(u32_at(at + 20)),
            u64::from(u32_at(at + 24)),
            u64::from(u32_at(at + 42)),
        );
        let (name_length, extra_length, comment_length) = (
            u16_at(at + 28) as usize,
            u16_at(at + 30) as usize,
            u16_at(at + 32) as usize,
        );
        let name = String::from_utf8(archive[at + 46..at + 46 + name_length].to_vec()).unwrap();
        if extra_length > 0 {
            let extra = at + 46 + name_length;
            assert_eq!(u16_at(extra), 1, "ZIP64 extra field");
            size = u64_at(extra + 4);
            compressed = u64_at(extra + 12);
            local = u64_at(extra + 20);
        }
        let local = local as usize;
        assert_eq!(u32_at(local), 0x0403_4b50, "local header");
        let data = local + 30 + u16_at(local + 26) as usize + u16_at(local + 28) as usize;
        let mut plain = Vec::new();
        DeflateDecoder::new(&archive[data..data + compressed as usize])
            .read_to_end(&mut plain)
            .unwrap();
        assert_eq!(plain.len() as u64, size, "{name}");
        assert_eq!(crc32fast::hash(&plain), crc, "{name}");
        entries.push((name, plain));
        at += 46 + name_length + extra_length + comment_length;
    }
    entries
}

fn noon() -> jiff::civil::DateTime {
    jiff::civil::date(2026, 12, 7).at(11, 0, 0, 0)
}

fn zip(limit: Option<u64>, files: &[(&str, &[u8])]) -> Vec<u8> {
    let mut writer = ZipWriter::new(Vec::new(), noon());
    if let Some(limit) = limit {
        writer = writer.with_limit(limit);
    }
    for (name, data) in files {
        writer.start(name).unwrap();
        writer.write(data).unwrap();
    }
    let (bytes, length) = writer.finish().unwrap();
    assert_eq!(bytes.len() as u64, length);
    bytes
}

#[test]
fn zip_entries_read_back_with_and_without_zip64_records() {
    let big: Vec<u8> = (0..200_000_u32).flat_map(|n| n.to_le_bytes()).collect();
    let files: [(&str, &[u8]); 4] = [
        ("README.txt", b"Synthetic readme\n"),
        ("mail/Work/INBOX.mbox", &big),
        ("calendars/Ø & 🗓.ics", b""),
        ("contacts/Personal.vcf", b"BEGIN:VCARD\r\nEND:VCARD\r\n"),
    ];
    for limit in [None, Some(10)] {
        let entries = unzip(&zip(limit, &files));
        assert_eq!(entries.len(), files.len());
        for ((name, data), (expected_name, expected)) in entries.iter().zip(files) {
            assert_eq!(name, expected_name);
            assert_eq!(data, expected);
        }
    }
}

#[test]
fn sealed_files_open_only_whole_and_with_their_key() -> Result<()> {
    let root = tempfile::tempdir()?;
    let key = sealed::new_key()?;
    for length in [0, 1, CHUNK - 1, CHUNK, CHUNK + 1, 3 * CHUNK] {
        let plain: Vec<u8> = (0..length).map(|n| (n % 251) as u8).collect();
        let mut sealer = Sealer::new(Vec::new(), &key)?;
        std::io::Write::write_all(&mut sealer, &plain)?;
        let file = sealer.finish()?;
        assert_eq!(sealed::plain_length(file.len() as u64), Some(length as u64));
        let read = |bytes: &[u8], key: [u8; 32]| {
            let path = root.path().join("sealed");
            std::fs::write(&path, bytes).unwrap();
            let bytes = bytes.len() as u64;
            tokio::runtime::Runtime::new()
                .unwrap()
                .block_on(async move {
                    let file = tokio::fs::File::open(&path).await?;
                    let mut opener = sealed::Opener::new(file, bytes, &key).await?;
                    let mut out = Vec::new();
                    while let Some(chunk) = opener.next().await? {
                        out.extend(chunk);
                    }
                    anyhow::Ok(out)
                })
        };
        assert_eq!(read(&file, key)?, plain);
        assert!(read(&file, sealed::new_key()?).is_err(), "another key");
        let mut tampered = file.clone();
        *tampered.last_mut().unwrap() ^= 1;
        assert!(read(&tampered, key).is_err(), "a changed byte");
        if length > CHUNK {
            // Cut after the first chunk: that chunk is not marked last.
            assert!(read(&file[..23 + CHUNK + 16], key).is_err(), "cut off");
        }
    }
    Ok(())
}

#[test]
fn wrapped_keys_open_only_for_their_user_and_export() -> Result<()> {
    let master = [7; 32];
    let key = sealed::new_key()?;
    let export = "0123456789abcdef0123456789abcdef";
    let wrapped = sealed::wrap(&master, 3, export, &key)?;
    assert!(!wrapped.windows(32).any(|window| window == key));
    assert_eq!(sealed::unwrap(&master, 3, export, &wrapped)?, key);
    assert!(sealed::unwrap(&master, 4, export, &wrapped).is_err());
    assert!(sealed::unwrap(&master, 3, &export.replace('0', "1"), &wrapped).is_err());
    assert!(sealed::unwrap(&[8; 32], 3, export, &wrapped).is_err());
    Ok(())
}

/// The messages of an mboxrd file, unquoted.
fn read_mbox(mbox: &[u8]) -> Vec<Vec<u8>> {
    let mut messages: Vec<Vec<u8>> = Vec::new();
    for line in mbox.split_inclusive(|byte| *byte == b'\n') {
        if line.starts_with(b"From ") {
            messages.push(Vec::new());
            continue;
        }
        let message = messages.last_mut().expect("a From line first");
        let quoted = line.iter().take_while(|byte| **byte == b'>').count();
        if quoted > 0 && line[quoted..].starts_with(b"From ") {
            message.extend_from_slice(&line[1..]);
        } else {
            message.extend_from_slice(line);
        }
    }
    for message in &mut messages {
        // The blank line that ends each message.
        assert_eq!(message.pop(), Some(b'\n'));
    }
    messages
}

#[test]
fn mbox_quotes_from_lines_and_gives_back_each_source() {
    let sources: [&[u8]; 3] = [
        b"From: a@example.test\r\nSubject: One\r\n\r\nFrom here on\r\n>From there\r\n>>From afar\r\nFromage\r\n",
        b"Subject: No final line end\n\nFrom the start",
        b"Subject: Blank lines\n\n\n\nFrom \n",
    ];
    let mut mbox = Vec::new();
    for (n, source) in sources.iter().enumerate() {
        content::mbox_message(
            if n == 1 {
                "two words@x"
            } else {
                "a@example.test"
            },
            1_796_641_200,
            source,
            &mut mbox,
        );
    }
    let text = String::from_utf8_lossy(&mbox);
    assert!(text.starts_with("From a@example.test Mon Dec  7 11:00:00 2026\n"));
    assert!(text.contains("\nFrom MAILER-DAEMON Mon Dec  7 11:00:00 2026\n"));
    assert!(text.contains("\r\n>From here on\r\n>>From there\r\n>>>From afar\r\nFromage"));
    let read = read_mbox(&mbox);
    assert_eq!(read.len(), 3);
    assert_eq!(read[0], sources[0]);
    // A source without a final line end gains one.
    assert_eq!(read[1], [sources[1], b"\n"].concat());
    assert_eq!(read[2], sources[2]);
}

#[test]
fn calendars_merge_components_and_keep_one_copy_of_each_time_zone() {
    let zone = "BEGIN:VTIMEZONE\r\nTZID:Europe/Copenhagen\r\nBEGIN:STANDARD\r\nDTSTART:19701025T030000\r\nTZOFFSETFROM:+0200\r\nTZOFFSETTO:+0100\r\nEND:STANDARD\r\nEND:VTIMEZONE\r\n";
    let event = |uid: &str| {
        format!(
            "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Fixture//EN\r\n{zone}BEGIN:VEVENT\r\nUID:{uid}\r\nDTSTART;TZID=Europe/Copenhagen:20261207T100000\r\nSUMMARY:A long summary that is folded\r\n  onto a second line\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
        )
    };
    let mut zones = HashSet::new();
    let first = content::calendar_components(&event("one"), &mut zones).unwrap();
    let second =
        content::calendar_components(&event("two").replace("\r\n", "\n"), &mut zones).unwrap();
    assert!(first.starts_with("BEGIN:VTIMEZONE\r\n"));
    assert!(first.contains("SUMMARY:A long summary that is folded\r\n  onto a second line\r\n"));
    assert!(!second.contains("VTIMEZONE"), "{second}");
    assert!(second.contains("UID:two\r\n"));
    assert!(!first.contains("PRODID") && !first.contains("VERSION"));
    for broken in [
        "BEGIN:VEVENT\r\nEND:VEVENT\r\n",
        "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:x\r\n",
        "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\nBEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n",
        "",
    ] {
        assert!(
            content::calendar_components(broken, &mut zones).is_none(),
            "{broken}"
        );
    }
}

#[test]
fn vcards_keep_their_lines_with_crlf_ends() {
    let card = "BEGIN:VCARD\nVERSION:4.0\nFN:Åse Example\nNOTE:Folded\n  note\nEND:VCARD\n";
    assert_eq!(
        content::vcard(card).unwrap(),
        "BEGIN:VCARD\r\nVERSION:4.0\r\nFN:Åse Example\r\nNOTE:Folded\r\n  note\r\nEND:VCARD\r\n"
    );
    assert!(content::vcard("BEGIN:VCARD\r\nFN:Open\r\n").is_none());
    assert!(content::vcard("BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n").is_none());
}

#[test]
fn names_are_safe_and_unique() {
    assert_eq!(
        content::safe_part("Work / Home: 2026?", "x"),
        "Work _ Home_ 2026_"
    );
    assert_eq!(content::safe_part("..", "Mail"), "Mail");
    assert_eq!(content::safe_part(" .hidden. ", "x"), "hidden");
    assert_eq!(content::safe_part("con", "x"), "_con");
    assert_eq!(content::safe_part("LPT1.txt", "x"), "_LPT1.txt");
    assert_eq!(content::safe_part("a\u{0}b\nc", "x"), "a_b_c");
    assert!(content::safe_part(&"å".repeat(200), "x").len() <= 120);
    assert_eq!(
        content::folder_path("INBOX/Projects/../2026", Some("/")),
        "INBOX/Projects/_/2026"
    );
    assert_eq!(content::folder_path("INBOX.Sub", None), "INBOX.Sub");
    let mut names = Names::default();
    assert_eq!(names.unique("mail", "Work", ""), "mail/Work");
    assert_eq!(names.unique("mail", "work", ""), "mail/work (2)");
    assert_eq!(
        names.unique("mail/Work", "INBOX", "mbox"),
        "mail/Work/INBOX.mbox"
    );
    assert_eq!(
        names.unique("mail/Work", "INBOX", "mbox"),
        "mail/Work/INBOX (2).mbox"
    );
}

/// A synthetic mailbox: two accounts with folders, messages with and without a stored body, a
/// calendar and an address book.
async fn seed(db: &SqlitePool) -> Result<()> {
    sqlx::raw_sql(
        "INSERT INTO accounts(id,type,label,secret) VALUES
           (1,'mail','Work',X'00112233'),(2,'mail','Work',NULL),(3,'caldav','Calendars',NULL);
         INSERT INTO folders(id,account_id,path,name,delimiter,role,uid_validity) VALUES
           (1,1,'INBOX','INBOX','/','inbox',7),(2,1,'INBOX/Projects','INBOX/Projects','/',NULL,7),
           (3,2,'INBOX','INBOX','/','inbox',9);
         INSERT INTO messages(id,identity,size,body_cached,from_address,sent_at) VALUES
           (1,'one',10,1,'a@example.test',1796641200),(2,'two',10,0,'b@example.test',1796641200),
           (3,'three',10,1,'c@example.test',1796641200);
         INSERT INTO message_sources(message_id,raw) VALUES
           (1,CAST('Subject: One' || char(13,10,13,10) || 'From the start' || char(13,10) AS BLOB)),
           (3,CAST('Subject: Three' || char(13,10,13,10) || 'Body' || char(13,10) AS BLOB));
         INSERT INTO placements(message_id,folder_id,uid_validity,uid) VALUES
           (1,1,7,1),(2,1,7,2),(3,2,7,1),(1,3,9,4);
         INSERT INTO collections(id,account_id,kind,url,name) VALUES
           (1,3,'calendar','/c/','Home'),(2,3,'address_book','/a/','People');
         INSERT INTO items(collection_id,url,raw,summary) VALUES
           (1,'/c/1.ics','BEGIN:VCALENDAR' || char(13,10) || 'BEGIN:VEVENT' || char(13,10) || 'UID:1' || char(13,10) || 'END:VEVENT' || char(13,10) || 'END:VCALENDAR' || char(13,10),'{}'),
           (1,'/c/2.ics','not a calendar','{}'),
           (2,'/a/1.vcf','BEGIN:VCARD' || char(13,10) || 'FN:Synthetic' || char(13,10) || 'END:VCARD' || char(13,10),'{}');",
    )
    .execute(db)
    .await?;
    Ok(())
}

async fn open_archive(store: &Store, user: i64, row: &Row) -> Result<Vec<u8>> {
    let master = secrets::existing_master_key(store.root())?;
    let key = sealed::unwrap(&master, user, &row.id, row.wrapped_key.as_deref().unwrap())?;
    let path = file_path(store.root(), user, &row.id);
    let length = tokio::fs::metadata(&path).await?.len();
    let mut opener = sealed::Opener::new(tokio::fs::File::open(&path).await?, length, &key).await?;
    let mut archive = Vec::new();
    while let Some(chunk) = opener.next().await? {
        archive.extend(chunk);
    }
    Ok(archive)
}

#[tokio::test]
async fn a_build_writes_the_archive_and_the_clean_up_expires_it() -> Result<()> {
    let root = tempfile::tempdir()?;
    let store = Store::open(root.path().to_owned()).await?;
    let user = store.provision("exporter").await?;
    let mailbox = store.mailbox(user).await?;
    let db = &mailbox.db;
    seed(db).await?;
    let id = Uuid::new_v4().simple().to_string();
    sqlx::query(
        "INSERT INTO exports(id,user_id,state,created_at,expires_at) VALUES (?,?,'building',0,?)",
    )
    .bind(&id)
    .bind(user)
    .bind(LIFETIME_MS)
    .execute(db)
    .await?;
    assert!(
        run(&store, db, user, &id, &CancellationToken::new())
            .await
            .is_ok()
    );
    let row = find(db, user).await?.unwrap();
    assert_eq!(row.state, ExportState::Ready);
    assert_eq!((row.progress_done, row.progress_total), (7, 7));
    let path = file_path(store.root(), user, &id);
    let stored = std::fs::read(&path)?;
    assert!(!stored.windows(5).any(|window| window == b"From "));
    let archive = open_archive(&store, user, &row).await?;
    assert_eq!(row.size, Some(archive.len() as i64));
    let entries = unzip(&archive);
    let names: Vec<&str> = entries.iter().map(|(name, _)| name.as_str()).collect();
    assert_eq!(
        names,
        [
            "mail/Work/INBOX.mbox",
            "mail/Work/INBOX/Projects.mbox",
            "mail/Work (2)/INBOX.mbox",
            "calendars/Home.ics",
            "contacts/People.vcf",
            "README.txt",
        ]
    );
    let inbox = read_mbox(&entries[0].1);
    assert_eq!(inbox, [b"Subject: One\r\n\r\nFrom the start\r\n".to_vec()]);
    let readme = String::from_utf8(entries[5].1.clone())?;
    assert!(
        readme.contains("INBOX: 1 message, 1 message left out (no stored body)"),
        "{readme}"
    );
    assert!(
        readme.contains("Home: 1 item, 1 item left out (not a complete object)"),
        "{readme}"
    );
    assert!(readme.contains(&format!("Postroom version: {}", env!("CARGO_PKG_VERSION"))));
    let calendar = String::from_utf8(entries[3].1.clone())?;
    assert!(calendar.starts_with("BEGIN:VCALENDAR\r\n") && calendar.ends_with("END:VCALENDAR\r\n"));

    // Another user cannot open it: the key is bound to the user.
    let master = secrets::existing_master_key(store.root())?;
    assert!(sealed::unwrap(&master, user + 1, &id, row.wrapped_key.as_deref().unwrap()).is_err());

    // A file no export owns goes at the next clean-up; the ready export stays.
    let stray = directory(store.root(), user).join("stray.zip.sealed");
    std::fs::write(&stray, b"left behind")?;
    assert_eq!(clean_up(&store).await?, 0);
    assert!(!stray.exists() && path.exists());

    sqlx::query("UPDATE exports SET expires_at=1")
        .execute(db)
        .await?;
    assert_eq!(
        find(db, user).await?.unwrap().state(auth::now()),
        ExportState::Expired
    );
    assert_eq!(clean_up(&store).await?, 1);
    let row = find(db, user).await?.unwrap();
    assert_eq!(row.state, ExportState::Expired);
    assert!(row.wrapped_key.is_none());
    assert!(!path.exists());
    Ok(())
}

#[tokio::test]
async fn a_cancelled_or_abandoned_build_leaves_nothing() -> Result<()> {
    let root = tempfile::tempdir()?;
    let store = Store::open(root.path().to_owned()).await?;
    let user = store.provision("canceller").await?;
    let mailbox = store.mailbox(user).await?;
    let db = &mailbox.db;
    seed(db).await?;
    let id = Uuid::new_v4().simple().to_string();
    // No row: the export was cancelled before its job ran.
    assert!(matches!(
        run(&store, db, user, &id, &CancellationToken::new()).await,
        Err(Stop::Cancelled)
    ));
    // A stopped worker interrupts the build.
    sqlx::query(
        "INSERT INTO exports(id,user_id,state,created_at,expires_at) VALUES (?,?,'building',0,1)",
    )
    .bind(&id)
    .bind(user)
    .execute(db)
    .await?;
    let stop = CancellationToken::new();
    stop.cancel();
    assert!(matches!(
        run(&store, db, user, &id, &stop).await,
        Err(Stop::Interrupted)
    ));
    // A build whose job is gone fails at the clean-up, and loses its key and file.
    sqlx::query("UPDATE exports SET job_id=12345")
        .execute(db)
        .await?;
    std::fs::write(file_path(store.root(), user, &id), b"partial")?;
    assert_eq!(clean_up(&store).await?, 1);
    let row = find(db, user).await?.unwrap();
    assert_eq!(row.state, ExportState::Failed);
    assert!(row.wrapped_key.is_none() && row.error.is_some());
    assert!(!file_path(store.root(), user, &id).exists());
    Ok(())
}
