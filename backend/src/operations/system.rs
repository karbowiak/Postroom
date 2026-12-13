use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

use aide::axum::ApiRouter;
use axum::{Json, extract::State};
use schemars::JsonSchema;
use serde::Serialize;
use sqlx::SqlitePool;

use crate::api::{Actor, ApiError, Server};

pub(super) fn routes() -> ApiRouter<Server> {
    ApiRouter::new().api_route(
        "/api/system",
        aide::axum::routing::get_with(get_system, |op| {
            op.summary("Read runtime facts and the user's storage use.")
                .description(
                    "Returns the server version, runtime, platform and SQLite version, \
                     and the size of the signed-in user's database by kind of data. \
                     Any signed-in user can call this operation. \
                     The total size is current. Measuring the breakdown by kind reads the whole \
                     database, so it runs in the background, at most every 30 minutes: \
                     `measuring` is true while it runs, and `parts` are the last measurement's, \
                     or empty before the first. Ask again for the new one.",
                )
        }),
    )
}

/// Runtime and database facts for the system panel. The values contain no user data.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LiveSystemSnapshot {
    /// Postroom server version.
    version: &'static str,
    /// Server runtime. Always `Rust`.
    runtime: &'static str,
    /// Operating system of the server, such as `linux` or `macos`.
    platform: &'static str,
    /// Processor architecture of the server, such as `x86_64` or `aarch64`.
    architecture: &'static str,
    /// Database engine. Always `SQLite`.
    database: &'static str,
    /// SQLite library version.
    database_version: String,
}

impl LiveSystemSnapshot {
    pub(crate) async fn read(db: &SqlitePool) -> Result<Self, sqlx::Error> {
        let database_version = sqlx::query_scalar("SELECT sqlite_version()")
            .fetch_one(db)
            .await?;
        Ok(Self {
            version: env!("CARGO_PKG_VERSION"),
            runtime: "Rust",
            platform: std::env::consts::OS,
            architecture: std::env::consts::ARCH,
            database: "SQLite",
            database_version,
        })
    }
}

/// What a kind of data in an account takes up.
#[derive(Clone, Copy, PartialEq, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
enum StorageKind {
    /// Messages, their sources, addresses, folders and tags.
    Mail,
    Attachments,
    /// The full-text search index.
    Search,
    /// Semantic search vectors.
    Embeddings,
    /// Calendars, contacts and places.
    Groupware,
    /// Settings, drafts, background work, free pages and the rest.
    Other,
}

impl StorageKind {
    fn of(table: &str) -> Self {
        match table {
            "messages" | "message_sources" | "message_addresses" | "placements" | "folders"
            | "message_tags" | "tags" | "highlights" | "folder_watches" => Self::Mail,
            "attachments" => Self::Attachments,
            "embeddings" => Self::Embeddings,
            "collections" | "items" | "places" => Self::Groupware,
            table if table.starts_with("message_search") => Self::Search,
            _ => Self::Other,
        }
    }
}

/// The space that one kind of data takes up.
#[derive(Serialize, JsonSchema)]
struct StoragePart {
    /// The kind of data.
    kind: StorageKind,
    /// Bytes, the tables with their indexes.
    bytes: i64,
}

/// The signed-in account's database on disk.
#[derive(Serialize, JsonSchema)]
struct Storage {
    /// The whole database file, in bytes.
    total: i64,
    /// What it holds, largest first, as last measured. Other includes free pages and anything
    /// written since, so the parts add up to `total`. Empty until the first measurement.
    parts: Vec<StoragePart>,
    /// A measurement is running: ask again for its result. `parts` are the last one's meanwhile.
    measuring: bool,
}

/// How long a measured breakdown stands. dbstat walks every page of the database: about a second
/// for 5 GB in the page cache, 20 seconds read cold from a server's disk. So it runs in the
/// background, at most this often per user, and the System panel shows the last one meanwhile.
const MEASURED_FOR: Duration = Duration::from_secs(30 * 60);

/// A user's last measured bytes by table, when they were measured, and whether a measurement runs.
#[derive(Default)]
struct Measurement {
    at: Option<Instant>,
    tables: Vec<(String, i64)>,
    running: bool,
}

static MEASURED: LazyLock<Mutex<HashMap<i64, Measurement>>> = LazyLock::new(Default::default);

/// Measures what each table of a user's database takes up, and keeps it for the System panel.
async fn measure(db: SqlitePool, user: i64) {
    let tables: Result<Vec<(String, i64)>, _> = sqlx::query_as(
        "SELECT s.tbl_name, sum(d.pgsize) FROM dbstat AS d JOIN sqlite_schema AS s ON s.name = d.name
         WHERE d.aggregate = TRUE GROUP BY s.tbl_name",
    )
    .fetch_all(&db)
    .await;
    let mut measured = MEASURED.lock().unwrap_or_else(|e| e.into_inner());
    let entry = measured.entry(user).or_default();
    entry.running = false;
    match tables {
        Ok(tables) => {
            entry.at = Some(Instant::now());
            entry.tables = tables;
        }
        Err(error) => {
            let failure = crate::logging::Failure::of_error(&error);
            tracing::warn!(%failure, "measure a mailbox's storage");
        }
    }
}

impl Storage {
    async fn read(db: &SqlitePool, user: i64) -> Result<Self, sqlx::Error> {
        let total: i64 = sqlx::query_scalar(
            "SELECT page_count * page_size FROM pragma_page_count(), pragma_page_size()",
        )
        .fetch_one(db)
        .await?;
        let (tables, measuring) = {
            let mut measured = MEASURED.lock().unwrap_or_else(|e| e.into_inner());
            let entry = measured.entry(user).or_default();
            let fresh = entry.at.is_some_and(|at| at.elapsed() < MEASURED_FOR);
            if !fresh && !entry.running {
                entry.running = true;
                tokio::spawn(measure(db.clone(), user));
            }
            (entry.tables.clone(), entry.running)
        };
        if tables.is_empty() {
            return Ok(Self {
                total,
                parts: Vec::new(),
                measuring,
            });
        }
        let mut parts: Vec<StoragePart> = Vec::new();
        for (table, bytes) in tables {
            let kind = StorageKind::of(&table);
            match parts.iter_mut().find(|part| part.kind == kind) {
                Some(part) => part.bytes += bytes,
                None => parts.push(StoragePart { kind, bytes }),
            }
        }
        let counted: i64 = parts.iter().map(|part| part.bytes).sum();
        let free = (total - counted).max(0);
        match parts
            .iter_mut()
            .find(|part| part.kind == StorageKind::Other)
        {
            Some(part) => part.bytes += free,
            None => parts.push(StoragePart {
                kind: StorageKind::Other,
                bytes: free,
            }),
        }
        parts.sort_by_key(|part| std::cmp::Reverse(part.bytes));
        Ok(Self {
            total,
            parts,
            measuring,
        })
    }
}

/// Runtime facts and the signed-in user's storage use.
#[derive(Serialize, JsonSchema)]
struct SystemInfo {
    #[serde(flatten)]
    system: LiveSystemSnapshot,
    /// The signed-in user's database. Empty when the user has no mailbox yet.
    storage: Storage,
}

/// Read the runtime and SQLite information shown in the workspace system panel, and what the
/// signed-in account stores. The breakdown is measured in the background (`Storage::read`).
async fn get_system(
    Actor(user): Actor,
    State(server): State<Server>,
) -> Result<Json<SystemInfo>, ApiError> {
    let system = LiveSystemSnapshot::read(&server.store.server)
        .await
        .map_err(ApiError::internal)?;
    // An account that never opened its mailbox stores nothing yet; reading must not create it.
    let storage = match server
        .store
        .existing_mailbox(user)
        .await
        .map_err(ApiError::internal)?
    {
        Some(mailbox) => Storage::read(&mailbox.db, user)
            .await
            .map_err(ApiError::internal)?,
        None => Storage {
            total: 0,
            parts: Vec::new(),
            measuring: false,
        },
    };
    Ok(Json(SystemInfo { system, storage }))
}
