use schemars::JsonSchema;
use std::time::Duration;

use aide::axum::{ApiRouter, routing};
use anyhow::{Result, ensure};
use axum::{
    Json,
    extract::{Query, State, rejection::QueryRejection},
    http::header,
};
use serde::{Deserialize, Serialize};
use sqlx::{SqlitePool, types::Json as DbJson};
use tokio::{
    sync::{Mutex, Semaphore},
    time::{Instant, sleep_until, timeout},
};
use url::Url;

use super::{invalid, preferences, transport};
use crate::{
    api::{Actor, ApiError, Server},
    outbound,
};

const NOMINATIM_URL: &str = "https://nominatim.openstreetmap.org/search";
const MAX_RESPONSE: usize = 32 * 1024;
static PENDING: Semaphore = Semaphore::const_new(10);
static NEXT_LOOKUP: Mutex<Option<Instant>> = Mutex::const_new(None);

pub(super) fn routes() -> ApiRouter<Server> {
    ApiRouter::new().api_route(
        "/api/places",
        routing::get_with(geocode_calendar_place, |op| {
            op.summary("Find map coordinates for an event location.")
                .description(
                    "Looks up an event location in the private place cache of the signed-in user. \
                     On a cache miss, the server sends the normalized text to the Nominatim geocoder. \
                     The field `status` reports a disabled, unsupported or unavailable lookup. \
                     Returns 400 for an empty location or one over 1000 bytes.",
                )
        }),
    )
}

/// The event location to look up.
#[derive(Deserialize, JsonSchema)]
struct PlaceQuery {
    /// Event location text. Only short place names and addresses are sent to the geocoder.
    location: String,
}

/// Map coordinates of a place.
#[derive(Deserialize, Serialize, JsonSchema)]
#[schemars(rename = "DavGeocodedPlace")]
struct Place {
    /// Latitude in decimal degrees.
    lat: f64,
    /// Longitude in decimal degrees.
    lon: f64,
    /// South, north, west and east in decimal degrees.
    bbox: [f64; 4],
}

/// The result of a place lookup.
#[derive(Serialize, JsonSchema)]
#[schemars(rename = "DavPlaceResult")]
#[serde(tag = "status", rename_all = "snake_case")]
enum PlaceResult {
    /// The geocoder found the place.
    Found {
        /// Coordinates of the place.
        place: Place,
    },
    /// The geocoder found no match.
    Missing,
    /// The user turned off event maps in the calendar preferences.
    Disabled,
    /// The text is too long or looks like an online meeting, a link or a room name. The server did not send it.
    Unsupported,
    /// The geocoder is busy, unreachable or returned an invalid response.
    Unavailable,
}

impl From<Option<Place>> for PlaceResult {
    fn from(place: Option<Place>) -> Self {
        match place {
            Some(place) => Self::Found { place },
            None => Self::Missing,
        }
    }
}

/// Look up an event location using the tenant's map preference and private cache.
/// On a cache miss the normalized place text goes to Nominatim. Operators can set
/// `POSTROOM_NOMINATIM_URL` to a Nominatim search endpoint allowed by the outbound policy.
async fn geocode_calendar_place(
    Actor(user): Actor,
    State(state): State<Server>,
    params: Result<Query<PlaceQuery>, QueryRejection>,
) -> Result<Json<PlaceResult>, ApiError> {
    let Query(params) = params.map_err(|_| invalid("Provide an event location."))?;
    if params.location.is_empty() || params.location.len() > 1000 || params.location.contains('\0')
    {
        return Err(invalid("Use an event location of 1–1000 bytes."));
    }
    let result = if let Some(query) = place_query(&params.location) {
        let mailbox = state
            .store
            .mailbox(user)
            .await
            .map_err(ApiError::internal)?;
        lookup(&mailbox.db, &query).await?
    } else {
        PlaceResult::Unsupported
    };
    Ok(Json(result))
}

fn place_query(location: &str) -> Option<String> {
    if location
        .chars()
        .any(|character| character.is_control() && !character.is_whitespace())
    {
        return None;
    }
    let normalized = location
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    if normalized.chars().count() > 200 || !normalized.chars().any(char::is_alphabetic) {
        return None;
    }
    if [
        "http:", "https:", "ftp:", "sip:", "tel:", "mailto:", "www.", "://", "@",
    ]
    .iter()
    .any(|token| normalized.contains(token))
        || normalized.split_whitespace().any(|word| {
            word.split_once('/')
                .is_some_and(|(host, path)| host.contains('.') && !path.is_empty())
        })
    {
        return None;
    }
    let words = normalized
        .split(|character: char| !character.is_alphanumeric())
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>();
    if words.iter().any(|word| {
        matches!(
            *word,
            "zoom"
                | "teams"
                | "hangout"
                | "hangouts"
                | "webex"
                | "whereby"
                | "jitsi"
                | "gotomeeting"
                | "skype"
                | "bluejeans"
                | "chime"
                | "facetime"
                | "discord"
                | "ringcentral"
                | "online"
                | "virtual"
                | "remote"
        )
    }) || words.windows(2).any(|pair| {
        matches!(
            pair,
            ["google", "meet"]
                | ["meet", "google"]
                | ["goto", "meeting"]
                | ["slack", "huddle"]
                | ["dial", "in"]
                | ["conference" | "video" | "phone", "call"]
        )
    }) {
        return None;
    }
    let place = normalized
        .split(',')
        .map(str::trim)
        .filter(|part| !part.is_empty() && !room_label(part))
        .collect::<Vec<_>>()
        .join(", ");
    place.chars().any(char::is_alphabetic).then_some(place)
}

fn room_label(part: &str) -> bool {
    [
        "meeting room",
        "conference room",
        "boardroom",
        "board room",
        "room",
        "rm.",
        "rm",
        "office",
        "floor",
        "desk",
        "hall",
        "lab",
    ]
    .iter()
    .any(|name| {
        part == *name
            || part
                .strip_prefix(name)
                .and_then(|tail| tail.strip_prefix(' '))
                .is_some_and(|tail| {
                    tail.len() <= 6
                        && tail
                            .bytes()
                            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.'))
                })
    })
}

async fn cached(db: &SqlitePool, query: &str) -> Result<Option<PlaceResult>, ApiError> {
    let value =
        sqlx::query_scalar::<_, Option<DbJson<Place>>>("SELECT place FROM places WHERE query=?")
            .bind(query)
            .fetch_optional(db)
            .await
            .map_err(ApiError::internal)?;
    Ok(value.map(|row| row.map(|DbJson(place)| place).into()))
}

async fn lookup(db: &SqlitePool, query: &str) -> Result<PlaceResult, ApiError> {
    if !preferences::event_maps_enabled(db).await? {
        return Ok(PlaceResult::Disabled);
    }
    if let Some(result) = cached(db, query).await? {
        return Ok(result);
    }
    let Ok(_permit) = PENDING.try_acquire() else {
        return Ok(PlaceResult::Unavailable);
    };
    let Ok(mut next) = timeout(Duration::from_secs(10), NEXT_LOOKUP.lock()).await else {
        return Ok(PlaceResult::Unavailable);
    };
    // A concurrent request for this tenant and place may have populated the cache while we waited.
    if let Some(result) = cached(db, query).await? {
        return Ok(if preferences::event_maps_enabled(db).await? {
            result
        } else {
            PlaceResult::Disabled
        });
    }
    if let Some(at) = *next {
        sleep_until(at).await;
    }
    let endpoint = std::env::var("POSTROOM_NOMINATIM_URL").unwrap_or_else(|_| NOMINATIM_URL.into());
    let Ok(url) = transport::service_url(&endpoint) else {
        return Ok(PlaceResult::Unavailable);
    };
    if !preferences::event_maps_enabled(db).await? {
        return Ok(PlaceResult::Disabled);
    }
    let Ok(client) = outbound::http_client(&url).await else {
        return Ok(PlaceResult::Unavailable);
    };
    if !preferences::event_maps_enabled(db).await? {
        return Ok(PlaceResult::Disabled);
    }
    *next = Some(Instant::now() + Duration::from_secs(1));
    let Ok(place) = fetch(client, url, query).await else {
        return Ok(PlaceResult::Unavailable);
    };
    let mut tx = db
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(ApiError::internal)?;
    if !preferences::maps_enabled_in(&mut tx).await? {
        return Ok(PlaceResult::Disabled);
    }
    sqlx::query("INSERT INTO places(query,place) VALUES (?,?) ON CONFLICT(query) DO NOTHING")
        .bind(query)
        .bind(place.as_ref().map(DbJson))
        .execute(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(place.into())
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Coordinate {
    Text(String),
    Number(f64),
}

impl Coordinate {
    fn degrees(self, max: f64) -> Result<f64> {
        let value = match self {
            Self::Text(text) => text.parse()?,
            Self::Number(value) => value,
        };
        ensure!((-max..=max).contains(&value), "invalid geocoder coordinate");
        Ok(value)
    }
}

#[derive(Deserialize)]
struct NominatimPlace {
    lat: Coordinate,
    lon: Coordinate,
    boundingbox: [Coordinate; 4],
}

async fn fetch(client: reqwest::Client, mut url: Url, query: &str) -> Result<Option<Place>> {
    url.query_pairs_mut()
        .extend_pairs([("q", query), ("format", "jsonv2"), ("limit", "1")]);
    let response = client
        .get(url)
        .header(header::ACCEPT, "application/json")
        .header(
            header::USER_AGENT,
            concat!(
                "Postroom/",
                env!("CARGO_PKG_VERSION"),
                " (calendar event locations)"
            ),
        )
        .timeout(Duration::from_secs(10))
        .send()
        .await?;
    ensure!(
        response.status() == reqwest::StatusCode::OK,
        "geocoder request failed"
    );
    let body = transport::read_body(response, MAX_RESPONSE).await?;
    let mut places: Vec<NominatimPlace> = serde_json::from_slice(&body)?;
    ensure!(places.len() <= 1, "geocoder returned too many matches");
    let Some(place) = places.pop() else {
        return Ok(None);
    };
    let [south, north, west, east] = place.boundingbox;
    let bbox = [
        south.degrees(90.0)?,
        north.degrees(90.0)?,
        west.degrees(180.0)?,
        east.degrees(180.0)?,
    ];
    ensure!(
        bbox[0] <= bbox[1] && bbox[2] <= bbox[3],
        "invalid geocoder bounds"
    );
    Ok(Some(Place {
        lat: place.lat.degrees(90.0)?,
        lon: place.lon.degrees(180.0)?,
        bbox,
    }))
}
