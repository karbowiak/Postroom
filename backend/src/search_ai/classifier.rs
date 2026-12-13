use crate::{
    api::Body,
    db::{
        configuration::{self, Area},
        work::{self, Kind},
    },
    mail_grouped::highlights,
    search_ai::{ProviderSettings, queue},
};
use aide::axum::{
    ApiRouter,
    routing::{get_with, post_with},
};
mod automatic;
mod inference;
pub(crate) mod labels;

pub(crate) mod tags;
pub(super) mod usage;
pub(crate) use usage::{UsageSummary, usage_summary};

pub(crate) use automatic::{HoldScope, enqueue_due, enqueue_for_user, held_arrivals};

use std::time::Duration;

use anyhow::Result;
use axum::{Json, extract::State, http::StatusCode};
use riverqueue::{
    Client, InsertOpts, InsertResult, Job, JobArgs, JobState, UniqueOpts, WorkCancelled,
    WorkContext, WorkOutcome, Worker, WorkerTimeout, Workers, database::begin_sqlite_write,
};
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, SqliteConnection, types::Json as SqlJson};

use crate::{
    api::{Actor, ApiError, Server},
    storage::Store,
};

use super::{DEFAULT_OLLAMA, Provider, bad, conflict, invalid, provider, publish};

const CLASSIFIER_MAX_ATTEMPTS: i32 = 3;

pub(super) fn routes() -> ApiRouter<Server> {
    ApiRouter::new()
        .api_route(
            "/api/configuration/ai/tagging",
            get_with(get_classifier, |op| {
                op.summary("Read the AI tagging settings.").description(
                    "Returns the signed-in user's tagging model, engine, threshold and sender \
                     memory settings. Automatic tagging runs only on mail that arrives in or moves \
                     to the Inbox. This operation makes no provider calls.",
                )
            })
            .patch_with(patch_classifier, |op| {
                op.summary("Change the AI tagging settings.").description(
                    "Saves the supplied fields; omitted fields keep their values. This operation \
                     makes no provider calls. A new engine, provider, model or Ollama origin starts \
                     a new generation and turns off model-assisted Inbox highlights. Returns 400 \
                     for invalid values or an unapproved origin, and 409 when tagging with the \
                     remote provider is enabled before one is connected.",
                )
            }),
        )
        .api_route(
            "/api/ai/tagging/status",
            get_with(tagging_status, |op| {
                op.summary("Read the AI tagging status.").description(
                    "Returns the tagging generation and the number of eligible messages with \
                     suggestions that wait for review. This operation makes no provider calls.",
                )
            }),
        )
        .api_route(
            "/api/ai/test",
            post_with(test_classifier, |op| {
                op.summary("Test tagging settings on a synthetic message.")
                    .description(
                        "Classifies one synthetic invoice against one synthetic Invoice tag with \
                         the supplied settings, and saves neither. This sends one request to the \
                         provider and records its usage. Returns 400 for invalid settings, and 502 \
                         when the provider request fails or returns an invalid answer.",
                    )
                    .response::<502, ApiError>()
            }),
        )
        .api_route(
            "/api/ai/tagging/queue",
            post_with(queue_classifier, |op| {
                op.summary("Queue messages for AI tagging.").description(
                    "Queues chosen messages or the most recent eligible messages, in any folder. \
                     Messages already tagged at this generation or already queued are skipped. \
                     Each queued message costs one provider request, unless sender memory decides \
                     its tags. Returns 400 for an invalid selection, and 409 when tagging is off \
                     or no tag exists.",
                )
            }),
        )
        .merge(tags::routes())
        .merge(usage::routes())
}

/// AI tagging settings. Automatic tagging covers mail that arrives in or moves to the Inbox.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ClassifierSettings {
    /// Opt in to tagging new Inbox mail and messages queued on request.
    enabled: bool,
    /// Model service.
    #[serde(default)]
    pub(super) provider: Provider,
    /// How the model is asked: one JSON chat completion, or one System One yes/no question per tag.
    #[serde(default)]
    pub(super) engine: Engine,
    /// Ollama origin approved by the server operator. Used when provider is ollama.
    pub(super) base_url: String,
    /// Provider model identifier.
    pub(super) model: String,
    /// Accept suggestions with a score at or above the threshold without review.
    auto_apply: bool,
    /// Minimum score for automatic acceptance, 0.5 through 1.
    threshold: f64,
    /// Maximum message characters in a request: 1,000 through 12,000 for Ollama, or through
    /// 200,000 for the remote provider.
    max_characters: usize,
    /// Apply consistent manual sender decisions before requesting a model.
    #[serde(default = "sender_memory_enabled")]
    sender_memory: bool,
    /// Number of manual decisions required for a sender rule, 2 through 50.
    #[serde(default = "sender_memory_minimum")]
    sender_memory_min: u8,
}

/// How the tagging model is asked.
///
/// - `chat`: a chat model returns up to three suggestions as JSON.
/// - `decision`: a System One decision model answers one yes/no question per tag.
#[derive(
    Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, schemars::JsonSchema,
)]
#[serde(rename_all = "lowercase")]
pub(super) enum Engine {
    #[default]
    Chat,
    /// Decision models (Clef, Jev, …) answer questions instead of chatting.
    Decision,
}

fn sender_memory_minimum() -> u8 {
    3
}

fn sender_memory_enabled() -> bool {
    true
}

impl Default for ClassifierSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            provider: Provider::Ollama,
            engine: Engine::Chat,
            base_url: DEFAULT_OLLAMA.into(),
            model: "qwen3:4b".into(),
            auto_apply: false,
            threshold: 0.85,
            max_characters: 8_000,
            sender_memory: sender_memory_enabled(),
            sender_memory_min: sender_memory_minimum(),
        }
    }
}

impl ClassifierSettings {
    fn validate(&mut self) -> Result<(), ApiError> {
        self.base_url = provider::local_address(&self.base_url)
            .map_err(invalid)?
            .origin()
            .ascii_serialization();
        self.model = self.model.trim().into();
        provider::validate_model(self.provider, &self.model).map_err(invalid)?;
        let max = if self.provider == Provider::Ollama {
            12_000
        } else {
            200_000
        };
        if !(0.5..=1.0).contains(&self.threshold)
            || !(1_000..=max).contains(&self.max_characters)
            || !(2..=50).contains(&self.sender_memory_min)
        {
            return Err(bad(
                "Invalid classifier threshold, maximum character count or sender history minimum.",
            ));
        }
        Ok(())
    }
}

impl Area for ClassifierSettings {
    const PREFIX: &'static str = "ai.tagging";
    const GENERATION_FIELDS: &'static [&'static str] = &["engine", "provider", "model", "baseUrl"];
}

pub(super) async fn pause_remote(conn: &mut SqliteConnection) -> Result<()> {
    let mut settings = read_settings(conn).await?;
    if settings.provider == Provider::OpenAi {
        settings.enabled = false;
        configuration::write(conn, &settings).await?;
        configuration::bump_generation(conn, ClassifierSettings::PREFIX).await?;
        highlights::settings::pause(conn).await?;
    }
    Ok(())
}

/// AI tagging status.
#[derive(Serialize, schemars::JsonSchema)]
struct ClassifierResponse {
    /// Number of messages with suggestions awaiting review.
    review: i64,
    /// Tagging generation. It increases when the engine, provider, model, origin or a tag
    /// definition changes.
    generation: i64,
}

async fn read_settings(conn: &mut SqliteConnection) -> Result<ClassifierSettings> {
    configuration::read(conn).await
}

async fn classifier_response(conn: &mut SqliteConnection) -> Result<ClassifierResponse> {
    let generation = configuration::generation(conn, ClassifierSettings::PREFIX).await?;
    let mut query = sqlx::QueryBuilder::new(
        "SELECT count(DISTINCT m.id) FROM message_tags a JOIN messages m ON m.id=a.message_id WHERE a.state='suggested' AND ",
    );
    let review = query
        .push(queue::ELIGIBLE)
        .build_query_scalar()
        .fetch_one(conn)
        .await?;
    Ok(ClassifierResponse { review, generation })
}

async fn get_classifier(
    Actor(user): Actor,
    State(server): State<Server>,
) -> Result<Json<ClassifierSettings>, ApiError> {
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    read_settings(&mut *mailbox.db.acquire().await.map_err(ApiError::internal)?)
        .await
        .map(Json)
        .map_err(ApiError::internal)
}

async fn tagging_status(
    Actor(user): Actor,
    State(server): State<Server>,
) -> Result<Json<ClassifierResponse>, ApiError> {
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let mut tx = mailbox.db.begin().await.map_err(ApiError::internal)?;
    Ok(Json(
        classifier_response(&mut tx)
            .await
            .map_err(ApiError::internal)?,
    ))
}

/// Changed tagging fields. Omitted fields keep their values. A new engine, provider, model or
/// origin turns off model-assisted Inbox highlights.
#[derive(Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TaggingPatch {
    /// Opt in to automatic and manual tagging.
    enabled: Option<bool>,
    /// Model service.
    provider: Option<Provider>,
    /// Chat or decision model protocol.
    engine: Option<Engine>,
    /// Ollama origin approved by the server operator. Used when provider is ollama.
    base_url: Option<String>,
    /// Model identifier.
    model: Option<String>,
    /// Accept suggestions with a score at or above the threshold without review.
    auto_apply: Option<bool>,
    /// Minimum score for automatic acceptance, 0.5 through 1.
    threshold: Option<f64>,
    /// Maximum message characters in a request: 1,000 through 12,000 for Ollama, or through
    /// 200,000 for the remote provider.
    max_characters: Option<usize>,
    /// Learn from manual decisions for the same sender.
    sender_memory: Option<bool>,
    /// Required sender history, 2 through 50 decisions.
    sender_memory_min: Option<u8>,
}

async fn patch_classifier(
    Actor(user): Actor,
    State(server): State<Server>,
    Body(input): Body<TaggingPatch>,
) -> Result<Json<ClassifierSettings>, ApiError> {
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let mut tx = begin_sqlite_write(&mailbox.db)
        .await
        .map_err(ApiError::internal)?;
    let old = read_settings(&mut tx).await.map_err(ApiError::internal)?;
    let mut settings = ClassifierSettings {
        enabled: input.enabled.unwrap_or(old.enabled),
        provider: input.provider.unwrap_or(old.provider),
        engine: input.engine.unwrap_or(old.engine),
        base_url: input.base_url.unwrap_or(old.base_url),
        model: input.model.unwrap_or(old.model),
        auto_apply: input.auto_apply.unwrap_or(old.auto_apply),
        threshold: input.threshold.unwrap_or(old.threshold),
        max_characters: input.max_characters.unwrap_or(old.max_characters),
        sender_memory: input.sender_memory.unwrap_or(old.sender_memory),
        sender_memory_min: input.sender_memory_min.unwrap_or(old.sender_memory_min),
    };
    settings.validate()?;
    let row = configuration::read::<ProviderSettings>(&mut tx)
        .await
        .map_err(ApiError::internal)?;
    if settings.enabled {
        match settings.provider {
            Provider::OpenAi => {
                let base = row
                    .base_url
                    .as_deref()
                    .ok_or_else(|| conflict("Connect an AI provider first."))?;
                provider::approved_remote(base).map_err(invalid)?;
            }
            Provider::Ollama => {
                let url = provider::local_address(&settings.base_url).map_err(invalid)?;
                if !provider::allowed_local(&url) {
                    return Err(bad(
                        "This Ollama origin is not approved by the server operator.",
                    ));
                }
            }
        }
    }
    let changed = configuration::write(&mut tx, &settings)
        .await
        .map_err(ApiError::internal)?;
    if changed
        .iter()
        .any(|field| ClassifierSettings::GENERATION_FIELDS.contains(&field.as_str()))
    {
        highlights::settings::pause(&mut tx)
            .await
            .map_err(ApiError::internal)?;
    }
    if !changed.is_empty() {
        publish(&mut tx, crate::live::Topic::Settings).await?;
    }
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Json(settings))
}

/// Test a classifier using synthetic mail and tag definitions.
async fn test_classifier(
    Actor(user): Actor,
    State(server): State<Server>,
    Body(input): Body<ClassifierSettings>,
) -> Result<Json<inference::Classification>, ApiError> {
    let mut settings = input;
    settings.validate()?;
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let row = configuration::read::<ProviderSettings>(
        &mut *mailbox.db.acquire().await.map_err(ApiError::internal)?,
    )
    .await
    .map_err(ApiError::internal)?;
    let connection = row.open(&server.store, user).map_err(ApiError::internal)?;
    let sample = MailSample {
        sender: "Sender <sender@example.test>".into(),
        subject: "Synthetic fixture invoice".into(),
        text: "This synthetic message contains an invoice for test services.".into(),
    };
    let tags = [tags::TagDefinition {
        id: 1,
        name: "Invoice".into(),
        color: tags::TagColor::Blue,
        description: "An invoice for goods or services".into(),
        bundle: false,
    }];
    inference::classify(
        &mailbox.db,
        &settings,
        connection.as_ref(),
        &tags,
        &sample,
        usage::UsagePurpose::Test,
    )
    .await
    .map(Json)
    .map_err(|error| ApiError(StatusCode::BAD_GATEWAY, error.to_string()))
}

/// Messages to queue for AI tagging. Send either messageIds or recent.
#[derive(Deserialize, schemars::JsonSchema)]
#[serde(untagged, deny_unknown_fields)]
enum ClassifierSelection {
    /// Chosen messages.
    Messages {
        /// 1 through 100 logical message IDs.
        #[serde(rename = "messageIds")]
        message_ids: Vec<i64>,
    },
    /// The most recent eligible messages that are not tagged at this generation.
    Recent {
        /// Number of messages, 1 through 250.
        recent: u16,
    },
}

/// Result of a tagging request.
#[derive(Serialize, schemars::JsonSchema)]
struct QueuedClassification {
    /// Messages queued for tagging.
    queued: usize,
    /// Chosen messages that are not eligible, already tagged at this generation or already queued.
    skipped: usize,
}

/// Queue classification for eligible cached messages owned by the current user.
async fn queue_classifier(
    Actor(user): Actor,
    State(server): State<Server>,
    Body(input): Body<ClassifierSelection>,
) -> Result<Json<QueuedClassification>, ApiError> {
    let selection = input;
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let mut read = begin_sqlite_write(&mailbox.db)
        .await
        .map_err(ApiError::internal)?;
    let generation = configuration::generation(&mut read, ClassifierSettings::PREFIX)
        .await
        .map_err(ApiError::internal)?;
    if !read_settings(&mut read)
        .await
        .map_err(ApiError::internal)?
        .enabled
    {
        return Err(conflict("Enable AI tagging first."));
    }
    if tags::definitions(&mut read)
        .await
        .map_err(ApiError::internal)?
        .is_empty()
    {
        return Err(conflict("Create at least one tag before classifying mail."));
    }
    let mut query = sqlx::QueryBuilder::<sqlx::Sqlite>::new("SELECT m.id FROM messages m WHERE ");
    query.push(queue::ELIGIBLE).push(" AND m.classified_generation IS NOT ").push_bind(generation)
        .push(" AND NOT EXISTS(SELECT 1 FROM work WHERE kind='classify' AND target='message:'||m.id AND state IN ('queued','running'))");
    let requested = match selection {
        ClassifierSelection::Messages { mut message_ids } => {
            if !(1..=100).contains(&message_ids.len()) || message_ids.iter().any(|id| *id <= 0) {
                return Err(bad("Supply 1 to 100 positive message IDs."));
            }
            message_ids.sort_unstable();
            message_ids.dedup();
            let count = message_ids.len();
            query
                .push(" AND m.id IN (SELECT value FROM json_each(")
                .push_bind(SqlJson(message_ids))
                .push(")) ORDER BY m.id");
            Some(count)
        }
        ClassifierSelection::Recent { recent } => {
            if !(1..=250).contains(&recent) {
                return Err(bad("Choose 1 to 250 recent messages."));
            }
            query
                .push(" ORDER BY m.sent_at DESC,m.id DESC LIMIT ")
                .push_bind(recent);
            None
        }
    };
    let rows: Vec<i64> = query
        .build_query_scalar()
        .fetch_all(&mut *read)
        .await
        .map_err(ApiError::internal)?;
    let queued = rows.len();
    let requested = requested.unwrap_or(queued);
    for id in rows {
        work::enqueue(
            &mut read,
            Kind::Classify,
            &format!("message:{id}"),
            generation,
            0,
        )
        .await
        .map_err(ApiError::internal)?;
    }
    read.commit().await.map_err(ApiError::internal)?;
    if queued > 0 {
        enqueue_for_user(&server.store, &server.queue, user)
            .await
            .map_err(ApiError::internal)?;
    }
    Ok(Json(QueuedClassification {
        queued,
        skipped: requested - queued,
    }))
}

#[derive(Clone, Debug, Deserialize, JobArgs, Serialize)]
#[river(kind = "search_classify")]
struct ClassifyJob {
    user_id: i64,
}

async fn insert_job(
    queue: &Client,
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    job: &ClassifyJob,
    priority: i16,
) -> Result<InsertResult<ClassifyJob>> {
    let states = [
        JobState::Available,
        JobState::Pending,
        JobState::Retryable,
        JobState::Running,
        JobState::Scheduled,
    ];
    let inserted = queue
        .insert(job.clone())
        .opts(
            InsertOpts::default()
                .with_priority(priority)
                .with_max_attempts(CLASSIFIER_MAX_ATTEMPTS)
                .with_unique(UniqueOpts::new().with_by_args(true).with_by_state(states)),
        )
        .tx(&mut *tx)
        .await?;
    sqlx::query("INSERT INTO job_runs(job_id,user_id) VALUES (?,?) ON CONFLICT(job_id) DO NOTHING")
        .bind(inserted.id())
        .bind(job.user_id)
        .execute(&mut **tx)
        .await?;
    Ok(inserted)
}

#[derive(FromRow, Serialize)]
struct MailSample {
    sender: String,
    subject: String,
    text: String,
}

struct ClassifierWorker(Store);

pub(super) fn register_worker(workers: &mut Workers, store: Store) -> Result<()> {
    workers.add(ClassifierWorker(store))?;
    Ok(())
}

impl Worker<ClassifyJob> for ClassifierWorker {
    type Error = anyhow::Error;

    fn timeout(&self, _: &Job<ClassifyJob>) -> WorkerTimeout {
        WorkerTimeout::After(Duration::from_secs(90))
    }

    async fn work(&self, ctx: WorkContext, job: Job<ClassifyJob>) -> Result<WorkOutcome> {
        tokio::select! {
            biased;
            () = ctx.cancellation_token().cancelled() => Err(anyhow::Error::new(WorkCancelled)),
            result = self.run(job.args.user_id) => result,
        }
    }
}

/// The message a classification reads, while it is eligible and not classified at `generation`.
async fn mail_sample(
    conn: &mut sqlx::SqliteConnection,
    message: i64,
    generation: i64,
) -> sqlx::Result<Option<MailSample>> {
    let mut query = sqlx::QueryBuilder::new(
        "SELECT m.from_address AS sender,m.subject,m.text FROM messages m WHERE ",
    );
    query
        .push(queue::ELIGIBLE)
        .push(" AND m.id=")
        .push_bind(message)
        .push(" AND m.classified_generation IS NOT ")
        .push_bind(generation);
    query.build_query_as().fetch_optional(conn).await
}

impl ClassifierWorker {
    async fn run(&self, user: i64) -> Result<WorkOutcome> {
        if !crate::imap::active_user(&self.0, user).await? {
            return Ok(WorkOutcome::Complete);
        }
        let mailbox = self.0.mailbox(user).await?;
        let db = &mailbox.db;
        let mut tx = begin_sqlite_write(db).await?;
        if !read_settings(&mut tx).await?.enabled || tags::definitions(&mut tx).await?.is_empty() {
            let pending = queue::skip_disabled(&mut tx, Kind::Classify).await?;
            tx.commit().await?;
            return Ok(if pending {
                WorkOutcome::Snooze(Duration::from_secs(1))
            } else {
                WorkOutcome::Complete
            });
        }
        // Put arrivals ahead of an initial mailbox import without defeating retry backoff.
        sqlx::query("UPDATE work SET due_at=0 WHERE kind='classify' AND state='queued'
            AND attempts=0 AND due_at BETWEEN 1 AND unixepoch() AND target IN
            (SELECT target FROM work WHERE kind='notify' AND state IN ('queued','running') AND created_at>unixepoch()-30)")
            .execute(&mut *tx).await?;
        tx.commit().await?;
        let claims = queue::claim(db, Kind::Classify, 8).await?;
        futures_util::future::try_join_all(
            claims.iter().map(|claim| self.classify(db, user, claim)),
        )
        .await?;
        if queue::due(&mut *db.acquire().await?, Kind::Classify).await? {
            Ok(WorkOutcome::Snooze(Duration::from_secs(1)))
        } else {
            Ok(WorkOutcome::Complete)
        }
    }

    async fn classify(&self, db: &sqlx::SqlitePool, user: i64, claim: &queue::Claim) -> Result<()> {
        // Read the message, the tags and the sender's history in one snapshot without the write
        // lock: the history can span much of the mailbox, and other writers would wait for it.
        let mut read = db.begin().await?;
        let message_id = claim.message().unwrap_or_default();
        let settings = read_settings(&mut read).await?;
        let generation = configuration::generation(&mut read, ClassifierSettings::PREFIX).await?;
        let tags = tags::definitions(&mut read).await?;
        let found = mail_sample(&mut read, message_id, generation).await?;
        let Some(sample) = found.filter(|_| settings.enabled && !tags.is_empty()) else {
            read.commit().await?;
            let mut tx = begin_sqlite_write(db).await?;
            // The message may have become eligible since the read, as by a move back to the
            // Inbox, whose queued work this running claim stands for: it goes round again.
            let current = read_settings(&mut tx).await?.enabled
                && !tags::definitions(&mut tx).await?.is_empty()
                && configuration::generation(&mut tx, ClassifierSettings::PREFIX).await?
                    == generation;
            if current
                && mail_sample(&mut tx, message_id, generation)
                    .await?
                    .is_some()
            {
                claim.reschedule(&mut tx, generation).await?;
                tx.commit().await?;
                return Ok(());
            }
            claim.finish(&mut tx).await?;
            // A skipped classification can also release a new arrival from the Inbox hold.
            let arrival: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM work WHERE kind='notify' AND target=?)",
            )
            .bind(&claim.item.target)
            .fetch_one(&mut *tx)
            .await?;
            if arrival {
                crate::live::publish(&mut *tx, crate::live::Topic::Mail).await?;
            }
            tx.commit().await?;
            return Ok(());
        };
        let connection = configuration::read::<ProviderSettings>(&mut read)
            .await?
            .open(&self.0, user)?;
        let memory = if settings.sender_memory {
            tags::learned_rules(
                &mut read,
                &sample.sender,
                message_id,
                settings.sender_memory_min,
            )
            .await?
        } else {
            tags::LearnedRules::default()
        };
        read.commit().await?;
        let learned = !memory.apply.is_empty();
        let suggestions = if learned {
            memory.apply
        } else {
            let output = inference::classify(
                db,
                &settings,
                connection.as_ref(),
                &tags,
                &sample,
                usage::UsagePurpose::Classify,
            )
            .await;
            let mut output = match output {
                Ok(output) => output,
                Err(_) => {
                    let mut tx = begin_sqlite_write(db).await?;
                    let current =
                        configuration::generation(&mut tx, ClassifierSettings::PREFIX).await?;
                    if current != generation {
                        claim.reschedule(&mut tx, current).await?;
                    } else {
                        let retry = (claim.item.attempts < 3)
                            .then_some(crate::auth::now() / 1000 + 30 * claim.item.attempts);
                        claim
                            .retry(&mut tx, "Tagging request failed.", retry)
                            .await?;
                    }
                    tx.commit().await?;
                    return Ok(());
                }
            };
            output
                .tags
                .retain(|tag| !memory.block.contains(&tag.tag_id));
            output.tags
        };
        let model = if learned {
            "sender-memory"
        } else {
            &settings.model
        };
        let mut tx = begin_sqlite_write(db).await?;
        if !claim.current(&mut tx).await? {
            return Ok(());
        }
        let current = configuration::generation(&mut tx, ClassifierSettings::PREFIX).await?;
        if generation != current || read_settings(&mut tx).await? != settings {
            claim.reschedule(&mut tx, current).await?;
            tx.commit().await?;
            return Ok(());
        }
        let mut update = sqlx::QueryBuilder::new("UPDATE messages AS m SET classified_generation=");
        let changed = update
            .push_bind(generation)
            .push(" WHERE m.id=")
            .push_bind(message_id)
            .push(" AND ")
            .push(queue::ELIGIBLE)
            .build()
            .execute(&mut *tx)
            .await?
            .rows_affected();
        claim.finish(&mut tx).await?;
        if changed == 0 {
            tx.commit().await?;
            return Ok(());
        }
        sqlx::query(
            "DELETE FROM message_tags WHERE message_id=? AND source='ai' AND state='suggested'",
        )
        .bind(message_id)
        .execute(&mut *tx)
        .await?;
        for tag in suggestions {
            let state = if learned || (settings.auto_apply && tag.score >= settings.threshold) {
                "accepted"
            } else {
                "suggested"
            };
            sqlx::query(
                "INSERT INTO message_tags(message_id,tag_id,source,state,model,score,reason)
                         VALUES (?,?,'ai',?,?,?,?) ON CONFLICT(message_id,tag_id) DO NOTHING",
            )
            .bind(message_id)
            .bind(tag.tag_id)
            .bind(state)
            .bind(model)
            .bind(tag.score)
            .bind(tag.reason)
            .execute(&mut *tx)
            .await?;
        }
        crate::live::publish(&mut *tx, crate::live::Topic::Mail).await?;
        tx.commit().await?;
        Ok(())
    }
}
