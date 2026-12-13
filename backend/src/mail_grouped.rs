use aide::axum::{ApiRouter, routing::get_with};
use axum::{
    Json,
    extract::{Query, State, rejection::QueryRejection},
    http::StatusCode,
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, types::Json as SqlJson};

use crate::{
    api::{Actor, ApiError, Server},
    search_ai::classifier::tags::TagColor,
};

pub(crate) mod highlights;
mod pages;
mod queue;
mod scope;
#[cfg(test)]
mod tests;

pub(crate) use pages::zone;
pub(crate) use queue::{MailQueueCounts, queue_counts};
pub(crate) use scope::Collection;
pub(crate) use scope::ReadSnapshot as VisibleMailSnapshot;
use scope::{ReadSnapshot, Scope};

pub(crate) fn routes() -> ApiRouter<Server> {
    ApiRouter::new()
        .api_route(
            "/api/inbox",
            get_with(grouped_mail, |op| {
                op.summary("List mail cards grouped by day and bundle.")
                    .description(
                        "Returns the signed-in user's cached mail as cards grouped by local day, newest first, with up to 50 cards per page. \
                         Copies that share their highest-priority bundle tag on one day form a bundle card, except when `tagId` is set. \
                         The folder defaults to INBOX, and copies without a usable date or held by the AI classifier are left out. \
                         Pass `nextCursor` with the same filters for the next page; a cursor from other filters returns 400.",
                    )
            }),
        )
        .api_route(
            "/api/inbox/members",
            get_with(bundle_members, |op| {
                op.summary("List the messages in one bundle card.")
                    .description(
                        "Returns the copies whose highest-priority bundle tag is `bundleTagId` on the local `day`, newest first, up to 50 per page. \
                         Use the folder filters and time zone of the grouped list that showed the bundle. \
                         Pass `nextCursor` with the same filters for the next page.",
                    )
            }),
        )
        .api_route(
            "/api/inbox/counts",
            get_with(bundle_counts, |op| {
                op.summary("Count accepted tags in a folder.")
                    .description(
                        "Returns how many current copies carry each accepted tag in the selected folders, in tag order. \
                         Tags without bundle cards are included, and tags with no copies are left out. \
                         The folder defaults to INBOX unless `folder` or `collection` is set.",
                    )
            }),
        )
        .merge(queue::routes())
}

fn bad_filters() -> ApiError {
    ApiError(
        StatusCode::BAD_REQUEST,
        "Invalid grouped mail filters.".into(),
    )
}

/// Folder role to list instead of a wire path: `sent`, `junk`, `trash` or `archive`.
#[derive(Clone, Copy, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
enum MailCardCollection {
    Sent,
    Junk,
    Trash,
    Archive,
}

impl From<MailCardCollection> for Collection {
    fn from(value: MailCardCollection) -> Self {
        match value {
            MailCardCollection::Sent => Self::Sent,
            MailCardCollection::Junk => Self::Junk,
            MailCardCollection::Trash => Self::Trash,
            MailCardCollection::Archive => Self::Archive,
        }
    }
}

// Tag-filtered results have no bundles to expand, so only the grouped list
// accepts tagId.
macro_rules! card_query {
    ($name:ident { $($extra:tt)* }) => {
        /// Folder filters, time zone and continuation for a mail card list.
        #[derive(Deserialize, JsonSchema)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct $name {
            /// Limit to one connected mail account.
            #[serde(rename="accountId")]
            mail_account_id: Option<i64>,
            /// Wire path. Defaults to INBOX if no role is requested.
            #[schemars(length(min=1,max=512))]
            folder: Option<String>,
            /// Select the folder role instead of filtering by wire path.
            collection: Option<MailCardCollection>,
            /// Select copies by their Seen flag.
            unread: Option<bool>,
            /// Select starred or unstarred copies.
            flagged: Option<bool>,
            /// Select messages with or without non-inline attachments.
            has_attachments: Option<bool>,
            /// IANA time zone used for day boundaries. Defaults to Europe/Copenhagen.
            time_zone: Option<String>,
            /// Opaque continuation token from the same route, time zone and filters.
            cursor: Option<String>,
            $($extra)*
        }

        impl $name {
            fn scope(&self, tag_id: Option<i64>) -> Result<Scope, ApiError> {
                let scope = Scope {
                    mail_account_id: self.mail_account_id,
                    folder: self.folder.clone().or_else(|| self.collection.is_none().then(|| "INBOX".to_owned())),
                    collection: self.collection.map(Collection::from),
                    unread: self.unread,
                    flagged: self.flagged,
                    has_attachments: self.has_attachments,
                    tag_id,
                };
                scope.validate(512)?;
                Ok(scope)
            }
        }
    };
}

card_query!(GroupedQuery {
    /// Restrict to accepted membership in this tag. These results show individual messages.
    tag_id: Option<i64>,
});
card_query!(MembersQuery {
    /// The local day of the bundle card in the selected time zone.
    #[schemars(extend("format" = "date"))]
    day: String,
    /// ID of the accepted tag from the selected bundle card.
    bundle_tag_id: i64,
});

/// Folder filters for tag counts.
#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CountsQuery {
    /// Limit to one connected mail account.
    #[serde(rename = "accountId")]
    mail_account_id: Option<i64>,
    /// Wire path. Defaults to INBOX if no collection is requested.
    folder: Option<String>,
    /// Select the folder role instead of filtering by wire path.
    collection: Option<Collection>,
}

/// Review state of a tag on a card: `accepted` or `suggested`.
#[derive(Clone, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
enum CardTagState {
    Accepted,
    Suggested,
}

/// A tag shown on a mail card.
#[derive(Clone, Deserialize, Serialize, JsonSchema)]
struct CardTag {
    /// Tag ID.
    id: i64,
    /// Tag name, cut to 40 characters.
    name: String,
    /// Tag color.
    color: TagColor,
    /// Whether the tag is accepted or awaits review.
    state: CardTagState,
}

/// The message a card opens, with its sender, subject and highlights.
#[derive(Clone, Serialize, FromRow, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct MailCardLead {
    /// Logical message to open.
    id: i64,
    /// Copy whose flags are displayed.
    placement_id: i64,
    /// Local change counter of the copy.
    revision: i64,
    /// Mail account that holds the copy.
    account_id: i64,
    /// Date of this copy in UTC.
    #[schemars(extend("format" = "date-time"))]
    date: String,
    /// Sender address, cut to 256 characters.
    sender: String,
    /// The From header's display name; empty when it has none or has not been read yet.
    sender_name: String,
    /// Subject, cut to 256 characters.
    subject: String,
    /// Local facts supported by the cached Inbox copy.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(with = "Option<Vec<highlights::MailHighlight>>", length(max = 4))]
    highlights: Option<SqlJson<Vec<highlights::MailHighlight>>>,
}

/// A message card with its flags, preview and first tags.
#[derive(Clone, Serialize, FromRow, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct GroupedMessage {
    #[serde(flatten)]
    #[sqlx(flatten)]
    message: MailCardLead,
    /// Text preview, cut to 240 characters.
    snippet: String,
    /// True when the copy has no Seen flag.
    unread: bool,
    /// True when the copy has the Flagged flag.
    starred: bool,
    /// True when the message has at least one non-inline attachment.
    has_attachments: bool,
    /// Up to two accepted or suggested tags, sorted by name.
    #[schemars(with = "Vec<CardTag>", length(max = 2))]
    tags: SqlJson<Vec<CardTag>>,
    /// Total accepted and suggested tags, including those omitted from the preview.
    tag_count: i64,
}

/// The tag that groups a bundle card.
#[derive(Clone, FromRow, Serialize, JsonSchema)]
struct BundleTag {
    /// Tag ID. Pass it as `bundleTagId` to list the bundle's members.
    id: i64,
    /// Tag name, cut to 40 characters.
    name: String,
    /// Tag color.
    color: TagColor,
}

#[derive(Serialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "lowercase")]
/// A single message or a bundle of copies sharing the same highest-priority bundle tag.
enum GroupedCard {
    /// One message.
    Message {
        /// The message on the card.
        message: GroupedMessage,
    },
    /// Two or more copies on one day that share a bundle tag.
    Bundle {
        /// The bundle tag.
        tag: BundleTag,
        /// The newest copy in the bundle.
        newest: MailCardLead,
        /// Copies in the bundle on this day.
        total: i64,
        /// Unread copies in the bundle on this day.
        unread: i64,
        /// True when any copy in the bundle is starred.
        starred: bool,
    },
}

#[derive(Serialize, JsonSchema)]
/// Local calendar day with counts over all matching copies, including those on other pages.
struct GroupedDay {
    /// Local date as YYYY-MM-DD.
    #[schemars(extend("format" = "date"))]
    day: String,
    /// True when the previous page ended in the same day.
    continued: bool,
    /// Matching copies on this day.
    total: i64,
    /// Unread matching copies on this day.
    unread: i64,
    /// Cards for this day on this page, newest first.
    rows: Vec<GroupedCard>,
}

#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
/// Up to fifty cards, newest first. Resume with nextCursor and the same filters.
struct GroupedMailPage {
    /// IANA time zone used for day boundaries.
    time_zone: String,
    /// Days on this page, newest first.
    days: Vec<GroupedDay>,
    /// Cursor for the next page, or null on the last page.
    next_cursor: Option<String>,
}

#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
/// A single local day's matching copies for one bundle.
struct BundleMembersPage {
    /// IANA time zone used for day boundaries.
    time_zone: String,
    /// Member copies, newest first.
    messages: Vec<GroupedMessage>,
    /// Cursor for the next page, or null on the last page.
    next_cursor: Option<String>,
}

/// The number of copies with one accepted tag.
#[derive(Serialize, FromRow, JsonSchema)]
pub(crate) struct BundleCount {
    /// Tag ID.
    id: i64,
    /// Current copies with the accepted tag.
    count: i64,
}

#[derive(Serialize, JsonSchema)]
/// Accepted tag counts in the requested folders. Defaults to Inbox.
struct BundleCounts {
    /// Counts in tag order. Tags with no copies are left out.
    counts: Vec<BundleCount>,
}

/// Defaults to Inbox. List local-day message cards and winning tag bundles from the cached mailbox.
/// Each page contains up to 50 cards and omits cached messages without a usable date.
async fn grouped_mail(
    Actor(user): Actor,
    State(server): State<Server>,
    query: Result<Query<GroupedQuery>, QueryRejection>,
) -> Result<Json<GroupedMailPage>, ApiError> {
    let Query(query) = query.map_err(|_| bad_filters())?;
    let scope = query.scope(query.tag_id)?;
    let zone = pages::zone(query.time_zone.as_deref())?;
    let key = pages::cursor_key(user, &scope, &zone, None)?;
    let cursor = pages::read_cursor(query.cursor.as_deref(), &key, &zone)?;
    let mut snapshot = ReadSnapshot::open(&server.store, user)
        .await
        .map_err(ApiError::internal)?;
    let page = pages::grouped(&mut snapshot, &scope, &zone, &key, cursor)
        .await
        .map_err(ApiError::internal)?;
    snapshot.finish().await.map_err(ApiError::internal)?;
    Ok(Json(page))
}

/// List the matching members whose winning bundle is the given tag on this local day.
/// Each page contains up to 50 messages.
async fn bundle_members(
    Actor(user): Actor,
    State(server): State<Server>,
    query: Result<Query<MembersQuery>, QueryRejection>,
) -> Result<Json<BundleMembersPage>, ApiError> {
    let Query(query) = query.map_err(|_| bad_filters())?;
    let scope = query.scope(None)?;
    if query.bundle_tag_id <= 0 {
        return Err(bad_filters());
    }
    let zone = pages::zone(query.time_zone.as_deref())?;
    let day = pages::parse_day(&query.day).ok_or_else(bad_filters)?;
    let key = pages::cursor_key(user, &scope, &zone, Some((&query.day, query.bundle_tag_id)))?;
    let cursor = pages::read_cursor(query.cursor.as_deref(), &key, &zone)?;
    if cursor
        .as_ref()
        .is_some_and(|cursor| cursor.day != query.day || cursor.position.is_none())
    {
        return Err(pages::bad_cursor());
    }
    let mut snapshot = ReadSnapshot::open(&server.store, user)
        .await
        .map_err(ApiError::internal)?;
    let page = pages::members(
        &mut snapshot,
        &scope,
        &zone,
        day,
        query.bundle_tag_id,
        &key,
        cursor,
    )
    .await
    .map_err(ApiError::internal)?;
    snapshot.finish().await.map_err(ApiError::internal)?;
    Ok(Json(page))
}

/// Count accepted tag memberships in the mailbox scope, including tags without bundle cards.
async fn bundle_counts(
    Actor(user): Actor,
    State(server): State<Server>,
    query: Result<Query<CountsQuery>, QueryRejection>,
) -> Result<Json<BundleCounts>, ApiError> {
    let Query(query) = query.map_err(|_| bad_filters())?;
    if query
        .folder
        .as_ref()
        .is_some_and(|folder| folder.chars().count() > 1000)
    {
        return Err(bad_filters());
    }
    let folder = query
        .folder
        .or_else(|| query.collection.is_none().then(|| "INBOX".to_owned()));
    let counts = scoped_bundle_counts(
        &server.store,
        user,
        query.mail_account_id,
        folder,
        query.collection,
    )
    .await?;
    Ok(Json(BundleCounts { counts }))
}

/// Accepted tag memberships per tag in a mailbox scope, for /api/inbox/counts and MCP.
pub(crate) async fn scoped_bundle_counts(
    store: &crate::storage::Store,
    user: i64,
    mail_account_id: Option<i64>,
    folder: Option<String>,
    collection: Option<Collection>,
) -> Result<Vec<BundleCount>, ApiError> {
    let scope = Scope {
        mail_account_id,
        folder,
        collection,
        ..Scope::default()
    };
    scope.validate(1000)?;
    let mut snapshot = ReadSnapshot::open(store, user)
        .await
        .map_err(ApiError::internal)?;
    let counts = snapshot.counts(&scope).await.map_err(ApiError::internal)?;
    snapshot.finish().await.map_err(ApiError::internal)?;
    Ok(counts)
}
