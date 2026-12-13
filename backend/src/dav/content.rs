use anyhow::{Context, Result, ensure};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use super::{Kind, contacts};

/// Fields that the server extracted from a calendar object or vCard.
#[derive(Deserialize, Serialize, JsonSchema)]
#[schemars(rename = "DavObjectSummary")]
pub(super) struct Summary {
    /// Event title or contact display name. A fallback applies when the document has none.
    pub title: String,
    /// iCalendar or vCard UID, when present.
    pub uid: Option<String>,
    /// Calendar or contact fields.
    fields: Fields,
    #[serde(default, skip_serializing)]
    #[schemars(skip)]
    pub(super) contact_list: Option<contacts::ListMetadata>,
}

impl Summary {
    pub(super) fn cached_json(&self) -> serde_json::Result<String> {
        #[derive(Serialize)]
        struct CachedSummary<'a> {
            #[serde(flatten)]
            summary: &'a Summary,
            #[serde(skip_serializing_if = "Option::is_none")]
            contact_list: Option<&'a contacts::ListMetadata>,
        }

        serde_json::to_string(&CachedSummary {
            summary: self,
            contact_list: self.contact_list.as_ref(),
        })
    }
}

/// Kind-specific fields of a cached object.
#[derive(Deserialize, Serialize, JsonSchema)]
#[schemars(rename = "DavObjectFields")]
#[serde(tag = "kind", rename_all = "snake_case")]
enum Fields {
    /// Fields of the main component of a calendar object.
    Calendar {
        /// Component name, such as `VEVENT` or `VTODO`.
        component: String,
        /// Original DTSTART value.
        start: Option<CalendarTime>,
        /// Original DTEND value, or DUE for a task.
        end: Option<CalendarTime>,
        /// Original iCalendar DURATION value, when present.
        duration: Option<String>,
        /// Location text.
        location: Option<String>,
        /// Whether the object repeats or holds changed occurrences.
        recurring: bool,
        /// iCalendar STATUS value, such as `CONFIRMED` or `CANCELLED`.
        status: Option<String>,
    },
    /// Fields of a vCard.
    Contact {
        /// Up to 32 email addresses.
        emails: Vec<String>,
        /// Up to 32 phone numbers.
        phones: Vec<String>,
        /// Organization from the vCard ORG property.
        organization: Option<String>,
    },
}

/// An iCalendar date or date-time value.
#[derive(Deserialize, Serialize, JsonSchema)]
struct CalendarTime {
    /// Original iCalendar DATE or DATE-TIME, including any UTC suffix.
    value: String,
    /// Original TZID for a local time with a named time zone.
    tzid: Option<String>,
}

pub(crate) struct Line<'a> {
    pub name: String,
    pub group: Option<&'a str>,
    pub parameters: &'a str,
    pub value: &'a str,
}

impl Line<'_> {
    pub fn param(&self, name: &str) -> Option<String> {
        parameters(self.parameters)
            .filter_map(|parameter| parameter.split_once('='))
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| field(value.trim_matches('"')))
    }
}

pub(super) fn parameters(raw: &str) -> impl Iterator<Item = &str> {
    let mut quoted = false;
    raw.split(move |character| match character {
        '"' => {
            quoted = !quoted;
            false
        }
        ';' => !quoted,
        _ => false,
    })
    .filter(|parameter| !parameter.is_empty())
}

pub(crate) fn line(raw: &str) -> Result<Line<'_>> {
    let mut quoted = false;
    let colon = raw
        .find(|character| match character {
            '"' => {
                quoted = !quoted;
                false
            }
            ':' => !quoted,
            _ => false,
        })
        .context("DAV object contains an invalid content line")?;
    let (descriptor, parameters) = raw[..colon].split_once(';').unwrap_or((&raw[..colon], ""));
    let (group, name) = descriptor
        .rsplit_once('.')
        .map_or((None, descriptor), |(group, name)| (Some(group), name));
    ensure!(
        !name.is_empty()
            && name
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-'),
        "DAV item contains an invalid property name"
    );
    Ok(Line {
        name: name.to_ascii_uppercase(),
        group,
        parameters,
        value: &raw[colon + 1..],
    })
}

pub(crate) fn unfold(raw: &str) -> Result<Vec<String>> {
    ensure!(!raw.contains('\0'), "DAV object contains a null character");
    let mut lines: Vec<String> = Vec::new();
    for line in raw.trim_start_matches('\u{feff}').lines() {
        if let Some(continuation) = line.strip_prefix([' ', '\t']) {
            lines
                .last_mut()
                .context("DAV object starts with a folded line")?
                .push_str(continuation);
        } else if !line.is_empty() {
            ensure!(
                lines.len() < 20_000,
                "DAV object has too many content lines"
            );
            lines.push(line.to_owned());
        }
    }
    Ok(lines)
}

pub(crate) fn decoded(raw: &str) -> String {
    let mut result = String::new();
    let mut characters = raw.chars();
    while let Some(character) = characters.next() {
        if character == '\\' {
            match characters.next() {
                Some('n' | 'N') => result.push('\n'),
                Some(character @ ('\\' | ';' | ',' | ':')) => result.push(character),
                Some(character) => {
                    result.push('\\');
                    result.push(character);
                }
                None => result.push('\\'),
            }
        } else {
            result.push(character);
        }
    }
    result
}

pub(super) fn escape_text(raw: &str) -> String {
    raw.replace("\\", "\\\\")
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .replace('\n', "\\n")
        .replace(',', "\\,")
        .replace(';', "\\;")
}

pub(super) fn serialize(lines: &[String]) -> String {
    let mut out = String::new();
    for line in lines {
        let mut bytes = 0;
        for character in line.chars() {
            if bytes + character.len_utf8() > 75 {
                out.push_str("\r\n ");
                bytes = 1;
            }
            out.push(character);
            bytes += character.len_utf8();
        }
        out.push_str("\r\n");
    }
    out
}

pub(super) fn set_property(
    lines: &mut Vec<String>,
    mut scope: std::ops::Range<usize>,
    name: &str,
    replacement: Option<String>,
) {
    let mut depth = 0;
    let mut found = None;
    let mut index = scope.start;
    while index < scope.end {
        let Ok(parsed) = line(&lines[index]) else {
            index += 1;
            continue;
        };
        match parsed.name.as_str() {
            "BEGIN" => depth += 1,
            "END" => depth -= 1,
            candidate if depth == 0 && candidate == name => {
                found.get_or_insert(index);
                lines.remove(index);
                scope.end -= 1;
                continue;
            }
            _ => {}
        }
        index += 1;
    }
    if let Some(replacement) = replacement {
        lines.insert(found.unwrap_or(scope.end), replacement);
    }
}

fn field(text: &str) -> String {
    text.trim().chars().take(512).collect()
}

fn value(lines: &[Line<'_>], name: &str) -> Option<String> {
    lines
        .iter()
        .find(|line| line.name == name)
        .map(|line| field(&decoded(line.value)))
        .filter(|value| !value.is_empty())
}

fn time(lines: &[Line<'_>], name: &str) -> Option<CalendarTime> {
    lines
        .iter()
        .find(|line| line.name == name)
        .map(|line| CalendarTime {
            value: field(line.value),
            tzid: line.param("TZID"),
        })
}

pub(super) fn project(kind: Kind, raw: &str) -> Result<(Summary, String)> {
    let lines = unfold(raw)?;
    let mut parsed = lines.iter().map(|value| line(value));
    let root = match kind {
        Kind::Caldav => "VCALENDAR",
        Kind::Carddav => "VCARD",
    };
    let first = parsed.next().context("DAV object was empty")??;
    ensure!(
        first.name == "BEGIN" && first.value.eq_ignore_ascii_case(root),
        "DAV object has the wrong content type"
    );
    let mut components = vec![root.to_owned()];
    let mut top = Vec::new();
    let mut item = Vec::new();
    let mut primary = None;
    let mut recurring = false;
    for property in parsed {
        let property = property?;
        ensure!(!components.is_empty(), "DAV object has trailing content");
        match property.name.as_str() {
            "BEGIN" => {
                ensure!(
                    kind == Kind::Caldav
                        && components.len() < 12
                        && !property.value.trim().is_empty(),
                    "invalid nested DAV component"
                );
                components.push(property.value.to_ascii_uppercase());
            }
            "END" => {
                let component = components.pop().context("missing DAV component")?;
                ensure!(
                    property.value.eq_ignore_ascii_case(&component),
                    "DAV object has a mismatched component"
                );
                if components.len() == 1 && component != "VTIMEZONE" {
                    let is_exception = item
                        .iter()
                        .any(|line: &Line<'_>| line.name == "RECURRENCE-ID");
                    recurring |= is_exception
                        || item
                            .iter()
                            .any(|line| matches!(line.name.as_str(), "RRULE" | "RDATE"));
                    if primary
                        .as_ref()
                        .is_none_or(|(old_exception, _, _)| *old_exception && !is_exception)
                    {
                        primary = Some((is_exception, component, std::mem::take(&mut item)));
                    }
                }
                if components.len() == 1 {
                    item.clear();
                }
            }
            _ if components.len() == 1 => top.push(property),
            _ if components.len() == 2 => item.push(property),
            _ => {}
        }
    }
    ensure!(
        components.is_empty(),
        "DAV object is missing its end marker"
    );
    let version = value(&top, "VERSION");
    match kind {
        Kind::Caldav => {
            ensure!(
                version.as_deref() == Some("2.0"),
                "unsupported iCalendar version"
            );
            let (_, component, event) =
                primary.context("iCalendar does not contain a primary component")?;
            let uid = value(&event, "UID");
            let title = value(&event, "SUMMARY").unwrap_or_else(|| component.clone());
            let location = value(&event, "LOCATION");
            let search = format!(
                "{} {} {} {}",
                title,
                location.as_deref().unwrap_or_default(),
                value(&event, "DESCRIPTION").as_deref().unwrap_or_default(),
                uid.as_deref().unwrap_or_default()
            )
            .to_lowercase();
            Ok((
                Summary {
                    title,
                    uid,
                    fields: Fields::Calendar {
                        component,
                        start: time(&event, "DTSTART"),
                        end: time(&event, "DTEND").or_else(|| time(&event, "DUE")),
                        duration: value(&event, "DURATION"),
                        location,
                        recurring,
                        status: value(&event, "STATUS"),
                    },
                    contact_list: None,
                },
                search,
            ))
        }
        Kind::Carddav => {
            ensure!(
                matches!(version.as_deref(), Some("2.1" | "3.0" | "4.0")),
                "unsupported vCard version"
            );
            let uid = value(&top, "UID");
            let emails = repeated(&top, "EMAIL");
            let phones = repeated(&top, "TEL");
            let organization = value(&top, "ORG");
            let title = value(&top, "FN")
                .or_else(|| emails.first().cloned())
                .or_else(|| organization.clone())
                .unwrap_or_else(|| "Unnamed contact".into());
            let note = value(&top, "NOTE");
            let search = format!(
                "{} {} {} {} {} {}",
                title,
                emails.join(" "),
                phones.join(" "),
                organization.as_deref().unwrap_or_default(),
                note.as_deref().unwrap_or_default(),
                value(&top, "N").as_deref().unwrap_or_default()
            )
            .to_lowercase();
            Ok((
                Summary {
                    title,
                    uid,
                    fields: Fields::Contact {
                        emails,
                        phones,
                        organization,
                    },
                    contact_list: Some(contacts::list_metadata(&top, note.as_deref())),
                },
                search,
            ))
        }
    }
}

fn repeated(lines: &[Line<'_>], name: &str) -> Vec<String> {
    lines
        .iter()
        .filter(|line| line.name == name)
        .map(|line| field(&decoded(line.value)))
        .filter(|value| !value.is_empty())
        .take(32)
        .collect()
}
