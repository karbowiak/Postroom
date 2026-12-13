use super::{bad, missing};
use crate::{
    api::ApiError,
    db::{
        accounts,
        configuration::{self, Area},
    },
    live,
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sqlx::{SqliteConnection, SqlitePool};

/// Defaults for new mail and delayed sending.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct ComposeSettings {
    /// Plain text added to the body of each new draft, above any quoted text.
    pub signature: String,
    /// Seconds during which a queued send can be cancelled.
    pub send_delay: i64,
    /// Mail account ID for new drafts, or null for automatic selection.
    pub default_account: Option<i64>,
}

impl Default for ComposeSettings {
    fn default() -> Self {
        Self {
            signature: String::new(),
            send_delay: 5,
            default_account: None,
        }
    }
}
impl Area for ComposeSettings {
    const PREFIX: &'static str = "mail.compose";
}

/// Only supplied fields change.
#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct UpdateComposeSettings {
    /// Plain text up to 10,000 bytes.
    signature: Option<String>,
    /// Delay in seconds between zero and thirty.
    send_delay: Option<i64>,
    /// Mail account ID. Pass null to restore automatic selection.
    #[serde(default, deserialize_with = "present_account")]
    default_account: Option<Option<i64>>,
}

fn present_account<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Option<i64>>, D::Error> {
    Option::deserialize(deserializer).map(Some)
}

pub(super) struct SendingAccount {
    pub id: i64,
    pub email: String,
}

pub(super) async fn select_account(
    db: &mut SqliteConnection,
    requested: Option<i64>,
) -> Result<Option<SendingAccount>, ApiError> {
    let account = if let Some(id) = requested {
        Some(
            accounts::get(db, id)
                .await
                .map_err(ApiError::internal)?
                .filter(|a| a.kind == accounts::Kind::Mail)
                .ok_or_else(|| missing("Mail account not found."))?,
        )
    } else {
        let default = compose(db).await?.default_account;
        accounts::list_kind(db, accounts::Kind::Mail)
            .await
            .map_err(ApiError::internal)?
            .into_iter()
            .min_by_key(|a| (Some(a.id) != default, a.id))
    };
    Ok(account.map(|a| SendingAccount {
        id: a.id,
        email: a.email.unwrap_or_default(),
    }))
}

pub(super) async fn compose(db: &mut SqliteConnection) -> Result<ComposeSettings, ApiError> {
    configuration::read(db).await.map_err(ApiError::internal)
}

pub(super) async fn update_compose(
    db: &SqlitePool,
    input: UpdateComposeSettings,
) -> Result<ComposeSettings, ApiError> {
    let mut tx = db
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(ApiError::internal)?;
    let mut settings = compose(&mut tx).await?;
    if let Some(signature) = input.signature {
        settings.signature = signature;
    }
    if let Some(seconds) = input.send_delay {
        settings.send_delay = seconds;
    }
    if settings.signature.len() > 10_000 || !(0..=30).contains(&settings.send_delay) {
        return Err(bad(
            "The signature or send delay is outside the allowed limit.",
        ));
    }
    if let Some(account) = input.default_account {
        if account.is_some() {
            select_account(&mut tx, account).await?;
        }
        settings.default_account = account;
    }
    configuration::write(&mut tx, &settings)
        .await
        .map_err(ApiError::internal)?;
    live::publish(&mut *tx, live::Topic::Settings)
        .await
        .map_err(ApiError::internal)?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(settings)
}
