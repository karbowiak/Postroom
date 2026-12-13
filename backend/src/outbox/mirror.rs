use anyhow::{Context, Result, ensure};
use async_imap::{Session, error::Error};
use mail_parser::{HeaderName, MessageParser};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, SqliteConnection, SqlitePool, types::Json};

use crate::{
    db::work::{self, Kind},
    imap::{
        self,
        transport::{self, Wire},
    },
    storage::Store,
};

use crate::outbox::{
    drafts::{self, Fields},
    followup, mime,
};

const COPY_HEADER: &str = "X-Postroom-Draft-Copy";

/// State of a draft's copy in the provider's Drafts folder.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub(in crate::outbox) enum DraftMirrorStatus {
    /// There is no selectable, synchronized Drafts folder for the sending account.
    Unavailable,
    /// This local revision is waiting for its provider copy.
    Pending,
    /// An upload was attempted and its provider copy is being checked.
    Unconfirmed,
    /// This local revision was verified in the provider's Drafts folder.
    Mirrored,
}

pub(in crate::outbox) async fn status(
    db: &mut SqliteConnection,
    id: &str,
) -> Result<DraftMirrorStatus> {
    let draft = load(db, id).await?.context("missing draft")?;
    let Some(target) = destination(db, id).await? else {
        return Ok(DraftMirrorStatus::Unavailable);
    };
    Ok(if draft.mirror_phase.as_deref() == Some("append-pending") {
        DraftMirrorStatus::Unconfirmed
    } else if draft.matches(&target) && draft.mirror_phase.as_deref() == Some("confirmed") {
        DraftMirrorStatus::Mirrored
    } else {
        DraftMirrorStatus::Pending
    })
}

pub(in crate::outbox) async fn request(
    db: &mut SqliteConnection,
    id: &str,
) -> Result<(DraftMirrorStatus, bool)> {
    let status = status(db, id).await?;
    if matches!(status, DraftMirrorStatus::Pending) {
        schedule(db, id, 0).await?;
    }
    let due=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM work WHERE kind='mirror' AND target=? AND state='queued' AND due_at<=unixepoch())")
        .bind(format!("draft:{id}")).fetch_one(db).await?;
    Ok((status, due))
}

#[derive(FromRow, PartialEq, Deserialize, Serialize)]
struct Destination {
    account: i64,
    generation: i64,
    folder_id: i64,
    uid_validity: u32,
    wire_name: String,
}

async fn destination(db: &mut SqliteConnection, id: &str) -> Result<Option<Destination>> {
    Ok(sqlx::query_as("SELECT a.id AS account,a.generation,f.id AS folder_id,f.uid_validity,f.path AS wire_name
        FROM drafts d JOIN accounts a ON d.account_id=a.id JOIN folders f ON a.id=f.account_id
        WHERE d.id=? AND d.state='draft' AND f.selectable AND f.uid_validity IS NOT NULL AND coalesce(f.role_override,f.role)='drafts'
        ORDER BY f.role_override IS NULL,f.id LIMIT 1").bind(id).fetch_optional(db).await?)
}

#[derive(FromRow)]
struct Draft {
    state: String,
    revision: i64,
    mirror_phase: Option<String>,
    mirror_revision: Option<i64>,
    mirror_token: Option<String>,
    mirror_uid: Option<u32>,
    mirror_folder_id: Option<i64>,
    mirror_uid_validity: Option<u32>,
    mirror_generation: Option<i64>,
    mirror_previous: Option<Json<Copy>>,
}

impl Draft {
    fn matches(&self, target: &Destination) -> bool {
        self.mirror_revision == Some(self.revision)
            && self.mirror_generation == Some(target.generation)
            && self.mirror_folder_id == Some(target.folder_id)
            && self.mirror_uid_validity == Some(target.uid_validity)
    }
}

async fn load(db: &mut SqliteConnection, id: &str) -> Result<Option<Draft>> {
    Ok(sqlx::query_as("SELECT * FROM drafts WHERE id=?")
        .bind(id)
        .fetch_optional(db)
        .await?)
}

#[derive(Default)]
enum Action {
    #[default]
    Upload,
    Reconcile,
    Remove,
}

#[derive(Deserialize, Serialize)]
struct Copy {
    token: String,
    #[serde(flatten)]
    target: Destination,
    uid: Option<u32>,
    #[serde(skip)]
    action: Action,
}

impl std::ops::Deref for Copy {
    type Target = Destination;
    fn deref(&self) -> &Destination {
        &self.target
    }
}

#[derive(FromRow)]
struct Content {
    id: String,
    email: String,
    message_id: String,
    data: Json<Fields>,
    updated_at: i64,
}

async fn schedule(db: &mut SqliteConnection, id: &str, delay: i64) -> Result<()> {
    let (revision, due): (i64, i64) =
        sqlx::query_as("SELECT revision,unixepoch()+? FROM drafts WHERE id=?")
            .bind(delay)
            .bind(id)
            .fetch_one(&mut *db)
            .await?;
    work::enqueue(db, Kind::Mirror, &format!("draft:{id}"), revision, due).await
}

pub(in crate::outbox) async fn edited(db: &mut SqliteConnection, id: &str) -> Result<()> {
    crate::live::publish(&mut *db, crate::live::Topic::Mail).await?;
    let draft = load(db, id).await?.context("missing draft")?;
    if draft.mirror_token.is_some() || destination(db, id).await?.is_some() {
        schedule(db, id, if draft.state == "draft" { 10 } else { 0 }).await?;
    }
    Ok(())
}

pub(in crate::outbox) async fn discard(db: &mut SqliteConnection, id: &str) -> Result<()> {
    crate::live::publish(&mut *db, crate::live::Topic::Mail).await?;
    // The client may immediately reuse a creation ID. Only the cleanup job
    // needs to retain the old mirror token and UID until EXPUNGE is verified.
    sqlx::query("DELETE FROM draft_attachments WHERE draft_id=?")
        .bind(id)
        .execute(&mut *db)
        .await?;
    let pending: Option<i64> = sqlx::query_scalar(
        "SELECT id FROM work WHERE kind='mirror' AND target=? AND state<>'running'",
    )
    .bind(format!("draft:{id}"))
    .fetch_optional(&mut *db)
    .await?;
    if let Some(job) = pending {
        work::finish(db, job).await?;
    }
    let key = uuid::Uuid::new_v4().to_string();
    let changed = sqlx::query(
        "UPDATE drafts SET id=?1,message_id=?1,state='discarded',fields='{}',
        account_id=NULL,source_message_id=NULL,reply_placement_id=NULL,warning=NULL,error=NULL
        WHERE id=?2 AND (mirror_token IS NOT NULL OR mirror_previous IS NOT NULL)",
    )
    .bind(&key)
    .bind(id)
    .execute(&mut *db)
    .await?;
    if changed.rows_affected() == 1 {
        schedule(db, &key, 0).await?;
    }
    Ok(())
}

pub(super) async fn due(db: &SqlitePool) -> Result<bool> {
    // A folder may have synchronized for the first time since the draft was saved. The scheduler
    // asks every minute: a read finds whether any draft waits, and only then is the write lock
    // taken to queue them.
    const MISSING: &str = "SELECT DISTINCT d.id FROM drafts d JOIN accounts a ON a.id=d.account_id
        JOIN folders f ON a.id=f.account_id WHERE d.state='draft' AND f.selectable AND f.uid_validity IS NOT NULL
        AND coalesce(f.role_override,f.role)='drafts'
        AND (d.mirror_revision IS NOT d.revision OR d.mirror_generation IS NOT a.generation
             OR d.mirror_folder_id IS NOT f.id OR d.mirror_uid_validity IS NOT f.uid_validity)
        AND NOT EXISTS(SELECT 1 FROM work WHERE kind='mirror' AND target='draft:'||d.id) LIMIT 50";
    let waiting: Vec<String> = sqlx::query_scalar(MISSING).fetch_all(db).await?;
    if !waiting.is_empty() {
        let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
        let missing: Vec<String> = sqlx::query_scalar(MISSING).fetch_all(&mut *tx).await?;
        for id in missing {
            schedule(&mut tx, &id, 0).await?;
        }
        tx.commit().await?;
    }
    Ok(work::due(&mut *db.acquire().await?, Kind::Mirror).await?)
}

const CLEAR:&str="UPDATE drafts SET mirror_token=NULL,mirror_phase=NULL,mirror_uid=NULL,
        mirror_revision=NULL,mirror_folder_id=NULL,mirror_uid_validity=NULL,mirror_generation=NULL WHERE mirror_token=?";

async fn next(db: &mut SqliteConnection, id: &str) -> Result<Option<Copy>> {
    let Some(draft) = load(db, id).await? else {
        return Ok(None);
    };
    let removing = matches!(draft.state.as_str(), "sent" | "sent-unfiled" | "discarded");
    let target = destination(db, id).await?;
    let verified = draft.mirror_phase.as_deref() == Some("confirmed");
    let current = target.as_ref().is_some_and(|t| draft.matches(t));
    if let Some(Json(mut old)) = draft.mirror_previous
        && (verified || removing)
    {
        let path:Option<String>=sqlx::query_scalar("SELECT path FROM folders f JOIN accounts a ON a.id=f.account_id
             WHERE f.id=? AND f.account_id=? AND a.generation=? AND f.uid_validity=? AND f.selectable")
            .bind(old.folder_id).bind(old.account).bind(old.generation).bind(old.uid_validity).fetch_optional(&mut *db).await?;
        if let Some(path) = path {
            old.target.wire_name = path;
            old.action = Action::Remove;
            return Ok(Some(old));
        }
        sqlx::query("UPDATE drafts SET mirror_previous=NULL WHERE id=?")
            .bind(id)
            .execute(&mut *db)
            .await?;
    }
    if let Some(token) = draft.mirror_token {
        let location:Option<Destination>=sqlx::query_as("SELECT a.id AS account,a.generation,f.id AS folder_id,f.uid_validity,f.path AS wire_name
            FROM folders f JOIN accounts a ON a.id=f.account_id WHERE f.id=? AND f.uid_validity=? AND a.generation=? AND f.selectable")
            .bind(draft.mirror_folder_id).bind(draft.mirror_uid_validity).bind(draft.mirror_generation).fetch_optional(&mut *db).await?;
        if let Some(location) = location {
            let copy = Copy {
                token: token.clone(),
                target: location,
                uid: draft.mirror_uid,
                action: Action::Upload,
            };
            if draft.mirror_phase.as_deref() == Some("append-pending") {
                return Ok(Some(Copy {
                    action: Action::Reconcile,
                    ..copy
                }));
            }
            if verified && removing {
                return Ok(Some(Copy {
                    action: Action::Remove,
                    ..copy
                }));
            }
            if verified && (target.is_none() || current) {
                return Ok(None);
            }
            if verified {
                sqlx::query("UPDATE drafts SET mirror_previous=? WHERE id=?")
                    .bind(Json(copy))
                    .bind(id)
                    .execute(&mut *db)
                    .await?;
            } else if current {
                return Ok(Some(copy));
            }
        }
        sqlx::query(CLEAR).bind(token).execute(&mut *db).await?;
    }
    let Some(target) = target else {
        sqlx::query("DELETE FROM drafts WHERE id=? AND state='discarded'")
            .bind(id)
            .execute(db)
            .await?;
        return Ok(None);
    };
    let token = uuid::Uuid::new_v4().simple().to_string();
    sqlx::query("UPDATE drafts SET mirror_token=?,mirror_folder_id=?,mirror_generation=?,mirror_uid_validity=?,mirror_revision=revision,mirror_phase='ready' WHERE id=?")
        .bind(&token).bind(target.folder_id).bind(target.generation).bind(target.uid_validity).bind(id).execute(db).await?;
    Ok(Some(Copy {
        token,
        target,
        uid: None,
        action: Action::Upload,
    }))
}

pub(super) async fn run(store: &Store, db: &SqlitePool, user: i64) -> Result<()> {
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    let Some(job) = work::claim(&mut tx, Kind::Mirror, 1, 60).await?.pop() else {
        return Ok(());
    };
    let id = job
        .target
        .strip_prefix("draft:")
        .context("invalid draft target")?;
    let Some(copy) = next(&mut tx, id).await? else {
        work::finish(&mut tx, job.id).await?;
        tx.commit().await?;
        return Ok(());
    };
    tx.commit().await?;
    let guard =
        imap::wait_service_lock(store, user, copy.account, imap::INTERACTIVE_LOCK_WAIT).await?;
    let success = if let Some(_guard) = guard {
        let current:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM folders f JOIN accounts a ON f.account_id=a.id
            WHERE f.id=? AND f.path=? AND f.account_id=? AND f.uid_validity=? AND a.generation=? AND f.selectable)")
            .bind(copy.folder_id).bind(&copy.wire_name).bind(copy.account).bind(copy.uid_validity).bind(copy.generation)
            .fetch_one(db).await?;
        current
            && imap::active_user(store, user).await?
            && on_provider(store, db, user, &copy).await.is_ok()
    } else {
        false
    };
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    // A concurrent edit cannot replace a running work lease. Derive the
    // next step from the current revision before releasing the transaction.
    if success {
        work::finish(&mut tx, job.id).await?;
        if next(&mut tx, id).await?.is_some() {
            schedule(&mut tx, id, 0).await?;
        }
        crate::live::publish(&mut *tx, crate::live::Topic::Mail).await?;
    } else {
        let retry: i64 = sqlx::query_scalar("SELECT unixepoch()+60")
            .fetch_one(&mut *tx)
            .await?;
        work::fail(
            &mut tx,
            job.id,
            "Could not verify the provider draft.",
            Some(retry),
        )
        .await?;
    }
    tx.commit().await?;
    Ok(())
}

async fn on_provider(store: &Store, db: &SqlitePool, user: i64, copy: &Copy) -> Result<()> {
    let mut session = imap::login_at(store, db, user, copy.account, copy.generation).await?;
    ensure!(
        imap::transport::select(&mut session, &copy.wire_name).await? == copy.uid_validity,
        "Drafts folder changed"
    );
    match copy.action {
        Action::Upload => {
            require_uid_expunge(&mut session).await?;
            upload(store, db, user, copy, &mut session).await?;
            confirm(db, copy, &mut session).await
        }
        Action::Reconcile => confirm(db, copy, &mut session).await,
        Action::Remove => {
            require_uid_expunge(&mut session).await?;
            remove(store, db, user, copy, &mut session).await
        }
    }
}

async fn require_uid_expunge(session: &mut Session<impl Wire>) -> Result<()> {
    let capabilities = transport::capabilities(session).await?;
    ensure!(
        capabilities.contains("UIDPLUS") || capabilities.contains("IMAP4REV2"),
        "Drafts folder does not support UID EXPUNGE"
    );
    Ok(())
}

async fn upload(
    store: &Store,
    db: &SqlitePool,
    user: i64,
    copy: &Copy,
    session: &mut Session<impl Wire>,
) -> Result<()> {
    let content: Content = sqlx::query_as(
        "SELECT d.id,a.email,d.message_id,d.fields AS data,d.updated_at FROM drafts d JOIN accounts a ON d.account_id=a.id
         WHERE d.mirror_token=? AND d.mirror_phase='ready' AND d.mirror_revision=d.revision AND d.state='draft' AND a.generation=d.mirror_generation",
    )
    .bind(&copy.token)
    .fetch_optional(db)
    .await?
    .context("draft changed before upload")?;
    ensure!(drafts::address(&content.email), "invalid draft sender");
    let files = drafts::files(db, &content.id, &content.data).await?;
    let mut wire = format!("{COPY_HEADER}: {}\r\n", copy.token).into_bytes();
    wire.extend(mime::message(
        &content.id,
        &content.message_id,
        &content.email,
        content.updated_at,
        &content.data,
        &files,
        true,
    ));
    ensure!(imap::active_user(store, user).await?, "draft owner changed");
    let marked = sqlx::query(
        "UPDATE drafts SET mirror_phase='append-pending' WHERE mirror_token=? AND mirror_phase='ready' AND state='draft' AND mirror_revision=revision
           AND EXISTS(SELECT 1 FROM folders f JOIN accounts a ON a.id=f.account_id WHERE f.id=drafts.mirror_folder_id
             AND f.account_id=drafts.account_id AND f.uid_validity=drafts.mirror_uid_validity AND a.generation=drafts.mirror_generation
             AND f.selectable AND coalesce(f.role_override,f.role)='drafts')",
    )
    .bind(&copy.token)
    .execute(db)
    .await?
    .rows_affected();
    ensure!(marked == 1, "draft changed before upload");
    let result = session
        .append(&copy.wire_name, Some("(\\Draft \\Seen)"), None, wire)
        .await;
    if matches!(
        result,
        Err(Error::Bad(_) | Error::No(_) | Error::Validate(_))
    ) {
        sqlx::query("UPDATE drafts SET mirror_phase='ready' WHERE mirror_token=?")
            .bind(&copy.token)
            .execute(db)
            .await?;
    }
    // Any other failure leaves a durable intent. Reconciliation checks the
    // token even if the provider has delayed indexing or never stored the copy.
    Ok(result?)
}

async fn confirm(db: &SqlitePool, copy: &Copy, session: &mut Session<impl Wire>) -> Result<()> {
    let uids =
        transport::search(session, &format!("HEADER {COPY_HEADER} \"{}\"", copy.token)).await?;
    let mut verified = None;
    for uid in uids {
        let message = followup::fetch(session, uid, copy.uid_validity, true).await?;
        if message.as_ref().is_some_and(|message| {
            is_copy(message, &copy.token) && message.has("\\Draft") && !message.has("\\Deleted")
        }) {
            ensure!(
                verified.replace(uid).is_none(),
                "multiple saved copies share a draft token"
            );
        }
    }
    let uid = verified.context("Drafts folder has not confirmed the upload")?;
    sqlx::query(
        "UPDATE drafts SET mirror_phase='confirmed',mirror_uid=? WHERE mirror_token=? AND mirror_phase='append-pending'",
    )
    .bind(uid)
    .bind(&copy.token)
    .execute(db)
    .await?;
    Ok(())
}

fn is_copy(message: &followup::RemoteMessage, token: &str) -> bool {
    message
        .header
        .as_deref()
        .and_then(|header| MessageParser::default().parse_headers(header))
        .is_some_and(|header| {
            header
                .headers()
                .get(HeaderName::from(COPY_HEADER))
                .and_then(|field| std::str::from_utf8(field.raw_value()).ok())
                .map(str::trim)
                == Some(token)
        })
}

async fn removal_current(store: &Store, db: &SqlitePool, user: i64, copy: &Copy) -> Result<()> {
    let removable: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM drafts WHERE (mirror_previous->>'token'=?1 OR
            (mirror_token=?1 AND state IN ('discarded','sent','sent-unfiled'))) AND
            EXISTS(SELECT 1 FROM folders f JOIN accounts a ON f.account_id=a.id WHERE f.id=?2 AND f.uid_validity=?3 AND a.generation=?4 AND f.path=?5))",
    )
    .bind(&copy.token).bind(copy.folder_id).bind(copy.uid_validity).bind(copy.generation).bind(&copy.wire_name)
    .fetch_one(db)
    .await?;
    ensure!(
        removable && imap::active_user(store, user).await?,
        "draft changed before removal"
    );
    Ok(())
}

async fn remove(
    store: &Store,
    db: &SqlitePool,
    user: i64,
    copy: &Copy,
    session: &mut Session<impl Wire>,
) -> Result<()> {
    let uid = copy.uid.context("missing saved draft UID")?;
    if let Some(message) = followup::fetch(session, uid, copy.uid_validity, true).await? {
        ensure!(
            is_copy(&message, &copy.token),
            "saved draft identity changed"
        );
        if !message.has("\\Deleted") {
            removal_current(store, db, user, copy).await?;
            followup::write(
                session,
                &format!("UID STORE {uid} +FLAGS.SILENT (\\Deleted)"),
                copy.uid_validity,
            )
            .await?;
        }
        removal_current(store, db, user, copy).await?;
        followup::write(session, &format!("UID EXPUNGE {uid}"), copy.uid_validity).await?;
        ensure!(
            followup::fetch(session, uid, copy.uid_validity, false)
                .await?
                .is_none(),
            "saved draft is still present"
        );
    }
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::query("DELETE FROM placements WHERE folder_id=? AND uid_validity=? AND uid=?")
        .bind(copy.folder_id)
        .bind(copy.uid_validity)
        .bind(uid)
        .execute(&mut *tx)
        .await?;
    sqlx::query(CLEAR)
        .bind(&copy.token)
        .execute(&mut *tx)
        .await?;
    sqlx::query("UPDATE drafts SET mirror_previous=NULL WHERE mirror_previous->>'token'=?")
        .bind(&copy.token)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}
