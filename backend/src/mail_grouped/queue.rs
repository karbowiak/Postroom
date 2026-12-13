use aide::axum::{ApiRouter, routing::get_with};
use axum::{
    Json,
    extract::{Query, State, rejection::QueryRejection},
    http::StatusCode,
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, QueryBuilder, Sqlite};

use super::scope::{Collection, EXCLUDE_MIRRORS, MESSAGES, ReadSnapshot, Scope};
use crate::{
    api::{Actor, ApiError, Server},
    outbox::drafts::DraftState,
};

pub(super) fn routes() -> ApiRouter<Server> {
    ApiRouter::new().api_route(
        "/api/mail-queue",
        get_with(list_mail_queue, |op| {
            op.summary("List the Drafts or Outbox queue.")
                .description(
                    "Returns the signed-in user's local drafts or pending sends with cached copies from the provider's Drafts or Outbox folders, newest first. \
                     A provider copy that mirrors a local draft appears once, as the local draft. \
                     `query` matches literal text in the subject, recipients or preview. \
                     Returns 400 for invalid filters.",
                )
        }),
    )
}

/// Queue to list: `drafts` or `outbox`.
#[derive(Clone, Copy, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
#[schemars(rename = "MailQueue")]
enum Queue {
    Drafts,
    Outbox,
}

impl Queue {
    fn scope(self) -> Scope {
        Scope {
            collection: Some(match self {
                Self::Drafts => Collection::Drafts,
                Self::Outbox => Collection::Outbox,
            }),
            ..Scope::default()
        }
    }

    fn draft_states(self) -> &'static str {
        match self {
            Self::Drafts => "d.state='draft'",
            Self::Outbox => "d.state IN ('queued','sending','uncertain','sent-unfiled')",
        }
    }

    fn restrict_provider_rows(self, sql: &mut QueryBuilder<Sqlite>, held: &[i64]) {
        sql.push(MESSAGES);
        self.scope().restrict(sql, held);
        sql.push(EXCLUDE_MIRRORS);
    }
}

/// Row counts of the Drafts and Outbox queues.
#[derive(Serialize, JsonSchema)]
pub(crate) struct MailQueueCounts {
    /// Local drafts and cached provider drafts, with confirmed mirror copies counted once.
    drafts: i64,
    /// Pending sends, sent mail waiting to be filed, and cached provider Outbox copies.
    outbox: i64,
}

pub(crate) async fn queue_counts(snapshot: &mut ReadSnapshot) -> sqlx::Result<MailQueueCounts> {
    Ok(MailQueueCounts {
        drafts: unfiltered_count(Queue::Drafts, snapshot).await?,
        outbox: unfiltered_count(Queue::Outbox, snapshot).await?,
    })
}

/// The queue, search text and paging for a queue listing.
#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct QueueQuery {
    /// Queue to list.
    queue: Queue,
    /// Literal match in the subject, recipients, or preview text.
    query: Option<String>,
    /// Number of matching rows to skip.
    offset: Option<i64>,
    /// Page size from 1 to 100. Defaults to 50.
    limit: Option<i64>,
}

/// Fields shared by every queue row.
#[derive(FromRow, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(rename = "MailQueueSummary")]
struct Summary {
    /// Stable row key across Drafts and Outbox transitions.
    id: String,
    /// Mail account, or null for a local draft without a sending account.
    account_id: Option<i64>,
    /// Subject, or an empty string.
    subject: String,
    /// To, Cc and Bcc addresses, separated by commas.
    recipients: String,
    /// Preview text, cut to 400 characters.
    snippet: String,
    /// Last change of a local draft, or date of a provider copy, as an RFC 3339 UTC timestamp.
    date: Option<String>,
    /// Number of attachments recorded in the local cache.
    attachment_count: i64,
}

#[derive(Serialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "lowercase")]
#[schemars(rename = "MailQueueItem")]
/// One row of the Drafts or Outbox queue.
enum Item {
    /// An editable local draft.
    Draft {
        #[serde(flatten)]
        summary: Summary,
        /// Local draft UUID.
        #[serde(rename = "draftId")]
        draft_id: String,
        /// Draft revision for later saves.
        revision: i64,
        /// Always `draft`.
        #[schemars(with = "String")]
        state: DraftState,
    },
    /// A local message that is queued, sending, uncertain or sent but not yet filed.
    Outbox {
        #[serde(flatten)]
        summary: Summary,
        /// Local draft UUID.
        #[serde(rename = "draftId")]
        draft_id: String,
        /// Draft revision for a cancel request.
        revision: i64,
        /// Send state: `queued`, `sending`, `uncertain` or `sent-unfiled`.
        #[schemars(with = "String")]
        state: DraftState,
        /// Scheduled send time in Unix milliseconds.
        #[serde(rename = "sendAt")]
        send_at: Option<i64>,
        /// Delivery or filing error, written for the user.
        error: Option<String>,
        /// Warning to review before sending, written for the user.
        warning: Option<String>,
    },
    /// A cached copy in the provider's Drafts or Outbox folder.
    Message {
        #[serde(flatten)]
        summary: Summary,
        /// Logical message ID.
        #[serde(rename = "messageId")]
        message_id: i64,
        /// Folder copy ID.
        #[serde(rename = "placementId")]
        placement_id: i64,
        /// Wire path of the folder.
        folder: String,
        /// Sender address.
        sender: String,
    },
}

/// One page of a queue listing.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(rename = "MailQueuePage")]
struct Page {
    /// Rows, newest first.
    messages: Vec<Item>,
    /// Total rows matching the queue and search filter.
    total: i64,
    /// Offset for the next page, or null on the last page.
    next_offset: Option<i64>,
}

#[derive(FromRow)]
struct Stored {
    #[sqlx(flatten)]
    summary: Summary,
    draft_id: Option<String>,
    revision: Option<i64>,
    state: Option<String>,
    send_at: Option<i64>,
    error: Option<String>,
    warning: Option<String>,
    message_id: Option<i64>,
    placement_id: Option<i64>,
    folder: Option<String>,
    sender: Option<String>,
}

impl TryFrom<Stored> for Item {
    type Error = anyhow::Error;

    fn try_from(row: Stored) -> anyhow::Result<Self> {
        match (row.draft_id, row.revision, row.state) {
            (Some(draft_id), Some(revision), Some(state)) => match DraftState::try_from(state)? {
                DraftState::Draft => Ok(Self::Draft {
                    summary: row.summary,
                    draft_id,
                    revision,
                    state: DraftState::Draft,
                }),
                state @ (DraftState::Queued
                | DraftState::Sending
                | DraftState::Uncertain
                | DraftState::SentUnfiled) => Ok(Self::Outbox {
                    summary: row.summary,
                    draft_id,
                    revision,
                    state,
                    send_at: row.send_at,
                    error: row.error,
                    warning: row.warning,
                }),
                DraftState::Sent => anyhow::bail!("unexpected sent mail in a queue"),
            },
            (None, None, None) => {
                match (row.message_id, row.placement_id, row.folder, row.sender) {
                    (Some(message_id), Some(placement_id), Some(folder), Some(sender)) => {
                        Ok(Self::Message {
                            summary: row.summary,
                            message_id,
                            placement_id,
                            folder,
                            sender,
                        })
                    }
                    _ => anyhow::bail!("invalid provider queue row"),
                }
            }
            _ => anyhow::bail!("invalid local queue row"),
        }
    }
}

/// Read a page of local drafts or Outbox entries and cached provider copies.
async fn list_mail_queue(
    Actor(user): Actor,
    State(server): State<Server>,
    input: Result<Query<QueueQuery>, QueryRejection>,
) -> Result<Json<Page>, ApiError> {
    let bad_filters = || ApiError(StatusCode::BAD_REQUEST, "Invalid queue filters.".into());
    let Query(query) = input.map_err(|_| bad_filters())?;
    let limit = query.limit.unwrap_or(50);
    let offset = query.offset.unwrap_or_default();
    let term = query.query.as_deref().unwrap_or_default();
    if offset < 0 || !(1..=100).contains(&limit) || term.len() > 1000 {
        return Err(bad_filters());
    }

    let mut snapshot = ReadSnapshot::open(&server.store, user)
        .await
        .map_err(ApiError::internal)?;
    let total: i64 = if term.is_empty() {
        unfiltered_count(query.queue, &mut snapshot).await
    } else {
        matching_rows(query.queue, term, &snapshot.held)
            .push(" SELECT count(*) FROM matching")
            .build_query_scalar()
            .fetch_one(&mut *snapshot.db)
            .await
    }
    .map_err(ApiError::internal)?;
    let rows: Vec<Stored> = matching_rows(query.queue, term, &snapshot.held)
        .push(
            " SELECT p.*,strftime('%Y-%m-%dT%H:%M:%fZ',p.sort_at/1000.0,'unixepoch') AS date,
                     CASE WHEN p.message_id IS NOT NULL THEN (
                        SELECT count(*) FROM attachments a WHERE a.message_id=p.message_id
                     ) ELSE (
                        SELECT count(*) FROM draft_attachments a WHERE a.draft_id=p.draft_id
                     ) END AS attachment_count
              FROM (SELECT * FROM matching ORDER BY sort_at DESC,id LIMIT ",
        )
        .push_bind(limit)
        .push(" OFFSET ")
        .push_bind(offset)
        .push(") p ORDER BY p.sort_at DESC,p.id")
        .build_query_as()
        .fetch_all(&mut *snapshot.db)
        .await
        .map_err(ApiError::internal)?;
    snapshot.finish().await.map_err(ApiError::internal)?;
    let messages = rows
        .into_iter()
        .map(Item::try_from)
        .collect::<anyhow::Result<Vec<_>>>()
        .map_err(ApiError::internal)?;
    let next = offset.saturating_add(limit);
    Ok(Json(Page {
        messages,
        total,
        next_offset: (next < total).then_some(next),
    }))
}

async fn unfiltered_count(queue: Queue, snapshot: &mut ReadSnapshot) -> sqlx::Result<i64> {
    let mut sql = QueryBuilder::new("SELECT (SELECT count(*) FROM drafts d WHERE ");
    sql.push(queue.draft_states()).push(") + (SELECT count(*)");
    queue.restrict_provider_rows(&mut sql, &snapshot.held);
    sql.push(")")
        .build_query_scalar()
        .fetch_one(&mut *snapshot.db)
        .await
}

fn matching_rows(queue: Queue, term: &str, held: &[i64]) -> QueryBuilder<Sqlite> {
    let mut entries = QueryBuilder::new(
        "WITH queue AS (
            SELECT 'draft:'||d.id AS id,d.id AS draft_id,NULL AS message_id,NULL AS placement_id,d.account_id,
                   d.revision,d.state,d.send_at,d.error,d.warning,NULL AS folder,NULL AS sender,
                   coalesce(json_extract(d.fields,'$.subject'),'') AS subject,
                   coalesce((SELECT group_concat(value, ', ') FROM (
                       SELECT value FROM json_each(d.fields,'$.to')
                       UNION ALL SELECT value FROM json_each(d.fields,'$.cc')
                       UNION ALL SELECT value FROM json_each(d.fields,'$.bcc')
                   )), '') AS recipients,
                   coalesce(substr(json_extract(d.fields,'$.text'),1,400),'') AS snippet,
                   d.updated_at AS sort_at
            FROM drafts d WHERE ",
    );
    entries.push(queue.draft_states()).push(
        " UNION ALL SELECT 'mail:'||p.id,NULL,m.id,p.id,f.account_id,
                           NULL,NULL,NULL,NULL,NULL,f.path,m.from_address,m.subject,
                           coalesce((SELECT group_concat(address, ', ' ORDER BY role,position) FROM message_addresses WHERE message_id=m.id AND role<>'reply_to'), ''),
                           substr(m.snippet,1,400),p.sent_at*1000",
    );
    queue.restrict_provider_rows(&mut entries, held);
    entries.push("), matching AS (SELECT * FROM queue");
    if !term.is_empty() {
        // instr treats punctuation and wildcard characters as literal text.
        entries
            .push(" WHERE instr(lower(subject),lower(")
            .push_bind(term.to_owned())
            .push("))>0 OR instr(lower(recipients),lower(")
            .push_bind(term.to_owned())
            .push("))>0 OR instr(lower(snippet),lower(")
            .push_bind(term.to_owned())
            .push("))>0");
    }
    entries.push(")");
    entries
}
