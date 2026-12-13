use jiff::civil::Date;

use super::super::fields::{DateValue, MoneyValue, date, money, positive_count};

fn words(text: &str) -> String {
    text.to_lowercase()
        .split(|ch: char| !ch.is_alphanumeric())
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

pub(super) fn cues(quote: &str, before: &str, after: &str, values: &[&str]) -> bool {
    let before = before
        .rsplit(['.', '!', '?', ';'])
        .next()
        .unwrap_or_default();
    let after = after.split(['.', '!', '?', ';']).next().unwrap_or_default();
    let context = before
        .split_whitespace()
        .rev()
        .take(3)
        .chain(std::iter::once(quote))
        .chain(after.split_whitespace().take(2))
        .collect::<Vec<_>>()
        .join(" ");
    let context = words(&context);
    let quote = words(quote);
    ![
        "not", "no", "never", "ikke", "ingen", "nicht", "kein", "pas", "non", "nunca", "niet",
        "inte",
    ]
    .iter()
    .any(|value| phrase(&context, value))
        && values.iter().any(|value| phrase(&quote, value))
}

fn phrase(text: &str, value: &str) -> bool {
    text.match_indices(value).any(|(start, _)| {
        (start == 0 || text.as_bytes()[start - 1] == b' ')
            && (start + value.len() == text.len() || text.as_bytes()[start + value.len()] == b' ')
    })
}

pub(super) fn supported_count(value: u32, quote: &str) -> Option<u32> {
    let mut numbers = quote
        .split(|ch: char| !ch.is_ascii_digit())
        .filter(|word| !word.is_empty());
    (positive_count(numbers.next()?)? == value && numbers.next().is_none()).then_some(value)
}

pub(super) fn supported_money(amount: &str, currency: &str, quote: &str) -> Option<MoneyValue> {
    let normalized = money(&format!("{} {currency}", amount.replace(',', ".")))?;
    let quote = quote.replace('€', " EUR ").replace('£', " GBP ");
    let tokens: Vec<_> = quote
        .split_whitespace()
        .map(|part| part.trim_matches(|ch: char| ";:()[]{}.!?\"'".contains(ch)))
        .collect();
    let mut prices = tokens.windows(2).enumerate().filter_map(|(index, pair)| {
        let (amount, currency, neighbor) = if pair[0].as_bytes().first()?.is_ascii_digit() {
            (
                pair[0],
                pair[1],
                index.checked_sub(1).and_then(|i| tokens.get(i)),
            )
        } else {
            (pair[1], pair[0], tokens.get(index + 2))
        };
        // A three-digit suffix is commonly a grouping separator. Currency symbols with
        // several possible currencies are deliberately left unrecognized.
        if amount
            .split_once(['.', ','])
            .is_some_and(|(_, tail)| tail.len() > 2)
            || neighbor.is_some_and(|token| {
                !token.is_empty() && token.bytes().all(|byte| byte.is_ascii_digit())
            })
        {
            return None;
        }
        money(&format!(
            "{} {}",
            amount.replace(',', "."),
            currency.trim_end_matches(',')
        ))
    });
    let found = prices.next()?;
    if prices.any(|price| !same_money(&price, &found)) || !same_money(&normalized, &found) {
        return None;
    }
    Some(normalized)
}

fn same_money(a: &MoneyValue, b: &MoneyValue) -> bool {
    a.units == b.units && a.wire.currency == b.wire.currency
}

pub(super) fn supported_date(value: &str, quote: &str, after: &str) -> Option<DateValue> {
    let parsed = date(value)?;
    let expected: Date = value[..10].parse().ok()?;
    let candidates = dates(quote);
    if candidates.as_slice() != [expected] {
        return None;
    }
    if parsed.is_timed() {
        let expected = clock(&value[11..])?;
        let mut tokens = quote.split_whitespace().peekable();
        let mut found = false;
        while let Some(token) = tokens.next() {
            let token = token.trim_matches(|ch: char| ".,;()[]\"'".contains(ch));
            let time = token.strip_prefix("kl.").unwrap_or(token);
            let time = time
                .split_at_checked(11)
                .filter(|(head, _)| head.ends_with('T') && head[..10].parse::<Date>().is_ok())
                .map_or(time, |(_, clock)| clock);
            let lower = time.to_ascii_lowercase();
            if ["am", "pm", "a.m", "p.m"].iter().any(|suffix| {
                lower
                    .strip_suffix(suffix)
                    .is_some_and(|time| clock(time).is_some())
            }) {
                return None;
            }
            if let Some(time) = clock(time) {
                let following = tokens
                    .peek()
                    .copied()
                    .or_else(|| after.split_whitespace().next());
                if time != expected || following.is_some_and(am_pm) {
                    return None;
                }
                found = true;
            }
        }
        if !found {
            return None;
        }
    }
    Some(parsed)
}

fn am_pm(token: &str) -> bool {
    let token = token
        .trim_matches(|ch: char| ".,;()[]\"'".contains(ch))
        .to_ascii_lowercase();
    matches!(token.as_str(), "am" | "pm" | "a.m" | "p.m")
}

fn clock(value: &str) -> Option<(u8, u8, u8, &str)> {
    let (hour, rest) = value.split_once([':', '.', 'h'])?;
    if !(1..=2).contains(&hour.len()) || !hour.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let hour: u8 = hour.parse().ok()?;
    let (minute, mut suffix) = rest.split_at_checked(2)?;
    if !minute.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let minute: u8 = minute.parse().ok()?;
    let mut second = 0;
    if let Some(seconds) = suffix.strip_prefix(':') {
        let (value, extra) = seconds.split_at_checked(2)?;
        if !value.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        second = value.parse().ok()?;
        suffix = extra;
    }
    if hour > 23 || minute > 59 || second > 59 {
        return None;
    }
    let offset = match suffix {
        "" => "",
        "Z" | "+00:00" => "Z",
        value if value.starts_with(['+', '-']) && value.len() == 6 => value,
        _ => return None,
    };
    Some((hour, minute, second, offset))
}

fn dates(text: &str) -> Vec<Date> {
    let text = text.to_lowercase();
    let mut tokens = Vec::new();
    let mut start = 0;
    let mut previous = None;
    for (index, ch) in text.char_indices() {
        let kind = if ch.is_ascii_digit() {
            Some(false)
        } else if ch.is_alphabetic() {
            Some(true)
        } else {
            None
        };
        if previous != kind {
            if previous.is_some() {
                tokens.push((start, index, &text[start..index]));
            }
            start = index;
            previous = kind;
        }
    }
    if previous.is_some() {
        tokens.push((start, text.len(), &text[start..]));
    }
    tokens.retain(|(_, _, value)| {
        !matches!(
            *value,
            "de" | "den"
                | "del"
                | "der"
                | "of"
                | "di"
                | "da"
                | "th"
                | "st"
                | "nd"
                | "rd"
                | "er"
                | "º"
                | "ª"
        )
    });

    let mut supported = Vec::new();
    let mut add = |year: i16, month: i8, day: i8| {
        if let Ok(date) = Date::new(year, month, day)
            && !supported.contains(&date)
        {
            supported.push(date);
        }
    };
    let year = |token: &str| {
        (token.len() == 4)
            .then(|| token.parse::<i16>().ok())
            .flatten()
    };
    for window in tokens.windows(3) {
        let ([first, middle, last], [first_gap, last_gap]) = (
            [window[0].2, window[1].2, window[2].2],
            [
                text[window[0].1..window[1].0].trim(),
                text[window[1].1..window[2].0].trim(),
            ],
        );
        let numeric = first_gap == last_gap && matches!(first_gap, "." | "/" | "-");
        if numeric
            && let (Some(year), Ok(month), Ok(day)) = (year(first), middle.parse(), last.parse())
        {
            add(year, month, day);
        } else if let Some(year) = year(last) {
            let day = first.parse::<i8>().ok();
            if let (Some(day), Some(month)) = (day, month_word(middle)) {
                add(year, month, day);
            } else if let (Some(month), Ok(day)) = (month_word(first), middle.parse()) {
                add(year, month, day);
            } else if numeric && let (Some(a), Ok(b)) = (day, middle.parse()) {
                add(year, a, b);
                add(year, b, a);
            }
        }
    }
    supported
}

fn month_word(word: &str) -> Option<i8> {
    Some(match word {
        "january" | "januar" | "janvier" | "enero" | "janeiro" | "gennaio" | "januari" | "jan" => 1,
        "february" | "februar" | "février" | "febrero" | "fevereiro" | "febbraio" | "februari"
        | "feb" => 2,
        "march" | "marts" | "märz" | "mars" | "marzo" | "março" | "maart" | "mar" => 3,
        "april" | "avril" | "abril" | "aprile" | "apr" => 4,
        "may" | "maj" | "mai" | "mayo" | "maio" | "maggio" | "mei" => 5,
        "june" | "juni" | "juin" | "junio" | "junho" | "giugno" | "jun" => 6,
        "july" | "juli" | "juillet" | "julio" | "julho" | "luglio" | "jul" => 7,
        "august" | "août" | "agosto" | "augustus" | "aug" => 8,
        "september" | "septembre" | "septiembre" | "setembro" | "settembre" | "sep" | "sept" => 9,
        "october" | "oktober" | "octobre" | "octubre" | "outubro" | "ottobre" | "oct" | "okt" => 10,
        "november" | "novembre" | "noviembre" | "novembro" | "nov" => 11,
        "december" | "dezember" | "décembre" | "diciembre" | "dezembro" | "dicembre" | "dec"
        | "dez" => 12,
        _ => return None,
    })
}
