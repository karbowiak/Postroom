use std::sync::Arc;

use anyhow::Context;
use async_imap::Client;
use rustls::{
    ClientConfig, RootCertStore, ServerConfig,
    pki_types::{CertificateDer, PrivateKeyDer, ServerName, UnixTime, pem::PemObject},
    time_provider::TimeProvider,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    task::JoinHandle,
};
use tokio_rustls::{TlsAcceptor, TlsConnector};

use super::*;
use crate::imap::transport;
use crate::search_ai::classifier::labels::{
    self,
    tests::{api, change, fixture},
};

#[derive(Debug)]
struct FixtureTime;

impl TimeProvider for FixtureTime {
    fn current_time(&self) -> Option<UnixTime> {
        Some(UnixTime::since_unix_epoch(Duration::from_secs(
            1_798_761_600,
        )))
    }
}

async fn peer(
    script: Vec<(String, Option<String>)>,
) -> Result<(transport::ImapSession, JoinHandle<Result<()>>)> {
    let ca = CertificateDer::from_pem_slice(include_bytes!(
        "../../../../../tests/fixtures/imap-test-ca.pem"
    ))?;
    let cert = CertificateDer::from_pem_slice(include_bytes!(
        "../../../../../tests/fixtures/imap-test-server.pem"
    ))?;
    let key = PrivateKeyDer::from_pem_slice(include_bytes!(
        "../../../../../tests/fixtures/imap-test-key.pem"
    ))?;
    let mut roots = RootCertStore::empty();
    roots.add(ca)?;
    let mut client = ClientConfig::builder_with_provider(Arc::new(
        rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_safe_default_protocol_versions()?
    .with_root_certificates(roots)
    .with_no_client_auth();
    client.time_provider = Arc::new(FixtureTime);
    let accept = TlsAcceptor::from(Arc::new(
        ServerConfig::builder_with_provider(
            Arc::new(rustls::crypto::aws_lc_rs::default_provider()),
        )
        .with_safe_default_protocol_versions()?
        .with_no_client_auth()
        .with_single_cert(vec![cert], key)?,
    ));
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let address = listener.local_addr()?;
    let fixture = tokio::spawn(async move {
        let (socket, _) = listener.accept().await?;
        let mut wire = BufReader::new(accept.accept(socket).await?);
        wire.write_all(b"* OK fixture ready\r\n").await?;
        let login = (
            "LOGIN \"fixture\" \"fixture\"".to_owned(),
            Some("{tag} OK authenticated\r\n".to_owned()),
        );
        for (request, response) in std::iter::once(login).chain(script) {
            let mut line = String::new();
            wire.read_line(&mut line).await?;
            let (tag, command) = line
                .trim_end()
                .split_once(' ')
                .context("missing tagged IMAP command")?;
            assert_eq!(command, request);
            let Some(response) = response else {
                return Ok(());
            };
            wire.write_all(response.replace("{tag}", tag).as_bytes())
                .await?;
        }
        let mut extra = vec![];
        let result = wire.read_to_end(&mut extra).await;
        assert!(extra.is_empty(), "unexpected extra IMAP commands");
        if let Err(error) = result {
            assert_eq!(error.kind(), std::io::ErrorKind::UnexpectedEof, "{error}");
        }
        Ok(())
    });
    let socket = TcpStream::connect(address).await?;
    let tls = TlsConnector::from(Arc::new(client))
        .connect(ServerName::try_from("localhost")?, socket)
        .await?;
    let mut client = Client::new(tls);
    client
        .read_response()
        .await?
        .context("missing fixture greeting")?;
    let session = client
        .login("fixture", "fixture")
        .await
        .map_err(|(error, _)| error)?;
    Ok((session, fixture))
}

fn selection(validity: u32, permanent: &str) -> (String, Option<String>) {
    (
        "SELECT \"INBOX\"".into(),
        Some(format!(
            "* OK [UIDVALIDITY {validity}] ready\r\n* OK [PERMANENTFLAGS ({permanent})] flags\r\n{{tag}} OK [READ-WRITE] selected\r\n"
        )),
    )
}

fn flags(flags: &str) -> (String, Option<String>) {
    (
        "UID FETCH 10 (UID FLAGS)".into(),
        Some(format!(
            "* 1 FETCH (UID 10 FLAGS ({flags}))\r\n{{tag}} OK read\r\n"
        )),
    )
}

async fn queued(store: &Store, db: &SqlitePool) -> Result<Work> {
    api(labels::set_mirroring(store, 1, 1, true).await)?;
    change(db, &[21], "apply").await?;
    // The second placement is covered by the queue fan-out test.
    sqlx::query("DELETE FROM work WHERE target='placement:23:tag:1'")
        .execute(db)
        .await?;
    next(db).await?.context("expected work")
}

async fn next(db: &SqlitePool) -> Result<Option<Work>> {
    sqlx::query("DELETE FROM work WHERE target='placement:23:tag:1'")
        .execute(db)
        .await?;
    let Some(claim) = queue::claim(db, Kind::Keyword, 1).await?.pop() else {
        return Ok(None);
    };
    Ok(load(db, claim.item.id).await?)
}

async fn run(
    store: &Store,
    db: &SqlitePool,
    work: &Work,
    script: Vec<(String, Option<String>)>,
) -> Result<()> {
    let (mut session, server) = peer(script).await?;
    apply(store, db, 1, work, &mut session).await?;
    drop(session);
    server.await??;
    Ok(())
}

#[tokio::test]
async fn keyword_delta_is_uid_fenced_case_insensitive_and_preserves_flags_over_tls() -> Result<()> {
    let (_temp, store, db) = fixture().await?;
    let work = queued(&store, &db).await?;
    let keyword = &work.keyword;
    let lower = keyword.to_ascii_lowercase();
    run(
        &store,
        &db,
        &work,
        vec![
            selection(42, "\\Seen \\*"),
            flags("\\Seen Category"),
            (
                format!("UID STORE 10 +FLAGS.SILENT ({keyword})"),
                Some("{tag} OK stored\r\n".into()),
            ),
            flags(&format!("\\Seen Category {lower}")),
        ],
    )
    .await?;
    assert!(next(&db).await?.is_none());
    let cached: (sqlx::types::Json<Vec<String>>, bool, bool) =
        sqlx::query_as("SELECT keywords,NOT seen,flagged FROM placements WHERE id=21")
            .fetch_one(&db)
            .await?;
    assert_eq!(cached.0.0, ["category", "Category", keyword]);
    assert!(!cached.1 && !cached.2);

    change(&db, &[21], "remove").await?;
    let work = next(&db).await?.context("expected remove")?;
    run(
        &store,
        &db,
        &work,
        vec![
            selection(42, &lower),
            flags(&format!("\\Seen Category {lower}")),
            (
                format!("UID STORE 10 -FLAGS.SILENT ({keyword})"),
                Some("{tag} OK stored\r\n".into()),
            ),
            flags("\\Seen Category"),
        ],
    )
    .await?;
    let cached: sqlx::types::Json<Vec<String>> =
        sqlx::query_scalar("SELECT keywords FROM placements WHERE id=21")
            .fetch_one(&db)
            .await?;
    assert_eq!(cached.0, ["category", "Category"]);
    Ok(())
}

#[tokio::test]
async fn a_confirmed_keyword_removes_the_tags_older_formats() -> Result<()> {
    let (_temp, store, db) = fixture().await?;
    let work = queued(&store, &db).await?;
    assert_eq!(work.keyword, "postroom-reading");
    sqlx::query(
        r#"UPDATE placements SET keywords='["postroom-reading","postroom-reading-4"]' WHERE id=21"#,
    )
    .execute(&db)
    .await?;
    run(
        &store,
        &db,
        &work,
        vec![
            selection(42, "\\Seen \\*"),
            flags("\\Seen postroom-reading postroom-reading-4"),
            (
                "UID STORE 10 -FLAGS.SILENT (postroom-reading-4)".into(),
                Some("{tag} OK stored\r\n".into()),
            ),
            flags("\\Seen postroom-reading"),
        ],
    )
    .await?;
    assert!(next(&db).await?.is_none());
    let cached: sqlx::types::Json<Vec<String>> =
        sqlx::query_scalar("SELECT keywords FROM placements WHERE id=21")
            .fetch_one(&db)
            .await?;
    assert_eq!(cached.0, ["postroom-reading"]);
    Ok(())
}

#[tokio::test]
async fn ambiguous_store_is_reconciled_without_replaying_over_tls() -> Result<()> {
    let (_temp, store, db) = fixture().await?;
    let work = queued(&store, &db).await?;
    run(
        &store,
        &db,
        &work,
        vec![
            selection(42, "\\*"),
            flags("other"),
            (
                format!("UID STORE 10 +FLAGS.SILENT ({})", work.keyword),
                None,
            ),
        ],
    )
    .await?;
    let status: labels::LabelMirroringStatus = sqlx::query_as(labels::STATUS_SQL)
        .bind(1_i64)
        .fetch_one(&db)
        .await?;
    assert_eq!(status.uncertain, 1);
    assert!(matches!(
        status.latest_problem,
        Some(MirrorProblem::Unconfirmed)
    ));
    assert_eq!(api(labels::retry(&db).await)?.checking, 1);
    let pending = next(&db).await?.context("expected readback")?;
    assert_eq!(pending.writing_wanted, Some(true));
    run(
        &store,
        &db,
        &pending,
        vec![selection(42, "\\*"), flags("other")],
    )
    .await?;
    assert!(next(&db).await?.is_none());
    change(&db, &[21], "remove").await?;
    let superseded = next(&db).await?.context("expected fresh observation")?;
    run(
        &store,
        &db,
        &superseded,
        vec![selection(42, "\\*"), flags("other")],
    )
    .await?;
    let count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM work WHERE id=? AND state='uncertain'")
            .bind(work.id)
            .fetch_one(&db)
            .await?;
    assert_eq!(count, 1);
    assert_eq!(api(labels::retry(&db).await)?.checking, 1);
    let pending = next(&db).await?.context("expected reconciliation")?;
    run(
        &store,
        &db,
        &pending,
        vec![
            selection(42, "\\*"),
            flags(&format!("other {}", work.keyword)),
        ],
    )
    .await?;
    let removal = next(&db).await?.context("expected subsequent removal")?;
    assert_eq!(removal.writing_wanted, None);
    assert!(!removal.wanted);
    Ok(())
}

#[tokio::test]
async fn changed_uid_namespace_and_unsupported_keywords_fail_before_store_over_tls() -> Result<()> {
    let (_temp, store, db) = fixture().await?;
    let work = queued(&store, &db).await?;
    run(&store, &db, &work, vec![selection(41, "\\*")]).await?;
    let problem: MirrorProblem = sqlx::query_scalar("SELECT error FROM work WHERE id=?")
        .bind(work.id)
        .fetch_one(&db)
        .await?;
    assert!(matches!(problem, MirrorProblem::FolderChanged));
    assert_eq!(api(labels::retry(&db).await)?.queued, 1);
    let work = next(&db).await?.context("expected retry")?;
    run(
        &store,
        &db,
        &work,
        vec![selection(42, "\\Seen"), flags("other")],
    )
    .await?;
    let problem: MirrorProblem = sqlx::query_scalar("SELECT error FROM work WHERE id=?")
        .bind(work.id)
        .fetch_one(&db)
        .await?;
    assert!(matches!(problem, MirrorProblem::KeywordUnsupported));
    assert_eq!(api(labels::retry(&db).await)?.queued, 1);
    let work = next(&db).await?.context("expected retry")?;
    run(
        &store,
        &db,
        &work,
        vec![
            selection(42, "\\*"),
            flags("other"),
            (
                format!("UID STORE 10 +FLAGS.SILENT ({})", work.keyword),
                Some("{tag} NO rejected\r\n".into()),
            ),
            flags("other"),
        ],
    )
    .await?;
    let problem: MirrorProblem = sqlx::query_scalar("SELECT error FROM work WHERE id=?")
        .bind(work.id)
        .fetch_one(&db)
        .await?;
    assert!(matches!(problem, MirrorProblem::Rejected));
    assert_eq!(api(labels::retry(&db).await)?.queued, 1);
    let retried = next(&db).await?.context("expected definite retry")?;
    assert!(retried.writing_wanted.is_none());
    Ok(())
}
