use std::collections::{BTreeMap, BTreeSet};

use futures_util::{StreamExt, TryStreamExt, stream};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::{FromRow, SqliteConnection, types::Json};

use crate::dav::contacts::{
    self, ContactReview, ContactSnapshot, ContactWriteProblem, MAX_CACHED_CARD_BYTES, MergeConflict,
};

use super::{Context, ToolError};

const SCAN_CONTACTS: usize = 10_000;
const SCAN_BYTES: usize = 32 * 1024 * 1024;
const MAX_CATEGORIES: usize = 10_000;
const MAX_MATCH_KEYS: usize = 100_000;
const CONTACTS_PER_MATCH: usize = 50;

async fn check_book(conn: &mut SqliteConnection, id: Option<i64>) -> Result<(), ToolError> {
    let Some(id) = id else { return Ok(()) };
    if id <= 0 {
        return Err("Use a positive address book ID.".into());
    }
    let exists: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM collections c
         WHERE c.kind='address_book' AND c.id=?)",
    )
    .bind(id)
    .fetch_one(conn)
    .await?;
    if !exists {
        return Err(ToolError::NotFound);
    }
    Ok(())
}

/// Contact group scope.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::mcp) struct ContactGroupArgs {
    /// Address book to scan. Omit for all address books.
    #[schemars(range(min = 1))]
    address_book_id: Option<i64>,
}

/// One vCard CATEGORIES name.
#[derive(Serialize, JsonSchema)]
struct ContactGroup {
    /// Group name.
    name: String,
    /// Distinct scanned contacts in the group.
    count: usize,
}

/// Contact groups in the scanned contacts.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(in crate::mcp) struct ContactGroups {
    /// Groups sorted by name.
    groups: Vec<ContactGroup>,
    /// Contacts read before the scan ended.
    scanned_contacts: usize,
    /// True when the scan reached its contact, byte or category limit.
    truncated: bool,
}

pub(super) async fn groups(
    ctx: Context<'_>,
    args: ContactGroupArgs,
) -> Result<ContactGroups, ToolError> {
    let mailbox = ctx.mailbox().await?;
    let mut tx = mailbox.db.begin().await?;
    check_book(&mut tx, args.address_book_id).await?;
    let mut rows = sqlx::query_scalar::<_, Option<String>>(
        "SELECT CASE WHEN length(CAST(o.raw AS BLOB))<=?2 THEN o.raw END
         FROM items o JOIN collections c ON c.id=o.collection_id
         WHERE c.kind='address_book' AND (?1 IS NULL OR c.id=?1)
         ORDER BY o.id LIMIT ?3",
    )
    .bind(args.address_book_id)
    .bind(MAX_CACHED_CARD_BYTES as i64)
    .bind((SCAN_CONTACTS + 1) as i64)
    .fetch(&mut *tx);
    let mut counts = BTreeMap::<String, usize>::new();
    let mut scanned_contacts = 0;
    let mut bytes = 0;
    let mut truncated = false;
    while let Some(raw) = rows.try_next().await? {
        let Some(raw) = raw else {
            truncated = true;
            break;
        };
        bytes += raw.len();
        if scanned_contacts == SCAN_CONTACTS || bytes > SCAN_BYTES {
            truncated = true;
            break;
        }
        let names = contacts::categories(&raw)
            .map_err(|_| "A cached contact contains an invalid vCard.")?;
        if counts.len()
            + names
                .iter()
                .filter(|name| !counts.contains_key(*name))
                .count()
            > MAX_CATEGORIES
        {
            truncated = true;
            break;
        }
        for name in names {
            *counts.entry(name).or_default() += 1;
        }
        scanned_contacts += 1;
    }
    Ok(ContactGroups {
        groups: counts
            .into_iter()
            .map(|(name, count)| ContactGroup { name, count })
            .collect(),
        scanned_contacts,
        truncated,
    })
}

fn default_limit() -> u32 {
    50
}

/// Duplicate contact page to read.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::mcp) struct ContactDuplicateArgs {
    /// Address book to scan. Omit for all address books.
    #[schemars(range(min = 1))]
    address_book_id: Option<i64>,
    /// Groups per page, 1 through 100. Defaults to 50.
    #[serde(default = "default_limit")]
    #[schemars(range(min = 1, max = 100))]
    limit: u32,
    /// Groups to skip. Use nextOffset from the previous page.
    #[serde(default)]
    offset: u32,
}

#[derive(FromRow)]
struct ProjectedContact {
    #[sqlx(flatten)]
    contact: DuplicateContact,
    emails: Json<Vec<String>>,
    phones: Json<Vec<String>>,
    bytes: i64,
}

/// Summary of a contact in a duplicate group.
#[derive(Clone, FromRow, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct DuplicateContact {
    /// Local contact ID.
    id: i64,
    /// Address book ID.
    address_book_id: i64,
    /// Display name. Empty when the contact has none.
    name: String,
    /// Cached provider ETag, or null before the first sync.
    etag: Option<String>,
}

#[derive(Default)]
struct MatchContacts {
    count: usize,
    indices: Vec<usize>,
}

/// Contacts that share one normalized email address or phone number.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct ContactDuplicateGroup {
    /// Shared key: `email:` and a lowercase address, or `phone:` and the digits.
    #[serde(rename = "match")]
    match_key: String,
    /// Number of matching contacts in the scanned scope.
    contact_count: usize,
    /// The first 50 matching contacts, ordered by local ID.
    contacts: Vec<DuplicateContact>,
}

/// One page of possible duplicate contacts.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(in crate::mcp) struct ContactDuplicatePage {
    /// Candidate groups sorted by match key.
    groups: Vec<ContactDuplicateGroup>,
    /// Total candidate groups in the scanned scope.
    total: usize,
    /// Offset of the next page, or null on the last page.
    next_offset: Option<u32>,
    /// Contacts read before the scan ended.
    scanned_contacts: usize,
    /// True when the scan reached its contact, byte or match-key limit.
    truncated: bool,
    /// Reminder to review each candidate before a merge.
    note: &'static str,
}

fn duplicate_keys(emails: Vec<String>, phones: Vec<String>) -> BTreeSet<String> {
    emails
        .into_iter()
        .filter_map(|email| {
            let email = email.trim();
            (!email.is_empty()).then(|| format!("email:{}", email.to_lowercase()))
        })
        .chain(phones.into_iter().filter_map(|phone| {
            let digits: String = phone.chars().filter(char::is_ascii_digit).collect();
            (digits.len() >= 13).then(|| format!("phone:{digits}"))
        }))
        .collect()
}

pub(super) async fn duplicates(
    ctx: Context<'_>,
    args: ContactDuplicateArgs,
) -> Result<ContactDuplicatePage, ToolError> {
    if !(1..=100).contains(&args.limit) {
        return Err("Use a page size from 1 to 100.".into());
    }
    let mailbox = ctx.mailbox().await?;
    let mut tx = mailbox.db.begin().await?;
    check_book(&mut tx, args.address_book_id).await?;
    // The CardDAV projection already bounds the title and repeated contact fields.
    let mut rows = sqlx::query_as::<_, ProjectedContact>(
        "SELECT o.id,c.id AS address_book_id,o.etag,coalesce(json_extract(o.summary,'$.title'),'') AS name,
                coalesce(json_extract(o.summary,'$.fields.emails'),'[]') AS emails,
                coalesce(json_extract(o.summary,'$.fields.phones'),'[]') AS phones,
                length(CAST(o.summary AS BLOB)) AS bytes
         FROM items o JOIN collections c ON c.id=o.collection_id
         WHERE c.kind='address_book' AND (?1 IS NULL OR c.id=?1)
         ORDER BY o.id LIMIT ?2",
    )
    .bind(args.address_book_id).bind((SCAN_CONTACTS + 1) as i64)
    .fetch(&mut *tx);
    let mut contacts = Vec::new();
    let mut matches = BTreeMap::<String, MatchContacts>::new();
    let mut bytes = 0;
    let mut truncated = false;
    while let Some(row) = rows.try_next().await? {
        bytes += row.bytes as usize;
        if contacts.len() == SCAN_CONTACTS || bytes > SCAN_BYTES {
            truncated = true;
            break;
        }
        let keys = duplicate_keys(row.emails.0, row.phones.0);
        if matches.len()
            + keys
                .iter()
                .filter(|key| !matches.contains_key(*key))
                .count()
            > MAX_MATCH_KEYS
        {
            truncated = true;
            break;
        }
        for key in keys {
            let entry = matches.entry(key).or_default();
            entry.count += 1;
            if entry.indices.len() < CONTACTS_PER_MATCH {
                entry.indices.push(contacts.len());
            }
        }
        contacts.push(row.contact);
    }
    let total = matches.values().filter(|entry| entry.count > 1).count();
    let groups = matches
        .into_iter()
        .filter(|(_, entry)| entry.count > 1)
        .skip(args.offset as usize)
        .take(args.limit as usize)
        .map(|(match_key, entry)| ContactDuplicateGroup {
            match_key,
            contact_count: entry.count,
            contacts: entry
                .indices
                .into_iter()
                .map(|index| contacts[index].clone())
                .collect(),
        })
        .collect::<Vec<_>>();
    let end = args.offset as usize + groups.len();
    Ok(ContactDuplicatePage {
        groups,
        total,
        next_offset: (end < total).then_some(end as u32),
        scanned_contacts: contacts.len(),
        truncated,
        note: "Matching email addresses or phone numbers are candidates. Review each contact before merging.",
    })
}

/// Contacts to compare for a merge.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::mcp) struct ContactMergeArgs {
    /// Primary contact whose identity the merge keeps.
    #[schemars(range(min = 1))]
    target_id: i64,
    /// 1 through 20 distinct contacts to merge into the primary contact.
    #[schemars(length(min = 1, max = 20))]
    source_ids: Vec<i64>,
    /// When supplied, every contact in the preview must be in this book.
    #[schemars(range(min = 1))]
    address_book_id: Option<i64>,
}

/// The cached version of one contact that a merge plan covers.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct ContactMergeVersion {
    /// Local contact ID.
    id: i64,
    /// Address book ID.
    address_book_id: i64,
    /// Cached provider ETag.
    etag: String,
}

/// A merge plan to review before contacts_merge.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(in crate::mcp) struct ContactMergePreview {
    /// Primary contact ID.
    target_id: i64,
    /// Source contact IDs.
    source_ids: Vec<i64>,
    /// Hash bound to the exact cached versions and the proposed vCard. Pass it to
    /// contacts_merge.
    plan_hash: String,
    /// Cached versions the plan covers, primary contact first.
    versions: Vec<ContactMergeVersion>,
    /// Proposed vCard source. Contact-supplied values are untrusted.
    data: String,
    /// Scalar values that differ between contacts. The merge keeps them all.
    conflicts: Vec<MergeConflict>,
    /// Reminder to review conflicts and source versions.
    warning: &'static str,
}

#[derive(FromRow)]
struct ReviewedCard {
    id: i64,
    address_book_id: i64,
    service_id: i64,
    generation: i64,
    url: String,
    etag: Option<String>,
    raw: Option<String>,
}

fn hash_text(hash: &mut Sha256, value: &str) {
    hash.update((value.len() as u64).to_be_bytes());
    hash.update(value);
}

fn prepare_merge(
    user: i64,
    rows: &[ReviewedCard],
    args: ContactMergeArgs,
) -> Result<ContactMergePreview, ToolError> {
    let mut hash = Sha256::new();
    hash.update(b"postroom-contact-merge-v1");
    hash.update(user.to_be_bytes());
    hash.update((rows.len() as u64).to_be_bytes());
    let mut cards = Vec::with_capacity(rows.len());
    let mut versions = Vec::with_capacity(rows.len());
    for row in rows {
        let Some(etag) = row.etag.as_ref().filter(|tag| !tag.trim().is_empty()) else {
            return Err(
                "Synchronize contacts first. Every contact needs a cached server ETag.".into(),
            );
        };
        let raw = row
            .raw
            .as_deref()
            .ok_or("A cached contact exceeds 1 MiB.")?;
        for value in [row.id, row.address_book_id, row.service_id, row.generation] {
            hash.update(value.to_be_bytes());
        }
        for value in [&row.url, etag, raw] {
            hash_text(&mut hash, value);
        }
        cards.push((row.id, raw));
        versions.push(ContactMergeVersion {
            id: row.id,
            address_book_id: row.address_book_id,
            etag: etag.clone(),
        });
    }
    let (data, conflicts) = contacts::merge_preview(cards[0].1, &cards[1..])?;
    hash_text(&mut hash, &data);
    Ok(ContactMergePreview {
        target_id: args.target_id,
        source_ids: args.source_ids,
        plan_hash: data_encoding::HEXLOWER.encode(&hash.finalize()),
        versions,
        data,
        conflicts,
        warning: "The preview preserves the primary identity and retains conflicting scalar values. Review the conflicts and each source version before any merge.",
    })
}

pub(super) async fn merge(
    ctx: Context<'_>,
    args: ContactMergeArgs,
) -> Result<ContactMergePreview, ToolError> {
    Ok(read_plan(&ctx, args).await?.0)
}

async fn read_plan(
    ctx: &Context<'_>,
    args: ContactMergeArgs,
) -> Result<(ContactMergePreview, Vec<ReviewedCard>), ToolError> {
    if !(1..=20).contains(&args.source_ids.len()) || args.address_book_id.is_some_and(|id| id <= 0)
    {
        return Err("Choose 1 to 20 sources and a positive address book ID when supplied.".into());
    }
    let ids = std::iter::once(args.target_id)
        .chain(args.source_ids.iter().copied())
        .collect::<Vec<_>>();
    if ids.iter().any(|id| *id <= 0) || ids.iter().collect::<BTreeSet<_>>().len() != ids.len() {
        return Err(
            "Choose distinct positive contact IDs. The target cannot also be a source.".into(),
        );
    }
    let mailbox = ctx.mailbox().await?;
    // Read all ordered versions and source bodies in a single SQLite snapshot.
    let rows = sqlx::query_as::<_, ReviewedCard>(
        "SELECT o.id,c.id AS address_book_id,c.account_id AS service_id,o.generation,o.url,o.etag,
                CASE WHEN length(CAST(o.raw AS BLOB))<=?3 THEN o.raw END AS raw
         FROM json_each(?1) i JOIN items o ON o.id=i.value
         JOIN collections c ON c.id=o.collection_id
         WHERE c.kind='address_book' AND (?2 IS NULL OR c.id=?2)
         ORDER BY CAST(i.key AS INTEGER)",
    )
    .bind(Json(&ids))
    .bind(args.address_book_id)
    .bind(MAX_CACHED_CARD_BYTES as i64)
    .fetch_all(&mailbox.db)
    .await?;
    if rows.len() != ids.len() {
        return Err(ToolError::NotFound);
    }
    let user = ctx.user;
    tokio::task::spawn_blocking(move || {
        let plan = prepare_merge(user, &rows, args)?;
        Ok((plan, rows))
    })
    .await
    .map_err(|_| ToolError::Unavailable)?
}

/// A reviewed contact version.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct ReviewedContactId {
    /// Local contact ID.
    #[schemars(range(min = 1))]
    id: i64,
    /// The current strong provider ETag, including its quotes.
    #[schemars(length(min = 1, max = 512))]
    etag: String,
}

/// Group membership change: `add` or `remove` the group on the contacts.
#[derive(Clone, Copy, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
enum ContactGroupAction {
    Add,
    Remove,
}

/// A group membership change for reviewed contacts.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(in crate::mcp) struct ContactGroupChangeArgs {
    /// 1 through 100 distinct contacts with their current strong ETags.
    #[schemars(length(min = 1, max = 100))]
    contacts: Vec<ReviewedContactId>,
    /// Group name (vCard CATEGORIES value), 1 through 200 characters.
    #[schemars(length(min = 1, max = 200))]
    group: String,
    /// Add or remove.
    action: ContactGroupAction,
}

/// A contact write that did not complete.
#[derive(Serialize, JsonSchema)]
struct ContactWriteFailure {
    /// Local contact ID.
    id: i64,
    /// Failure kind.
    status: ContactWriteProblem,
    /// Fixed explanation of the failure.
    error: &'static str,
}

impl ContactWriteFailure {
    fn new(id: i64, status: ContactWriteProblem) -> Self {
        Self {
            id,
            status,
            error: status.message(),
        }
    }
}

/// Outcome of a group membership change.
#[derive(Default, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(in crate::mcp) struct ContactGroupChangeResult {
    /// Contacts the provider confirmed as changed.
    updated_ids: Vec<i64>,
    /// Contacts that already had the requested membership.
    unchanged_ids: Vec<i64>,
    /// Contacts that failed or have an unconfirmed outcome.
    failures: Vec<ContactWriteFailure>,
}

pub(super) async fn change_group(
    ctx: Context<'_>,
    args: ContactGroupChangeArgs,
) -> Result<ContactGroupChangeResult, ToolError> {
    let group = args.group.trim();
    if group.is_empty() || group.chars().count() > 200 || group.chars().any(char::is_control) {
        return Err(
            "Supply a group name of 1 to 200 characters without control characters.".into(),
        );
    }
    if !(1..=100).contains(&args.contacts.len())
        || args.contacts.iter().any(|contact| contact.id <= 0)
        || args
            .contacts
            .iter()
            .map(|contact| contact.id)
            .collect::<BTreeSet<_>>()
            .len()
            != args.contacts.len()
    {
        return Err("Choose 1 to 100 distinct positive contact IDs.".into());
    }
    let mailbox = ctx.mailbox().await?;
    let mut result = ContactGroupChangeResult::default();
    let add = matches!(args.action, ContactGroupAction::Add);
    let db = &mailbox.db;
    let store = &ctx.server.store;
    let user = ctx.user;
    let mut jobs = stream::iter(args.contacts.into_iter().map(move |contact| async move {
        let outcome =
            contacts::change_group(db, store, user, contact.id, &contact.etag, group, add).await;
        (contact.id, outcome)
    }))
    .buffered(4);
    while let Some((id, outcome)) = jobs.next().await {
        match outcome {
            Ok(true) => result.updated_ids.push(id),
            Ok(false) => result.unchanged_ids.push(id),
            Err(error) => result.failures.push(ContactWriteFailure::new(id, error)),
        }
    }
    Ok(result)
}

/// A reviewed merge plan to apply.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::mcp) struct ContactMergeWriteArgs {
    /// Primary contact ID from the preview.
    #[schemars(range(min = 1))]
    target_id: i64,
    /// Source contact IDs from the preview, in the same order.
    #[schemars(length(min = 1, max = 20))]
    source_ids: Vec<i64>,
    /// When supplied, every contact in the merge must be in this book.
    #[schemars(range(min = 1))]
    address_book_id: Option<i64>,
    /// planHash from contacts_merge_preview.
    #[schemars(extend("pattern" = "^[a-f0-9]{64}$"), length(min = 64, max = 64))]
    plan_hash: String,
    /// Delete the sources after the merged contact is saved. Needs a plan without conflicts.
    /// Defaults to false.
    #[serde(default)]
    delete_sources: bool,
}

/// Overall merge outcome.
///
/// - `merged`: the merged contact was saved, and every requested source deletion succeeded.
/// - `partial`: the merged contact was saved, but not every requested source was deleted.
/// - `failed`: nothing was changed, or the primary contact save failed.
/// - `uncertain`: the primary contact save outcome is unknown. Refresh before retrying.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
enum ContactMergeState {
    Merged,
    Partial,
    Failed,
    Uncertain,
}

/// Outcome of a contact merge.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(in crate::mcp) struct ContactMergeResult {
    /// Primary contact ID.
    target_id: i64,
    /// Overall outcome.
    state: ContactMergeState,
    /// Confirmed saved target, when available.
    target: Option<contacts::Detail>,
    /// Sources the provider deleted.
    deleted_ids: Vec<i64>,
    /// Sources that still exist.
    retained_source_ids: Vec<i64>,
    /// Sources whose deletion outcome is unknown.
    uncertain_source_ids: Vec<i64>,
    /// Failed or unconfirmed writes.
    failures: Vec<ContactWriteFailure>,
}

impl ReviewedCard {
    fn review(&self) -> ContactReview<'_> {
        ContactReview {
            id: self.id,
            etag: self.etag.as_deref().unwrap_or_default(),
            snapshot: Some(ContactSnapshot {
                address_book_id: self.address_book_id,
                service_id: self.service_id,
                generation: self.generation,
                url: &self.url,
                raw: self.raw.as_deref().unwrap_or_default(),
            }),
        }
    }
}

pub(super) async fn apply_merge(
    ctx: Context<'_>,
    args: ContactMergeWriteArgs,
) -> Result<ContactMergeResult, ToolError> {
    if args.plan_hash.len() != 64
        || !args
            .plan_hash
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    {
        return Err("Supply the plan hash returned by contacts_merge_preview.".into());
    }
    let input = ContactMergeArgs {
        target_id: args.target_id,
        source_ids: args.source_ids,
        address_book_id: args.address_book_id,
    };
    let (plan, rows) = read_plan(&ctx, input).await?;
    if plan.plan_hash != args.plan_hash {
        return Err("The merge preview is stale. Review a new plan before applying it.".into());
    }
    if args.delete_sources && !plan.conflicts.is_empty() {
        return Err("Deleting sources would lose conflicting contact fields. Review the conflicts before deleting any source.".into());
    }
    let mailbox = ctx.mailbox().await?;
    let db = &mailbox.db;
    let store = &ctx.server.store;
    let mut result = ContactMergeResult {
        target_id: plan.target_id,
        state: ContactMergeState::Failed,
        target: None,
        deleted_ids: Vec::new(),
        retained_source_ids: plan.source_ids,
        uncertain_source_ids: Vec::new(),
        failures: Vec::new(),
    };
    // Validate all versions before the first write. Each read uses the owning
    // provider, and each later mutation repeats the cache and provider fence.
    for row in &rows {
        if let Err(error) =
            contacts::verify_reviewed_contact(db, store, ctx.user, row.review()).await
        {
            result
                .failures
                .push(ContactWriteFailure::new(row.id, error));
        }
    }
    if !result.failures.is_empty() {
        return Ok(result);
    }
    let saved =
        contacts::save_reviewed_contact(db, store, ctx.user, rows[0].review(), plan.data).await;
    let object = match saved {
        Ok(object) => object,
        Err(error) => {
            if matches!(error, ContactWriteProblem::Uncertain) {
                result.state = ContactMergeState::Uncertain;
            }
            result
                .failures
                .push(ContactWriteFailure::new(plan.target_id, error));
            return Ok(result);
        }
    };
    result.state = ContactMergeState::Merged;
    if args.delete_sources {
        result.retained_source_ids.clear();
        let mut sources = rows[1..].iter();
        while let Some(row) = sources.next() {
            if let Err(error) = contacts::verify_saved_contact(db, store, ctx.user, &object).await {
                result.retained_source_ids.push(row.id);
                result.retained_source_ids.extend(sources.map(|row| row.id));
                result
                    .failures
                    .push(ContactWriteFailure::new(plan.target_id, error));
                result.state = ContactMergeState::Partial;
                break;
            }
            let failure =
                match contacts::delete_reviewed_contact(db, store, ctx.user, row.review()).await {
                    Ok(()) => {
                        result.deleted_ids.push(row.id);
                        continue;
                    }
                    Err(error) => error,
                };
            if matches!(failure, ContactWriteProblem::Uncertain) {
                result.uncertain_source_ids.push(row.id);
            } else {
                result.retained_source_ids.push(row.id);
            }
            result
                .failures
                .push(ContactWriteFailure::new(row.id, failure));
            result.state = ContactMergeState::Partial;
        }
    }
    result.target = Some(contacts::detail(object)?);
    Ok(result)
}
