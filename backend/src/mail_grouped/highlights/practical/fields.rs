use jiff::{
    Timestamp,
    civil::{Date, DateTime},
};

use super::{
    super::extract::{Evidence, HighlightDate, display_text},
    HighlightMoney,
};

pub(super) struct Label<'a> {
    number: usize,
    pub(super) key: String,
    pub(super) value: &'a str,
}

impl<'a> Label<'a> {
    pub(super) fn read((index, line): (usize, &'a str)) -> Option<Self> {
        let (key, value) = match line.split_once(':') {
            Some(parts) => parts,
            None if line.to_ascii_lowercase().starts_with("leg ") => (line, ""),
            None => return None,
        };
        Some(Self {
            number: index + 1,
            key: key.trim().to_ascii_lowercase(),
            value: value.trim(),
        })
    }
}

pub(super) struct Fields<'a, 'b> {
    pub(super) lines: &'a [Label<'b>],
    anchors: Vec<usize>,
}

impl<'a, 'b> Fields<'a, 'b> {
    pub(super) fn new(lines: &'a [Label<'b>]) -> Self {
        Self {
            lines,
            anchors: Vec::new(),
        }
    }

    pub(super) fn get<T>(
        &mut self,
        keys: &[&str],
        parse: impl FnOnce(&str) -> Option<T>,
    ) -> Option<Option<T>> {
        self.named(keys, |_, value| parse(value))
    }

    /// Outer None rejects a malformed or repeated field. Inner None means the field is absent.
    pub(super) fn named<T>(
        &mut self,
        keys: &[&str],
        parse: impl FnOnce(&str, &str) -> Option<T>,
    ) -> Option<Option<T>> {
        let mut matches = self
            .lines
            .iter()
            .filter(|label| keys.contains(&label.key.as_str()));
        let Some(label) = matches.next() else {
            return Some(None);
        };
        if matches.next().is_some() || label.value.len() > 640 {
            return None;
        }
        let value = parse(&label.key, label.value)?;
        self.anchors.push(label.number);
        Some(Some(value))
    }

    pub(super) fn first_anchor(&self) -> Option<usize> {
        self.anchors.first().copied()
    }

    pub(super) fn evidence(self) -> Evidence {
        evidence(self.anchors)
    }
}

pub(super) fn evidence(mut anchors: Vec<usize>) -> Evidence {
    // Keep the primary fields first during collection, then present the anchors in source order.
    anchors.truncate(4);
    anchors.sort_unstable();
    Evidence::text(
        anchors
            .into_iter()
            .map(|line| format!("line:{line}"))
            .collect(),
    )
}

fn digits(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_digit())
}

pub(super) fn detail(value: &str) -> Option<String> {
    // Plain display values may include a street number or product model, but large IDs have
    // their own fields. Avoid copying numeric codes from a mislabeled free-text field.
    if value.chars().any(char::is_control)
        || value
            .split(|ch: char| !ch.is_numeric())
            .any(|part| part.chars().count() >= 6)
        || !value.chars().any(char::is_alphabetic)
    {
        return None;
    }
    display_text(value, 120)
}

fn identifier(value: &str, max_len: usize) -> Option<String> {
    if !(2..=max_len).contains(&value.len())
        || !value.as_bytes().first()?.is_ascii_alphanumeric()
        || !value.as_bytes().last()?.is_ascii_alphanumeric()
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"- ".contains(&byte))
        || value
            .split(|ch: char| !ch.is_ascii_digit())
            .any(|part| part.len() >= 13)
        || (value.bytes().filter(u8::is_ascii_digit).count() >= 13
            && !value.bytes().any(|byte| byte.is_ascii_alphabetic()))
    {
        return None;
    }
    Some(value.to_owned())
}

pub(super) fn reference(value: &str) -> Option<String> {
    identifier(value, 40)
}

pub(super) fn service_number(value: &str) -> Option<String> {
    if !value.bytes().any(|byte| byte.is_ascii_digit()) {
        return None;
    }
    if value.len() == 1 && digits(value) {
        return Some(value.to_owned());
    }
    identifier(value, 16)
}

pub(super) fn positive_count(value: &str) -> Option<u32> {
    if value.len() <= 6 && digits(value) {
        let number = value.parse().ok()?;
        (1..=100_000).contains(&number).then_some(number)
    } else {
        None
    }
}

pub(super) struct MoneyValue {
    pub(super) wire: HighlightMoney,
    // Exact units at scale 10,000, used only to compare a minimum with its total.
    pub(super) units: u64,
}

pub(super) fn money(value: &str) -> Option<MoneyValue> {
    let mut parts = value.split_ascii_whitespace();
    let first = parts.next()?;
    let second = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    let (currency, amount) = if first.as_bytes().first()?.is_ascii_alphabetic() {
        (first, second)
    } else {
        (second, first)
    };
    let currency = currency.to_ascii_uppercase();
    if !matches!(
        currency.as_str(),
        "AED"
            | "AUD"
            | "BRL"
            | "CAD"
            | "CHF"
            | "CNY"
            | "CZK"
            | "DKK"
            | "EUR"
            | "GBP"
            | "HKD"
            | "HUF"
            | "ILS"
            | "INR"
            | "ISK"
            | "JPY"
            | "KRW"
            | "MXN"
            | "NOK"
            | "NZD"
            | "PLN"
            | "RON"
            | "SAR"
            | "SEK"
            | "SGD"
            | "TRY"
            | "TWD"
            | "USD"
            | "ZAR"
    ) {
        return None;
    }
    let (whole, fraction) = match amount.split_once('.') {
        Some((whole, fraction)) if fraction.len() <= 4 && digits(fraction) => (whole, fraction),
        Some(_) => return None,
        None => (amount, ""),
    };
    if whole.len() > 12 || !digits(whole) || (whole.len() > 1 && whole.starts_with('0')) {
        return None;
    }
    let units = whole.parse::<u64>().ok()? * 10_000
        + fraction.parse::<u64>().unwrap_or(0) * 10_u64.pow(4 - fraction.len() as u32);
    Some(MoneyValue {
        units,
        wire: HighlightMoney {
            amount: amount.to_owned(),
            currency,
        },
    })
}

#[derive(Clone, Copy)]
pub(super) enum Time {
    Date(Date),
    Local(DateTime),
    Offset(Timestamp),
}

impl Time {
    pub(super) fn before(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Date(a), Self::Date(b)) => a < b,
            (Self::Local(a), Self::Local(b)) => a < b,
            (Self::Offset(a), Self::Offset(b)) => a < b,
            _ => false,
        }
    }
}

pub(super) struct DateValue {
    pub(super) wire: HighlightDate,
    pub(super) time: Time,
}

impl DateValue {
    pub(super) fn before(&self, other: &Self) -> bool {
        self.time.before(&other.time)
    }

    pub(super) fn is_timed(&self) -> bool {
        !matches!(self.time, Time::Date(_))
    }
}

fn shape(value: &str, pattern: &[u8]) -> bool {
    value.len() == pattern.len()
        && value.bytes().zip(pattern).all(|(byte, expected)| {
            if *expected == b'#' {
                byte.is_ascii_digit()
            } else {
                byte == *expected
            }
        })
}

pub(super) fn date(value: &str) -> Option<DateValue> {
    let (day, rest) = value.split_at_checked(10)?;
    if !shape(day, b"####-##-##") || day.starts_with("0000") {
        return None;
    }
    let day: Date = day.parse().ok()?;
    let time = if rest.is_empty() {
        Time::Date(day)
    } else {
        let clock = rest.strip_prefix('T')?;
        let (hm, mut offset) = clock.split_at_checked(5)?;
        if !shape(hm, b"##:##") {
            return None;
        }
        if offset.starts_with(':') {
            let (seconds, suffix) = offset.split_at_checked(3)?;
            if !shape(seconds, b":##") || seconds == ":60" {
                return None;
            }
            offset = suffix;
        }
        if offset.is_empty() {
            Time::Local(value.parse().ok()?)
        } else {
            if offset != "Z"
                && !(offset.starts_with(['+', '-'])
                    && offset != "-00:00"
                    && shape(&offset[1..], b"##:##"))
            {
                return None;
            }
            Time::Offset(value.parse().ok()?)
        }
    };
    Some(DateValue {
        time,
        wire: HighlightDate {
            iso: value.to_owned(),
            zone: None,
        },
    })
}
