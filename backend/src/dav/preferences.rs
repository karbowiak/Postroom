use aide::axum::{ApiRouter, routing};
use axum::{Json, extract::State};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sqlx::{SqliteConnection, SqlitePool};

use crate::db::configuration::{self, Area};

use super::{Kind, invalid};
use crate::api::{Actor, ApiError, Body, Server};

pub(super) fn routes() -> ApiRouter<Server> {
    ApiRouter::new().api_route(
        "/api/configuration/calendar",
        routing::get_with(get_groupware_preferences, |op| {
            op.summary("Read the calendar and contact preferences.")
                .description(
                    "Returns the calendar and contact preferences of the signed-in user. \
                     A default calendar or address book that is no longer writable reads as null.",
                )
        })
        .patch_with(save_groupware_preferences, |op| {
            op.summary("Change the calendar and contact preferences.")
                .description(
                    "Applies the supplied changes together and returns the saved preferences. \
                     A new refresh interval reschedules the DAV services that use the default interval. \
                     Returns 400 for a collection that is not writable or an unsupported interval.",
                )
        }),
    )
}

/// Calendar and contact preferences of the signed-in user.
#[derive(Deserialize, Serialize, JsonSchema)]
#[schemars(rename = "DavGroupwarePreferences")]
#[serde(rename_all = "camelCase")]
pub(crate) struct Preferences {
    /// Writable calendar to use when creating an event without a specific calendar. Null clears it.
    pub(crate) default_calendar: Option<i64>,
    /// Writable address book to use when creating a contact without a specific book. Null clears it.
    pub(crate) default_address_book: Option<i64>,
    /// Inherited refresh interval. Supported values are 0, 1, 5, 15, 30, 60, 360 and 1440 minutes.
    /// Zero disables periodic refresh for services that use this default.
    pub(crate) sync_interval_minutes: i64,
    /// Allow event location lookups through the configured geocoder.
    pub(crate) event_maps: bool,
    /// The time zone that alerts of all-day and floating events fire in, an IANA name such as
    /// `Europe/Copenhagen`. The apps set it from the device. Null: UTC.
    pub(crate) time_zone: Option<String>,
    /// Alerts a new timed event starts with, as seconds from its start (negative before it).
    pub(crate) default_alerts: Vec<i64>,
    /// Alerts a new all-day event starts with, as seconds from the start of its day (negative before it).
    pub(crate) default_all_day_alerts: Vec<i64>,
}

impl Default for Preferences {
    fn default() -> Self {
        Self {
            default_calendar: None,
            default_address_book: None,
            sync_interval_minutes: 5,
            event_maps: true,
            time_zone: None,
            default_alerts: Vec::new(),
            default_all_day_alerts: Vec::new(),
        }
    }
}

/// The user's time zone for alerts of all-day and floating events (UTC when not set).
pub(crate) async fn time_zone(conn: &mut SqliteConnection) -> anyhow::Result<jiff::tz::TimeZone> {
    let preferences: Preferences = configuration::read(conn).await?;
    Ok(preferences
        .time_zone
        .and_then(|name| jiff::tz::TimeZone::get(&name).ok())
        .unwrap_or(jiff::tz::TimeZone::UTC))
}

impl Area for Preferences {
    const PREFIX: &'static str = "calendar";
}

pub(super) async fn interval_seconds(conn: &mut SqliteConnection) -> anyhow::Result<i64> {
    Ok(configuration::read::<Preferences>(conn)
        .await?
        .sync_interval_minutes
        * 60)
}

/// Calendar settings to change. Omitted fields keep their current values.
#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CalendarPatch {
    /// A writable calendar ID or null to clear the default.
    #[serde(default, deserialize_with = "supplied")]
    #[schemars(with = "Option<i64>")]
    default_calendar: Option<Option<i64>>,
    /// A writable address book ID or null to clear the default.
    #[serde(default, deserialize_with = "supplied")]
    #[schemars(with = "Option<i64>")]
    default_address_book: Option<Option<i64>>,
    /// Inherited refresh interval in minutes. Zero selects manual refresh.
    #[serde(default, deserialize_with = "supplied")]
    #[schemars(with = "i64")]
    sync_interval_minutes: Option<i64>,
    /// Enable geocoding of event locations.
    #[serde(default, deserialize_with = "supplied")]
    #[schemars(with = "bool")]
    event_maps: Option<bool>,
    /// An IANA time zone name, or null for UTC.
    #[serde(default, deserialize_with = "supplied")]
    #[schemars(with = "Option<String>")]
    time_zone: Option<Option<String>>,
    /// Alerts for new timed events: up to 16 offsets in seconds, each within a year.
    #[serde(default, deserialize_with = "supplied")]
    #[schemars(with = "Vec<i64>")]
    default_alerts: Option<Vec<i64>>,
    /// Alerts for new all-day events: up to 16 offsets in seconds, each within a year.
    #[serde(default, deserialize_with = "supplied")]
    #[schemars(with = "Vec<i64>")]
    default_all_day_alerts: Option<Vec<i64>>,
}

fn supplied<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

pub(crate) async fn read(conn: &mut SqliteConnection) -> Result<Preferences, ApiError> {
    let mut prefs: Preferences = configuration::read(conn)
        .await
        .map_err(ApiError::internal)?;
    prefs.default_calendar = writable(conn, Kind::Caldav, prefs.default_calendar).await?;
    prefs.default_address_book = writable(conn, Kind::Carddav, prefs.default_address_book).await?;
    Ok(prefs)
}

pub(crate) async fn preferred_collection_id(
    db: &SqlitePool,
    kind: Kind,
) -> Result<Option<i64>, ApiError> {
    let mut conn = db.acquire().await.map_err(ApiError::internal)?;
    preferred_in(&mut conn, kind).await
}

pub(super) async fn preferred_in(
    conn: &mut SqliteConnection,
    kind: Kind,
) -> Result<Option<i64>, ApiError> {
    let preferences: Preferences = configuration::read(conn)
        .await
        .map_err(ApiError::internal)?;
    let preferred = match kind {
        Kind::Caldav => preferences.default_calendar,
        Kind::Carddav => preferences.default_address_book,
    };
    writable(conn, kind, preferred).await
}

async fn writable(
    conn: &mut SqliteConnection,
    kind: Kind,
    id: Option<i64>,
) -> Result<Option<i64>, ApiError> {
    let Some(id) = id else {
        return Ok(None);
    };
    sqlx::query_scalar("SELECT id FROM collections WHERE id=? AND kind=? AND writable=1")
        .bind(id)
        .bind(kind.collection_kind())
        .fetch_optional(&mut *conn)
        .await
        .map_err(ApiError::internal)
}

/// Read the signed-in user's calendar and contact preferences.
async fn get_groupware_preferences(
    Actor(user): Actor,
    State(state): State<Server>,
) -> Result<Json<Preferences>, ApiError> {
    let mailbox = state
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let mut tx = mailbox.db.begin().await.map_err(ApiError::internal)?;
    let settings = read(&mut tx).await?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Json(settings))
}

/// Apply calendar and contact preference changes together.
async fn save_groupware_preferences(
    Actor(user): Actor,
    State(state): State<Server>,
    Body(patch): Body<CalendarPatch>,
) -> Result<Json<Preferences>, ApiError> {
    let mailbox = state
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let mut tx = mailbox
        .db
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(ApiError::internal)?;
    let mut prefs = read(&mut tx).await?;
    for (field, kind, value) in [
        (
            &mut prefs.default_calendar,
            Kind::Caldav,
            patch.default_calendar,
        ),
        (
            &mut prefs.default_address_book,
            Kind::Carddav,
            patch.default_address_book,
        ),
    ] {
        if let Some(id) = value {
            if writable(&mut tx, kind, id).await? != id {
                return Err(invalid(
                    "Choose a currently synchronized writable collection of the correct type.",
                ));
            }
            *field = id;
        }
    }
    if let Some(minutes) = patch.sync_interval_minutes {
        if !matches!(minutes, 0 | 1 | 5 | 15 | 30 | 60 | 360 | 1440) {
            return Err(invalid("Choose a supported groupware refresh interval."));
        }
        prefs.sync_interval_minutes = minutes;
    }
    if let Some(enabled) = patch.event_maps {
        prefs.event_maps = enabled;
    }
    if let Some(zone) = patch.time_zone {
        if zone
            .as_deref()
            .is_some_and(|name| jiff::tz::TimeZone::get(name).is_err())
        {
            return Err(invalid(
                "Choose a time zone by its IANA name, such as Europe/Copenhagen.",
            ));
        }
        prefs.time_zone = zone;
    }
    for (field, value) in [
        (&mut prefs.default_alerts, patch.default_alerts),
        (
            &mut prefs.default_all_day_alerts,
            patch.default_all_day_alerts,
        ),
    ] {
        if let Some(offsets) = value {
            if offsets.len() > super::alerts::LIMIT
                || offsets.iter().any(|offset| offset.abs() > 366 * 86_400)
            {
                return Err(invalid(
                    "Default alerts are up to 16 offsets, each within a year of the event.",
                ));
            }
            *field = offsets;
        }
    }
    let changed = configuration::write(&mut tx, &prefs)
        .await
        .map_err(ApiError::internal)?;
    if changed.iter().any(|key| key == "syncIntervalMinutes") {
        sqlx::query(
            "UPDATE accounts SET next_sync_at=COALESCE(last_attempt_at+?,0)
             WHERE type IN ('caldav','carddav') AND sync_interval_seconds IS NULL AND next_sync_at<>?",
        )
        .bind(prefs.sync_interval_minutes * 60)
        .bind(super::sync::EDIT_REFRESH_DUE)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
    }
    if !changed.is_empty() {
        crate::live::publish(&mut *tx, crate::live::Topic::Settings)
            .await
            .map_err(ApiError::internal)?;
    }
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Json(prefs))
}

pub(super) async fn event_maps_enabled(db: &SqlitePool) -> Result<bool, ApiError> {
    let mut conn = db.acquire().await.map_err(ApiError::internal)?;
    maps_enabled_in(&mut conn).await
}

pub(super) async fn maps_enabled_in(conn: &mut SqliteConnection) -> Result<bool, ApiError> {
    Ok(configuration::read::<Preferences>(conn)
        .await
        .map_err(ApiError::internal)?
        .event_maps)
}
