use std::{
    collections::BTreeSet,
    sync::atomic::Ordering,
    time::{Duration, Instant},
};

use sqlx::SqlitePool;
use tokio::time::timeout;

use crate::{
    imap_fixture::{FIRST_SUBJECT, ImapState, LOGIN, PASSWORD},
    provider::{HOST, ca_file},
    support::{App, Process, eventually},
};

const USER: &str = "operator@example.test";
const SCOPE: [&str; 4] = ["--user", USER, "--account", "1"];
const WAIT: Duration = Duration::from_secs(15);

fn provider_env(app: &mut App) {
    app.env("POSTROOM_PRIVATE_SERVERS", HOST);
    app.env("POSTROOM_PROVIDER_CA_FILE", ca_file().to_str().unwrap());
    app.env("RUST_LOG", "trace");
}

fn check_redaction(log: &str) {
    for private in [
        PASSWORD,
        FIRST_SUBJECT,
        "Synthetic body.",
        "Synthetic provider rejection",
    ] {
        assert!(
            !log.contains(private),
            "synthetic credentials, messages and provider errors must be redacted"
        );
    }
}

async fn cli(app: &App, args: &[&str], expected: i32) -> (String, String) {
    let result = app.run(args).await;
    let stdout = String::from_utf8(result.stdout).unwrap();
    let stderr = String::from_utf8(result.stderr).unwrap();
    assert!(
        !stdout.contains(PASSWORD) && !stderr.contains(PASSWORD),
        "CLI printed synthetic credentials"
    );
    assert_eq!(result.status.code(), Some(expected), "{args:?}\n{stderr}");
    (stdout, stderr)
}

fn job_from(log: &str, marker: &str) -> i64 {
    log.lines()
        .find_map(|line| {
            line.split_once(marker)
                .and_then(|(_, rest)| rest.split_whitespace().next())
        })
        .unwrap_or_else(|| panic!("expected {marker:?} in {log}"))
        .parse()
        .unwrap()
}

async fn create_account(app: &App, port: u16) -> i64 {
    let file = tempfile::NamedTempFile::new_in(app.path()).unwrap();
    std::fs::write(file.path(), b"disposable-postroom-login\n").unwrap();
    let password_path = file.path().to_str().unwrap();
    cli(
        app,
        &["user:create-admin", USER, "--password-file", password_path],
        0,
    )
    .await;
    std::fs::write(file.path(), format!("{PASSWORD}\n")).unwrap();
    let (_, log) = cli(
        app,
        &[
            "mail:account:add",
            "--user",
            USER,
            "--username",
            LOGIN,
            "--host",
            HOST,
            "--port",
            &port.to_string(),
            "--password-file",
            password_path,
        ],
        0,
    )
    .await;
    assert!(log.contains("Connected account 1"));
    job_from(&log, "Scheduled sync job ")
}

#[tokio::test]
async fn cli_tls_onboarding_sync_and_idle() {
    let (peer, state) = ImapState::fixture(true).await;
    let mut app = App::new();
    provider_env(&mut app);
    create_account(&app, peer.port).await;
    app.start("--all").await;
    eventually("IMAP IDLE readiness", WAIT, || async {
        peer.assert_running();
        (state.idle_connections.load(Ordering::SeqCst) != 0).then_some(())
    })
    .await;
    let next_subject = "Synthetic message from IDLE";
    for subject in [FIRST_SUBJECT, next_subject] {
        eventually(subject, WAIT, || async {
            peer.assert_running();
            let (output, _) = cli(&app, &["mail:list", "--user", USER, "--account", "1"], 0).await;
            output.contains(subject).then_some(())
        })
        .await;
        if subject == FIRST_SUBJECT {
            state.deliver(8, next_subject);
        }
    }
    let (accounts, _) = cli(&app, &["mail:account:list", "--user", USER], 0).await;
    assert!(accounts.contains("IDLE connected"), "{accounts}");
    let (_, sync) = cli(&app, &["mail:sync", "--user", USER], 0).await;
    assert!(
        sync.contains("Scheduled sync job") || sync.contains("Existing sync job"),
        "{sync}"
    );
    #[cfg(unix)]
    app.shutdown().await;
    #[cfg(not(unix))]
    app.stop().await;
    let log = std::fs::read_to_string(app.path().join("test-server.log")).unwrap();
    for marker in [
        "IMAP IDLE state changed",
        "IMAP sync started",
        "IMAP sync completed",
        "messages_imported=1",
    ] {
        assert!(log.contains(marker), "missing {marker}: {log}");
    }
    assert!(!log.contains(next_subject));
    check_redaction(&log);
}

async fn worker(app: &App) -> Process {
    let mut worker = Process::spawn(app.command(["queue:work"]), app.path().join("worker.log"));
    worker.ready("Worker ready").await;
    worker
}

async fn stop_worker(mut worker: Process) {
    #[cfg(unix)]
    worker.terminate().await;
    #[cfg(not(unix))]
    worker.child.kill().await.unwrap();
    check_redaction(&worker.log());
}

async fn sync_now(app: &App, scope: &[&str]) -> i64 {
    let (_, log) = cli(app, &[&["mail:sync"], scope].concat(), 0).await;
    check_redaction(&log);
    assert!(!log.contains("Waiting for IMAP sync job "));
    job_from(&log, "Scheduled sync job ")
}

async fn sync_wait(app: &App, scope: &[&str], seconds: &str, expected: i32) -> String {
    let (_, log) = cli(
        app,
        &[&["mail:sync"], scope, &["--wait", "--timeout", seconds]].concat(),
        expected,
    )
    .await;
    check_redaction(&log);
    log
}

async fn waiting(app: &App, job: i64) -> Process {
    let args = [
        &["mail:sync"],
        SCOPE.as_slice(),
        &["--wait", "--timeout", "15"],
    ]
    .concat();
    let mut process = Process::spawn(
        app.command(args),
        app.path().join(format!("wait-{job}.log")),
    );
    process
        .ready(&format!("Waiting for IMAP sync job {job}"))
        .await;
    process
}

async fn job_state(server: &SqlitePool, job: i64) -> (String, i64) {
    sqlx::query_as("SELECT state, attempt FROM river_job WHERE id=?")
        .bind(job)
        .fetch_one(server)
        .await
        .unwrap()
}

async fn outcome(server: &SqlitePool, job: i64) -> (String, i64) {
    sqlx::query_as("SELECT outcome, attempt FROM job_runs WHERE job_id=?")
        .bind(job)
        .fetch_one(server)
        .await
        .unwrap()
}

fn assert_completed(log: &str, job: i64, messages: &str) {
    assert!(
        log.contains(&format!(
            "Job {job} completed · 1/1 folders synced · {messages} imported"
        )),
        "{log}"
    );
}

#[tokio::test]
async fn cli_sync_wait_tracks_exact_job_and_outcome() {
    let (peer, state) = ImapState::fixture(false).await;
    let mut app = App::new();
    provider_env(&mut app);
    let first = create_account(&app, peer.port).await;
    let server = app.db(None).await;
    assert_eq!(sync_now(&app, &SCOPE).await, first);
    assert_eq!(job_state(&server, first).await, ("available".into(), 0));
    let (_, invalid) = cli(&app, &["mail:sync", "--user", USER, "--timeout", "1"], 2).await;
    assert!(invalid.contains("--wait"));
    assert!(sync_wait(&app, &SCOPE, "0", 2).await.contains("--timeout"));
    let start = Instant::now();
    let timed_out = sync_wait(&app, &["--user", USER], "1", 1).await;
    assert!(start.elapsed() >= Duration::from_secs(1));
    assert_eq!(job_from(&timed_out, "Waiting for IMAP sync job "), first);
    assert!(timed_out.contains(&format!("Timed out waiting for IMAP sync job {first}")));
    assert_eq!(job_state(&server, first).await, ("available".into(), 0));

    let operator = crate::support::User {
        id: "1".into(),
        cookie: String::new(),
    };
    let mailbox = app.db(Some(&operator)).await;
    sqlx::query(
        "INSERT INTO accounts(id,type,label,email,host,port,security,username,secret)
        VALUES(2,'mail','Unrelated','other@example.test','127.0.0.1',993,'tls','other',X'00')",
    )
    .execute(&mailbox)
    .await
    .unwrap();
    let unrelated = sync_now(&app, &["--user", USER, "--account", "2"]).await;
    sqlx::query(
        "UPDATE river_job SET state='scheduled', scheduled_at=datetime('now','+1 hour') WHERE id=?",
    )
    .bind(unrelated)
    .execute(&server)
    .await
    .unwrap();
    let pause = state.pause_next_list();
    let running_worker = worker(&app).await;
    timeout(WAIT, pause.entered.notified())
        .await
        .expect("worker reached provider LIST");
    let mut wait = waiting(&app, first).await;
    wait.ready(&format!("Job {first} running")).await;
    let jobs: Vec<i64> =
        sqlx::query_scalar("SELECT id FROM river_job WHERE kind='sync_imap' ORDER BY id")
            .fetch_all(&server)
            .await
            .unwrap();
    assert_eq!(jobs, [first, unrelated]);
    pause.release.notify_one();
    assert!(wait.wait(WAIT).await.success());
    assert_completed(&wait.log(), first, "1 message");
    check_redaction(&wait.log());
    assert_eq!(job_state(&server, unrelated).await, ("scheduled".into(), 0));

    state.lists_to_fail.store(1, Ordering::SeqCst);
    let retry_log = sync_wait(&app, &SCOPE, "12", 0).await;
    let retry = job_from(&retry_log, "Waiting for IMAP sync job ");
    assert_ne!(retry, first);
    assert_ne!(retry, unrelated);
    assert!(
        retry_log.contains(&format!("Job {retry} waiting to retry · attempt 1/3")),
        "{retry_log}"
    );
    assert_completed(&retry_log, retry, "0 messages");
    assert_eq!(outcome(&server, retry).await, ("succeeded".into(), 2));
    stop_worker(running_worker).await;

    #[cfg(unix)]
    {
        let paused = sync_now(&app, &SCOPE).await;
        let pause = state.pause_next_list();
        let pausing_worker = worker(&app).await;
        timeout(WAIT, pause.entered.notified())
            .await
            .expect("shutdown worker reached provider LIST");
        stop_worker(pausing_worker).await;
        pause.release.notify_one();
        assert_eq!(outcome(&server, paused).await.0, "cancelled");
        let resumed = worker(&app).await;
        let finished = sync_wait(&app, &SCOPE, "8", 0).await;
        assert_eq!(job_from(&finished, "Waiting for IMAP sync job "), paused);
        assert_completed(&finished, paused, "0 messages");
        stop_worker(resumed).await;
    }

    let failed = sync_now(&app, &SCOPE).await;
    sqlx::query("UPDATE river_job SET max_attempts=1 WHERE id=?")
        .bind(failed)
        .execute(&server)
        .await
        .unwrap();
    state.lists_to_fail.store(1, Ordering::SeqCst);
    let mut wait = waiting(&app, failed).await;
    let final_worker = worker(&app).await;
    assert_eq!(wait.wait(WAIT).await.code(), Some(1));
    assert!(wait.log().contains(&format!(
        "IMAP sync job {failed} failed (retries exhausted)"
    )));
    check_redaction(&wait.log());
    stop_worker(final_worker).await;
    assert_eq!(job_state(&server, failed).await, ("discarded".into(), 1));

    let unconfirmed = sync_now(&app, &SCOPE).await;
    let mut wait = waiting(&app, unconfirmed).await;
    sqlx::query(
        "UPDATE river_job SET state='completed',attempt=1,attempted_at=datetime('now'),
        finalized_at=datetime('now') WHERE id=?",
    )
    .bind(unconfirmed)
    .execute(&server)
    .await
    .unwrap();
    assert_eq!(wait.wait(WAIT).await.code(), Some(1));
    assert!(
        wait.log()
            .contains(&format!("IMAP sync job {unconfirmed} unconfirmed"))
    );
    check_redaction(&wait.log());

    let skipped = sync_now(&app, &SCOPE).await;
    let mut wait = waiting(&app, skipped).await;
    sqlx::query("DELETE FROM accounts WHERE id=1")
        .execute(&mailbox)
        .await
        .unwrap();
    let final_worker = worker(&app).await;
    assert_eq!(wait.wait(WAIT).await.code(), Some(1));
    assert!(
        wait.log()
            .contains(&format!("IMAP sync job {skipped} skipped"))
    );
    check_redaction(&wait.log());
    stop_worker(final_worker).await;
    assert_eq!(outcome(&server, skipped).await.0, "skipped");
    assert_eq!(job_state(&server, unrelated).await, ("scheduled".into(), 0));
    assert_eq!(
        *state.verbs.lock().unwrap(),
        [
            "LOGIN",
            "CAPABILITY",
            "LIST",
            "EXAMINE",
            "UID SEARCH",
            "UID FETCH"
        ]
        .into_iter()
        .map(str::to_owned)
        .collect::<BTreeSet<_>>()
    );
    peer.assert_running();
}
