use schemars::JsonSchema;
use std::collections::HashMap;

use mail_parser::{HeaderName, Message, MessageParser};
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, SqlitePool};
use url::Host;

const OBSERVATION_TTL: i64 = 30 * 86_400_000;

/// Authentication method: `spf`, `dkim` or `dmarc`.
#[derive(Clone, Copy, PartialEq, Eq, Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
enum Method {
    Spf,
    Dkim,
    Dmarc,
}

/// One result from an Authentication-Results header.
#[derive(Clone, Serialize, JsonSchema)]
struct ResultClaim {
    /// Authentication method.
    method: Method,
    /// Result keyword in lower case, such as `pass` or `fail`.
    result: String,
    /// Domain the result applies to, or null.
    domain: Option<String>,
    /// True when the domain matches the From domain.
    aligned: bool,
}

/// The first Authentication-Results header of a message, as parsed.
#[derive(Default, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct Report {
    /// ID of the receiving server that wrote the header, or null when the header is missing or invalid.
    authserv_id: Option<String>,
    /// Recognized SPF, DKIM and DMARC results.
    results: Vec<ResultClaim>,
    #[serde(skip)]
    dmarc_claims: usize,
}

/// The sender check for one delivery.
#[derive(Default, Serialize, JsonSchema)]
pub(super) struct Verdict {
    /// Trusted reporter that wrote the results, or null when the check did not use them.
    reporter: Option<String>,
    /// Results from the trusted reporter.
    results: Vec<ResultClaim>,
    /// True when an aligned DKIM or DMARC pass exists and Postroom saw the delivery arrive.
    pub verified: bool,
}

/// Why the sender check did not pass, or why no reporter is active.
///
/// - `conflicting`: recent Inbox arrivals name more than one reporter, or disagree with the pin.
/// - `confirmation-required`: arrivals now name a reporter other than the accepted one.
/// - `different-reporter`: the message's header comes from a server other than the trusted reporter.
/// - `domain-failed`: the trusted results have no aligned DKIM or DMARC pass.
/// - `insufficient-domains`: recent arrivals come from fewer than five sender domains.
/// - `insufficient-mail`: there are fewer than five recent arrivals.
/// - `insufficient-reports`: recent arrivals do not agree on one reporter.
/// - `missing-report`: the message has no usable Authentication-Results header.
/// - `pin-expired`: the pinned reporter's 30 days have passed.
/// - `unavailable`: the mail account has no reporter status.
/// - `unknown-delivery`: Postroom did not see this delivery arrive in the Inbox.
#[derive(Clone, Copy, PartialEq, Eq, Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub(super) enum Notice {
    Conflicting,
    ConfirmationRequired,
    DifferentReporter,
    DomainFailed,
    InsufficientDomains,
    InsufficientMail,
    InsufficientReports,
    MissingReport,
    PinExpired,
    Unavailable,
    UnknownDelivery,
}

/// How the active reporter was chosen: `inbox-arrivals` when learned from recent Inbox mail,
/// `manual` when pinned.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
enum Source {
    InboxArrivals,
    Manual,
}

/// Agreement among observed messages on one authentication reporter.
#[derive(Default, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(rename = "ReporterEvidence")]
struct Evidence {
    /// Reporter that the evidence supports, or null when there is no clear majority.
    id: Option<String>,
    /// Messages observed.
    messages: usize,
    /// Distinct sender domains observed.
    domains: usize,
    /// Messages that name the leading reporter.
    supporting_messages: usize,
    /// Sender domains whose latest message names the leading reporter.
    supporting_domains: usize,
}

/// Which receiving server Postroom trusts for Authentication-Results headers in a mail account.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(rename = "ReporterStatus")]
pub(super) struct Status {
    /// Reporter that Postroom trusts now, or null.
    pub active_id: Option<String>,
    /// How the active reporter was chosen, or null when none is active.
    source: Option<Source>,
    /// Why no reporter is active, or null.
    reason: Option<Notice>,
    /// Evidence from up to 40 Inbox arrivals in the last 30 days.
    evidence: Evidence,
    /// Advisory evidence from up to 40 cached Inbox messages, present when history is on.
    history: Option<Evidence>,
    /// True when the advisory history check is on.
    include_history: bool,
    /// Pinned reporter ID, or null.
    pinned_id: Option<String>,
    /// Pin expiry in Unix milliseconds, or null.
    pin_expires_at: Option<i64>,
    /// Time of this check in Unix milliseconds.
    checked_at: i64,
}

/// A change to the reporter settings of a mail account.
#[derive(Deserialize, JsonSchema)]
#[serde(tag = "action", rename_all = "lowercase", deny_unknown_fields)]
pub(super) enum Change {
    /// Trust this reporter for 30 days.
    Pin {
        /// Reporter ID, as an Authentication-Results header names it.
        id: String,
    },
    /// Clear the accepted and pinned reporter.
    Reset,
    /// Turn the advisory history check on or off.
    History {
        /// True turns the history check on.
        enabled: bool,
    },
}

#[derive(FromRow)]
struct Observation {
    sender_address: Option<String>,
    reporter: Option<String>,
    observed_at: i64,
}

#[derive(Default, FromRow)]
struct State {
    generation: i64,
    accepted_id: Option<String>,
    pinned_id: Option<String>,
    pin_expires_at: Option<i64>,
    include_history: bool,
}

pub(super) fn domain(value: &str) -> Option<String> {
    if value.is_empty() || value.contains([':', '/', '\\', '%', '@', '[', ']', '?', '#']) {
        return None;
    }
    let Host::Domain(domain) = Host::parse(value.trim_end_matches('.')).ok()? else {
        return None;
    };
    (!domain.is_empty()
        && domain.len() <= 253
        && domain.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'-')
        }))
    .then_some(domain)
}

pub(super) fn normalize_address(value: &str) -> Option<String> {
    let (local, host) = value.trim().rsplit_once('@')?;
    if local.is_empty()
        || local.contains(['@', '<', '>', '"'])
        || local.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return None;
    }
    let normalized = format!("{local}@{}", domain(host)?);
    (normalized.len() <= 254).then_some(normalized)
}

pub(super) fn sender(message: &Message<'_>) -> Option<String> {
    // Exactly one From field holding exactly one mailbox and no group.
    let mut fields = message.headers().all(HeaderName::From);
    let value = fields.next()?.value();
    if fields.next().is_some() {
        return None;
    }
    let list = value.as_address()?;
    if list.has_groups() {
        return None;
    }
    let mut mailboxes = list.mailboxes();
    let address = mailboxes.next()?;
    if mailboxes.next().is_some() {
        return None;
    }
    normalize_address(address.address()?)
}

pub(super) fn reporter_id(value: &str) -> Option<String> {
    let value = value.trim().to_ascii_lowercase();
    if value.is_empty() || value.len() > 255 || value.chars().any(char::is_control) {
        return None;
    }
    Some(value)
}

// Authentication-Results comments behave as whitespace. Respect quoted values
// and reject malformed input instead of looking at a lower, sender-supplied field.
fn clauses(value: &str) -> Option<Vec<String>> {
    let mut out = vec![String::new()];
    let mut depth = 0usize;
    let mut quoted = false;
    let mut chars = value.chars();
    while let Some(c) = chars.next() {
        let current = out.last_mut()?;
        if c == '\\' && (depth > 0 || quoted) {
            let next = chars.next()?;
            if quoted {
                current.push(c);
                current.push(next);
            }
        } else if depth > 0 {
            match c {
                '(' => depth += 1,
                ')' => depth -= 1,
                _ => {}
            }
        } else if c == '"' {
            quoted = !quoted;
            current.push(c);
        } else if c == '(' && !quoted {
            depth = 1;
            current.push(' ');
        } else if c == ')' && !quoted {
            return None;
        } else if c == ';' && !quoted {
            out.push(String::new());
        } else if c.is_control() && !matches!(c, '\t' | '\r' | '\n') {
            return None;
        } else {
            current.push(c);
        }
    }
    (!quoted && depth == 0).then_some(out)
}

fn authserv_id(value: &str) -> Option<String> {
    let value = value.trim();
    let (id, version) = if let Some(value) = value.strip_prefix('"') {
        let mut id = String::new();
        let mut chars = value.char_indices();
        let version = loop {
            match chars.next()? {
                (_, '\\') => id.push(chars.next()?.1),
                (index, '"') => break value.get(index + 1..)?,
                (_, c) => id.push(c),
            }
        };
        (id, version)
    } else {
        let end = value.find(char::is_whitespace).unwrap_or(value.len());
        let id = value.get(..end)?;
        if id.contains([
            '(', ')', '<', '>', '@', ',', ';', ':', '\\', '"', '/', '[', ']', '?', '=',
        ]) {
            return None;
        }
        (id.to_owned(), value.get(end..)?)
    };
    if !version.is_empty()
        && (!version.starts_with(char::is_whitespace)
            || !version.trim().bytes().all(|c| c.is_ascii_digit()))
    {
        return None;
    }
    reporter_id(&id)
}

fn authentication_claim(clause: &str, from_domain: Option<&str>) -> Option<ResultClaim> {
    let clause = clause.trim();
    let end = clause.find(char::is_whitespace).unwrap_or(clause.len());
    let (method, result) = clause[..end].split_once('=')?;
    let method = match method.split_once('/') {
        Some((method, version))
            if !version.is_empty() && version.bytes().all(|c| c.is_ascii_digit()) =>
        {
            method
        }
        Some(_) => return None,
        None => method,
    };
    let method = match method.to_ascii_lowercase().as_str() {
        "spf" => Method::Spf,
        "dkim" => Method::Dkim,
        "dmarc" => Method::Dmarc,
        _ => return None,
    };
    if result.is_empty() || !result.bytes().all(|c| c.is_ascii_alphabetic()) {
        return None;
    }
    let rest = &clause[end..];
    let mut terms = Vec::new();
    let mut start = 0;
    let mut quoted = false;
    let mut escaped = false;
    for (at, c) in rest.char_indices() {
        if escaped {
            escaped = false;
        } else if c == '\\' && quoted {
            escaped = true;
        } else if c == '"' {
            quoted = !quoted;
        } else if c.is_whitespace() && !quoted {
            terms.push(&rest[start..at]);
            start = at + c.len_utf8();
        }
    }
    terms.push(&rest[start..]);
    let mut properties = HashMap::new();
    for (name, value) in terms.into_iter().filter_map(|term| term.split_once('=')) {
        if properties
            .insert(name.to_ascii_lowercase(), value)
            .is_some()
        {
            return None;
        }
    }
    let identity = match method {
        Method::Dkim => properties.get("header.d"),
        Method::Dmarc => properties.get("header.from"),
        Method::Spf => properties
            .get("smtp.mailfrom")
            .or_else(|| properties.get("smtp.helo")),
    };
    let domain = identity.and_then(|value| {
        let value = value
            .strip_prefix('"')
            .and_then(|s| s.strip_suffix('"'))
            .unwrap_or(value);
        domain(value.rsplit_once('@').map_or(value, |(_, domain)| domain))
    });
    let aligned = from_domain.is_some()
        && (domain.as_deref() == from_domain || (method == Method::Dmarc && identity.is_none()));
    Some(ResultClaim {
        method,
        result: result.to_ascii_lowercase(),
        domain,
        aligned,
    })
}

pub(super) fn report(raw: &[u8], message: &Message<'_>, sender: Option<&str>) -> Report {
    let Some(header) = message.headers().iter().find(|header| {
        header
            .raw_name()
            .eq_ignore_ascii_case("Authentication-Results")
    }) else {
        return Report::default();
    };
    let start = header.offset_start() as usize;
    let end = header.offset_end() as usize;
    if end.saturating_sub(start) > 16 * 1024 {
        return Report::default();
    }
    let parsed = || {
        let raw = str::from_utf8(raw.get(start..end)?).ok()?;
        let clauses = clauses(raw)?;
        let (reporter, claims) = clauses.split_first()?;
        if claims.is_empty() {
            return None;
        }
        let authserv_id = authserv_id(reporter)?;
        let from_domain =
            sender.and_then(|sender| sender.rsplit_once('@').map(|(_, domain)| domain));
        Some(Report {
            authserv_id: Some(authserv_id),
            results: claims
                .iter()
                .filter_map(|claim| authentication_claim(claim, from_domain))
                .collect(),
            dmarc_claims: claims
                .iter()
                .filter(|claim| {
                    claim
                        .trim()
                        .split(['=', '/', ' ', '\t'])
                        .next()
                        .is_some_and(|method| method.eq_ignore_ascii_case("dmarc"))
                })
                .count(),
        })
    };
    parsed().unwrap_or_default()
}

fn consensus(rows: &[Observation]) -> (Evidence, Option<Notice>) {
    let mut reports = HashMap::new();
    let mut domains = HashMap::new();
    for vote in rows {
        if let Some(reporter) = &vote.reporter {
            *reports.entry(reporter).or_insert(0) += 1;
        }
        if let Some((_, domain)) = vote
            .sender_address
            .as_deref()
            .and_then(|sender| sender.rsplit_once('@'))
        {
            domains.entry(domain).or_insert(vote.reporter.as_ref());
        }
    }
    let candidate = reports.iter().max_by_key(|(id, count)| (*count, *id));
    let count = candidate.map_or(0, |(_, count)| *count);
    let support = candidate.map_or(0, |(id, _)| {
        domains.values().filter(|vote| **vote == Some(*id)).count()
    });
    let id = (count * 4 >= rows.len() * 3 && support >= 5 && support * 4 >= domains.len() * 3)
        .then(|| candidate.map(|(id, _)| (*id).clone()))
        .flatten();
    let reason = if id.is_some() {
        None
    } else if reports.len() > 1 {
        Some(Notice::Conflicting)
    } else if rows.len() < 5 {
        Some(Notice::InsufficientMail)
    } else if domains.len() < 5 {
        Some(Notice::InsufficientDomains)
    } else {
        Some(Notice::InsufficientReports)
    };
    (
        Evidence {
            id,
            messages: rows.len(),
            domains: domains.len(),
            supporting_messages: count,
            supporting_domains: support,
        },
        reason,
    )
}

/// A delivery's sender address and the receiving-server ID its report names, read from its headers.
pub(super) fn delivery_evidence(raw: &[u8]) -> (Option<String>, Option<String>) {
    let Some(parsed) = MessageParser::default().parse_headers(raw) else {
        return (None, None);
    };
    let sender_address = sender(&parsed);
    let reporter = report(raw, &parsed, sender_address.as_deref()).authserv_id;
    (sender_address, reporter)
}

async fn history(db: &SqlitePool, service: i64) -> sqlx::Result<Evidence> {
    // History is advisory. Extract only bounded cached headers and let each
    // sender domain supply at most one domain vote, as it does for arrivals.
    let rows: Vec<Vec<u8>> = sqlx::query_scalar(
        "SELECT substr(s.raw,1,65536) FROM message_sources s
         JOIN placements p ON p.message_id=s.message_id
         JOIN folders f ON f.id=p.folder_id AND f.uid_validity=p.uid_validity
         WHERE f.account_id=? AND f.role='inbox' AND f.selectable=1
         GROUP BY s.message_id ORDER BY max(p.id) DESC LIMIT 40",
    )
    .bind(service)
    .fetch_all(db)
    .await?;
    let observations: Vec<_> = rows
        .iter()
        .filter_map(|raw| {
            let parsed = MessageParser::default().parse_headers(raw)?;
            let sender_address = sender(&parsed);
            let reporter = report(raw, &parsed, sender_address.as_deref()).authserv_id;
            Some(Observation {
                sender_address,
                reporter,
                observed_at: 0,
            })
        })
        .collect();
    Ok(consensus(&observations).0)
}

pub(super) async fn status(
    db: &SqlitePool,
    service: i64,
    now: i64,
    load_history: bool,
) -> sqlx::Result<Option<Status>> {
    let settings = sqlx::query_as::<_, State>(
        "SELECT generation,reporter_accepted AS accepted_id,reporter_pinned AS pinned_id,
                reporter_pin_expires_at AS pin_expires_at,reporter_history AS include_history
         FROM accounts WHERE type='mail' AND id=?",
    )
    .bind(service)
    .fetch_optional(db)
    .await?;
    let Some(settings) = settings else {
        return Ok(None);
    };
    let generation = settings.generation;
    let rows = sqlx::query_as::<_, Observation>(
        "WITH ranked AS (
           SELECT sender AS sender_address,reporter,observed_at,digest,row_number() OVER (
             PARTITION BY substr(sender,instr(sender,'@')+1)
             ORDER BY observed_at DESC,digest
           ) AS domain_rank
           FROM reporter_observations
           WHERE account_id=? AND generation=? AND observed_at>? AND observed_at<=? AND NOT imported
         )
         SELECT sender_address,reporter,observed_at FROM ranked
         WHERE sender_address IS NULL OR domain_rank<=8
         ORDER BY observed_at DESC,digest LIMIT 40",
    )
    .bind(service)
    .bind(generation)
    .bind(now - OBSERVATION_TTL)
    .bind(now)
    .fetch_all(db)
    .await?;
    let (evidence, reason) = consensus(&rows);
    let (active_id, source, reason) =
        if let (Some(pin), Some(expiry)) = (&settings.pinned_id, settings.pin_expires_at) {
            let fresh: Vec<_> = rows
                .into_iter()
                .filter(|row| row.observed_at > expiry - OBSERVATION_TTL)
                .collect();
            let (evidence, reason) = consensus(&fresh);
            if expiry <= now {
                (None, None, Some(Notice::PinExpired))
            } else if reason == Some(Notice::Conflicting)
                || evidence.id.as_ref().is_some_and(|id| id != pin)
            {
                (None, None, Some(Notice::Conflicting))
            } else {
                (Some(pin.clone()), Some(Source::Manual), None)
            }
        } else if let Some(candidate) = &evidence.id {
            if settings.accepted_id.as_ref() == Some(candidate) {
                (Some(candidate.clone()), Some(Source::InboxArrivals), None)
            } else if settings
                .accepted_id
                .as_ref()
                .is_some_and(|accepted| accepted != candidate)
            {
                (None, None, Some(Notice::ConfirmationRequired))
            } else {
                // Accepting the first reporter is a settings change, so it publishes the same
                // live event as the reporter settings route.
                let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
                let accepted: Option<String> = sqlx::query_scalar(
                "UPDATE accounts SET reporter_accepted=? WHERE id=? AND generation=? AND type='mail'
                  AND reporter_pinned IS NULL AND (reporter_accepted IS NULL OR reporter_accepted=?)
                 RETURNING reporter_accepted",
            )
            .bind(candidate)
            .bind(service)
            .bind(generation)
            .bind(candidate)
            .fetch_optional(&mut *tx)
            .await?;
                if accepted.is_some() {
                    crate::live::publish(&mut *tx, crate::live::Topic::Settings).await?;
                }
                tx.commit().await?;
                if accepted.as_ref() == Some(candidate) {
                    (accepted, Some(Source::InboxArrivals), None)
                } else {
                    (None, None, Some(Notice::ConfirmationRequired))
                }
            }
        } else {
            (None, None, reason)
        };
    let include_history = settings.include_history;
    Ok(Some(Status {
        active_id,
        source,
        reason,
        evidence,
        history: if include_history && load_history {
            Some(history(db, service).await?)
        } else {
            None
        },
        include_history,
        pinned_id: settings.pinned_id,
        pin_expires_at: settings.pin_expires_at,
        checked_at: now,
    }))
}

pub(super) async fn set(
    db: &SqlitePool,
    service: i64,
    change: Change,
    now: i64,
) -> sqlx::Result<()> {
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    let result = match change {
        Change::Pin { id } => {
            sqlx::query(
                "UPDATE accounts SET reporter_accepted=?,reporter_pinned=?,reporter_pin_expires_at=?
                 WHERE id=? AND type='mail'",
            )
            .bind(&id)
            .bind(&id)
            .bind(now + OBSERVATION_TTL)
            .bind(service)
            .execute(&mut *tx).await?
        }
        Change::Reset => {
            sqlx::query(
                "UPDATE accounts SET reporter_accepted=NULL,reporter_pinned=NULL,reporter_pin_expires_at=NULL
                 WHERE id=? AND type='mail'",
            )
            .bind(service)
            .execute(&mut *tx).await?
        }
        Change::History { enabled } => {
            sqlx::query("UPDATE accounts SET reporter_history=? WHERE id=? AND type='mail'")
                .bind(enabled)
                .bind(service)
                .execute(&mut *tx).await?
        }
    };
    if result.rows_affected() > 0 {
        crate::live::publish(&mut *tx, crate::live::Topic::Settings).await?;
    }
    tx.commit().await
}

pub(super) async fn known_delivery(
    db: &SqlitePool,
    service: i64,
    generation: i64,
    digest: &str,
    now: i64,
) -> sqlx::Result<bool> {
    sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM reporter_observations o JOIN accounts a ON a.id=o.account_id
         WHERE a.id=? AND a.generation=? AND o.generation=a.generation
           AND o.digest=? AND o.observed_at>? AND o.observed_at<=? AND NOT o.imported)",
    )
    .bind(service)
    .bind(generation)
    .bind(digest)
    .bind(now - OBSERVATION_TTL)
    .bind(now)
    .fetch_one(db)
    .await
}

pub(super) fn evaluate(
    report: &Report,
    status: Option<&Status>,
    known: bool,
) -> (Verdict, Option<Notice>) {
    let Some(id) = &report.authserv_id else {
        return (Verdict::default(), Some(Notice::MissingReport));
    };
    let Some(status) = status else {
        return (Verdict::default(), Some(Notice::Unavailable));
    };
    if let Some(reason) = status.reason {
        return (Verdict::default(), Some(reason));
    }
    if status.active_id.as_ref() != Some(id) {
        return (Verdict::default(), Some(Notice::DifferentReporter));
    }
    let aligned = report.dmarc_claims <= 1
        && report.results.iter().any(|claim| {
            claim.result == "pass"
                && claim.aligned
                && matches!(claim.method, Method::Dmarc | Method::Dkim)
        });
    let notice = if !aligned {
        Some(Notice::DomainFailed)
    } else if !known {
        Some(Notice::UnknownDelivery)
    } else {
        None
    };
    (
        Verdict {
            reporter: Some(id.clone()),
            results: report.results.clone(),
            verified: aligned && known,
        },
        notice,
    )
}
