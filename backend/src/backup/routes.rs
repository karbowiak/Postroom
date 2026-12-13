//! The administrators' backup routes: the backup state for Settings → System, and Back up now.

use aide::axum::{ApiRouter, routing::get_with};
use axum::{Json, extract::State, http::StatusCode};
use schemars::JsonSchema;
use serde::Serialize;

use super::{
    scheduled::{self, LOCK, Status, Trigger},
    settings::Settings,
};
use crate::{
    api::{ApiError, Server},
    auth::{Role, Session},
    storage,
};

pub(crate) fn routes() -> ApiRouter<Server> {
    ApiRouter::new().api_route(
        "/api/admin/backups",
        get_with(backup_status, |op| {
            op.summary("Read the backup state.").description(
                "Returns where backups go, whether archives are encrypted with age, the schedule, \
                 whether a backup runs or waits in the queue, the last success with its archive's size, \
                 the last failure with its category, the next scheduled run and the latest runs. \
                 The answer names no credential. \
                 Only administrators can call this operation. Other users receive 403.",
            )
        })
        .post_with(request_backup, |op| {
            op.summary("Back up the server now.")
                .description(
                    "Queues a backup to the configured destinations and answers with 202 and the job's ID. \
                     When a backup already waits in the queue, the answer names that job. \
                     The audit log records the request. \
                     Only administrators can call this operation. \
                     It needs a proof of identity from the last ten minutes (`POST /api/account/verify`); \
                     without one it returns 403 with the code `verification-required`. \
                     Returns 409 when no backup destination is set, or when a backup runs now.",
                )
                .response::<202, Json<BackupQueued>>()
        }),
    )
}

/// A queued backup.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct BackupQueued {
    /// The River job ID of the backup.
    job_id: i64,
}

fn administrator(session: &Session) -> Result<(), ApiError> {
    if session.role() == Role::Admin {
        Ok(())
    } else {
        Err(ApiError(
            StatusCode::FORBIDDEN,
            "Administrators only.".into(),
        ))
    }
}

async fn backup_status(
    State(server): State<Server>,
    session: Session,
) -> Result<Json<Status>, ApiError> {
    administrator(&session)?;
    Ok(Json(
        scheduled::status(&server.store)
            .await
            .map_err(ApiError::internal)?,
    ))
}

async fn request_backup(
    State(server): State<Server>,
    session: Session,
) -> Result<(StatusCode, Json<BackupQueued>), ApiError> {
    administrator(&session)?;
    // A backup copies every user's data.
    session.require_recent_proof()?;
    let root = server.store.root();
    let settings = Settings::from_env(root).map_err(ApiError::internal)?;
    if !settings.configured() {
        return Err(ApiError::conflict(
            "Set a backup destination first: POSTROOM_BACKUP_DIR or POSTROOM_BACKUP_S3_URL.",
        ));
    }
    if storage::role_locked(root, LOCK).map_err(ApiError::internal)? {
        return Err(ApiError::conflict("A backup runs now."));
    }
    let mut tx = riverqueue::database::begin_sqlite_write(&server.store.server)
        .await
        .map_err(ApiError::internal)?;
    if session.require_live(&mut tx).await? != Role::Admin {
        return Err(ApiError(
            StatusCode::FORBIDDEN,
            "Administrators only.".into(),
        ));
    }
    let (job_id, _) = scheduled::enqueue(&mut tx, &server.queue, Trigger::Requested)
        .await
        .map_err(ApiError::internal)?;
    crate::auth::audit(&mut tx, session.user_id(), "backup.request", None, "").await?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok((StatusCode::ACCEPTED, Json(BackupQueued { job_id })))
}
