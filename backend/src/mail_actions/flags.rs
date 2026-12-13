use std::{
    collections::{BTreeMap, HashSet},
    fs::File,
};

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sqlx::{SqlitePool, types::Json};
use tokio::time::{Instant, timeout_at};

use crate::{
    api::{ApiError, Server},
    auth::{RequestSource, rate_limit_for},
    imap::{
        self,
        transport::{self, ImapSession},
    },
};

use super::{
    ACTION_BUDGET, bad,
    journal::{self, Plan, Source},
    protocol,
};

const INVALID_FLAG: &str = "Use Seen, Flagged, Answered or Draft with a leading backslash, or ordinary IMAP keywords. Use mail_label_change for Postroom labels.";
const CHANGED: &str = "The cached message or folder changed. Synchronize before changing flags.";
const UNCONFIRMED: &str = "The mail server did not confirm the flag change. Synchronize and review the message before retrying.";

/// Add or remove IMAP flags on a set of folder copies.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MailFlagsChange {
    /// Folder copies from mail_search.
    #[schemars(length(min = 1, max = 100))]
    placement_ids: Vec<i64>,
    /// Persistent system flags or ordinary IMAP keywords of at most 128 bytes.
    #[schemars(length(min = 1, max = 20))]
    flags: Vec<String>,
    /// Add the flags when true, remove them when false.
    add: bool,
}

impl MailFlagsChange {
    fn validate(mut self) -> Result<Self, ApiError> {
        if !(1..=100).contains(&self.placement_ids.len())
            || self.placement_ids.iter().any(|id| *id < 1)
        {
            return Err(bad("Select 1 to 100 valid messages."));
        }
        if !(1..=20).contains(&self.flags.len()) || self.flags.iter().any(|flag| !valid_flag(flag))
        {
            return Err(bad(INVALID_FLAG));
        }
        let mut ids = HashSet::new();
        self.placement_ids.retain(|id| ids.insert(*id));
        let mut flags = HashSet::new();
        self.flags
            .retain(|flag| flags.insert(flag.to_ascii_lowercase()));
        Ok(self)
    }
}

fn valid_flag(flag: &str) -> bool {
    if flag.starts_with('\\') {
        return matches!(
            protocol::canonical_flag(flag),
            "\\Seen" | "\\Flagged" | "\\Answered" | "\\Draft"
        );
    }
    (1..=128).contains(&flag.len())
        && !flag
            .get(..9)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("postroom-"))
        && flag.bytes().all(|byte| {
            byte.is_ascii_graphic()
                && !matches!(
                    byte,
                    b'(' | b')' | b'{' | b'}' | b'%' | b'*' | b'"' | b'\\' | b']'
                )
        })
}

/// The outcome of a flag change.
#[derive(Default, Serialize, JsonSchema)]
pub(crate) struct MailFlagsResult {
    /// Copies whose new flags the provider confirmed.
    changes: Vec<ConfirmedFlags>,
    /// Copies that were not changed or have an unconfirmed outcome.
    failures: Vec<FlagFailure>,
}

/// Confirmed flags of one copy.
#[derive(Serialize, JsonSchema)]
struct ConfirmedFlags {
    /// Placement ID.
    id: i64,
    /// The provider's confirmed flags, including unrelated flags that were preserved.
    flags: Vec<String>,
}

/// A copy without a confirmed flag change.
#[derive(Serialize, JsonSchema)]
struct FlagFailure {
    /// Placement ID.
    id: i64,
    /// Reason, written for the user.
    error: &'static str,
    /// Kind of failure.
    status: FlagFailureStatus,
}

/// `failed`: the copy was not changed. `uncertain`: the provider may have applied the change.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
enum FlagFailureStatus {
    Failed,
    Uncertain,
}

impl MailFlagsResult {
    fn fail(&mut self, id: i64, error: &'static str) {
        self.failures.push(FlagFailure {
            id,
            error,
            status: FlagFailureStatus::Failed,
        });
    }
}

pub(crate) async fn change(
    server: &Server,
    user: i64,
    source: RequestSource,
    input: MailFlagsChange,
) -> Result<MailFlagsResult, ApiError> {
    let input = input.validate()?;
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let db = &mailbox.db;
    rate_limit_for(
        &server.store,
        source,
        &format!("mail-actions-{user}"),
        180,
        60_000,
    )
    .await?;
    journal::expire(db).await.map_err(ApiError::internal)?;
    let mut tx = db
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(ApiError::internal)?;
    let managed: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM tags WHERE mirror_keyword COLLATE NOCASE
         IN (SELECT value FROM json_each(?)))",
    )
    .bind(Json(&input.flags))
    .fetch_one(&mut *tx)
    .await
    .map_err(ApiError::internal)?;
    if managed {
        return Err(bad(INVALID_FLAG));
    }
    let mut plans = Vec::new();
    let mut result = MailFlagsResult::default();
    for &id in &input.placement_ids {
        match journal::source(&mut tx, id)
            .await
            .map_err(ApiError::internal)?
        {
            Some(source)
                if journal::blocked(&mut tx, &source, false, false)
                    .await
                    .map_err(ApiError::internal)? =>
            {
                result.fail(id, CHANGED)
            }
            Some(source) => plans.push(Plan {
                source,
                target: None,
                review: None,
                transfer: None,
            }),
            None => result.fail(id, "The requested message was not found in your index."),
        }
    }
    if plans.is_empty() {
        return Ok(result);
    }
    let action = journal::insert_action(&mut tx, journal::Intent::Flags(&input), &plans, &[])
        .await
        .map_err(ApiError::internal)?;
    tx.commit().await.map_err(ApiError::internal)?;
    let mut groups = BTreeMap::<i64, Vec<Plan>>::new();
    for plan in plans {
        groups.entry(plan.source.service_id).or_default().push(plan);
    }
    let requested = input
        .flags
        .iter()
        .map(|flag| protocol::canonical_flag(flag))
        .collect::<Vec<_>>();
    let deadline = Instant::now() + ACTION_BUDGET;
    for group in groups.into_values() {
        change_account(
            server,
            user,
            db,
            group,
            (&requested, input.add, &action),
            deadline,
            &mut result,
        )
        .await;
    }
    for failure in &result.failures {
        journal::fail_item(db, &action, failure.id, failure.error)
            .await
            .map_err(ApiError::internal)?;
    }
    journal::finish(db, &action)
        .await
        .map_err(ApiError::internal)?;
    Ok(result)
}

async fn connect(
    server: &Server,
    user: i64,
    db: &SqlitePool,
    source: &Source,
) -> Result<(File, ImapSession), &'static str> {
    if !matches!(imap::active_user(&server.store, user).await, Ok(true)) {
        return Err("The Postroom account is not available.");
    }
    let guard = imap::wait_service_lock(
        &server.store,
        user,
        source.service_id,
        imap::INTERACTIVE_LOCK_WAIT,
    )
    .await
    .map_err(|_| "Could not lock the mail account.")?
    .ok_or("The mail account is busy. Try again shortly.")?;
    let service = imap::service(db, source.service_id)
        .await
        .ok()
        .flatten()
        .filter(|service| service.generation == source.generation)
        .ok_or(CHANGED)?;
    let password = service
        .password(&server.store, user)
        .map_err(|_| "Could not open the saved mail credentials.")?;
    let session = transport::login(&service.connection, &password)
        .await
        .map_err(|_| "Could not connect to the mail server.")?;
    Ok((guard, session))
}

async fn change_account(
    server: &Server,
    user: i64,
    db: &SqlitePool,
    group: Vec<Plan>,
    (requested, add, action): (&[&str], bool, &str),
    deadline: Instant,
    result: &mut MailFlagsResult,
) {
    let mut remaining = group.into_iter();
    let Some(first) = remaining.as_slice().first() else {
        return;
    };
    let connection = timeout_at(deadline, connect(server, user, db, &first.source))
        .await
        .unwrap_or(Err("The flag change reached its time limit."));
    let (_guard, mut session) = match connection {
        Ok(connection) => connection,
        Err(error) => {
            for plan in remaining {
                result.fail(plan.source.placement_id, error);
            }
            return;
        }
    };

    for plan in remaining.by_ref() {
        let id = plan.source.placement_id;
        if !matches!(imap::active_user(&server.store, user).await, Ok(true)) {
            result.fail(id, "The Postroom account is not available.");
            break;
        }
        match change_message(db, action, &plan, requested, add, &mut session, deadline).await {
            Outcome::Confirmed(flags) => result.changes.push(ConfirmedFlags { id, flags }),
            Outcome::Failed(error) => result.fail(id, error),
            Outcome::Stop(error) => {
                result.fail(id, error);
                break;
            }
            Outcome::Uncertain => {
                result.failures.push(FlagFailure {
                    id,
                    error: UNCONFIRMED,
                    status: FlagFailureStatus::Uncertain,
                });
                break;
            }
        }
    }
    for plan in remaining {
        result.fail(
            plan.source.placement_id,
            "The operation stopped before this message was changed.",
        );
    }
}

enum Outcome {
    Confirmed(Vec<String>),
    Failed(&'static str),
    Stop(&'static str),
    Uncertain,
}

async fn read_current(
    session: &mut ImapSession,
    source: &Source,
    requested: &[&str],
) -> Result<Vec<String>, Outcome> {
    let (validity, permitted) = protocol::select_flags(session, &source.wire_name, requested)
        .await
        .map_err(|_| Outcome::Stop("Could not open the source folder for changes."))?;
    if validity != source.uid_validity {
        return Err(Outcome::Failed(
            "The source folder changed. Synchronize before changing flags.",
        ));
    }
    if !permitted {
        return Err(Outcome::Failed(
            "The mail server does not allow one of the requested flags.",
        ));
    }
    protocol::flags(session, source.uid, source.uid_validity)
        .await
        .map_err(|_| Outcome::Stop("Could not verify the message on the mail server."))?
        .ok_or(Outcome::Failed(
            "The message was removed from the mail server.",
        ))
}

async fn change_message(
    db: &SqlitePool,
    action: &str,
    plan: &Plan,
    requested: &[&str],
    add: bool,
    session: &mut ImapSession,
    deadline: Instant,
) -> Outcome {
    let source = &plan.source;
    let before = match timeout_at(deadline, read_current(session, source, requested)).await {
        Ok(Ok(flags)) => flags,
        Ok(Err(outcome)) => return outcome,
        Err(_) => return Outcome::Stop("The flag change reached its time limit."),
    };
    let delta = requested
        .iter()
        .copied()
        .filter(|flag| before.iter().any(|value| value.eq_ignore_ascii_case(flag)) != add)
        .collect::<Vec<_>>();
    let original = source.place(before.clone());
    let flags = if delta.is_empty() {
        before
    } else {
        if Instant::now() >= deadline {
            return Outcome::Stop("The flag change reached its time limit.");
        }
        if !matches!(
            journal::mark_writing(db, action, plan, &original).await,
            Ok(true)
        ) {
            return Outcome::Failed(CHANGED);
        }
        match timeout_at(
            deadline,
            protocol::store_flags(session, source.uid, source.uid_validity, &delta, add, None),
        )
        .await
        {
            Ok(Ok(Some(flags))) => flags,
            Ok(Ok(None)) => {
                let error = "The mail server rejected the flag change.";
                if journal::reject_write(db, action, source.placement_id, error)
                    .await
                    .is_err()
                {
                    return Outcome::Uncertain;
                }
                return Outcome::Failed(error);
            }
            _ => return Outcome::Uncertain,
        }
    };
    match journal::save_change(
        db,
        action,
        plan,
        &original,
        &source.place(flags.clone()),
        !delta.is_empty(),
    )
    .await
    {
        Ok(true) => Outcome::Confirmed(flags),
        _ if delta.is_empty() => Outcome::Failed(CHANGED),
        _ => Outcome::Uncertain,
    }
}
