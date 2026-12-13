use jiff::{
    Timestamp,
    civil::{Date, DateTime},
};
use serde::{Deserialize, Serialize};

use super::extract::{
    EventFields, EventHighlight, Evidence, HighlightDate, MailHighlight, ShipmentHighlight,
    ShipmentStatus, display_text, sensitive_text,
};

const LIMIT: usize = 4;

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Event,
    Shipment,
}

impl Kind {
    fn from_subject(subject: &str) -> Option<Self> {
        match subject.trim().to_ascii_lowercase().as_str() {
            "event confirmation" | "invitation" | "event invitation" => Some(Self::Event),
            "shipping confirmation" | "shipment confirmation" | "package delivered" => {
                Some(Self::Shipment)
            }
            _ => None,
        }
    }
}

enum Field {
    Title(String),
    Start(HighlightDate),
    End(HighlightDate),
    Location(String),
    Carrier(String),
    Status(ShipmentStatus),
    ExpectedAt(HighlightDate),
    DeliveredAt(HighlightDate),
}

impl Field {
    fn name(&self) -> &'static str {
        match self {
            Self::Title(_) => "title",
            Self::Start(_) => "start",
            Self::End(_) => "end",
            Self::Location(_) => "location",
            Self::Carrier(_) => "carrier",
            Self::Status(_) => "status",
            Self::ExpectedAt(_) => "expectedAt",
            Self::DeliveredAt(_) => "deliveredAt",
        }
    }
}

struct Candidate {
    field: Field,
    line: usize,
}

#[derive(Serialize)]
pub(crate) struct Descriptor {
    id: usize,
    kind: Kind,
    field: &'static str,
    line: usize,
}

pub(super) struct Candidates {
    kind: Kind,
    items: Vec<Candidate>,
}

impl Candidates {
    pub(super) fn from_mail(subject: &str, text: &str) -> Option<Self> {
        if blocked(subject) || blocked(text) {
            return None;
        }
        let candidates = Self::read(Kind::from_subject(subject)?, text)?;
        candidates.materialize(&candidates.all_ids())?;
        Some(candidates)
    }

    fn read(kind: Kind, text: &str) -> Option<Self> {
        let mut items: Vec<Candidate> = Vec::new();
        for (index, line) in original_lines(text).take(100) {
            if line.len() > 200 {
                continue;
            }
            let Some((label, value)) = line.split_once(':') else {
                continue;
            };
            let Some(field) = field(kind, &label.trim().to_ascii_lowercase(), value.trim()) else {
                continue;
            };
            if items.iter().any(|entry| entry.field.name() == field.name()) || items.len() >= LIMIT
            {
                // Multiple values can describe unrelated events or shipments.
                return None;
            }
            items.push(Candidate {
                field,
                line: index + 1,
            });
        }
        Some(Self { kind, items })
    }

    fn all_ids(&self) -> Vec<usize> {
        (0..self.items.len()).collect()
    }

    pub(super) fn descriptors(&self) -> Vec<Descriptor> {
        self.items
            .iter()
            .enumerate()
            .map(|(id, item)| Descriptor {
                id,
                kind: self.kind,
                field: item.field.name(),
                line: item.line,
            })
            .collect()
    }

    pub(super) fn selected(&self, reply: &str) -> Option<MailHighlight> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Selection {
            candidate_ids: Vec<usize>,
        }
        if reply.len() > 256 {
            return None;
        }
        let selected: Selection = serde_json::from_str(reply).ok()?;
        self.materialize(&selected.candidate_ids)
    }

    fn materialize(&self, ids: &[usize]) -> Option<MailHighlight> {
        if !(2..=LIMIT).contains(&ids.len()) {
            return None;
        }
        let mut selected = Vec::new();
        for id in ids {
            if selected.contains(id) {
                return None;
            }
            self.items.get(*id)?;
            selected.push(*id);
        }
        // A model's ordering carries no factual meaning.
        selected.sort_unstable();
        let evidence = Evidence::model(
            selected
                .iter()
                .map(|&id| format!("line:{}", self.items[id].line))
                .collect(),
        );
        let fields = selected.into_iter().map(|id| &self.items[id].field);
        match self.kind {
            Kind::Event => {
                let (mut title, mut start, mut end, mut location) = (None, None, None, None);
                for field in fields {
                    match field {
                        Field::Title(value) => title = Some(value.clone()),
                        Field::Start(value) => start = Some(value.clone()),
                        Field::End(value) => end = Some(value.clone()),
                        Field::Location(value) => location = Some(value.clone()),
                        _ => return None,
                    }
                }
                Some(MailHighlight::Event(EventHighlight {
                    evidence,
                    fields: EventFields {
                        title: title?,
                        start: start?,
                        end,
                        location,
                        status: None,
                    },
                }))
            }
            Kind::Shipment => {
                let (mut carrier, mut status, mut expected_at, mut delivered_at) =
                    (None, None, None, None);
                for field in fields {
                    match field {
                        Field::Carrier(value) => carrier = Some(value.clone()),
                        Field::Status(value) => status = Some(*value),
                        Field::ExpectedAt(value) => expected_at = Some(value.clone()),
                        Field::DeliveredAt(value) => delivered_at = Some(value.clone()),
                        _ => return None,
                    }
                }
                let status = status?;
                if matches!(status, ShipmentStatus::Delivered) {
                    expected_at = None;
                } else {
                    delivered_at = None;
                }
                Some(MailHighlight::Shipment(ShipmentHighlight {
                    evidence,
                    carrier: carrier?,
                    status,
                    tracking_number: None,
                    expected_at,
                    delivered_at,
                }))
            }
        }
    }
}

pub(super) fn original_lines(text: &str) -> impl Iterator<Item = (usize, &str)> {
    text.lines()
        .enumerate()
        .map(|(index, line)| (index, line.trim()))
        .take_while(|(_, line)| {
            let lower = line.to_ascii_lowercase();
            !line.starts_with('>')
                && *line != "--"
                && !lower.contains("original message")
                && !lower.contains("forwarded message")
                && !(lower.starts_with("on ") && lower.ends_with(" wrote:"))
        })
}

pub(super) fn local_shipment(subject: &str, text: &str) -> Option<ShipmentHighlight> {
    if Kind::from_subject(subject)? != Kind::Shipment || blocked(subject) || text.contains('\0') {
        return None;
    }
    let (mut carriers, mut statuses, mut tracking) = (0, 0, None);
    for (index, line) in original_lines(text) {
        if index >= 100 {
            return None;
        }
        let Some((label, value)) = line.split_once(':') else {
            continue;
        };
        match label.trim().to_ascii_lowercase().as_str() {
            "carrier" | "courier" | "shipping carrier" => carriers += 1,
            "delivery status" | "shipment status" | "status" => statuses += 1,
            "tracking number"
            | "tracking no"
            | "tracking no."
            | "tracking #"
            | "parcel number"
            | "shipment tracking number"
            | "pakkenummer"
            | "forsendelsesnummer"
            | "sporingsnummer" => {
                let None = tracking else {
                    return None;
                };
                tracking = Some((index, value.trim()));
            }
            _ => {}
        }
    }
    if carriers != 1 || statuses != 1 {
        return None;
    }
    let (index, value) = tracking?;
    let candidates = Candidates::read(Kind::Shipment, text)?;
    let MailHighlight::Shipment(mut fact) = candidates.materialize(&candidates.all_ids())? else {
        return None;
    };
    let number = super::tracking::verified(&fact.carrier, value)?;
    // Keep the sensitive-content gate, allowing the one validated line to contain
    // a long numeric value. Scan the rest of the original text, including quotes.
    let other_text = text
        .lines()
        .enumerate()
        .filter(|(line, _)| *line != index)
        .map(|(_, line)| line)
        .collect::<Vec<_>>()
        .join("\n");
    if blocked(&other_text) {
        return None;
    }
    let mut lines = vec![index + 1];
    lines.extend(
        candidates
            .items
            .iter()
            .filter(|item| match &item.field {
                Field::Carrier(_) | Field::Status(_) => true,
                Field::ExpectedAt(_) => fact.expected_at.is_some(),
                Field::DeliveredAt(_) => fact.delivered_at.is_some(),
                _ => false,
            })
            .map(|item| item.line),
    );
    lines.sort_unstable();
    fact.evidence = Evidence::text(
        lines
            .into_iter()
            .map(|line| format!("line:{line}"))
            .collect(),
    );
    fact.tracking_number = Some(number);
    Some(fact)
}

fn field(kind: Kind, label: &str, value: &str) -> Option<Field> {
    match (kind, label) {
        (Kind::Event, "event" | "event title" | "title") => Some(Field::Title(name(value)?)),
        (Kind::Event, "start" | "starts" | "event date") => Some(Field::Start(date(value)?)),
        (Kind::Event, "end" | "ends") => Some(Field::End(date(value)?)),
        (Kind::Event, "location" | "venue") => Some(Field::Location(name(value)?)),
        (Kind::Shipment, "carrier" | "courier" | "shipping carrier") => {
            let value = match value.to_ascii_lowercase().as_str() {
                "dhl" | "ups" | "fedex" | "usps" | "postnord" | "gls" | "dpd" | "royal mail"
                | "bring" | "dao" => value,
                _ => return None,
            };
            Some(Field::Carrier(value.to_owned()))
        }
        (Kind::Shipment, "delivery status" | "shipment status" | "status") => {
            Some(Field::Status(match value.to_ascii_lowercase().as_str() {
                "shipped" => ShipmentStatus::Shipped,
                "in transit" => ShipmentStatus::InTransit,
                "out for delivery" => ShipmentStatus::OutForDelivery,
                "delivered" => ShipmentStatus::Delivered,
                _ => return None,
            }))
        }
        (Kind::Shipment, "expected delivery" | "delivery date") => {
            Some(Field::ExpectedAt(date(value)?))
        }
        (Kind::Shipment, "delivered at" | "delivered on") => Some(Field::DeliveredAt(date(value)?)),
        _ => None,
    }
}

fn blocked(value: &str) -> bool {
    blocked_content(value, false)
}

pub(super) fn blocked_commercial(value: &str) -> bool {
    // Commercial facts have separate numeric and account-number safeguards.
    blocked_content(value, true)
}

fn blocked_content(value: &str, commercial: bool) -> bool {
    let lower = value.to_lowercase();
    let words = lower.replace(|ch: char| !ch.is_alphanumeric(), " ");
    let normalized = words.split_whitespace().collect::<Vec<_>>().join(" ");
    sensitive_text(&normalized)
        || normalized.split(' ').any(|word| {
            matches!(
                word,
                "password"
                    | "passcode"
                    | "otp"
                    | "pin"
                    | "credential"
                    | "credentials"
                    | "authentication"
                    | "secret"
                    | "bearer"
                    | "patient"
                    | "diagnosis"
                    | "prescription"
                    | "passport"
                    | "medical"
                    | "financial"
                    | "iban"
            ) || (!commercial
                && (word == "invoice"
                    || (word.len() >= 6 && word.bytes().all(|byte| byte.is_ascii_digit()))))
        })
        || [
            "api key",
            "access token",
            "reset link",
            "sign in link",
            "private key",
            "medical record",
            "p i n",
            "pin code",
            "two factor",
            "recovery code",
            "verification link",
            "bank account",
            "payment card",
            "credit card",
            "debit card",
            "account number",
            "security token",
            "billing statement",
            "lab result",
            "pick up code",
            "collection code",
            "door code",
            "access code",
        ]
        .iter()
        .any(|marker| normalized.contains(marker))
        || (commercial
            && [
                "routing number",
                "sort code",
                "swift code",
                "card number",
                "card ending",
                "card details",
                "bank details",
                "tax id",
                "social security",
                "wire transfer",
                "booking pin",
            ]
            .iter()
            .any(|marker| normalized.contains(marker)))
        || ["token=", "sk-", "ghp_", "gho_", "eyj"]
            .iter()
            .any(|prefix| lower.contains(prefix))
}

fn name(value: &str) -> Option<String> {
    let name = display_text(value, 80)?;
    if name
        .chars()
        .all(|ch| ch.is_alphabetic() || " '-".contains(ch))
        && name
            .split_whitespace()
            .all(|word| word.chars().count() <= 24)
    {
        Some(name)
    } else {
        None
    }
}

fn date(value: &str) -> Option<HighlightDate> {
    if !value.is_ascii()
        || value.starts_with("0000")
        || !(10..=25).contains(&value.len())
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || b"-T:+Z".contains(&byte))
    {
        return None;
    }
    if value.len() == 10 {
        value.parse::<Date>().ok()?;
    } else if !value.contains('T') {
        return None;
    } else if value.ends_with('Z') || value[10..].contains(['+', '-']) {
        value.parse::<Timestamp>().ok()?;
    } else {
        value.parse::<DateTime>().ok()?;
    }
    Some(HighlightDate {
        iso: value.to_owned(),
        zone: None,
    })
}
