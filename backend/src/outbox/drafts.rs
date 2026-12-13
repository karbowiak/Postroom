use std::collections::BTreeSet;

use axum::http::StatusCode;
use mail_parser::{AddressList, Message, MessageParser};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, SqliteConnection, SqlitePool, types::Json};
use uuid::Uuid;

use crate::api::{ApiError, Server};

use super::{bad, compose, conflict, followup, missing};

const MAX_FILE: usize = 10 * 1024 * 1024;
const MAX_FILES: i64 = 30;
const MAX_DRAFT_FILES: i64 = 20 * 1024 * 1024;

/// The editable content of a draft.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Fields {
    /// Recipient addresses, checked again at send time.
    pub to: Vec<String>,
    #[serde(default)]
    /// Visible copies.
    pub cc: Vec<String>,
    #[serde(default)]
    /// Blind copies. These addresses are omitted from the submitted MIME headers.
    pub bcc: Vec<String>,
    /// Single-line message subject.
    pub subject: String,
    /// Plain text body, including any signature and quoted material.
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    /// Message-ID of the parent in a reply thread.
    pub in_reply_to: Option<String>,
    #[serde(default)]
    /// Earlier Message-IDs in thread order.
    pub references: Vec<String>,
    #[serde(default)]
    /// Uploaded attachment UUIDs to keep, in MIME order.
    pub attachment_ids: Vec<String>,
}

impl Fields {
    pub fn validate(&self) -> Result<(), ApiError> {
        let valid_header =
            |value: &str, max| value.len() <= max && !value.chars().any(char::is_control);
        if [&self.to, &self.cc, &self.bcc]
            .into_iter()
            .any(|items| items.len() > 100 || items.iter().any(|value| !valid_header(value, 254)))
            || !valid_header(&self.subject, 998)
            || self.text.len() > 1_000_000
            || self
                .in_reply_to
                .as_deref()
                .is_some_and(|id| thread_id(id).is_none())
            || self.references.len() > 50
            || self.references.iter().any(|id| thread_id(id).is_none())
            || self.attachment_ids.len() > MAX_FILES as usize
        {
            return Err(bad("The draft contains invalid or oversized fields."));
        }
        let mut files = BTreeSet::new();
        for id in &self.attachment_ids {
            if canonical_id(id)? != *id || !files.insert(id) {
                return Err(bad("Invalid or duplicate attachment ID."));
            }
        }
        Ok(())
    }

    pub fn recipients(&self) -> Result<Vec<String>, ApiError> {
        let mut seen = BTreeSet::new();
        let mut recipients = Vec::new();
        for mailbox in self.to.iter().chain(&self.cc).chain(&self.bcc) {
            if !address(mailbox) {
                return Err(bad("Complete each recipient email address before sending."));
            }
            let (local, domain) = mailbox.rsplit_once('@').expect("validated address");
            if seen.insert((local.to_owned(), domain.to_ascii_lowercase())) {
                recipients.push(mailbox.clone());
            }
        }
        if recipients.is_empty() {
            return Err(bad("Add at least one recipient."));
        }
        Ok(recipients)
    }
}

pub(super) fn address(value: &str) -> bool {
    let Some((local, domain)) = value.rsplit_once('@') else {
        return false;
    };
    value.len() <= 254
        && !local.is_empty()
        && local.len() <= 64
        && local.split('.').all(|segment| {
            !segment.is_empty()
                && segment.bytes().all(|byte| {
                    byte.is_ascii_alphanumeric()
                        || byte == 96
                        || b"!#$%&'*+-/=?^_{|}~".contains(&byte)
                })
        })
        && domain.contains('.')
        && domain.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
}

pub(super) fn thread_id(value: &str) -> Option<String> {
    let value = value
        .strip_prefix('<')
        .and_then(|value| value.strip_suffix('>'))
        .unwrap_or(value);
    let (left, right) = value.split_once('@')?;
    let valid = |byte: u8| byte.is_ascii_graphic() && !b"<>()[]\\,;:\"@".contains(&byte);
    (!left.is_empty()
        && !right.is_empty()
        && value.len() <= 250
        && left.bytes().all(valid)
        && right.bytes().all(valid))
    .then(|| format!("<{value}>"))
}

pub(crate) fn canonical_id(value: &str) -> Result<String, ApiError> {
    Uuid::parse_str(value)
        .map(|uuid| uuid.to_string())
        .map_err(|_| bad("Invalid draft or attachment ID."))
}

/// Kind of draft.
///
/// - `new`: a blank draft.
/// - `reply`: addressed to the sender, or to the Reply-To addresses.
/// - `reply-all`: a reply that also copies the other To and Cc recipients.
/// - `forward`: the message quoted for new recipients, with its attachments.
#[derive(Clone, Copy, Default, Deserialize, PartialEq, Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Mode {
    #[default]
    New,
    Reply,
    ReplyAll,
    Forward,
}

/// Where a draft is in its life.
///
/// - `draft`: editable.
/// - `queued`: waiting for its send time. It can still be cancelled.
/// - `sending`: SMTP submission is in progress.
/// - `uncertain`: submission was interrupted. Check delivery before sending a replacement.
/// - `sent-unfiled`: sent, but not yet saved in the Sent folder.
/// - `sent`: sent and saved in the Sent folder.
#[derive(Debug, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum DraftState {
    Draft,
    Queued,
    Sending,
    Uncertain,
    SentUnfiled,
    Sent,
}

#[derive(FromRow)]
pub(super) struct DraftRow {
    pub id: String,
    #[sqlx(rename = "account_id")]
    pub mail_account_id: Option<i64>,
    pub revision: i64,
    #[sqlx(rename = "fields")]
    pub data: Json<Fields>,
    pub message_id: String,
    pub state: String,
    pub error: Option<String>,
    pub warning: Option<String>,
    pub send_at: Option<i64>,
    pub updated_at: i64,
}

/// A local draft with its state and attachments.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Draft {
    /// Local draft UUID.
    id: String,
    /// Increases on every saved change. Pass it back to save, send or move the draft.
    revision: i64,
    #[serde(flatten)]
    fields: Fields,
    /// Where the draft is in its life.
    state: DraftState,
    /// Last delivery or filing error, written for the user, or null.
    error: Option<String>,
    /// Point to review before sending, written for the user, or null.
    warning: Option<String>,
    /// Sending mail account, or null when none is set.
    mail_account_id: Option<i64>,
    /// Stable MIME Message-ID shared by the submission and Sent copy.
    message_id: String,
    /// Scheduled send time in Unix milliseconds.
    send_at: Option<i64>,
    /// Last local change in Unix milliseconds.
    updated_at: i64,
    /// Files uploaded to the draft, in upload order. It can list an upload that `attachmentIds`
    /// leaves out until a save deletes it.
    attachments: Vec<AttachmentSummary>,
    /// Provider copy status for an editable draft.
    mirror_status: Option<followup::mirror::DraftMirrorStatus>,
}

/// A draft row in a list.
#[derive(FromRow, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DraftSummary {
    /// Sending mail account, or null when none is set.
    mail_account_id: Option<i64>,
    /// Local draft UUID.
    id: String,
    /// Current revision.
    revision: i64,
    /// Where the draft is in its life.
    #[sqlx(try_from = "String")]
    state: DraftState,
    /// Last delivery or filing error, written for the user, or null.
    error: Option<String>,
    /// Point to review before sending, written for the user, or null.
    warning: Option<String>,
    /// Scheduled send time in Unix milliseconds.
    send_at: Option<i64>,
    /// Last local change in Unix milliseconds.
    updated_at: i64,
    /// Subject line.
    subject: String,
    /// Primary recipient addresses, in the order entered.
    #[sqlx(json)]
    recipients: Vec<String>,
}

impl TryFrom<String> for DraftState {
    type Error = anyhow::Error;

    fn try_from(state: String) -> Result<Self, Self::Error> {
        match state.as_str() {
            "draft" => Ok(Self::Draft),
            "queued" => Ok(Self::Queued),
            "sending" => Ok(Self::Sending),
            "uncertain" => Ok(Self::Uncertain),
            "sent-unfiled" => Ok(Self::SentUnfiled),
            "sent" => Ok(Self::Sent),
            _ => anyhow::bail!("invalid draft state"),
        }
    }
}

/// A file uploaded to a draft.
#[derive(FromRow, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AttachmentSummary {
    /// Attachment UUID for `attachmentIds`.
    id: String,
    /// Filename without path components.
    filename: String,
    /// MIME media type.
    content_type: String,
    /// Size in bytes.
    size: i64,
}

#[derive(FromRow)]
pub(super) struct Attachment {
    pub filename: String,
    pub content_type: String,
    pub data: Vec<u8>,
}

#[derive(FromRow)]
struct Source {
    logical_id: i64,
    reply_to: Json<Vec<String>>,
    recipients: Json<Vec<String>>,
    cc: Json<Vec<String>>,
    service_id: i64,
    sender: String,
    subject: String,
    text: String,
    message_id: Option<String>,
    sent_at: Option<i64>,
    has_attachments: bool,
    raw_source: Option<Vec<u8>>,
}

pub(super) async fn row(db: &mut SqliteConnection, id: &str) -> Result<DraftRow, ApiError> {
    sqlx::query_as("SELECT * FROM drafts WHERE id=? AND state<>'discarded'")
        .bind(id)
        .fetch_optional(db)
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| missing("Draft not found."))
}

impl DraftRow {
    pub fn editable(&self, revision: Option<i64>) -> Result<(), ApiError> {
        if self.state != "draft" {
            return Err(conflict(
                "This draft is queued or has already been submitted.",
            ));
        }
        if revision.is_some_and(|revision| self.revision != revision) {
            return Err(conflict(
                "The draft changed. Reopen it before making changes.",
            ));
        }
        Ok(())
    }
}

/// The result of a provider copy request.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DraftSyncResult {
    /// Local draft UUID.
    id: String,
    /// Draft revision that the provider copy will hold.
    revision: i64,
    /// True if this call queued a new follow-up job.
    queued: bool,
    /// Provider mirror state at the time of this request.
    mirror_status: followup::mirror::DraftMirrorStatus,
}

pub(crate) async fn sync_mirror(
    server: &Server,
    db: &SqlitePool,
    user: i64,
    id: &str,
    revision: Option<i64>,
) -> Result<DraftSyncResult, ApiError> {
    let mut tx = db
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(ApiError::internal)?;
    let draft = row(&mut tx, id).await?;
    draft.editable(revision)?;
    let (mirror_status, due) = followup::mirror::request(&mut tx, id)
        .await
        .map_err(ApiError::internal)?;
    tx.commit().await.map_err(ApiError::internal)?;
    let queued = due
        && followup::enqueue(&server.store, &server.queue, user, db)
            .await
            .map_err(ApiError::internal)?;
    Ok(DraftSyncResult {
        id: draft.id,
        revision: draft.revision,
        queued,
        mirror_status,
    })
}

pub(crate) async fn read(db: &SqlitePool, id: &str) -> Result<Draft, ApiError> {
    let mut tx = db.begin().await.map_err(ApiError::internal)?;
    let row = row(&mut tx, id).await?;
    let attachments = sqlx::query_as(
        "SELECT id,filename,content_type,length(data) AS size FROM draft_attachments
         WHERE draft_id=? ORDER BY rowid",
    )
    .bind(id)
    .fetch_all(&mut *tx)
    .await
    .map_err(ApiError::internal)?;
    let mirror_status = if row.state == "draft" {
        Some(
            followup::mirror::status(&mut tx, id)
                .await
                .map_err(ApiError::internal)?,
        )
    } else {
        None
    };
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Draft {
        id: row.id,
        revision: row.revision,
        fields: row.data.0,
        state: DraftState::try_from(row.state).map_err(ApiError::internal)?,
        error: row.error,
        warning: row.warning,
        mail_account_id: row.mail_account_id,
        message_id: row.message_id,
        send_at: row.send_at,
        updated_at: row.updated_at,
        attachments,
        mirror_status,
    })
}

pub(crate) async fn list(db: &SqlitePool) -> Result<Vec<DraftSummary>, ApiError> {
    Ok(summaries(db, false, super::DraftQuery::default())
        .await?
        .drafts)
}

macro_rules! draft_filter {
    () => {
        " FROM drafts WHERE state NOT IN ('discarded','sent') AND (state<>'draft')=?1
          AND (?2 IS NULL OR account_id=?2)
          AND (?3='' OR EXISTS (SELECT 1 FROM json_tree(fields) AS field WHERE field.type='text'
                AND (field.key IN ('text','subject') OR field.path IN ('$.to','$.cc','$.bcc')) AND instr(lower(field.value),lower(?3))>0)) "
    };
}
pub(super) async fn summaries(
    db: &SqlitePool,
    outgoing: bool,
    input: super::DraftQuery,
) -> Result<super::Drafts, ApiError> {
    let limit = input.limit.unwrap_or(100);
    let offset = input.offset.unwrap_or_default();
    let filter = input.query.as_deref().unwrap_or_default().trim();
    if !(1..=100).contains(&limit)
        || offset < 0
        || filter.chars().count() > 1000
        || input.mail_account_id.is_some_and(|id| id <= 0)
    {
        return Err(bad("Invalid filter or page range."));
    }
    let mut tx = db.begin().await.map_err(ApiError::internal)?;
    let total = sqlx::query_scalar(concat!("SELECT count(*)", draft_filter!()))
        .bind(outgoing)
        .bind(input.mail_account_id)
        .bind(filter)
        .fetch_one(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
    let drafts = sqlx::query_as(concat!(
        "SELECT id,account_id AS mail_account_id,revision,state,error,warning,send_at,updated_at,
           fields->>'subject' AS subject,fields->'to' AS recipients",
        draft_filter!(),
        " ORDER BY updated_at DESC,id LIMIT ?4 OFFSET ?5"
    ))
    .bind(outgoing)
    .bind(input.mail_account_id)
    .bind(filter)
    .bind(limit)
    .bind(offset)
    .fetch_all(&mut *tx)
    .await
    .map_err(ApiError::internal)?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(super::Drafts {
        drafts,
        total,
        next_offset: offset.checked_add(limit).filter(|next| *next < total),
    })
}

pub(crate) async fn create(
    db: &SqlitePool,
    mode: Mode,
    id: Option<String>,
    source_id: Option<i64>,
    account: Option<i64>,
) -> Result<Draft, ApiError> {
    if mode != Mode::New && id.is_some() {
        return Err(bad("Creation IDs apply to new drafts."));
    }
    let id = id
        .as_deref()
        .map(canonical_id)
        .transpose()?
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let mut tx = db
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(ApiError::internal)?;
    let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM drafts WHERE id=?)")
        .bind(&id)
        .fetch_one(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
    if exists {
        tx.commit().await.map_err(ApiError::internal)?;
        return read(db, &id).await;
    }

    let source = if let Some(source_id) = source_id {
        Some(sqlx::query_as::<_, Source>(
            "SELECT m.id AS logical_id,f.account_id AS service_id,m.from_address AS sender,m.subject,m.text,m.message_id,m.sent_at,m.has_attachments,
               (SELECT json_group_array(address ORDER BY position) FROM message_addresses WHERE message_id=m.id AND role='reply_to') AS reply_to,
               (SELECT json_group_array(address ORDER BY position) FROM message_addresses WHERE message_id=m.id AND role='to') AS recipients,
               (SELECT json_group_array(address ORDER BY position) FROM message_addresses WHERE message_id=m.id AND role='cc') AS cc,
               CASE WHEN ? THEN r.raw END AS raw_source
             FROM placements p JOIN folders f ON f.id=p.folder_id AND f.uid_validity=p.uid_validity AND f.selectable=1
             JOIN messages m ON m.id=p.message_id
             LEFT JOIN message_sources r ON r.message_id=m.id WHERE p.id=?",
        ).bind(mode != Mode::New).bind(source_id).fetch_optional(&mut *tx).await.map_err(ApiError::internal)?
            .ok_or_else(|| missing("Source message not found."))?)
    } else {
        if mode != Mode::New {
            return Err(bad("Choose a message to reply to or forward."));
        }
        None
    };
    let account = account.or_else(|| source.as_ref().map(|message| message.service_id));
    let selected = compose::select_account(&mut tx, account).await?;
    let sender = selected
        .as_ref()
        .map(|account| account.email.as_str())
        .unwrap_or_default();
    let domain = if address(sender) {
        sender.rsplit_once('@').expect("validated address").1
    } else {
        "postroom.local"
    };
    let message_id = format!("<postroom.{id}@{domain}>");
    let parser = MessageParser::default();
    let headers = source
        .as_ref()
        .and_then(|source| source.raw_source.as_deref())
        .and_then(|raw| parser.parse_headers(raw));
    let mut data = source
        .as_ref()
        .filter(|_| mode != Mode::New)
        .map_or_else(Fields::default, |source| {
            compose_from(source, headers.as_ref(), mode, sender)
        });
    let preferences = compose::compose(&mut tx).await?;
    if !preferences.signature.is_empty() {
        data.text
            .insert_str(0, &format!("\n\n-- \n{}", preferences.signature));
        data.text.truncate(
            data.text
                .floor_char_boundary(1_000_000.min(data.text.len())),
        );
    }
    let warning = (mode == Mode::ReplyAll
        && headers.is_none()
        && source
            .as_ref()
            .is_some_and(|s| s.recipients.is_empty() && s.cc.is_empty()))
    .then_some("Original recipient headers are unavailable. Review the recipients before sending.");
    sqlx::query(
        "INSERT INTO drafts(id,account_id,source_message_id,fields,message_id,warning,created_at,updated_at)
         VALUES(?,?,?,?,?,?,unixepoch('subsec')*1000,unixepoch('subsec')*1000)",
    ).bind(&id).bind(selected.as_ref().map(|account| account.id)).bind(source.as_ref().map(|s|s.logical_id))
        .bind(Json(&data)).bind(message_id).bind(warning).execute(&mut *tx).await.map_err(ApiError::internal)?;
    if matches!(mode, Mode::Reply | Mode::ReplyAll)
        && let Some(source_id) = source_id
    {
        followup::reply::remember(&mut tx, &id, source_id)
            .await
            .map_err(ApiError::internal)?;
    }
    if let Some(source) = source.filter(|s| mode == Mode::Forward && s.has_attachments) {
        let omitted = copy_attachments(&mut tx, &id, source.logical_id, &mut data).await?;
        let warning = (omitted || data.attachment_ids.is_empty()).then_some(
            "Some original attachments could not be copied. Download them from the original message.",
        );
        sqlx::query("UPDATE drafts SET fields=?,warning=? WHERE id=?")
            .bind(Json(&data))
            .bind(warning)
            .bind(&id)
            .execute(&mut *tx)
            .await
            .map_err(ApiError::internal)?;
    }
    followup::mirror::edited(&mut tx, &id)
        .await
        .map_err(ApiError::internal)?;
    tx.commit().await.map_err(ApiError::internal)?;
    read(db, &id).await
}

fn mailboxes(header: Option<AddressList<'_>>) -> Vec<String> {
    header
        .into_iter()
        .flat_map(|header| header.mailboxes())
        .filter_map(|entry| entry.address())
        .filter(|entry| address(entry))
        .take(100)
        .map(str::to_owned)
        .collect()
}

fn compose_from(
    source: &Source,
    headers: Option<&Message<'_>>,
    mode: Mode,
    sender: &str,
) -> Fields {
    let mut data = Fields::default();
    let addresses = |header, stored: &Json<Vec<String>>| {
        if stored.is_empty() {
            mailboxes(header)
        } else {
            stored.0.iter().take(100).cloned().collect()
        }
    };
    let mut seen = BTreeSet::from([sender.to_ascii_lowercase()]);
    let mut include = |address_value: &str| {
        address(address_value) && seen.insert(address_value.to_ascii_lowercase())
    };
    let subject = source.subject.replace(char::is_control, " ");
    let text: String = source.text.chars().take(200_000).collect();
    let date = source
        .sent_at
        .map(|timestamp| mail_parser::DateTime::from_timestamp(timestamp).to_rfc822())
        .unwrap_or_else(|| "an earlier date".to_owned());
    if mode == Mode::Forward {
        data.subject = if subject
            .get(..4)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("Fwd:"))
        {
            subject.clone()
        } else {
            format!("Fwd: {subject}")
        };
        data.text = format!(
            "\n\n---------- Forwarded message ----------\nFrom: {}\nDate: {date}\nSubject: {subject}\nTo: {}\n\n{text}",
            source.sender,
            addresses(headers.and_then(Message::to), &source.recipients).join(", ")
        );
    } else {
        let reply_to = addresses(
            headers.and_then(|message| message.reply_to().or_else(|| message.from())),
            &source.reply_to,
        );
        if reply_to.is_empty() && include(&source.sender) {
            data.to.push(source.sender.clone());
        }
        data.to
            .extend(reply_to.into_iter().filter(|value| include(value)));
        if mode == Mode::ReplyAll {
            data.to.extend(
                addresses(headers.and_then(Message::to), &source.recipients)
                    .into_iter()
                    .filter(|value| include(value))
                    .take(100 - data.to.len()),
            );
            data.cc = addresses(headers.and_then(Message::cc), &source.cc)
                .into_iter()
                .filter(|value| include(value))
                .collect();
        }
        data.subject = if subject
            .get(..3)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("Re:"))
        {
            subject
        } else {
            format!("Re: {subject}")
        };
        data.text = format!(
            "\n\nOn {date}, {} wrote:\n> {}",
            source.sender,
            text.replace('\n', "\n> ")
        );
        data.in_reply_to = source.message_id.as_deref().and_then(thread_id);
        if let Some(references) = headers.and_then(Message::references) {
            data.references
                .extend(references.iter().filter_map(thread_id));
        }
        if let Some(in_reply_to) = &data.in_reply_to
            && !data.references.contains(in_reply_to)
        {
            data.references.push(in_reply_to.clone());
        }
        if data.references.len() > 50 {
            data.references.drain(..data.references.len() - 50);
        }
    }
    let subject_end = data
        .subject
        .floor_char_boundary(998.min(data.subject.len()));
    data.subject.truncate(subject_end);
    let text_end = data
        .text
        .floor_char_boundary(1_000_000.min(data.text.len()));
    data.text.truncate(text_end);
    data
}

async fn copy_attachments(
    db: &mut SqliteConnection,
    draft_id: &str,
    source: i64,
    data: &mut Fields,
) -> Result<bool, ApiError> {
    let files: Vec<(i64, i64)> = sqlx::query_as(
        "SELECT part,length(data) FROM attachments WHERE message_id=? AND inline=0
         ORDER BY part LIMIT 31",
    )
    .bind(source)
    .fetch_all(&mut *db)
    .await
    .map_err(ApiError::internal)?;
    let mut total = 0;
    let mut omitted = false;
    for (part, size) in files {
        if size == 0
            || size > MAX_FILE as i64
            || total + size > MAX_DRAFT_FILES
            || data.attachment_ids.len() >= MAX_FILES as usize
        {
            omitted = true;
            continue;
        }
        let file_id = Uuid::new_v4().to_string();
        let (filename, media): (Option<String>, String) = sqlx::query_as(
            "SELECT filename,content_type FROM attachments WHERE message_id=? AND part=?",
        )
        .bind(source)
        .bind(part)
        .fetch_one(&mut *db)
        .await
        .map_err(ApiError::internal)?;
        sqlx::query(
            "INSERT INTO draft_attachments(id,draft_id,filename,content_type,data)
             SELECT ?,?,?,?,data FROM attachments WHERE message_id=? AND part=?",
        )
        .bind(&file_id)
        .bind(draft_id)
        .bind(filename_from(filename.as_deref().unwrap_or_default()))
        .bind(media_type(&media))
        .bind(source)
        .bind(part)
        .execute(&mut *db)
        .await
        .map_err(ApiError::internal)?;
        data.attachment_ids.push(file_id);
        total += size;
    }
    Ok(omitted)
}

pub(crate) async fn save(
    db: &SqlitePool,
    id: &str,
    revision: i64,
    data: Fields,
) -> Result<Draft, ApiError> {
    data.validate()?;
    let mut tx = db
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(ApiError::internal)?;
    let current = row(&mut tx, id).await?;
    current.editable(Some(revision))?;
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM draft_attachments WHERE draft_id=? AND id IN (SELECT value FROM json_each(?))",
    ).bind(id).bind(Json(&data.attachment_ids)).fetch_one(&mut *tx).await.map_err(ApiError::internal)?;
    if count != data.attachment_ids.len() as i64 {
        return Err(bad("An attachment does not belong to this draft."));
    }
    // Delete the files this revision leaves out: those it removes, and uploads made before the
    // saved revision. An upload made at the saved revision can still be in flight, so it stays
    // for the next save.
    sqlx::query(
        "DELETE FROM draft_attachments WHERE draft_id=?1 AND id NOT IN (SELECT value FROM json_each(?2))
         AND (revision<?3 OR id IN (SELECT value FROM json_each(?4)))",
    )
    .bind(id)
    .bind(Json(&data.attachment_ids))
    .bind(revision)
    .bind(Json(&current.data.attachment_ids))
    .execute(&mut *tx)
    .await
    .map_err(ApiError::internal)?;
    sqlx::query("UPDATE drafts SET fields=?,revision=revision+1,updated_at=unixepoch('subsec')*1000,error=NULL WHERE id=?")
        .bind(Json(&data)).bind(id).execute(&mut *tx).await.map_err(ApiError::internal)?;
    followup::mirror::edited(&mut tx, id)
        .await
        .map_err(ApiError::internal)?;
    tx.commit().await.map_err(ApiError::internal)?;
    read(db, id).await
}

pub(super) async fn move_account(
    db: &SqlitePool,
    id: &str,
    revision: i64,
    account: i64,
) -> Result<Draft, ApiError> {
    let mut tx = db
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(ApiError::internal)?;
    let current = row(&mut tx, id).await?;
    current.editable(Some(revision))?;
    if current.mail_account_id != Some(account) {
        compose::select_account(&mut tx, Some(account)).await?;
        sqlx::query("UPDATE drafts SET account_id=?,revision=revision+1,updated_at=unixepoch('subsec')*1000,error=NULL WHERE id=?")
            .bind(account).bind(id).execute(&mut *tx).await.map_err(ApiError::internal)?;
    }
    followup::mirror::edited(&mut tx, id)
        .await
        .map_err(ApiError::internal)?;
    tx.commit().await.map_err(ApiError::internal)?;
    read(db, id).await
}

pub(crate) async fn discard(
    db: &SqlitePool,
    id: &str,
    revision: Option<i64>,
) -> Result<(), ApiError> {
    let mut tx = db
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(ApiError::internal)?;
    row(&mut tx, id).await?.editable(revision)?;
    followup::mirror::discard(&mut tx, id)
        .await
        .map_err(ApiError::internal)?;
    sqlx::query("DELETE FROM drafts WHERE id=?")
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(())
}

fn filename_from(value: &str) -> String {
    let name: String = value
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default()
        .chars()
        .filter(|character| !character.is_control())
        .take(200)
        .collect();
    if name.trim().is_empty() {
        "attachment".to_owned()
    } else {
        name
    }
}

fn media_type(value: &str) -> &str {
    let valid_token = |token: &str| {
        !token.is_empty()
            && token
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"!#$&^_.+-".contains(&byte))
    };
    if value.len() <= 150
        && value
            .split_once('/')
            .is_some_and(|(main, sub)| valid_token(main) && valid_token(sub))
    {
        value
    } else {
        "application/octet-stream"
    }
}

pub(crate) async fn attach(
    db: &SqlitePool,
    draft_id: &str,
    filename: String,
    content_type: String,
    data: Vec<u8>,
) -> Result<AttachmentSummary, ApiError> {
    let too_large = || {
        ApiError(
            StatusCode::PAYLOAD_TOO_LARGE,
            "Attachments are limited to 10 MB each and 20 MB per draft.".into(),
        )
    };
    if data.is_empty() || data.len() > MAX_FILE {
        return Err(too_large());
    }
    let id = Uuid::new_v4().to_string();
    let mut tx = db
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(ApiError::internal)?;
    let draft = row(&mut tx, draft_id).await?;
    draft.editable(None)?;
    let (count, total): (i64, i64) = sqlx::query_as(
        "SELECT count(*),coalesce(sum(length(data)),0) FROM draft_attachments WHERE draft_id=?",
    )
    .bind(draft_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(ApiError::internal)?;
    let size = data.len() as i64;
    if count >= MAX_FILES || total + size > MAX_DRAFT_FILES {
        return Err(too_large());
    }
    let filename = filename_from(&filename);
    let content_type = media_type(&content_type).to_owned();
    // The revision tells a later save whether the client could have seen this upload.
    sqlx::query(
        "INSERT INTO draft_attachments(id,draft_id,filename,content_type,data,revision) VALUES(?,?,?,?,?,?)",
    )
    .bind(&id)
    .bind(draft_id)
    .bind(&filename)
    .bind(&content_type)
    .bind(data)
    .bind(draft.revision)
    .execute(&mut *tx)
    .await
    .map_err(ApiError::internal)?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(AttachmentSummary {
        id,
        filename,
        content_type,
        size,
    })
}

pub(super) async fn files(
    db: &SqlitePool,
    id: &str,
    fields: &Fields,
) -> anyhow::Result<Vec<Attachment>> {
    let mut attachments = Vec::new();
    for file in &fields.attachment_ids {
        attachments.push(sqlx::query_as(
            "SELECT filename,content_type,data FROM draft_attachments WHERE draft_id=? AND id=?",
        ).bind(id).bind(file).fetch_one(db).await?);
    }
    Ok(attachments)
}
