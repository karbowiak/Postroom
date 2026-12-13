use std::time::Duration;

use crate::{db::work::Kind, search_ai::queue};
use anyhow::Result;
use async_imap::Session;
use futures_util::{StreamExt, stream};
use riverqueue::database::begin_sqlite_write;
use serde::Serialize;
use sqlx::{FromRow, SqlitePool};

use crate::{
    imap::{self, transport::Wire},
    mail_actions::protocol,
    storage::Store,
};

#[cfg(test)]
mod tests;

/// Why an IMAP keyword write did not finish.
///
/// - `unavailable`: the IMAP server could not be reached or did not answer. Postroom retries up
///   to three times.
/// - `folder_changed`: the folder's UIDVALIDITY changed, so the cached message copy is out of
///   date.
/// - `message_missing`: the message copy no longer exists on the server.
/// - `keyword_unsupported`: the folder does not accept new permanent keywords.
/// - `rejected`: the server refused the keyword change.
/// - `unconfirmed`: the write outcome is not known. A read-back must confirm it.
#[derive(Clone, Copy, Serialize, sqlx::Type, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
#[sqlx(rename_all = "snake_case")]
pub(super) enum MirrorProblem {
    Unavailable,
    FolderChanged,
    MessageMissing,
    KeywordUnsupported,
    Rejected,
    Unconfirmed,
}

#[derive(FromRow)]
struct Work {
    id: i64,
    placement: i64,
    account: i64,
    lease: String,
    generation: i64,
    wire_name: String,
    uid_validity: u32,
    uid: u32,
    keyword: String,
    wanted: bool,
    /// Intent saved immediately before STORE, until readback settles the outcome.
    writing_wanted: Option<bool>,
}

pub(crate) async fn process(store: &Store) -> Result<usize> {
    let users = crate::imap::active_users(store).await?;
    let mut passes = stream::iter(users)
        .map(|user| process_user(store, user))
        .buffer_unordered(4);
    let mut completed = 0;
    let mut error = None;
    while let Some(result) = passes.next().await {
        match result {
            Ok(count) => completed += count,
            Err(err) => {
                error.get_or_insert(err);
            }
        }
    }
    error.map_or(Ok(completed), Err)
}

async fn process_user(store: &Store, user: i64) -> Result<usize> {
    let Some(mailbox) = store.existing_mailbox(user).await? else {
        return Ok(0);
    };
    let db = &mailbox.db;
    for claim in queue::claim(db, Kind::Keyword, 1).await? {
        let Some(work) = load(db, claim.item.id).await? else {
            let mut tx = begin_sqlite_write(db).await?;
            claim.finish(&mut tx).await?;
            tx.commit().await?;
            continue;
        };
        let Some(_guard) = imap::try_service_lock(store, user, work.account)? else {
            let mut tx = begin_sqlite_write(db).await?;
            claim
                .retry(&mut tx, "unavailable", Some(crate::auth::now() / 1000 + 5))
                .await?;
            tx.commit().await?;
            continue;
        };
        if !crate::imap::active_user(store, user).await? {
            continue;
        }
        match tokio::time::timeout(
            Duration::from_secs(30),
            imap::login_at(store, db, user, work.account, work.generation),
        )
        .await
        {
            Ok(Ok(mut session)) => apply(store, db, user, &work, &mut session).await?,
            _ => problem(db, &work, MirrorProblem::Unavailable, true).await?,
        }
        return Ok(1);
    }
    Ok(0)
}

async fn load(db: &SqlitePool, id: i64) -> sqlx::Result<Option<Work>> {
    sqlx::query_as(
        "SELECT w.id,w.lease,w.generation,p.id AS placement,a.id AS account,
        f.path AS wire_name,p.uid_validity,p.uid,t.mirror_keyword AS keyword,
        mt.state='accepted' AS wanted,json_extract(w.payload,'$.writing') AS writing_wanted
        FROM work w JOIN placements p ON p.id=json_extract(w.payload,'$.placement')
        JOIN folders f ON f.id=p.folder_id AND f.uid_validity=p.uid_validity
        JOIN accounts a ON a.id=f.account_id AND a.id=json_extract(w.payload,'$.account')
        JOIN tags t ON t.id=json_extract(w.payload,'$.tag')
        JOIN message_tags mt ON mt.tag_id=t.id AND mt.message_id=p.message_id
        WHERE w.id=? AND w.kind='keyword' AND w.state='running' AND f.selectable=1
        AND p.message_id=json_extract(w.payload,'$.message') AND a.keyword_mirroring=1
        AND a.generation=w.generation AND t.mirror_keyword IS NOT NULL",
    )
    .bind(id)
    .fetch_optional(db)
    .await
}

async fn apply(
    store: &Store,
    db: &SqlitePool,
    user: i64,
    work: &Work,
    session: &mut Session<impl Wire>,
) -> Result<()> {
    let permanent = match protocol::select_keyword(session, &work.wire_name, &work.keyword).await {
        Ok((validity, permanent)) if validity == work.uid_validity => permanent,
        Ok(_) => return problem(db, work, MirrorProblem::FolderChanged, false).await,
        Err(_) => return problem(db, work, MirrorProblem::Unavailable, true).await,
    };
    let flags = match protocol::flags(session, work.uid, work.uid_validity).await {
        Ok(Some(flags)) => flags,
        Ok(None) => return problem(db, work, MirrorProblem::MessageMissing, false).await,
        Err(_) => return problem(db, work, MirrorProblem::Unavailable, true).await,
    };
    let has_keyword = has_keyword(&flags, &work.keyword);
    // Older-format keywords for this tag go once the current one is written or confirmed.
    let aliases: Vec<String> = flags
        .iter()
        .filter(|flag| super::is_alias(flag, &work.keyword))
        .cloned()
        .collect();
    if let Some(sent) = work.writing_wanted {
        // A previous STORE may have completed even if the worker did not get its reply.
        // Only a readback can settle that intent. A conflicting read remains uncertain.
        if has_keyword == sent {
            drop_aliases(db, session, work, &aliases).await?;
            return settle(db, work, has_keyword).await;
        }
        return problem(db, work, MirrorProblem::Unconfirmed, false).await;
    }
    if has_keyword == work.wanted {
        drop_aliases(db, session, work, &aliases).await?;
        return settle(db, work, has_keyword).await;
    }
    if !permanent {
        return problem(db, work, MirrorProblem::KeywordUnsupported, false).await;
    }
    if !crate::imap::active_user(store, user).await? {
        return Ok(());
    }
    if !begin_write(db, work).await? {
        // A manual decision may change between FETCH and STORE. Re-read it on the next pass.
        sqlx::query(
            "UPDATE work SET state='queued',lease=NULL,lease_until=NULL,due_at=0,attempts=0
            WHERE id=? AND lease=?",
        )
        .bind(work.id)
        .bind(&work.lease)
        .execute(db)
        .await?;
        return Ok(());
    }
    match protocol::store_flag(
        session,
        work.uid,
        work.uid_validity,
        &work.keyword,
        work.wanted,
        None,
    )
    .await
    {
        Ok(Some(_)) => {
            drop_aliases(db, session, work, &aliases).await?;
            settle(db, work, work.wanted).await
        }
        Ok(None) => problem(db, work, MirrorProblem::Rejected, false).await,
        Err(_) => problem(db, work, MirrorProblem::Unconfirmed, false).await,
    }
}

/// Removes a tag's older-format keywords from the copy, on the server and in the index. Best
/// effort: any left behind are queued again by the next sync's adoption.
async fn drop_aliases(
    db: &SqlitePool,
    session: &mut Session<impl Wire>,
    work: &Work,
    aliases: &[String],
) -> Result<()> {
    let mut removed = Vec::new();
    for alias in aliases {
        if let Ok(Some(_)) =
            protocol::store_flag(session, work.uid, work.uid_validity, alias, false, None).await
        {
            removed.push(alias.as_str());
        }
    }
    if !removed.is_empty() {
        sqlx::query(
            "UPDATE placements SET revision=revision+1,keywords=(SELECT json_group_array(value)
             FROM json_each(placements.keywords) WHERE value NOT IN (SELECT value FROM json_each(?)))
             WHERE id=?",
        )
        .bind(sqlx::types::Json(&removed))
        .bind(work.placement)
        .execute(db)
        .await?;
    }
    Ok(())
}

fn has_keyword(flags: &[String], keyword: &str) -> bool {
    flags.iter().any(|flag| flag.eq_ignore_ascii_case(keyword))
}

async fn begin_write(db: &SqlitePool, work: &Work) -> sqlx::Result<bool> {
    Ok(sqlx::query(
        "UPDATE work SET payload=json_set(payload,'$.writing',?1)
        WHERE id=?2 AND lease=?3 AND state='running' AND EXISTS(
          SELECT 1 FROM placements p JOIN folders f ON f.id=p.folder_id JOIN accounts a ON a.id=f.account_id
          JOIN message_tags mt ON mt.message_id=p.message_id AND mt.tag_id=json_extract(work.payload,'$.tag')
          WHERE p.id=?4 AND p.uid=?5 AND p.uid_validity=?6 AND f.uid_validity=?6 AND f.path=?7
            AND a.id=?8 AND a.generation=work.generation AND a.keyword_mirroring=1 AND (mt.state='accepted')=?1)",
    )
    .bind(work.wanted)
    .bind(work.id)
    .bind(&work.lease)
    .bind(work.placement)
    .bind(work.uid)
    .bind(work.uid_validity)
    .bind(&work.wire_name)
    .bind(work.account)
    .execute(db)
    .await?
    .rows_affected() != 0)
}

async fn settle(db: &SqlitePool, work: &Work, present: bool) -> Result<()> {
    let mut tx = begin_sqlite_write(db).await?;
    let wanted: Option<bool> = sqlx::query_scalar(
        "SELECT mt.state='accepted' FROM work w
        JOIN placements p ON p.id=json_extract(w.payload,'$.placement')
        JOIN message_tags mt ON mt.message_id=p.message_id AND mt.tag_id=json_extract(w.payload,'$.tag')
        WHERE w.id=? AND w.lease=? AND p.message_id=json_extract(w.payload,'$.message')",
    )
    .bind(work.id)
    .bind(&work.lease)
    .fetch_optional(&mut *tx)
    .await?;
    if let Some(wanted) = wanted {
        let changed = sqlx::query(
            "UPDATE placements AS p SET revision=revision+1,keywords=(SELECT json_group_array(value) FROM (
            SELECT value FROM json_each(p.keywords) WHERE value<>?1 COLLATE NOCASE
            UNION ALL SELECT ?1 WHERE ?2))
            WHERE p.id=?3 AND ?2<>EXISTS(SELECT 1 FROM json_each(p.keywords) WHERE value=?1 COLLATE NOCASE)",
        )
        .bind(&work.keyword)
        .bind(present)
        .bind(work.placement)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if changed != 0 {
            crate::live::publish(&mut *tx, crate::live::Topic::Mail).await?;
        }
        if wanted != present {
            sqlx::query(
                "UPDATE work SET state='queued',payload=json_remove(payload,'$.writing'),attempts=0,due_at=0,
                error=NULL,lease=NULL,lease_until=NULL WHERE id=? AND lease=?",
            )
            .bind(work.id)
            .bind(&work.lease)
            .execute(&mut *tx)
            .await?;
        } else {
            crate::db::work::finish(&mut tx, work.id).await?;
        }
    }
    tx.commit().await?;
    Ok(())
}

async fn problem(
    db: &SqlitePool,
    work: &Work,
    reason: MirrorProblem,
    transient: bool,
) -> Result<()> {
    sqlx::query(
        "UPDATE work SET
        state=CASE WHEN json_extract(payload,'$.writing') IS NOT NULL AND ?1<>'rejected' THEN 'uncertain'
            WHEN ?2 AND attempts<3 THEN 'queued' ELSE 'failed' END,
        payload=CASE WHEN ?1='rejected' THEN json_remove(payload,'$.writing') ELSE payload END,
        due_at=unixepoch()+(5<<min(attempts,2)),error=?1,lease=NULL,lease_until=NULL,updated_at=unixepoch()
        WHERE id=?3 AND lease=?4",
    )
    .bind(reason)
    .bind(transient)
    .bind(work.id)
    .bind(&work.lease)
    .execute(db)
    .await?;
    Ok(())
}
