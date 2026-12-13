use aide::axum::{ApiRouter, routing::get_with};
use axum::{
    Json,
    extract::{Query, State, rejection::QueryRejection},
    http::StatusCode,
};
use jiff::{civil::Date, tz::TimeZone};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, QueryBuilder, Sqlite, SqlitePool};

use crate::api::{Actor, ApiError, Server};

#[cfg(test)]
mod tests;

pub(crate) fn routes() -> ApiRouter<Server> {
    ApiRouter::new().api_route(
        "/api/files",
        get_with(list_mail_files, |op| {
            op.summary("List cached attachments as files.")
                .description(
                    "Returns the non-inline attachments that the signed-in user's local cache holds, one row per file and folder copy. \
                     Junk, Drafts and Outbox are always excluded, and Trash appears only with `folder=trash`. \
                     Rows are newest first unless `sort` and `order` say otherwise. \
                     Returns 400 for invalid filters.",
                )
        }),
    )
}

/// File type from the MIME type or the filename extension: `pdf`, `image`, `document`,
/// `spreadsheet`, `archive` or `other`.
#[derive(Clone, Copy, Deserialize, Serialize, sqlx::Type, JsonSchema)]
#[serde(rename_all = "lowercase")]
#[sqlx(rename_all = "lowercase")]
enum MailFileKind {
    Pdf,
    Image,
    Document,
    Spreadsheet,
    Archive,
    Other,
}

/// Folder group. `inbox` is the INBOX path. `sent`, `archive` and `trash` use the folder role.
/// `other` is any folder outside those groups.
#[derive(Clone, Copy, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
enum MailFileFolder {
    Inbox,
    Sent,
    Archive,
    Other,
    Trash,
}

/// `sent` selects copies in Sent folders. `received` selects all other copies.
#[derive(Clone, Copy, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
enum MailFileDirection {
    Received,
    Sent,
}

/// Sort key: the copy's `date`, the file `name` or the file `size`.
#[derive(Clone, Copy, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
enum MailFileSort {
    #[default]
    Date,
    Name,
    Size,
}

/// Sort direction: `asc` or `desc`.
#[derive(Clone, Copy, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
enum MailFileOrder {
    Asc,
    Desc,
}

/// Filters, sorting and paging for the file list.
#[derive(Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct MailFileQuery {
    /// Find a literal filename substring or keyword prefixes in the containing message.
    query: Option<String>,
    /// Limit to one file type.
    kind: Option<MailFileKind>,
    /// First UTC calendar day, inclusive.
    #[schemars(extend("format"="date"))]
    after: Option<String>,
    /// Last UTC calendar day, inclusive.
    #[schemars(extend("format"="date"))]
    before: Option<String>,
    /// Find a literal substring in the sender or cached recipient addresses.
    person: Option<String>,
    /// Limit to one mail account.
    #[serde(rename = "accountId")]
    mail_account_id: Option<i64>,
    /// Trash is opt-in. Junk, Drafts and Outbox are excluded.
    folder: Option<MailFileFolder>,
    /// Limit to sent or received copies.
    direction: Option<MailFileDirection>,
    /// Defaults to date sorting.
    sort: Option<MailFileSort>,
    /// Defaults to ascending for name and descending for size or date.
    order: Option<MailFileOrder>,
    /// Number of files per page. Defaults to 50.
    #[schemars(range(min = 1, max = 200))]
    limit: Option<u32>,
    /// Number of files to skip.
    #[schemars(range(max = 1000000))]
    offset: Option<u32>,
}

#[derive(Serialize, FromRow, JsonSchema)]
#[serde(rename_all = "camelCase")]
/// One non-inline cached part in the matching folder copy.
struct MailFile {
    /// Use messageId and part with GET /api/messages/{id}/attachments/{part}.
    message_id: i64,
    /// Cached MIME part number.
    part: u32,
    /// Folder copy that holds the file.
    placement_id: i64,
    /// Filename from the message, or `attachment` when it has none.
    filename: String,
    /// MIME type declared by the sender, or `application/octet-stream`.
    content_type: String,
    /// Decoded length in bytes.
    size: i64,
    /// Classification based on MIME type or filename extension.
    kind: MailFileKind,
    /// Date of the copy as an RFC 3339 UTC timestamp, or null when unknown.
    date: Option<String>,
    /// Subject of the message.
    subject: String,
    /// Sender address.
    sender: String,
    /// To, Cc and Bcc addresses, separated by commas.
    recipients: String,
    /// Wire path of the folder.
    folder: String,
    /// Mail account that holds the copy.
    account_id: i64,
    /// True when the copy belongs to a Sent folder.
    sent: bool,
}

#[derive(Serialize, JsonSchema)]
/// Ordered files and total before pagination.
struct MailFilePage {
    /// Files on this page.
    files: Vec<MailFile>,
    /// Matching files before pagination.
    total: i64,
    /// Offset of this page.
    offset: u32,
    /// Page size used.
    limit: u32,
}

#[derive(FromRow)]
struct MailFileRow {
    #[sqlx(flatten)]
    file: MailFile,
    total: i64,
}

/// Browse non-inline attachments already cached for the signed-in user.
async fn list_mail_files(
    Actor(user): Actor,
    State(server): State<Server>,
    query: Result<Query<MailFileQuery>, QueryRejection>,
) -> Result<Json<MailFilePage>, ApiError> {
    let Query(query) = query.map_err(|_| bad_filters())?;
    let filters = Filters::try_from(query)?;
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(
        filters
            .page(&mailbox.db)
            .await
            .map_err(ApiError::internal)?,
    ))
}

fn bad_filters() -> ApiError {
    ApiError(StatusCode::BAD_REQUEST, "Invalid file filters.".into())
}

fn utc_day(value: String) -> Result<i64, ApiError> {
    if value.len() != 10 || value.as_bytes()[4] != b'-' || value.as_bytes()[7] != b'-' {
        return Err(bad_filters());
    }
    let date = value.parse::<Date>().map_err(|_| bad_filters())?;
    Ok(date
        .at(0, 0, 0, 0)
        .to_zoned_datetime(TimeZone::UTC)
        .map_err(|_| bad_filters())?
        .timestamp()
        .as_second())
}

struct Filters {
    query: String,
    kind: Option<MailFileKind>,
    after: Option<i64>,
    before: Option<i64>,
    person: String,
    mail_account_id: Option<i64>,
    folder: Option<MailFileFolder>,
    direction: Option<MailFileDirection>,
    sort: MailFileSort,
    order: MailFileOrder,
    limit: u32,
    offset: u32,
}

impl TryFrom<MailFileQuery> for Filters {
    type Error = ApiError;

    fn try_from(input: MailFileQuery) -> Result<Self, Self::Error> {
        let query = input.query.unwrap_or_default().trim().to_owned();
        let person = input.person.unwrap_or_default().trim().to_owned();
        let sort = input.sort.unwrap_or_default();
        let order = input.order.unwrap_or(match sort {
            MailFileSort::Name => MailFileOrder::Asc,
            MailFileSort::Date | MailFileSort::Size => MailFileOrder::Desc,
        });
        let limit = input.limit.unwrap_or(50);
        let offset = input.offset.unwrap_or_default();
        if !(1..=200).contains(&limit)
            || offset > 1_000_000
            || input.mail_account_id.is_some_and(|id| id <= 0)
            || [&query, &person]
                .iter()
                .any(|text| text.chars().count() > 200 || text.contains('\0'))
        {
            return Err(bad_filters());
        }
        Ok(Self {
            query,
            person,
            sort,
            order,
            limit,
            offset,
            kind: input.kind,
            after: input.after.map(utc_day).transpose()?,
            before: input
                .before
                .map(utc_day)
                .transpose()?
                .map(|day| day + 86_400),
            mail_account_id: input.mail_account_id,
            folder: input.folder,
            direction: input.direction,
        })
    }
}

// Folder kinds come from the stored role (imap::reconcile::assign_roles).
const FOLDERS: &str = "WITH roles AS MATERIALIZED (
    SELECT f.id,f.account_id,f.uid_validity,f.path,f.name,f.delimiter,
        f.path='INBOX' COLLATE NOCASE AS inbox,
        coalesce(f.role='sent',0) AS sent,
        coalesce(f.role='archive',0) AS archive,
        coalesce(f.role='trash',0) AS trash,
        coalesce(f.role='junk',0) AS junk,
        coalesce(f.role IN ('drafts','outbox'),0) AS unsent
    FROM folders f WHERE f.selectable=1
)";

// Match MIME types or the final extension, in the shared Files kind precedence.
const FILE_KIND: &str = "CASE
  WHEN mime IN ('application/pdf','application/x-pdf') OR name GLOB '*.pdf' THEN 'pdf'
  WHEN mime GLOB 'image/*' OR name GLOB '*.png' OR name GLOB '*.jpg' OR name GLOB '*.jpeg' OR name GLOB '*.gif'
    OR name GLOB '*.webp' OR name GLOB '*.avif' OR name GLOB '*.heic' OR name GLOB '*.heif' OR name GLOB '*.tif'
    OR name GLOB '*.tiff' OR name GLOB '*.bmp' OR name GLOB '*.svg' THEN 'image'
  WHEN mime IN ('application/msword','application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.oasis.opendocument.text','application/rtf','text/rtf','text/plain','text/markdown',
    'application/vnd.apple.pages','application/vnd.ms-powerpoint',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation','application/vnd.oasis.opendocument.presentation')
    OR name GLOB '*.doc' OR name GLOB '*.docx' OR name GLOB '*.odt' OR name GLOB '*.rtf' OR name GLOB '*.txt'
    OR name GLOB '*.md' OR name GLOB '*.pages' OR name GLOB '*.ppt' OR name GLOB '*.pptx' OR name GLOB '*.odp'
    OR name GLOB '*.key' THEN 'document'
  WHEN mime IN ('application/vnd.ms-excel','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.oasis.opendocument.spreadsheet','application/vnd.apple.numbers','text/csv','text/tab-separated-values')
    OR name GLOB '*.xls' OR name GLOB '*.xlsx' OR name GLOB '*.ods' OR name GLOB '*.numbers' OR name GLOB '*.csv'
    OR name GLOB '*.tsv' THEN 'spreadsheet'
  WHEN mime IN ('application/zip','application/x-zip-compressed','application/x-7z-compressed','application/x-rar-compressed',
    'application/vnd.rar','application/gzip','application/x-gzip','application/x-tar','application/x-bzip2','application/x-xz')
    OR name GLOB '*.zip' OR name GLOB '*.7z' OR name GLOB '*.rar' OR name GLOB '*.gz' OR name GLOB '*.tgz'
    OR name GLOB '*.tar' OR name GLOB '*.bz2' OR name GLOB '*.xz' THEN 'archive'
  ELSE 'other' END";

impl Filters {
    fn order_sql(&self, alias: &str) -> String {
        let column = match self.sort {
            MailFileSort::Date => "sent_at",
            MailFileSort::Name => "name",
            MailFileSort::Size => "size",
        };
        let direction = match self.order {
            MailFileOrder::Asc => "ASC",
            MailFileOrder::Desc => "DESC",
        };
        format!(
            "{alias}{column} {direction} NULLS LAST,{alias}sent_at DESC,{alias}message_id DESC,{alias}part ASC,{alias}placement_id DESC"
        )
    }

    fn matching(&self) -> QueryBuilder<Sqlite> {
        let mut sql = QueryBuilder::new(FOLDERS);
        sql.push(", candidates AS (
            SELECT m.id AS message_id,p.id AS placement_id,p.folder_id,a.part,lower(coalesce(nullif(a.filename,''),'attachment')) AS name,
                lower(a.content_type) AS mime,length(a.data) AS size,p.sent_at
            FROM attachments a JOIN messages m ON m.id=a.message_id
            JOIN placements p ON p.message_id=m.id
            JOIN roles f ON f.id=p.folder_id AND f.uid_validity=p.uid_validity
            WHERE a.inline=0 AND NOT f.unsent AND NOT p.junk
                AND NOT EXISTS(SELECT 1 FROM roles j WHERE j.account_id=f.account_id AND j.junk
                    AND (j.id=f.id OR instr(f.path,j.path||coalesce(nullif(j.delimiter,''),'/'))=1))");
        sql.push(match self.folder {
            Some(MailFileFolder::Inbox) => " AND f.inbox AND NOT f.trash",
            Some(MailFileFolder::Sent) => " AND f.sent AND NOT f.trash",
            Some(MailFileFolder::Archive) => " AND f.archive AND NOT f.trash",
            Some(MailFileFolder::Other) => " AND NOT (f.inbox OR f.sent OR f.archive OR f.trash)",
            Some(MailFileFolder::Trash) => " AND f.trash",
            None => " AND NOT f.trash",
        });
        if let Some(direction) = self.direction {
            sql.push(match direction {
                MailFileDirection::Sent => " AND f.sent",
                MailFileDirection::Received => " AND NOT f.sent",
            });
        }
        if let Some(account) = self.mail_account_id {
            sql.push(" AND f.account_id=").push_bind(account);
        }
        if let Some(after) = self.after {
            sql.push(" AND p.sent_at>=").push_bind(after);
        }
        if let Some(before) = self.before {
            sql.push(" AND p.sent_at<").push_bind(before);
        }
        if !self.person.is_empty() {
            sql.push(" AND (instr(lower(m.from_name||' '||m.from_address),lower(").push_bind(&self.person)
                .push("))>0 OR EXISTS(SELECT 1 FROM message_addresses r WHERE r.message_id=m.id AND r.role<>'reply_to' AND instr(lower(r.name||' '||r.address),lower(")
                .push_bind(&self.person).push("))>0))");
        }
        self.add_search(&mut sql);
        sql.push("), classified AS (SELECT candidates.*,")
            .push(FILE_KIND)
            .push(" AS kind FROM candidates), matches AS (SELECT * FROM classified");
        if let Some(kind) = self.kind {
            sql.push(" WHERE kind=").push_bind(kind);
        }
        sql.push(")");
        sql
    }

    fn add_search(&self, sql: &mut QueryBuilder<Sqlite>) {
        if self.query.is_empty() {
            return;
        }
        sql.push(" AND (instr(lower(coalesce(nullif(a.filename,''),'attachment')),lower(")
            .push_bind(&self.query)
            .push("))>0");
        let term = crate::mail_api::fts_term(&self.query);
        if !term.is_empty() {
            sql.push(" OR m.id IN (SELECT rowid FROM message_search WHERE message_search MATCH ")
                .push_bind(term)
                .push(")");
        }
        sql.push(")");
    }

    async fn page(&self, db: &SqlitePool) -> Result<MailFilePage, sqlx::Error> {
        let mut conn = db.begin().await?;
        let rows: Vec<MailFileRow> = self.matching()
            .push(", page AS (SELECT *,count(*) OVER () AS total FROM matches ORDER BY ")
            .push(self.order_sql(""))
            .push(" LIMIT ").push_bind(self.limit).push(" OFFSET ").push_bind(self.offset)
            .push(") SELECT p.total,p.message_id,p.part,p.placement_id,coalesce(nullif(a.filename,''),'attachment') AS filename,
                    coalesce(nullif(a.content_type,''),'application/octet-stream') AS content_type,p.size,p.kind,
                    strftime('%Y-%m-%dT%H:%M:%fZ',p.sent_at,'unixepoch') AS date,
                    m.subject,m.from_address AS sender,coalesce((SELECT group_concat(address,', ' ORDER BY role,position) FROM message_addresses WHERE message_id=m.id AND role<>'reply_to'), '') AS recipients,
                    f.path AS folder,f.account_id,f.sent
                  FROM page p JOIN messages m ON m.id=p.message_id JOIN roles f ON f.id=p.folder_id
                  JOIN attachments a ON a.message_id=p.message_id AND a.part=p.part
                  ORDER BY ").push(self.order_sql("p."))
            .build_query_as().fetch_all(&mut *conn).await?;
        let total = match rows.first() {
            Some(row) => row.total,
            None if self.offset == 0 => 0,
            None => {
                self.matching()
                    .push(" SELECT count(*) FROM matches")
                    .build_query_scalar()
                    .fetch_one(&mut *conn)
                    .await?
            }
        };
        conn.commit().await?;
        Ok(MailFilePage {
            files: rows.into_iter().map(|row| row.file).collect(),
            total,
            offset: self.offset,
            limit: self.limit,
        })
    }
}
