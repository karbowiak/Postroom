use schemars::JsonSchema;
use std::collections::{BTreeMap, HashMap, HashSet};

use anyhow::{Context, Result, ensure};
use futures_util::TryStreamExt;
use mail_parser::DateTime;
use serde::Serialize;
use sqlx::{FromRow, SqlitePool};

use super::{
    ObjectDetail, alerts,
    calendar::{
        Time, Zone, basic_time, compare_time, duration, event_ranges, parse_api_time, properties,
    },
    content, invalid, not_found,
};
use crate::api::ApiError;

const DAY: i64 = 86400;
const MAX_STEPS: usize = 100_000;

/// One occurrence of a calendar event.
#[derive(Serialize, JsonSchema)]
#[schemars(rename = "DavCalendarOccurrence")]
#[serde(rename_all = "camelCase")]
pub(crate) struct Occurrence {
    /// Occurrence ID: the object ID, a colon and the start key. Use it with `GET /api/events/{id}`.
    id: String,
    /// Local ID of the calendar object that holds the event.
    object_id: i64,
    /// Local ID of the calendar.
    calendar_id: i64,
    /// Display name of the calendar.
    calendar: String,
    /// iCalendar UID of the event.
    uid: String,
    /// Provider ETag of the cached calendar object.
    etag: Option<String>,
    /// Event title.
    summary: String,
    /// Event description.
    description: String,
    /// Event location text.
    location: String,
    /// Start as a date for all-day events, a local time for floating events, or an RFC 3339 UTC time.
    start: String,
    /// End in the same format as `start`.
    end: String,
    /// Whether the event uses dates without a time.
    all_day: bool,
    /// Time zone of the start: a TZID, `UTC` or `floating`.
    timezone: String,
    /// Whether the start is a local time without a time zone.
    floating: bool,
    /// Whether this occurrence comes from a repeating event.
    recurring: bool,
    /// The event's alerts. An occurrence of a repeating event has the series' alerts, unless the
    /// provider changed that occurrence on its own.
    alerts: Vec<alerts::Alert>,
    /// Start and end as Unix seconds: of UTC for a time with a zone, of the wall clock for a date or
    /// a floating time (the alarm schedule places those in the user's time zone).
    #[serde(skip)]
    #[schemars(skip)]
    pub(super) instants: (i64, i64),
}

impl Occurrence {
    pub(super) fn id(&self) -> &str {
        &self.id
    }

    pub(super) fn summary(&self) -> &str {
        &self.summary
    }

    pub(super) fn location(&self) -> &str {
        &self.location
    }

    pub(super) fn all_day(&self) -> bool {
        self.all_day
    }

    /// Whether its instants are wall-clock times (a date or a floating time).
    pub(super) fn local(&self) -> bool {
        self.all_day || self.floating
    }

    pub(super) fn alerts(&self) -> &[alerts::Alert] {
        &self.alerts
    }
}

/// Every occurrence with alerts between `start` and `end` (Unix seconds), with the object it is in:
/// what the alarm schedule fires from.
pub(super) async fn upcoming(
    db: &SqlitePool,
    start: i64,
    end: i64,
) -> anyhow::Result<Vec<(i64, Occurrence)>> {
    let window = Window { start, end };
    let mut rows = sqlx::query_as::<_, Row>(
        "SELECT o.id,o.collection_id,c.name AS collection_name,o.etag,o.raw
         FROM items o JOIN collections c ON c.id=o.collection_id
         WHERE c.kind='calendar' AND json_extract(o.summary,'$.fields.component')='VEVENT'
           AND instr(o.raw,'VALARM')>0 ORDER BY o.id",
    )
    .fetch(db);
    let mut found = Vec::new();
    while let Some(row) = rows.try_next().await? {
        // An object this server cannot expand has no alarms it can fire.
        let Ok((occurrences, _)) = expand(&row, window, "") else {
            continue;
        };
        found.extend(
            occurrences
                .into_iter()
                .filter(|(_, occurrence)| !occurrence.alerts.is_empty())
                .map(|(_, occurrence)| (row.id, occurrence)),
        );
        if found.len() >= MAX_STEPS {
            break;
        }
    }
    Ok(found)
}

/// A page of event occurrences in a time range.
#[derive(Serialize, JsonSchema)]
#[schemars(rename = "DavCalendarRange")]
#[serde(rename_all = "camelCase")]
pub(crate) struct Page {
    /// Occurrences in start order.
    events: Vec<Occurrence>,
    /// Number of occurrences in the range before paging.
    total: usize,
    /// Offset of the next page, when more occurrences remain.
    next_offset: Option<usize>,
    /// Problems with objects that the server could not expand completely.
    warnings: Vec<String>,
}

#[derive(FromRow)]
struct Row {
    id: i64,
    collection_id: i64,
    collection_name: String,
    etag: Option<String>,
    raw: String,
}

#[derive(Clone, Copy)]
struct Source<'a> {
    id: i64,
    collection_id: i64,
    collection_name: &'a str,
    etag: Option<&'a str>,
}

#[derive(Clone, Copy)]
struct Window {
    start: i64,
    end: i64,
}

impl Window {
    fn new(start: &str, end: &str) -> Result<Self, ApiError> {
        let start = parse_api_time(start, false, false)
            .map_err(|error| invalid(error.to_string()))?
            .civil;
        let end = parse_api_time(end, false, false)
            .map_err(|error| invalid(error.to_string()))?
            .civil;
        if end <= start || end - start > 366 * DAY {
            return Err(invalid(
                "Provide a time range of at most 366 days with an exclusive end after the start.",
            ));
        }
        Ok(Self { start, end })
    }

    fn overlaps(self, start: i64, end: i64) -> bool {
        start < self.end && end > self.start
            || start == end && (self.start..self.end).contains(&start)
    }
}

pub(crate) async fn calendar_range(
    db: &SqlitePool,
    start: &str,
    end: &str,
    query: &str,
    calendar_id: Option<i64>,
    offset: usize,
    limit: usize,
) -> Result<Page, ApiError> {
    let window = Window::new(start, end)?;
    let mut rows = sqlx::query_as::<_, Row>(
        "SELECT o.id,o.collection_id,c.name AS collection_name,o.etag,o.raw
         FROM items o JOIN collections c ON c.id=o.collection_id
         WHERE c.kind='calendar' AND (? IS NULL OR c.id=?)
         AND json_extract(o.summary,'$.fields.component')='VEVENT' ORDER BY o.id",
    )
    .bind(calendar_id)
    .bind(calendar_id)
    .fetch(db);
    let mut events = Vec::new();
    let mut warnings = Vec::new();
    let query = query.trim().to_lowercase();
    while let Some(row) = rows.try_next().await.map_err(ApiError::internal)? {
        let id = row.id;
        match expand(&row, window, &query) {
            Ok((mut occurrences, truncated)) => {
                if truncated {
                    warnings.push(format!(
                        "Recurrence expansion limit reached for object {id}."
                    ));
                }
                events.append(&mut occurrences);
            }
            Err(error) => warnings.push(format!("Calendar object {id}: {error}")),
        }
        if events.len() >= MAX_STEPS {
            warnings.push("Calendar results exceeded the expansion limit.".into());
            break;
        }
    }
    events.sort_by(|(start_a, a), (start_b, b)| (start_a, &a.id).cmp(&(start_b, &b.id)));
    let total = events.len();
    let next = offset.saturating_add(limit);
    let events = events
        .into_iter()
        .skip(offset)
        .take(limit)
        .map(|(_, item)| item)
        .collect();
    Ok(Page {
        events,
        total,
        next_offset: (next < total).then_some(next),
        warnings,
    })
}

pub(super) async fn occurrence(db: &SqlitePool, id: &str) -> Result<Occurrence, ApiError> {
    let (object_id, time) = id
        .split_once(':')
        .ok_or_else(|| invalid("Invalid occurrence ID."))?;
    let object_id = object_id
        .parse::<i64>()
        .ok()
        .filter(|id| *id > 0)
        .ok_or_else(|| invalid("Invalid occurrence ID."))?;
    let center = parse_api_time(time, time.len() == 10, time.len() == 19)
        .map_err(|_| invalid("Invalid occurrence timestamp."))?
        .civil;
    let row = sqlx::query_as::<_, Row>(
        "SELECT o.id,o.collection_id,c.name AS collection_name,o.etag,o.raw
         FROM items o JOIN collections c ON c.id=o.collection_id
         WHERE c.kind='calendar' AND o.id=?",
    )
    .bind(object_id)
    .fetch_optional(db)
    .await
    .map_err(ApiError::internal)?
    .ok_or_else(not_found)?;
    let window = Window {
        start: center - 3 * DAY,
        end: center + 3 * DAY,
    };
    expand(&row, window, "")
        .map_err(|_| not_found())?
        .0
        .into_iter()
        .find(|(_, item)| item.id == id)
        .map(|(_, item)| item)
        .ok_or_else(not_found)
}

struct Event<'a> {
    properties: Vec<content::Line<'a>>,
    /// Its VALARMs: an occurrence takes those of the component it comes from.
    alerts: Vec<alerts::Alert>,
}

impl<'a> Event<'a> {
    fn line(&self, name: &str) -> Option<&content::Line<'a>> {
        self.properties.iter().find(|line| line.name == name)
    }

    fn value(&self, name: &str) -> &str {
        self.line(name).map(|line| line.value).unwrap_or_default()
    }

    fn dates(&self) -> Result<(Time, Time)> {
        let start = Time::from_property(self.line("DTSTART").context("Event has no start time.")?)?;
        let end = if let Some(end) = self.line("DTEND") {
            Time::from_property(end)?
        } else {
            let length = self
                .line("DURATION")
                .map(|line| duration(line.value))
                .transpose()?
                .unwrap_or(if start.zone == Zone::Date { DAY } else { 0 });
            Time {
                civil: start.civil + length,
                zone: start.zone.clone(),
            }
        };
        Ok((start, end))
    }

    fn starts(&self, name: &str) -> Result<Vec<(Time, Option<Time>)>> {
        self.properties
            .iter()
            .filter(|line| line.name == name)
            .flat_map(|line| {
                line.value.split(',').map(move |value| {
                    let (start, end) = value
                        .split_once('/')
                        .map_or((value, None), |(start, end)| (start, Some(end)));
                    let parse = |value| {
                        Time::from_property(&content::Line {
                            name: String::new(),
                            group: None,
                            parameters: line.parameters,
                            value,
                        })
                    };
                    let start = parse(start)?;
                    let end = match end {
                        Some(value) if value.starts_with('P') => Some(Time {
                            civil: start.civil + duration(value)?,
                            zone: start.zone.clone(),
                        }),
                        Some(value) => Some(parse(value)?),
                        None => None,
                    };
                    Ok((start, end))
                })
            })
            .collect()
    }
}

fn display(time: &Time, instant: i64) -> String {
    match time.zone {
        Zone::Date => DateTime::from_timestamp(time.civil).to_rfc3339()[..10].to_owned(),
        Zone::Floating => DateTime::from_timestamp(time.civil)
            .to_rfc3339()
            .trim_end_matches('Z')
            .to_owned(),
        _ => DateTime::from_timestamp(instant).to_rfc3339(),
    }
}

fn output(
    source: Source<'_>,
    master: &Event<'_>,
    event: &Event<'_>,
    (start, end): (&Time, &Time),
    window: Option<Window>,
    query: &str,
    recurring: bool,
) -> Result<Option<(i64, Occurrence)>> {
    let begin = compare_time(start)?;
    let finish = compare_time(end)?;
    if event.value("STATUS").eq_ignore_ascii_case("CANCELLED")
        || window.map_or(finish < begin, |window| !window.overlaps(begin, finish))
    {
        return Ok(None);
    }
    let text = |name| {
        content::decoded(
            event
                .line(name)
                .or_else(|| master.line(name))
                .map_or("", |line| line.value),
        )
    };
    let summary = text("SUMMARY");
    let description = text("DESCRIPTION");
    let location = text("LOCATION");
    if !query.is_empty()
        && !format!("{summary} {description} {location}")
            .to_lowercase()
            .contains(query)
    {
        return Ok(None);
    }
    let timezone = match &start.zone {
        Zone::Utc => "UTC",
        Zone::Named(name) => name,
        _ => "floating",
    };
    let key = if matches!(start.zone, Zone::Named(_)) {
        DateTime::from_timestamp(start.civil)
            .to_rfc3339()
            .trim_end_matches('Z')
            .to_owned()
    } else {
        display(start, begin)
    };
    Ok(Some((
        begin,
        Occurrence {
            id: format!("{}:{key}", source.id),
            object_id: source.id,
            calendar_id: source.collection_id,
            calendar: source.collection_name.to_owned(),
            uid: master.value("UID").to_owned(),
            etag: source.etag.map(str::to_owned),
            summary,
            description,
            location,
            start: display(start, begin),
            end: display(end, finish),
            all_day: start.zone == Zone::Date,
            timezone: timezone.into(),
            floating: start.zone == Zone::Floating,
            recurring,
            alerts: event.alerts.clone(),
            instants: (begin, finish),
        },
    )))
}

pub(super) fn saved_occurrence(saved: &ObjectDetail) -> Option<Occurrence> {
    let object = &saved.object;
    // A save without an active validator may hold only the submitted representation.
    let etag = object.etag.as_deref()?;
    let lines = content::unfold(&saved.raw).ok()?;
    let ranges = event_ranges(&lines).ok()?;
    let [range] = ranges.as_slice() else {
        return None;
    };
    let event = Event {
        properties: properties(&lines, range.clone()),
        alerts: alerts::read(&lines, range.clone()),
    };
    if event.value("UID").is_empty()
        || event.properties.iter().any(|property| {
            matches!(
                property.name.as_str(),
                "RRULE" | "RDATE" | "EXRULE" | "EXDATE" | "RECURRENCE-ID"
            )
        })
    {
        return None;
    }
    let (start, end) = event.dates().ok()?;
    if (start.zone == Zone::Date) != (end.zone == Zone::Date) {
        return None;
    }
    output(
        Source {
            id: object.id,
            collection_id: object.collection_id,
            collection_name: &object.collection_name,
            etag: Some(etag),
        },
        &event,
        &event,
        (&start, &end),
        None,
        "",
        false,
    )
    .ok()
    .flatten()
    .map(|(_, occurrence)| occurrence)
}

fn expand(row: &Row, window: Window, query: &str) -> Result<(Vec<(i64, Occurrence)>, bool)> {
    let source = Source {
        id: row.id,
        collection_id: row.collection_id,
        collection_name: &row.collection_name,
        etag: row.etag.as_deref(),
    };
    let lines = content::unfold(&row.raw)?;
    let events = event_ranges(&lines)?
        .into_iter()
        .map(|range| Event {
            properties: properties(&lines, range.clone()),
            alerts: alerts::read(&lines, range),
        })
        .collect::<Vec<_>>();
    let mut output_events = Vec::new();
    let mut limited = false;
    for master in events.iter().filter(|e| e.line("RECURRENCE-ID").is_none()) {
        if master.value("STATUS").eq_ignore_ascii_case("CANCELLED") {
            continue;
        }
        let (start, end) = master.dates()?;
        let rdates = master.starts("RDATE")?;
        let recurring = master.line("RRULE").is_some() || !rdates.is_empty();
        if !recurring {
            output_events.extend(output(
                source,
                master,
                master,
                (&start, &end),
                Some(window),
                query,
                false,
            )?);
            continue;
        }
        let mut instances = BTreeMap::new();
        instances.insert(compare_time(&start)?, (start.clone(), Some(end.clone())));
        for rdate in rdates {
            instances.insert(compare_time(&rdate.0)?, rdate);
        }
        for line in master.properties.iter().filter(|line| line.name == "RRULE") {
            let rule = Rule::new(line.value, &start)?;
            let (times, truncated) = rule.generate(&start, window.end)?;
            limited |= truncated;
            for time in times {
                instances
                    .entry(compare_time(&time)?)
                    .or_insert((time, None));
            }
        }
        let exclusions = master
            .starts("EXDATE")?
            .iter()
            .map(|(time, _)| compare_time(time))
            .collect::<Result<HashSet<_>>>()?;
        for event in events
            .iter()
            .filter(|event| event.value("UID") == master.value("UID"))
        {
            let Some(recurrence) = event.line("RECURRENCE-ID") else {
                continue;
            };
            ensure!(
                !recurrence
                    .param("RANGE")
                    .is_some_and(|range| range.eq_ignore_ascii_case("THISANDFUTURE")),
                "This-and-future recurrence overrides are unsupported."
            );
            let key = compare_time(&Time::from_property(recurrence)?)?;
            instances.remove(&key);
            if !exclusions.contains(&key)
                && !event.value("STATUS").eq_ignore_ascii_case("CANCELLED")
            {
                let (start, end) = event.dates()?;
                output_events.extend(output(
                    source,
                    master,
                    event,
                    (&start, &end),
                    Some(window),
                    query,
                    true,
                )?);
            }
        }
        for (key, (time, until)) in instances {
            if exclusions.contains(&key) {
                continue;
            }
            let until = until.unwrap_or_else(|| Time {
                civil: time.civil + end.civil - start.civil,
                zone: end.zone.clone(),
            });
            output_events.extend(output(
                source,
                master,
                master,
                (&time, &until),
                Some(window),
                query,
                true,
            )?);
        }
    }
    Ok((output_events, limited))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Frequency {
    Daily,
    Weekly,
    Monthly,
    Yearly,
}

struct Rule {
    frequency: Frequency,
    interval: i64,
    count: Option<usize>,
    until: Option<Time>,
    week_start: i64,
    months: Vec<i64>,
    month_days: Vec<i64>,
    weekdays: Vec<(i64, i64)>,
    positions: Vec<i64>,
}

fn list(value: &str, min: i64, max: i64, zero: bool) -> Result<Vec<i64>> {
    let items = value
        .split(',')
        .map(|s| {
            let n: i64 = s.parse().context("Invalid recurrence rule number.")?;
            ensure!(
                (min..=max).contains(&n) && (n != 0 || zero),
                "Invalid recurrence rule number."
            );
            Ok(n)
        })
        .collect::<Result<Vec<_>>>()?;
    ensure!(
        items.len() <= 366,
        "Recurrence rule contains too many values."
    );
    Ok(items)
}

fn weekday(value: &str) -> Result<i64> {
    ["MO", "TU", "WE", "TH", "FR", "SA", "SU"]
        .iter()
        .position(|day| *day == value)
        .map(|index| index as i64)
        .context("Invalid recurrence weekday.")
}

fn day_of_week(day: i64) -> i64 {
    (day + 3).rem_euclid(7)
}

fn first_day(year: i64, month: i64) -> Result<i64> {
    let year = year + (month - 1).div_euclid(12);
    let month = (month - 1).rem_euclid(12) + 1;
    Ok(basic_time(&format!("{year:04}{month:02}01"))?.div_euclid(DAY))
}

impl Rule {
    fn new(value: &str, start: &Time) -> Result<Self> {
        let mut parts = HashMap::new();
        for part in value.split(';') {
            let (name, value) = part.split_once('=').context("Invalid recurrence rule.")?;
            ensure!(
                parts.insert(name, value).is_none(),
                "Repeated recurrence rule property."
            );
        }
        let frequency = match parts.remove("FREQ") {
            Some("DAILY") => Frequency::Daily,
            Some("WEEKLY") => Frequency::Weekly,
            Some("MONTHLY") => Frequency::Monthly,
            Some("YEARLY") => Frequency::Yearly,
            _ => anyhow::bail!("Recurrence frequency is unsupported."),
        };
        let interval = parts
            .remove("INTERVAL")
            .map(str::parse::<i64>)
            .transpose()?
            .unwrap_or(1);
        ensure!(
            (1..=100_000).contains(&interval),
            "Invalid recurrence interval."
        );
        let count = parts.remove("COUNT").map(str::parse::<usize>).transpose()?;
        let until = parts
            .remove("UNTIL")
            .map(|until| {
                let utc = until.strip_suffix('Z');
                Ok::<_, anyhow::Error>(Time {
                    civil: basic_time(utc.unwrap_or(until))?,
                    zone: if utc.is_some() {
                        Zone::Utc
                    } else {
                        start.zone.clone()
                    },
                })
            })
            .transpose()?;
        ensure!(
            count != Some(0) && !(count.is_some() && until.is_some()),
            "Invalid recurrence count or end."
        );
        let week_start = parts.remove("WKST").map(weekday).transpose()?.unwrap_or(0);
        let months = parts
            .remove("BYMONTH")
            .map(|value| list(value, 1, 12, false))
            .transpose()?
            .unwrap_or_default();
        let month_days = parts
            .remove("BYMONTHDAY")
            .map(|value| list(value, -31, 31, false))
            .transpose()?
            .unwrap_or_default();
        let positions = parts
            .remove("BYSETPOS")
            .map(|value| list(value, -366, 366, false))
            .transpose()?
            .unwrap_or_default();
        let weekdays = parts
            .remove("BYDAY")
            .map(|value| {
                value
                    .split(',')
                    .map(|value| {
                        ensure!(
                            value.is_ascii() && value.len() >= 2,
                            "Invalid recurrence weekday."
                        );
                        let (n, day) = value.split_at(value.len() - 2);
                        let n = if n.is_empty() { 0 } else { n.parse::<i64>()? };
                        ensure!(
                            (-53..=53).contains(&n),
                            "Invalid recurrence weekday ordinal."
                        );
                        Ok((n, weekday(day)?))
                    })
                    .collect::<Result<Vec<_>>>()
            })
            .transpose()?
            .unwrap_or_default();
        ensure!(
            parts.is_empty(),
            "Unsupported recurrence rule properties: {}.",
            {
                let mut keys: Vec<_> = parts.keys().copied().collect();
                keys.sort();
                keys.join(", ")
            }
        );
        ensure!(
            weekdays.len() <= 366
                && !(frequency == Frequency::Weekly && !month_days.is_empty())
                && !(matches!(frequency, Frequency::Daily | Frequency::Weekly)
                    && weekdays.iter().any(|(n, _)| *n != 0)),
            "Invalid recurrence rule combination."
        );
        Ok(Self {
            frequency,
            interval,
            count,
            until,
            week_start,
            months,
            month_days,
            weekdays,
            positions,
        })
    }

    fn generate(&self, start: &Time, end: i64) -> Result<(Vec<Time>, bool)> {
        let initial_day = start.civil.div_euclid(DAY);
        let initial = DateTime::from_timestamp(start.civil);
        let tod = start.civil.rem_euclid(DAY);
        let end_day = end.div_euclid(DAY) + 2;
        let until = self.until.as_ref().map(compare_time).transpose()?;
        let mut items = Vec::new();
        let mut seen = 1;
        for step in 0..MAX_STEPS {
            let step = step as i64 * self.interval;
            let (low, high) = match self.frequency {
                Frequency::Daily => (initial_day + step, initial_day + step + 1),
                Frequency::Weekly => {
                    let week = initial_day
                        - (day_of_week(initial_day) - self.week_start).rem_euclid(7)
                        + step * 7;
                    (week, week + 7)
                }
                Frequency::Monthly => {
                    let year = i64::from(initial.year);
                    let month = i64::from(initial.month) + step;
                    if year + (month - 1).div_euclid(12) > 9998 {
                        break;
                    }
                    (first_day(year, month)?, first_day(year, month + 1)?)
                }
                Frequency::Yearly => {
                    let year = i64::from(initial.year) + step;
                    if year > 9998 {
                        break;
                    }
                    (first_day(year, 1)?, first_day(year + 1, 1)?)
                }
            };
            if low > end_day || self.count.is_some_and(|count| seen >= count) {
                return Ok((items, false));
            }
            let mut candidates = Vec::new();
            for day in low..high {
                if self.matches(day, low, high, initial_day, &initial)? {
                    candidates.push(day);
                }
            }
            if !self.positions.is_empty() {
                let size = candidates.len() as i64;
                let mut selected: Vec<_> = self
                    .positions
                    .iter()
                    .filter_map(|&position| {
                        let at = if position < 0 {
                            size + position
                        } else {
                            position - 1
                        };
                        candidates.get(at as usize).copied()
                    })
                    .collect();
                selected.sort_unstable();
                selected.dedup();
                candidates = selected;
            }
            for day in candidates {
                let civil = day * DAY + tod;
                if civil <= start.civil {
                    continue;
                }
                let time = Time {
                    civil,
                    zone: start.zone.clone(),
                };
                let utc = compare_time(&time)?;
                if until.is_some_and(|until| utc > until)
                    || self.count.is_some_and(|count| seen >= count)
                    || utc >= end
                {
                    return Ok((items, false));
                }
                items.push(time);
                seen += 1;
                if items.len() >= MAX_STEPS {
                    return Ok((items, true));
                }
            }
        }
        Ok((items, true))
    }

    fn matches(
        &self,
        day: i64,
        low: i64,
        high: i64,
        initial_day: i64,
        initial: &DateTime,
    ) -> Result<bool> {
        let date = DateTime::from_timestamp(day * DAY);
        let month = i64::from(date.month);
        let month_day = i64::from(date.day);
        if !self.months.is_empty() && !self.months.contains(&month) {
            return Ok(false);
        }
        if self.frequency == Frequency::Yearly
            && self.months.is_empty()
            && self.weekdays.is_empty()
            && self.month_days.is_empty()
            && month != i64::from(initial.month)
        {
            return Ok(false);
        }
        if self.frequency == Frequency::Weekly
            && self.weekdays.is_empty()
            && day_of_week(day) != day_of_week(initial_day)
        {
            return Ok(false);
        }
        if matches!(self.frequency, Frequency::Monthly | Frequency::Yearly)
            && self.weekdays.is_empty()
            && self.month_days.is_empty()
            && month_day != i64::from(initial.day)
        {
            return Ok(false);
        }
        let month_end = first_day(i64::from(date.year), month + 1)?;
        if !self.month_days.is_empty()
            && !self.month_days.contains(&month_day)
            && !self.month_days.contains(&(day - month_end))
        {
            return Ok(false);
        }
        if self.weekdays.is_empty() {
            return Ok(true);
        }
        let month_start = day - month_day + 1;
        let (from, to) = if self.frequency == Frequency::Yearly && self.months.is_empty() {
            (low, high)
        } else {
            (month_start, month_end)
        };
        Ok(self.weekdays.iter().any(|(n, weekday)| {
            *weekday == day_of_week(day)
                && (*n == 0
                    || *n > 0 && *n == (day - from) / 7 + 1
                    || *n < 0 && *n == -((to - 1 - day) / 7 + 1))
        }))
    }
}
