use serde::Serialize;

use super::candidates::blocked_commercial;

const SUBJECT_BYTES: usize = 384;
const BODY_BYTES: usize = 6_000 - SUBJECT_BYTES;

#[derive(Serialize)]
pub(crate) struct Excerpt {
    subject: String,
    text: String,
}

pub(super) struct SourceSpan<'a> {
    pub(super) line: usize,
    pub(super) before: &'a str,
    pub(super) after: &'a str,
}

impl Excerpt {
    pub(super) fn from_mail(subject: &str, text: &str) -> Option<Self> {
        if subject.contains(['\n', '\r', '\0']) || text.contains('\0') || sensitive(subject) {
            return None;
        }
        let subject = excerpt_line(subject, SUBJECT_BYTES);
        let mut lines = Vec::new();
        let mut bytes = 0;
        let mut source = text.lines().take(80).peekable();
        while let Some(line) = source.next() {
            if quoted(line)
                || (envelope_start(line) && source.peek().is_some_and(|next| header(next)))
            {
                break;
            }
            if sensitive(line) {
                return None;
            }
            let line = excerpt_line(line, BODY_BYTES.saturating_sub(bytes));
            bytes += line.len() + 1;
            lines.push(line);
            if bytes >= BODY_BYTES {
                break;
            }
        }
        let text = lines.join("\n");
        // Check across line breaks too, including a secret label split across adjacent lines.
        if text.split_whitespace().all(|word| word == "[omitted]") || sensitive(&text) {
            return None;
        }
        Some(Self { subject, text })
    }

    /// Find a short literal within a single sent line.
    pub(super) fn anchor(&self, value: &str) -> Option<SourceSpan<'_>> {
        if value.trim() != value
            || value.is_empty()
            || value.chars().count() > 180
            || value.chars().any(char::is_control)
        {
            return None;
        }
        std::iter::once(self.subject.as_str())
            .chain(self.text.lines())
            .enumerate()
            .find_map(|(line, text)| {
                let (before, after) = literal_context(text, value)?;
                Some(SourceSpan {
                    line,
                    before,
                    after,
                })
            })
    }
}

fn envelope_start(line: &str) -> bool {
    line.split_once(':').is_some_and(|(key, _)| {
        matches!(
            key.trim().to_lowercase().as_str(),
            "from" | "fra" | "von" | "de"
        )
    })
}

fn literal_context<'a>(line: &'a str, value: &str) -> Option<(&'a str, &'a str)> {
    let word = |ch: char| ch.is_alphanumeric() || matches!(ch, '-' | '_' | '\u{0300}'..='\u{036f}');
    line.match_indices(value).find_map(|(start, _)| {
        let before = &line[..start];
        let after = &line[start + value.len()..];
        (!before.chars().next_back().is_some_and(word)
            && !after.chars().next().is_some_and(word)
            && !splits_number(before, value)
            && !splits_number(value, after))
        .then_some((before, after))
    })
}

fn splits_number(left: &str, right: &str) -> bool {
    // An evidence boundary cannot cut a decimal, grouped number, offset, or date.
    let separator = |ch: char| ch.is_whitespace() || ".:,/+-".contains(ch);
    let digit = |ch: char| ch.is_ascii_digit();
    (left.ends_with(digit) && right.starts_with(separator)
        || right.starts_with(digit) && left.ends_with(separator))
        && left.trim_end_matches(separator).ends_with(digit)
        && right.trim_start_matches(separator).starts_with(digit)
}

fn quoted(line: &str) -> bool {
    let lower = line.trim().to_lowercase();
    lower.starts_with('>')
        || matches!(
            lower.as_str(),
            "--" | "begin forwarded message:" | "videresendt besked:"
        )
        || [
            "original message",
            "forwarded message",
            "oprindelig meddelelse",
            "videresendt meddelelse",
            "ursprüngliche nachricht",
            "weitergeleitete nachricht",
            "message transféré",
            "message d'origine",
            "mensaje reenviado",
            "mensaje original",
        ]
        .iter()
        .any(|marker| {
            lower
                .trim_start_matches('-')
                .trim_start()
                .starts_with(marker)
        })
        || (lower.ends_with(':')
            && [
                " wrote",
                " skrev",
                " schrieb",
                " a écrit",
                " escribió",
                " escreveu",
                " schreef",
                " ha scritto",
            ]
            .iter()
            .any(|marker| lower.contains(marker)))
}

fn header(line: &str) -> bool {
    line.split_once(':').is_some_and(|(key, _)| {
        matches!(
            key.trim().to_lowercase().as_str(),
            "from"
                | "sent"
                | "sent on"
                | "to"
                | "cc"
                | "bcc"
                | "subject"
                | "date"
                | "reply-to"
                | "message-id"
                | "in-reply-to"
                | "references"
                | "return-path"
                | "received"
                | "content-type"
                | "content-id"
                | "mime-version"
                | "authentication-results"
                | "dkim-signature"
                | "received-spf"
                | "delivered-to"
                | "list-unsubscribe"
                | "fra"
                | "sendt"
                | "til"
                | "emne"
                | "dato"
                | "von"
                | "gesendet"
                | "an"
                | "betreff"
                | "de"
                | "envoyé"
                | "à"
                | "objet"
                | "enviado"
                | "para"
                | "asunto"
                | "fecha"
        ) || ["x-", "arc-"]
            .iter()
            .any(|prefix| key.trim().to_ascii_lowercase().starts_with(prefix))
    })
}

fn excerpt_line(line: &str, limit: usize) -> String {
    if header(line)
        || line.contains(['<', '>'])
        || line.chars().any(|ch| {
            (ch.is_control() && ch != '\t')
                || matches!(ch, '\u{061c}' | '\u{200b}'..='\u{200f}'
                    | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}')
        })
    {
        return String::new();
    }
    let mut excerpt = String::new();
    for token in line.split_whitespace() {
        let token = if private_token(token) {
            "[omitted]"
        } else {
            token
        };
        if excerpt.len() + token.len() + usize::from(!excerpt.is_empty()) > limit {
            break;
        }
        if !excerpt.is_empty() {
            excerpt.push(' ');
        }
        excerpt.push_str(token);
    }
    excerpt
}

fn private_token(token: &str) -> bool {
    let lower = token.to_ascii_lowercase();
    let token = lower.trim_matches(|ch: char| "!?.;:()[]{}<>\"'".contains(ch));
    let domain = token
        .trim_start_matches('/')
        .split(['/', '?', '#', ':'])
        .next()
        .and_then(|host| host.rsplit_once('.'));
    token.contains('@')
        || lower.contains("://")
        || [
            "http:",
            "https:",
            "mailto:",
            "cid:",
            "ftp:",
            "data:",
            "javascript:",
            "www.",
        ]
        .iter()
        .any(|prefix| lower.contains(prefix))
        || domain.is_some_and(|(name, suffix)| {
            !name.is_empty()
                && name.chars().any(char::is_alphabetic)
                && (2..=12).contains(&suffix.len())
                && suffix.bytes().all(|ch| ch.is_ascii_alphabetic())
        })
        || (token.chars().count() >= 6 && token.chars().all(char::is_numeric))
}

fn sensitive(value: &str) -> bool {
    if blocked_commercial(value) {
        return true;
    }
    let normalized = value
        .to_lowercase()
        .replace(|ch: char| !ch.is_alphanumeric(), " ");
    let normalized = normalized.split_whitespace().collect::<Vec<_>>().join(" ");
    if [
        "adgangs kode",
        "engangs kode",
        "verifikationskode",
        "sikkerhedskode",
        "kontonummer",
        "registreringsnummer",
        "bankkonto",
        "betalingskort",
        "kreditkort",
        "kortnummer",
        "cpr nummer",
        "einmalcode",
        "bestätigungscode",
        "sicherheitscode",
        "passwort",
        "kontonummer",
        "kreditkarte",
        "code de vérification",
        "code à usage unique",
        "mot de passe",
        "numéro de compte",
        "carte bancaire",
        "código de verificación",
        "código de seguridad",
        "contraseña",
        "cuenta bancaria",
        "tarjeta de crédito",
        "codice di verifica",
        "numero di conto",
        "código de segurança",
        "conta bancária",
        "cvv",
        "cvc",
    ]
    .iter()
    .any(|marker| normalized.contains(marker))
    {
        return true;
    }
    // Catch long account/card numbers with punctuation or spaces and compact IBAN-like tokens.
    value
        .split(|ch: char| !(ch.is_numeric() || matches!(ch, ' ' | '\t' | '-' | '\u{00a0}')))
        .any(|run| run.chars().filter(|ch| ch.is_numeric()).count() >= 13)
        || value
            .split(|ch: char| !ch.is_ascii_alphanumeric())
            .any(|token| {
                let bytes = token.as_bytes();
                (15..=34).contains(&bytes.len())
                    && bytes[..2].iter().all(u8::is_ascii_alphabetic)
                    && bytes[2..4].iter().all(u8::is_ascii_digit)
                    && bytes[4..].iter().filter(|ch| ch.is_ascii_digit()).count() >= 8
            })
}
