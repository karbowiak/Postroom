//! Event alerts: the VALARM components of an event. The calendar API reads them with each occurrence
//! and replaces the series' alerts when the user edits them; the alarm schedule (`alarms`) turns
//! them into notifications.

use std::ops::Range;

use anyhow::{Context, Result, ensure};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use super::{calendar, content};

/// The most alerts one event keeps.
pub(super) const LIMIT: usize = 16;
/// The farthest an alert sits from its event: a year.
const FARTHEST: i64 = 366 * 86_400;

/// An alert of an event: a notification before, at or after the event's start or end, or at a fixed time.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, JsonSchema)]
#[schemars(rename = "DavEventAlert")]
#[serde(rename_all = "camelCase")]
pub(crate) struct Alert {
    /// Seconds from the event's start (from its end with `fromEnd`): negative before it, 0 at the
    /// time of the event. Absent for an alert at a fixed time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offset: Option<i64>,
    /// The offset counts from the event's end, not its start.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub from_end: bool,
    /// The fixed time of the alert as an RFC 3339 UTC time (`2026-12-16T13:20:00Z`). Absent for an
    /// alert relative to the event.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<String>,
}

/// The alerts directly inside the event `range` (the lines between its BEGIN and END), in order.
/// Alerts this server cannot read (a broken TRIGGER) are left out.
pub(super) fn read(lines: &[String], range: Range<usize>) -> Vec<Alert> {
    blocks(lines, range)
        .into_iter()
        .filter_map(|block| alert(&lines[block]).ok())
        .take(LIMIT)
        .collect()
}

/// Replaces the alerts directly inside the event `range` with `alerts`, as DISPLAY alarms that say `title`.
pub(super) fn write(
    lines: &mut Vec<String>,
    range: Range<usize>,
    alerts: &[Alert],
    title: &str,
) -> Result<()> {
    ensure!(
        alerts.len() <= LIMIT,
        "An event can have at most {LIMIT} alerts."
    );
    let triggers = alerts.iter().map(trigger).collect::<Result<Vec<_>>>()?;
    let mut end = range.end;
    for block in blocks(lines, range).into_iter().rev() {
        end -= block.len() + 2;
        lines.drain(block.start - 1..block.end + 1);
    }
    let description = format!(
        "DESCRIPTION:{}",
        content::escape_text(if title.is_empty() { "Reminder" } else { title })
    );
    let added = triggers.into_iter().flat_map(|trigger| {
        [
            "BEGIN:VALARM".to_owned(),
            "ACTION:DISPLAY".to_owned(),
            description.clone(),
            trigger,
            "END:VALARM".to_owned(),
        ]
    });
    lines.splice(end..end, added);
    Ok(())
}

/// Checks alerts a user sends: offsets within a year of the event, times as RFC 3339.
pub(super) fn validate(alerts: &[Alert]) -> Result<()> {
    ensure!(
        alerts.len() <= LIMIT,
        "An event can have at most {LIMIT} alerts."
    );
    for alert in alerts {
        trigger(alert)?;
    }
    Ok(())
}

/// The VALARM blocks directly inside `range`, each as the range of its lines between BEGIN and END.
fn blocks(lines: &[String], range: Range<usize>) -> Vec<Range<usize>> {
    let mut depth = 0;
    let mut open = None;
    let mut found = Vec::new();
    for index in range {
        let Ok(line) = content::line(&lines[index]) else {
            continue;
        };
        match line.name.as_str() {
            "BEGIN" => {
                if depth == 0 && line.value.eq_ignore_ascii_case("VALARM") {
                    open = Some(index + 1);
                }
                depth += 1;
            }
            "END" => {
                depth -= 1;
                if depth == 0
                    && let Some(start) = open.take()
                {
                    found.push(start..index);
                }
            }
            _ => {}
        }
    }
    found
}

fn alert(block: &[String]) -> Result<Alert> {
    let mut depth = 0;
    let lines = block
        .iter()
        .filter_map(|raw| {
            let line = content::line(raw).ok()?;
            match line.name.as_str() {
                "BEGIN" => depth += 1,
                "END" => depth -= 1,
                _ if depth == 0 => return Some(line),
                _ => {}
            }
            None
        })
        .collect::<Vec<_>>();
    let trigger = lines
        .iter()
        .find(|line| line.name == "TRIGGER")
        .context("An alarm has no TRIGGER.")?;
    let value = trigger.value.trim();
    let absolute = trigger
        .param("VALUE")
        .is_some_and(|kind| kind.eq_ignore_ascii_case("DATE-TIME"));
    if absolute || (value.ends_with('Z') && !value.contains('P')) {
        let seconds = calendar::compare_time(&calendar::Time::from_property(trigger)?)?;
        return Ok(Alert {
            offset: None,
            from_end: false,
            at: Some(rfc3339(seconds)),
        });
    }
    let offset = signed_duration(value)?;
    ensure!(
        offset.abs() <= FARTHEST,
        "An alarm is too far from its event."
    );
    let from_end = trigger
        .param("RELATED")
        .is_some_and(|related| related.eq_ignore_ascii_case("END"));
    Ok(Alert {
        offset: Some(offset),
        from_end,
        at: None,
    })
}

/// The TRIGGER line of an alert.
fn trigger(alert: &Alert) -> Result<String> {
    match (alert.offset, alert.at.as_deref()) {
        (Some(offset), None) => {
            ensure!(
                offset.abs() <= FARTHEST,
                "An alert can be at most a year before or after its event."
            );
            let related = if alert.from_end { ";RELATED=END" } else { "" };
            Ok(format!("TRIGGER{related}:{}", format_duration(offset)))
        }
        (None, Some(at)) => {
            let time = at
                .parse::<jiff::Timestamp>()
                .context("Alert times are RFC 3339 times, such as 2026-12-16T13:20:00Z.")?;
            Ok(format!(
                "TRIGGER;VALUE=DATE-TIME:{}",
                time.strftime("%Y%m%dT%H%M%SZ")
            ))
        }
        _ => anyhow::bail!("An alert has either an offset or a time."),
    }
}

/// A signed iCalendar duration in seconds: `-PT10M` is -600.
pub(super) fn signed_duration(value: &str) -> Result<i64> {
    match value.strip_prefix('-') {
        Some(rest) => Ok(-calendar::duration(rest)?),
        None => calendar::duration(value),
    }
}

/// Seconds as an iCalendar duration: -600 is `-PT10M`, 0 is `PT0S`, -86400 is `-P1D`.
pub(super) fn format_duration(seconds: i64) -> String {
    let sign = if seconds < 0 { "-" } else { "" };
    let mut rest = seconds.unsigned_abs();
    if rest == 0 {
        return "PT0S".into();
    }
    let days = rest / 86_400;
    rest %= 86_400;
    let mut out = format!("{sign}P");
    if days > 0 {
        out.push_str(&format!("{days}D"));
    }
    if rest > 0 {
        out.push('T');
        for (unit, size) in [('H', 3600), ('M', 60), ('S', 1)] {
            if rest >= size {
                out.push_str(&format!("{}{unit}", rest / size));
                rest %= size;
            }
        }
    }
    out
}

fn rfc3339(seconds: i64) -> String {
    jiff::Timestamp::from_second(seconds)
        .map(|time| time.strftime("%Y-%m-%dT%H:%M:%SZ").to_string())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(body: &str) -> Vec<String> {
        content::unfold(&format!("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:a\r\n{body}END:VEVENT\r\nEND:VCALENDAR\r\n")).unwrap()
    }

    fn range(lines: &[String]) -> Range<usize> {
        calendar::event_ranges(lines).unwrap().remove(0)
    }

    #[test]
    fn reads_relative_end_relative_and_fixed_alerts() {
        let lines = event(
            "BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT10M\r\nEND:VALARM\r\n\
             BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER;RELATED=END:PT0S\r\nEND:VALARM\r\n\
             BEGIN:VALARM\r\nACTION:AUDIO\r\nTRIGGER;VALUE=DATE-TIME:20261216T132000Z\r\nEND:VALARM\r\n\
             BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:soon\r\nEND:VALARM\r\n",
        );
        assert_eq!(
            read(&lines, range(&lines)),
            [
                Alert {
                    offset: Some(-600),
                    from_end: false,
                    at: None
                },
                Alert {
                    offset: Some(0),
                    from_end: true,
                    at: None
                },
                Alert {
                    offset: None,
                    from_end: false,
                    at: Some("2026-12-16T13:20:00Z".into())
                },
            ]
        );
    }

    #[test]
    fn replaces_the_alerts_and_keeps_the_rest_of_the_event() {
        let mut lines = event(
            "SUMMARY:Lunch\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT1H\r\nEND:VALARM\r\nLOCATION:Café\r\n",
        );
        let alerts = [
            Alert {
                offset: Some(-900),
                from_end: false,
                at: None,
            },
            Alert {
                offset: Some(-2 * 86_400),
                from_end: false,
                at: None,
            },
        ];
        let event = range(&lines);
        write(&mut lines, event, &alerts, "Lunch").unwrap();
        assert_eq!(read(&lines, range(&lines)), alerts);
        let raw = content::serialize(&lines);
        assert!(
            raw.contains("SUMMARY:Lunch") && raw.contains("LOCATION:Café"),
            "{raw}"
        );
        assert!(
            raw.contains("TRIGGER:-PT15M")
                && raw.contains("TRIGGER:-P2D")
                && !raw.contains("-PT1H"),
            "{raw}"
        );
        let event = range(&lines);
        write(&mut lines, event, &[], "Lunch").unwrap();
        assert!(read(&lines, range(&lines)).is_empty());
        assert!(!content::serialize(&lines).contains("VALARM"));
    }

    #[test]
    fn writes_durations_as_icalendar_does() {
        for (seconds, text) in [
            (0, "PT0S"),
            (-600, "-PT10M"),
            (-3600, "-PT1H"),
            (-86_400, "-P1D"),
            (-93_600, "-P1DT2H"),
            (90, "PT1M30S"),
        ] {
            assert_eq!(format_duration(seconds), text);
            assert_eq!(signed_duration(text).unwrap(), seconds);
        }
        assert!(
            validate(&[Alert {
                offset: Some(-400 * 86_400),
                from_end: false,
                at: None
            }])
            .is_err()
        );
        assert!(
            validate(&[Alert {
                offset: None,
                from_end: false,
                at: None
            }])
            .is_err()
        );
    }
}
