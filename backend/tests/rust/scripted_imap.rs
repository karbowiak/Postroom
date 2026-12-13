use std::{
    io,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use reqwest::Method;
use serde_json::json;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpStream,
    sync::{mpsc, oneshot},
    time::timeout,
};
use tokio_rustls::server::TlsStream;

use crate::{
    imap_fixture::ListPause,
    imap_http::ACCOUNTS,
    provider::{HOST, Peer},
    support::{App, User},
};

const PASSWORD: &str = "fixture-action-password";
const DEADLINE: Duration = Duration::from_secs(8);

pub struct Step {
    pub command: String,
    pub reply: Option<String>,
    literal: Option<Vec<u8>>,
    pub pause: Option<Arc<ListPause>>,
    pub requires_reply: Option<Arc<AtomicBool>>,
    pub record_reply: Option<Arc<AtomicBool>>,
}

pub fn reply(command: impl Into<String>, response: impl Into<String>) -> Step {
    Step {
        command: command.into(),
        reply: Some(response.into()),
        literal: None,
        pause: None,
        requires_reply: None,
        record_reply: None,
    }
}

pub fn disconnect(command: impl Into<String>) -> Step {
    Step {
        command: command.into(),
        reply: None,
        literal: None,
        pause: None,
        requires_reply: None,
        record_reply: None,
    }
}

pub fn accepted(command: impl Into<String>) -> Step {
    reply(command, "{tag} OK done\r\n")
}

pub fn examine(folder: &str, validity: i64) -> Step {
    reply(
        format!("EXAMINE \"{folder}\""),
        format!("* OK [UIDVALIDITY {validity}] opened\r\n{{tag}} OK [READ-ONLY] opened\r\n"),
    )
}

pub fn select(folder: &str, validity: i64) -> Step {
    reply(
        format!("SELECT \"{folder}\""),
        format!("* OK [UIDVALIDITY {validity}] selected\r\n{{tag}} OK [READ-WRITE] selected\r\n"),
    )
}

pub fn capabilities() -> Step {
    reply(
        "CAPABILITY",
        "* CAPABILITY IMAP4rev1 MOVE UIDPLUS\r\n{tag} OK capabilities\r\n",
    )
}

pub fn status(folder: &str, validity: i64) -> Step {
    reply(
        format!("STATUS \"{folder}\" (UIDVALIDITY)"),
        format!("* STATUS {folder} (UIDVALIDITY {validity})\r\n{{tag}} OK status\r\n"),
    )
}

pub fn fetch(uid: i64, flags: &str) -> Step {
    reply(
        format!("UID FETCH {uid} (UID FLAGS)"),
        format!("* 1 FETCH (UID {uid} FLAGS ({flags}))\r\n{{tag}} OK fetched\r\n"),
    )
}

pub fn move_uid(uid: i64, folder: &str, validity: i64, new_uid: i64) -> Step {
    reply(
        format!("UID MOVE {uid} \"{folder}\""),
        format!(
            "* OK [COPYUID {validity} {uid} {new_uid}] mapped\r\n* 1 EXPUNGE\r\n{{tag}} OK moved\r\n"
        ),
    )
}

pub fn search(criteria: &str, uids: &[i64]) -> Step {
    let rows: String = uids.iter().map(|uid| format!(" {uid}")).collect();
    reply(
        format!("UID SEARCH {criteria}"),
        format!("* SEARCH{rows}\r\n{{tag}} OK searched\r\n"),
    )
}

pub fn append(command: String, literal: Vec<u8>, response: Option<String>) -> Step {
    Step {
        command,
        reply: response,
        literal: Some(literal),
        pause: None,
        requires_reply: None,
        record_reply: None,
    }
}

struct Conversation {
    steps: Vec<Step>,
    done: oneshot::Sender<()>,
}

pub struct Scripted {
    pub peer: Peer,
    sender: mpsc::UnboundedSender<Conversation>,
    user: String,
}

impl Scripted {
    pub async fn start(user: &str) -> Self {
        let (sender, receiver) = mpsc::unbounded_channel::<Conversation>();
        let receiver = Arc::new(Mutex::new(receiver));
        let peer = Peer::tls({
            let user = user.to_owned();
            move |stream| {
                let conversation = receiver
                    .lock()
                    .unwrap()
                    .try_recv()
                    .expect("unexpected IMAP fixture connection");
                let user = user.clone();
                async move {
                    timeout(DEADLINE, exchange(stream, &user, conversation.steps))
                        .await
                        .expect("IMAP conversation timed out")
                        .unwrap();
                    let _ = conversation.done.send(());
                }
            }
        })
        .await;
        Self {
            peer,
            sender,
            user: user.into(),
        }
    }

    pub fn expect(&self, steps: Vec<Step>) -> oneshot::Receiver<()> {
        let (done, receiver) = oneshot::channel();
        assert!(self.sender.send(Conversation { steps, done }).is_ok());
        receiver
    }

    pub async fn account(&self, app: &App, owner: &User, folders: serde_json::Value) -> i64 {
        let done = self.expect(vec![examine("INBOX", 42)]);
        let account = app
            .write(
                Method::POST,
                ACCOUNTS,
                Some(owner),
                json!({"type":"mail","label":self.user,"email":"owner@example.test","folders":folders,
                    "imap":{"host":HOST,"port":self.peer.port,"security":"tls","username":self.user,"password":PASSWORD}}),
                200,
            )
            .await;
        finished(done).await;
        account["id"].as_i64().unwrap()
    }
}

pub async fn finished(done: oneshot::Receiver<()>) {
    timeout(DEADLINE, done)
        .await
        .expect("IMAP provider was never contacted")
        .expect("IMAP script failed");
}

async fn exchange(stream: TlsStream<TcpStream>, user: &str, steps: Vec<Step>) -> io::Result<()> {
    let mut stream = BufReader::new(stream);
    stream
        .write_all(b"* OK disposable IMAP fixture\r\n")
        .await?;
    let mut line = String::new();
    let login = reply(
        format!("LOGIN \"{user}\" \"{PASSWORD}\""),
        "{tag} OK authenticated\r\n",
    );
    for step in std::iter::once(login).chain(steps) {
        line.clear();
        assert_ne!(
            stream.read_line(&mut line).await?,
            0,
            "missing {}",
            step.command
        );
        let (tag, command) = line.trim_end().split_once(' ').unwrap();
        assert_eq!(command, step.command, "unexpected provider command");
        if let Some(marker) = step.requires_reply {
            assert!(
                marker.load(Ordering::SeqCst),
                "prior provider reply was required before {command}"
            );
        }
        if let Some(literal) = step.literal {
            stream.write_all(b"+ ready for literal\r\n").await?;
            let mut wire = vec![0; literal.len() + 2];
            stream.read_exact(&mut wire).await?;
            assert_eq!(&wire[..literal.len()], literal);
            assert_eq!(&wire[literal.len()..], b"\r\n");
        }
        if let Some(pause) = step.pause {
            pause.entered.notify_one();
            pause.release.notified().await;
        }
        let Some(reply) = step.reply else {
            return Ok(());
        };
        stream
            .write_all(reply.replace("{tag}", tag).as_bytes())
            .await?;
        if let Some(marker) = step.record_reply {
            marker.store(true, Ordering::SeqCst);
        }
    }
    line.clear();
    match stream.read_line(&mut line).await {
        Ok(bytes) => assert_eq!(
            bytes, 0,
            "unexpected provider command after the expected exchange {line:?}"
        ),
        Err(error) => assert!(matches!(
            error.kind(),
            io::ErrorKind::UnexpectedEof | io::ErrorKind::ConnectionReset
        )),
    }
    Ok(())
}
