use axum::{Json, extract::State};
use serde::Serialize;
use sqlx::{FromRow, types::Json as SqlJson};

use super::super::{HoldScope, held_arrivals};

use super::{Actor, ApiError, Server, TagDefinition};

/// A tag with its message counts.
#[derive(Serialize, FromRow, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
struct TagSummary {
    #[serde(flatten)]
    #[sqlx(flatten)]
    tag: TagDefinition,
    /// Distinct visible logical messages with the tag accepted.
    count: i64,
    /// Distinct visible logical messages with the tag suggested.
    suggestions: i64,
    /// Stored IMAP mirroring keyword. Null until mirroring assigns a keyword to this tag.
    imap_keyword: Option<String>,
}

/// An IMAP keyword on cached mail that no tag maps.
#[derive(Serialize, FromRow, schemars::JsonSchema)]
struct ServerKeywordSummary {
    /// An observed spelling of the case-insensitive IMAP keyword.
    keyword: String,
    /// Visible message copies that carry the keyword.
    count: i64,
}

/// Tags and server keywords in the signed-in user's visible mail.
#[derive(Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct TagsSummary {
    /// Local tags in the user's display order.
    tags: Vec<TagSummary>,
    /// Observed keywords that are neither system flags nor mapped tag keywords.
    server_keywords: Vec<ServerKeywordSummary>,
}

/// Summarize local tags and observed IMAP keywords in the signed-in user's visible mail index.
pub(super) async fn get_summary(
    Actor(user): Actor,
    State(server): State<Server>,
) -> Result<Json<TagsSummary>, ApiError> {
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let mut tx = mailbox.db.begin().await.map_err(ApiError::internal)?;
    let held = held_arrivals(
        &mut tx,
        &server.store.server,
        user,
        crate::auth::now(),
        HoldScope::Inbox,
    )
    .await
    .map_err(ApiError::internal)?;
    let tags = sqlx::query_as(
        "WITH counts AS (
            SELECT a.tag_id,count(*) FILTER(WHERE a.state='accepted') AS count,
                   count(*) FILTER(WHERE a.state='suggested') AS suggestions
            FROM message_tags a
            WHERE a.state IN ('accepted','suggested') AND EXISTS (
                SELECT 1 FROM placements m
                JOIN folders f ON f.id=m.folder_id AND f.uid_validity=m.uid_validity
                WHERE m.message_id=a.message_id AND f.selectable=1
                  AND m.message_id NOT IN (SELECT value FROM json_each(?))
            )
            GROUP BY a.tag_id
         )
         SELECT t.id,t.name,t.color,t.description,t.bundle,t.mirror_keyword AS imap_keyword,
                coalesce(c.count,0) AS count,coalesce(c.suggestions,0) AS suggestions
         FROM tags t LEFT JOIN counts c ON c.tag_id=t.id ORDER BY t.position,t.id",
    )
    .bind(SqlJson(&held))
    .fetch_all(&mut *tx)
    .await
    .map_err(ApiError::internal)?;
    let server_keywords = sqlx::query_as(
        "SELECT min(k.value) AS keyword,count(DISTINCT m.id) AS count
         FROM placements m
         JOIN folders f ON f.id=m.folder_id AND f.uid_validity=m.uid_validity,
              json_each(m.keywords) k
         WHERE f.selectable=1 AND m.message_id NOT IN (SELECT value FROM json_each(?))
           AND k.type='text' AND k.value<>'' AND substr(k.value,1,1)<>char(92)
           -- Postroom's own keywords, in any format, read back as tags rather than server keywords.
           AND k.value NOT LIKE 'postroom-%'
           AND NOT EXISTS(SELECT 1 FROM tags WHERE mirror_keyword=k.value COLLATE NOCASE)
         GROUP BY k.value COLLATE NOCASE ORDER BY count DESC,keyword COLLATE NOCASE",
    )
    .bind(SqlJson(&held))
    .fetch_all(&mut *tx)
    .await
    .map_err(ApiError::internal)?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Json(TagsSummary {
        tags,
        server_keywords,
    }))
}
