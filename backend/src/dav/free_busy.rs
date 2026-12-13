use anyhow::{Context, Result, ensure};
use axum::http::StatusCode;
use schemars::JsonSchema;
use serde::Serialize;

use super::{
    Kind,
    calendar::{basic_time, duration, parse_api_time},
    capabilities, content, invalid, not_found, transport,
};
use crate::{api::ApiError, storage::Store};

const MAX_RANGE: i64 = 366 * 86_400;
const MAX_PERIODS: usize = 10_000;

/// The outcome of a free-busy query.
///
/// - `reported`: the provider returned a valid free-busy report.
/// - `denied`: the provider refused access to the free-busy data.
/// - `unavailable`: the server could not get a valid report.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
enum FreeBusyStatus {
    Reported,
    Denied,
    Unavailable,
}

/// The reason a free-busy query failed.
///
/// - `transport`: the request to the provider did not complete.
/// - `provider-status`: the provider answered with an HTTP status other than 200.
/// - `invalid-report`: the provider response is not a valid free-busy report.
/// - `calendar-status`: the report holds an iCalendar REQUEST-STATUS code other than 2.x.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
enum FreeBusyProblem {
    Transport,
    ProviderStatus,
    InvalidReport,
    CalendarStatus,
}

/// One busy period from the provider report.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct FreeBusyPeriod {
    /// Start of the period in UTC.
    #[schemars(extend("format" = "date-time"))]
    start: String,
    /// End of the period in UTC.
    #[schemars(extend("format" = "date-time"))]
    end: String,
    /// The provider's FBTYPE token, or BUSY when the parameter was omitted.
    busy_type: String,
}

/// The free-busy report of one calendar from the CalDAV provider.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FreeBusyResult {
    /// Local ID of the calendar.
    calendar_id: i64,
    /// Inclusive UTC start sent to the provider.
    #[schemars(extend("format" = "date-time"))]
    start: String,
    /// Exclusive UTC end sent to the provider.
    #[schemars(extend("format" = "date-time"))]
    end: String,
    /// Outcome of the query.
    status: FreeBusyStatus,
    /// The HTTP status from the provider, if a response was received.
    provider_status: Option<u16>,
    /// The reason the query failed, or null for a valid report.
    problem: Option<FreeBusyProblem>,
    /// Provider iCalendar REQUEST-STATUS codes, when present.
    calendar_statuses: Vec<String>,
    /// Start of the window that the report covers, in UTC, when the provider stated it.
    #[schemars(extend("format" = "date-time"))]
    reported_start: Option<String>,
    /// End of the window that the report covers, in UTC, when the provider stated it.
    #[schemars(extend("format" = "date-time"))]
    reported_end: Option<String>,
    /// Null for a failed report. An empty array is a successful report with no periods.
    #[schemars(length(max = 10000))]
    periods: Option<Vec<FreeBusyPeriod>>,
}

fn timestamp(value: &str) -> Result<(i64, String)> {
    ensure!(
        value.len() <= 40 && value.is_ascii(),
        "invalid RFC 3339 timestamp"
    );
    let value = value.to_ascii_uppercase();
    let time = value.as_bytes();
    ensure!(
        time.len() >= 20 && time[10] == b'T' && time[13] == b':' && time[16] == b':',
        "RFC 3339 timestamps require date, hours, minutes, seconds and an offset"
    );
    let seconds = parse_api_time(&value, false, false)?.civil;
    let fraction = value
        .split_once('.')
        .map(|(_, fraction)| fraction)
        .and_then(|fraction| fraction.split(['Z', '+', '-']).next())
        .unwrap_or_default()
        .trim_end_matches('0')
        .to_owned();
    Ok((seconds, fraction))
}

fn utc(seconds: i64) -> Result<String> {
    Ok(jiff::Timestamp::from_second(seconds)?.to_string())
}

pub(crate) async fn query(
    store: &Store,
    user: i64,
    calendar_id: i64,
    start: &str,
    end: &str,
) -> Result<FreeBusyResult, ApiError> {
    let start =
        timestamp(start).map_err(|_| invalid("Use an RFC 3339 start with a timezone offset."))?;
    let end = timestamp(end).map_err(|_| invalid("Use an RFC 3339 end with a timezone offset."))?;
    if end <= start {
        return Err(invalid(
            "Use a range of at most 366 days with an exclusive end after the start.",
        ));
    }
    // CalDAV represents range boundaries as whole seconds. Expand fractional
    // ranges so the report covers every instant the caller requested.
    let start = start.0;
    let end = end.0 + i64::from(!end.1.is_empty());
    if end - start > MAX_RANGE {
        return Err(invalid(
            "The CalDAV range, rounded outward to whole seconds, may span at most 366 days.",
        ));
    }
    let start_label =
        utc(start).map_err(|_| invalid("The start is outside the supported years."))?;
    let end_label =
        utc(end).map_err(|_| invalid("The rounded end is outside the supported years."))?;
    let mailbox = store.mailbox(user).await.map_err(ApiError::internal)?;
    let target =
        capabilities::configured(&mailbox.db, Kind::Caldav, None, Some(calendar_id)).await?;
    let url = target.collection_url.as_deref().ok_or_else(not_found)?;
    let dav = target.client(store, user, Kind::Caldav)?;
    let mut result = FreeBusyResult {
        calendar_id,
        start: start_label,
        end: end_label,
        status: FreeBusyStatus::Unavailable,
        provider_status: None,
        problem: Some(FreeBusyProblem::Transport),
        calendar_statuses: Vec::new(),
        reported_start: None,
        reported_end: None,
        periods: None,
    };
    let Ok(url) = transport::service_url(url) else {
        return Ok(result);
    };
    let Ok(response) = dav.free_busy_report(&url, start, end).await else {
        return Ok(result);
    };
    let status = response.status();
    result.provider_status = Some(status.as_u16());
    if status != StatusCode::OK {
        result.problem = Some(FreeBusyProblem::ProviderStatus);
        if matches!(status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN) {
            result.status = FreeBusyStatus::Denied;
        }
        return Ok(result);
    }
    result.problem = Some(FreeBusyProblem::InvalidReport);
    let Ok(body) = transport::read_body(response, transport::MAX_OBJECT).await else {
        return Ok(result);
    };
    let Ok(parsed) = std::str::from_utf8(&body)
        .map_err(anyhow::Error::from)
        .and_then(parse_report)
    else {
        return Ok(result);
    };
    result.calendar_statuses = parsed.calendar_statuses;
    result.reported_start = parsed.start;
    result.reported_end = parsed.end;
    if result
        .calendar_statuses
        .iter()
        .any(|code| !code.starts_with("2."))
    {
        if result
            .calendar_statuses
            .iter()
            .any(|code| code == "3.8" || code.starts_with("3.8."))
        {
            result.status = FreeBusyStatus::Denied;
        }
        result.problem = Some(FreeBusyProblem::CalendarStatus);
        return Ok(result);
    }
    result.status = FreeBusyStatus::Reported;
    result.problem = None;
    result.periods = Some(parsed.periods);
    Ok(result)
}

#[derive(Default)]
struct ParsedReport {
    periods: Vec<FreeBusyPeriod>,
    calendar_statuses: Vec<String>,
    start: Option<String>,
    end: Option<String>,
}

fn parse_report(raw: &str) -> Result<ParsedReport> {
    let lines = content::unfold(raw)?;
    let [first, properties @ .., last] = lines.as_slice() else {
        anyhow::bail!("missing calendar report");
    };
    let first = content::line(first)?;
    let last = content::line(last)?;
    ensure!(
        first.name == "BEGIN"
            && first.value.eq_ignore_ascii_case("VCALENDAR")
            && last.name == "END"
            && last.value.eq_ignore_ascii_case("VCALENDAR"),
        "invalid calendar report"
    );
    let mut parsed = ParsedReport::default();
    let mut version = false;
    let mut inside = false;
    let mut complete = false;
    for raw in properties {
        let line = content::line(raw)?;
        match line.name.as_str() {
            "BEGIN" => {
                ensure!(
                    !inside && !complete && line.value.eq_ignore_ascii_case("VFREEBUSY"),
                    "unexpected calendar component"
                );
                inside = true;
            }
            "END" => {
                ensure!(
                    inside && line.value.eq_ignore_ascii_case("VFREEBUSY"),
                    "invalid free-busy component end"
                );
                inside = false;
                complete = true;
            }
            "VERSION" if !inside => {
                ensure!(
                    !version && line.value == "2.0",
                    "unsupported calendar report version"
                );
                version = true;
            }
            "FREEBUSY" => {
                ensure!(inside, "free-busy periods are outside the component");
                add_periods(&mut parsed.periods, &line)?;
            }
            "DTSTART" if inside => {
                ensure!(parsed.start.is_none(), "multiple reported starts");
                parsed.start = Some(utc(period_time(line.value)?)?);
            }
            "DTEND" if inside => {
                ensure!(parsed.end.is_none(), "multiple reported ends");
                parsed.end = Some(utc(period_time(line.value)?)?);
            }
            "REQUEST-STATUS" if inside => {
                ensure!(
                    parsed.calendar_statuses.len() < 100,
                    "too many calendar request statuses"
                );
                parsed
                    .calendar_statuses
                    .push(calendar_status(line.value)?.to_owned());
            }
            _ => {}
        }
    }
    ensure!(version && complete, "incomplete calendar report");
    ensure!(
        parsed
            .start
            .as_ref()
            .zip(parsed.end.as_ref())
            .is_none_or(|(start, end)| start < end),
        "invalid reported window"
    );
    Ok(parsed)
}

fn calendar_status(raw: &str) -> Result<&str> {
    let code = raw.split(';').next().unwrap_or_default();
    ensure!(code.len() <= 32, "invalid calendar request status");
    let parts: Vec<_> = code.split('.').collect();
    ensure!(
        (2..=3).contains(&parts.len())
            && parts
                .iter()
                .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit())),
        "invalid calendar request status"
    );
    Ok(code)
}

fn add_periods(periods: &mut Vec<FreeBusyPeriod>, property: &content::Line<'_>) -> Result<()> {
    let mut busy_type = None;
    for (name, value) in
        content::parameters(property.parameters).filter_map(|part| part.split_once('='))
    {
        if name.eq_ignore_ascii_case("FBTYPE") {
            let value = value
                .strip_prefix('"')
                .and_then(|tail| tail.strip_suffix('"'))
                .unwrap_or(value);
            ensure!(
                busy_type.is_none()
                    && (1..=64).contains(&value.len())
                    && value
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-'),
                "invalid free-busy type"
            );
            busy_type = Some(value);
        }
    }
    let busy_type = busy_type.unwrap_or("BUSY");
    for period in property.value.split(',') {
        ensure!(periods.len() < MAX_PERIODS, "too many free-busy periods");
        let (start, end) = period
            .trim()
            .split_once('/')
            .context("invalid free-busy period")?;
        let start = period_time(start)?;
        let end = if end.ends_with(['Z', 'z']) {
            period_time(end)?
        } else {
            start
                .checked_add(period_duration(end)?)
                .context("free-busy period overflows")?
        };
        ensure!(end > start, "invalid free-busy end");
        periods.push(FreeBusyPeriod {
            start: utc(start)?,
            end: utc(end)?,
            busy_type: busy_type.into(),
        });
    }
    Ok(())
}

fn period_time(value: &str) -> Result<i64> {
    ensure!(
        value.len() == 16 && value.is_ascii(),
        "free-busy dates must use basic UTC time"
    );
    let value = value.to_ascii_uppercase();
    basic_time(
        value
            .strip_suffix('Z')
            .context("free-busy dates must use UTC")?,
    )
}

fn period_duration(value: &str) -> Result<i64> {
    ensure!(
        (2..=40).contains(&value.len()) && value.is_ascii(),
        "invalid free-busy duration"
    );
    let length = duration(&value.to_ascii_uppercase()).context("invalid free-busy duration")?;
    ensure!(length > 0, "free-busy durations must be positive");
    Ok(length)
}
