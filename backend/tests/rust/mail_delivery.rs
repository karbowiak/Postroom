use std::{
    collections::BTreeMap,
    io,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use mail_parser::MessageParser;
use reqwest::Method;
use serde_json::{Value, json};
use sqlx::SqlitePool;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};

use crate::{
    imap_http::{PASSWORD, provider_env},
    provider::Peer,
    smtp::Smtp,
    support::{App, Process, User, eventually, fixture_secrets, string},
};

const DRAFTS: &str = "/api/drafts";
const COPY_HEADER: &str = "X-Postroom-Draft-Copy";
const ORIGINAL: &str = "From: recipient@example.test\r\nTo: owner@example.test\r\nMessage-ID: <original@example.test>\r\nSubject: Synthetic original\r\n\r\nOriginal fixture body.\r\n";
const LIMIT: Duration = Duration::from_secs(17);

type Mailbox = BTreeMap<u32, (String, Vec<String>)>;

struct Mail {
    folders: BTreeMap<String, Mailbox>,
    validities: BTreeMap<String, u32>,
    next_uid: u32,
    appends: Vec<(String, u32)>,
    expunges: Vec<u32>,
    answers: Vec<(String, u32)>,
    drop_append: bool,
    drop_answer: bool,
    hidden_uid: Option<u32>,
}

struct MailPeer {
    connections: AtomicUsize,
    mail: Mutex<Mail>,
}

impl MailPeer {
    async fn start(inbox: Mailbox, drafts: Mailbox) -> (Peer, Arc<Self>) {
        let state = Arc::new(Self {
            connections: AtomicUsize::new(0),
            mail: Mutex::new(Mail {
                folders: BTreeMap::from([
                    ("INBOX".into(), inbox),
                    ("Drafts".into(), drafts),
                    ("Sent".into(), Mailbox::new()),
                ]),
                validities: BTreeMap::from([
                    ("INBOX".into(), 42),
                    ("Drafts".into(), 19),
                    ("Sent".into(), 21),
                ]),
                next_uid: 20,
                appends: vec![],
                expunges: vec![],
                answers: vec![],
                drop_append: false,
                drop_answer: false,
                hidden_uid: None,
            }),
        });
        let peer = Peer::tls({
            let state = state.clone();
            move |stream| {
                let state = state.clone();
                async move {
                    if let Err(error) = state.session(stream).await {
                        assert!(matches!(
                            error.kind(),
                            io::ErrorKind::BrokenPipe
                                | io::ErrorKind::ConnectionReset
                                | io::ErrorKind::UnexpectedEof
                        ));
                    }
                }
            }
        })
        .await;
        (peer, state)
    }

    async fn session(&self, stream: impl AsyncRead + AsyncWrite + Unpin) -> io::Result<()> {
        self.connections.fetch_add(1, Ordering::SeqCst);
        let mut io = BufReader::new(stream);
        io.write_all(b"* OK fixture ready\r\n").await?;
        let mut line = String::new();
        let mut folder = String::new();
        while io.read_line(&mut line).await? != 0 {
            let (tag, command) = line.trim_end().split_once(' ').unwrap();
            let (reply, completion) = if let Some(append) = command.strip_prefix("APPEND \"") {
                let (destination, literal) = append.split_once("\" (").unwrap();
                let (flags, size) = literal.split_once(") {").unwrap();
                let size = size.strip_suffix('}').unwrap().parse::<usize>().unwrap();
                assert!(matches!(destination, "Drafts" | "Sent"));
                assert!(size < 512 * 1024, "synthetic message unexpectedly large");
                io.write_all(b"+ ready\r\n").await?;
                let mut wire = vec![0; size + 2];
                io.read_exact(&mut wire).await?;
                assert_eq!(&wire[size..], b"\r\n");
                wire.truncate(size);
                let wire = String::from_utf8(wire).unwrap();
                let mut state = self.mail.lock().unwrap();
                state.next_uid += 1;
                let uid = state.next_uid;
                state.folders.get_mut(destination).unwrap().insert(
                    uid,
                    (wire, flags.split_whitespace().map(str::to_owned).collect()),
                );
                state.appends.push((destination.into(), uid));
                if destination == "Drafts" && state.drop_append {
                    state.drop_append = false;
                    state.hidden_uid = Some(uid);
                    return Ok(());
                }
                (
                    String::new(),
                    format!(
                        "OK [APPENDUID {} {uid}] saved",
                        state.validities[destination]
                    ),
                )
            } else {
                let Some(command) = self.command(command, &mut folder) else {
                    return Ok(());
                };
                command
            };
            io.write_all(format!("{reply}{tag} {completion}\r\n").as_bytes())
                .await?;
            if command == "LOGOUT" {
                break;
            }
            line.clear();
        }
        Ok(())
    }

    fn command(&self, command: &str, folder: &mut String) -> Option<(String, String)> {
        let mut state = self.mail.lock().unwrap();
        let mut completion = "OK done".to_owned();
        let reply=match command {
            login if login.starts_with("LOGIN ") => {
                assert_eq!(login,format!("LOGIN \"reader\" \"{PASSWORD}\""),"synthetic fixture login");
                String::new()
            }
            "CAPABILITY"=>"* CAPABILITY IMAP4rev1 SPECIAL-USE UIDPLUS\r\n".into(),
            r#"LIST "" "*" RETURN (SPECIAL-USE)"#=>
                "* LIST () \"/\" \"INBOX\"\r\n* LIST (\\Drafts) \"/\" \"Drafts\"\r\n* LIST (\\Sent) \"/\" \"Sent\"\r\n".into(),
            select if select.starts_with("EXAMINE \"")||select.starts_with("SELECT \"")=>{
                let (method,selected)=select.split_once(" \"").unwrap();
                *folder=selected.strip_suffix('"').unwrap().to_owned();
                let access=if method=="EXAMINE" {"READ-ONLY"} else {"READ-WRITE"};
                completion=format!("OK [{access}] opened");
                format!("* OK [UIDVALIDITY {}] validity\r\n",state.validities[folder])
            }
            search if search.starts_with("UID SEARCH ")=>{
                let condition=search.strip_prefix("UID SEARCH ").unwrap();
                let rows=&state.folders[folder];
                let found:String=rows.iter().filter(|(uid,(wire,_))|{
                    if condition=="ALL" { return true; }
                    let (header,value)=condition.strip_prefix("HEADER ").unwrap().split_once(' ').unwrap();
                    let expected=value.trim_matches('"').to_ascii_lowercase();
                    let message=MessageParser::default().parse(wire.as_bytes()).unwrap();
                    state.hidden_uid!=Some(**uid)&&message.headers().get(header).and_then(|field|std::str::from_utf8(field.raw_value()).ok()).is_some_and(|text|text.to_ascii_lowercase().contains(&expected))
                }).map(|(uid,_)|format!(" {uid}")).collect();
                format!("* SEARCH{found}\r\n")
            }
            fetch if fetch.starts_with("UID FETCH ")=>{
                let (requested,items)=fetch.strip_prefix("UID FETCH ").unwrap().split_once(' ').unwrap();
                requested.split(',').filter_map(|uid|{
                    let uid=uid.parse::<u32>().unwrap();
                    let (wire,flags)=state.folders[folder].get(&uid)?;
                    let metadata=format!("UID {uid} FLAGS ({})",flags.join(" "));
                    let fields=if items=="(UID FLAGS RFC822.SIZE INTERNALDATE)" {
                        format!("{metadata} RFC822.SIZE {} INTERNALDATE \"17-Jul-1996 02:44:25 -0700\"",wire.len())
                    } else if items.starts_with("(UID BODY.PEEK[]<0.") {
                        format!("UID {uid} BODY[]<0> {{{}}}\r\n{wire}",wire.len())
                    } else if items.to_ascii_lowercase().contains(&COPY_HEADER.to_ascii_lowercase()) {
                        let parsed=MessageParser::default().parse(wire.as_bytes()).unwrap();
                        let header=parsed.headers().get(COPY_HEADER).and_then(|field|std::str::from_utf8(field.raw_value()).ok()).map_or_else(||"\r\n".into(),
                            |value|format!("{COPY_HEADER}: {}\r\n\r\n",value.trim()));
                        format!("{metadata} BODY[HEADER.FIELDS ({COPY_HEADER})]<0> {{{}}}\r\n{header}",header.len())
                    } else {
                        assert_eq!(items,"(UID FLAGS)");
                        metadata
                    };
                    Some(format!("* 1 FETCH ({fields})\r\n"))
                }).collect()
            }
            store if store.starts_with("UID STORE ")=>{
                let (uid,flag)=store.strip_prefix("UID STORE ").unwrap().split_once(" +FLAGS.SILENT (").unwrap();
                let uid=uid.parse::<u32>().unwrap();
                let flag=flag.strip_suffix(')').unwrap();
                assert!(matches!(flag,r"\Deleted"|r"\Answered"));
                let flags=&mut state.folders.get_mut(folder).unwrap().get_mut(&uid).unwrap().1;
                if !flags.iter().any(|value|value==flag) { flags.push(flag.into()); }
                if flag==r"\Answered" {
                    state.answers.push((folder.clone(),uid));
                    if state.drop_answer { state.drop_answer=false;return None; }
                }
                String::new()
            }
            expunge if expunge.starts_with("UID EXPUNGE ")=>{
                let uid=expunge.strip_prefix("UID EXPUNGE ").unwrap().parse::<u32>().unwrap();
                let (_,flags)=state.folders.get_mut(folder).unwrap().remove(&uid).unwrap();
                assert!(flags.iter().any(|flag|flag==r"\Deleted"));
                state.expunges.push(uid);
                "* 1 EXPUNGE\r\n".into()
            }
            "LOGOUT"=>"* BYE fixture closing\r\n".into(),
            _=>panic!("unexpected delivery fixture IMAP command {command:?}"),
        };
        Some((reply, completion))
    }
}

async fn create_account(app: &App, owner: &User, peer: &Peer) {
    app.get("/api/drafts", Some(owner), 200).await;
    let db = app.db(Some(owner)).await;
    let secret = fixture_secrets::seal(
        app.path(),
        owner.id.parse().unwrap(),
        "account:1",
        PASSWORD.as_bytes(),
    )
    .unwrap();
    sqlx::query("INSERT INTO accounts(id,type,label,email,host,port,security,username,secret,next_sync_at)
        VALUES(1,'mail','fixture','owner@example.test','127.0.0.1',?,'tls','reader',?,unixepoch()+86400)")
        .bind(peer.port).bind(secret).execute(&db).await.unwrap();
    sqlx::raw_sql("INSERT INTO folders(id,account_id,path,name,role,uid_validity) VALUES
        (1,1,'INBOX','INBOX','inbox',42),(2,1,'Drafts','Drafts','drafts',19),(3,1,'Sent','Sent','sent',21);
        INSERT INTO messages(id,identity,message_id,from_address,subject,text,size,body_cached)
         VALUES(13,'fixture','original@example.test','recipient@example.test','Synthetic original','Original fixture body.',128,1);
        INSERT INTO placements(id,message_id,folder_id,uid_validity,uid,seen) VALUES(20,13,1,42,7,1);")
        .execute(&db).await.unwrap();
    sqlx::query("INSERT INTO message_sources(message_id,raw) VALUES(13,?)")
        .bind(ORIGINAL.as_bytes())
        .execute(&db)
        .await
        .unwrap();
}

async fn worker(app: &App) -> Process {
    let mut process = Process::spawn(
        app.command(["queue:work", "--concurrency", "2"]),
        app.path().join("delivery-worker.log"),
    );
    process.ready("Worker ready").await;
    process
}

async fn stop(mut worker: Process) {
    #[cfg(unix)]
    worker.terminate().await;
    #[cfg(not(unix))]
    worker.child.kill().await.unwrap();
}

async fn tick(app: &App, db: &SqlitePool, server: &SqlitePool) {
    sqlx::raw_sql(
        "UPDATE work SET due_at=0 WHERE kind='mirror';
        UPDATE drafts SET reply_due_at=0 WHERE reply_due_at IS NOT NULL;",
    )
    .execute(db)
    .await
    .unwrap();
    crate::highlights::schedule(app).await;
    eventually("delivery follow-ups finish", LIMIT, || async {
        let count: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM river_job WHERE kind='mail_outbox_followup'
            AND state IN ('available','running','scheduled','retryable','pending')",
        )
        .fetch_one(server)
        .await
        .unwrap();
        (count == 0).then_some(())
    })
    .await;
    let discarded: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM river_job WHERE kind='mail_outbox_followup' AND state='discarded'",
    )
    .fetch_one(server)
    .await
    .unwrap();
    assert_eq!(discarded, 0);
}

#[tokio::test]
async fn outbox_provider_mirrors_drafts_submits_once_and_recovers_lost_acknowledgements() {
    let (imap, state) = MailPeer::start(
        BTreeMap::from([(7, (ORIGINAL.into(), vec![r"\Seen".into()]))]),
        BTreeMap::from([(
            3,
            (
                "Subject: Unrelated draft\r\n\r\n".into(),
                vec![r"\Deleted".into(), r"\Draft".into()],
            ),
        )]),
    )
    .await;
    let (smtp, submission) = Smtp::start().await;
    let mut app = App::new();
    provider_env(&mut app);
    app.start("--http-only").await;
    let owner = app.register("owner").await;
    create_account(&app, &owner, &imap).await;
    let db = app.db(Some(&owner)).await;
    let secret = fixture_secrets::seal(
        app.path(),
        owner.id.parse().unwrap(),
        "account-smtp:1",
        PASSWORD.as_bytes(),
    )
    .unwrap();
    sqlx::query("UPDATE accounts SET smtp_host='127.0.0.1',smtp_port=?,smtp_security='tls',smtp_username='reader',smtp_secret=? WHERE id=1")
        .bind(smtp.port).bind(secret).execute(&db).await.unwrap();
    let process = worker(&app).await;
    let server = app.db(None).await;
    let create = |body| app.write(Method::POST, DRAFTS, Some(&owner), body, 200);
    let draft = create(json!({})).await;
    let id = string(&draft["id"]);
    let path = format!("{DRAFTS}/{id}");
    let status = || app.get(&path, Some(&owner), 200);
    assert_eq!(status().await["mirrorStatus"], "pending");
    tick(&app, &db, &server).await;
    assert_eq!(status().await["mirrorStatus"], "mirrored");
    let first = {
        let state = state.mail.lock().unwrap();
        let [(_, uid)] = state.appends.as_slice() else {
            panic!("{:?}", state.appends)
        };
        *uid
    };
    let edited = app
        .write(
            Method::PUT,
            &path,
            Some(&owner),
            json!({"revision":1,"subject":"Second revision",
        "to":[],"text":"Mirrored only after verification"}),
            200,
        )
        .await;
    assert_eq!(edited["revision"], 2);
    assert_eq!(edited["mirrorStatus"], "pending");
    state.mail.lock().unwrap().drop_append = true;
    tick(&app, &db, &server).await;
    assert_eq!(status().await["mirrorStatus"], "unconfirmed");
    let second = {
        let state = state.mail.lock().unwrap();
        assert_eq!(state.appends.len(), 2);
        assert!(state.expunges.is_empty());
        state.appends[1].1
    };
    tick(&app, &db, &server).await;
    {
        let mut state = state.mail.lock().unwrap();
        assert_eq!(state.appends.len(), 2);
        assert!(state.expunges.is_empty());
        assert_eq!(
            state.folders["Drafts"].keys().copied().collect::<Vec<_>>(),
            [3, first, second]
        );
        state.hidden_uid = None;
    }
    tick(&app, &db, &server).await;
    assert_eq!(status().await["mirrorStatus"], "mirrored");
    {
        let mut locked = state.mail.lock().unwrap();
        assert_eq!(locked.expunges, [first]);
        let (raw, flags) = &locked.folders["Drafts"][&second];
        let message = MessageParser::default().parse(raw.as_bytes()).unwrap();
        assert!(flags.iter().any(|flag| flag == r"\Draft"));
        assert_eq!(message.subject(), Some("Second revision"));
        assert_eq!(
            message.body_text(0).unwrap().trim(),
            "Mirrored only after verification"
        );
        locked.validities.insert("Drafts".into(), 20);
    }
    crate::support::response(app.mutation(Method::DELETE, &path, Some(&owner)), 200).await;
    assert_eq!(create(json!({"id":id})).await["id"], id);
    tick(&app, &db, &server).await;
    assert_eq!(state.mail.lock().unwrap().expunges, [first]);
    assert_eq!(status().await["mirrorStatus"], "pending");
    state
        .mail
        .lock()
        .unwrap()
        .validities
        .insert("Drafts".into(), 19);
    tick(&app, &db, &server).await;
    assert_eq!(status().await["mirrorStatus"], "mirrored");
    {
        let state = state.mail.lock().unwrap();
        assert_eq!(state.expunges, [first, second]);
        assert_eq!(
            state.folders["Drafts"].keys().copied().collect::<Vec<_>>(),
            [3, state.appends.last().unwrap().1]
        );
    }
    crate::support::response(app.mutation(Method::DELETE, &path, Some(&owner)), 200).await;
    tick(&app, &db, &server).await;
    assert_eq!(
        state.mail.lock().unwrap().folders["Drafts"]
            .keys()
            .copied()
            .collect::<Vec<_>>(),
        [3]
    );
    app.write(
        Method::PATCH,
        "/api/configuration/mail/compose",
        Some(&owner),
        json!({"sendDelay":0}),
        200,
    )
    .await;
    let original: i64 =
        sqlx::query_scalar("SELECT p.id FROM placements p JOIN messages m ON m.id=p.message_id WHERE m.message_id='original@example.test'")
            .fetch_one(&db)
            .await
            .unwrap();
    let reply = create(json!({"mode":"reply","placementId":original})).await;
    let path = format!("{DRAFTS}/{}", string(&reply["id"]));
    tick(&app, &db, &server).await;
    assert_eq!(
        app.get(&path, Some(&owner), 200).await["mirrorStatus"],
        "mirrored"
    );
    let copy = {
        let mut state = state.mail.lock().unwrap();
        assert!(state.answers.is_empty());
        state.drop_answer = true;
        state.appends.last().unwrap().1
    };
    app.write(
        Method::POST,
        &format!("{path}/send"),
        Some(&owner),
        json!({"revision":1}),
        200,
    )
    .await;
    eventually("fixture submission completes", LIMIT, || async {
        (app.get(&path, Some(&owner), 200).await["state"] == "sent").then_some(())
    })
    .await;
    {
        let sent = submission.submitted.lock().unwrap();
        let [message] = sent.as_slice() else {
            panic!("expected exactly one SMTP submission")
        };
        assert!(
            MessageParser::default()
                .parse(message)
                .unwrap()
                .headers()
                .get(COPY_HEADER)
                .is_none()
        );
    }
    let flags = || {
        sqlx::query_as::<_, (bool, bool)>("SELECT seen,answered FROM placements WHERE id=?")
            .bind(original)
            .fetch_one(&db)
    };
    tick(&app, &db, &server).await;
    {
        let state = state.mail.lock().unwrap();
        assert_eq!(state.answers, [("INBOX".into(), 7)]);
        assert!(state.expunges.contains(&copy));
    }
    assert_eq!(flags().await.unwrap(), (true, false));
    tick(&app, &db, &server).await;
    assert_eq!(state.mail.lock().unwrap().answers, [("INBOX".into(), 7)]);
    assert_eq!(submission.submitted.lock().unwrap().len(), 1);
    assert_eq!(flags().await.unwrap(), (true, true));
    assert_eq!(state.mail.lock().unwrap().folders["Sent"].len(), 1);
    stop(process).await;
}

#[tokio::test]
async fn explicit_draft_sync_reuses_unconfirmed_append() {
    let (imap, state) = MailPeer::start(BTreeMap::new(), BTreeMap::new()).await;
    let mut app = App::new();
    provider_env(&mut app);
    app.start("--http-only").await;
    let (owner, other) = app.users().await;
    create_account(&app, &owner, &imap).await;
    let db = app.db(Some(&owner)).await;
    let server = app.db(None).await;
    let draft = app
        .write(Method::POST, DRAFTS, Some(&owner), json!({}), 200)
        .await;
    let id = string(&draft["id"]);
    let path = format!("{DRAFTS}/{id}");
    let status = || app.get(&path, Some(&owner), 200);
    app.write(
        Method::PUT,
        &path,
        Some(&owner),
        json!({"revision":1,"to":[],"subject":"Synthetic draft","text":"Fixture draft text"}),
        200,
    )
    .await;
    let sync = |user, revision, expected| {
        let req = app.mutation(
            Method::POST,
            &format!("{path}/mirror?revision={revision}"),
            Some(user),
        );
        async move {
            crate::support::response(req, expected)
                .await
                .json::<Value>()
                .await
                .unwrap()
        }
    };
    sync(&other, 2, 404).await;
    sync(&owner, 1, 409).await;
    let request = sync(&owner, 2, 200).await;
    assert_eq!(request["mirrorStatus"], "pending");
    assert_eq!(request["queued"], true);
    assert_eq!(sync(&owner, 2, 200).await["queued"], false);
    assert!(state.mail.lock().unwrap().appends.is_empty());
    state.mail.lock().unwrap().drop_append = true;
    let process = worker(&app).await;
    eventually("lost mirror acknowledgement",LIMIT,||async {
        let finished:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM river_job WHERE kind='mail_outbox_followup' AND state='completed')").fetch_one(&server).await.unwrap();
        (finished && status().await["mirrorStatus"]=="unconfirmed").then_some(())
    }).await;
    let copy = || {
        sqlx::query_as::<_,(String,i64)>("SELECT mirror_token,due_at FROM drafts d JOIN work w ON w.kind='mirror' AND w.target='draft:'||d.id WHERE d.id=?").bind(id).fetch_one(&db)
    };
    let intent = copy().await.unwrap();
    assert_eq!(sync(&owner, 2, 200).await["queued"], false);
    assert_eq!(copy().await.unwrap(), intent);
    state.mail.lock().unwrap().hidden_uid = None;
    sqlx::query("UPDATE work SET due_at=0 WHERE kind='mirror'")
        .execute(&db)
        .await
        .unwrap();
    assert_eq!(sync(&owner, 2, 200).await["queued"], true);
    eventually("draft readback", LIMIT, || async {
        (status().await["mirrorStatus"] == "mirrored").then_some(())
    })
    .await;
    assert_eq!(sync(&owner, 2, 200).await["queued"], false);
    {
        let locked = state.mail.lock().unwrap();
        assert_eq!(locked.appends.len(), 1);
        let (folder, uid) = &locked.appends[0];
        let (raw, flags) = &locked.folders[folder][uid];
        let parsed = MessageParser::default().parse(raw.as_bytes()).unwrap();
        assert_eq!(parsed.subject(), Some("Synthetic draft"));
        assert_eq!(parsed.body_text(0).unwrap().trim(), "Fixture draft text");
        assert!(flags.iter().any(|flag| flag == r"\Draft"));
    }
    sqlx::query("UPDATE drafts SET state='queued' WHERE id=?")
        .bind(id)
        .execute(&db)
        .await
        .unwrap();
    sync(&owner, 2, 409).await;
    let unavailable = app
        .write(Method::POST, DRAFTS, Some(&other), json!({}), 200)
        .await;
    let result = app
        .write(
            Method::POST,
            &format!("{DRAFTS}/{}/mirror", string(&unavailable["id"])),
            Some(&other),
            json!({}),
            200,
        )
        .await;
    assert_eq!(result["mirrorStatus"], "unavailable");
    assert_eq!(result["queued"], false);
    stop(process).await;
}
