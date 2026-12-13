use jiff::civil::{Date, DateTime};
use serde::{Deserialize, Serialize};
use sqlx::FromRow;

use crate::dav::content::{Line, decoded, line, unfold};

pub(super) const FACT_LIMIT: usize = 4;
const EVENTS_PER_PART: usize = 16;
pub(super) const CALENDAR_BYTES: usize = 128 * 1024;
pub(super) const TEXT_CHARS: usize = 8_000;

/// One fact that an Inbox card shows for a message. The kind field selects the shape.
#[derive(Clone, Deserialize, Serialize, schemars::JsonSchema)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub(crate) enum MailHighlight {
    /// A calendar event.
    Event(EventHighlight),
    /// Attached files.
    Documents(DocumentsHighlight),
    /// A parcel shipment.
    Shipment(ShipmentHighlight),
    /// A purchase order.
    Order(super::practical::OrderHighlight),
    /// An invoice or receipt.
    Bill(super::practical::BillHighlight),
    /// A hotel, restaurant or other reservation.
    Reservation(super::practical::ReservationHighlight),
    /// A flight, train or bus itinerary.
    Travel(super::practical::TravelHighlight),
}

/// Where a highlight came from and how it is supported.
#[derive(Clone, Deserialize, Serialize, schemars::JsonSchema)]
#[schemars(rename = "HighlightEvidence")]
pub(super) struct Evidence {
    /// Origin of the fact.
    source: HighlightSource,
    /// How strongly the source supports the fact.
    confidence: HighlightConfidence,
    /// Bounded source anchors. `line:12` is a one-based line of the cached plain text, and
    /// `subject:0` is the subject. `ical:3` is an event in an iCalendar part, numbered as the part
    /// index times 16 plus the event's position. `parts:2` is a MIME part index.
    #[schemars(length(min = 1, max = 4))]
    evidence: Vec<String>,
}

/// Origin of a highlight.
///
/// - `calendar`: an iCalendar part, or an iCalendar document in the plain text.
/// - `attachments`: the message's attachments.
/// - `ai`: the model-assisted highlight provider.
/// - `text`: local rules on labeled lines in the plain text.
#[derive(Clone, Deserialize, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "lowercase")]
enum HighlightSource {
    Calendar,
    Attachments,
    Ai,
    Text,
}

/// How strongly the source supports a highlight.
///
/// - `confirmed-source`: structured source data states the fact.
/// - `supported`: quoted text supports the fact.
#[derive(Clone, Deserialize, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "kebab-case")]
enum HighlightConfidence {
    ConfirmedSource,
    Supported,
}

impl Evidence {
    fn new(source: HighlightSource, evidence: Vec<String>) -> Self {
        Self {
            source,
            confidence: HighlightConfidence::ConfirmedSource,
            evidence,
        }
    }

    pub(super) fn model(evidence: Vec<String>) -> Self {
        Self {
            source: HighlightSource::Ai,
            confidence: HighlightConfidence::Supported,
            evidence,
        }
    }

    pub(super) fn text(evidence: Vec<String>) -> Self {
        Self {
            source: HighlightSource::Text,
            confidence: HighlightConfidence::Supported,
            evidence,
        }
    }
}

/// A date or date-time from the message.
#[derive(Clone, Deserialize, Serialize, schemars::JsonSchema, PartialEq, Eq)]
pub(super) struct HighlightDate {
    /// ISO 8601 calendar date, local date-time, or date-time with a stated offset.
    pub(super) iso: String,
    /// TZID supplied for a local date-time.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) zone: Option<String>,
}

/// Event details.
#[derive(Clone, Deserialize, Serialize, schemars::JsonSchema, PartialEq, Eq)]
pub(super) struct EventFields {
    /// Event title.
    pub(super) title: String,
    /// Start date or date-time.
    pub(super) start: HighlightDate,
    /// An all-day end date is exclusive.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) end: Option<HighlightDate>,
    /// Event location.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) location: Option<String>,
    /// iCalendar status: `CANCELLED`, `TENTATIVE` or `CONFIRMED`. A `CANCEL` method gives
    /// `CANCELLED`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) status: Option<String>,
}

/// A calendar event.
#[derive(Clone, Deserialize, Serialize, schemars::JsonSchema)]
pub(crate) struct EventHighlight {
    #[serde(flatten)]
    pub(super) evidence: Evidence,
    #[serde(flatten)]
    pub(super) fields: EventFields,
}

/// Shipment progress stated in the message: `Shipped`, `In transit`, `Out for delivery` or
/// `Delivered`.
#[derive(Clone, Copy, Deserialize, Serialize, schemars::JsonSchema)]
pub(super) enum ShipmentStatus {
    Shipped,
    #[serde(rename = "In transit")]
    InTransit,
    #[serde(rename = "Out for delivery")]
    OutForDelivery,
    Delivered,
}

/// A parcel shipment.
#[derive(Clone, Deserialize, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ShipmentHighlight {
    #[serde(flatten)]
    pub(super) evidence: Evidence,
    /// Carrier name.
    pub(super) carrier: String,
    /// Shipment progress.
    pub(super) status: ShipmentStatus,
    /// Tracking number supported by a labeled value in the cached plain text.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(length(min = 13, max = 18), regex(pattern = "^[A-Z0-9]+$"))]
    pub(super) tracking_number: Option<String>,
    /// Expected delivery date.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) expected_at: Option<HighlightDate>,
    /// Delivery date.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) delivered_at: Option<HighlightDate>,
}

/// One attached file.
#[derive(Clone, Deserialize, Serialize, schemars::JsonSchema, FromRow)]
#[serde(rename_all = "camelCase")]
pub(super) struct DocumentFile {
    /// File name for display, or `attachment` when the name is unsafe to show.
    filename: String,
    /// MIME type.
    #[serde(rename = "type")]
    mime: String,
    /// Size in bytes.
    size: i64,
    /// MIME part index, used to download or preview the file.
    part_index: i64,
}

/// Attached files.
#[derive(Clone, Deserialize, Serialize, schemars::JsonSchema)]
pub(crate) struct DocumentsHighlight {
    #[serde(flatten)]
    evidence: Evidence,
    /// Total qualifying non-inline MIME files.
    count: i64,
    /// The first files in MIME order. Photos use the existing sanitized card image routes.
    #[schemars(length(min = 1, max = 3))]
    files: Vec<DocumentFile>,
}

#[derive(FromRow)]
pub(super) struct DocumentRow {
    #[sqlx(flatten)]
    file: DocumentFile,
    count: i64,
}

pub(super) fn facts(
    subject: &str,
    text: &str,
    documents: Vec<DocumentRow>,
    calendars: Vec<(i64, Vec<u8>)>,
) -> Vec<MailHighlight> {
    let cutoff = text.char_indices().nth(TEXT_CHARS).map(|(index, _)| index);
    let text = &text[..cutoff.unwrap_or(text.len())];
    let sensitive = sensitive_text(subject) || sensitive_text(text);
    let limit = FACT_LIMIT - usize::from(!documents.is_empty());
    let mut highlights = Vec::new();
    if !sensitive {
        for (part, bytes) in calendars {
            if let Ok(document) = std::str::from_utf8(&bytes) {
                push_events(&mut highlights, document, Some(part), limit);
            }
        }
        if highlights.len() < limit {
            // Only a complete iCalendar document qualifies from the cached plain-text body.
            push_events(&mut highlights, text, None, limit);
        }
        if cutoff.is_none() && subject.chars().count() <= 512 {
            if highlights.is_empty()
                && let Some(shipment) = super::candidates::local_shipment(subject, text)
            {
                highlights.push(MailHighlight::Shipment(shipment));
            }
            if highlights.len() < limit
                && let Some(fact) = super::practical::from_mail(subject, text)
            {
                highlights.push(fact);
            }
        }
    }
    if let Some(first) = documents.first() {
        let count = first.count;
        let files = documents
            .into_iter()
            .map(|row| {
                let mut file = row.file;
                let name = (!sensitive)
                    .then(|| display_text(&file.filename, 180))
                    .flatten();
                file.filename = name.unwrap_or_else(|| "attachment".into());
                file
            })
            .collect::<Vec<_>>();
        let evidence = files
            .iter()
            .map(|file| format!("parts:{}", file.part_index))
            .collect();
        highlights.push(MailHighlight::Documents(DocumentsHighlight {
            evidence: Evidence::new(HighlightSource::Attachments, evidence),
            count,
            files,
        }));
    }
    highlights
}

pub(super) fn sensitive_text(value: &str) -> bool {
    let text = value
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    [
        "one-time code",
        "one time code",
        "one-time password",
        "one time password",
        "one-time passcode",
        "one time passcode",
        "verification code",
        "security code",
        "security alert",
        "reset your password",
        "reset password",
        "password reset",
        "sign-in code",
        "sign in code",
        "login code",
        "pickup code",
        "pickup passcode",
        "sign-in passcode",
        "sign in passcode",
        "login passcode",
        "kodeord",
        "adgangskode",
        "engangskode",
        "afhentningskode",
        "bekræftelseskode",
    ]
    .iter()
    .any(|phrase| text.contains(phrase))
}

pub(super) fn display_text(value: &str, max_chars: usize) -> Option<String> {
    if value.contains(['<', '>', '{', '}', '@', '?'])
        || value.chars().any(|ch| {
            (ch.is_control() && !ch.is_whitespace())
                || matches!(ch, '\u{00ad}' | '\u{061c}' | '\u{200b}'..='\u{200f}'
                    | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}')
        })
    {
        return None;
    }
    let cleaned = value.split_whitespace().collect::<Vec<_>>().join(" ");
    if cleaned.is_empty() || cleaned.chars().count() > max_chars || sensitive_text(&cleaned) {
        return None;
    }
    let lower = cleaned.to_ascii_lowercase();
    if [
        "http:",
        "https:",
        "www.",
        "mailto:",
        "data:",
        "javascript:",
        "ftp:",
        "cid:",
        "password",
        "passcode",
        "pin code",
        "barcode",
        "://",
        "token=",
        "sig=",
        "key=",
    ]
    .iter()
    .any(|pattern| lower.contains(pattern))
        || lower.split_whitespace().any(|word| {
            word.split_once('/')
                .is_some_and(|(host, path)| host.contains('.') && !path.is_empty())
        })
    {
        return None;
    }
    Some(cleaned)
}

#[derive(Default)]
struct CalendarEvent<'a> {
    /// Index of the event's `BEGIN:VEVENT` among the unfolded content lines.
    begin: usize,
    title: Option<&'a str>,
    location: Option<&'a str>,
    start: Option<Line<'a>>,
    end: Option<Line<'a>>,
    status: Option<&'a str>,
}

impl<'a> CalendarEvent<'a> {
    fn property(&mut self, property: Line<'a>) {
        match property.name.as_str() {
            "SUMMARY" => {
                self.title.get_or_insert(property.value);
            }
            "LOCATION" => {
                self.location.get_or_insert(property.value);
            }
            "DTSTART" => {
                self.start.get_or_insert(property);
            }
            "DTEND" => {
                self.end.get_or_insert(property);
            }
            "STATUS" => {
                self.status.get_or_insert(property.value);
            }
            _ => {}
        }
    }

    fn fields(self, cancelled: bool) -> Option<EventFields> {
        let title = display_text(&decoded(self.title?), 160)?;
        let location = self
            .location
            .and_then(|value| display_text(&decoded(value), 160));
        let start = calendar_date(self.start?)?;
        let end = self.end.and_then(calendar_date);
        let status = match self
            .status
            .unwrap_or_default()
            .to_ascii_uppercase()
            .as_str()
        {
            _ if cancelled => Some("CANCELLED".into()),
            "CANCELLED" => Some("CANCELLED".into()),
            "TENTATIVE" => Some("TENTATIVE".into()),
            "CONFIRMED" => Some("CONFIRMED".into()),
            _ => None,
        };
        Some(EventFields {
            title,
            start,
            end,
            location,
            status,
        })
    }
}

fn calendar_date(property: Line<'_>) -> Option<HighlightDate> {
    let value = property.value.trim();
    let digits = |part: &str| part.bytes().all(|byte| byte.is_ascii_digit());
    if !value.is_ascii() || value.starts_with("0000") {
        return None;
    }
    if value.len() == 8 && digits(value) {
        let iso = format!("{}-{}-{}", &value[..4], &value[4..6], &value[6..8]);
        iso.parse::<Date>().ok()?;
        return Some(HighlightDate { iso, zone: None });
    }
    let utc = value.ends_with(['Z', 'z']);
    let local = if utc {
        &value[..value.len() - 1]
    } else {
        value
    };
    if local.len() != 15
        || !local[8..9].eq_ignore_ascii_case("T")
        || !digits(&local[..8])
        || !digits(&local[9..])
    {
        return None;
    }
    let mut iso = format!(
        "{}-{}-{}T{}:{}:{}",
        &local[..4],
        &local[4..6],
        &local[6..8],
        &local[9..11],
        &local[11..13],
        &local[13..],
    );
    iso.parse::<DateTime>().ok()?;
    let zone = if utc {
        iso.push('Z');
        None
    } else {
        property.param("TZID").filter(|zone| {
            !zone.is_empty()
                && zone.len() <= 80
                && zone
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"_+/-".contains(&byte))
        })
    };
    Some(HighlightDate { iso, zone })
}

/// The events of a calendar document: each event's position, the one-based source line of its
/// `BEGIN:VEVENT`, and its fields.
fn read_calendar(document: &str) -> Option<Vec<(usize, usize, EventFields)>> {
    let first = document.trim_start_matches('\u{feff}').lines().next()?;
    if !first.eq_ignore_ascii_case("BEGIN:VCALENDAR") || document.len() > CALENDAR_BYTES {
        return None;
    }
    let lines = unfold(document).ok()?;
    // The source line that starts each unfolded content line, by the same rules as unfold.
    let sources: Vec<usize> = document
        .trim_start_matches('\u{feff}')
        .lines()
        .enumerate()
        .filter(|(_, raw)| !raw.is_empty() && !raw.starts_with([' ', '\t']))
        .map(|(index, _)| index + 1)
        .collect();
    let mut stack = vec!["VCALENDAR"];
    let mut method = None;
    let mut version = None;
    let mut event = CalendarEvent::default();
    let mut events = Vec::new();
    for (number, raw) in lines.iter().enumerate().skip(1) {
        let property = line(raw).ok()?;
        let level = stack.len();
        if level == 0 {
            return None;
        }
        match property.name.as_str() {
            "BEGIN" if level < 12 && !property.value.is_empty() => {
                if level == 1 && property.value.eq_ignore_ascii_case("VEVENT") {
                    event.begin = number;
                }
                stack.push(property.value);
            }
            "BEGIN" => return None,
            "END" => {
                let component = stack.pop()?;
                if !property.value.eq_ignore_ascii_case(component) {
                    return None;
                }
                if level == 2 && component.eq_ignore_ascii_case("VEVENT") {
                    let finished = std::mem::take(&mut event);
                    if events.len() < EVENTS_PER_PART {
                        events.push(finished);
                    }
                }
            }
            "METHOD" if level == 1 => {
                method.get_or_insert(property.value);
            }
            "VERSION" if level == 1 => {
                version.get_or_insert(property.value);
            }
            _ if level == 2 && stack[1].eq_ignore_ascii_case("VEVENT") => event.property(property),
            _ => {}
        }
    }
    let method = method.map(str::to_ascii_uppercase);
    if !stack.is_empty()
        || version != Some("2.0")
        || !matches!(
            method.as_deref(),
            None | Some("REQUEST" | "PUBLISH" | "CANCEL")
        )
    {
        return None;
    }
    let cancelled = method.as_deref() == Some("CANCEL");
    Some(
        events
            .into_iter()
            .enumerate()
            .filter_map(|(index, event)| {
                let source = *sources.get(event.begin)?;
                Some((index, source, event.fields(cancelled)?))
            })
            .collect(),
    )
}

fn push_events(
    highlights: &mut Vec<MailHighlight>,
    document: &str,
    part: Option<i64>,
    limit: usize,
) {
    for (index, source, fields) in read_calendar(document).into_iter().flatten() {
        if highlights.len() >= limit {
            return;
        }
        if highlights
            .iter()
            .any(|fact| matches!(fact, MailHighlight::Event(event) if event.fields == fields))
        {
            continue;
        }
        // An event in the plain text points to its BEGIN:VEVENT line, as other text anchors do.
        let evidence = part.map_or_else(
            || format!("line:{source}"),
            |part| format!("ical:{}", part * EVENTS_PER_PART as i64 + index as i64),
        );
        highlights.push(MailHighlight::Event(EventHighlight {
            evidence: Evidence::new(HighlightSource::Calendar, vec![evidence]),
            fields,
        }));
    }
}
