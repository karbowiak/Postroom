//! The user's data export: their mail as mbox, calendars as iCalendar and contacts as vCard, in
//! one ZIP archive to download.
//!
//! Starting an export needs a recent proof of identity. A River job (`account_export`) builds the
//! archive from the user's own database (`build`) into `users/<id>/exports/<export id>.zip.sealed`,
//! encrypted as it is written with a key of the export's own (`sealed`). The user's database keeps
//! the export's row with that key, wrapped with a key derived from the master key for this user and
//! export. The download decrypts the file as it streams it. A user has at most one export. It
//! expires 7 days after it is ready; cancelling or deleting it, or its expiry, deletes the file
//! and the key (`clean_up`, which the scheduler runs every minute).

mod archive;
mod build;
mod content;
mod sealed;
#[cfg(test)]
mod tests;

use std::{
    collections::HashSet,
    path::{Path as FilePath, PathBuf},
    time::{Duration, Instant},
};

use aide::axum::{
    ApiRouter,
    routing::{delete_with, get_with},
};
use anyhow::Result;
use axum::{
    Json,
    body::Body,
    extract::{Path, State, rejection::PathRejection},
    http::{HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use riverqueue::{
    Client, InsertOpts, Job, JobArgs, WorkContext, WorkOutcome, Worker, WorkerTimeout, Workers,
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, SqlitePool};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::{
    api::{Actor, ApiError, Server},
    auth::{self, Session},
    live, secrets,
    storage::{self, Store},
};

use build::Stop;

/// How long a finished export stays on the server.
const LIFETIME_MS: i64 = 7 * 24 * 3600 * 1000;
/// A build that runs longer than this stops and fails.
const JOB_TIMEOUT: Duration = Duration::from_secs(6 * 3600);
/// A new export's job is queued right after its row is saved; until then the clean-up leaves it.
const QUEUE_GRACE_MS: i64 = 10 * 60 * 1000;
const FILE_SUFFIX: &str = ".zip.sealed";

pub(crate) fn routes() -> ApiRouter<Server> {
    ApiRouter::new()
        .api_route(
            "/api/account/export",
            get_with(current, |op| {
                op.summary("Read your data export.").description(
                    "Returns the signed-in user's data export: while it is built, its progress; \
                     once it is ready, its size and when it expires; or why it failed. \
                     Returns null when the user has no export. \
                     An export expires 7 days after it is ready, and the server then deletes it.",
                )
            })
            .post_with(start, |op| {
                op.summary("Export your data.")
                    .description(
                        "Starts building one ZIP archive of the signed-in user's mail (one mbox \
                         file per folder), calendars (iCalendar) and contacts (vCard), with a \
                         README that says what it holds and what it leaves out. Only messages \
                         whose body Postroom stores are included. The archive holds no passwords, \
                         tokens or settings, and no other user's data. \
                         A finished, failed or expired export is replaced. \
                         Needs a proof of identity from the last ten minutes \
                         (`POST /api/account/verify`). Answers 202 with the new export. \
                         Returns 403 with the code `verification-required` without a recent \
                         proof, and 409 while another export is being built.",
                    )
                    .response::<202, Json<DataExport>>()
            }),
        )
        .api_route(
            "/api/account/export/{id}",
            delete_with(remove, |op| {
                op.summary("Cancel or delete your data export.").description(
                    "Cancels the signed-in user's export while it is built, or deletes it once it \
                     is ready, failed or expired. The server deletes the archive and its key at \
                     once. Returns 404 when the user has no export with this ID.",
                )
            }),
        )
        .api_route(
            "/api/account/export/{id}/download",
            get_with(download, |op| {
                op.summary("Download your data export.")
                    .description(
                        "Streams the signed-in user's finished export as a ZIP archive, \
                         decrypted as it is sent, with \
                         `Content-Disposition: attachment; filename=\"postroom-export-<date>.zip\"`. \
                         The user can download it again until it expires. \
                         Returns 404 when the user has no export with this ID, \
                         and 409 while it is built, or once it failed or expired.",
                    )
                    .response_with::<200, Vec<u8>, _>(|mut response| {
                        let content = &mut response.inner().content;
                        content.clear();
                        content.insert("application/zip".into(), Default::default());
                        response.description("The export's ZIP archive.")
                    })
            }),
        )
}

/// Where an export is: `building`, `ready` to download, `failed`, or `expired` and deleted.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, JsonSchema, sqlx::Type)]
#[serde(rename_all = "lowercase")]
#[sqlx(rename_all = "lowercase")]
enum ExportState {
    Building,
    Ready,
    Failed,
    Expired,
}

/// What a build is doing: reading `mail`, `calendars` or `contacts`, or `finishing` the archive.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, JsonSchema, sqlx::Type)]
#[serde(rename_all = "lowercase")]
#[sqlx(rename_all = "lowercase")]
enum ExportPhase {
    Mail,
    Calendars,
    Contacts,
    Finishing,
}

/// The progress of an export that is being built.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct ExportProgress {
    /// What the build is doing.
    phase: ExportPhase,
    /// Messages, calendar items and contacts done.
    done: i64,
    /// Messages, calendar items and contacts in all. 0 until the build counted them.
    total: i64,
}

/// The signed-in user's data export.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct DataExport {
    /// Export ID: 32 hexadecimal digits.
    id: String,
    state: ExportState,
    /// While the export is built: its progress. Null otherwise.
    progress: Option<ExportProgress>,
    /// The archive's size in bytes, once it is ready.
    size: Option<i64>,
    /// Why the export failed, written for the user. Null unless it failed.
    error: Option<String>,
    /// When the export started, in Unix milliseconds.
    created_at: i64,
    /// When the archive was ready or the build failed, in Unix milliseconds.
    finished_at: Option<i64>,
    /// When the export expires, in Unix milliseconds: 7 days after it is ready.
    expires_at: i64,
    /// When the user last downloaded it, in Unix milliseconds.
    downloaded_at: Option<i64>,
    /// The name the download saves under: `postroom-export-<date>.zip`.
    file_name: String,
}

/// A data export deleted.
#[derive(Serialize, JsonSchema)]
struct ExportRemoved {
    /// True: the export, its archive and its key are gone.
    removed: bool,
}

/// The export in this route.
#[derive(Deserialize, JsonSchema)]
struct ExportPath {
    /// Export ID: 32 hexadecimal digits.
    id: String,
}

#[derive(FromRow)]
struct Row {
    id: String,
    user_id: i64,
    state: ExportState,
    job_id: Option<i64>,
    wrapped_key: Option<Vec<u8>>,
    phase: Option<ExportPhase>,
    progress_done: i64,
    progress_total: i64,
    size: Option<i64>,
    error: Option<String>,
    created_at: i64,
    finished_at: Option<i64>,
    expires_at: i64,
    downloaded_at: Option<i64>,
}

/// The columns of `Row`.
macro_rules! columns {
    () => {
        "id,user_id,state,job_id,wrapped_key,phase,progress_done,progress_total,size,error,\
         created_at,finished_at,expires_at,downloaded_at"
    };
}

impl Row {
    /// The state the user sees: a ready export past its expiry is expired, before the clean-up
    /// deletes it.
    fn state(&self, now: i64) -> ExportState {
        match self.state {
            ExportState::Ready if self.expires_at <= now => ExportState::Expired,
            state => state,
        }
    }

    fn view(&self, now: i64) -> DataExport {
        let state = self.state(now);
        DataExport {
            id: self.id.clone(),
            state,
            progress: (state == ExportState::Building).then(|| ExportProgress {
                phase: self.phase.unwrap_or(ExportPhase::Mail),
                done: self.progress_done,
                total: self.progress_total,
            }),
            size: self.size.filter(|_| state == ExportState::Ready),
            error: self.error.clone().filter(|_| state == ExportState::Failed),
            created_at: self.created_at,
            finished_at: self.finished_at,
            expires_at: self.expires_at,
            downloaded_at: self.downloaded_at,
            file_name: file_name(self.finished_at.unwrap_or(self.created_at)),
        }
    }
}

/// `postroom-export-<date>.zip`, with the UTC date of `at` (Unix milliseconds).
fn file_name(at: i64) -> String {
    let date = jiff::Timestamp::from_millisecond(at)
        .unwrap_or(jiff::Timestamp::UNIX_EPOCH)
        .strftime("%Y-%m-%d");
    format!("postroom-export-{date}.zip")
}

/// The directory of user `user`'s exports.
fn directory(root: &FilePath, user: i64) -> PathBuf {
    root.join("users").join(user.to_string()).join("exports")
}

/// The file of export `export`: named by its ID alone.
fn file_path(root: &FilePath, user: i64, export: &str) -> PathBuf {
    directory(root, user).join(format!("{export}{FILE_SUFFIX}"))
}

/// An export ID as `Uuid::simple` writes it.
fn valid_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn not_found() -> ApiError {
    ApiError::not_found("Export not found.")
}

/// Deletes a file that may already be gone.
async fn remove_file(path: &FilePath) -> std::io::Result<()> {
    match tokio::fs::remove_file(path).await {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

/// The user's export, if any: the database is the user's, and holds at most one.
async fn find(db: &SqlitePool, user: i64) -> Result<Option<Row>, sqlx::Error> {
    sqlx::query_as(concat!(
        "SELECT ",
        columns!(),
        " FROM exports WHERE user_id=?"
    ))
    .bind(user)
    .fetch_optional(db)
    .await
}

/// Read the signed-in user's export.
async fn current(
    Actor(user): Actor,
    State(server): State<Server>,
) -> Result<Json<Option<DataExport>>, ApiError> {
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let row = find(&mailbox.db, user).await.map_err(ApiError::internal)?;
    Ok(Json(row.map(|row| row.view(auth::now()))))
}

/// Start an export of the signed-in user's data. It needs a recent proof of identity.
async fn start(
    session: Session,
    State(server): State<Server>,
) -> Result<(StatusCode, Json<DataExport>), ApiError> {
    session.require_recent_proof()?;
    let user = session.user_id();
    let store = &server.store;
    let mailbox = store.mailbox(user).await.map_err(ApiError::internal)?;
    let db = &mailbox.db;
    storage::private_dir(&directory(store.root(), user)).map_err(ApiError::internal)?;
    let id = Uuid::new_v4().simple().to_string();
    let now = auth::now();
    let mut tx = db
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(ApiError::internal)?;
    let previous: Option<(String, ExportState)> =
        sqlx::query_as("SELECT id,state FROM exports WHERE user_id=?")
            .bind(user)
            .fetch_optional(&mut *tx)
            .await
            .map_err(ApiError::internal)?;
    if let Some((_, ExportState::Building)) = previous {
        return Err(ApiError::conflict(
            "An export is already being built. Wait for it, or cancel it.",
        ));
    }
    sqlx::query("DELETE FROM exports WHERE user_id=?")
        .bind(user)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
    sqlx::query(
        "INSERT INTO exports(id,user_id,state,created_at,expires_at) VALUES (?,?,'building',?,?)",
    )
    .bind(&id)
    .bind(user)
    .bind(now)
    .bind(now + LIFETIME_MS)
    .execute(&mut *tx)
    .await
    .map_err(ApiError::internal)?;
    tx.commit().await.map_err(ApiError::internal)?;
    if let Some((previous, _)) = previous {
        remove_file(&file_path(store.root(), user, &previous))
            .await
            .map_err(ApiError::internal)?;
    }
    let job = match enqueue(store, &server.queue, user, &id).await {
        Ok(job) => job,
        Err(error) => {
            let _ = sqlx::query("DELETE FROM exports WHERE id=?")
                .bind(&id)
                .execute(db)
                .await;
            return Err(ApiError::internal(error));
        }
    };
    sqlx::query("UPDATE exports SET job_id=? WHERE id=?")
        .bind(job)
        .bind(&id)
        .execute(db)
        .await
        .map_err(ApiError::internal)?;
    live::publish(db, live::Topic::Activity)
        .await
        .map_err(ApiError::internal)?;
    let row = find(db, user)
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(not_found)?;
    Ok((StatusCode::ACCEPTED, Json(row.view(now))))
}

/// Queues the job that builds export `export`, and records it in the audit log.
async fn enqueue(store: &Store, queue: &Client, user: i64, export: &str) -> Result<i64> {
    let mut tx = riverqueue::database::begin_sqlite_write(&store.server).await?;
    let job = queue
        .insert(ExportJob {
            user_id: user,
            export_id: export.to_owned(),
        })
        .opts(InsertOpts::default().with_max_attempts(3))
        .tx(&mut tx)
        .await?;
    sqlx::query("INSERT INTO job_runs(job_id,user_id) VALUES (?,?)")
        .bind(job.id())
        .bind(user)
        .execute(&mut *tx)
        .await?;
    auth::audit(&mut tx, user, "account.export", Some(user), "")
        .await
        .map_err(|_| anyhow::anyhow!("could not record the export in the audit log"))?;
    tx.commit().await?;
    Ok(job.id())
}

/// Cancel or delete the signed-in user's export.
async fn remove(
    Actor(user): Actor,
    State(server): State<Server>,
    path: Result<Path<ExportPath>, PathRejection>,
) -> Result<Json<ExportRemoved>, ApiError> {
    let Path(ExportPath { id }) = path.map_err(|_| not_found())?;
    if !valid_id(&id) {
        return Err(not_found());
    }
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let db = &mailbox.db;
    let removed: Option<(ExportState, Option<i64>)> =
        sqlx::query_as("DELETE FROM exports WHERE id=? AND user_id=? RETURNING state,job_id")
            .bind(&id)
            .bind(user)
            .fetch_optional(db)
            .await
            .map_err(ApiError::internal)?;
    let Some((state, job)) = removed else {
        return Err(not_found());
    };
    remove_file(&file_path(server.store.root(), user, &id))
        .await
        .map_err(ApiError::internal)?;
    if let (ExportState::Building, Some(job)) = (state, job) {
        // A job that has not started never runs; a running one stops at its next step.
        if let Err(error) = server.queue.jobs().cancel(job).await
            && !matches!(error, riverqueue::Error::NotFound(_))
        {
            return Err(ApiError::internal(error));
        }
    }
    live::publish(db, live::Topic::Activity)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(ExportRemoved { removed: true }))
}

/// Stream the signed-in user's finished export, decrypting it as it goes.
async fn download(
    Actor(user): Actor,
    State(server): State<Server>,
    path: Result<Path<ExportPath>, PathRejection>,
) -> Result<Response, ApiError> {
    let Path(ExportPath { id }) = path.map_err(|_| not_found())?;
    if !valid_id(&id) {
        return Err(not_found());
    }
    let store = &server.store;
    let mailbox = store.mailbox(user).await.map_err(ApiError::internal)?;
    let db = &mailbox.db;
    let now = auth::now();
    // The export must be this user's, by its row in their database and by the user it names.
    let row = find(db, user)
        .await
        .map_err(ApiError::internal)?
        .filter(|row| row.id == id && row.user_id == user)
        .ok_or_else(not_found)?;
    let (ExportState::Ready, Some(wrapped), Some(size)) =
        (row.state(now), row.wrapped_key.as_deref(), row.size)
    else {
        return Err(ApiError::conflict(match row.state(now) {
            ExportState::Building => "The export is still being built.",
            ExportState::Failed => "The export failed. Start a new one.",
            _ => "The export has expired. Start a new one.",
        }));
    };
    let master = secrets::existing_master_key(store.root()).map_err(ApiError::internal)?;
    let key = sealed::unwrap(&master, user, &id, wrapped).map_err(ApiError::internal)?;
    let file = tokio::fs::File::open(file_path(store.root(), user, &id))
        .await
        .map_err(|error| match error.kind() {
            std::io::ErrorKind::NotFound => {
                ApiError::conflict("The export is no longer on the server. Start a new one.")
            }
            _ => ApiError::internal(error),
        })?;
    let length = file.metadata().await.map_err(ApiError::internal)?.len();
    if sealed::plain_length(length) != u64::try_from(size).ok() {
        return Err(ApiError::internal(anyhow::anyhow!(
            "the export file has an unexpected length"
        )));
    }
    let opener = sealed::Opener::new(file, length, &key)
        .await
        .map_err(ApiError::internal)?;
    sqlx::query("UPDATE exports SET downloaded_at=? WHERE id=?")
        .bind(now)
        .bind(&id)
        .execute(db)
        .await
        .map_err(ApiError::internal)?;
    // Each chunk is authenticated before it is sent: a damaged file ends the download early.
    let chunks = futures_util::stream::unfold(Some(opener), |opener| async move {
        let mut opener = opener?;
        match opener.next().await {
            Ok(Some(chunk)) => Some((Ok(chunk), Some(opener))),
            Ok(None) => None,
            Err(error) => {
                crate::logging::record(crate::logging::Failure::of_value(&error));
                Some((Err(error), None))
            }
        }
    });
    let mut response = Body::from_stream(chunks).into_response();
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/zip"),
    );
    headers.insert(header::CONTENT_LENGTH, HeaderValue::from(size));
    headers.insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_str(&format!(
            "attachment; filename=\"{}\"",
            file_name(row.finished_at.unwrap_or(row.created_at))
        ))
        .map_err(ApiError::internal)?,
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    Ok(response)
}

#[derive(Clone, Debug, Deserialize, JobArgs, Serialize)]
#[river(kind = "account_export")]
struct ExportJob {
    user_id: i64,
    export_id: String,
}

struct ExportWorker {
    store: Store,
}

pub(crate) fn register_worker(workers: &mut Workers, store: Store) -> Result<()> {
    workers.add(crate::logging::Logged(ExportWorker { store }))?;
    Ok(())
}

impl Worker<ExportJob> for ExportWorker {
    type Error = anyhow::Error;

    fn timeout(&self, _: &Job<ExportJob>) -> WorkerTimeout {
        WorkerTimeout::After(JOB_TIMEOUT)
    }

    async fn work(&self, ctx: WorkContext, job: Job<ExportJob>) -> Result<WorkOutcome> {
        let started = Instant::now();
        let ExportJob {
            user_id: user,
            ref export_id,
        } = job.args;
        if !valid_id(export_id) || !crate::imap::active_user(&self.store, user).await? {
            return Ok(WorkOutcome::Complete);
        }
        let mailbox = self.store.mailbox(user).await?;
        let db = &mailbox.db;
        let path = file_path(self.store.root(), user, export_id);
        let result = run(&self.store, db, user, export_id, ctx.cancellation_token()).await;
        if result.is_err() {
            remove_file(&path).await?;
        }
        match result {
            Ok(()) => Ok(WorkOutcome::Complete),
            Err(Stop::Cancelled) => Ok(WorkOutcome::Complete),
            Err(Stop::Interrupted) if started.elapsed() + Duration::from_secs(60) < JOB_TIMEOUT => {
                // The worker shuts down: build it again from the start later. A cancelled
                // export's row is gone, and its job ends here.
                Ok(if building(db, export_id).await? {
                    WorkOutcome::Snooze(Duration::from_secs(5))
                } else {
                    WorkOutcome::Complete
                })
            }
            Err(Stop::Interrupted) => {
                fail(db, export_id, "The export took too long and stopped.").await?;
                Ok(WorkOutcome::Complete)
            }
            Err(Stop::Failed(error)) => {
                if job.row.attempt >= job.row.max_attempts {
                    fail(db, export_id, reason(&error)).await?;
                }
                Err(error)
            }
        }
    }
}

/// Whether export `export` is still wanted and being built.
async fn building(db: &SqlitePool, export: &str) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM exports WHERE id=? AND state='building')")
        .bind(export)
        .fetch_one(db)
        .await
}

/// Builds export `export` of user `user` with a fresh key, and marks it ready.
async fn run(
    store: &Store,
    db: &SqlitePool,
    user: i64,
    export: &str,
    stop: &CancellationToken,
) -> Result<(), Stop> {
    let owned: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM exports WHERE id=? AND user_id=? AND state='building')",
    )
    .bind(export)
    .bind(user)
    .fetch_one(db)
    .await?;
    if !owned {
        return Err(Stop::Cancelled);
    }
    let master = secrets::master_key_or_new(store.root())?;
    let key = sealed::new_key()?;
    let wrapped = sealed::wrap(&master, user, export, &key)?;
    let saved = sqlx::query(
        "UPDATE exports SET wrapped_key=?,phase='mail',progress_done=0,progress_total=0
         WHERE id=? AND state='building'",
    )
    .bind(&wrapped)
    .bind(export)
    .execute(db)
    .await?
    .rows_affected();
    if saved == 0 {
        return Err(Stop::Cancelled);
    }
    let path = file_path(store.root(), user, export);
    storage::private_dir(&directory(store.root(), user))?;
    let file = private_file(&path)?;
    let size = build::archive(
        build::Build { db, export, stop },
        file,
        key,
        jiff::Timestamp::now(),
    )
    .await?;
    let finished = auth::now();
    let ready = sqlx::query(
        "UPDATE exports SET state='ready',phase=NULL,progress_done=progress_total,size=?,
           finished_at=?,expires_at=? WHERE id=? AND state='building'",
    )
    .bind(i64::try_from(size).map_err(anyhow::Error::from)?)
    .bind(finished)
    .bind(finished + LIFETIME_MS)
    .bind(export)
    .execute(db)
    .await?
    .rows_affected();
    if ready == 0 {
        return Err(Stop::Cancelled);
    }
    live::publish(db, live::Topic::Activity).await?;
    Ok(())
}

/// A new file that only the server's user can read, replacing an earlier attempt's.
fn private_file(path: &FilePath) -> std::io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    options.open(path)
}

/// Why a build failed, for the user. The log has the failure's category (logging::Logged).
fn reason(error: &anyhow::Error) -> &'static str {
    let full = error.chain().any(|cause| {
        cause
            .downcast_ref::<std::io::Error>()
            .is_some_and(|error| error.kind() == std::io::ErrorKind::StorageFull)
    });
    if full {
        "The server ran out of disk space while it wrote the export."
    } else {
        "The export could not be built. Try again later."
    }
}

/// Marks a build failed with `message`, and deletes its key.
async fn fail(db: &SqlitePool, export: &str, message: &str) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE exports SET state='failed',wrapped_key=NULL,phase=NULL,error=?,finished_at=?
         WHERE id=? AND state='building'",
    )
    .bind(message)
    .bind(auth::now())
    .bind(export)
    .execute(db)
    .await?;
    live::publish(db, live::Topic::Activity).await
}

/// Deletes what expired or was left behind: expired exports' files and keys, builds whose job is
/// gone, and files that no export owns. Returns how many exports changed.
pub(crate) async fn clean_up(store: &Store) -> Result<usize> {
    let users: Vec<i64> =
        sqlx::query_scalar("SELECT id FROM users WHERE purge_requested_at IS NULL ORDER BY id")
            .fetch_all(&store.server)
            .await?;
    let mut changed = 0;
    let mut failure = None;
    for user in users {
        // A user who never exported has no exports directory: their mailbox stays closed.
        if !tokio::fs::try_exists(directory(store.root(), user)).await? {
            continue;
        }
        match clean_user(store, user).await {
            Ok(count) => changed += count,
            Err(error) => {
                failure.get_or_insert(error);
            }
        }
    }
    failure.map_or(Ok(changed), Err)
}

async fn clean_user(store: &Store, user: i64) -> Result<usize> {
    let Some(mailbox) = store.existing_mailbox(user).await? else {
        return Ok(0);
    };
    let db = &mailbox.db;
    let now = auth::now();
    let rows: Vec<Row> = sqlx::query_as(concat!("SELECT ", columns!(), " FROM exports"))
        .fetch_all(db)
        .await?;
    let none = rows.is_empty();
    let mut kept = HashSet::new();
    let mut changed = 0;
    for row in rows {
        let path = file_path(store.root(), user, &row.id);
        match row.state {
            ExportState::Building => {
                let queued = match row.job_id {
                    Some(job) => {
                        sqlx::query_scalar(
                            "SELECT EXISTS(SELECT 1 FROM river_job WHERE id=? AND state IN
                           ('available','scheduled','running','retryable','pending'))",
                        )
                        .bind(job)
                        .fetch_one(&store.server)
                        .await?
                    }
                    None => row.created_at > now - QUEUE_GRACE_MS,
                };
                if queued {
                    kept.insert(row.id);
                } else {
                    fail(
                        db,
                        &row.id,
                        "The export stopped before it finished. Start it again.",
                    )
                    .await?;
                    changed += 1;
                }
            }
            ExportState::Ready if row.expires_at > now && tokio::fs::try_exists(&path).await? => {
                kept.insert(row.id);
            }
            ExportState::Ready => {
                // The key goes first: without it, what is left of the file cannot be read.
                sqlx::query(
                    "UPDATE exports SET state='expired',wrapped_key=NULL WHERE id=? AND state='ready'",
                )
                .bind(&row.id)
                .execute(db)
                .await?;
                live::publish(db, live::Topic::Activity).await?;
                changed += 1;
            }
            ExportState::Failed | ExportState::Expired => {}
        }
    }
    let mut entries = tokio::fs::read_dir(directory(store.root(), user)).await?;
    while let Some(entry) = entries.next_entry().await? {
        let name = entry.file_name();
        let owned = name
            .to_str()
            .and_then(|name| name.strip_suffix(FILE_SUFFIX))
            .is_some_and(|id| kept.contains(id));
        if !owned && entry.file_type().await?.is_file() {
            remove_file(&entry.path()).await?;
        }
    }
    if none {
        // Without an export, the directory goes too, and the next pass skips this user. A new
        // export makes it again.
        let _ = tokio::fs::remove_dir(directory(store.root(), user)).await;
    }
    Ok(changed)
}
