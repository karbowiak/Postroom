//! The signed-in user's reading preferences. Applying the delay is a client action.
use aide::axum::{ApiRouter, routing::get_with};
use axum::{Json, extract::State};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::{
    api::{Actor, ApiError, Body, Server},
    db::configuration::{self, Area},
    live::{self, Topic},
};

pub(crate) fn routes() -> ApiRouter<Server> {
    ApiRouter::new().api_route(
        "/api/configuration/mail/reading",
        get_with(get_mail_reading, |op| {
            op.summary("Read the mail reading preferences.")
                .description(
                    "Returns the signed-in user's reading preferences. \
                     A missing setting gives a mark-as-read delay of 3 seconds.",
                )
        })
        .patch_with(save_mail_reading, |op| {
            op.summary("Change the mail reading preferences.")
                .description(
                    "Changes only the fields in the body and returns the full preferences. \
                     Set `markReadDelay` to 0 through 300 seconds, or to null to turn automatic mark-as-read off. \
                     A changed value sends a settings event to connected clients. \
                     Returns 400 for a delay above 300 seconds.",
                )
        }),
    )
}

/// Reading preferences. A missing setting defaults to a three-second delay.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MailReadingSettings {
    /// Whole seconds before marking an open message as read. Null disables the timer.
    #[serde(deserialize_with = "Deserialize::deserialize")]
    #[schemars(range(min = 0, max = 300))]
    mark_read_delay: Option<u16>,
}

impl Default for MailReadingSettings {
    fn default() -> Self {
        Self {
            mark_read_delay: Some(3),
        }
    }
}

impl Area for MailReadingSettings {
    const PREFIX: &'static str = "mail.reading";
}

async fn get_mail_reading(
    Actor(user): Actor,
    State(server): State<Server>,
) -> Result<Json<MailReadingSettings>, ApiError> {
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let mut conn = mailbox.db.acquire().await.map_err(ApiError::internal)?;
    configuration::read(&mut conn)
        .await
        .map(Json)
        .map_err(ApiError::internal)
}

// Distinguish an omitted field from an explicit null. The latter is valid for the delay only.
fn present<'de, T: Deserialize<'de>, D: serde::Deserializer<'de>>(
    input: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(input).map(Some)
}

// An untagged struct variant accepts only a JSON object.
/// Preferences to change. Omitted fields keep their current value.
#[derive(Deserialize, JsonSchema)]
#[serde(untagged, deny_unknown_fields)]
enum ReadingPatch {
    Update {
        /// Use null to disable automatic mark-as-read.
        #[serde(default, rename = "markReadDelay", deserialize_with = "present")]
        #[schemars(with = "Option<u16>", range(min = 0, max = 300))]
        mark_read_delay: Option<Option<u16>>,
    },
}

async fn save_mail_reading(
    Actor(user): Actor,
    State(server): State<Server>,
    Body(ReadingPatch::Update { mark_read_delay }): Body<ReadingPatch>,
) -> Result<Json<MailReadingSettings>, ApiError> {
    if mark_read_delay.flatten().is_some_and(|delay| delay > 300) {
        return Err(ApiError::bad("Use a delay of 0 to 300 seconds or null."));
    }
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let mut tx = mailbox
        .db
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(ApiError::internal)?;
    let mut settings: MailReadingSettings = configuration::read(&mut tx)
        .await
        .map_err(ApiError::internal)?;
    if let Some(delay) = mark_read_delay {
        settings.mark_read_delay = delay;
    }
    if !configuration::write(&mut tx, &settings)
        .await
        .map_err(ApiError::internal)?
        .is_empty()
    {
        live::publish(&mut *tx, Topic::Settings)
            .await
            .map_err(ApiError::internal)?;
    }
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Json(settings))
}
