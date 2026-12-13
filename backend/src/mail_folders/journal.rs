use anyhow::{Context, Result, ensure};
use sqlx::{FromRow, Sqlite, SqlitePool, Transaction};

use super::{INTERRUPTED, MailFolderResult, MailFolderState, Operation, provider::Failure};
use crate::imap::{Service, reconcile::Folder};

#[derive(FromRow)]
pub(super) struct Entry {
    pub request_id: String,
    #[sqlx(rename = "account_id")]
    pub service_id: i64,
    pub request: String,
    pub state: MailFolderState,
    changed_folders: i64,
    moved_messages: i64,
    error: Option<String>,
}

impl Entry {
    pub fn result(self) -> Result<MailFolderResult> {
        let operation: Operation = serde_json::from_str(&self.request)?;
        Ok(MailFolderResult {
            request_id: self.request_id,
            mail_account_id: self.service_id,
            action: operation.action(),
            path: operation.path().into(),
            destination: operation.destination().map(str::to_owned),
            state: self.state,
            changed_folders: self.changed_folders,
            moved_messages: self.moved_messages,
            error: self.error,
        })
    }
}

const LOOKUP:&str = "SELECT request_id,payload->>'accountId' AS account_id,payload->'request' AS request,
           state,coalesce(payload->>'changedFolders',0) AS changed_folders,coalesce(payload->>'movedMessages',0) AS moved_messages,error
          FROM actions WHERE type='folder' AND request_id=?";

pub(super) async fn load(db: &SqlitePool, id: &str) -> Result<Option<Entry>> {
    Ok(sqlx::query_as(LOOKUP).bind(id).fetch_optional(db).await?)
}

pub(super) enum Reservation {
    Existing(Entry),
    Blocked,
    Changed,
    New(Entry),
}

pub(super) async fn reserve(
    db: &SqlitePool,
    service: &Service,
    id: &str,
    request: &str,
    change: bool,
    folder_id: Option<i64>,
) -> Result<Reservation> {
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(entry) = sqlx::query_as(LOOKUP)
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?
    {
        return Ok(Reservation::Existing(entry));
    }
    if sqlx::query_scalar::<_, bool>("SELECT EXISTS(SELECT 1 FROM actions WHERE request_id=?)")
        .bind(id)
        .fetch_one(&mut *tx)
        .await?
    {
        return Ok(Reservation::Blocked);
    }
    if !current(&mut tx, service).await? {
        return Ok(Reservation::Changed);
    }
    if change {
        // A new identifier must not replay the same unresolved provider write.
        let pending: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM actions WHERE type='folder' AND payload->>'accountId'=?
             AND payload->>'generation'=? AND payload->'request'=? AND state IN ('running','uncertain'))",
        )
        .bind(service.id)
        .bind(service.generation)
        .bind(request)
        .fetch_one(&mut *tx)
        .await?;
        if pending {
            return Ok(Reservation::Blocked);
        }
    }
    sqlx::query(
        "INSERT INTO actions(id,request_id,type,payload,state,created_at,expires_at,finished_at)
         VALUES(?1,?1,'folder',json_object('accountId',?2,'generation',?3,'request',json(?4),'folderId',?7),
         ?5,unixepoch(),unixepoch()+210,CASE WHEN ?6 THEN NULL ELSE unixepoch() END)",
    )
    .bind(id).bind(service.id).bind(service.generation).bind(request)
    .bind(if change { MailFolderState::Running } else { MailFolderState::Unchanged })
    .bind(change).bind(folder_id).execute(&mut *tx).await?;
    let entry = sqlx::query_as(LOOKUP).bind(id).fetch_one(&mut *tx).await?;
    tx.commit().await?;
    Ok(Reservation::New(entry))
}

async fn current(tx: &mut Transaction<'_, Sqlite>, service: &Service) -> Result<bool> {
    Ok(
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM accounts WHERE id=? AND generation=?)")
            .bind(service.id)
            .bind(service.generation)
            .fetch_one(&mut **tx)
            .await?,
    )
}

async fn checkpoint<'a>(db: &'a SqlitePool, service: &Service) -> Result<Transaction<'a, Sqlite>> {
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    ensure!(
        current(&mut tx, service).await?,
        "mail account changed during folder operation"
    );
    Ok(tx)
}

pub(super) async fn interrupt(db: &SqlitePool, id: &str) -> Result<Entry> {
    finish(db, id, Some(Failure::Uncertain(INTERRUPTED))).await
}

pub(super) async fn finish(db: &SqlitePool, id: &str, failure: Option<Failure>) -> Result<Entry> {
    let entry = load(db, id)
        .await?
        .context("folder operation disappeared")?;
    let (state, error) = match failure {
        None => (MailFolderState::Applied, None),
        Some(Failure::Uncertain(error)) => (MailFolderState::Uncertain, Some(error)),
        Some(Failure::Stopped(error)) => {
            let state = if entry.changed_folders != 0 || entry.moved_messages != 0 {
                MailFolderState::Partial
            } else {
                MailFolderState::Failed
            };
            (state, Some(error))
        }
    };
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::query(
        "UPDATE action_items SET state='uncertain',error=? WHERE action_id=? AND state='writing'",
    )
    .bind(INTERRUPTED)
    .bind(id)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "UPDATE actions SET state=?, error=?, finished_at=unixepoch()
         WHERE type='folder' AND request_id=? AND state='running'",
    )
    .bind(state)
    .bind(error)
    .bind(id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    load(db, id).await?.context("folder operation disappeared")
}

async fn progress(
    tx: &mut Transaction<'_, Sqlite>,
    id: &str,
    folders: i64,
    messages: i64,
) -> Result<()> {
    let result = sqlx::query(
        "UPDATE actions SET payload=json_set(payload,'$.changedFolders',coalesce(payload->>'changedFolders',0)+?,
               '$.movedMessages',coalesce(payload->>'movedMessages',0)+?)
         WHERE type='folder' AND request_id=? AND state='running'",
    )
    .bind(folders).bind(messages).bind(id).execute(&mut **tx).await?;
    ensure!(result.rows_affected() == 1, "folder operation disappeared");
    if folders > 0 || messages > 0 {
        crate::live::publish(&mut **tx, crate::live::Topic::Mail).await?;
    }
    Ok(())
}

/// Capture cached placements before issuing MOVE. A provider can have additional,
/// as yet unsynchronized UIDs in the same batch.
pub(super) async fn stage_moves(
    db: &SqlitePool,
    service: &Service,
    id: &str,
    folder: &Folder,
    validity: u32,
    uids: &[u32],
) -> Result<Vec<(i64, u32, i64)>> {
    let mut tx = checkpoint(db, service).await?;
    let staged=sqlx::query_as(
        "INSERT INTO action_items(action_id,position,placement_id,message_id,account_id,account_generation,
            folder_id,source_path,uid_validity,uid,revision,state)
         SELECT ?1,(SELECT count(*) FROM action_items WHERE action_id=?1)+row_number() OVER (ORDER BY p.uid),
            p.id,p.message_id,f.account_id,?2,f.id,f.path,p.uid_validity,p.uid,p.revision,'writing'
         FROM placements p JOIN folders f ON f.id=p.folder_id
         WHERE f.account_id=?3 AND f.path=?4 AND p.uid_validity=?5 AND p.uid IN (SELECT value FROM json_each(?6))
         RETURNING placement_id,uid,revision")
        .bind(id).bind(service.generation).bind(service.id).bind(&folder.wire).bind(validity)
        .bind(sqlx::types::Json(uids)).fetch_all(&mut *tx).await?;
    tx.commit().await?;
    Ok(staged)
}

pub(super) async fn moved(
    db: &SqlitePool,
    service: &Service,
    id: &str,
    staged: Vec<(i64, u32, i64)>,
    pairs: &std::collections::HashMap<u32, u32>,
    trash: &Folder,
    validity: u32,
) -> Result<()> {
    let mut tx = checkpoint(db, service).await?;
    if !staged.is_empty() {
        let folder:i64=sqlx::query_scalar(
            "INSERT INTO folders(account_id,path,name,delimiter,selectable,role,special_use,uid_validity)
             VALUES(?,?,?,?,1,'trash',?,?) ON CONFLICT(account_id,path) DO UPDATE SET uid_validity=excluded.uid_validity
             WHERE folders.uid_validity IS NULL OR folders.uid_validity=excluded.uid_validity RETURNING id")
            .bind(service.id).bind(&trash.wire).bind(&trash.name).bind(&trash.delimiter).bind(trash.special_use).bind(validity)
            .fetch_one(&mut *tx).await?;
        for (placement, uid, revision) in staged {
            let target = pairs.get(&uid).context("missing MOVE mapping")?;
            let changed = sqlx::query(
                "UPDATE placements SET folder_id=?,uid_validity=?,uid=? WHERE id=? AND revision=?",
            )
            .bind(folder)
            .bind(validity)
            .bind(target)
            .bind(placement)
            .bind(revision)
            .execute(&mut *tx)
            .await?;
            ensure!(
                changed.rows_affected() == 1,
                "placement changed during folder deletion"
            );
            sqlx::query("UPDATE action_items SET state='done',after_revision=revision+1,
                after=json_object('folderId',?,'uidValidity',?,'uid',?) WHERE action_id=? AND placement_id=?")
                .bind(folder).bind(validity).bind(target).bind(id).bind(placement).execute(&mut *tx).await?;
        }
        sqlx::query("UPDATE folders SET message_count=message_count+? WHERE id=?")
            .bind(i64::try_from(pairs.len())?)
            .bind(folder)
            .execute(&mut *tx)
            .await?;
    }
    progress(&mut tx, id, 0, pairs.len().try_into()?).await?;
    tx.commit().await?;
    Ok(())
}

pub(super) async fn cached_validity(
    db: &SqlitePool,
    service: i64,
    wire: &str,
) -> Result<Option<u32>> {
    let value: Option<Option<u32>> =
        sqlx::query_scalar("SELECT uid_validity FROM folders WHERE account_id=? AND path=?")
            .bind(service)
            .bind(wire)
            .fetch_optional(db)
            .await?;
    Ok(value.flatten())
}

async fn forget(tx: &mut Transaction<'_, Sqlite>, service: i64, wire: &str) -> Result<()> {
    sqlx::query("DELETE FROM folders WHERE account_id=? AND path=?")
        .bind(service)
        .bind(wire)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

async fn forget_tree(
    tx: &mut Transaction<'_, Sqlite>,
    service: i64,
    wire: &str,
    delimiter: Option<&str>,
) -> Result<()> {
    let prefix = delimiter
        .filter(|delimiter| !delimiter.is_empty())
        .map(|delimiter| format!("{wire}{delimiter}"));
    sqlx::query(
        "DELETE FROM folders WHERE account_id=?
         AND (path=? OR substr(path,1,length(?))=?)",
    )
    .bind(service)
    .bind(wire)
    .bind(&prefix)
    .bind(&prefix)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(super) async fn deleted(
    db: &SqlitePool,
    service: &Service,
    id: &str,
    folder: &Folder,
    final_tree: bool,
) -> Result<()> {
    let mut tx = checkpoint(db, service).await?;
    if final_tree {
        forget_tree(
            &mut tx,
            service.id,
            &folder.wire,
            folder.delimiter.as_deref(),
        )
        .await?;
    } else {
        forget(&mut tx, service.id, &folder.wire).await?;
    }
    progress(&mut tx, id, 1, 0).await?;
    tx.commit().await?;
    Ok(())
}

async fn insert(
    tx: &mut Transaction<'_, Sqlite>,
    service: i64,
    folder: &Folder,
    validity: Option<u32>,
) -> Result<()> {
    sqlx::query(
        "INSERT INTO folders(account_id,path,name,delimiter,selectable,role,special_use,uid_validity)
         VALUES (?,?,?,?,?,?,?,?)",
    )
    .bind(service).bind(&folder.wire).bind(&folder.name).bind(&folder.delimiter)
    .bind(folder.selectable).bind(folder.role).bind(folder.special_use).bind(validity)
    .execute(&mut **tx).await?;
    Ok(())
}

pub(super) async fn created(
    db: &SqlitePool,
    service: &Service,
    id: &str,
    folder: &Folder,
) -> Result<()> {
    let mut tx = checkpoint(db, service).await?;
    // The target did not exist in the preflight LIST. Any cache row belongs
    // to an older mailbox at the same path.
    forget(&mut tx, service.id, &folder.wire).await?;
    insert(&mut tx, service.id, folder, None).await?;
    progress(&mut tx, id, 1, 0).await?;
    tx.commit().await?;
    Ok(())
}

pub(super) struct Rename<'a> {
    pub old_wire: &'a str,
    pub new_folder: &'a Folder,
    pub validity: Option<u32>,
}

pub(super) async fn renamed(
    db: &SqlitePool,
    service: &Service,
    id: &str,
    root: &Folder,
    destination: &str,
    changes: &[Rename<'_>],
) -> Result<()> {
    let mut tx = checkpoint(db, service).await?;
    // The destination subtree was absent in the provider snapshot before
    // RENAME. Cached rows there belong to an older hierarchy.
    forget_tree(&mut tx, service.id, destination, root.delimiter.as_deref()).await?;
    for change in changes {
        let folder = change.new_folder;
        let previous: Option<(i64, Option<u32>)> =
            sqlx::query_as("SELECT id,uid_validity FROM folders WHERE account_id=? AND path=?")
                .bind(service.id)
                .bind(change.old_wire)
                .fetch_optional(&mut *tx)
                .await?;
        if let Some((id, old_validity)) = previous {
            let current = folder.selectable && old_validity == change.validity;
            if !current {
                sqlx::query("DELETE FROM placements WHERE folder_id=?")
                    .bind(id)
                    .execute(&mut *tx)
                    .await?;
                sqlx::query("DELETE FROM folder_watches WHERE folder_id=?")
                    .bind(id)
                    .execute(&mut *tx)
                    .await?;
            }
            sqlx::query(
                "UPDATE folders SET path=?,name=?,delimiter=?,selectable=?,role=?,special_use=?,
                 uid_validity=?, message_count=CASE WHEN ? THEN message_count ELSE 0 END,
                 synced_at=CASE WHEN ? THEN synced_at ELSE NULL END,
                 arrival_high_uid=CASE WHEN ? THEN arrival_high_uid ELSE NULL END,
                 highest_modseq=CASE WHEN ? THEN highest_modseq END, full_synced_at=CASE WHEN ? THEN full_synced_at END WHERE id=?",
            )
            .bind(&folder.wire).bind(&folder.name).bind(&folder.delimiter).bind(folder.selectable)
            .bind(folder.role).bind(folder.special_use).bind(change.validity)
            .bind(current).bind(current).bind(current).bind(current).bind(current).bind(id).execute(&mut *tx).await?;
        } else {
            insert(&mut tx, service.id, folder, change.validity).await?;
        }
    }
    forget_tree(&mut tx, service.id, &root.wire, root.delimiter.as_deref()).await?;
    progress(&mut tx, id, changes.len().try_into()?, 0).await?;
    tx.commit().await?;
    Ok(())
}
