use schemars::JsonSchema;
use std::{
    ops::Range,
    time::{SystemTime, UNIX_EPOCH},
};

use aide::axum::{ApiRouter, routing};
use anyhow::{Context, Result, ensure};
use axum::{
    Json,
    extract::{Path, Query, State, rejection::QueryRejection},
    http::{HeaderMap, StatusCode},
};
use mail_parser::DateTime;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{
    Body, Kind, ObjectDetail, alerts, calendar_read, contacts::Removed, content, invalid,
    not_found, write,
};
use crate::api::{Actor, ApiError, Server};

pub(super) fn routes() -> ApiRouter<Server> {
    ApiRouter::new()
        .api_route(
            "/api/events",
            routing::post_with(create, |op| {
                op.summary("Create a calendar event.")
                    .description(
                        "Writes a new event to the CalDAV provider and caches the saved version. \
                         Without `calendarId`, the server uses the default calendar or the first writable calendar. \
                         Returns 400 for invalid fields, 403 for a read-only calendar, 404 for an unknown calendar, \
                         and 502 when the provider request fails.",
                    )
                    .response::<201, Json<Saved>>()
            }),
        )
        .api_route(
            "/api/calendars/{id}/events",
            routing::post_with(create_in_calendar, |op| {
                op.summary("Create an event in one calendar.")
                    .description(
                        "Works like `POST /api/events` with `calendarId` set to this calendar. \
                         Returns 400 when `calendarId` in the body names a different calendar.",
                    )
                    .response::<201, Json<Saved>>()
            }),
        )
        .api_route(
            "/api/events/{id}",
            routing::patch_with(update, |op| {
                super::reviewed_write(op)
                    .summary("Change or move a calendar event.")
                    .description(
                        "Changes the main event of the calendar object on the CalDAV provider. \
                         For a repeating event, the change applies to the whole series. \
                         A different `calendarId` copies the event to that calendar and then deletes the original. \
                         Returns 409 when the provider version changed, 412 when `If-Match` does not match the cache, \
                         and 422 when the object has no editable event.",
                    )
            })
            .delete_with(delete, |op| {
                super::reviewed_write(op)
                    .summary("Delete a calendar event or one occurrence.")
                    .description(
                        "Deletes the calendar object on the CalDAV provider and from the cache. \
                         With `occurrence`, the server excludes only that occurrence of a repeating event. \
                         Returns 400 for an invalid `occurrence` or an `occurrence` on an event that does not repeat, \
                         409 when the provider version changed and 412 when `If-Match` does not match the cache.",
                    )
            }),
        )
}

/// Event fields to change. Omitted fields keep their current values.
#[derive(Default, Deserialize, JsonSchema)]
#[schemars(rename = "DavEventChanges")]
#[serde(rename_all = "camelCase")]
pub(crate) struct Changes {
    /// Event title of up to 500 bytes. It cannot be empty.
    pub(crate) summary: Option<String>,
    /// Location text of up to 1000 bytes. An empty string removes it.
    pub(crate) location: Option<String>,
    /// Description of up to 20000 bytes. An empty string removes it.
    pub(crate) description: Option<String>,
    /// Whether the event uses dates without a time.
    pub(crate) all_day: Option<bool>,
    /// New start: `YYYY-MM-DD` for an all-day event, or an RFC 3339 time with an offset or `Z`.
    pub(crate) start: Option<String>,
    /// New exclusive end in the same format as `start`. When omitted, the server keeps the event length.
    pub(crate) end: Option<String>,
    /// The event's alerts, replacing all of the series' alerts: up to 16. An empty list removes them.
    /// Changed occurrences of a repeating event keep their own.
    #[serde(default)]
    pub(crate) alerts: Option<Vec<alerts::Alert>>,
}

/// A new calendar event.
#[derive(Deserialize, JsonSchema)]
#[schemars(rename = "DavEventCreate")]
#[serde(rename_all = "camelCase")]
pub(crate) struct Create {
    /// Calendar for the event. Defaults to the default calendar or the first writable calendar.
    pub(crate) calendar_id: Option<i64>,
    /// Event title of up to 500 bytes. It cannot be empty.
    pub(crate) summary: String,
    /// Location text of up to 1000 bytes.
    pub(crate) location: Option<String>,
    /// Description of up to 20000 bytes.
    pub(crate) description: Option<String>,
    /// Whether the event uses dates without a time.
    pub(crate) all_day: bool,
    /// Start: `YYYY-MM-DD` for an all-day event, or an RFC 3339 time with an offset or `Z`.
    pub(crate) start: String,
    /// Exclusive end in the same format as `start`. It must be after the start.
    pub(crate) end: String,
    /// The event's alerts: up to 16.
    #[serde(default)]
    pub(crate) alerts: Option<Vec<alerts::Alert>>,
}

/// Event changes and an optional move to another calendar. Send at least one field.
#[derive(Deserialize, JsonSchema)]
#[schemars(rename = "DavEventPatch")]
#[serde(rename_all = "camelCase")]
pub(crate) struct Patch {
    /// Calendar to move the event to. The server copies the event there and then deletes the original.
    pub(crate) calendar_id: Option<i64>,
    #[serde(flatten)]
    pub(crate) changes: Changes,
}

/// Options for deleting a calendar event.
#[derive(Deserialize, JsonSchema)]
pub(crate) struct DeleteQuery {
    /// Start of one occurrence of a repeating event to delete. Use the `start` value of the occurrence from a range result.
    /// Omit it to delete an event that does not repeat.
    pub(crate) occurrence: Option<String>,
}

/// The saved calendar event.
#[derive(Serialize, JsonSchema)]
#[schemars(rename = "DavEventSaved")]
pub(crate) struct Saved {
    /// The saved calendar object.
    event: ObjectDetail,
    /// Present when the server copied the event to the new calendar but could not delete the original.
    #[serde(skip_serializing_if = "Option::is_none")]
    warning: Option<String>,
    /// The confirmed, versioned event in the same format as a calendar range result.
    /// Refresh the calendar range when omitted, such as for a recurring event, a partial move, or a save without an active ETag.
    #[serde(skip_serializing_if = "Option::is_none")]
    occurrence: Option<calendar_read::Occurrence>,
}

impl Saved {
    fn new(event: ObjectDetail, warning: Option<String>) -> Self {
        let occurrence = if warning.is_none() {
            calendar_read::saved_occurrence(&event)
        } else {
            None
        };
        Self {
            event,
            warning,
            occurrence,
        }
    }
}

/// Create an event in the calendar named by the path.
async fn create_in_calendar(
    actor: Actor,
    state: State<Server>,
    Path(super::Resource { id }): Path<super::Resource<i64>>,
    Body(mut event): Body<Create>,
) -> Result<(StatusCode, Json<Saved>), ApiError> {
    if event.calendar_id.is_some_and(|other| other != id) {
        return Err(invalid(
            "The calendar in the body must match the calendar ID.",
        ));
    }
    event.calendar_id = Some(id);
    create(actor, state, Body(event)).await
}

pub(crate) async fn create(
    Actor(user): Actor,
    State(state): State<Server>,
    Body(input): Body<Create>,
) -> Result<(StatusCode, Json<Saved>), ApiError> {
    let uid = format!("{}@postroom", Uuid::new_v4());
    let blank = format!(
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Postroom//EN\r\nBEGIN:VEVENT\r\nUID:{uid}\r\nCREATED:{}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
        now_stamp()
    );
    let raw = patch(
        &blank,
        Changes {
            summary: Some(input.summary),
            location: input.location,
            description: input.description,
            all_day: Some(input.all_day),
            start: Some(input.start),
            end: Some(input.end),
            alerts: input.alerts,
        },
    )?;
    let mailbox = state
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let target = write::destination(&mailbox.db, Kind::Caldav, input.calendar_id).await?;
    let filename = format!("{uid}.ics");
    let Json(event) = write::put(
        &mailbox.db,
        &state.store,
        user,
        Kind::Caldav,
        &target,
        write::Put::New(&filename),
        raw,
    )
    .await?;
    Ok((StatusCode::CREATED, Json(Saved::new(event, None))))
}

pub(crate) async fn update(
    Actor(user): Actor,
    State(state): State<Server>,
    Path(id): Path<i64>,
    headers: HeaderMap,
    Body(input): Body<Patch>,
) -> Result<Json<Saved>, ApiError> {
    let mailbox = state
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let target = write::existing(&mailbox.db, Kind::Caldav, id).await?;
    let reviewed = target.reviewed(&headers)?;
    let original = target.cached.raw.as_deref().ok_or_else(not_found)?;
    let changes = input.changes;
    let destination = input
        .calendar_id
        .filter(|id| *id != target.cached.collection_id);
    let raw = if destination.is_some() && changes.is_empty() {
        original.to_owned()
    } else {
        patch(original, changes)?
    };
    if let Some(destination) = destination {
        let (event, warning) = write::move_to(
            &mailbox.db,
            &state.store,
            user,
            Kind::Caldav,
            target,
            &headers,
            write::MoveDestination {
                collection_id: destination,
                raw,
            },
        )
        .await?;
        return Ok(Json(Saved::new(event, warning)));
    }
    let Json(event) = write::put(
        &mailbox.db,
        &state.store,
        user,
        Kind::Caldav,
        &target,
        write::Put::Update(reviewed),
        raw,
    )
    .await?;
    Ok(Json(Saved::new(event, None)))
}

pub(crate) async fn delete(
    Actor(user): Actor,
    State(state): State<Server>,
    Path(id): Path<i64>,
    headers: HeaderMap,
    params: Result<Query<DeleteQuery>, QueryRejection>,
) -> Result<Json<Removed>, ApiError> {
    let Query(params) = params.map_err(|_| invalid("Invalid occurrence query."))?;
    let mailbox = state
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let target = write::existing(&mailbox.db, Kind::Caldav, id).await?;
    if let Some(occurrence) = params.occurrence {
        let tag = target.reviewed(&headers)?;
        let current = target.cached.raw.as_deref().ok_or_else(not_found)?;
        let raw = exclude(current, &occurrence)?;
        let _ = write::put(
            &mailbox.db,
            &state.store,
            user,
            Kind::Caldav,
            &target,
            write::Put::Update(tag),
            raw,
        )
        .await?;
        return Ok(Json(Removed { ok: true }));
    }
    write::delete(
        &mailbox.db,
        &state.store,
        user,
        Kind::Caldav,
        target,
        &headers,
    )
    .await?;
    Ok(Json(Removed { ok: true }))
}

pub(super) fn now_stamp() -> String {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    format!("{}Z", basic_datetime(now as i64))
}

pub(super) fn basic_datetime(seconds: i64) -> String {
    let date = DateTime::from_timestamp(seconds);
    format!(
        "{:04}{:02}{:02}T{:02}{:02}{:02}",
        date.year, date.month, date.day, date.hour, date.minute, date.second
    )
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Zone {
    Date,
    Floating,
    Utc,
    Named(String),
}

#[derive(Clone, Debug)]
pub(super) struct Time {
    pub civil: i64,
    pub zone: Zone,
}

impl Time {
    fn value(&self, name: &str) -> String {
        let datetime = basic_datetime(self.civil);
        match &self.zone {
            Zone::Date => format!("{name};VALUE=DATE:{}", &datetime[..8]),
            Zone::Floating => format!("{name}:{datetime}"),
            Zone::Utc => format!("{name}:{datetime}Z"),
            Zone::Named(id) => format!("{name};TZID=\"{id}\":{datetime}"),
        }
    }

    pub fn from_property(property: &content::Line<'_>) -> Result<Self> {
        let value = property.value;
        if value.len() == 8 {
            return Ok(Self {
                civil: basic_time(value)?,
                zone: Zone::Date,
            });
        }
        let (civil, zone) = if let Some(value) = value.strip_suffix('Z') {
            (basic_time(value)?, Zone::Utc)
        } else {
            let zone = property.param("TZID").map_or(Zone::Floating, Zone::Named);
            (basic_time(value)?, zone)
        };
        Ok(Self { civil, zone })
    }

    fn convert(&self, all_day: bool) -> Self {
        match (all_day, &self.zone) {
            (true, Zone::Date) | (false, Zone::Floating | Zone::Utc | Zone::Named(_)) => {
                self.clone()
            }
            (true, _) => Self {
                civil: self.civil.div_euclid(86400) * 86400,
                zone: Zone::Date,
            },
            (false, Zone::Date) => Self {
                civil: self.civil,
                zone: Zone::Utc,
            },
        }
    }
}

pub(super) fn parse_api_time(value: &str, all_day: bool, floating: bool) -> Result<Time> {
    ensure!(
        value.len() <= 40 && value.is_ascii(),
        "Use a valid ISO 8601 date or timestamp."
    );
    if all_day {
        ensure!(
            value.len() == 10 && value.as_bytes()[4] == b'-' && value.as_bytes()[7] == b'-',
            "Dates must look like YYYY-MM-DD."
        );
        return Ok(Time {
            civil: basic_time(&value.replace('-', ""))?,
            zone: Zone::Date,
        });
    }
    let (date, time) = value
        .split_once('T')
        .context("Use an ISO 8601 timestamp.")?;
    let date = parse_api_time(date, true, false)?.civil;
    let (time, offset) = if floating {
        (time, 0)
    } else if let Some(time) = time.strip_suffix('Z') {
        (time, 0)
    } else {
        let separator = time
            .find(['+', '-'])
            .context("Include a timezone offset or Z.")?;
        let (time, offset) = time.split_at(separator);
        let sign = if offset.starts_with('-') { -1 } else { 1 };
        ensure!(
            offset.len() == 6 && offset.as_bytes()[3] == b':',
            "Invalid timezone offset."
        );
        let hours = number(&offset[1..3])?;
        let minutes = number(&offset[4..])?;
        ensure!(hours <= 23 && minutes <= 59, "Invalid timezone offset.");
        (time, sign * (hours * 3600 + minutes * 60))
    };
    let (time, fraction) = time.split_once('.').unwrap_or((time, "0"));
    ensure!(
        !fraction.is_empty() && fraction.bytes().all(|b| b.is_ascii_digit()),
        "Invalid seconds."
    );
    let time = time.as_bytes();
    ensure!(
        (time.len() == 5 || time.len() == 8)
            && time[2] == b':'
            && (time.len() == 5 || time[5] == b':'),
        "Use an ISO 8601 timestamp."
    );
    let hours = number(std::str::from_utf8(&time[..2])?)?;
    let minutes = number(std::str::from_utf8(&time[3..5])?)?;
    let seconds = if time.len() == 8 {
        number(std::str::from_utf8(&time[6..])?)?
    } else {
        0
    };
    ensure!(
        hours < 24 && minutes < 60 && seconds < 60,
        "Invalid time of day."
    );
    let civil = date + hours * 3600 + minutes * 60 + seconds - offset;
    ensure!(
        (1..=9999).contains(&DateTime::from_timestamp(civil).year),
        "Timestamp is outside the supported years."
    );
    Ok(Time {
        civil,
        zone: if floating { Zone::Floating } else { Zone::Utc },
    })
}

fn number(value: &str) -> Result<i64> {
    ensure!(
        !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_digit()),
        "Invalid date or time."
    );
    Ok(value.parse()?)
}

pub(super) fn basic_time(value: &str) -> Result<i64> {
    ensure!(
        value.is_ascii() && (value.len() == 8 || value.len() == 15 && value.as_bytes()[8] == b'T'),
        "Invalid calendar date or time."
    );
    let year = number(&value[..4])?;
    let month = number(&value[4..6])?;
    let day = number(&value[6..8])?;
    let (hour, minute, second) = if value.len() == 15 {
        (
            number(&value[9..11])?,
            number(&value[11..13])?,
            number(&value[13..15])?,
        )
    } else {
        (0, 0, 0)
    };
    ensure!(
        (1..=9999).contains(&year)
            && (1..=12).contains(&month)
            && (1..=31).contains(&day)
            && hour < 24
            && minute < 60
            && second < 60,
        "Invalid calendar date or time."
    );
    let time = DateTime {
        year: year as u16,
        month: month as u8,
        day: day as u8,
        hour: hour as u8,
        minute: minute as u8,
        second: second as u8,
        tz_hour: 0,
        tz_minute: 0,
        tz_before_gmt: false,
    };
    let timestamp = time.to_timestamp();
    ensure!(
        DateTime::from_timestamp(timestamp).day == time.day,
        "Invalid day of month."
    );
    Ok(timestamp)
}

/// Parse a non-negative RFC 5545 duration, `[+]P(nW | [nD][T[nH][nM][nS]])`, into seconds.
/// Weeks stand alone, and time units must appear in H, M, S order after `T`.
pub(super) fn duration(value: &str) -> Result<i64> {
    const INVALID: &str = "Invalid event duration.";
    const TOO_LONG: &str = "Event duration is too long.";
    let seconds = |count: &str, multiplier: i64| {
        ensure!(
            !count.is_empty() && count.bytes().all(|byte| byte.is_ascii_digit()),
            INVALID
        );
        count
            .parse::<i64>()
            .ok()
            .and_then(|count| count.checked_mul(multiplier))
            .context(TOO_LONG)
    };
    ensure!(value.is_ascii(), INVALID);
    let rest = value
        .strip_prefix('+')
        .unwrap_or(value)
        .strip_prefix('P')
        .context(INVALID)?;
    let (date, time) = rest
        .split_once('T')
        .map_or((rest, None), |(date, time)| (date, Some(time)));
    ensure!(!date.is_empty() || time.is_some(), INVALID);
    let mut total = 0i64;
    if !date.is_empty() {
        let (count, unit) = date.split_at(date.len() - 1);
        let multiplier = match unit {
            "D" => 86400,
            "W" if time.is_none() => 604800,
            _ => anyhow::bail!(INVALID),
        };
        total = seconds(count, multiplier)?;
    }
    if let Some(mut time) = time {
        ensure!(!time.is_empty(), INVALID);
        let mut last = 0;
        while !time.is_empty() {
            let at = time.find(|c: char| !c.is_ascii_digit()).context(INVALID)?;
            let (order, multiplier) = match time.as_bytes()[at] {
                b'H' => (1, 3600),
                b'M' => (2, 60),
                b'S' => (3, 1),
                _ => anyhow::bail!(INVALID),
            };
            ensure!(order > last, INVALID);
            last = order;
            total = total
                .checked_add(seconds(&time[..at], multiplier)?)
                .context(TOO_LONG)?;
            time = &time[at + 1..];
        }
    }
    ensure!(total <= 86400 * 36600, TOO_LONG);
    Ok(total)
}

pub(super) fn event_ranges(lines: &[String]) -> Result<Vec<Range<usize>>> {
    let mut depth = 0;
    let mut event = None;
    let mut ranges = Vec::new();
    for (index, raw) in lines.iter().enumerate() {
        let line = content::line(raw)?;
        if line.name == "BEGIN" {
            if depth == 1 && line.value.eq_ignore_ascii_case("VEVENT") {
                event = Some(index + 1);
            }
            depth += 1;
        } else if line.name == "END" {
            depth -= 1;
            if depth == 1
                && let Some(start) = event.take()
            {
                ranges.push(start..index);
            }
        }
    }
    Ok(ranges)
}

pub(super) fn properties(lines: &[String], range: Range<usize>) -> Vec<content::Line<'_>> {
    let mut depth = 0;
    lines[range]
        .iter()
        .filter_map(|line| {
            let line = content::line(line).ok()?;
            match line.name.as_str() {
                "BEGIN" => depth += 1,
                "END" => depth -= 1,
                _ if depth == 0 => return Some(line),
                _ => {}
            }
            None
        })
        .collect()
}

fn series(lines: &[String]) -> Result<Range<usize>, ApiError> {
    event_ranges(lines)
        .map_err(ApiError::internal)?
        .into_iter()
        .find(|range| {
            !properties(lines, range.clone())
                .iter()
                .any(|line| line.name == "RECURRENCE-ID")
        })
        .ok_or_else(|| {
            ApiError(
                StatusCode::UNPROCESSABLE_ENTITY,
                "This calendar object has no editable event.".into(),
            )
        })
}

fn set(lines: &mut Vec<String>, start: usize, name: &str, value: Option<String>) {
    let end = event_ranges(lines)
        .expect("valid calendar")
        .into_iter()
        .find(|range| range.start == start)
        .expect("existing calendar event")
        .end;
    content::set_property(lines, start..end, name, value);
}

fn modified(lines: &mut Vec<String>, range: Range<usize>) {
    let sequence = properties(lines, range.clone())
        .iter()
        .find(|line| line.name == "SEQUENCE")
        .and_then(|line| line.value.parse::<u32>().ok())
        .unwrap_or_default()
        .saturating_add(1);
    let now = now_stamp();
    set(
        lines,
        range.start,
        "SEQUENCE",
        Some(format!("SEQUENCE:{sequence}")),
    );
    set(
        lines,
        range.start,
        "DTSTAMP",
        Some(format!("DTSTAMP:{now}")),
    );
    set(
        lines,
        range.start,
        "LAST-MODIFIED",
        Some(format!("LAST-MODIFIED:{now}")),
    );
}

fn patch(raw: &str, changes: Changes) -> Result<String, ApiError> {
    let mut lines = content::unfold(raw).map_err(ApiError::internal)?;
    let range = series(&lines)?;
    if changes.is_empty() {
        return Err(invalid("Provide at least one event field to change."));
    }
    if changes.all_day.is_some() || changes.start.is_some() || changes.end.is_some() {
        let (start, end) = edited_times(&properties(&lines, range.clone()), &changes)
            .map_err(|error| invalid(error.to_string()))?;
        if let Some(start) = start {
            set(
                &mut lines,
                range.start,
                "DTSTART",
                Some(start.value("DTSTART")),
            );
        }
        set(&mut lines, range.start, "DURATION", None);
        set(&mut lines, range.start, "DTEND", Some(end.value("DTEND")));
    }
    for (name, value, limit) in [
        ("SUMMARY", changes.summary, 500),
        ("LOCATION", changes.location, 1000),
        ("DESCRIPTION", changes.description, 20000),
    ] {
        let Some(value) = value else {
            continue;
        };
        let value = if name == "SUMMARY" {
            value.trim()
        } else {
            value.as_str()
        };
        if value.len() > limit
            || value
                .chars()
                .any(|c| c.is_control() && !matches!(c, '\r' | '\n' | '\t'))
            || name == "SUMMARY" && value.is_empty()
        {
            return Err(invalid("Invalid event summary, location, or description."));
        }
        set(
            &mut lines,
            range.start,
            name,
            (!value.is_empty()).then(|| format!("{name}:{}", content::escape_text(value))),
        );
    }
    if let Some(list) = changes.alerts {
        alerts::validate(&list).map_err(|error| invalid(error.to_string()))?;
        let range = series(&lines)?;
        let title = properties(&lines, range.clone())
            .iter()
            .find(|line| line.name == "SUMMARY")
            .map(|line| content::decoded(line.value))
            .unwrap_or_default();
        alerts::write(&mut lines, range, &list, &title)
            .map_err(|error| invalid(error.to_string()))?;
    }
    let range = series(&lines)?;
    modified(&mut lines, range);
    Ok(content::serialize(&lines))
}

impl Changes {
    fn is_empty(&self) -> bool {
        self.summary.is_none()
            && self.location.is_none()
            && self.description.is_none()
            && self.all_day.is_none()
            && self.start.is_none()
            && self.end.is_none()
            && self.alerts.is_none()
    }
}

fn edited_times(
    properties: &[content::Line<'_>],
    changes: &Changes,
) -> Result<(Option<Time>, Time)> {
    let existing = |name| {
        properties
            .iter()
            .find(|line| line.name == name)
            .map(Time::from_property)
            .transpose()
    };
    let old_start = existing("DTSTART")?;
    let old_end = existing("DTEND")?;
    let all_day = changes.all_day.unwrap_or(
        old_start
            .as_ref()
            .is_some_and(|time| time.zone == Zone::Date),
    );
    let explicit_start = changes
        .start
        .as_ref()
        .map(|value| parse_api_time(value, all_day, false))
        .transpose()?;
    let start = explicit_start
        .as_ref()
        .cloned()
        .or_else(|| old_start.as_ref().map(|time| time.convert(all_day)))
        .context("Provide an event start.")?;
    let explicit_end = changes
        .end
        .as_ref()
        .map(|value| parse_api_time(value, all_day, false))
        .transpose()?;
    let default_duration = if all_day { 86400 } else { 3600 };
    let old_duration = if let (Some(a), Some(b)) = (&old_start, &old_end) {
        Some(b.civil - a.civil)
    } else {
        properties
            .iter()
            .find(|line| line.name == "DURATION")
            .map(|line| duration(line.value))
            .transpose()?
    };
    let mode_changed = old_start
        .as_ref()
        .is_some_and(|old| (old.zone == Zone::Date) != all_day);
    let end = explicit_end
        .or_else(|| {
            if explicit_start.is_none() {
                old_end
                    .map(|time| time.convert(all_day))
                    .filter(|end| end.civil > start.civil)
            } else {
                None
            }
        })
        .unwrap_or_else(|| Time {
            civil: start.civil
                + if mode_changed {
                    default_duration
                } else {
                    old_duration
                        .filter(|duration| *duration > 0)
                        .unwrap_or(default_duration)
                },
            zone: start.zone.clone(),
        });
    ensure!(
        compare_time(&end)? > compare_time(&start)?,
        "The end must be after the start."
    );
    let start = (explicit_start.is_some() || mode_changed).then_some(start);
    Ok((start, end))
}

pub(super) fn exclude(raw: &str, occurrence: &str) -> Result<String, ApiError> {
    let mut lines = content::unfold(raw).map_err(ApiError::internal)?;
    let range = series(&lines)?;
    let master = properties(&lines, range.clone());
    let recurring = master
        .iter()
        .any(|line| matches!(line.name.as_str(), "RRULE" | "RDATE"));
    let start = master
        .iter()
        .find(|line| line.name == "DTSTART")
        .ok_or_else(|| invalid("The series has no start time."))?;
    let start = Time::from_property(start).map_err(|error| invalid(error.to_string()))?;
    let target = parse_api_time(
        occurrence,
        start.zone == Zone::Date,
        start.zone == Zone::Floating,
    )
    .map_err(|error| invalid(error.to_string()))?;
    if !recurring {
        return Err(invalid(
            "The event does not repeat. Delete it without an occurrence.",
        ));
    }
    let uid = master
        .iter()
        .find(|line| line.name == "UID")
        .map(|line| line.value)
        .unwrap_or_default()
        .to_owned();
    let mut matched = Vec::new();
    let mut instant = target.civil;
    for exception in event_ranges(&lines).map_err(ApiError::internal)? {
        let properties = properties(&lines, exception.clone());
        if !properties
            .iter()
            .any(|line| line.name == "UID" && line.value == uid)
        {
            continue;
        }
        let time = |name| {
            properties
                .iter()
                .find(|line| line.name == name)
                .and_then(|line| Time::from_property(line).ok())
                .and_then(|time| compare_time(&time).ok())
        };
        let Some(recurrence) = time("RECURRENCE-ID") else {
            continue;
        };
        if recurrence == target.civil || time("DTSTART") == Some(target.civil) {
            matched.push((exception, recurrence));
        }
    }
    if matched.len() > 1 {
        return Err(ApiError(
            StatusCode::CONFLICT,
            "Multiple exceptions have this occurrence time.".into(),
        ));
    }
    if let Some((exception, recurrence)) = matched.pop() {
        instant = recurrence;
        lines.drain(exception.start - 1..=exception.end);
    }
    let civil = if let Zone::Named(zone) = &start.zone {
        instant
            + i64::from(
                super::timezone::offset(zone, instant)
                    .map_err(|error| invalid(error.to_string()))?,
            )
    } else {
        instant
    };
    let time = Time {
        civil,
        zone: start.zone,
    };
    let range = series(&lines)?;
    lines.insert(range.end, time.value("EXDATE"));
    let range = series(&lines)?;
    modified(&mut lines, range);
    Ok(content::serialize(&lines))
}

pub(super) fn compare_time(time: &Time) -> Result<i64> {
    match &time.zone {
        Zone::Named(zone) => super::timezone::to_utc(zone, time.civil),
        _ => Ok(time.civil),
    }
}
