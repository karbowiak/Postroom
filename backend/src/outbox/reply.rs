use anyhow::{Result, ensure};
use sqlx::{FromRow, SqliteConnection, SqlitePool};

use crate::{imap, storage::Store};

use crate::outbox::followup;

const ANSWERED: &str = "\\Answered";

#[derive(FromRow, PartialEq)]
struct Target {
    draft_id: String,
    placement_id: i64,
    revision: i64,
    account: i64,
    generation: i64,
    wire_name: String,
    uid_validity: u32,
    uid: u32,
}

pub(in crate::outbox) async fn remember(
    db: &mut SqliteConnection,
    draft_id: &str,
    message_row: i64,
) -> Result<()> {
    sqlx::query("UPDATE drafts SET (reply_placement_id,reply_account_id,reply_generation)=(
        SELECT p.id,a.id,a.generation FROM placements p JOIN folders f ON (f.id,f.uid_validity)=(p.folder_id,p.uid_validity)
          JOIN accounts a ON a.id=f.account_id WHERE p.id=? AND f.selectable=1) WHERE id=?")
        .bind(message_row).bind(draft_id).execute(db).await?;
    Ok(())
}

pub(super) async fn due(db: &SqlitePool) -> Result<bool> {
    Ok(
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM drafts WHERE reply_due_at<=unixepoch())")
            .fetch_one(db)
            .await?,
    )
}

const TARGET:&str="SELECT d.id AS draft_id,p.id AS placement_id,p.revision,a.id AS account,a.generation,f.path AS wire_name,p.uid_validity,p.uid
      FROM drafts d JOIN placements p ON p.id=d.reply_placement_id
      JOIN folders f ON (f.id,f.uid_validity)=(p.folder_id,p.uid_validity)
      JOIN accounts a ON (a.id,a.generation)=(d.reply_account_id,d.reply_generation)
      WHERE d.id=? AND f.account_id=a.id AND f.selectable=1 AND d.reply_due_at IS NOT NULL AND d.state IN ('sent-unfiled','sent')";

pub(super) async fn run(store: &Store, db: &SqlitePool, user: i64) -> Result<()> {
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    let id:Option<String>=sqlx::query_scalar(
        "UPDATE drafts SET reply_due_at=unixepoch()+60 WHERE id=(
        SELECT id FROM drafts WHERE reply_due_at<=unixepoch() ORDER BY reply_due_at,id LIMIT 1) RETURNING id")
        .fetch_optional(&mut *tx).await?;
    let Some(id) = id else { return Ok(()) };
    let target: Option<Target> = sqlx::query_as(TARGET)
        .bind(&id)
        .fetch_optional(&mut *tx)
        .await?;
    if target.is_none() {
        sqlx::query("UPDATE drafts SET reply_due_at=NULL WHERE id=?")
            .bind(&id)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    if let Some(target) = target
        && let Some(_guard) =
            imap::wait_service_lock(store, user, target.account, imap::INTERACTIVE_LOCK_WAIT)
                .await?
        && current(&mut *db.acquire().await?, &target).await?
        && let Ok(answered) = on_provider(store, db, user, &target).await
    {
        finish(db, &target, answered).await?;
    }
    Ok(())
}

async fn current(db: &mut SqliteConnection, target: &Target) -> Result<bool> {
    Ok(sqlx::query_as::<_, Target>(TARGET)
        .bind(&target.draft_id)
        .fetch_optional(db)
        .await?
        .as_ref()
        == Some(target))
}

async fn on_provider(store: &Store, db: &SqlitePool, user: i64, target: &Target) -> Result<bool> {
    let mut session = imap::login_at(store, db, user, target.account, target.generation).await?;
    if imap::transport::select(&mut session, &target.wire_name).await? != target.uid_validity {
        return Ok(false);
    }
    let Some(message) =
        followup::fetch(&mut session, target.uid, target.uid_validity, false).await?
    else {
        return Ok(false);
    };
    if message.has(ANSWERED) {
        return Ok(true);
    }
    ensure!(
        current(&mut *db.acquire().await?, target).await? && imap::active_user(store, user).await?,
        "original reply target changed"
    );
    followup::write(
        &mut session,
        &format!("UID STORE {} +FLAGS.SILENT ({ANSWERED})", target.uid),
        target.uid_validity,
    )
    .await?;
    let Some(message) =
        followup::fetch(&mut session, target.uid, target.uid_validity, false).await?
    else {
        return Ok(false);
    };
    ensure!(
        message.has(ANSWERED),
        "IMAP did not confirm the Answered flag"
    );
    Ok(true)
}

async fn finish(db: &SqlitePool, target: &Target, answered: bool) -> Result<()> {
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    if !current(&mut tx, target).await? {
        return Ok(());
    }
    if answered {
        sqlx::query("UPDATE placements SET answered=1 WHERE id=? AND revision=?")
            .bind(target.placement_id)
            .bind(target.revision)
            .execute(&mut *tx)
            .await?;
        crate::live::publish(&mut *tx, crate::live::Topic::Mail).await?;
    }
    sqlx::query("UPDATE drafts SET reply_due_at=NULL WHERE id=?")
        .bind(&target.draft_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}
