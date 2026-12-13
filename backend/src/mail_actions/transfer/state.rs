use sqlx::{FromRow, types::Json};

use super::*;
use journal::{Source, conflict};

/// Last step a cross-account transfer recorded.
///
/// A move runs `planned`, `appending`, `append-confirmed`, `preserving-source`, then
/// `source-preserved`. An undo runs `planned`, `restoring-original`, `original-restored`,
/// `trashing-copy`, then `copy-trashed`. A phase that ends in `-ing` means a server write
/// started without confirmation.
#[derive(Clone, Copy, Debug, Serialize, JsonSchema, sqlx::Type)]
#[serde(rename_all = "kebab-case")]
#[sqlx(rename_all = "kebab-case")]
pub(super) enum Phase {
    Planned,
    Appending,
    AppendConfirmed,
    PreservingSource,
    SourcePreserved,
    RestoringOriginal,
    OriginalRestored,
    TrashingCopy,
    CopyTrashed,
}

#[derive(FromRow)]
pub(super) struct Record {
    pub plan: Json<Plan>,
    pub phase: Phase,
    pub digest: Option<String>,
    pub destination_place: Option<Json<MailActionLocation>>,
    pub retained_placement_id: Option<i64>,
    pub retained_place: Option<Json<MailActionLocation>>,
}

pub(in crate::mail_actions) async fn exists(
    tx: &mut Transaction<'_, Sqlite>,
    action: &str,
) -> Result<bool> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM action_items WHERE action_id=? AND detail IS NOT NULL)",
    )
    .bind(action)
    .fetch_one(&mut **tx)
    .await?)
}

pub(in crate::mail_actions) async fn insert(
    tx: &mut Transaction<'_, Sqlite>,
    action: &str,
    message: i64,
    plan: &Plan,
) -> Result<()> {
    sqlx::query("UPDATE action_items SET detail=json_object('plan',json(?),'phase','planned') WHERE action_id=? AND placement_id=?")
        .bind(Json(plan)).bind(action).bind(message)
        .execute(&mut **tx).await?;
    Ok(())
}

pub(in crate::mail_actions) async fn blocks(
    tx: &mut Transaction<'_, Sqlite>,
    source: &Source,
) -> Result<bool> {
    // A sync can rebuild a cache row under a new ID. An uncertain transfer
    // still fences the provider locators we know about.
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM action_items i
         WHERE i.state='uncertain' AND i.detail IS NOT NULL AND (
           (i.account_id,i.account_generation,i.folder_id,i.uid_validity,i.uid)=(?1,?2,?3,?4,?5)
           OR (json_extract(i.detail,'$.plan.destination.service_id'),json_extract(i.detail,'$.plan.destination.generation'),
               json_extract(i.detail,'$.destination_place.folderId'),
               CAST(json_extract(i.detail,'$.destination_place.uidValidity') AS INTEGER),
               json_extract(i.detail,'$.destination_place.uid'))=(?1,?2,?3,?4,?5)
           OR (i.account_id,i.account_generation,json_extract(i.detail,'$.retained_place.folderId'),
               CAST(json_extract(i.detail,'$.retained_place.uidValidity') AS INTEGER),
               json_extract(i.detail,'$.retained_place.uid'))=(?1,?2,?3,?4,?5)
           OR (json_extract(i.detail,'$.plan.destination.service_id'),json_extract(i.detail,'$.plan.restore.folder.generation'),
               json_extract(i.detail,'$.plan.restore.place.folderId'),
               CAST(json_extract(i.detail,'$.plan.restore.place.uidValidity') AS INTEGER),
               json_extract(i.detail,'$.plan.restore.place.uid'))=(?1,?2,?3,?4,?5)
         ))")
        .bind(source.service_id).bind(source.generation).bind(source.folder_id)
        .bind(source.uid_validity).bind(source.uid).fetch_one(&mut **tx).await?)
}

pub(super) async fn folder(
    tx: &mut Transaction<'_, Sqlite>,
    account: i64,
    name: Option<&str>,
) -> Result<Option<AccountFolder>> {
    let rows: Vec<(i64, i64, u32, String, String)> = sqlx::query_as(
        "SELECT s.generation,f.id,f.uid_validity,f.name,f.path
         FROM folders f JOIN accounts s ON s.id=f.account_id
         WHERE s.id=? AND f.selectable=1 AND f.uid_validity IS NOT NULL AND
           CASE WHEN ? IS NOT NULL THEN ? IN (f.name,f.path)
                ELSE coalesce(f.role_override,f.role)='trash' END
         LIMIT 2",
    )
    .bind(account)
    .bind(name)
    .bind(name)
    .fetch_all(&mut **tx)
    .await?;
    let [(generation, id, uid_validity, name, wire_name)] = rows.as_slice() else {
        return Ok(None);
    };
    Ok(Some(AccountFolder {
        service_id: account,
        generation: *generation,
        folder: Destination {
            id: *id,
            uid_validity: *uid_validity,
            name: name.clone(),
            wire_name: wire_name.clone(),
        },
    }))
}

pub(super) async fn trash(
    tx: &mut Transaction<'_, Sqlite>,
    account: i64,
) -> Result<AccountFolder, ApiError> {
    folder(tx, account, None)
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| {
            conflict("The mail account needs a synchronized Trash folder to preserve its message.")
        })
}

pub(super) async fn current_folder(
    tx: &mut Transaction<'_, Sqlite>,
    place: &AccountFolder,
) -> Result<bool> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM folders f JOIN accounts s ON s.id=f.account_id
          WHERE (s.id,s.generation,f.id,f.uid_validity,f.name,f.path)=(?,?,?,?,?,?) AND f.selectable=1)")
        .bind(place.service_id).bind(place.generation).bind(place.folder.id).bind(place.folder.uid_validity)
        .bind(&place.folder.name).bind(&place.folder.wire_name).fetch_one(&mut **tx).await?)
}

pub(super) async fn current_trash(
    tx: &mut Transaction<'_, Sqlite>,
    place: &AccountFolder,
) -> Result<bool> {
    Ok(folder(tx, place.service_id, None)
        .await?
        .is_some_and(|trash| trash.generation == place.generation && trash.folder == place.folder))
}

pub(in crate::mail_actions) async fn undo_plan(
    tx: &mut Transaction<'_, Sqlite>,
    action: &str,
    source: &Source,
    before: &MailActionLocation,
    after: &MailActionLocation,
    generation: i64,
    wire_name: String,
) -> Result<Plan, ApiError> {
    let row: Record = sqlx::query_as(
        "SELECT detail->'plan' AS plan,detail->>'phase' AS phase,detail->>'digest' AS digest,
          detail->'destination_place' AS destination_place,detail->'retained_place' AS retained_place,detail->>'retained_placement_id' AS retained_placement_id FROM action_items
          WHERE action_id=? AND placement_id=? AND detail->>'phase'='source-preserved'",
    )
    .bind(action)
    .bind(source.placement_id)
    .fetch_optional(&mut **tx)
    .await
    .map_err(ApiError::internal)?
    .ok_or_else(|| conflict("This action lacks a verified transfer to undo."))?;
    let plan = row.plan.0;
    let Some((Json(retained), digest)) = row.retained_place.zip(row.digest) else {
        return Err(conflict("This action lacks a verified preserved original."));
    };
    if plan.restore.is_some()
        || plan.destination.generation != source.generation
        || plan.destination.folder.wire_name != source.wire_name
        || row.destination_place.as_ref().map(|place| &place.0) != Some(after)
        || plan.trash.generation != generation
        || plan.trash.place(retained.uid, before.flags.clone()) != retained
    {
        return Err(conflict(STALE_REVIEW));
    }
    let destination = AccountFolder {
        service_id: before.mail_account_id,
        generation,
        folder: Destination {
            id: before.folder_id,
            name: before.folder.clone(),
            wire_name,
            uid_validity: before.uid_validity,
        },
    };
    let undo = Plan {
        destination,
        trash: trash(tx, source.service_id).await?,
        restore: Some(Restore {
            placement_id: row
                .retained_placement_id
                .ok_or_else(|| conflict(STALE_REVIEW))?,
            folder: plan.trash,
            place: retained,
            digest,
        }),
    };
    if !undo.current(tx).await.map_err(ApiError::internal)? {
        return Err(conflict(STALE_REVIEW));
    }
    Ok(undo)
}

pub(super) async fn begin(execution: &Execution<'_>, phase: Phase, digest: &str) -> Result<()> {
    ensure!(
        imap::active_user(&execution.server.store, execution.user).await?,
        "user disabled"
    );
    let mut tx = execution.db.begin_with("BEGIN IMMEDIATE").await?;
    ensure!(
        journal::mark_writing_tx(&mut tx, execution.id, execution.action, &execution.before)
            .await?,
        "the cached transfer changed before writing"
    );
    let cached_digest: Option<String> = sqlx::query_scalar(
        "SELECT CASE WHEN identity NOT LIKE 'header:%' THEN identity END FROM messages WHERE id=?",
    )
    .bind(execution.action.source.message_id)
    .fetch_one(&mut *tx)
    .await?;
    ensure!(
        cached_digest.is_none_or(|value| value == digest),
        "the provider returned different MIME for the recorded UID"
    );
    let changed = sqlx::query(
        "UPDATE action_items SET detail=json_set(detail,'$.phase',?,'$.digest',?) WHERE action_id=? AND placement_id=? AND detail->>'phase'='planned'")
        .bind(phase).bind(digest).bind(execution.id).bind(execution.action.source.placement_id)
        .execute(&mut *tx).await?.rows_affected();
    ensure!(changed == 1, "transfer intent was not recorded");
    if execution.plan.restore.is_none() {
        let destination = &execution.plan.destination;
        // An APPEND bypasses the destination provider's inbound delivery
        // boundary, even when the MIME carries an Authentication-Results header.
        sqlx::query(
            "INSERT INTO reporter_observations(account_id,generation,digest,observed_at,imported)
             VALUES(?,?,?,unixepoch()*1000,1) ON CONFLICT DO NOTHING",
        )
        .bind(destination.service_id)
        .bind(destination.generation)
        .bind(digest)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(())
}

pub(super) async fn advance(
    execution: &Execution<'_>,
    prior: Phase,
    next: Phase,
    destination: Option<&MailActionLocation>,
    retained: Option<&MailActionLocation>,
) -> Result<()> {
    let mut tx = execution.db.begin_with("BEGIN IMMEDIATE").await?;
    transition(&mut tx, execution, prior, next, destination, retained).await?;
    tx.commit().await?;
    Ok(())
}

pub(super) async fn authorize_cleanup(
    execution: &Execution<'_>,
    prior: Phase,
    next: Phase,
) -> Result<()> {
    let mut tx = execution.db.begin_with("BEGIN IMMEDIATE").await?;
    ensure!(
        journal::current(&mut tx, execution.id, execution.action, "writing").await?,
        "the cached transfer changed before source preservation"
    );
    transition(&mut tx, execution, prior, next, None, None).await?;
    tx.commit().await?;
    Ok(())
}

async fn transition(
    tx: &mut Transaction<'_, Sqlite>,
    execution: &Execution<'_>,
    prior: Phase,
    next: Phase,
    destination: Option<&MailActionLocation>,
    retained: Option<&MailActionLocation>,
) -> Result<()> {
    let changed = sqlx::query(
        "UPDATE action_items SET detail=json_patch(json_set(detail,'$.phase',?),json_object(
          'destination_place',json(coalesce(?,detail->'destination_place')),
          'retained_place',json(coalesce(?,detail->'retained_place'))))
          WHERE action_id=? AND placement_id=? AND detail->>'phase'=?",
    )
    .bind(next)
    .bind(destination.map(Json))
    .bind(retained.map(Json))
    .bind(execution.id)
    .bind(execution.action.source.placement_id)
    .bind(prior)
    .execute(&mut **tx)
    .await?
    .rows_affected();
    ensure!(changed == 1, "transfer phase changed");
    Ok(())
}

async fn collision(
    tx: &mut Transaction<'_, Sqlite>,
    location: &MailActionLocation,
) -> Result<bool> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM placements WHERE (folder_id,uid_validity,uid)=(?,?,?))",
    )
    .bind(location.folder_id)
    .bind(location.uid_validity)
    .bind(location.uid)
    .fetch_one(&mut **tx)
    .await?)
}

pub(super) async fn complete(
    execution: &Execution<'_>,
    after: &MailActionLocation,
    retained: &MailActionLocation,
) -> Result<()> {
    let mut tx = execution.db.begin_with("BEGIN IMMEDIATE").await?;
    ensure!(
        journal::current(&mut tx, execution.id, execution.action, "writing").await?,
        "cache changed after the remote transfer"
    );
    if let Some(restore) = &execution.plan.restore {
        // The restored UID takes over the selected placement. Consume the
        // exact preserved copy before updating it, even if it stayed in Trash.
        let removed =
            sqlx::query("DELETE FROM placements WHERE id=? AND message_id=? AND revision=0")
                .bind(restore.placement_id)
                .bind(execution.action.source.message_id)
                .execute(&mut *tx)
                .await?;
        ensure!(removed.rows_affected() == 1, "preserved placement changed");
    }
    ensure!(
        !collision(&mut tx, after).await?,
        "destination is already indexed"
    );
    if execution.before.folder_id != retained.folder_id {
        update_counts(&mut tx, execution.before.folder_id, retained.folder_id).await?;
    }
    match &execution.plan.restore {
        Some(restore) if restore.place.folder_id != after.folder_id => {
            update_counts(&mut tx, restore.place.folder_id, after.folder_id).await?;
        }
        Some(_) => (),
        None => {
            sqlx::query("UPDATE folders SET message_count=message_count+1 WHERE id=?")
                .bind(after.folder_id)
                .execute(&mut *tx)
                .await?;
        }
    }
    journal::store_change(
        &mut tx,
        execution.id,
        execution.action,
        &execution.before,
        after,
    )
    .await?;
    let retained_id =
        journal::write_placement(&mut tx, retained, &execution.action.source, true).await?;
    sqlx::query("UPDATE action_items SET detail=json_set(detail,'$.retained_placement_id',?) WHERE action_id=? AND placement_id=?")
        .bind(retained_id).bind(execution.id).bind(execution.action.source.placement_id).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(())
}

async fn update_counts(tx: &mut Transaction<'_, Sqlite>, from: i64, to: i64) -> Result<()> {
    sqlx::query(
        "UPDATE folders SET message_count=CASE WHEN id=? THEN message_count+1 ELSE max(0,message_count-1) END
          WHERE id IN (?,?)")
        .bind(to).bind(from).bind(to).execute(&mut **tx).await?;
    Ok(())
}
