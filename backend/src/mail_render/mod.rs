use aide::{
    axum::{
        ApiRouter,
        routing::{get_with, post_with, put_with},
    },
    transform::TransformOperation,
};
use schemars::JsonSchema;
mod document;
mod frame;
mod media;
mod reporter;

use std::sync::Arc;

use axum::{
    Json,
    extract::{Extension, Path, State},
    http::{HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use mail_parser::{Message, MessageParser, MessagePart, PartKind};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::{FromRow, SqlitePool};
use tokio::sync::{Semaphore, SemaphorePermit};

use crate::{
    api::{Actor, ApiError, Body, Server},
    auth::{Session, now},
    imap::{self, RawSource},
};

use self::{
    document::Document,
    frame::Frames,
    reporter::{Notice, Report, Verdict},
};

pub(crate) use media::attachment_preview;

static CODECS: Semaphore = Semaphore::const_new(3);
const CODEC_WAIT: std::time::Duration = std::time::Duration::from_secs(15);

pub fn routes() -> ApiRouter<Server> {
    ApiRouter::new()
        .api_route(
            "/api/messages/{id}/render",
            post_with(render, |op| {
                op.summary("Prepare a sandboxed frame or an offline native fragment.")
                    .description(
                        "Sanitizes the cached HTML of a message for display and reports the sender checks for the delivery. \
                         The `frame` format returns a single-use `frameUrl` that expires after 60 seconds; the `native` format returns `nativeHtml`. \
                         Remote images load only with `external=once` or for a sender on the allowed list. \
                         Returns 404 when the message has no current copy and 503 when the server has too many renders in progress.",
                    )
                    .response::<503, ApiError>()
            }),
        )
        .api_route(
            "/api/messages/{id}/frame",
            get_with(frame::frame, |op| {
                bytes(op, "text/html", "Single-use sanitized mail frame.")
                    .summary("Open a rendered mail frame.")
                    .description(
                        "Returns the sanitized HTML document behind a `frameUrl` from the render route, with a strict content security policy. \
                         The token in `t` works once, within 60 seconds, while the session that requested it stays active. \
                         The request must be a same-origin iframe load. \
                         Every failure returns 404, so the response does not show why a frame is unavailable.",
                    )
            }),
        )
        .api_route(
            "/api/messages/{id}/source",
            get_with(original, |op| {
                bytes(op, "message/rfc822", "Original message attachment.")
                    .summary("Download the original message source.")
                    .description(
                        "Returns the cached RFC 5322 source of the message as an `.eml` attachment. \
                         Returns 404 when the local cache does not hold the full source or the source is larger than 10 MiB.",
                    )
            }),
        )
        .api_route(
            "/api/messages/{id}/inspect",
            get_with(inspect, |op| {
                op.summary("Inspect a message's source, parts and sender checks.")
                    .description(
                        "Returns the untrusted HTML, headers and text of a cached message for display as text, with a sanitized offline preview. \
                         It also lists the attachments and reports the Authentication-Results check of the sender. \
                         Returns 404 when the source is not cached and 503 when the server has too many messages in progress.",
                    )
                    .response::<503, ApiError>()
            }),
        )
        .api_route(
            "/api/messages/{id}/sender-policy",
            put_with(sender_policy, |op| {
                op.summary("Allow or stop remote images from a message's sender.")
                    .description(
                        "Saves or removes a remote-image grant for the single From address of a cached message. \
                         With `domain`, the grant covers the sender's domain and its subdomains. \
                         `allow=false` removes every entry that allows the sender: its address, its domain and the domains above it. \
                         Returns 400 when the message has no single unambiguous sender address.",
                    )
            }),
        )
        .api_route(
            "/api/allowed-senders",
            get_with(sender_settings, |op| {
                op.summary("List senders allowed to load remote images.")
                    .description(
                        "Returns the addresses and domains whose remote images load for the signed-in user, sorted by address.",
                    )
            })
            .delete_with(remove_sender, |op| {
                op.summary("Remove one remote-image sender grant.")
                    .description(
                        "Removes the saved address or domain that exactly matches `address` in the JSON body. \
                         Parent and child domains stay saved. \
                         `removed` is false when no entry matched. \
                         Returns 400 for an invalid address or domain.",
                    )
            }),
        )
        .api_route(
            "/api/accounts/{id}/reporter",
            get_with(reporter_status, |op| {
                op.summary("Read the authentication reporter of a mail account.")
                    .description(
                        "Returns the receiving server whose Authentication-Results headers Postroom trusts for a mail account, with the evidence for it. \
                         Postroom learns the reporter from recent Inbox arrivals or uses a pinned one. \
                         This read accepts a newly observed reporter when the account has none yet, and then sends a `settings` live event. \
                         Returns 404 for an unknown mail account.",
                    )
            })
            .put_with(reporter_settings, |op| {
                op.summary("Pin, reset or change history for a reporter.")
                    .description(
                        "Changes how Postroom chooses the authentication reporter of a mail account. \
                         `pin` trusts a reporter ID for 30 days, `reset` clears the accepted and pinned reporter, and `history` turns the history check on or off. \
                         Returns the new status, or 404 for an unknown mail account.",
                    )
            }),
        )
        .merge(media::routes())
        .layer(Extension(Arc::new(Frames::default())))
}

fn bytes<'a>(op: TransformOperation<'a>, mime: &str, description: &str) -> TransformOperation<'a> {
    op.response_with::<200, Vec<u8>, _>(|mut response| {
        let content = &mut response.inner().content;
        content.clear();
        content.insert(mime.into(), Default::default());
        response.description(description)
    })
}

fn bad(message: &str) -> ApiError {
    ApiError(StatusCode::BAD_REQUEST, message.into())
}

fn missing(message: &str) -> ApiError {
    ApiError(StatusCode::NOT_FOUND, message.into())
}

fn unavailable() -> ApiError {
    missing("The original message source is unavailable in the local cache.")
}

/// A codec slot. Opening a message asks for its render, inspection and images at once, so a
/// request waits its turn briefly and answers busy only when the slots stay taken.
async fn codec_permit() -> Result<SemaphorePermit<'static>, ApiError> {
    match tokio::time::timeout(CODEC_WAIT, CODECS.acquire()).await {
        Ok(Ok(permit)) => Ok(permit),
        _ => Err(ApiError(
            StatusCode::SERVICE_UNAVAILABLE,
            "Too many messages are being processed. Try again.".into(),
        )),
    }
}

/// Path to one message or mail account.
#[derive(Deserialize, JsonSchema)]
struct ResourcePath {
    /// Local message or account ID.
    #[schemars(range(min = 1))]
    id: i64,
}

fn resource(path: Resource) -> Result<i64, ApiError> {
    path.ok()
        .map(|Path(p)| p.id)
        .filter(|id| *id > 0)
        .ok_or_else(|| bad("Invalid ID."))
}

type Resource = Result<Path<ResourcePath>, axum::extract::rejection::PathRejection>;

fn binary_response(body: impl Into<axum::body::Body>, mime: &'static str) -> Response {
    let mut response = body.into().into_response();
    response
        .headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    response.headers_mut().insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    response.headers_mut().insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response.headers_mut().insert(
        header::HeaderName::from_static("cross-origin-resource-policy"),
        HeaderValue::from_static("same-origin"),
    );
    response
}

async fn mailbox(server: &Server, user: i64) -> Result<Arc<crate::storage::Mailbox>, ApiError> {
    server.store.mailbox(user).await.map_err(ApiError::internal)
}

#[derive(FromRow)]
struct Cached {
    text: String,
    service_id: i64,
    generation: i64,
    eligible: bool,
    raw: Option<Vec<u8>>,
}

struct Prepared {
    message: Option<Message<'static>>,
    sender_address: Option<String>,
    reply_addresses: Option<ReplyAddresses>,
    report: Report,
    digest: Option<String>,
}

/// The message's files: its attachments, and the binary parts its body shows inline (images in a
/// multipart/related). mail-parser 1.0 lists the inline ones only in the body lists (RFC 8621).
pub(crate) fn file_parts<'m>(message: &'m Message<'_>) -> Vec<MessagePart<'m>> {
    let mut parts: Vec<MessagePart<'m>> = message.attachments().collect();
    for part in message.html_body().chain(message.text_body()) {
        if matches!(part.kind(), PartKind::Binary | PartKind::InlineBinary)
            && parts.iter().all(|known| known.id() != part.id())
        {
            parts.push(part);
        }
    }
    parts.sort_by_key(MessagePart::id);
    parts
}

fn prepare_message(raw: Option<Vec<u8>>) -> Prepared {
    let message = raw
        .as_ref()
        .and_then(|raw| MessageParser::default().parse_owned(raw.clone()));
    let sender_address = message.as_ref().and_then(reporter::sender);
    let reply_addresses = message.as_ref().and_then(|message| {
        let addresses = |list: mail_parser::AddressList<'_>| -> Vec<String> {
            list.mailboxes()
                .filter_map(|mailbox| reporter::normalize_address(mailbox.address()?))
                .take(20)
                .collect()
        };
        let from = message.from().map(addresses).unwrap_or_default();
        let reply = addresses(message.reply_to()?);
        if reply.is_empty()
            || (from.len() == reply.len() && from.iter().all(|addr| reply.contains(addr)))
        {
            return None;
        }
        Some(ReplyAddresses {
            from: from.join(", ").chars().take(2048).collect(),
            reply_to: reply.join(", ").chars().take(2048).collect(),
        })
    });
    let report = message
        .as_ref()
        .map(|message| reporter::report(message.raw(), message, sender_address.as_deref()))
        .unwrap_or_default();
    let digest = raw
        .as_ref()
        .map(|bytes| data_encoding::HEXLOWER.encode(&Sha256::digest(bytes)));
    Prepared {
        message,
        sender_address,
        reply_addresses,
        report,
        digest,
    }
}

/// A current copy in the requested folder supplies account-specific trust.
async fn load(
    db: &SqlitePool,
    id: i64,
    placement: Option<i64>,
) -> Result<(Cached, Option<Vec<u8>>), ApiError> {
    // Without an explicit copy, withhold automatic remote permission when the message
    // occurs in several accounts or folders. Each delivery has its own trust boundary.
    let mut cached = sqlx::query_as::<_, Cached>(
        "WITH copies AS (
             SELECT p.message_id,f.account_id,a.generation,
                    coalesce(f.role='inbox',0) AND NOT (p.deleted OR p.draft OR p.junk)
                      AND count(*) OVER ()=1 AS eligible
             FROM placements p JOIN folders f ON f.id=p.folder_id AND f.uid_validity=p.uid_validity
             JOIN accounts a ON a.id=f.account_id AND a.type='mail'
             WHERE p.message_id=?1 AND f.selectable=1 AND (?2 IS NULL OR p.id=?2)
             ORDER BY p.id LIMIT 1
         )
         SELECT m.text,c.account_id AS service_id,c.generation,c.eligible,s.raw
         FROM copies c JOIN messages m ON m.id=c.message_id
         LEFT JOIN message_sources s ON s.message_id=m.id",
    )
    .bind(id)
    .bind(placement)
    .fetch_optional(db)
    .await
    .map_err(ApiError::internal)?
    .ok_or_else(|| missing("Message not found."))?;
    let raw = cached.raw.take();
    Ok((cached, raw))
}

async fn visible(db: &SqlitePool, id: i64) -> Result<bool, ApiError> {
    sqlx::QueryBuilder::new("SELECT EXISTS(SELECT 1 FROM messages m WHERE m.id=")
        .push_bind(id)
        .push(" AND ")
        .push(crate::mail_api::VISIBLE)
        .push(")")
        .build_query_scalar()
        .fetch_one(db)
        .await
        .map_err(ApiError::internal)
}

async fn parse(
    raw: Option<Vec<u8>>,
    permit: SemaphorePermit<'static>,
) -> Result<(Prepared, SemaphorePermit<'static>), ApiError> {
    tokio::task::spawn_blocking(move || (prepare_message(raw), permit))
        .await
        .map_err(ApiError::internal)
}

struct Trust {
    verdict: Verdict,
    trusted_reporter: Option<String>,
    notice: Option<Notice>,
}

async fn trust(db: &SqlitePool, cached: &Cached, prepared: &Prepared) -> Result<Trust, ApiError> {
    let at = now();
    let reporter_status = reporter::status(db, cached.service_id, at, false)
        .await
        .map_err(ApiError::internal)?;
    let known = if cached.eligible
        && let Some(digest) = &prepared.digest
    {
        reporter::known_delivery(db, cached.service_id, cached.generation, digest, at)
            .await
            .map_err(ApiError::internal)?
    } else {
        false
    };
    let (verdict, notice) = reporter::evaluate(&prepared.report, reporter_status.as_ref(), known);
    Ok(Trust {
        verdict,
        notice,
        trusted_reporter: reporter_status.and_then(|status| status.active_id),
    })
}

/// Remote image policy for one render. `default` follows the allowed-sender list. `once` loads
/// remote images for this render only.
#[derive(Default, Deserialize, JsonSchema, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum External {
    #[default]
    Default,
    Once,
}

/// Render output. `frame` returns a single-use frame URL for a browser iframe. `native` returns
/// the document for an app's own web view.
#[derive(Clone, Copy, Default, Deserialize, JsonSchema, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum RenderFormat {
    #[default]
    Frame,
    Native,
}

/// Options for rendering a message.
#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct RenderRequest {
    /// Select a delivery for sender verification when several copies share this message.
    #[serde(rename = "placementId")]
    placement_id: Option<i64>,
    /// Defaults to a browser frame. Native mode returns the frame's document for an app's own web view.
    #[serde(default)]
    format: RenderFormat,
    /// `once` loads remote images for this render. Otherwise they load only for a verified sender
    /// on the allowed list. Both formats follow it.
    #[serde(default)]
    external: External,
}

/// From and Reply-To addresses of a message whose replies go somewhere other than the sender.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct ReplyAddresses {
    /// From addresses, separated by commas.
    from: String,
    /// Reply-To addresses, separated by commas.
    reply_to: String,
}

#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
/// Sanitized display options and the sender checks applied to this delivery.
struct RenderResponse {
    /// Single-use frame URL. Expires after 60 seconds.
    frame_url: Option<String>,
    /// Signs the messages the frame's or native document's bridge sends.
    shortcut_token: Option<String>,
    /// The frame's document for an app's own web view (native mode): its policy in a meta element,
    /// embedded images as WebP data URLs, remote images only when `externalAllowed`, and the bridge
    /// posting height, links and shortcuts as JSON through `window.nsh.postMessage`, signed with
    /// `shortcutToken`.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(with = "String")]
    native_html: Option<String>,
    /// Cached plain text of the message.
    text: String,
    /// Reason the formatted message cannot be shown, written for the user, or null.
    fallback: Option<String>,
    /// Distinct remote image URLs in the message.
    external_count: usize,
    /// Images left out because they could not be shown safely or passed a limit.
    failed: usize,
    /// The single From address, or null when the message has none or several.
    sender_address: Option<String>,
    /// A saved address or domain allows the sender: their remote images load by themselves.
    always_allowed: bool,
    /// The saved address or domain that allows the sender.
    allowed_by: Option<String>,
    /// The receiving server confirmed the sender for a delivery Postroom saw arrive. Shown, not required.
    sender_verified: bool,
    /// True when this render loads remote images.
    external_allowed: bool,
    /// Receiving server ID that Postroom trusts for this account, or null.
    trusted_reporter: Option<String>,
    /// Why the sender check did not pass, or null.
    sender_notice: Option<Notice>,
    /// Present when replies go to addresses other than the From addresses.
    reply_addresses: Option<ReplyAddresses>,
}

/// Prepare locally cached HTML as a browser frame or a sanitized native fragment.
async fn render(
    session: Session,
    State(server): State<Server>,
    Extension(frames): Extension<Arc<Frames>>,
    path: Resource,
    Body(input): Body<RenderRequest>,
) -> Result<Json<RenderResponse>, ApiError> {
    let id = resource(path)?;
    let permit = codec_permit().await?;
    let mailbox = mailbox(&server, session.user_id()).await?;
    let (cached, raw) = load(&mailbox.db, id, input.placement_id).await?;
    let (prepared, permit) = parse(raw, permit).await?;
    let trust = trust(&mailbox.db, &cached, &prepared).await?;
    let sender_address = prepared.sender_address;
    let allowed_by = match &sender_address {
        Some(address) => allowed_entry(&mailbox.db, address).await?,
        None => None,
    };
    let always_allowed = allowed_by.is_some();
    let sender_verified = trust.verdict.verified;
    let external_allowed = input.external == External::Once || always_allowed;
    let missing_source = prepared.message.is_none();
    let origin = crate::auth::public_origin().map_err(ApiError::internal)?;
    let mut random = [0; 16];
    getrandom::fill(&mut random).map_err(ApiError::internal)?;
    let bridge = document::Bridge {
        token: URL_SAFE_NO_PAD.encode(random),
        origin,
    };
    let token = bridge.token.clone();
    let format = input.format;
    let rendered = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        prepared
            .message
            .as_ref()
            .map(|message| match format {
                RenderFormat::Frame => document::render(message, external_allowed, Some(&bridge)),
                RenderFormat::Native => document::render_native(message, external_allowed, &bridge),
            })
            .unwrap_or_default()
    })
    .await
    .map_err(ApiError::internal)?;
    let (frame_url, native_html) = match input.format {
        RenderFormat::Frame => (
            rendered
                .html
                .map(|html| {
                    frames.issue(
                        session.user_id(),
                        session.id(),
                        id,
                        html,
                        rendered.image_origins,
                    )
                })
                .transpose()?,
            None,
        ),
        RenderFormat::Native => (None, rendered.html),
    };
    let shortcut_token = (frame_url.is_some() || native_html.is_some()).then_some(token);
    let fallback = rendered
        .fallback
        .or(missing_source.then_some("The formatted message is unavailable in the local cache."));
    Ok(Json(RenderResponse {
        frame_url,
        shortcut_token,
        native_html,
        text: cached.text,
        fallback: fallback.map(str::to_owned),
        external_count: rendered.external_count,
        failed: rendered.failed,
        sender_address,
        always_allowed,
        allowed_by,
        sender_verified,
        external_allowed,
        trusted_reporter: trust.trusted_reporter,
        sender_notice: trust.notice,
        reply_addresses: prepared.reply_addresses,
    }))
}

/// The sender and receiving-server ID a delivery's headers name, recorded when sync sees it arrive.
pub(crate) fn delivery_evidence(raw: &[u8]) -> (Option<String>, Option<String>) {
    reporter::delivery_evidence(raw)
}

/// Download the original locally cached RFC 5322 message.
async fn original(
    Actor(user): Actor,
    State(server): State<Server>,
    path: Resource,
) -> Result<Response, ApiError> {
    let id = resource(path)?;
    let mailbox = mailbox(&server, user).await?;
    // Each copy shares the exact bytes. Only trust and key checks require a chosen account.
    let RawSource::Ready {
        service_id: _account_id,
        bytes,
    } = imap::raw_source(&mailbox.db, id, 10 * 1024 * 1024)
        .await
        .map_err(ApiError::internal)?
    else {
        return Err(unavailable());
    };
    let mut response = binary_response(bytes, "message/rfc822");
    response.headers_mut().insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_str(&format!("attachment; filename=\"message-{id}.eml\""))
            .map_err(ApiError::internal)?,
    );
    response.headers_mut().insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("sandbox; default-src 'none'"),
    );
    Ok(response)
}

/// One attachment as the message source declares it.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct InspectedAttachment {
    /// Declared filename, or `attachment`.
    filename: String,
    /// Declared MIME type, or `application/octet-stream`.
    content_type: String,
    /// Decoded size in bytes.
    size: usize,
    /// Content-ID, if any.
    cid: Option<String>,
    /// `inline` or `attachment`, from the Content-Disposition header.
    disposition: String,
}

/// A message's raw parts and sender checks, for display as text.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Inspector {
    /// Untrusted source HTML. Display as text.
    html: String,
    /// Untrusted source headers.
    headers: String,
    /// Sanitized offline preview with external resources blocked.
    sanitized_html: String,
    /// Reason the sanitized preview is unavailable, or null.
    sanitized_fallback: Option<String>,
    /// Untrusted message text.
    text: String,
    /// Message-ID header, if any.
    message_id: Option<String>,
    /// Attachments the source declares, up to 500.
    attachments: Vec<InspectedAttachment>,
    /// Result of the sender check.
    sender_verdict: Verdict,
    /// Authentication-Results header as parsed from the source.
    authentication_report: Report,
    /// Why the sender check did not pass, or null.
    sender_notice: Option<Notice>,
    /// Distinct remote image URLs in the message.
    external_count: usize,
    /// Images left out of the preview because they could not be shown safely or passed a limit.
    omitted_resources: usize,
}

impl Inspector {
    pub(crate) fn limit_for_mcp(&mut self) {
        fn truncate(value: &mut String, bytes: usize) {
            value.truncate(value.floor_char_boundary(bytes));
        }

        truncate(&mut self.headers, 32 * 1024);
        truncate(&mut self.html, 64 * 1024);
        truncate(&mut self.text, 40 * 1024);
        if self.sanitized_html.len() > 64 * 1024 {
            self.sanitized_html.clear();
            self.sanitized_fallback =
                Some("The sanitized preview exceeds the MCP output limit.".into());
        }
        self.attachments.truncate(100);
        for part in &mut self.attachments {
            truncate(&mut part.filename, 256);
            truncate(&mut part.content_type, 128);
            if let Some(cid) = &mut part.cid {
                truncate(cid, 256);
            }
        }
    }
}

fn inspect_message(
    message: &Message<'_>,
    cached: Cached,
    prepared: Report,
    trust: Trust,
) -> Inspector {
    let Document {
        html,
        external_count,
        failed,
        fallback,
        ..
    } = document::render(message, false, None);
    let headers = message
        .raw()
        .get(..(message.root_part().offset_body() as usize).min(96 * 1024))
        .unwrap_or_default();
    Inspector {
        html: document::html_body(message)
            .unwrap_or_default()
            .chars()
            .take(2 * 1024 * 1024)
            .collect(),
        headers: String::from_utf8_lossy(headers).into_owned(),
        sanitized_html: html.unwrap_or_default(),
        sanitized_fallback: fallback.map(str::to_owned),
        text: cached.text,
        message_id: message
            .message_id()
            .map(|value| value.chars().take(1024).collect()),
        attachments: message
            .attachments()
            .take(500)
            .map(|part| InspectedAttachment {
                filename: part
                    .attachment_name()
                    .unwrap_or("attachment")
                    .chars()
                    .take(1024)
                    .collect(),
                content_type: part
                    .content_type()
                    .and_then(|kind| Some(format!("{}/{}", kind.ctype(), kind.subtype()?)))
                    .unwrap_or_else(|| "application/octet-stream".into()),
                size: part.decoded_len(),
                cid: part
                    .content_id()
                    .map(|value| value.chars().take(1024).collect()),
                disposition: if part
                    .content_disposition()
                    .is_some_and(|kind| kind.is_inline())
                {
                    "inline"
                } else {
                    "attachment"
                }
                .into(),
            })
            .collect(),
        sender_verdict: trust.verdict,
        authentication_report: prepared,
        sender_notice: trust.notice,
        external_count,
        omitted_resources: failed,
    }
}

/// Inspect the underlying message, with the sanitized preview rendered offline.
async fn inspect(
    Actor(user): Actor,
    State(server): State<Server>,
    path: Resource,
) -> Result<Json<Inspector>, ApiError> {
    let id = resource(path)?;
    inspect_cached(&server, user, id).await.map(Json)
}

pub(crate) async fn inspect_cached(
    server: &Server,
    user: i64,
    id: i64,
) -> Result<Inspector, ApiError> {
    let permit = codec_permit().await?;
    let mailbox = mailbox(server, user).await?;
    let db = &mailbox.db;
    let (cached, raw) = load(db, id, None).await?;
    let (prepared, permit) = parse(raw, permit).await?;
    let trust = trust(db, &cached, &prepared).await?;
    let message = prepared.message.ok_or_else(unavailable)?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        inspect_message(&message, cached, prepared.report, trust)
    })
    .await
    .map_err(ApiError::internal)
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
/// Update the grant for the exact sender parsed from a cached message.
struct SenderPolicy {
    /// False removes every saved entry that allows the sender: its address, its domain and the
    /// domains above it.
    allow: bool,
    /// Allow the sender's whole domain, and its subdomains, rather than the one address.
    #[serde(default)]
    domain: bool,
}

/// The sender's remote-image grant after the change.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct SenderPolicyResponse {
    /// The sender address parsed from the message.
    sender_address: String,
    /// True when a saved address or domain now allows the sender.
    always_allowed: bool,
    /// The saved address or domain that now allows the sender.
    allowed_by: Option<String>,
}

/// Domain entries that allow `domain`: the domain itself and the domains above it.
macro_rules! domain_entry {
    ($domain:literal) => {
        concat!(
            "(instr(address,'@')=0 AND (",
            $domain,
            "=address OR (length(",
            $domain,
            ")>length(address) AND substr(",
            $domain,
            ",length(",
            $domain,
            ")-length(address))='.'||address)))"
        )
    };
}

/// The saved entry that allows `address`: the address itself, else its domain or a domain above it.
async fn allowed_entry(db: &SqlitePool, address: &str) -> Result<Option<String>, ApiError> {
    let domain = address.rsplit_once('@').map_or("", |(_, domain)| domain);
    sqlx::query_scalar(concat!(
        "SELECT address FROM allowed_senders WHERE address=?1 OR ",
        domain_entry!("?2"),
        " ORDER BY instr(address,'@')=0 LIMIT 1"
    ))
    .bind(address)
    .bind(domain)
    .fetch_optional(db)
    .await
    .map_err(ApiError::internal)
}

/// Allows `address`, or its whole domain, or removes every entry that allows it.
async fn set_sender(
    db: &SqlitePool,
    address: &str,
    allow: bool,
    whole_domain: bool,
) -> Result<(), ApiError> {
    let domain = address.rsplit_once('@').map_or("", |(_, domain)| domain);
    let mut tx = db
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(ApiError::internal)?;
    let rows = if allow {
        sqlx::query("INSERT INTO allowed_senders (address) VALUES (?) ON CONFLICT DO NOTHING")
            .bind(if whole_domain { domain } else { address })
            .execute(&mut *tx)
            .await
    } else {
        sqlx::query(concat!(
            "DELETE FROM allowed_senders WHERE address=?1 OR ",
            domain_entry!("?2")
        ))
        .bind(address)
        .bind(domain)
        .execute(&mut *tx)
        .await
    }
    .map_err(ApiError::internal)?
    .rows_affected();
    if rows > 0 {
        crate::live::publish(&mut *tx, crate::live::Topic::Settings)
            .await
            .map_err(ApiError::internal)?;
    }
    tx.commit().await.map_err(ApiError::internal)
}

/// Change the saved grant for the exact sender address of a cached message.
async fn sender_policy(
    Actor(user): Actor,
    State(server): State<Server>,
    path: Resource,
    Body(input): Body<SenderPolicy>,
) -> Result<Json<SenderPolicyResponse>, ApiError> {
    let id = resource(path)?;
    let permit = codec_permit().await?;
    let mailbox = mailbox(&server, user).await?;
    let (_, raw) = load(&mailbox.db, id, None).await?;
    let (prepared, _permit) = parse(raw, permit).await?;
    let sender_address = prepared
        .sender_address
        .ok_or_else(|| bad("Always allow requires one unambiguous sender address."))?;
    set_sender(&mailbox.db, &sender_address, input.allow, input.domain).await?;
    let allowed_by = allowed_entry(&mailbox.db, &sender_address).await?;
    Ok(Json(SenderPolicyResponse {
        sender_address,
        always_allowed: allowed_by.is_some(),
        allowed_by,
    }))
}

/// One saved remote-image grant.
#[derive(FromRow, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct SavedSender {
    /// Allowed email address, or a domain that also covers its subdomains.
    address: String,
    /// Time saved, in Unix seconds.
    created_at: i64,
}

/// Saved remote-image grants.
#[derive(Serialize, JsonSchema)]
struct SenderSettings {
    /// Grants sorted by address.
    senders: Vec<SavedSender>,
}

/// List saved remote-image sender grants.
async fn sender_settings(
    Actor(user): Actor,
    State(server): State<Server>,
) -> Result<Json<SenderSettings>, ApiError> {
    let mailbox = mailbox(&server, user).await?;
    let senders = sqlx::query_as("SELECT address,created_at FROM allowed_senders ORDER BY address")
        .fetch_all(&mailbox.db)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(SenderSettings { senders }))
}

/// The grant to remove.
#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct RemoveSender {
    /// A saved address or domain, removed exactly.
    address: String,
}

/// The result of a grant removal.
#[derive(Serialize, JsonSchema)]
struct Removed {
    /// True when a saved entry matched and was removed, false when none matched.
    removed: bool,
}

/// Remove a remote-image grant: one saved address or domain, exactly.
async fn remove_sender(
    Actor(user): Actor,
    State(server): State<Server>,
    Body(input): Body<RemoveSender>,
) -> Result<Json<Removed>, ApiError> {
    let entry = reporter::normalize_address(&input.address)
        .or_else(|| reporter::domain(input.address.trim()))
        .ok_or_else(|| bad("Invalid sender address or domain."))?;
    let mailbox = mailbox(&server, user).await?;
    let mut tx = mailbox
        .db
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(ApiError::internal)?;
    let removed = sqlx::query("DELETE FROM allowed_senders WHERE address=?")
        .bind(&entry)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::internal)?
        .rows_affected();
    if removed > 0 {
        crate::live::publish(&mut *tx, crate::live::Topic::Settings)
            .await
            .map_err(ApiError::internal)?;
    }
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Json(Removed {
        removed: removed > 0,
    }))
}

/// Return the configured or observed authentication reporter for one IMAP service.
async fn reporter_status(
    Actor(user): Actor,
    State(server): State<Server>,
    path: Resource,
) -> Result<Json<reporter::Status>, ApiError> {
    let id = resource(path)?;
    let mailbox = mailbox(&server, user).await?;
    reporter::status(&mailbox.db, id, now(), true)
        .await
        .map_err(ApiError::internal)?
        .map(Json)
        .ok_or_else(|| missing("Mail account not found."))
}

/// Pin, reset or change the advisory history setting for an authentication reporter.
async fn reporter_settings(
    Actor(user): Actor,
    State(server): State<Server>,
    path: Resource,
    Body(change): Body<reporter::Change>,
) -> Result<Json<reporter::Status>, ApiError> {
    let id = resource(path)?;
    let change = match change {
        reporter::Change::Pin { id } => reporter::Change::Pin {
            id: reporter::reporter_id(&id)
                .ok_or_else(|| bad("Invalid authentication reporter ID."))?,
        },
        other => other,
    };
    let mailbox = mailbox(&server, user).await?;
    let at = now();
    reporter::set(&mailbox.db, id, change, at)
        .await
        .map_err(ApiError::internal)?;
    reporter::status(&mailbox.db, id, at, true)
        .await
        .map_err(ApiError::internal)?
        .map(Json)
        .ok_or_else(|| missing("Mail account not found."))
}

#[cfg(test)]
mod tests;
