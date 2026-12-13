use crate::{
    api::Body,
    db::configuration::{self, Area},
};
use aide::axum::{ApiRouter, routing::get_with};
use axum::{Json, extract::State, http::StatusCode};
use riverqueue::database::begin_sqlite_write;
use serde::{Deserialize, Serialize};
use sqlx::SqliteConnection;

use crate::{
    api::{Actor, ApiError, Server},
    search_ai::highlight_provider,
};

pub(crate) fn routes() -> ApiRouter<Server> {
    ApiRouter::new().api_route(
        "/api/configuration/ai/highlights",
        get_with(get_highlight_settings, |op| {
            op.summary("Read the Inbox highlight settings.")
                .description(
                    "Returns whether model-assisted Inbox highlights are on, the data mode and the \
                 chat model override. Postroom extracts local highlights without a model even \
                 when this is off. This operation makes no provider calls.",
                )
        })
        .patch_with(patch_highlight_settings, |op| {
            op.summary("Change the Inbox highlight settings.")
                .description(
                    "Saves the supplied fields; turning model assistance off also sets mode to \
                 candidate_metadata. A change deletes earlier model results, and with assistance \
                 on it queues all Inbox mail, which can cost one provider request per message. \
                 Returns 400 for an invalid chat model name, and 409 when no approved chat model \
                 is saved.",
                )
        }),
    )
}

/// What a model-assisted highlight request sends to the provider.
#[derive(
    Clone, Copy, Default, PartialEq, Eq, Deserialize, Serialize, sqlx::Type, schemars::JsonSchema,
)]
#[serde(rename_all = "snake_case")]
#[sqlx(rename_all = "snake_case")]
pub(super) enum HighlightMode {
    /// Send only candidate IDs, field types, kind and source line numbers.
    #[default]
    CandidateMetadata,
    /// Send a filtered subject and plain-text excerpt (up to 6,000 bytes together) to the saved
    /// provider. The excerpt can include names, locations, order references and ordinary amounts.
    /// Other headers, attachment contents, URLs and internal IDs are omitted. Up to 100 requests per UTC day.
    MessageText,
}

/// Inbox highlight settings. Model assistance is opt-in. Local facts are extracted even when it
/// is off. Highlights cover mail that arrives in or moves to the Inbox.
#[derive(Default, Deserialize, Serialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct HighlightSettings {
    /// Opt in to processing by the saved model.
    pub(super) enabled: bool,
    /// Omit this field or use candidate_metadata to send only candidate metadata. Enable
    /// message_text explicitly to send a filtered subject and plain-text excerpt.
    /// Text may contain names, locations, order references and ordinary amounts. The request
    /// excludes other message headers, attachments, links and internal IDs. The combined subject and
    /// excerpt are capped at 6,000 bytes, with up to 100 text requests per mailbox per UTC day.
    #[serde(default)]
    pub(super) mode: HighlightMode,
    /// A chat model at the AI tagging provider for highlights. Without one, highlights use the
    /// tagging model, which must then be a chat model.
    #[serde(default)]
    pub(super) chat_model: Option<String>,
}

impl Area for HighlightSettings {
    const PREFIX: &'static str = "ai.highlights";
    const GENERATION_FIELDS: &'static [&'static str] = &["enabled", "mode", "chatModel"];
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Quota {
    pub text_request_day: i64,
    pub text_requests: i64,
}

impl Area for Quota {
    const PREFIX: &'static str = "ai.highlights";
}

pub(crate) async fn pause(conn: &mut SqliteConnection) -> anyhow::Result<()> {
    let mut settings = configuration::read::<HighlightSettings>(conn).await?;
    settings.enabled = false;
    settings.mode = HighlightMode::CandidateMetadata;
    configuration::write(conn, &settings).await?;
    Ok(())
}

/// Read the signed-in user's model-assisted Inbox highlights setting.
async fn get_highlight_settings(
    Actor(user): Actor,
    State(server): State<Server>,
) -> Result<Json<HighlightSettings>, ApiError> {
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let settings =
        configuration::read(&mut *mailbox.db.acquire().await.map_err(ApiError::internal)?)
            .await
            .map_err(ApiError::internal)?;
    Ok(Json(settings))
}

/// Set consent for model-assisted Inbox highlights at the currently saved destination. Omitted
/// fields keep their values.
#[derive(Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HighlightPatch {
    /// Enable model assistance for Inbox highlights.
    enabled: Option<bool>,
    /// Select metadata or opt in to sharing a filtered excerpt. Ignored while assistance is off.
    mode: Option<HighlightMode>,
    /// Chat model override. An empty name or null returns to the tagging model.
    #[serde(default, deserialize_with = "chat_override")]
    chat_model: Option<Option<String>>,
}

fn chat_override<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<Option<String>>, D::Error> {
    Option::<String>::deserialize(d).map(Some)
}

async fn patch_highlight_settings(
    Actor(user): Actor,
    State(server): State<Server>,
    Body(input): Body<HighlightPatch>,
) -> Result<Json<HighlightSettings>, ApiError> {
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let mut tx = begin_sqlite_write(&mailbox.db)
        .await
        .map_err(ApiError::internal)?;
    let mut settings = configuration::read::<HighlightSettings>(&mut tx)
        .await
        .map_err(ApiError::internal)?;
    settings.enabled = input.enabled.unwrap_or(settings.enabled);
    settings.mode = if settings.enabled {
        input.mode.unwrap_or(settings.mode)
    } else {
        HighlightMode::CandidateMetadata
    };
    if let Some(model) = input.chat_model {
        settings.chat_model = model
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty());
    }
    let changed = configuration::write(&mut tx, &settings)
        .await
        .map_err(ApiError::internal)?;
    // Checked after the change, so the model it names is the one approved; an error rolls it back.
    let saved = highlight_provider::load(&mut tx, settings.chat_model.clone())
        .await
        .map_err(ApiError::internal)?;
    if let Some(model) = &settings.chat_model
        && !saved.accepts(model)
    {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "Enter a valid chat model name.".into(),
        ));
    }
    if settings.enabled && !saved.approved() {
        return Err(ApiError(
            StatusCode::CONFLICT,
            if settings.chat_model.is_none() {
                "Save an approved AI tagging chat model, or choose a chat model for highlights."
            } else {
                "Save an approved AI tagging model first."
            }
            .into(),
        ));
    }
    if !changed.is_empty() {
        let generation = configuration::generation(&mut tx, HighlightSettings::PREFIX)
            .await
            .map_err(ApiError::internal)?;
        if settings.enabled {
            super::rebuild(&mut tx, generation)
                .await
                .map_err(ApiError::internal)?;
        }
        sqlx::query(
            "UPDATE highlights SET model_generation=NULL,model_facts=NULL,attempts=0,retry_at=NULL",
        )
        .execute(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
        crate::live::publish(&mut *tx, crate::live::Topic::Mail)
            .await
            .map_err(ApiError::internal)?;
        crate::live::publish(&mut *tx, crate::live::Topic::Settings)
            .await
            .map_err(ApiError::internal)?;
    }
    tx.commit().await.map_err(ApiError::internal)?;
    if settings.enabled {
        super::enqueue_for_user(&server.store, &server.queue, user)
            .await
            .map_err(ApiError::internal)?;
    }
    Ok(Json(settings))
}
