use std::{collections::BTreeSet, time::Duration};

use anyhow::{Context, Result, bail, ensure};
use async_imap::{
    Client, Session,
    imap_proto::{Capability, MailboxDatum, Response, ResponseCode, Status, StatusAttribute},
};
use rustls::pki_types::ServerName;
use tokio::{net::TcpStream, time::timeout};
use tokio_rustls::{TlsConnector, client::TlsStream};

use super::Connection;
use crate::logging::Fixed;

pub(crate) type ImapSession = Session<TlsStream<TcpStream>>;
pub(super) const COMMAND_TIMEOUT: Duration = Duration::from_secs(30);

pub(crate) trait Wire:
    tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + std::fmt::Debug + Send
{
}
impl<T> Wire for T where
    T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + std::fmt::Debug + Send
{
}

pub(crate) async fn login(connection: &Connection, password: &str) -> Result<ImapSession> {
    let connector = crate::outbound::provider_tls()?;
    let socket = timeout(
        COMMAND_TIMEOUT,
        crate::outbound::connect(&connection.host, connection.port),
    )
    .await
    .context("IMAP connection timed out")?
    .context("could not connect to IMAP server")?;
    login_on_socket(socket, connection, password, connector).await
}

async fn login_on_socket(
    mut socket: TcpStream,
    connection: &Connection,
    password: &str,
    connector: &TlsConnector,
) -> Result<ImapSession> {
    let starttls = connection.security == "starttls";
    if starttls {
        let mut client = Client::new(socket);
        greeting(&mut client).await?;
        timeout(
            COMMAND_TIMEOUT,
            client.run_command_and_check_ok("STARTTLS", None),
        )
        .await
        .context("IMAP STARTTLS timed out")?
        .map_err(|error| Fixed::replacing("IMAP server rejected STARTTLS", &error))?;
        socket = client.into_inner();
    }

    let server = ServerName::try_from(connection.host.clone()).context("invalid IMAP TLS name")?;
    let tls = timeout(COMMAND_TIMEOUT, connector.connect(server, socket))
        .await
        .context("IMAP TLS timed out")?
        .context("IMAP TLS handshake failed")?;
    let mut client = Client::new(tls);
    if !starttls {
        greeting(&mut client).await?;
    }
    timeout(
        COMMAND_TIMEOUT,
        client.login(&connection.username, password),
    )
    .await
    .context("IMAP login timed out")?
    .map_err(|(error, _)| Fixed::replacing("IMAP server rejected the login", &error).into())
}

async fn greeting(client: &mut Client<impl Wire>) -> Result<()> {
    let response = timeout(COMMAND_TIMEOUT, client.read_response())
        .await
        .context("IMAP greeting timed out")??
        .context("missing IMAP greeting")?;
    if !matches!(
        response.parsed(),
        Response::Data {
            status: Status::Ok,
            ..
        }
    ) {
        return Err(Fixed::new("IMAP server rejected the connection").into());
    }
    Ok(())
}

#[derive(Debug)]
pub(crate) struct CommandRejected;

impl std::fmt::Display for CommandRejected {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.write_str("IMAP server rejected a command")
    }
}

impl std::error::Error for CommandRejected {}

// async-imap's LIST, UID SEARCH and UID FETCH convenience parsers discard the
// tagged completion status. Reconciliation must never accept partial results.
pub(crate) async fn command(
    session: &mut Session<impl Wire>,
    request: &str,
    mut collect: impl FnMut(&Response<'_>) -> Result<()>,
) -> Result<()> {
    ensure!(
        !request.contains(['\r', '\n', '\0']),
        "invalid IMAP command"
    );
    timeout(COMMAND_TIMEOUT, async {
        let tag = session.run_command(request).await?;
        while let Some(response) = session.read_response().await? {
            match response.parsed() {
                Response::Done {
                    tag: got, status, ..
                } if *got == tag => {
                    if *status != Status::Ok {
                        return Err(CommandRejected.into());
                    }
                    return collect(response.parsed());
                }
                Response::Data {
                    status: Status::Bye,
                    ..
                } => bail!("IMAP server disconnected"),
                other => collect(other)?,
            }
        }
        bail!("IMAP connection ended before command completion");
    })
    .await
    .context("IMAP command timed out")?
}

pub(crate) fn quote(name: &str) -> Result<String> {
    ensure!(
        !name.is_empty() && !name.chars().any(|c| matches!(c, '\r' | '\n' | '\0')),
        "invalid IMAP folder name"
    );
    Ok(format!(
        "\"{}\"",
        name.replace('\\', "\\\\").replace('"', "\\\"")
    ))
}

pub(crate) fn response_code<'a>(response: &'a Response<'_>) -> Option<&'a ResponseCode<'a>> {
    match response {
        Response::Data { outcome, .. } | Response::Done { outcome, .. } => outcome.code.as_ref(),
        _ => None,
    }
}

/// Selects a folder for writing and returns its UIDVALIDITY.
pub(crate) async fn select(session: &mut Session<impl Wire>, folder: &str) -> Result<u32> {
    Ok(select_mailbox(session, folder, "", &[]).await?.0)
}

pub(crate) async fn select_mailbox(
    session: &mut Session<impl Wire>,
    folder: &str,
    modifier: &str,
    requested: &[&str],
) -> Result<(u32, bool)> {
    let mut validity = None;
    let mut writable = false;
    let mut permanent = None;
    command(
        session,
        &format!("SELECT {}{modifier}", quote(folder)?),
        |response| {
            match response_code(response) {
                Some(ResponseCode::UidValidity(value)) => {
                    ensure!(
                        *value != 0 && validity.is_none_or(|old| old == *value),
                        "conflicting UIDVALIDITY"
                    );
                    validity = Some(*value);
                }
                Some(ResponseCode::ReadWrite) => writable = true,
                Some(ResponseCode::ReadOnly | ResponseCode::UidNotSticky) => {
                    anyhow::bail!("mailbox does not support persistent writes");
                }
                Some(ResponseCode::PermanentFlags(flags)) if !requested.is_empty() => {
                    let allowed = requested.iter().all(|requested| {
                        flags.iter().any(|flag| {
                            flag.eq_ignore_ascii_case(requested)
                                || (flag == "\\*" && !requested.starts_with('\\'))
                        })
                    });
                    ensure!(
                        permanent.is_none_or(|old| old == allowed),
                        "conflicting PERMANENTFLAGS"
                    );
                    permanent = Some(allowed);
                }
                _ => {}
            }
            Ok(())
        },
    )
    .await?;
    ensure!(writable, "SELECT did not confirm a writable mailbox");
    Ok((
        validity.context("SELECT omitted UIDVALIDITY")?,
        permanent.unwrap_or(false),
    ))
}

pub(crate) async fn status_validity(session: &mut Session<impl Wire>, folder: &str) -> Result<u32> {
    let mut validity = None;
    command(
        session,
        &format!("STATUS {} (UIDVALIDITY)", quote(folder)?),
        |response| {
            if let Response::MailboxData(MailboxDatum::Status { mailbox, status }) = response
                && (mailbox == folder || folder == "INBOX" && mailbox.eq_ignore_ascii_case(folder))
            {
                for attribute in status {
                    if let StatusAttribute::UidValidity(value) = attribute {
                        ensure!(
                            *value != 0 && validity.is_none_or(|old| old == *value),
                            "conflicting destination UIDVALIDITY"
                        );
                        validity = Some(*value);
                    }
                }
            }
            Ok(())
        },
    )
    .await?;
    validity.context("STATUS omitted destination UIDVALIDITY")
}

/// A folder's UIDVALIDITY, UIDNEXT and message count and, on CONDSTORE servers, its
/// HIGHESTMODSEQ (None for a folder without mod-sequences).
pub(crate) struct FolderStatus {
    pub validity: u32,
    pub uid_next: Option<u32>,
    pub messages: Option<u32>,
    pub modseq: Option<u64>,
}

/// One STATUS command: what a check needs to tell whether a folder changed, without selecting it.
pub(crate) async fn folder_status(
    session: &mut Session<impl Wire>,
    folder: &str,
    condstore: bool,
) -> Result<FolderStatus> {
    let mut validity = None;
    let mut uid_next = None;
    let mut messages = None;
    let mut modseq = None;
    let items = if condstore {
        "UIDVALIDITY UIDNEXT MESSAGES HIGHESTMODSEQ"
    } else {
        "UIDVALIDITY UIDNEXT MESSAGES"
    };
    command(
        session,
        &format!("STATUS {} ({items})", quote(folder)?),
        |response| {
            if let Response::MailboxData(MailboxDatum::Status { mailbox, status }) = response
                && (mailbox == folder || folder == "INBOX" && mailbox.eq_ignore_ascii_case(folder))
            {
                for attribute in status {
                    match attribute {
                        StatusAttribute::UidValidity(value) if *value != 0 => {
                            validity = Some(*value)
                        }
                        StatusAttribute::UidNext(value) if *value != 0 => uid_next = Some(*value),
                        StatusAttribute::Messages(value) => messages = Some(*value),
                        StatusAttribute::HighestModSeq(value) if *value != 0 => {
                            modseq = Some(*value)
                        }
                        _ => {}
                    }
                }
            }
            Ok(())
        },
    )
    .await?;
    Ok(FolderStatus {
        validity: validity.context("STATUS omitted UIDVALIDITY")?,
        uid_next,
        messages,
        modseq: modseq.filter(|_| condstore),
    })
}

pub(crate) fn verify_selection(response: &Response<'_>, validity: u32) -> Result<()> {
    match response_code(response) {
        Some(ResponseCode::UidValidity(value)) => {
            ensure!(*value == validity, "mailbox UIDVALIDITY changed")
        }
        Some(ResponseCode::ReadOnly | ResponseCode::UidNotSticky) => {
            anyhow::bail!("mailbox is no longer writable")
        }
        _ => {}
    }
    Ok(())
}

/// The server's CAPABILITY atoms, uppercased.
pub(crate) async fn capabilities(session: &mut Session<impl Wire>) -> Result<BTreeSet<String>> {
    let mut atoms = BTreeSet::new();
    command(session, "CAPABILITY", |response| {
        if let Response::Capabilities(capabilities) = response {
            for value in capabilities {
                if let Capability::Atom(atom) = value {
                    atoms.insert(atom.to_ascii_uppercase());
                }
            }
        }
        Ok(())
    })
    .await?;
    Ok(atoms)
}

pub(crate) async fn examine(session: &mut Session<impl Wire>, wire_name: &str) -> Result<u32> {
    let mut validity = None;
    command(
        session,
        &format!("EXAMINE {}", quote(wire_name)?),
        |response| {
            if let Response::Data { outcome, .. } | Response::Done { outcome, .. } = response {
                match outcome.code {
                    Some(ResponseCode::UidValidity(value)) if value > 0 => validity = Some(value),
                    Some(ResponseCode::ReadWrite) => {
                        bail!("IMAP server selected a read-write mailbox")
                    }
                    _ => {}
                }
            }
            Ok(())
        },
    )
    .await?;
    validity.context("IMAP mailbox did not supply UIDVALIDITY")
}

pub(crate) async fn search(
    session: &mut Session<impl Wire>,
    criteria: &str,
) -> Result<BTreeSet<u32>> {
    let mut found = None;
    command(session, &format!("UID SEARCH {criteria}"), |response| {
        if let Response::MailboxData(MailboxDatum::Search(uids)) = response {
            ensure!(!uids.contains(&0), "invalid IMAP UID");
            found.get_or_insert_with(BTreeSet::new).extend(uids);
        }
        Ok(())
    })
    .await?;
    found.context("IMAP search returned no UID set")
}

pub(super) async fn has_capability(session: &mut Session<impl Wire>, name: &str) -> Result<bool> {
    let mut supported = false;
    command(session, "CAPABILITY", |response| {
        if let Response::Capabilities(capabilities) = response {
            supported |= capabilities.iter().any(
                |value| matches!(value, Capability::Atom(atom) if atom.eq_ignore_ascii_case(name)),
            );
        }
        Ok(())
    })
    .await?;
    Ok(supported)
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
        io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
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

    async fn expect_request(wire: &mut BufReader<impl Wire>, request: &str) -> Result<String> {
        let mut line = String::new();
        wire.read_line(&mut line).await?;
        let (tag, command) = line
            .trim_end()
            .split_once(' ')
            .context("fixture expected a tagged command")?;
        assert_eq!(command, request);
        Ok(tag.to_owned())
    }

    #[tokio::test]
    async fn verified_tls_and_starttls_authenticate_only_after_tls() -> Result<()> {
        let ca = CertificateDer::from_pem_slice(include_bytes!(
            "../../tests/fixtures/imap-test-ca.pem"
        ))?;
        let certificate = CertificateDer::from_pem_slice(include_bytes!(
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
        let server_config = ServerConfig::builder_with_provider(Arc::new(
            rustls::crypto::aws_lc_rs::default_provider(),
        ))
        .with_safe_default_protocol_versions()?
        .with_no_client_auth()
        .with_single_cert(vec![certificate], key)?;
        let acceptor = TlsAcceptor::from(Arc::new(server_config));
        for starttls in [false, true] {
            let listener = TcpListener::bind("127.0.0.1:0").await?;
            let address = listener.local_addr()?;
            let acceptor = acceptor.clone();
            let fixture = tokio::spawn(async move {
                let (socket, _) = listener.accept().await?;
                let mut wire = BufReader::new(socket);
                if starttls {
                    wire.write_all(b"* OK fixture ready\r\n").await?;
                    let tag = expect_request(&mut wire, "STARTTLS").await?;
                    wire.write_all(format!("{tag} OK upgrade\r\n").as_bytes())
                        .await?;
                }
                let tls = acceptor.accept(wire.into_inner()).await?;
                let mut wire = BufReader::new(tls);
                if !starttls {
                    wire.write_all(b"* OK fixture ready\r\n").await?;
                }
                let tag =
                    expect_request(&mut wire, "LOGIN \"fixture\" \"fixture-password\"").await?;
                wire.write_all(format!("{tag} OK authenticated\r\n").as_bytes())
                    .await?;
                let tag = expect_request(&mut wire, "EXAMINE \"INBOX\"").await?;
                wire.write_all(
                    format!("* OK [UIDVALIDITY 42] validity\r\n{tag} OK [READ-ONLY] opened\r\n")
                        .as_bytes(),
                )
                .await?;
                Ok::<_, anyhow::Error>(())
            });
            let socket = TcpStream::connect(address).await?;
            let connection = Connection {
                host: address.ip().to_string(),
                port: address.port(),
                security: if starttls { "starttls" } else { "tls" }.into(),
                username: "fixture".into(),
            };
            let mut session =
                login_on_socket(socket, &connection, "fixture-password", &connector).await?;
            assert_eq!(examine(&mut session, "INBOX").await?, 42);
            fixture.await??;
        }
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let address = listener.local_addr()?;
        let fixture = tokio::spawn(async move {
            let (socket, _) = listener.accept().await?;
            acceptor.accept(socket).await
        });
        let socket = TcpStream::connect(address).await?;
        let wrong_name = Connection {
            host: "different.example.test".into(),
            port: address.port(),
            security: "tls".into(),
            username: "fixture".into(),
        };
        let failure = login_on_socket(socket, &wrong_name, "fixture-password", &connector)
            .await
            .expect_err("trusted certificates must still match the requested host");
        assert_eq!(failure.to_string(), "IMAP TLS handshake failed");
        assert!(fixture.await?.is_err());
        Ok(())
    }
}
