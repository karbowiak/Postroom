use sqlx::{FromRow, types::Json as SqlJson};

use super::*;
use journal::{
    Destination, Intent, Review, action_by_request, blocked, conflict, insert_action, source,
};

/// Reverse the verified changes of a completed mail action. Flag undo requires IMAP CONDSTORE.
pub(super) async fn undo(
    Actor(user): Actor,
    State(server): State<Server>,
    request_source: RequestSource,
    path: ActionResource,
    Body(input): Body<MailActionUndoRequest>,
) -> Result<Json<MailActionResult>, ApiError> {
    let id = MailActionPath::parse(path, "A valid operation ID is required.")?;
    Ok(Json(
        undo_action(server, user, request_source, &id, input).await?,
    ))
}

#[derive(FromRow)]
struct Original {
    payload: SqlJson<MailActionRequest>,
    finished_at: Option<i64>,
    undo_of: Option<String>,
}

#[derive(FromRow)]
struct Applied {
    placement_id: i64,
    message_id: i64,
    before_place: SqlJson<MailActionLocation>,
    after_place: SqlJson<MailActionLocation>,
    service_generation: Option<i64>,
    after_revision: Option<i64>,
    source_wire_name: Option<String>,
}

fn reverse(kind: MailActionKind) -> MailActionKind {
    match kind {
        MailActionKind::Read => MailActionKind::Unread,
        MailActionKind::Unread => MailActionKind::Read,
        MailActionKind::Flag => MailActionKind::Unflag,
        MailActionKind::Unflag => MailActionKind::Flag,
        _ => MailActionKind::Move,
    }
}

pub(super) async fn reserve(
    db: &SqlitePool,
    original: &str,
    key: &str,
) -> Result<(Reservation, MailActionKind), ApiError> {
    let mut tx = db
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(ApiError::internal)?;
    let action: Original =
        sqlx::query_as("SELECT payload,finished_at,undo_of FROM actions WHERE id=? AND type IN ('message','transfer','triage-batch')")
            .bind(original)
            .fetch_optional(&mut *tx)
            .await
            .map_err(ApiError::internal)?
            .ok_or_else(|| ApiError(StatusCode::NOT_FOUND, "Mail action not found.".into()))?;
    let kind = reverse(action.payload.action);
    if let Some((id, _, undo_of, _)) = action_by_request(&mut tx, key)
        .await
        .map_err(ApiError::internal)?
    {
        if undo_of.as_deref() != Some(original) {
            return Err(conflict(
                "This request ID belongs to a different mail action.",
            ));
        }
        return Ok((Reservation::Existing(id), kind));
    }
    if journal::request_taken(&mut tx, key).await? {
        return Err(conflict("This request ID belongs to another operation."));
    }
    // Retry with a new key only if the previous undo definitely wrote nothing.
    let existing: Option<String> = sqlx::query_scalar(
        "SELECT a.id FROM actions a WHERE a.undo_of=? AND
           (a.finished_at IS NULL OR EXISTS(
             SELECT 1 FROM action_items i WHERE i.action_id=a.id AND i.state IN ('done','uncertain')
           ))",
    )
    .bind(original)
    .fetch_optional(&mut *tx)
    .await
    .map_err(ApiError::internal)?;
    if let Some(id) = existing {
        return Ok((Reservation::Existing(id), kind));
    }
    if action.finished_at.is_none() || action.undo_of.is_some() {
        return Err(conflict("This action cannot be undone."));
    }
    let applied: Vec<Applied> = sqlx::query_as(
        "SELECT placement_id,message_id,before AS before_place,after AS after_place,account_generation AS service_generation,after_revision,source_path AS source_wire_name
         FROM action_items WHERE action_id=? AND state='done' ORDER BY position",
    )
    .bind(original).fetch_all(&mut *tx).await.map_err(ApiError::internal)?;
    let mut plans = Vec::new();
    for item in applied {
        let (before, after) = (item.before_place.0, item.after_place.0);
        let changed = if let Some((flag, _)) = kind.flag() {
            before.flags.iter().any(|value| value == flag)
                != after.flags.iter().any(|value| value == flag)
        } else {
            before.folder_id != after.folder_id
        };
        if !changed {
            continue;
        }
        let (Some(generation), Some(revision), Some(wire_name)) = (
            item.service_generation,
            item.after_revision,
            item.source_wire_name,
        ) else {
            return Err(conflict(
                "This action was recorded without enough state to undo safely.",
            ));
        };
        let Some(source) = source(&mut tx, item.placement_id)
            .await
            .map_err(ApiError::internal)?
        else {
            return Err(conflict(STALE_REVIEW));
        };
        if source.message_id != item.message_id
            || source.revision != revision
            || source.place(source.flags.0.clone()) != after
            || blocked(&mut tx, &source, kind == MailActionKind::Move, true)
                .await
                .map_err(ApiError::internal)?
        {
            return Err(conflict(STALE_REVIEW));
        }
        if before.mail_account_id != after.mail_account_id {
            let transfer = transfer::undo_plan(
                &mut tx, original, &source, &before, &after, generation, wire_name,
            )
            .await?;
            plans.push(Plan {
                source,
                target: None,
                review: Some(Review::Undo),
                transfer: Some(transfer),
            });
            continue;
        }
        if source.generation != generation {
            return Err(conflict(STALE_REVIEW));
        }
        let target = if kind == MailActionKind::Move {
            let folder: Destination = sqlx::query_as(
                "SELECT id,uid_validity,name,path AS wire_name FROM folders
                 WHERE (id,account_id,uid_validity,name,path)=(?,?,?,?,?) AND selectable=1",
            )
            .bind(before.folder_id)
            .bind(before.mail_account_id)
            .bind(before.uid_validity)
            .bind(&before.folder)
            .bind(wire_name)
            .fetch_optional(&mut *tx)
            .await
            .map_err(ApiError::internal)?
            .ok_or_else(|| conflict(STALE_REVIEW))?;
            Some(folder)
        } else {
            if wire_name != source.wire_name {
                return Err(conflict(STALE_REVIEW));
            }
            None
        };
        plans.push(Plan {
            source,
            target,
            review: Some(Review::Undo),
            transfer: None,
        });
    }
    if plans.is_empty() {
        return Err(conflict("This action has no verified changes to undo."));
    }
    let input = MailActionRequest {
        action: kind,
        message_ids: plans.iter().map(|plan| plan.source.placement_id).collect(),
        folder: None,
        mail_account_id: None,
        request_id: key.into(),
    };
    let id = insert_action(&mut tx, Intent::Undo(&input, original), &plans, &[])
        .await
        .map_err(ApiError::internal)?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok((Reservation::New { id, plans }, kind))
}
