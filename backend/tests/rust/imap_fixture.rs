use std::{
    collections::{BTreeMap, BTreeSet},
    io,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
};

use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader},
    sync::{Notify, watch},
};

use crate::provider::Peer;

pub const LOGIN: &str = "mail@example.test";
pub const PASSWORD: &str = "disposable-imap-credential";
pub const FIRST_SUBJECT: &str = "First synthetic message";

#[derive(Default)]
pub struct ListPause {
    pub entered: Notify,
    pub release: Notify,
}

pub struct ImapState {
    messages: watch::Sender<BTreeMap<u32, String>>,
    pub idle_connections: AtomicUsize,
    pub connections: AtomicUsize,
    pub lists_to_fail: AtomicUsize,
    pub pause_list: Mutex<Option<Arc<ListPause>>>,
    pub verbs: Mutex<BTreeSet<String>>,
    idle: bool,
}

impl ImapState {
    pub async fn fixture(idle: bool) -> (Peer, Arc<Self>) {
        let state = Arc::new(Self {
            messages: watch::Sender::new(BTreeMap::from([(7, FIRST_SUBJECT.to_owned())])),
            idle_connections: AtomicUsize::new(0),
            connections: AtomicUsize::new(0),
            lists_to_fail: AtomicUsize::new(0),
            pause_list: Mutex::default(),
            verbs: Mutex::default(),
            idle,
        });
        let peer = Peer::tls({
            let state = state.clone();
            move |stream| {
                let state = state.clone();
                async move {
                    if let Err(error) = state.handle(stream).await {
                        assert!(
                            matches!(
                                error.kind(),
                                io::ErrorKind::BrokenPipe
                                    | io::ErrorKind::ConnectionReset
                                    | io::ErrorKind::UnexpectedEof
                            ),
                            "IMAP fixture failed: {error}"
                        );
                    }
                }
            }
        })
        .await;
        (peer, state)
    }

    pub fn deliver(&self, uid: u32, subject: &str) {
        self.messages.send_modify(|messages| {
            messages.insert(uid, subject.to_owned());
        });
    }

    pub fn pause_next_list(&self) -> Arc<ListPause> {
        let pause = Arc::new(ListPause::default());
        assert!(
            self.pause_list
                .lock()
                .unwrap()
                .replace(pause.clone())
                .is_none()
        );
        pause
    }

    async fn handle(&self, stream: impl AsyncRead + AsyncWrite + Unpin) -> io::Result<()> {
        self.connections.fetch_add(1, Ordering::SeqCst);
        let mut io = BufReader::new(stream);
        io.write_all(b"* OK Postroom IMAP test fixture\r\n").await?;
        let mut line = String::new();
        while io.read_line(&mut line).await? != 0 {
            let (tag, command) = line
                .trim_end()
                .split_once(' ')
                .expect("tagged IMAP command");
            let mut words = command.split_whitespace();
            let verb = match words.next().unwrap() {
                "UID" => format!("UID {}", words.next().unwrap()),
                verb => verb.to_owned(),
            };
            self.verbs.lock().unwrap().insert(verb.clone());
            if verb == "IDLE" {
                assert!(self.idle);
                self.idle(&mut io).await?;
                io.write_all(format!("{tag} OK IDLE finished\r\n").as_bytes())
                    .await?;
            } else {
                let mut reject = false;
                if verb == "LIST" {
                    let pause = self.pause_list.lock().unwrap().take();
                    if let Some(pause) = pause {
                        pause.entered.notify_one();
                        pause.release.notified().await;
                    }
                    reject = self
                        .lists_to_fail
                        .try_update(Ordering::SeqCst, Ordering::SeqCst, |count| {
                            count.checked_sub(1)
                        })
                        .is_ok();
                }
                if reject {
                    io.write_all(format!("{tag} NO Synthetic provider rejection\r\n").as_bytes())
                        .await?;
                } else {
                    let reply = self.reply(&verb, command);
                    io.write_all(format!("{reply}{tag} OK done\r\n").as_bytes())
                        .await?;
                }
            }
            line.clear();
        }
        Ok(())
    }

    async fn idle(
        &self,
        io: &mut BufReader<impl AsyncRead + AsyncWrite + Unpin>,
    ) -> io::Result<()> {
        let mut messages = self.messages.subscribe();
        io.write_all(b"+ Ready for IDLE\r\n").await?;
        self.idle_connections.fetch_add(1, Ordering::SeqCst);
        let result = async {
            let mut done = String::new();
            loop {
                tokio::select! {
                    bytes = io.read_line(&mut done) => {
                        if bytes? != 0 {
                            assert_eq!(done.trim_end(), "DONE");
                        }
                        return Ok(());
                    }
                    updated = messages.changed() => {
                        updated.expect("fixture messages channel");
                        let count = messages.borrow_and_update().len();
                        io.write_all(format!("* {count} EXISTS\r\n").as_bytes()).await?;
                    }
                }
            }
        }
        .await;
        self.idle_connections.fetch_sub(1, Ordering::SeqCst);
        result
    }

    fn reply(&self, verb: &str, command: &str) -> String {
        let messages = self.messages.borrow();
        match verb {
            "LOGIN" => {
                assert_eq!(
                    command,
                    format!("LOGIN \"{LOGIN}\" \"{PASSWORD}\""),
                    "synthetic credentials"
                );
                String::new()
            }
            "CAPABILITY" => {
                let idle = if self.idle { " IDLE" } else { "" };
                format!("* CAPABILITY IMAP4rev1 SPECIAL-USE{idle}\r\n")
            }
            "LIST" => "* LIST () \"/\" \"INBOX\"\r\n".into(),
            "EXAMINE" => {
                assert_eq!(command, "EXAMINE \"INBOX\"");
                format!(
                    "* {} EXISTS\r\n* OK [UIDVALIDITY 17] valid\r\n",
                    messages.len()
                )
            }
            "UID SEARCH" => {
                assert_eq!(command, "UID SEARCH ALL");
                let uids: Vec<_> = messages.keys().map(u32::to_string).collect();
                format!("* SEARCH {}\r\n", uids.join(" "))
            }
            "UID FETCH" => {
                let uids = command.split_whitespace().nth(2).unwrap();
                uids.split(',').map(|uid| {
                    let uid = uid.parse::<u32>().unwrap();
                    let body = mime(uid, &messages[&uid]);
                    if command.contains("BODY.PEEK") {
                        format!("* 1 FETCH (UID {uid} BODY[]<0> {{{}}}\r\n{body})\r\n", body.len())
                    } else {
                        format!("* 1 FETCH (UID {uid} FLAGS () RFC822.SIZE {} INTERNALDATE \"17-Jul-1996 02:44:25 -0700\")\r\n", body.len())
                    }
                }).collect()
            }
            _ => panic!("unexpected synthetic IMAP command {command:?}"),
        }
    }
}

pub fn mime(uid: u32, subject: &str) -> String {
    format!(
        "From: Fixture <sender@example.test>\r\nTo: {LOGIN}\r\nMessage-ID: <{uid}@example.test>\r\n\
         Subject: {subject}\r\nContent-Type: text/plain\r\n\r\nSynthetic body.\r\n",
    )
}
