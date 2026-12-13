use crate::{
    api::Body,
    db::{
        accounts,
        work::{self as jobs, Kind},
    },
};
use aide::axum::{
    ApiRouter,
    routing::{get_with, post_with, put_with},
};
use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use riverqueue::database::begin_sqlite_write;
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, SqliteConnection, SqlitePool, types::Json as SqlJson};

use crate::storage::Store;

use super::{Actor, ApiError, Server, bad, conflict, publish, tags::TagDefinition};

mod work;
pub(crate) use work::process;

#[cfg(test)]
mod tests;

pub(super) fn routes() -> ApiRouter<Server> {
    ApiRouter::new()
        .api_route(
            "/api/tags/selection",
            post_with(post_selection, |op| {
                op.summary("Summarize tags for selected messages.")
                    .description(
                        "Returns how many of 1 to 100 messages carry each tag as accepted or \
                     suggested, and the server keywords on them per mail account. Returns 400 \
                     for an invalid selection and 404 when a message does not exist.",
                    )
            }),
        )
        .api_route(
            "/api/tags/mirroring",
            get_with(get_mirroring, |op| {
                op.summary("Read IMAP keyword mirroring status.").description(
                    "Returns, for each mail account, whether tag mirroring is on and the counts \
                     of pending, failed and uncertain keyword writes. This operation makes no \
                     provider calls.",
                )
            }),
        )
        .api_route(
            "/api/tags/mirroring/{id}",
            put_with(put_mirroring, |op| {
                op.summary("Turn IMAP keyword mirroring on or off for an account.")
                    .description(
                        "With mirroring on, later manual tag decisions on the account's mail \
                         become IMAP keyword writes, and each sync reads Postroom keywords back \
                         as tags. Turning it off deletes unwritten keyword work and pauses checks \
                         of uncertain writes. Returns 404 for an unknown mail account and 409 when \
                         the account changed during the request.",
                    )
            }),
        )
        .api_route(
            "/api/tags/mirroring/retry",
            post_with(post_retry, |op| {
                op.summary("Retry failed IMAP keyword writes.").description(
                    "Queues failed keyword writes again and schedules a read-back of uncertain \
                     writes, for accounts with mirroring on. The keyword worker then connects to \
                     the IMAP server for each item.",
                )
            }),
        )
}

/// Messages to summarize.
#[derive(Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SelectMessages {
    /// 1 through 100 logical message IDs.
    message_ids: Vec<i64>,
}

/// A tag with its counts in the selection.
#[derive(Serialize, schemars::JsonSchema, FromRow)]
pub(crate) struct SelectedTag {
    #[serde(flatten)]
    #[sqlx(flatten)]
    tag: TagDefinition,
    /// Distinct selected messages with this accepted tag.
    selected: i64,
    /// Distinct selected messages with this suggested tag.
    suggested: i64,
}

/// A server keyword on selected messages in one mail account. Postroom's own tag keywords are
/// left out.
#[derive(Serialize, schemars::JsonSchema, FromRow)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SelectedProviderLabel {
    /// Mail account that holds the copies.
    mail_account_id: i64,
    /// IMAP keyword, in one observed spelling. Keywords are compared without regard to case.
    keyword: String,
    /// Selected message rows with this keyword in this mail account.
    selected: i64,
    /// Selected message rows in this mail account.
    total: i64,
}

/// Tag and server keyword state for selected messages.
#[derive(Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LabelSelection {
    /// Distinct selected messages for local tags.
    total: i64,
    /// Every tag in display order, with its counts in the selection.
    tags: Vec<SelectedTag>,
    /// Server keywords on the selected messages, by mail account.
    provider_labels: Vec<SelectedProviderLabel>,
}

/// Summarize local tag decisions and cached provider keywords for the selected messages.
async fn post_selection(
    Actor(user): Actor,
    State(server): State<Server>,
    Body(input): Body<SelectMessages>,
) -> Result<Json<LabelSelection>, ApiError> {
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(selection(&mailbox.db, input.message_ids).await?))
}

pub(super) fn validate_selection(ids: &mut Vec<i64>) -> Result<(), ApiError> {
    if !(1..=100).contains(&ids.len()) || ids.iter().any(|id| *id <= 0) {
        return Err(bad("Supply 1 to 100 positive message IDs."));
    }
    ids.sort_unstable();
    ids.dedup();
    Ok(())
}

pub(crate) async fn selection(db: &SqlitePool, ids: Vec<i64>) -> Result<LabelSelection, ApiError> {
    let mut tx = db.begin().await.map_err(ApiError::internal)?;
    let result = selection_on(&mut tx, ids).await?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(result)
}

pub(crate) async fn selection_on(
    conn: &mut SqliteConnection,
    mut ids: Vec<i64>,
) -> Result<LabelSelection, ApiError> {
    validate_selection(&mut ids)?;
    let total: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM messages
         WHERE id IN (SELECT value FROM json_each(?))",
    )
    .bind(SqlJson(&ids))
    .fetch_one(&mut *conn)
    .await
    .map_err(ApiError::internal)?;
    if total != ids.len() as i64 {
        return Err(ApiError(StatusCode::NOT_FOUND, "Message not found.".into()));
    }
    let tags = sqlx::query_as(
        "WITH counts AS (SELECT a.tag_id,count(*) FILTER(WHERE a.state='accepted') AS selected,
              count(*) FILTER(WHERE a.state='suggested') AS suggested
              FROM message_tags a WHERE a.message_id IN (SELECT value FROM json_each(?)) GROUP BY a.tag_id)
         SELECT t.id,t.name,t.color,t.description,t.bundle,coalesce(c.selected,0) AS selected,
                coalesce(c.suggested,0) AS suggested
         FROM tags t LEFT JOIN counts c ON c.tag_id=t.id ORDER BY t.position,t.id",
    )
    .bind(SqlJson(&ids))
    .fetch_all(&mut *conn)
    .await
    .map_err(ApiError::internal)?;
    let provider_labels = sqlx::query_as(
        "WITH selected AS (SELECT p.message_id AS id,f.account_id,p.keywords FROM placements p JOIN folders f ON f.id=p.folder_id WHERE p.message_id IN (SELECT value FROM json_each(?))),
          totals AS (SELECT account_id,count(DISTINCT id) AS total FROM selected GROUP BY account_id)
         SELECT m.account_id AS mail_account_id,min(f.value) AS keyword,count(DISTINCT m.id) AS selected,t.total
         FROM selected m JOIN totals t USING(account_id), json_each(m.keywords) f
         WHERE f.type='text' AND f.value<>'' AND substr(f.value,1,1)<>char(92)
           AND f.value NOT LIKE 'postroom-%'
           AND NOT EXISTS(SELECT 1 FROM tags WHERE mirror_keyword=f.value COLLATE NOCASE)
         GROUP BY m.account_id,lower(f.value),t.total ORDER BY m.account_id,lower(f.value)",
    ).bind(SqlJson(&ids)).fetch_all(conn).await.map_err(ApiError::internal)?;
    Ok(LabelSelection {
        total,
        tags,
        provider_labels,
    })
}

/// IMAP keyword mirroring for one mail account.
#[derive(Serialize, FromRow, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LabelMirroringStatus {
    /// Mail account ID.
    mail_account_id: i64,
    /// Whether manual tag decisions become IMAP keyword writes on this account.
    enabled: bool,
    /// Keyword writes that are queued or running.
    pending: i64,
    /// Keyword writes that failed. Retry them with the retry operation.
    failed: i64,
    /// Keyword writes whose outcome needs a read-back.
    uncertain: i64,
    /// Reason of the latest unsuccessful keyword write, or null.
    latest_problem: Option<work::MirrorProblem>,
}

const STATUS_SQL:&str="WITH jobs AS (
    SELECT w.*,f.account_id FROM work w JOIN placements p ON p.id=json_extract(w.payload,'$.placement')
    JOIN folders f ON f.id=p.folder_id WHERE w.kind='keyword')
    SELECT a.id AS mail_account_id,a.keyword_mirroring AS enabled,
    count(*) FILTER(WHERE w.state IN ('queued','running')) AS pending,
    count(*) FILTER(WHERE w.state='failed') AS failed,
    count(*) FILTER(WHERE w.state='uncertain') AS uncertain,
    (SELECT error FROM jobs WHERE account_id=a.id AND error IS NOT NULL ORDER BY updated_at DESC,id DESC LIMIT 1) AS latest_problem
    FROM accounts a LEFT JOIN jobs w ON w.account_id=a.id AND a.generation=w.generation
    WHERE a.type='mail' AND (?1 IS NULL OR a.id=?1) GROUP BY a.id ORDER BY a.id";

/// Read provider-keyword opt-in and durable work counts for each mail account.
async fn get_mirroring(
    Actor(user): Actor,
    State(server): State<Server>,
) -> Result<Json<Vec<LabelMirroringStatus>>, ApiError> {
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let mut conn = mailbox.db.acquire().await.map_err(ApiError::internal)?;
    Ok(Json(mirroring(&mut conn, None).await?))
}

pub(crate) async fn mirroring(
    conn: &mut SqliteConnection,
    account: Option<i64>,
) -> Result<Vec<LabelMirroringStatus>, ApiError> {
    sqlx::query_as(STATUS_SQL)
        .bind(account)
        .fetch_all(conn)
        .await
        .map_err(ApiError::internal)
}

/// Mirroring choice for one mail account.
#[derive(Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
struct SetLabelMirroring {
    /// Write manual tag decisions to the IMAP server as keywords.
    enabled: bool,
}

/// Opt a mail account into mirroring future explicit local tag decisions for that account as IMAP keywords.
/// Disabling cancels unwritten work and pauses confirmation of uncertain writes.
async fn put_mirroring(
    Actor(user): Actor,
    State(server): State<Server>,
    Path(super::tags::Id { id }): Path<super::tags::Id>,
    Body(input): Body<SetLabelMirroring>,
) -> Result<Json<LabelMirroringStatus>, ApiError> {
    Ok(Json(
        set_mirroring(&server.store, user, id, input.enabled).await?,
    ))
}

async fn set_mirroring(
    store: &Store,
    user: i64,
    id: i64,
    enabled: bool,
) -> Result<LabelMirroringStatus, ApiError> {
    if id <= 0 {
        return Err(bad("Invalid mail account ID."));
    }
    // A stored preference, so no account lock: a sync can hold the account for a whole large
    // folder. The keyword worker checks `keyword_mirroring` when it claims each write and again when
    // it records it, so at most a write already in flight lands after mirroring is turned off.
    let mailbox = store.mailbox(user).await.map_err(ApiError::internal)?;
    let mut tx = begin_sqlite_write(&mailbox.db)
        .await
        .map_err(ApiError::internal)?;
    let account = accounts::get(&mut tx, id)
        .await
        .map_err(ApiError::internal)?
        .filter(|a| matches!(a.kind, accounts::Kind::Mail))
        .ok_or_else(|| ApiError::not_found("Mail account not found."))?;
    let updated = accounts::NewAccount {
        kind: Some(account.kind),
        parent_id: account.parent_id,
        label: &account.label,
        provider: account.provider.as_deref(),
        email: account.email.as_deref(),
        url: account.url.as_deref(),
        host: account.host.as_deref(),
        port: account.port,
        security: account.security,
        username: account.username.as_deref(),
        smtp_host: account.smtp_host.as_deref(),
        smtp_port: account.smtp_port,
        smtp_security: account.smtp_security,
        smtp_username: account.smtp_username.as_deref(),
        sync_interval_seconds: account.sync_interval_seconds,
        keyword_mirroring: enabled,
        ..Default::default()
    };
    if !accounts::update(&mut tx, store, user, &account, updated)
        .await
        .map_err(ApiError::internal)?
    {
        return Err(conflict("The mail account changed. Reload and try again."));
    }
    if !enabled {
        sqlx::query(
            "DELETE FROM work WHERE kind='keyword' AND json_extract(payload,'$.account')=? AND state<>'uncertain'",
        )
        .bind(id)
        .execute(&mut *tx).await.map_err(ApiError::internal)?;
    }
    let status = sqlx::query_as(STATUS_SQL)
        .bind(id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| ApiError(StatusCode::NOT_FOUND, "Mail account not found.".into()))?;
    publish(&mut tx, crate::live::Topic::Settings).await?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(status)
}

/// Result of a keyword mirroring retry.
#[derive(Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LabelRetry {
    /// Failed keyword writes queued again.
    queued: u64,
    /// Uncertain keyword writes queued for a read-back.
    checking: u64,
}

/// Retry definite failures and read back uncertain writes for accounts that still have mirroring enabled.
async fn post_retry(
    Actor(user): Actor,
    State(server): State<Server>,
) -> Result<Json<LabelRetry>, ApiError> {
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(retry(&mailbox.db).await?))
}

pub(crate) async fn retry(db: &SqlitePool) -> Result<LabelRetry, ApiError> {
    let mut tx = begin_sqlite_write(db).await.map_err(ApiError::internal)?;
    let retry = async |conn: &mut SqliteConnection, state: &str| -> Result<u64, ApiError> {
        Ok(sqlx::query(
            "UPDATE work SET state='queued',attempts=0,due_at=0,error=NULL
            WHERE kind='keyword' AND state=? AND EXISTS(SELECT 1 FROM accounts a
            WHERE a.id=json_extract(work.payload,'$.account') AND a.keyword_mirroring=1 AND a.generation=work.generation)",
        )
        .bind(state)
        .execute(conn).await.map_err(ApiError::internal)?
        .rows_affected())
    };
    let queued = retry(&mut tx, "failed").await?;
    let checking = retry(&mut tx, "uncertain").await?;
    if queued + checking > 0 {
        publish(&mut tx, crate::live::Topic::Settings).await?;
    }
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(LabelRetry { queued, checking })
}

pub(super) async fn queue(
    conn: &mut SqliteConnection,
    ids: &[i64],
    tag_id: i64,
) -> anyhow::Result<()> {
    let copies: Vec<(i64, i64, i64)> = sqlx::query_as(
        "SELECT p.id,a.id,a.generation FROM placements p
        JOIN folders f ON f.id=p.folder_id JOIN accounts a ON a.id=f.account_id
        WHERE p.message_id IN (SELECT value FROM json_each(?)) AND f.selectable=1
          AND p.uid_validity=f.uid_validity AND a.keyword_mirroring=1",
    )
    .bind(SqlJson(ids))
    .fetch_all(&mut *conn)
    .await?;
    if !copies.is_empty() {
        let name: Option<String> =
            sqlx::query_scalar("SELECT name FROM tags WHERE id=? AND mirror_keyword IS NULL")
                .bind(tag_id)
                .fetch_optional(&mut *conn)
                .await?;
        if let Some(name) = name {
            sqlx::query("UPDATE tags SET mirror_keyword=? WHERE id=?")
                .bind(new_keyword(&mut *conn, &name).await?)
                .bind(tag_id)
                .execute(&mut *conn)
                .await?;
        }
    }
    for (placement, account, generation) in copies {
        let target = format!("placement:{placement}:tag:{tag_id}");
        jobs::enqueue(conn, Kind::Keyword, &target, generation, 0).await?;
        // Preserve the outstanding STORE intent for an uncertain write. A retry reads flags first.
        sqlx::query(
            "UPDATE work SET payload=json_set(coalesce(payload,'{}'),
            '$.placement',?,'$.tag',?,'$.account',?,'$.message',(SELECT message_id FROM placements WHERE id=?))
            WHERE kind='keyword' AND target=? AND state='queued'",
        )
        .bind(placement)
        .bind(tag_id)
        .bind(account)
        .bind(placement)
        .bind(target)
        .execute(&mut *conn)
        .await?;
    }
    Ok(())
}

/// A tag name as a keyword slug: lowercase ASCII letters and digits, words joined by hyphens.
fn keyword_slug(name: &str) -> String {
    let slug = name
        .split(|ch: char| !ch.is_ascii_alphanumeric())
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("-")
        .to_ascii_lowercase();
    let slug: String = slug.chars().take(60).collect();
    let slug = slug.trim_end_matches('-');
    if slug.is_empty() {
        "label".into()
    } else {
        slug.into()
    }
}

/// The keyword a tag is mirrored as: `postroom-<slug>`, readable in other mail clients and
/// matched back to the tag by name. A slug another tag already uses gets `+2`, `+3`, ... (never a
/// hyphenated number, which marks the older formats `canonical_slug` reads).
async fn new_keyword(conn: &mut SqliteConnection, name: &str) -> sqlx::Result<String> {
    let base = format!("postroom-{}", keyword_slug(name));
    let mut keyword = base.clone();
    for n in 2.. {
        let taken: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM tags WHERE mirror_keyword=?)")
                .bind(&keyword)
                .fetch_one(&mut *conn)
                .await?;
        if !taken {
            break;
        }
        keyword = format!("{base}+{n}");
    }
    Ok(keyword)
}

/// The slug a Postroom keyword names, in any of its formats: `postroom-<slug>` (current),
/// `postroom-<slug>-<tag id>` (the first Postroom) and `Postroom-<slug>-<24 hex>`, whose slug was cut
/// to 12 characters (`truncated`). None for a keyword that is not Postroom's.
fn canonical_slug(keyword: &str) -> Option<(String, bool)> {
    let lower = keyword.to_ascii_lowercase();
    let rest = lower.strip_prefix("postroom-")?;
    let (head, tail) = rest.rsplit_once('-').unwrap_or((rest, ""));
    if !head.is_empty() && tail.len() == 24 && tail.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Some((head.to_owned(), true));
    }
    if !head.is_empty() && !tail.is_empty() && tail.bytes().all(|b| b.is_ascii_digit()) {
        return Some((head.to_owned(), false));
    }
    (!rest.is_empty()).then(|| (rest.to_owned(), false))
}

/// Whether `slug` (a tag's) is the one a keyword's `(slug, truncated)` names.
fn slug_matches(slug: &str, (named, truncated): (&str, bool)) -> bool {
    if truncated {
        let cut: String = slug.chars().take(12).collect();
        cut.trim_end_matches('-') == named
    } else {
        slug == named
    }
}

/// An older-format keyword for the same tag as `keyword`, which mirroring replaces with `keyword`.
pub(super) fn is_alias(flag: &str, keyword: &str) -> bool {
    if flag.eq_ignore_ascii_case(keyword) {
        return false;
    }
    let (Some(named), Some((slug, false))) = (canonical_slug(flag), canonical_slug(keyword)) else {
        return false;
    };
    slug_matches(&slug, (&named.0, named.1))
}

/// "action-needed" as a tag name: "Action needed".
fn tag_name(slug: &str) -> String {
    let words = slug.replace('-', " ");
    let mut chars = words.chars();
    chars.next().map_or_else(String::new, |first| {
        first.to_ascii_uppercase().to_string() + chars.as_str()
    })
}

/// After a sync of `account` with keyword mirroring on, reads Postroom's keywords on its mail back
/// as tags: each names a tag by its slug (any keyword format), created when missing, and a copy
/// carrying it gets the tag, unless the tag was rejected there or a keyword write for it is still
/// pending. Copies carrying an older-format keyword are queued, so the mirror writes the current
/// one and removes the old.
pub(crate) async fn adopt_keywords(db: &SqlitePool, account: i64) -> anyhow::Result<usize> {
    let mirroring: bool =
        sqlx::query_scalar("SELECT keyword_mirroring FROM accounts WHERE id=? AND type='mail'")
            .bind(account)
            .fetch_optional(db)
            .await?
            .unwrap_or(false);
    if !mirroring {
        return Ok(0);
    }
    // Find the copies that carry a Postroom keyword before taking the write lock: it reads every
    // copy in the account, which other writers of the mailbox would wait for. Under the lock each
    // copy is checked again by its ID.
    let carried: Vec<(String, i64)> = sqlx::query_as(
        "SELECT DISTINCT k.value,p.id FROM placements p
         JOIN folders f ON f.id=p.folder_id AND f.uid_validity=p.uid_validity, json_each(p.keywords) k
         WHERE f.account_id=? AND f.selectable=1 AND k.value LIKE 'postroom-%'",
    )
    .bind(account)
    .fetch_all(db)
    .await?;
    if carried.is_empty() {
        return Ok(0);
    }
    // In the order the keywords were found, which orders the tags they create.
    let mut copies: indexmap::IndexMap<String, Vec<i64>> = indexmap::IndexMap::new();
    for (keyword, placement) in carried {
        copies.entry(keyword).or_default().push(placement);
    }
    let mut tx = begin_sqlite_write(db).await?;
    let mut tagged = 0;
    for (keyword, placements) in copies {
        let placements = SqlJson(placements);
        let Some((named, truncated)) = canonical_slug(&keyword) else {
            continue;
        };
        let tags: Vec<(i64, String, Option<String>)> =
            sqlx::query_as("SELECT id,name,mirror_keyword FROM tags ORDER BY position,id")
                .fetch_all(&mut *tx)
                .await?;
        let found = tags
            .iter()
            .find(|(_, _, mirror)| {
                mirror
                    .as_deref()
                    .is_some_and(|m| m.eq_ignore_ascii_case(&keyword))
            })
            .or_else(|| {
                tags.iter().find(|(_, name, mirror)| {
                    match mirror.as_deref().and_then(canonical_slug) {
                        Some((slug, _)) => slug_matches(&slug, (&named, truncated)),
                        None => slug_matches(&keyword_slug(name), (&named, truncated)),
                    }
                })
            })
            .map(|(id, _, _)| *id);
        let tag = match found {
            Some(id) => id,
            // A cut-off slug cannot name a new tag.
            None if truncated => continue,
            None => {
                sqlx::query_scalar(
                    "INSERT INTO tags(name,color,position) VALUES (?,'neutral',(SELECT coalesce(max(position),0)+1 FROM tags))
                     ON CONFLICT(name) DO UPDATE SET name=excluded.name RETURNING id",
                )
                .bind(tag_name(&named))
                .fetch_one(&mut *tx)
                .await?
            }
        };
        let mirror: Option<String> =
            sqlx::query_scalar("SELECT mirror_keyword FROM tags WHERE id=?")
                .bind(tag)
                .fetch_one(&mut *tx)
                .await?;
        let mirror = match mirror {
            Some(mirror) => mirror,
            None => {
                let name: String = sqlx::query_scalar("SELECT name FROM tags WHERE id=?")
                    .bind(tag)
                    .fetch_one(&mut *tx)
                    .await?;
                let mirror = new_keyword(&mut tx, &name).await?;
                sqlx::query("UPDATE tags SET mirror_keyword=? WHERE id=?")
                    .bind(&mirror)
                    .bind(tag)
                    .execute(&mut *tx)
                    .await?;
                mirror
            }
        };
        let applied: Vec<i64> = sqlx::query_scalar(
            "INSERT INTO message_tags(message_id,tag_id,source,state)
             SELECT DISTINCT p.message_id,?1,'manual','accepted' FROM placements p
             JOIN folders f ON f.id=p.folder_id AND f.uid_validity=p.uid_validity
             WHERE p.id IN (SELECT value FROM json_each(?4)) AND f.account_id=?2 AND f.selectable=1
               AND EXISTS(SELECT 1 FROM json_each(p.keywords) k WHERE k.value=?3 COLLATE NOCASE)
               AND NOT EXISTS(SELECT 1 FROM work w WHERE w.kind='keyword'
                 AND w.target='placement:'||p.id||':tag:'||?1)
             ON CONFLICT(message_id,tag_id) DO UPDATE SET state='accepted',source='manual'
               WHERE message_tags.state='suggested'
             RETURNING message_id",
        )
        .bind(tag)
        .bind(account)
        .bind(&keyword)
        .bind(&placements)
        .fetch_all(&mut *tx)
        .await?;
        tagged += applied.len();
        if !keyword.eq_ignore_ascii_case(&mirror) {
            let carrying: Vec<i64> = sqlx::query_scalar(
                "SELECT DISTINCT p.message_id FROM placements p
                 JOIN folders f ON f.id=p.folder_id AND f.uid_validity=p.uid_validity
                 JOIN message_tags mt ON mt.message_id=p.message_id AND mt.tag_id=?1 AND mt.state='accepted'
                 WHERE p.id IN (SELECT value FROM json_each(?4)) AND f.account_id=?2
                   AND EXISTS(SELECT 1 FROM json_each(p.keywords) k WHERE k.value=?3 COLLATE NOCASE)",
            )
            .bind(tag)
            .bind(account)
            .bind(&keyword)
            .bind(&placements)
            .fetch_all(&mut *tx)
            .await?;
            if !carrying.is_empty() {
                queue(&mut tx, &carrying, tag).await?;
            }
        }
    }
    if tagged > 0 {
        crate::live::publish(&mut *tx, crate::live::Topic::Mail).await?;
        crate::live::publish(&mut *tx, crate::live::Topic::Settings).await?;
    }
    tx.commit().await?;
    Ok(tagged)
}
