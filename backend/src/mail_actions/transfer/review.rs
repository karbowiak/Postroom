use sqlx::FromRow;

use super::*;
use state::{Phase, Record};

pub(in crate::mail_actions) fn routes() -> ApiRouter<Server> {
    ApiRouter::new().api_route(
        "/api/actions/{id}/transfers/{placement_id}",
        get_with(review_transfer, |op| {
            op.summary("Check the server locations of a cross-account move.")
                .description(
                    "Checks each recorded location of one copy in a finished cross-account move: source, destination, source Trash and any restore folder. \
                     The request only reads from IMAP and never resumes the transfer. \
                     A location with `unconfirmed-uid` needs manual review. \
                     Returns 404 when the copy has no transfer in the action and 409 while the transfer is running.",
                )
        }),
    )
}

/// Path to one copy in a cross-account move.
#[derive(Deserialize, JsonSchema)]
struct TransferPath {
    /// Mail action UUID.
    id: String,
    /// Placement ID of the source copy in the action.
    placement_id: i64,
}

/// What the mail servers hold at each recorded location of a cross-account move.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct TransferReview {
    /// Mail action UUID.
    action_id: String,
    /// Placement ID of the source copy.
    placement_id: i64,
    /// Last step the transfer recorded.
    phase: Phase,
    /// The original copy in the source account.
    source: TransferObservation,
    /// The new copy in the destination account.
    destination: TransferObservation,
    /// The source account's Trash, which keeps the original copy after the move.
    source_trash: TransferObservation,
    /// For an undo, the folder that held the copy being restored. Null otherwise.
    restoring_from: Option<TransferObservation>,
}

/// One recorded location and what the server holds there.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct TransferObservation {
    /// Mail account of the location.
    mail_account_id: i64,
    /// Local folder ID.
    folder_id: i64,
    /// Folder display name.
    folder: String,
    /// IMAP UIDVALIDITY recorded for the folder.
    uid_validity: u32,
    /// IMAP UID recorded for the copy, or null when the server never confirmed it.
    uid: Option<u32>,
    /// Result of the check at this location.
    presence: TransferPresence,
}

/// Result of checking one location.
///
/// - `present`: the copy is at the recorded UID.
/// - `missing`: the folder is current, but the UID holds no message.
/// - `unconfirmed-uid`: no UID was recorded, so review the folder by hand.
/// - `folder-changed`: the folder was renamed, removed or reset.
/// - `unavailable`: the server could not be checked in time.
#[derive(Clone, Copy, Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
enum TransferPresence {
    Present,
    Missing,
    UnconfirmedUid,
    FolderChanged,
    Unavailable,
}

#[derive(FromRow)]
struct ReviewRow {
    finished_at: Option<i64>,
    service_id: i64,
    service_generation: i64,
    folder_id: i64,
    uid_validity: u32,
    uid: u32,
    source_wire_name: String,
    source_folder: String,
    #[sqlx(flatten)]
    record: Record,
}

/// Check the exact recorded provider locations. An unconfirmed UID requires manual review.
/// This request only reads from IMAP and never resumes a transfer.
async fn review_transfer(
    Actor(user): Actor,
    State(server): State<Server>,
    source: RequestSource,
    path: Result<Path<TransferPath>, PathRejection>,
) -> Result<Json<TransferReview>, ApiError> {
    let Path(path) = path.map_err(|_| bad("A valid operation ID and message ID are required."))?;
    let id = uuid(&path.id, "A valid operation ID is required.")?;
    if path.placement_id <= 0 {
        return Err(bad("A valid message ID is required."));
    }
    rate_limit_for(
        &server.store,
        source,
        &format!("mail-actions-{user}"),
        180,
        60_000,
    )
    .await?;
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let db = &mailbox.db;
    journal::expire(db).await.map_err(ApiError::internal)?;
    let row: ReviewRow = sqlx::query_as(
        "SELECT a.finished_at,i.account_id AS service_id,i.account_generation AS service_generation,i.folder_id,i.uid_validity,i.uid,
            i.source_path AS source_wire_name,COALESCE(i.before->>'folder',f.name,i.source_path) AS source_folder,
            i.detail->'plan' AS plan,i.detail->>'phase' AS phase,i.detail->>'digest' AS digest,
            i.detail->'destination_place' AS destination_place,i.detail->'retained_place' AS retained_place,i.detail->>'retained_placement_id' AS retained_placement_id
        FROM action_items i JOIN actions a ON a.id=i.action_id
        LEFT JOIN folders f ON (f.id,f.account_id)=(i.folder_id,i.account_id)
        WHERE i.action_id=? AND i.placement_id=? AND i.detail IS NOT NULL")
        .bind(&id).bind(path.placement_id).fetch_optional(db).await.map_err(ApiError::internal)?
        .ok_or_else(|| ApiError(StatusCode::NOT_FOUND, "Mail transfer not found.".into()))?;
    if row.finished_at.is_none() {
        return Err(journal::conflict("The transfer is still running."));
    }
    let original = AccountFolder {
        service_id: row.service_id,
        generation: row.service_generation,
        folder: Destination {
            id: row.folder_id,
            uid_validity: row.uid_validity,
            name: row.source_folder,
            wire_name: row.source_wire_name,
        },
    };
    let plan = row.record.plan.0;
    let after_uid = row.record.destination_place.map(|place| place.0.uid);
    let retained_uid = row
        .record
        .retained_place
        .map(|place| place.0.uid)
        .or_else(|| (original.folder.id == plan.trash.folder.id).then_some(row.uid));
    let (observed_source, observed_destination) = tokio::join!(
        observe_account(
            &server,
            user,
            db,
            &original,
            [
                Some((&original, Some(row.uid))),
                Some((&plan.trash, retained_uid))
            ]
        ),
        observe_account(
            &server,
            user,
            db,
            &plan.destination,
            [
                Some((&plan.destination, after_uid)),
                plan.restore
                    .as_ref()
                    .map(|restore| (&restore.folder, Some(restore.place.uid)))
            ]
        ),
    );
    let [source, source_trash] = observed_source;
    let [destination, restoring_from] = observed_destination;
    Ok(Json(TransferReview {
        action_id: id,
        placement_id: path.placement_id,
        phase: row.record.phase,
        source: source.expect("source observation"),
        destination: destination.expect("destination observation"),
        source_trash: source_trash.expect("Trash observation"),
        restoring_from,
    }))
}

async fn observe_account(
    server: &Server,
    user: i64,
    db: &SqlitePool,
    account: &AccountFolder,
    locations: [Option<(&AccountFolder, Option<u32>)>; 2],
) -> [Option<TransferObservation>; 2] {
    let mut observations = locations.map(|entry| {
        entry.map(|(folder, uid)| TransferObservation {
            mail_account_id: folder.service_id,
            folder_id: folder.folder.id,
            folder: folder.folder.name.clone(),
            uid_validity: folder.folder.uid_validity,
            uid,
            presence: if uid.is_some() {
                TransferPresence::Unavailable
            } else {
                TransferPresence::UnconfirmedUid
            },
        })
    });
    let verify = async {
        let _lock = imap::wait_service_lock(
            &server.store,
            user,
            account.service_id,
            imap::INTERACTIVE_LOCK_WAIT,
        )
        .await?
        .context("account is busy")?;
        ensure!(
            imap::active_user(&server.store, user).await?,
            "user disabled"
        );
        let mut session = None;
        for (observation, location) in observations.iter_mut().zip(locations) {
            let (Some(observation), Some((folder, Some(uid)))) = (observation, location) else {
                continue;
            };
            {
                let mut tx = db.begin().await?;
                if !state::current_folder(&mut tx, folder).await? {
                    observation.presence = TransferPresence::FolderChanged;
                    continue;
                }
            }
            let connection = match &mut session {
                Some(session) => session,
                None => session.insert(connect(server, user, db, account).await?),
            };
            observation.presence = match protocol::presence(connection, folder, uid).await {
                Ok(Some(true)) => TransferPresence::Present,
                Ok(Some(false)) => TransferPresence::Missing,
                Ok(None) => TransferPresence::FolderChanged,
                Err(_) => {
                    // A failed command can leave unread responses on this session.
                    session = None;
                    TransferPresence::Unavailable
                }
            };
        }
        Ok::<(), anyhow::Error>(())
    };
    let _ = tokio::time::timeout(Duration::from_secs(8), verify).await;
    observations
}
