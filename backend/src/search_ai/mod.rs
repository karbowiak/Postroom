pub(crate) mod classifier;
pub(crate) mod highlight_provider;
mod index;
mod models;
mod prices;
mod provider;
pub(crate) mod queue;
mod vectors;
mod work_api;

use crate::api::Body;
use crate::db::{
    configuration::{self, Area},
    work::Kind,
};
use aide::axum::{
    ApiRouter,
    routing::{get_with, post_with},
};
use anyhow::Result;
use axum::{Json, extract::State, http::StatusCode};
use riverqueue::database::begin_sqlite_write;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::{SqliteConnection, SqlitePool};

use crate::{
    api::{Actor, ApiError, Server},
    secrets,
    storage::Store,
};
use provider::{Connection, Provider, Purpose};

pub(crate) use index::{SEARCH_CANDIDATES, enqueue_due, enqueue_for_user, semantic_search};
pub(crate) use provider::HttpStatus as AiHttpStatus;
pub(crate) use vectors::backfill as backfill_vector_index;

pub(crate) fn register_workers(workers: &mut riverqueue::Workers, store: Store) -> Result<()> {
    index::register_workers(workers, store.clone())?;
    classifier::register_worker(workers, store)
}

const DEFAULT_OLLAMA: &str = "http://127.0.0.1:11434";
const CONNECTION_SCOPE: &str = "configuration:ai.provider.key";

/// Embedding settings for semantic search. Indexing covers all cached mail, not only the Inbox.
#[derive(Clone, Debug, Deserialize, Serialize, schemars::JsonSchema, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct EmbeddingSettings {
    /// Enable indexing and semantic search.
    enabled: bool,
    /// Service used for query and passage vectors.
    #[serde(default)]
    provider: Provider,
    /// Ollama origin approved by the server operator. Used when provider is ollama.
    base_url: String,
    /// Model identifier at the selected service.
    model: String,
    /// Components per vector, 32 through 4096.
    dimensions: u16,
    /// Chunks per provider request.
    batch_size: u16,
    /// Maximum simultaneous batches.
    #[serde(default = "default_concurrency")]
    concurrency: u8,
    /// Prefix prepended to each search query.
    query_prefix: String,
    /// Prefix prepended to each indexed chunk.
    passage_prefix: String,
}

fn default_concurrency() -> u8 {
    1
}

impl Default for EmbeddingSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            provider: Provider::Ollama,
            base_url: DEFAULT_OLLAMA.into(),
            model: "postroom-embedding:4k".into(),
            dimensions: 1024,
            batch_size: 16,
            concurrency: default_concurrency(),
            query_prefix: "Instruct: Given a search query, retrieve relevant emails.\nQuery: "
                .into(),
            passage_prefix: String::new(),
        }
    }
}

impl Area for EmbeddingSettings {
    const PREFIX: &'static str = "ai.embeddings";
    const GENERATION_FIELDS: &'static [&'static str] = &[
        "provider",
        "baseUrl",
        "model",
        "dimensions",
        "queryPrefix",
        "passagePrefix",
    ];
}

impl EmbeddingSettings {
    fn validate(&mut self) -> Result<(), ApiError> {
        self.base_url = provider::local_address(&self.base_url)
            .map_err(invalid)?
            .origin()
            .ascii_serialization();
        self.model = self.model.trim().into();
        provider::validate_model(self.provider, &self.model).map_err(invalid)?;
        if !(32..=4096).contains(&self.dimensions)
            || !(1..=128).contains(&self.batch_size)
            || !(1..=16).contains(&self.concurrency)
            || self.query_prefix.chars().count() > 500
            || self.passage_prefix.chars().count() > 500
        {
            return Err(bad("Invalid embedding settings."));
        }
        Ok(())
    }

    fn index_key(&self, base: Option<&str>) -> String {
        let provider = match self.provider {
            Provider::Ollama => "ollama",
            Provider::OpenAi => "openai",
        };
        let identity = serde_json::json!([
            1,
            base,
            self.model,
            self.dimensions,
            self.query_prefix,
            self.passage_prefix
        ]);
        format!(
            "{provider}:{}",
            data_encoding::HEXLOWER.encode(&Sha256::digest(identity.to_string()))
        )
    }
}

#[derive(Default, Serialize, Deserialize, PartialEq, Clone)]
#[serde(rename_all = "camelCase")]
struct ProviderSettings {
    base_url: Option<String>,
    key_hint: String,
    key: Option<String>,
}

impl Area for ProviderSettings {
    const PREFIX: &'static str = "ai.provider";
}

impl ProviderSettings {
    fn open(&self, store: &Store, user: i64) -> Result<Option<Connection>> {
        let Some(base) = &self.base_url else {
            return Ok(None);
        };
        let key = if let Some(sealed) = &self.key {
            let bytes = data_encoding::BASE64.decode(sealed.as_bytes())?;
            String::from_utf8(secrets::open(store.root(), user, CONNECTION_SCOPE, &bytes)?)?
        } else {
            String::new()
        };
        Ok(Some(Connection {
            base: url::Url::parse(base)?,
            key,
        }))
    }
}

struct Snapshot {
    settings: EmbeddingSettings,
    revision: i64,
    provider: ProviderSettings,
    connection: Option<Connection>,
}

impl Snapshot {
    async fn load(store: &Store, user: i64, db: &SqlitePool) -> Result<Self> {
        let mut tx = db.begin().await?;
        let settings = configuration::read(&mut tx).await?;
        let revision = configuration::generation(&mut tx, EmbeddingSettings::PREFIX).await?;
        let provider = configuration::read::<ProviderSettings>(&mut tx).await?;
        tx.commit().await?;
        let connection = provider.open(store, user)?;
        Ok(Self {
            settings,
            revision,
            provider,
            connection,
        })
    }
    async fn current(&self, conn: &mut SqliteConnection) -> Result<bool> {
        Ok(
            configuration::generation(conn, EmbeddingSettings::PREFIX).await? == self.revision
                && configuration::read::<EmbeddingSettings>(conn)
                    .await?
                    .enabled,
        )
    }
}

pub fn routes() -> ApiRouter<Server> {
    ApiRouter::new()
        .api_route(
            "/api/configuration/ai/embeddings",
            get_with(get_embeddings, |op| {
                op.summary("Read the embedding settings.").description(
                    "Returns the signed-in user's settings for semantic search. \
                     Embeddings cover all cached mail, not only the Inbox. \
                     This operation makes no provider calls.",
                )
            })
            .patch_with(patch_embeddings, |op| {
                op.summary("Change the embedding settings.")
                    .description(
                        "If indexing is on and a field changes, Postroom first embeds one synthetic \
                         text at the provider. A new provider, Ollama origin, model, dimensions or \
                         prefix deletes all vectors. Turning indexing on, or such a change while it \
                         is on, queues all cached mail for embedding. Returns 400 for invalid values, \
                         409 when the AI settings changed during the request, and 502 when the \
                         provider test fails.",
                    )
                    .response::<502, ApiError>()
            }),
        )
        .api_route(
            "/api/ai/embeddings/status",
            get_with(embedding_progress, |op| {
                op.summary("Read embedding index progress.").description(
                    "Returns the settings generation, embedding work counts, the estimated size \
                     of the mail to index and the recent request pace. \
                     This operation makes no provider calls.",
                )
            }),
        )
        .api_route(
            "/api/ai/embeddings/rebuild",
            post_with(rebuild_embeddings, |op| {
                op.summary("Rebuild all embedding vectors.").description(
                    "Deletes all vectors and starts a new generation with the current settings. \
                     When indexing is on, Postroom queues all cached mail and starts the worker, \
                     which sends the text to the provider in batches. \
                     Returns 409 when the AI settings changed during the request.",
                )
            }),
        )
        .api_route(
            "/api/configuration/ai/provider",
            get_with(get_connection, |op| {
                op.summary("Read the AI provider connection.").description(
                    "Returns the saved OpenAI-compatible provider URL, whether a key exists, a \
                     masked key hint and the origins the server operator approves. The key itself \
                     is never returned. This operation makes no provider calls.",
                )
            })
            .patch_with(patch_connection, |op| {
                op.summary("Connect, change or disconnect the AI provider.")
                    .description(
                        "Checks the origin against the operator's list, then lists the provider's \
                         models once to verify the key. An empty baseUrl disconnects the provider. \
                         A disconnect or new origin turns off tagging, highlights and embeddings \
                         that use the remote provider, and deletes remote vectors. Returns 400 for \
                         an unapproved origin or invalid key, 409 when the provider changed during \
                         the request, and 502 when verification fails.",
                    )
                    .response::<502, ApiError>()
            }),
        )
        .merge(classifier::routes())
        .merge(models::routes())
        .merge(work_api::routes())
        .merge(crate::mail_grouped::highlights::settings::routes())
}

fn bad(message: impl Into<String>) -> ApiError {
    ApiError(StatusCode::BAD_REQUEST, message.into())
}
fn invalid(error: impl std::fmt::Display) -> ApiError {
    bad(error.to_string())
}
fn conflict(message: impl Into<String>) -> ApiError {
    ApiError::conflict(message)
}

async fn publish(conn: &mut SqliteConnection, topic: crate::live::Topic) -> Result<(), ApiError> {
    crate::live::publish(conn, topic)
        .await
        .map_err(ApiError::internal)
}

/// Embedding index progress.
#[derive(Serialize, schemars::JsonSchema)]
struct EmbeddingProgress {
    /// Settings generation. It increases when a change makes the existing vectors invalid.
    generation: i64,
    /// Embedding work counts.
    queue: index::EmbeddingQueue,
    /// Estimated size of the mail that indexing covers.
    corpus: index::Corpus,
    /// Recent request speed for the selected model.
    pace: index::Pace,
}

/// Overall state of the embedding index.
///
/// - `paused`: indexing is off.
/// - `working`: a worker is embedding messages.
/// - `pending`: messages wait for embedding.
/// - `error`: some messages failed or wait for a retry.
/// - `ready`: no work waits and the index has vectors.
/// - `idle`: no work waits and the index has no vectors.
#[derive(Serialize, schemars::JsonSchema)]
#[serde(rename_all = "lowercase")]
#[schemars(rename = "EmbeddingIndexStatus")]
enum IndexStatus {
    Paused,
    Working,
    Pending,
    Error,
    Ready,
    Idle,
}

/// Embedding index summary for the signed-in user.
#[derive(Serialize, schemars::JsonSchema)]
pub(crate) struct EmbeddingStatus {
    /// Whether indexing and semantic search are on.
    enabled: bool,
    /// Embedding model identifier.
    model: String,
    /// Vector space identity: the provider name and a hash of the origin, model, dimensions and
    /// prefixes.
    key: String,
    /// Components per vector.
    dimensions: u16,
    /// `Ollama`, or the host name of the remote provider.
    provider: String,
    /// Overall index state.
    status: IndexStatus,
    /// Latest embedding work error while indexing is on.
    error: Option<String>,
    /// Embedding work counts.
    queue: index::EmbeddingQueue,
}

pub(crate) async fn embedding_status(db: &SqlitePool) -> Result<EmbeddingStatus> {
    let mut tx = db.begin().await?;
    let settings = configuration::read::<EmbeddingSettings>(&mut tx).await?;
    let remote = configuration::read::<ProviderSettings>(&mut tx)
        .await?
        .base_url;
    let queue = index::queue(&mut tx).await?;
    let error = if settings.enabled {
        sqlx::query_scalar("SELECT error FROM work WHERE kind='embed' AND error IS NOT NULL ORDER BY updated_at DESC,id DESC LIMIT 1").fetch_optional(&mut *tx).await?
    } else {
        None
    };
    tx.commit().await?;
    let status = if !settings.enabled {
        IndexStatus::Paused
    } else if queue.running > 0 {
        IndexStatus::Working
    } else if queue.queued > 0 {
        IndexStatus::Pending
    } else if queue.failed > 0 || queue.retry > 0 {
        IndexStatus::Error
    } else if queue.done > 0 {
        IndexStatus::Ready
    } else {
        IndexStatus::Idle
    };
    let base = match settings.provider {
        Provider::Ollama => Some(settings.base_url.as_str()),
        Provider::OpenAi => remote.as_deref(),
    };
    let key = settings.index_key(base);
    let provider = match settings.provider {
        Provider::Ollama => "Ollama".into(),
        Provider::OpenAi => remote
            .as_deref()
            .and_then(|base| url::Url::parse(base).ok())
            .and_then(|url| url.host_str().map(str::to_owned))
            .unwrap_or_else(|| "openai".into()),
    };
    Ok(EmbeddingStatus {
        enabled: settings.enabled,
        model: settings.model,
        key,
        dimensions: settings.dimensions,
        provider,
        status,
        error,
        queue,
    })
}

/// Embedding settings for indexing mail and for semantic search.
async fn get_embeddings(
    Actor(user): Actor,
    State(server): State<Server>,
) -> Result<Json<EmbeddingSettings>, ApiError> {
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    configuration::read(&mut *mailbox.db.acquire().await.map_err(ApiError::internal)?)
        .await
        .map(Json)
        .map_err(ApiError::internal)
}

/// Read the generation and durable index progress.
async fn embedding_progress(
    Actor(user): Actor,
    State(server): State<Server>,
) -> Result<Json<EmbeddingProgress>, ApiError> {
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let mut tx = mailbox.db.begin().await.map_err(ApiError::internal)?;
    let settings = configuration::read::<EmbeddingSettings>(&mut tx)
        .await
        .map_err(ApiError::internal)?;
    let queue = index::queue(&mut tx).await.map_err(ApiError::internal)?;
    let corpus = index::corpus(&mut tx).await.map_err(ApiError::internal)?;
    let mut pace = index::pace(&mut tx, &settings.model)
        .await
        .map_err(ApiError::internal)?;
    pace.queued = queue.queued + queue.retry + queue.running;
    let generation = configuration::generation(&mut tx, EmbeddingSettings::PREFIX)
        .await
        .map_err(ApiError::internal)?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Json(EmbeddingProgress {
        generation,
        queue,
        corpus,
        pace,
    }))
}

/// Changed embedding settings. Omitted fields keep their values.
#[derive(Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct EmbeddingPatch {
    /// Enable indexing and semantic search.
    enabled: Option<bool>,
    /// Service used for query and passage vectors.
    provider: Option<Provider>,
    /// Ollama origin approved by the server operator. Used when provider is ollama.
    base_url: Option<String>,
    /// Embedding model ID.
    model: Option<String>,
    /// Components per vector, 32 through 4096.
    dimensions: Option<u16>,
    /// Chunks per provider request, 1 through 128.
    batch_size: Option<u16>,
    /// Concurrent requests, 1 through 16.
    concurrency: Option<u8>,
    /// Prefix prepended to each search query.
    query_prefix: Option<String>,
    /// Prefix prepended to each indexed chunk.
    passage_prefix: Option<String>,
}

/// Result of an embedding rebuild.
#[derive(Serialize, schemars::JsonSchema)]
struct SavedEmbeddings {
    /// Current embedding settings.
    settings: EmbeddingSettings,
    /// Whether existing vectors were deleted for a new generation.
    rebuilt: bool,
    /// Number of messages queued for embedding.
    queued: i64,
}

async fn clear_vectors(conn: &mut SqliteConnection) -> Result<()> {
    sqlx::query("DELETE FROM embeddings")
        .execute(&mut *conn)
        .await?;
    sqlx::query(
        "UPDATE messages SET embedded_generation=NULL WHERE embedded_generation IS NOT NULL",
    )
    .execute(conn)
    .await?;
    Ok(())
}

async fn save_embeddings(
    db: &SqlitePool,
    before: &Snapshot,
    settings: &EmbeddingSettings,
    rebuild: bool,
) -> Result<SavedEmbeddings, ApiError> {
    let mut tx = begin_sqlite_write(db).await.map_err(ApiError::internal)?;
    if configuration::generation(&mut tx, EmbeddingSettings::PREFIX)
        .await
        .map_err(ApiError::internal)?
        != before.revision
        || configuration::read::<EmbeddingSettings>(&mut tx)
            .await
            .map_err(ApiError::internal)?
            != before.settings
        || configuration::read::<ProviderSettings>(&mut tx)
            .await
            .map_err(ApiError::internal)?
            != before.provider
    {
        return Err(conflict("AI settings changed. Reload and try again."));
    }
    configuration::write(&mut tx, settings)
        .await
        .map_err(ApiError::internal)?;
    let mut generation = configuration::generation(&mut tx, EmbeddingSettings::PREFIX)
        .await
        .map_err(ApiError::internal)?;
    if rebuild && generation == before.revision {
        generation = configuration::bump_generation(&mut tx, EmbeddingSettings::PREFIX)
            .await
            .map_err(ApiError::internal)?;
    }
    let rebuilt = generation != before.revision;
    if rebuilt {
        clear_vectors(&mut tx).await.map_err(ApiError::internal)?;
    }
    let queued = if settings.enabled && (rebuilt || !before.settings.enabled) {
        queue::rebuild(&mut tx, Kind::Embed, generation)
            .await
            .map_err(ApiError::internal)? as i64
    } else {
        0
    };
    publish(&mut tx, crate::live::Topic::Settings).await?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(SavedEmbeddings {
        settings: settings.clone(),
        rebuilt,
        queued,
    })
}

/// Rebuild every vector with the current settings.
async fn rebuild_embeddings(
    Actor(user): Actor,
    State(server): State<Server>,
) -> Result<Json<SavedEmbeddings>, ApiError> {
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let before = Snapshot::load(&server.store, user, &mailbox.db)
        .await
        .map_err(ApiError::internal)?;
    let saved = save_embeddings(&mailbox.db, &before, &before.settings, true).await?;
    if saved.settings.enabled {
        wake(&server, user).await;
    }
    Ok(Json(saved))
}

/// Save changed fields. Model changes invalidate existing vectors atomically.
async fn patch_embeddings(
    Actor(user): Actor,
    State(server): State<Server>,
    Body(input): Body<EmbeddingPatch>,
) -> Result<Json<EmbeddingSettings>, ApiError> {
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let before = Snapshot::load(&server.store, user, &mailbox.db)
        .await
        .map_err(ApiError::internal)?;
    let previous = before.settings.clone();
    let mut settings = EmbeddingSettings {
        enabled: input.enabled.unwrap_or(previous.enabled),
        provider: input.provider.unwrap_or(previous.provider),
        base_url: input.base_url.unwrap_or(previous.base_url),
        model: input.model.unwrap_or(previous.model),
        dimensions: input.dimensions.unwrap_or(previous.dimensions),
        batch_size: input.batch_size.unwrap_or(previous.batch_size),
        concurrency: input.concurrency.unwrap_or(previous.concurrency),
        query_prefix: input.query_prefix.unwrap_or(previous.query_prefix),
        passage_prefix: input.passage_prefix.unwrap_or(previous.passage_prefix),
    };
    settings.validate()?;
    if settings.enabled && settings != before.settings {
        provider::embed(
            &mailbox.db,
            &settings,
            before.connection.as_ref(),
            Purpose::Test,
            &["Synthetic embedding configuration test".into()],
        )
        .await
        .map_err(ApiError::provider)?;
    }
    save_embeddings(&mailbox.db, &before, &settings, false).await?;
    if settings.enabled {
        wake(&server, user).await;
    }
    Ok(Json(settings))
}

async fn wake(server: &Server, user: i64) {
    if let Err(error) = enqueue_for_user(&server.store, &server.queue, user).await {
        let failure = crate::logging::Failure::of(&error);
        tracing::warn!(user, %failure, "could not dispatch embedding work immediately");
    }
}

/// Remote AI provider connection, with the credential redacted.
#[derive(Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
struct ConnectionInfo {
    /// Saved provider URL, or the suggested default before setup.
    base_url: String,
    /// Whether a provider has been connected and verified.
    configured: bool,
    /// Whether a sealed credential exists.
    has_key: bool,
    /// Masked suffix of the saved credential. Empty when no key is saved.
    key_hint: String,
    /// Configured host name and port. Empty before setup.
    host: String,
    /// Remote and Ollama origins the server operator allows.
    origins: Vec<String>,
}

async fn connection_info(db: &SqlitePool) -> Result<ConnectionInfo, ApiError> {
    let settings = configuration::read::<ProviderSettings>(
        &mut *db.acquire().await.map_err(ApiError::internal)?,
    )
    .await
    .map_err(ApiError::internal)?;
    let configured = settings.base_url.is_some();
    let base_url = settings
        .base_url
        .unwrap_or_else(|| provider::DEFAULT_AI.into());
    let has_key = settings.key.is_some();
    let key_hint = settings.key_hint;
    let host = if configured {
        let parsed = url::Url::parse(&base_url).map_err(ApiError::internal)?;
        let host = parsed.host_str().unwrap_or_default();
        parsed
            .port()
            .map_or_else(|| host.into(), |port| format!("{host}:{port}"))
    } else {
        String::new()
    };
    Ok(ConnectionInfo {
        base_url,
        configured,
        has_key,
        key_hint,
        host,
        origins: provider::approved_origins(),
    })
}

/// Read the current user’s approved AI connection with credentials redacted.
async fn get_connection(
    Actor(user): Actor,
    State(server): State<Server>,
) -> Result<Json<ConnectionInfo>, ApiError> {
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(connection_info(&mailbox.db).await?))
}

/// Provider connection change. Send no fields to read the current connection unchanged.
#[derive(Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProviderPatch {
    /// Approved OpenAI-compatible base URL. An empty string disconnects the provider.
    base_url: Option<String>,
    /// Write-only credential. Omit to keep the current key for this origin.
    #[schemars(extend("writeOnly"=true))]
    key: Option<String>,
}

async fn save_provider(
    db: &SqlitePool,
    before: &ProviderSettings,
    next: &ProviderSettings,
) -> Result<(), ApiError> {
    let mut tx = begin_sqlite_write(db).await.map_err(ApiError::internal)?;
    if configuration::read::<ProviderSettings>(&mut tx)
        .await
        .map_err(ApiError::internal)?
        != *before
    {
        return Err(conflict("AI provider changed. Reload and try again."));
    }
    configuration::write(&mut tx, next)
        .await
        .map_err(ApiError::internal)?;
    if before.base_url != next.base_url {
        classifier::pause_remote(&mut tx)
            .await
            .map_err(ApiError::internal)?;
        let mut embeddings = configuration::read::<EmbeddingSettings>(&mut tx)
            .await
            .map_err(ApiError::internal)?;
        if embeddings.provider == Provider::OpenAi {
            embeddings.enabled = false;
            configuration::write(&mut tx, &embeddings)
                .await
                .map_err(ApiError::internal)?;
            configuration::bump_generation(&mut tx, EmbeddingSettings::PREFIX)
                .await
                .map_err(ApiError::internal)?;
            clear_vectors(&mut tx).await.map_err(ApiError::internal)?;
        }
    }
    publish(&mut tx, crate::live::Topic::Settings).await?;
    tx.commit().await.map_err(ApiError::internal)
}

/// Verify and save a connection to an operator-approved AI provider.
async fn patch_connection(
    Actor(user): Actor,
    State(server): State<Server>,
    Body(input): Body<ProviderPatch>,
) -> Result<Json<ConnectionInfo>, ApiError> {
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let before = Snapshot::load(&server.store, user, &mailbox.db)
        .await
        .map_err(ApiError::internal)?;
    if input.base_url.is_none() && input.key.is_none() {
        return Ok(Json(connection_info(&mailbox.db).await?));
    }
    if input.base_url.as_deref() == Some("") {
        save_provider(&mailbox.db, &before.provider, &ProviderSettings::default()).await?;
        return Ok(Json(connection_info(&mailbox.db).await?));
    }
    let base_url = input
        .base_url
        .as_deref()
        .or(before.provider.base_url.as_deref())
        .unwrap_or(provider::DEFAULT_AI);
    let (base, local) = provider::approved_remote(base_url).map_err(invalid)?;
    let key = input
        .key
        .as_deref()
        .map(str::trim)
        .or_else(|| {
            before
                .connection
                .as_ref()
                .filter(|old| old.base.origin() == base.origin())
                .map(|old| old.key.as_str())
        })
        .unwrap_or_default();
    if key.len() > 1024 || !key.bytes().all(|v| v.is_ascii_graphic()) || (!local && key.is_empty())
    {
        return Err(bad("Enter a valid API key for this provider."));
    }
    let connection = Connection {
        base,
        key: key.to_owned(),
    };
    provider::probe_connection(&connection)
        .await
        .map_err(ApiError::provider)?;
    let secret = (!key.is_empty())
        .then(|| secrets::seal(server.store.root(), user, CONNECTION_SCOPE, key.as_bytes()))
        .transpose()
        .map_err(ApiError::internal)?;
    let saved = ProviderSettings {
        base_url: Some(connection.base.as_str().trim_end_matches('/').to_owned()),
        key: secret.map(|bytes| data_encoding::BASE64.encode(&bytes)),
        key_hint: key_hint(key),
    };
    save_provider(&mailbox.db, &before.provider, &saved).await?;
    Ok(Json(connection_info(&mailbox.db).await?))
}

fn key_hint(key: &str) -> String {
    match key.len() {
        0 => String::new(),
        1..=4 => "…".into(),
        len => format!("…{}", &key[len - 4..]),
    }
}
