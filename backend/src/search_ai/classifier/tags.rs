use crate::{api::Body, db::configuration};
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
use sqlx::{FromRow, QueryBuilder, Sqlite, SqliteConnection, SqlitePool, types::Json as SqlJson};

use super::{Actor, ApiError, Server, bad, conflict, labels, publish, read_settings};

mod summary;

pub(super) fn routes() -> ApiRouter<Server> {
    ApiRouter::new()
        .api_route(
            "/api/tags",
            get_with(get_tags, |op| {
                op.summary("List tag definitions.").description(
                    "Returns the signed-in user's tags in display order. \
                     This operation makes no provider calls.",
                )
            })
            .post_with(create_tag, |op| {
                op.summary("Create a tag.").description(
                    "Creates a local tag at the end of the display order. A new tag starts a new \
                     AI tagging generation, so messages tagged earlier become eligible again. \
                     Returns 400 for an invalid name or description, and 409 for a duplicate \
                     name or a 101st tag.",
                )
            }),
        )
        .api_route(
            "/api/tags/summary",
            get_with(summary::get_summary, |op| {
                op.summary("Summarize tags and server keywords.")
                    .description(
                        "Returns each tag with its accepted and suggested message counts, and the \
                     IMAP keywords on cached mail that no tag maps. Counts leave out new Inbox \
                     arrivals that wait for AI tagging. This operation makes no provider calls.",
                    )
            }),
        )
        .api_route(
            "/api/tags/{id}",
            put_with(update_tag, |op| {
                op.summary("Edit a tag.").description(
                    "Replaces the name, color and description, and changes bundle only when \
                     supplied. A new name or description starts a new AI tagging generation. \
                     Returns 400 for invalid input, 404 for an unknown tag and 409 for a \
                     duplicate name.",
                )
            })
            .delete_with(delete_tag, |op| {
                op.summary("Delete an unused tag.").description(
                    "Deletes a tag with no accepted or suggested messages, no IMAP keyword work \
                     and no mirrored keyword on cached mail. Rejected decisions are deleted with \
                     it. Returns 404 for an unknown tag and 409 when the tag is still in use.",
                )
            }),
        )
        .api_route(
            "/api/tags/order",
            put_with(put_tag_order, |op| {
                op.summary("Reorder tags.").description(
                    "Sets the display order. Send the order you last read as previousOrder and \
                     every tag ID once as order. Returns 400 when order does not list each tag \
                     once, and 409 when previousOrder no longer matches.",
                )
            }),
        )
        .api_route(
            "/api/messages/tags",
            post_with(tag_messages, |op| {
                op.summary("Apply or reject a tag on messages.").description(
                    "Records a manual decision for one tag on 1 to 100 messages and replaces any \
                     AI suggestion. For mail accounts with keyword mirroring on, Postroom queues \
                     an IMAP keyword change for each folder copy. Returns 400 for invalid IDs and \
                     404 for an unknown tag or message.",
                )
            }),
        )
        .api_route(
            "/api/messages/{id}/tags",
            get_with(message_tags, |op| {
                op.summary("Read the tags of one message.").description(
                    "Returns the accepted and suggested state of each tag on the message, and \
                     the provider keywords on its folder copies. Returns 404 for an unknown \
                     message.",
                )
            })
            .post_with(tag_message, |op| {
                op.summary("Apply or reject a tag on one message.").description(
                    "Records a manual decision for one tag on the message across all its folder \
                     copies, and replaces any AI suggestion. For accounts with keyword mirroring \
                     on, Postroom queues IMAP keyword changes. Returns 404 for an unknown tag or \
                     message.",
                )
            }),
        )
        .api_route(
            "/api/ai/sender-memory",
            get_with(get_sender_memory, |op| {
                op.summary("List learned sender rules.").description(
                    "Returns up to 50 sender and tag pairs whose manual decisions reach the \
                     sender memory minimum. When sender memory is on, apply rules tag new mail \
                     without a provider request, and block rules drop the tag from model \
                     suggestions. This operation makes no provider calls.",
                )
            }),
        )
        .merge(labels::routes())
}

/// Display color of a tag, from a fixed palette. `neutral` is gray.
#[derive(Clone, Copy, Deserialize, Serialize, sqlx::Type, schemars::JsonSchema)]
#[serde(rename_all = "lowercase")]
#[sqlx(rename_all = "lowercase")]
pub(crate) enum TagColor {
    Emerald,
    Lime,
    Teal,
    Sky,
    Blue,
    Indigo,
    Violet,
    Fuchsia,
    Rose,
    Red,
    Orange,
    Amber,
    Neutral,
}

/// A local tag, also called a label. AI tagging can suggest it, and the user applies it.
#[derive(Serialize, FromRow, schemars::JsonSchema)]
pub(crate) struct TagDefinition {
    /// Local tag ID.
    pub id: i64,
    /// Unique name, up to 40 characters.
    pub name: String,
    /// Display color.
    pub color: TagColor,
    /// When the AI tagging model should apply the tag. Empty when not set.
    pub description: String,
    /// Whether the Inbox groups messages with this tag into one bundle.
    pub bundle: bool,
}

pub(super) async fn definitions(
    conn: &mut SqliteConnection,
) -> Result<Vec<TagDefinition>, sqlx::Error> {
    sqlx::query_as("SELECT id,name,color,description,bundle FROM tags ORDER BY name,id")
        .fetch_all(conn)
        .await
}

/// Tag fields to create or replace.
#[derive(Deserialize, Serialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct EditTag {
    /// Unique name, up to 40 characters.
    #[schemars(length(min = 1, max = 40))]
    pub name: String,
    /// Display color.
    pub color: TagColor,
    /// Up to 500 characters describing when the AI tagging model should apply the tag.
    #[serde(default)]
    #[schemars(length(max = 500))]
    pub description: String,
    /// Bundle members in the Inbox. Omit to keep the current choice.
    pub bundle: Option<bool>,
}

/// Read the tag definitions available to this user's classifier.
pub(crate) async fn get_tags(
    Actor(user): Actor,
    State(server): State<Server>,
) -> Result<Json<Vec<TagDefinition>>, ApiError> {
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(list_tags(&mailbox.db).await?))
}

pub(crate) async fn list_tags(db: &SqlitePool) -> Result<Vec<TagDefinition>, ApiError> {
    let mut conn = db.acquire().await.map_err(ApiError::internal)?;
    ordered_tags(&mut conn).await.map_err(ApiError::internal)
}

pub(crate) async fn ordered_tags(
    conn: &mut SqliteConnection,
) -> Result<Vec<TagDefinition>, sqlx::Error> {
    sqlx::query_as("SELECT id,name,color,description,bundle FROM tags ORDER BY position,id")
        .fetch_all(conn)
        .await
}

/// Create a local tag definition.
async fn create_tag(
    Actor(user): Actor,
    State(server): State<Server>,
    Body(input): Body<EditTag>,
) -> Result<Json<TagDefinition>, ApiError> {
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(save_tag(&mailbox.db, None, input).await?))
}

/// Edit a local tag definition.
async fn update_tag(
    Actor(user): Actor,
    State(server): State<Server>,
    Path(Id { id }): Path<Id>,
    Body(input): Body<EditTag>,
) -> Result<Json<TagDefinition>, ApiError> {
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(save_tag(&mailbox.db, Some(id), input).await?))
}

/// New tag display order, checked against the order the caller last read.
#[derive(Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct TagOrder {
    /// Tag IDs in their last observed order.
    pub previous_order: Vec<i64>,
    /// Every current ID exactly once, in the new display order.
    pub order: Vec<i64>,
}

/// Tags after a reorder.
#[derive(Serialize, schemars::JsonSchema)]
pub(crate) struct OrderedTags {
    /// All tags in the new display order.
    pub tags: Vec<TagDefinition>,
}

/// Replace the display order after checking the caller's previous order.
async fn put_tag_order(
    Actor(user): Actor,
    State(server): State<Server>,
    Body(input): Body<TagOrder>,
) -> Result<Json<OrderedTags>, ApiError> {
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(reorder_tags(&mailbox.db, input).await?))
}

pub(crate) async fn reorder_tags(
    db: &SqlitePool,
    input: TagOrder,
) -> Result<OrderedTags, ApiError> {
    let TagOrder {
        previous_order,
        order,
    } = input;
    if [&previous_order, &order]
        .into_iter()
        .any(|ids| ids.len() > 100 || ids.iter().any(|id| *id <= 0))
    {
        return Err(bad("Supply positive IDs for up to 100 tags."));
    }
    let mut tx = begin_sqlite_write(db).await.map_err(ApiError::internal)?;
    let current: Vec<i64> = sqlx::query_scalar("SELECT id FROM tags ORDER BY position,id")
        .fetch_all(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
    if current != previous_order {
        return Err(conflict(
            "Tag order changed. Refresh the list and try again.",
        ));
    }
    let mut expected = current;
    expected.sort_unstable();
    let mut supplied = order.clone();
    supplied.sort_unstable();
    if expected != supplied {
        return Err(bad("Include every tag exactly once."));
    }
    sqlx::query(
        "UPDATE tags SET position=positioned.key+1
        FROM json_each(?) positioned WHERE tags.id=positioned.value",
    )
    .bind(SqlJson(order))
    .execute(&mut *tx)
    .await
    .map_err(ApiError::internal)?;
    let tags = ordered_tags(&mut tx).await.map_err(ApiError::internal)?;
    publish(&mut tx, crate::live::Topic::Settings).await?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(OrderedTags { tags })
}

/// Result of a tag deletion.
#[derive(Serialize, schemars::JsonSchema)]
pub(crate) struct DeletedTag {
    /// Always true after a successful deletion.
    deleted: bool,
    /// ID of the deleted tag.
    id: i64,
}

/// Delete a local tag with no memberships, suggestions, cached provider copies or unfinished mirroring work.
async fn delete_tag(
    Actor(user): Actor,
    State(server): State<Server>,
    Path(Id { id }): Path<Id>,
) -> Result<Json<DeletedTag>, ApiError> {
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(delete_unused_tag(&mailbox.db, id).await?))
}

pub(crate) async fn delete_unused_tag(db: &SqlitePool, id: i64) -> Result<DeletedTag, ApiError> {
    if id <= 0 {
        return Err(bad("Invalid tag ID."));
    }
    let mut tx = begin_sqlite_write(db).await.map_err(ApiError::internal)?;
    let (keyword,): (Option<String>,) =
        sqlx::query_as("SELECT mirror_keyword FROM tags WHERE id=?")
            .bind(id)
            .fetch_one(&mut *tx)
            .await
            .map_err(write_error)?;
    let used: bool = sqlx::query_scalar(
        "SELECT
        EXISTS(SELECT 1 FROM message_tags WHERE tag_id=?1 AND state<>'rejected') OR
        EXISTS(SELECT 1 FROM work WHERE kind='keyword' AND target GLOB 'placement:*:tag:'||?1) OR
        (?2 IS NOT NULL AND EXISTS(SELECT 1 FROM placements m, json_each(m.keywords) f
          WHERE f.value=?2 COLLATE NOCASE))",
    )
    .bind(id)
    .bind(keyword)
    .fetch_one(&mut *tx)
    .await
    .map_err(ApiError::internal)?;
    if used {
        return Err(conflict(
            "Remove this label from messages and finish IMAP mirroring before deleting it.",
        ));
    }
    sqlx::query("DELETE FROM tags WHERE id=?")
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
    classifier_definitions_changed(&mut tx).await?;
    publish(&mut tx, crate::live::Topic::Settings).await?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(DeletedTag { deleted: true, id })
}

fn write_error(error: sqlx::Error) -> ApiError {
    match error {
        sqlx::Error::RowNotFound => ApiError(StatusCode::NOT_FOUND, "Tag not found.".into()),
        sqlx::Error::Database(ref inner) if inner.is_unique_violation() => {
            conflict("A tag with this name already exists.")
        }
        error => ApiError::internal(error),
    }
}

pub(crate) async fn save_tag(
    db: &SqlitePool,
    id: Option<i64>,
    input: EditTag,
) -> Result<TagDefinition, ApiError> {
    if id.is_some_and(|id| id <= 0) {
        return Err(bad("Invalid tag ID."));
    }
    let name = input.name.trim();
    let description = input.description.trim();
    if !(1..=40).contains(&name.chars().count()) || description.chars().count() > 500 {
        return Err(bad(
            "Enter a tag name up to 40 characters and a description up to 500 characters.",
        ));
    }
    let mut tx = begin_sqlite_write(db).await.map_err(ApiError::internal)?;
    let (tag, classifier_changed) = if let Some(id) = id {
        let current: (String, String) =
            sqlx::query_as("SELECT name,description FROM tags WHERE id=?")
                .bind(id)
                .fetch_one(&mut *tx)
                .await
                .map_err(write_error)?;
        let changed = current.0 != name || current.1 != description;
        let saved = sqlx::query_as(
            "UPDATE tags SET name=?,color=?,description=?,bundle=coalesce(?,bundle) WHERE id=?
            RETURNING id,name,color,description,bundle",
        )
        .bind(name)
        .bind(input.color)
        .bind(description)
        .bind(input.bundle)
        .bind(id)
        .fetch_one(&mut *tx)
        .await
        .map_err(write_error)?;
        (saved, changed)
    } else {
        let count: i64 = sqlx::query_scalar("SELECT count(*) FROM tags")
            .fetch_one(&mut *tx)
            .await
            .map_err(ApiError::internal)?;
        if count >= 100 {
            return Err(conflict(
                "The classifier supports at most 100 tag definitions.",
            ));
        }
        let saved = sqlx::query_as(
            "INSERT INTO tags(name,color,description,bundle,position)
            VALUES(?,?,?,?,(SELECT coalesce(max(position),0)+1 FROM tags))
            RETURNING id,name,color,description,bundle",
        )
        .bind(name)
        .bind(input.color)
        .bind(description)
        .bind(input.bundle.unwrap_or_default())
        .fetch_one(&mut *tx)
        .await
        .map_err(write_error)?;
        (saved, true)
    };
    if classifier_changed {
        classifier_definitions_changed(&mut tx).await?;
    }
    publish(&mut tx, crate::live::Topic::Settings).await?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(tag)
}

async fn classifier_definitions_changed(conn: &mut SqliteConnection) -> Result<(), ApiError> {
    configuration::bump_generation(conn, "ai.tagging")
        .await
        .map_err(ApiError::internal)?;
    Ok(())
}

/// Manual tag decision.
///
/// - `apply`: add the tag.
/// - `accept`: accept an AI suggestion. Same effect as `apply`.
/// - `remove`: remove the tag.
/// - `reject`: reject an AI suggestion. Same effect as `remove`.
#[derive(Deserialize, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "lowercase")]
pub(crate) enum TagAction {
    Apply,
    Accept,
    Remove,
    Reject,
}

/// Manual decision for one tag on several messages.
#[derive(Deserialize, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct TagMessages {
    /// One through 100 logical message IDs.
    #[schemars(length(min = 1, max = 100))]
    pub message_ids: Vec<i64>,
    /// Local tag definition.
    pub tag_id: i64,
    /// Explicit membership choice, which takes precedence over suggestions.
    pub action: TagAction,
}

/// Result of a manual tag decision.
#[derive(Serialize, schemars::JsonSchema)]
pub(crate) struct TaggedMessages {
    /// Number of distinct messages updated.
    updated: usize,
}

/// Path parameter for one local resource.
#[derive(Deserialize, schemars::JsonSchema)]
pub(super) struct Id {
    /// Local resource ID: a tag, message or mail account, depending on the path.
    pub(super) id: i64,
}

/// A decision for one logical message across all its placements.
#[derive(Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TagMessage {
    /// The local tag definition.
    tag_id: i64,
    /// Accept or reject membership.
    action: TagAction,
}

async fn tag_message(
    Actor(user): Actor,
    State(server): State<Server>,
    Path(Id { id }): Path<Id>,
    Body(input): Body<TagMessage>,
) -> Result<Json<TaggedMessages>, ApiError> {
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    change_tags(
        &mailbox.db,
        TagMessages {
            message_ids: vec![id],
            tag_id: input.tag_id,
            action: input.action,
        },
    )
    .await
    .map(Json)
}

/// Tag membership and provider keywords for this message across its placements.
async fn message_tags(
    Actor(user): Actor,
    State(server): State<Server>,
    Path(Id { id }): Path<Id>,
) -> Result<Json<labels::LabelSelection>, ApiError> {
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    labels::selection(&mailbox.db, vec![id]).await.map(Json)
}

/// Apply or reject a local tag on selected messages. Explicit choices take precedence over classifier output.
async fn tag_messages(
    Actor(user): Actor,
    State(server): State<Server>,
    Body(input): Body<TagMessages>,
) -> Result<Json<TaggedMessages>, ApiError> {
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(change_tags(&mailbox.db, input).await?))
}

pub(crate) async fn change_tags(
    db: &SqlitePool,
    input: TagMessages,
) -> Result<TaggedMessages, ApiError> {
    let TagMessages {
        mut message_ids,
        tag_id,
        action,
    } = input;
    if tag_id <= 0 {
        return Err(bad(
            "Supply 1 to 100 positive message IDs and a positive tag ID.",
        ));
    }
    labels::validate_selection(&mut message_ids)?;
    let mut tx = begin_sqlite_write(db).await.map_err(ApiError::internal)?;
    sqlx::query_scalar::<_, i64>("SELECT id FROM tags WHERE id=?")
        .bind(tag_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(write_error)?;
    let found: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM messages WHERE id IN (SELECT value FROM json_each(?))",
    )
    .bind(SqlJson(&message_ids))
    .fetch_one(&mut *tx)
    .await
    .map_err(ApiError::internal)?;
    if found != message_ids.len() as i64 {
        return Err(ApiError(StatusCode::NOT_FOUND, "Message not found.".into()));
    }
    let state = match action {
        TagAction::Apply | TagAction::Accept => "accepted",
        TagAction::Remove | TagAction::Reject => "rejected",
    };
    sqlx::query(
        "INSERT INTO message_tags(message_id,tag_id,source,state)
        SELECT value,?,'manual',? FROM json_each(?) WHERE true
        ON CONFLICT(message_id,tag_id) DO UPDATE SET source='manual',state=excluded.state,
        model=NULL,score=NULL,reason=NULL,updated_at=unixepoch()",
    )
    .bind(tag_id)
    .bind(state)
    .bind(SqlJson(&message_ids))
    .execute(&mut *tx)
    .await
    .map_err(ApiError::internal)?;
    labels::queue(&mut tx, &message_ids, tag_id)
        .await
        .map_err(ApiError::internal)?;
    publish(&mut tx, crate::live::Topic::Mail).await?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(TaggedMessages {
        updated: message_ids.len(),
    })
}

/// Manual decisions for one sender and tag, and the rule they produce.
#[derive(Serialize, schemars::JsonSchema, FromRow)]
#[serde(rename_all = "camelCase")]
struct SenderHistory {
    /// Sender email address, compared without regard to case.
    address: String,
    /// Local tag ID.
    tag_id: i64,
    /// Tag name.
    tag: String,
    /// Tag display color.
    color: TagColor,
    /// Manual decisions that applied the tag.
    yes: i64,
    /// Manual decisions that rejected the tag.
    no: i64,
    /// Rule that sender memory derives from the decisions.
    rule: SenderRule,
}

/// Sender memory rule.
///
/// - `apply`: at least the minimum applies, and at least 90% of decisions apply. New mail from
///   the sender gets the tag without a model request.
/// - `block`: at least the minimum rejections, and more rejections than applies. The tag is
///   dropped from model suggestions.
#[derive(Serialize, schemars::JsonSchema, sqlx::Type)]
#[serde(rename_all = "lowercase")]
#[sqlx(rename_all = "lowercase")]
enum SenderRule {
    Apply,
    Block,
}

/// Learned sender rules.
#[derive(Serialize, schemars::JsonSchema)]
struct SenderMemoryReport {
    /// Up to 50 sender and tag pairs, most decisions first.
    senders: Vec<SenderHistory>,
}

async fn sender_patterns(
    conn: &mut SqliteConnection,
    min: u8,
    sender: Option<(&str, i64)>,
) -> Result<Vec<SenderHistory>, sqlx::Error> {
    let mut query = QueryBuilder::<Sqlite>::new(
        "WITH counts AS (
            SELECT m.from_address COLLATE NOCASE AS address,t.id AS tag_id,t.name AS tag,t.color,
                   count(*) FILTER(WHERE a.state='accepted') AS yes,
                   count(*) FILTER(WHERE a.state='rejected') AS no
            FROM message_tags a JOIN tags t ON t.id=a.tag_id
            JOIN messages m ON m.id=a.message_id
            WHERE a.source='manual' AND instr(m.from_address,'@')>1",
    );
    if let Some((address, message_id)) = sender {
        query
            .push(" AND m.from_address COLLATE NOCASE=")
            .push_bind(address)
            .push(" AND a.message_id<>")
            .push_bind(message_id);
    }
    query
        .push(
            " GROUP BY m.from_address COLLATE NOCASE,t.id)
            SELECT counts.*, CASE WHEN 10*yes>=9*(yes+no) THEN 'apply' ELSE 'block' END AS rule
            FROM counts WHERE (yes>=",
        )
        .push_bind(min)
        .push(" AND 10*yes>=9*(yes+no)) OR (no>=")
        .push_bind(min)
        .push(" AND no>yes)");
    if sender.is_some() {
        query.push(" ORDER BY yes DESC,tag_id");
    } else {
        query.push(" ORDER BY yes+no DESC,address,tag_id LIMIT 50");
    }
    query.build_query_as().fetch_all(conn).await
}

#[derive(Default)]
pub(super) struct LearnedRules {
    pub apply: Vec<super::inference::Suggestion>,
    pub block: Vec<i64>,
}

pub(super) async fn learned_rules(
    conn: &mut SqliteConnection,
    sender: &str,
    message_id: i64,
    min: u8,
) -> Result<LearnedRules, sqlx::Error> {
    let mut learned = LearnedRules::default();
    for row in sender_patterns(conn, min, Some((sender, message_id))).await? {
        match row.rule {
            SenderRule::Apply if learned.apply.len() < 3 => {
                learned.apply.push(super::inference::Suggestion {
                    tag_id: row.tag_id,
                    score: 1.0,
                    reason: format!(
                        "You applied this tag to {} earlier messages from this sender.",
                        row.yes
                    ),
                });
            }
            SenderRule::Block => learned.block.push(row.tag_id),
            SenderRule::Apply => {}
        }
    }
    Ok(learned)
}

/// Read the strongest sender and tag patterns from manual decisions, without running a classifier.
async fn get_sender_memory(
    Actor(user): Actor,
    State(server): State<Server>,
) -> Result<Json<SenderMemoryReport>, ApiError> {
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let mut tx = mailbox.db.begin().await.map_err(ApiError::internal)?;
    let min = read_settings(&mut tx)
        .await
        .map_err(ApiError::internal)?
        .sender_memory_min;
    let senders = sender_patterns(&mut tx, min, None)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(SenderMemoryReport { senders }))
}
