use std::{future::Future, time::Duration};

use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use rustls::pki_types::ServerName;
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader},
    net::TcpStream,
    time::timeout,
};
use tokio_rustls::{TlsConnector, client::TlsStream};

use crate::outbound;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(40);
const SUBMISSION_TIMEOUT: Duration = Duration::from_secs(80);

pub(super) struct Credentials {
    pub host: String,
    pub port: u16,
    pub security: String,
    pub username: String,
    pub password: String,
}

pub(super) enum Submission {
    Accepted { rejected: Vec<String> },
    Rejected(&'static str),
    Uncertain,
}

struct Reply {
    code: u16,
    lines: Vec<String>,
}

struct Connection<T>(BufReader<T>);

impl<T: AsyncRead + AsyncWrite + Unpin> Connection<T> {
    fn new(stream: T) -> Self {
        Self(BufReader::new(stream))
    }

    async fn reply(&mut self) -> Result<Reply> {
        let mut lines = Vec::new();
        let mut code = None;
        // Bound both the length of one line and the total multiline reply.
        for _ in 0..64 {
            let mut line = Vec::new();
            loop {
                let available = self.0.fill_buf().await?;
                ensure!(!available.is_empty(), "SMTP connection closed");
                let newline = available.iter().position(|byte| *byte == b'\n');
                let count = newline.map_or(available.len(), |index| index + 1);
                ensure!(line.len() + count <= 2048, "SMTP reply too long");
                line.extend_from_slice(&available[..count]);
                self.0.consume(count);
                if newline.is_some() {
                    break;
                }
            }
            let line = line.strip_suffix(b"\r\n").context("invalid SMTP reply")?;
            let digits = line.get(..3).context("invalid SMTP reply")?;
            ensure!(digits.iter().all(u8::is_ascii_digit), "invalid SMTP reply");
            let current = u16::from(digits[0] - b'0') * 100
                + u16::from(digits[1] - b'0') * 10
                + u16::from(digits[2] - b'0');
            ensure!(
                *code.get_or_insert(current) == current,
                "inconsistent SMTP reply"
            );
            let end = match line.get(3) {
                None | Some(b' ') => true,
                Some(b'-') => false,
                _ => anyhow::bail!("invalid SMTP reply separator"),
            };
            lines.push(String::from_utf8_lossy(line.get(4..).unwrap_or_default()).into_owned());
            if end {
                return Ok(Reply {
                    code: current,
                    lines,
                });
            }
        }
        anyhow::bail!("SMTP reply has too many lines")
    }

    async fn write(&mut self, data: &[u8]) -> Result<()> {
        self.0.write_all(data).await?;
        self.0.flush().await?;
        Ok(())
    }

    async fn command(&mut self, line: &str) -> Result<Reply> {
        self.write(line.as_bytes()).await?;
        self.reply().await
    }

    async fn greeting(&mut self) -> Result<()> {
        ensure!(self.reply().await?.code == 220, "SMTP greeting rejected");
        Ok(())
    }

    async fn ehlo(&mut self) -> Result<Reply> {
        let reply = self.command("EHLO postroom.local\r\n").await?;
        ensure!(reply.code == 250, "SMTP EHLO rejected");
        Ok(reply)
    }

    async fn authenticate(&mut self, credentials: &Credentials, ehlo: Reply) -> Result<()> {
        let mut mechanisms = Vec::new();
        for line in ehlo.lines {
            let line = line.to_ascii_uppercase();
            if let Some(methods) = line
                .strip_prefix("AUTH ")
                .or_else(|| line.strip_prefix("AUTH="))
            {
                mechanisms.extend(methods.split_ascii_whitespace().map(str::to_owned));
            }
        }
        let reply = if mechanisms.iter().any(|value| value == "PLAIN") {
            let credentials = STANDARD.encode(format!(
                "\0{}\0{}",
                credentials.username, credentials.password
            ));
            let response = self
                .command(&format!("AUTH PLAIN {credentials}\r\n"))
                .await?;
            if response.code == 334 {
                self.command(&format!("{credentials}\r\n")).await?
            } else {
                response
            }
        } else if mechanisms.iter().any(|value| value == "LOGIN") {
            ensure!(
                self.command("AUTH LOGIN\r\n").await?.code == 334,
                "SMTP login rejected"
            );
            let username = STANDARD.encode(credentials.username.as_bytes());
            ensure!(
                self.command(&format!("{username}\r\n")).await?.code == 334,
                "SMTP login rejected"
            );
            let password = STANDARD.encode(credentials.password.as_bytes());
            self.command(&format!("{password}\r\n")).await?
        } else {
            anyhow::bail!("SMTP server does not offer password authentication");
        };
        ensure!(reply.code == 235, "SMTP authentication failed");
        Ok(())
    }
}

async fn connect(credentials: &Credentials) -> Result<Connection<TlsStream<TcpStream>>> {
    let socket = outbound::connect(&credentials.host, credentials.port).await?;
    let connector = outbound::provider_tls()?;
    connect_on_socket(socket, credentials, connector).await
}

async fn connect_on_socket(
    socket: TcpStream,
    credentials: &Credentials,
    connector: &TlsConnector,
) -> Result<Connection<TlsStream<TcpStream>>> {
    let starttls = credentials.security == "starttls";
    let socket = if starttls {
        let mut plain = Connection::new(socket);
        plain.greeting().await?;
        let ehlo = plain.ehlo().await?;
        ensure!(
            ehlo.lines
                .iter()
                .any(|value| value.eq_ignore_ascii_case("STARTTLS")),
            "SMTP server does not advertise STARTTLS"
        );
        ensure!(
            plain.command("STARTTLS\r\n").await?.code == 220,
            "SMTP STARTTLS rejected"
        );
        ensure!(
            plain.0.buffer().is_empty(),
            "unexpected bytes before SMTP TLS handshake"
        );
        plain.0.into_inner()
    } else {
        socket
    };
    let name = ServerName::try_from(credentials.host.clone()).context("invalid SMTP TLS name")?;
    let stream = connector
        .connect(name, socket)
        .await
        .context("SMTP TLS handshake failed")?;
    let mut tls = Connection::new(stream);
    if !starttls {
        tls.greeting().await?;
    }
    let ehlo = tls.ehlo().await?;
    tls.authenticate(credentials, ehlo).await?;
    Ok(tls)
}

pub(super) async fn verify(credentials: &Credentials) -> Result<()> {
    timeout(CONNECT_TIMEOUT, connect(credentials)).await??;
    Ok(())
}

pub(super) async fn submit<F: Future<Output = bool>>(
    credentials: &Credentials,
    sender: &str,
    recipients: &[String],
    wire: &[u8],
    still_authorized: impl Fn() -> F,
) -> Submission {
    let Ok(Ok(connection)) = timeout(CONNECT_TIMEOUT, connect(credentials)).await else {
        return Submission::Rejected("Could not connect to or authenticate with the SMTP server.");
    };
    submit_connected(connection, sender, recipients, wire, still_authorized).await
}

async fn submit_connected<T, F>(
    mut connection: Connection<T>,
    sender: &str,
    recipients: &[String],
    wire: &[u8],
    still_authorized: impl Fn() -> F,
) -> Submission
where
    T: AsyncRead + AsyncWrite + Unpin,
    F: Future<Output = bool>,
{
    let mut acceptance_possible = false;
    let attempt = timeout(SUBMISSION_TIMEOUT, async {
        if connection
            .command(&format!("MAIL FROM:<{sender}>\r\n"))
            .await?
            .code
            != 250
        {
            return Ok(Submission::Rejected("The SMTP server rejected the sender."));
        }
        let mut rejected = Vec::new();
        for recipient in recipients {
            let reply = connection
                .command(&format!("RCPT TO:<{recipient}>\r\n"))
                .await?;
            if !(200..300).contains(&reply.code) {
                rejected.push(recipient.clone());
            }
        }
        if rejected.len() == recipients.len() {
            return Ok::<_, anyhow::Error>(Submission::Rejected(
                "The SMTP server rejected every recipient.",
            ));
        }
        if !still_authorized().await {
            return Ok(Submission::Rejected(
                "The sending account changed. Review the draft before sending.",
            ));
        }
        if connection.command("DATA\r\n").await?.code != 354 {
            return Ok(Submission::Rejected(
                "The SMTP server refused message data.",
            ));
        }
        // MIME is ASCII and CRLF-terminated. Dot-stuff before passing it on.
        let mut stuffed = Vec::with_capacity(wire.len());
        for line in wire.split_inclusive(|byte| *byte == b'\n') {
            if line.starts_with(b".") {
                stuffed.push(b'.');
            }
            stuffed.extend_from_slice(line);
        }
        connection.write(&stuffed).await?;
        if !still_authorized().await {
            return Ok(Submission::Rejected(
                "The sending account changed. Review the draft before sending.",
            ));
        }
        // A timeout or disconnect after this boundary may hide a successful
        // submission. The caller must persist uncertainty and never retry it.
        acceptance_possible = true;
        let reply = connection.command(".\r\n").await?;
        Ok(match reply.code {
            200..=299 => Submission::Accepted { rejected },
            400..=599 => Submission::Rejected("The SMTP server rejected the message."),
            _ => Submission::Uncertain,
        })
    })
    .await;
    match attempt {
        Ok(Ok(outcome)) => outcome,
        _ if acceptance_possible => Submission::Uncertain,
        _ => Submission::Rejected("The SMTP connection ended before submission."),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rustls::{
        ClientConfig, RootCertStore, ServerConfig,
        pki_types::{CertificateDer, PrivateKeyDer, UnixTime, pem::PemObject},
        time_provider::TimeProvider,
    };
    use std::sync::Arc;
    use tokio::{
        io::{AsyncReadExt, duplex},
        net::TcpListener,
    };
    use tokio_rustls::TlsAcceptor;

    #[derive(Debug)]
    struct FixtureTime;

    impl TimeProvider for FixtureTime {
        fn current_time(&self) -> Option<UnixTime> {
            Some(UnixTime::since_unix_epoch(Duration::from_secs(
                1_798_761_600,
            )))
        }
    }

    async fn expect(wire: &mut BufReader<impl AsyncRead + Unpin>, expected: &str) -> Result<()> {
        let mut line = String::new();
        wire.read_line(&mut line).await?;
        assert_eq!(line, expected);
        Ok(())
    }

    #[tokio::test]
    async fn validates_tls_and_authenticates_only_after_upgrade() -> Result<()> {
        let ca = CertificateDer::from_pem_slice(include_bytes!(
            "../../tests/fixtures/imap-test-ca.pem"
        ))?;
        let cert = CertificateDer::from_pem_slice(include_bytes!(
            "../../tests/fixtures/imap-test-server.pem"
        ))?;
        let key = PrivateKeyDer::from_pem_slice(include_bytes!(
            "../../tests/fixtures/imap-test-key.pem"
        ))?;
        let mut roots = RootCertStore::empty();
        roots.add(ca)?;
        let mut config = ClientConfig::builder_with_provider(Arc::new(
            rustls::crypto::aws_lc_rs::default_provider(),
        ))
        .with_safe_default_protocol_versions()?
        .with_root_certificates(roots)
        .with_no_client_auth();
        config.time_provider = Arc::new(FixtureTime);
        let connector = TlsConnector::from(Arc::new(config));
        let acceptor = TlsAcceptor::from(Arc::new(
            ServerConfig::builder_with_provider(Arc::new(
                rustls::crypto::aws_lc_rs::default_provider(),
            ))
            .with_safe_default_protocol_versions()?
            .with_no_client_auth()
            .with_single_cert(vec![cert], key)?,
        ));

        for (starttls, valid_hostname) in [(false, true), (true, true), (true, false)] {
            let listener = TcpListener::bind("127.0.0.1:0").await?;
            let address = listener.local_addr()?;
            let acceptor = acceptor.clone();
            let peer = tokio::spawn(async move {
                let (socket, _) = listener.accept().await?;
                let mut wire = BufReader::new(socket);
                if starttls {
                    wire.write_all(b"220 SMTP fixture\r\n").await?;
                    expect(&mut wire, "EHLO postroom.local\r\n").await?;
                    wire.write_all(b"250-fixture\r\n250-AUTH PLAIN\r\n250 STARTTLS\r\n")
                        .await?;
                    expect(&mut wire, "STARTTLS\r\n").await?;
                    wire.write_all(b"220 begin TLS\r\n").await?;
                }
                let result = acceptor.accept(wire.into_inner()).await;
                if !valid_hostname {
                    assert!(result.is_err());
                    return Ok::<_, anyhow::Error>(());
                }
                let mut wire = BufReader::new(result?);
                if !starttls {
                    wire.write_all(b"220 SMTP fixture\r\n").await?;
                }
                expect(&mut wire, "EHLO postroom.local\r\n").await?;
                if starttls {
                    wire.write_all(b"250-fixture\r\n250 AUTH LOGIN\r\n").await?;
                    expect(&mut wire, "AUTH LOGIN\r\n").await?;
                    wire.write_all(b"334 VXNlcm5hbWU6\r\n").await?;
                    expect(&mut wire, "Zml4dHVyZQ==\r\n").await?;
                    wire.write_all(b"334 UGFzc3dvcmQ6\r\n").await?;
                    expect(&mut wire, "cGFzc3dvcmQ=\r\n").await?;
                } else {
                    wire.write_all(b"250-fixture\r\n250 AUTH PLAIN\r\n").await?;
                    let auth = STANDARD.encode(b"\0fixture\0password");
                    expect(&mut wire, &format!("AUTH PLAIN {auth}\r\n")).await?;
                }
                wire.write_all(b"235 authenticated\r\n").await?;
                assert_eq!(
                    wire.read_u8().await.unwrap_err().kind(),
                    std::io::ErrorKind::UnexpectedEof
                );
                Ok(())
            });
            let socket = TcpStream::connect(address).await?;
            let credentials = Credentials {
                host: if valid_hostname {
                    "localhost"
                } else {
                    "different.example.test"
                }
                .into(),
                port: address.port(),
                security: if starttls { "starttls" } else { "tls" }.into(),
                username: "fixture".into(),
                password: "password".into(),
            };
            let result = connect_on_socket(socket, &credentials, &connector).await;
            assert_eq!(result.is_ok(), valid_hostname);
            if let Ok(mut connection) = result {
                connection.0.shutdown().await?;
            }
            peer.await??;
        }
        Ok(())
    }

    #[tokio::test]
    async fn distinguishes_partial_delivery_rejection_and_lost_final_acknowledgement() -> Result<()>
    {
        for reply in [Some("250 accepted\r\n"), Some("550 rejected\r\n"), None] {
            let (client, server) = duplex(4096);
            let peer = tokio::spawn(async move {
                let mut wire = BufReader::new(server);
                expect(&mut wire, "MAIL FROM:<sender@example.test>\r\n").await?;
                wire.write_all(b"250 sender\r\n").await?;
                expect(&mut wire, "RCPT TO:<valid@example.test>\r\n").await?;
                wire.write_all(b"250 recipient\r\n").await?;
                expect(&mut wire, "RCPT TO:<reject@example.test>\r\n").await?;
                wire.write_all(b"550 unknown\r\n").await?;
                expect(&mut wire, "DATA\r\n").await?;
                wire.write_all(b"354 end with terminator\r\n").await?;
                expect(&mut wire, "..line\r\n").await?;
                expect(&mut wire, ".\r\n").await?;
                if let Some(reply) = reply {
                    wire.write_all(reply.as_bytes()).await?;
                }
                Ok::<_, anyhow::Error>(())
            });
            let outcome = submit_connected(
                Connection::new(client),
                "sender@example.test",
                &["valid@example.test".into(), "reject@example.test".into()],
                b".line\r\n",
                || async { true },
            )
            .await;
            match (reply, outcome) {
                (Some("250 accepted\r\n"), Submission::Accepted { rejected }) => {
                    assert_eq!(rejected, ["reject@example.test"])
                }
                (Some("550 rejected\r\n"), Submission::Rejected(_))
                | (None, Submission::Uncertain) => {}
                _ => panic!("incorrect SMTP acceptance classification"),
            }
            peer.await??;
        }
        Ok(())
    }
}
