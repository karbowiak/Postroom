use aide::axum::{ApiRouter, routing::get_with};
use axum::{
    Json,
    extract::{
        Path, Query, State,
        rejection::{PathRejection, QueryRejection},
    },
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, QueryBuilder, Sqlite, SqliteConnection, types::Json as SqlJson};
use std::collections::{BTreeMap, HashMap};

use crate::{
    api::{Actor, ApiError, Server},
    db::configuration,
    mail_render, search_ai,
    storage::Store,
};

pub fn routes() -> ApiRouter<Server> {
    ApiRouter::new()
        .api_route(
            "/api/messages",
            get_with(mail, |op| {
                op.summary("List folder copies or search indexed mail.")
                    .description(
                        "Returns one row per folder copy of the signed-in user's mail, newest first when `query` is empty. \
                         A `query` runs keyword, semantic or hybrid search, as `mode` selects. \
                         Hybrid search falls back to keyword matches with a warning when semantic search is unavailable. \
                         Returns 400 for invalid filters, 409 when the embedding index is off, empty or changes during the search, and 502 when the embedding provider fails.",
                    )
                    .response::<502, ApiError>()
            }),
        )
        .api_route(
            "/api/messages/{id}",
            get_with(message, |op| {
                op.summary("Read one message with its text and folder copies.")
                    .description(
                        "Returns the envelope, headers and folder copies of one logical message. \
                         `text` holds a slice of the plain text: page through it with `offset` and `nextOffset`. \
                         `length` defaults to 20000 characters. \
                         Returns 404 when the signed-in user has no current copy of the message.",
                    )
            }),
        )
        .api_route(
            "/api/messages/{id}/attachments/{part}",
            get_with(attachment, |op| {
                op.summary("Download a cached attachment or request a sanitized preview.")
                    .description(
                        "Returns the cached bytes of one MIME part as a download. \
                         With `preview=1`, returns a sanitized WebP copy of a JPEG, PNG, GIF or WebP part of at most 4 MiB and 20 million pixels. \
                         Returns 404 when the part is not cached or a preview request is a prefetch or cross-site load. \
                         Returns 415 when no preview can be made and 503 when the image decoders stay busy.",
                    )
                    .response_with::<200, Vec<u8>, _>(|mut response| {
                        response
                            .inner()
                            .content
                            .insert("image/webp".into(), Default::default());
                        response.description("Opaque download or sanitized WebP with preview=1.")
                    })
                    .response::<415, ApiError>()
                    .response::<503, ApiError>()
            }),
        )
        .api_route(
            "/api/folders",
            get_with(folders, |op| {
                op.summary("List mail folders with message counts.")
                    .description(
                        "Returns every folder in the signed-in user's mail accounts, by account with the Inbox first. \
                         `total` and `unread` count current copies in the local index. \
                         `remoteCount` is the message count from the last folder sync.",
                    )
            }),
        )
}

/// Path to one logical message.
#[derive(Deserialize, JsonSchema)]
pub(crate) struct MessagePath {
    /// Logical message ID, shared by copies in different folders.
    #[schemars(range(min = 1))]
    pub id: i64,
}

impl MessagePath {
    pub fn parse(path: Result<Path<Self>, PathRejection>) -> Result<i64, ApiError> {
        path.ok()
            .map(|Path(value)| value.id)
            .filter(|id| *id > 0)
            .ok_or_else(|| ApiError::bad("Invalid ID."))
    }
}

/// Path to one cached MIME part of a message.
#[derive(Deserialize, JsonSchema)]
pub(crate) struct AttachmentPath {
    /// Logical message ID.
    #[schemars(range(min = 1))]
    pub id: i64,
    /// Cached MIME part number from the message's `attachments` list.
    pub part: u32,
}

impl AttachmentPath {
    pub fn parse(path: Result<Path<Self>, PathRejection>) -> Result<Self, ApiError> {
        path.ok()
            .map(|Path(p)| p)
            .filter(|p| p.id > 0)
            .ok_or_else(|| ApiError::bad("Invalid message ID or attachment part."))
    }

    /// Restrict attachment metadata and bytes to this part of a current copy.
    pub fn restrict(&self, sql: &mut QueryBuilder<Sqlite>) {
        sql.push(" FROM attachments a JOIN messages m ON m.id=a.message_id WHERE a.message_id=")
            .push_bind(self.id)
            .push(" AND a.part=")
            .push_bind(self.part)
            .push(" AND ")
            .push(VISIBLE);
    }
}

/// Filters, search and paging for the message list.
#[derive(Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MailQuery {
    /// Prefix search across subject, sender, recipients and text.
    #[schemars(length(max = 1000))]
    pub(crate) query: Option<String>,
    /// Search method for a non-empty query. Defaults to keyword. Semantic and hybrid send the query to the configured embedding provider.
    pub(crate) mode: Option<SearchMode>,
    /// Limit to one connected mail account.
    #[serde(rename = "accountId")]
    pub(crate) mail_account_id: Option<i64>,
    /// Limit to one folder ID.
    pub(crate) folder_id: Option<i64>,
    /// Folder wire path, matched in every account. Mutually exclusive with collection.
    pub(crate) folder: Option<String>,
    /// Folder role, matched in every account. Mutually exclusive with folder.
    pub(crate) collection: Option<Collection>,
    /// Substring of the sender's display name or address.
    pub(crate) sender: Option<String>,
    /// Inclusive start of the copy date in RFC 3339 format.
    pub(crate) after: Option<String>,
    /// Exclusive end of the copy date in RFC 3339 format.
    pub(crate) before: Option<String>,
    /// Select copies by their Seen flag.
    pub(crate) unread: Option<bool>,
    /// Select starred or unstarred copies.
    pub(crate) flagged: Option<bool>,
    /// Select messages with or without non-inline attachments.
    pub(crate) has_attachments: Option<bool>,
    /// Return messages with this accepted local tag.
    pub(crate) tag_id: Option<i64>,
    /// Filter by whether the message has AI suggestions awaiting review.
    pub(crate) review: Option<bool>,
    /// Case-insensitive IMAP keyword, excluding tag mirrors.
    #[serde(rename = "keyword")]
    pub(crate) server_keyword: Option<String>,
    /// Page size from 1 to 100. Defaults to 30.
    #[schemars(range(min = 1, max = 100))]
    pub(crate) limit: Option<u32>,
    /// Skip this many matching copies.
    pub(crate) offset: Option<u32>,
}

/// How a non-empty query finds messages.
///
/// - `keyword`: prefix matches in the local full-text index.
/// - `semantic`: ranking by the configured embedding provider.
/// - `hybrid`: keyword and semantic rankings merged into one list.
#[derive(Clone, Copy, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub(crate) enum SearchMode {
    #[default]
    Keyword,
    Semantic,
    Hybrid,
}

/// Folder role used to select folders in every account.
#[derive(Clone, Copy, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Collection {
    Sent,
    Archive,
    Junk,
    Trash,
}

impl Collection {
    fn as_str(self) -> &'static str {
        match self {
            Self::Sent => "sent",
            Self::Archive => "archive",
            Self::Junk => "junk",
            Self::Trash => "trash",
        }
    }
}

/// One cached MIME part of a message.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(rename = "MailAttachment")]
struct Attachment {
    /// Part number for the attachment download route.
    part: u32,
    /// Filename from the message, or `attachment` when it has none.
    filename: String,
    /// MIME type declared by the sender.
    content_type: String,
    /// Content-ID that the HTML body uses to show an inline part.
    content_id: Option<String>,
    /// Cached size in bytes.
    size: i64,
    /// True when the body shows the part inline, such as an embedded image.
    inline: bool,
}

/// A tag on a message, set by the user or suggested by the AI classifier.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct MailTag {
    /// Tag ID.
    id: i64,
    /// Tag name.
    name: String,
    /// Tag color name.
    color: String,
    /// True when the tag groups its messages into bundle cards.
    bundle: bool,
    /// Who applied the tag to this message.
    source: TagSource,
    /// Whether the tag is accepted or awaits review.
    state: TagState,
    /// AI model that suggested the tag, if any.
    model: Option<String>,
    /// Classifier confidence for an AI suggestion.
    score: Option<f64>,
    /// Classifier explanation for an AI suggestion.
    reason: Option<String>,
    /// Unix time in seconds.
    updated_at: i64,
}

/// Who applied a tag: `manual` for the user, `ai` for the classifier.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
enum TagSource {
    Manual,
    Ai,
}

/// Review state of a tag on a message. Message lists omit `rejected` tags.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
enum TagState {
    Accepted,
    Suggested,
    Rejected,
}

/// One address in header order within its role.
#[derive(Deserialize, Serialize, JsonSchema)]
struct MessageAddress {
    /// Header that holds the address.
    role: AddressRole,
    /// Display name, or an empty string.
    name: String,
    /// Email address.
    address: String,
}

/// Header that holds an address: `to`, `cc`, `bcc` or `reply_to`.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
enum AddressRole {
    To,
    Cc,
    Bcc,
    ReplyTo,
}

/// Fields shared by every folder copy of one logical message.
#[derive(Serialize, FromRow, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct Envelope {
    /// Logical ID for detail, source, attachment and tag requests.
    id: i64,
    /// Subject header, or an empty string.
    subject: String,
    /// Display name from the From header, or an empty string.
    from_name: String,
    /// Address from the From header, or an empty string.
    from_address: String,
    /// Short preview of the plain text.
    snippet: String,
    /// True when the message has at least one non-inline attachment.
    has_attachments: bool,
    /// To, Cc, Bcc and Reply-To addresses.
    #[schemars(with = "Vec<MessageAddress>")]
    addresses: SqlJson<Vec<MessageAddress>>,
    /// Cached MIME parts, including inline images.
    #[schemars(with = "Vec<Attachment>")]
    attachments: SqlJson<Vec<Attachment>>,
    /// Accepted and suggested tags ordered by the user's tag order.
    #[schemars(with = "Vec<MailTag>")]
    tags: SqlJson<Vec<MailTag>>,
}

/// A folder copy. Its flags and revision can change independently of other copies.
#[derive(Serialize, FromRow, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct Placement {
    /// ID for actions that change a folder copy.
    placement_id: i64,
    /// Local change counter. It increases on every change to the copy.
    revision: i64,
    /// Mail account that holds the copy.
    account_id: i64,
    /// Folder that holds the copy.
    folder_id: i64,
    /// Wire path of the folder.
    folder: String,
    /// IMAP UID of the copy in its folder.
    uid: u32,
    /// IMAP UIDVALIDITY of the folder when the copy was indexed.
    uid_validity: u32,
    /// Date of this copy in Unix seconds.
    sent_at: Option<i64>,
    /// IMAP `\Seen` flag.
    seen: bool,
    /// IMAP `\Flagged` flag, shown as starred.
    flagged: bool,
    /// IMAP `\Answered` flag.
    answered: bool,
    /// IMAP `\Draft` flag.
    draft: bool,
    /// IMAP `\Deleted` flag.
    deleted: bool,
    /// IMAP `$Junk` keyword.
    junk: bool,
    /// IMAP keywords excluding local tag mirrors.
    #[schemars(with = "Vec<String>")]
    server_keywords: SqlJson<Vec<String>>,
}

/// List rows are placements, so the same message can occur in more than one folder.
#[derive(Serialize, FromRow, JsonSchema)]
#[schemars(rename = "MessageSummary")]
struct Summary {
    #[sqlx(flatten)]
    #[serde(flatten)]
    message: Envelope,
    #[sqlx(flatten)]
    #[serde(flatten)]
    placement: Placement,
}

const PLACEMENT: &str = "p.id AS placement_id,p.revision,f.account_id,p.folder_id,f.path AS folder,
    p.uid,p.uid_validity,p.sent_at,p.seen,p.flagged,p.answered,p.draft,p.deleted,p.junk,
    (SELECT json_group_array(k.value) FROM json_each(p.keywords) k
       WHERE k.value NOT LIKE 'postroom-%'
         AND NOT EXISTS(SELECT 1 FROM tags WHERE mirror_keyword=k.value COLLATE NOCASE)) AS server_keywords";

const ENVELOPE: &str = "m.id,m.subject,m.from_name,m.from_address,m.snippet,m.has_attachments,
    (SELECT json_group_array(json_object('role',role,'name',name,'address',address)
       ORDER BY role,position) FROM message_addresses WHERE message_id=m.id) AS addresses,
    (SELECT json_group_array(json_object(
       'part',part,'filename',COALESCE(filename,'attachment'),'contentType',content_type,
       'contentId',content_id,'size',length(data),'inline',json(CASE inline WHEN 1 THEN 'true' ELSE 'false' END)
     ) ORDER BY part) FROM attachments WHERE message_id=m.id) AS attachments,
    (SELECT json_group_array(json_object(
       'id',t.id,'name',t.name,'color',t.color,
       'bundle',json(CASE t.bundle WHEN 1 THEN 'true' ELSE 'false' END),
       'source',a.source,'state',a.state,'model',a.model,'score',a.score,'reason',a.reason,
       'updatedAt',a.updated_at
     ) ORDER BY t.position,t.id) FROM message_tags a JOIN tags t ON t.id=a.tag_id
     WHERE a.message_id=m.id AND a.state<>'rejected') AS tags";

/// Keep orphaned messages and stale UID generations out of every reading view.
pub(crate) const COPIES: &str = " FROM placements p JOIN messages m ON m.id=p.message_id
    JOIN folders f ON f.id=p.folder_id AND f.uid_validity=p.uid_validity AND f.selectable=1";

/// The copies a list counts and pages through, without their messages. List filters reach a
/// message through `p.message_id`, so finding a page reads no message rows; a page then joins its
/// own messages (`lexical_page`).
pub(crate) const LISTED: &str = " FROM placements p
    JOIN folders f ON f.id=p.folder_id AND f.uid_validity=p.uid_validity AND f.selectable=1";

/// Whether copy p's message has a non-inline attachment. SQLite reads the IDs once from the
/// partial index `messages_with_attachments` and reads no message row.
pub(crate) const WITH_ATTACHMENTS: &str =
    "p.message_id IN (SELECT id FROM messages WHERE has_attachments=1)";

/// Whether any current, selectable copy of message m remains.
pub(crate) const VISIBLE: &str = "EXISTS (SELECT 1 FROM placements p JOIN folders f
    ON f.id=p.folder_id AND f.uid_validity=p.uid_validity WHERE p.message_id=m.id AND f.selectable=1)";

/// How much of the user's mail the local index holds.
#[derive(Serialize, FromRow, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct Coverage {
    /// Folder copies in the local index, over all selectable folders.
    indexed_messages: i64,
    /// Message counts the servers reported at the last folder syncs.
    remote_messages: i64,
    /// True when every folder and mail account is synced without errors.
    complete: bool,
}

/// One page of folder copies from the message list or a search.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(rename = "MessagePage")]
pub(crate) struct Page {
    /// Matching folder copies in result order.
    messages: Vec<Summary>,
    /// Matching copies before pagination, within any ranked candidate limit.
    total: i64,
    /// Unread messages in the full result set before pagination, within any ranked candidate limit.
    unread: i64,
    /// Offset for the next page, or null on the last page.
    next_offset: Option<i64>,
    /// Search method that produced the results.
    mode: ResultMode,
    /// Maximum ranked candidates from each index for semantic or hybrid search.
    #[serde(skip_serializing_if = "Option::is_none")]
    candidate_limit: Option<usize>,
    /// Notes about a fallback or a partial search, written for the user.
    warnings: Vec<String>,
    /// How much of the mailbox the local index holds.
    coverage: Coverage,
}

pub(crate) struct McpSearchParts {
    /// Placement IDs in result order. Join through placements to read each message.
    pub ids: Vec<i64>,
    pub total: i64,
    pub next_offset: Option<i64>,
    pub mode: ResultMode,
    pub warnings: Vec<String>,
}

impl Page {
    pub(crate) fn into_mcp_search_parts(self) -> McpSearchParts {
        McpSearchParts {
            ids: self
                .messages
                .into_iter()
                .map(|message| message.placement.placement_id)
                .collect(),
            total: self.total,
            next_offset: self.next_offset,
            mode: self.mode,
            warnings: self.warnings,
        }
    }
}

/// Search method that produced a result page.
///
/// - `recent`: no query; copies are newest first.
/// - `keyword`: full-text matches, also used when hybrid search falls back.
/// - `semantic`: embedding ranking only.
/// - `hybrid`: keyword and semantic rankings merged.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ResultMode {
    Recent,
    Keyword,
    Semantic,
    Hybrid,
}

fn add_filter(builder: &mut QueryBuilder<Sqlite>, query: &MailQuery, term: &str) {
    builder.push(LISTED);
    if !term.is_empty() {
        builder.push(" JOIN message_search ON message_search.rowid=p.message_id");
    }
    restrict(builder, query);
    if !term.is_empty() {
        builder
            .push(" AND message_search MATCH ")
            .push_bind(term.to_owned());
    }
}

/// The list filters over copies `p` in folders `f`. A filter on the message itself looks it up by
/// `p.message_id`, so a caller needs no `messages` join (`LISTED`).
fn restrict(builder: &mut QueryBuilder<Sqlite>, query: &MailQuery) {
    builder.push(" WHERE f.selectable=1");
    if let Some(id) = query.mail_account_id {
        builder.push(" AND f.account_id=").push_bind(id);
    }
    if let Some(id) = query.folder_id {
        builder.push(" AND p.folder_id=").push_bind(id);
    }
    if let Some(role) = query.collection {
        builder.push(" AND f.role=").push_bind(role.as_str());
    } else if let Some(folder) = &query.folder {
        builder.push(" AND f.path=").push_bind(folder.clone());
    }
    if let Some(sender) = &query.sender {
        builder
            .push(
                " AND EXISTS(SELECT 1 FROM messages s WHERE s.id=p.message_id
                   AND instr(lower(s.from_name||' '||s.from_address),lower(",
            )
            .push_bind(sender.clone())
            .push("))>0)");
    }
    if let Some(after) = &query.after {
        builder
            .push(" AND p.sent_at>=unixepoch(")
            .push_bind(after.clone())
            .push(")");
    }
    if let Some(before) = &query.before {
        builder
            .push(" AND p.sent_at<unixepoch(")
            .push_bind(before.clone())
            .push(")");
    }
    for (column, value) in [
        ("p.seen", query.unread.map(|unread| !unread)),
        ("p.flagged", query.flagged),
    ] {
        if let Some(value) = value {
            builder
                .push(" AND ")
                .push(column)
                .push("=")
                .push_bind(value);
        }
    }
    if let Some(value) = query.has_attachments {
        builder
            .push(if value { " AND " } else { " AND NOT " })
            .push(WITH_ATTACHMENTS);
    }
    if let Some(keyword) = &query.server_keyword {
        builder
            .push(
                " AND EXISTS(SELECT 1 FROM json_each(p.keywords) k
                WHERE k.value NOT LIKE 'postroom-%'
                AND NOT EXISTS(SELECT 1 FROM tags WHERE mirror_keyword=k.value COLLATE NOCASE)
                AND k.value COLLATE NOCASE=",
            )
            .push_bind(keyword.clone())
            .push(")");
    }
    if let Some(tag) = query.tag_id {
        builder
            .push(
                " AND EXISTS(SELECT 1 FROM message_tags a WHERE a.message_id=p.message_id
                   AND a.state='accepted' AND a.tag_id=",
            )
            .push_bind(tag)
            .push(")");
    }
    if let Some(review) = query.review {
        builder
            .push(if review { " AND (" } else { " AND NOT (" })
            .push(
                "EXISTS(SELECT 1 FROM message_tags a WHERE a.message_id=p.message_id
                        AND a.state='suggested'))",
            );
    }
}

pub(crate) fn fts_term(term: &str) -> String {
    term.split(|c: char| !c.is_alphanumeric() && c != '_')
        .filter(|value| value.chars().any(char::is_alphanumeric))
        .map(|value| format!("\"{value}\"*"))
        .collect::<Vec<_>>()
        .join(" AND ")
}

#[derive(FromRow)]
struct MatchCounts {
    total: i64,
    unread: i64,
}

const COUNTS: &str = "SELECT count(*) AS total,count(*) FILTER(WHERE p.seen=0) AS unread";
fn summary() -> QueryBuilder<Sqlite> {
    let mut select = QueryBuilder::new("SELECT ");
    select.push(ENVELOPE).push(",").push(PLACEMENT);
    select
}

async fn lexical_page(
    conn: &mut SqliteConnection,
    query: &MailQuery,
    term: &str,
    limit: i64,
    offset: i64,
) -> Result<(Vec<Summary>, MatchCounts), sqlx::Error> {
    let mut count = QueryBuilder::new(COUNTS);
    add_filter(&mut count, query, term);
    let counts = count.build_query_as().fetch_one(&mut *conn).await?;
    // Find the page's copies first, then read only their messages: SQLite computes every result
    // column before it sorts, so one query read the addresses, files and tags of every match.
    let mut select = summary();
    if term.is_empty() {
        select.push(" FROM (SELECT p.id");
        add_filter(&mut select, query, term);
        select.push(" ORDER BY p.sent_at DESC,p.id DESC");
    } else {
        select.push(" FROM (SELECT p.id,message_search.rank");
        add_filter(&mut select, query, term);
        select.push(" ORDER BY message_search.rank,p.message_id,p.id");
    }
    select
        .push(" LIMIT ")
        .push_bind(limit)
        .push(" OFFSET ")
        .push_bind(offset)
        .push(
            ") page JOIN placements p ON p.id=page.id JOIN messages m ON m.id=p.message_id
            JOIN folders f ON f.id=p.folder_id",
        )
        .push(if term.is_empty() {
            " ORDER BY p.sent_at DESC,p.id DESC"
        } else {
            " ORDER BY page.rank,p.message_id,p.id"
        });
    let messages = select.build_query_as().fetch_all(conn).await?;
    Ok((messages, counts))
}

fn fuse_ranks(lexical: Vec<i64>, semantic: Vec<i64>) -> Vec<i64> {
    let mut scores = HashMap::new();
    for ranking in [lexical, semantic] {
        for (rank, id) in ranking.into_iter().enumerate() {
            *scores.entry(id).or_insert(0.0) += 1.0 / (61 + rank) as f64;
        }
    }
    let mut ranked: Vec<(i64, f64)> = scores.into_iter().collect();
    ranked.sort_unstable_by(|(a_id, a), (b_id, b)| b.total_cmp(a).then_with(|| b_id.cmp(a_id)));
    ranked.into_iter().map(|(id, _)| id).collect()
}

// The semantic provider ranks logical messages. Fuse once per message, then expand the
// ranked IDs back to just the matching placements for counts and pagination.
async fn ranked_page(
    conn: &mut SqliteConnection,
    query: &MailQuery,
    term: &str,
    ids: Vec<i64>,
    revision: i64,
    limit: i64,
    offset: i64,
) -> Result<(Vec<Summary>, MatchCounts), sqlx::Error> {
    let mut ranked: Vec<i64> = sqlx::query_scalar(
        "SELECT value FROM json_each(?) r WHERE EXISTS
         (SELECT 1 FROM embeddings e JOIN messages m ON m.id=e.message_id
          WHERE e.message_id=r.value AND e.generation=? AND m.embedded_generation=e.generation)
         ORDER BY r.key",
    )
    .bind(SqlJson(ids))
    .bind(revision)
    .fetch_all(&mut *conn)
    .await?;
    if matches!(query.mode, Some(SearchMode::Hybrid)) {
        let mut lexical = QueryBuilder::new("SELECT DISTINCT p.message_id");
        add_filter(&mut lexical, query, term);
        lexical
            .push(" ORDER BY message_search.rank,p.message_id ASC LIMIT ")
            .push_bind(search_ai::SEARCH_CANDIDATES as i64);
        ranked = fuse_ranks(
            lexical.build_query_scalar().fetch_all(&mut *conn).await?,
            ranked,
        );
    }
    let from = |select: &mut QueryBuilder<Sqlite>, copies: &str| {
        select
            .push(copies)
            .push(" JOIN json_each(")
            .push_bind(SqlJson(&ranked))
            .push(") ranking ON ranking.value=p.message_id");
        restrict(select, query);
    };
    let mut count = QueryBuilder::new(COUNTS);
    from(&mut count, LISTED);
    let counts = count.build_query_as().fetch_one(&mut *conn).await?;
    let mut select = summary();
    from(&mut select, COPIES);
    select
        .push(" ORDER BY ranking.key,p.id LIMIT ")
        .push_bind(limit)
        .push(" OFFSET ")
        .push_bind(offset);
    Ok((select.build_query_as().fetch_all(conn).await?, counts))
}

/// List recent mail or search the indexed messages. Hybrid search falls back to keyword matches if semantic search is unavailable.
async fn mail(
    Actor(user): Actor,
    State(state): State<Server>,
    query: Result<Query<MailQuery>, QueryRejection>,
) -> Result<Json<Page>, ApiError> {
    let Query(query) = query.map_err(|_| ApiError::bad("Invalid mail filters."))?;
    list_mail(&state.store, user, query).await.map(Json)
}

pub(crate) async fn list_mail(
    store: &Store,
    user: i64,
    query: MailQuery,
) -> Result<Page, ApiError> {
    let limit = i64::from(query.limit.unwrap_or(30));
    let offset = i64::from(query.offset.unwrap_or_default());
    let raw = query.query.as_deref().unwrap_or_default();
    let dates_valid = [&query.after, &query.before]
        .into_iter()
        .flatten()
        .all(|value| {
            value.len() <= 40
                && value.contains('T')
                && mail_parser::DateTime::parse_rfc3339(value).is_some_and(|date| date.is_valid())
        });
    if !(1..=100).contains(&limit)
        || query.mail_account_id.is_some_and(|id| id <= 0)
        || query.folder_id.is_some_and(|id| id <= 0)
        || (query.folder.is_some() && query.collection.is_some())
        || query.tag_id.is_some_and(|id| id <= 0)
        || raw.len() > 1000
        || query.folder.as_ref().is_some_and(|value| value.len() > 512)
        || query.sender.as_ref().is_some_and(|value| value.len() > 512)
        || query
            .server_keyword
            .as_ref()
            .is_some_and(|value| value.len() > 128 || value.starts_with('\\'))
        || !dates_valid
    {
        return Err(ApiError::bad("Invalid mail filters."));
    }
    let term = fts_term(raw);
    let mailbox = store.mailbox(user).await.map_err(ApiError::internal)?;
    let mut mode = if term.is_empty() {
        ResultMode::Recent
    } else {
        match query.mode.unwrap_or_default() {
            SearchMode::Keyword => ResultMode::Keyword,
            SearchMode::Semantic => ResultMode::Semantic,
            SearchMode::Hybrid => ResultMode::Hybrid,
        }
    };
    let mut warnings = Vec::new();
    let mut semantic = None;
    if matches!(mode, ResultMode::Semantic | ResultMode::Hybrid) {
        let mut eligible =
            QueryBuilder::new("WITH eligible AS (SELECT DISTINCT p.message_id AS id");
        add_filter(&mut eligible, &query, "");
        match search_ai::semantic_search(store, user, raw.trim(), eligible).await {
            Ok(matches) => semantic = Some(matches),
            Err(error)
                if matches!(mode, ResultMode::Hybrid)
                    && matches!(error.0, StatusCode::CONFLICT | StatusCode::BAD_GATEWAY) =>
            {
                warnings.push("Semantic search unavailable; returning keyword matches.".into());
                mode = ResultMode::Keyword;
            }
            Err(error) => return Err(error),
        }
    }
    let mut tx = mailbox.db.begin().await.map_err(ApiError::internal)?;
    if let Some(matches) = &semantic {
        let current = configuration::generation(&mut tx, "ai.embeddings")
            .await
            .map_err(ApiError::internal)?;
        if current != matches.revision {
            if matches!(mode, ResultMode::Semantic) {
                return Err(ApiError(
                    StatusCode::CONFLICT,
                    "The embedding index changed during search. Try again.".into(),
                ));
            }
            warnings.push("Semantic index changed; returning keyword matches.".into());
            semantic = None;
            mode = ResultMode::Keyword;
        }
    }
    let candidate_limit = semantic.as_ref().map(|_| search_ai::SEARCH_CANDIDATES);
    let (messages, MatchCounts { total, unread }) = if let Some(matches) = semantic {
        warnings.extend(matches.warning);
        ranked_page(
            &mut tx,
            &query,
            &term,
            matches.ids,
            matches.revision,
            limit,
            offset,
        )
        .await
    } else {
        lexical_page(&mut tx, &query, &term, limit, offset).await
    }
    .map_err(ApiError::internal)?;
    let coverage: Coverage = sqlx::query_as(
        "WITH counts AS (
             SELECT f.id,f.message_count,f.synced_at,count(p.id) AS copies
             FROM folders f LEFT JOIN placements p ON p.folder_id=f.id AND p.uid_validity=f.uid_validity
             WHERE f.selectable=1 GROUP BY f.id
         )
         SELECT coalesce(sum(copies),0) AS indexed_messages,coalesce(sum(message_count),0) AS remote_messages,
            count(*)>0 AND min(synced_at IS NOT NULL AND copies=message_count)
            AND NOT EXISTS(SELECT 1 FROM accounts WHERE type='mail' AND (last_synced_at IS NULL OR last_error IS NOT NULL))
            AS complete FROM counts",
    )
    .fetch_one(&mut *tx)
    .await
    .map_err(ApiError::internal)?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Page {
        messages,
        total,
        unread,
        next_offset: (offset + limit < total).then_some(offset + limit),
        mode,
        candidate_limit,
        warnings,
        coverage,
    })
}

/// The range of message text to return.
#[derive(Deserialize, JsonSchema)]
struct Slice {
    /// Offset in Unicode characters. Defaults to 0.
    offset: Option<u32>,
    /// Maximum number of Unicode characters to return. Defaults to 20000.
    #[schemars(range(min = 1, max = 100000))]
    length: Option<u32>,
}

/// Message text is returned in Unicode character ranges.
#[derive(Serialize, FromRow, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(rename = "MessageDetail")]
struct Message {
    #[sqlx(flatten)]
    #[serde(flatten)]
    envelope: Envelope,
    /// Message-ID header without angle brackets.
    message_id: Option<String>,
    /// In-Reply-To header of the message.
    in_reply_to: Option<String>,
    /// Original message date in Unix seconds, independent of the copy dates.
    sent_at: Option<i64>,
    /// Unmodeled headers, grouped by lower-case name in delivery order.
    #[schemars(with = "BTreeMap<String,Vec<String>>")]
    headers: SqlJson<BTreeMap<String, Vec<String>>>,
    /// Size in bytes.
    size: i64,
    /// True when the local cache holds the full message body.
    body_cached: bool,
    /// The requested slice of the plain text.
    text: String,
    /// Length of the full plain text in Unicode characters.
    text_length: i64,
    /// Offset of the next text slice, or null when this slice reaches the end.
    #[sqlx(skip)]
    next_offset: Option<i64>,
    /// Current folder copies of the message, by account and folder.
    #[sqlx(skip)]
    placements: Vec<Placement>,
}

async fn message(
    Actor(user): Actor,
    State(state): State<Server>,
    path: Result<Path<MessagePath>, PathRejection>,
    query: Result<Query<Slice>, QueryRejection>,
) -> Result<Json<Message>, ApiError> {
    let id = MessagePath::parse(path)?;
    let Query(query) = query.map_err(|_| ApiError::bad("Invalid message text range."))?;
    let length = i64::from(query.length.unwrap_or(20_000));
    let offset = i64::from(query.offset.unwrap_or_default());
    if !(1..=100_000).contains(&length) {
        return Err(ApiError::bad("Use a text length from 1 to 100000."));
    }
    let mailbox = state
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let mut tx = mailbox.db.begin().await.map_err(ApiError::internal)?;
    let placements: Vec<Placement> = QueryBuilder::new("SELECT ")
        .push(PLACEMENT)
        .push(COPIES)
        .push(" WHERE m.id=")
        .push_bind(id)
        .push(" ORDER BY f.account_id,f.id,p.id")
        .build_query_as()
        .fetch_all(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
    if placements.is_empty() {
        return Err(ApiError::not_found("Message not found."));
    }
    let mut result: Message = QueryBuilder::new("SELECT ")
        .push(ENVELOPE)
        .push(
            ",m.size,m.body_cached,m.message_id,m.in_reply_to,m.sent_at,m.headers,
               length(m.text) AS text_length,substr(m.text,",
        )
        .push_bind(offset + 1)
        .push(",")
        .push_bind(length)
        .push(") AS text FROM messages m WHERE m.id=")
        .push_bind(id)
        .build_query_as()
        .fetch_one(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
    tx.commit().await.map_err(ApiError::internal)?;
    result.next_offset = (offset + length < result.text_length).then_some(offset + length);
    result.placements = placements;
    Ok(Json(result))
}

/// Options for an attachment request.
#[derive(Deserialize, JsonSchema)]
struct AttachmentQuery {
    /// Set to 1 to request a sanitized WebP preview.
    #[schemars(range(min = 1, max = 1))]
    preview: Option<u8>,
}

/// Download an attachment from the local cache or opt in to a WebP preview.
/// Previews accept JPEG, PNG, GIF or WebP input up to 4 MiB and 20 million pixels.
/// The WebP result is limited to 2 MiB. PDF attachments are available for download.
async fn attachment(
    Actor(user): Actor,
    State(state): State<Server>,
    headers: HeaderMap,
    path: Result<Path<AttachmentPath>, PathRejection>,
    query: Result<Query<AttachmentQuery>, QueryRejection>,
) -> Result<Response, ApiError> {
    let attachment = AttachmentPath::parse(path)?;
    let Query(query) = query.map_err(|_| ApiError::bad("Invalid preview option."))?;
    if query.preview.is_some_and(|preview| preview != 1) {
        return Err(ApiError::bad("Invalid preview option."));
    }
    let mailbox = state
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    if query.preview.is_some() {
        return mail_render::attachment_preview(&mailbox.db, &attachment, &headers).await;
    }
    let mut sql = QueryBuilder::new("SELECT a.filename,a.data");
    attachment.restrict(&mut sql);
    let (filename, contents): (Option<String>, Vec<u8>) = sql
        .build_query_as()
        .fetch_optional(&mailbox.db)
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| ApiError::not_found("Attachment not found."))?;
    let filename = filename.unwrap_or_else(|| "attachment".into());
    let filename = filename.replace(['/', '\\'], "_");
    let mut disposition = String::from("attachment; filename*=UTF-8''");
    for byte in filename.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.') {
            disposition.push(char::from(byte));
        } else {
            use std::fmt::Write as _;
            write!(disposition, "%{byte:02X}").expect("writing to a String");
        }
    }
    let mut response = contents.into_response();
    let headers = response.headers_mut();
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_str(&disposition).map_err(ApiError::internal)?,
    );
    Ok(response)
}

/// One folder of a mail account with its local and remote counts.
#[derive(Serialize, FromRow, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct FolderSummary {
    /// Folder ID.
    id: i64,
    /// Mail account that holds the folder.
    account_id: i64,
    /// Display name decoded from IMAP modified UTF-7.
    name: String,
    /// Number of current placements in this folder.
    total: i64,
    /// Number of current placements without the Seen flag.
    unread: i64,
    /// Wire path usable as a folder filter and WebSocket watch.
    path: String,
    /// Hierarchy delimiter the server reported, if any.
    delimiter: Option<String>,
    /// False for a folder that holds only child folders.
    selectable: bool,
    /// Detected role, such as `inbox`, `sent` or `trash`.
    role: Option<String>,
    /// Special-use attribute the server advertised, if any.
    special_use: Option<String>,
    /// IMAP UIDVALIDITY from the last sync, or null before the first sync.
    uid_validity: Option<u32>,
    /// Message count from the last folder sync.
    remote_count: i64,
    /// Last folder sync in Unix seconds, or null before the first sync.
    synced_at: Option<i64>,
}

async fn folders(
    Actor(user): Actor,
    State(state): State<Server>,
) -> Result<Json<Vec<FolderSummary>>, ApiError> {
    let mailbox = state
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let folders = sqlx::query_as(
        "SELECT f.id,f.account_id,f.name,f.path,f.delimiter,f.selectable,f.role,f.special_use,
          f.uid_validity,f.message_count AS remote_count,f.synced_at,
          count(p.id) AS total,count(p.id) FILTER(WHERE p.seen=0) AS unread
         FROM folders f LEFT JOIN placements p ON f.selectable=1 AND p.folder_id=f.id AND p.uid_validity=f.uid_validity
         GROUP BY f.id ORDER BY f.account_id,f.role='inbox' DESC,f.path",
    )
    .fetch_all(&mailbox.db)
    .await
    .map_err(ApiError::internal)?;
    Ok(Json(folders))
}

#[cfg(test)]
pub(crate) fn spec(routes: ApiRouter<Server>) -> serde_json::Value {
    let mut spec = aide::openapi::OpenApi::default();
    let _ = routes.finish_api(&mut spec);
    serde_json::to_value(spec).unwrap()
}

#[cfg(test)]
pub(crate) async fn seed_session(
    store: &Store,
    user: i64,
    token: &str,
    session: &str,
) -> anyhow::Result<()> {
    let id = store.provision(&format!("reader-{user}")).await?;
    assert_eq!(id, user);
    let at = crate::auth::now();
    sqlx::query("INSERT INTO sessions(id,user_id,token_digest,created_at,rotated_at,last_seen_at,expires_at,user_agent)
        VALUES(?,?,?,?,?,?,?,'fixture')")
        .bind(session).bind(user).bind(crate::storage::token_digest(token)).bind(at).bind(at).bind(at).bind(at+120_000)
        .execute(&store.server).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::Store;

    #[tokio::test]
    async fn scoped_reader_matches_body_filters_and_slices() -> anyhow::Result<()> {
        let directory = tempfile::tempdir()?;
        let store = Store::open(directory.path().to_path_buf()).await?;
        store.provision("alice").await?;
        store.provision("bob").await?;
        let queue = riverqueue::Client::builder(store.server.clone()).build()?;
        let mailbox = store.mailbox(1).await?;
        sqlx::raw_sql(
            r#"INSERT INTO accounts(id,type,label,last_synced_at) VALUES (1,'mail','Fixture',unixepoch());
               INSERT INTO folders(id,account_id,path,name,role,uid_validity,message_count,synced_at)
               VALUES (1,1,'INBOX','Inbox','inbox',42,1,unixepoch()),(2,1,'Archive','Archive','archive',42,1,unixepoch());
               INSERT INTO messages(id,identity,subject,from_address,snippet,text,has_attachments,size,body_cached)
               VALUES (1,'fixture','Subject','someone@example.test','Useful café','Useful café',1,123,1);
               INSERT INTO placements(id,message_id,folder_id,uid_validity,uid,seen,flagged,keywords,sent_at)
               VALUES (10,1,1,42,10,0,1,'["local","WORK"]',11),(20,1,2,42,1,1,0,'[]',22);
               INSERT INTO message_addresses VALUES (1,'to',0,'Alice','alice@example.test');
               INSERT INTO attachments (message_id,part,content_type,inline,data)
               VALUES (1,0,'application/octet-stream',0,x'66616b65');
               INSERT INTO message_search(rowid,subject,sender,recipients,text)
               SELECT id,subject,from_address,'alice@example.test',text FROM messages;
               INSERT INTO tags(id,name,color,mirror_keyword) VALUES (9,'Work','blue','work');
               INSERT INTO message_tags(message_id,tag_id,source,state) VALUES (1,9,'manual','accepted');
               UPDATE messages SET embedded_generation=1 WHERE id=1;
               INSERT INTO embeddings VALUES (1,0,'test',x'00000000',1);"#,
        ).execute(&mailbox.db).await?;
        let state = Server { store, queue };
        let filter = || {
            Ok(Query(
                serde_json::from_value(serde_json::json!({
                    "query": "useful ca", "folder": "INBOX", "accountId": 1, "tagId": 9, "unread": true,
                    "flagged": true, "hasAttachments": true, "keyword": "LOCAL"
                }))
                .unwrap(),
            ))
        };
        let as_error = |error: ApiError| anyhow::anyhow!("{} {}", error.0, error.1);
        let Json(found) = mail(Actor(1), State(state.clone()), filter())
            .await
            .map_err(as_error)?;
        assert_eq!(found.total, 1);
        assert_eq!(found.messages[0].message.attachments.0[0].size, 4);
        assert!(found.coverage.complete);
        assert_eq!(found.messages[0].placement.server_keywords.0, ["local"]);
        let page = list_mail(
            &state.store,
            1,
            MailQuery {
                query: Some("alice".into()),
                limit: Some(1),
                ..Default::default()
            },
        )
        .await
        .map_err(as_error)?;
        assert_eq!((page.total, page.unread, page.next_offset), (2, 1, Some(1)));
        assert_eq!(page.messages[0].placement.placement_id, 10);
        let mirrored = list_mail(
            &state.store,
            1,
            MailQuery {
                server_keyword: Some("work".into()),
                ..Default::default()
            },
        )
        .await
        .map_err(as_error)?;
        assert_eq!(mirrored.total, 0);
        let mut conn = mailbox.db.acquire().await?;
        let (rows, counts) = ranked_page(
            &mut conn,
            &MailQuery {
                mode: Some(SearchMode::Hybrid),
                unread: Some(false),
                ..Default::default()
            },
            &fts_term("alice"),
            vec![1],
            1,
            30,
            0,
        )
        .await?;
        assert_eq!((counts.total, counts.unread), (1, 0));
        assert_eq!(rows[0].placement.placement_id, 20);
        let Json(folders) = folders(Actor(1), State(state.clone()))
            .await
            .map_err(as_error)?;
        assert_eq!(
            (folders[0].total, folders[0].unread, folders[1].unread),
            (1, 1, 0)
        );
        let Json(empty) = mail(Actor(2), State(state.clone()), filter())
            .await
            .map_err(as_error)?;
        assert_eq!(empty.total, 0);
        let slice = || {
            Ok(Query(Slice {
                offset: Some(7),
                length: Some(4),
            }))
        };
        let Json(detail) = message(
            Actor(1),
            State(state.clone()),
            Ok(Path(MessagePath { id: 1 })),
            slice(),
        )
        .await
        .map_err(as_error)?;
        assert_eq!(detail.text, "café");
        assert_eq!(detail.placements.len(), 2);
        assert_eq!(detail.envelope.tags[0].id, 9);
        assert_eq!(detail.envelope.addresses[0].name, "Alice");
        assert!(!detail.placements[0].seen);
        assert!(detail.placements[1].seen);
        assert!(matches!(
            message(
                Actor(2),
                State(state),
                Ok(Path(MessagePath { id: 1 })),
                slice()
            )
            .await,
            Err(ApiError(StatusCode::NOT_FOUND, _))
        ));

        Ok(())
    }
}
