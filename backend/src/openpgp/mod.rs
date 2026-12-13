use aide::axum::{
    ApiRouter,
    routing::{get_with, put_with},
};
use schemars::JsonSchema;
mod crypto;
mod keys;
mod mime;
mod verify;

#[cfg(test)]
mod tests;

use axum::{
    Json,
    extract::{DefaultBodyLimit, Path, Query, State, rejection::PathRejection},
    http::StatusCode,
};
use serde::{Deserialize, Serialize};
use tokio::sync::{Semaphore, SemaphorePermit};

use crate::{
    api::{Actor, ApiError, Body, Server},
    auth::{RequestSource, rate_limit_for},
    mail_api::MessagePath,
};

use self::{
    crypto::{ARMOR_LIMIT, PublicKey},
    mime::{SOURCE_LIMIT, WireMime, email_address},
};

const MAX_ADDRESSES: usize = 16;
const RATE_WINDOW: i64 = 900_000;
static ACTIVE: Semaphore = Semaphore::const_new(4);

pub(crate) fn routes() -> ApiRouter<Server> {
    ApiRouter::new()
        .api_route(
            "/api/accounts/{id}/public-keys",
            get_with(list_keys, |op| {
                op.summary("List the OpenPGP public keys of a mail account.")
                    .description(
                        "Returns up to 64 stored public keys of the mail account, newest first, \
                         with the addresses linked to each key. \
                         Returns 404 when the signed-in user has no mail account with this ID.",
                    )
            })
            .post_with(import_key, |op| {
                op.summary("Import an OpenPGP public key.").description(
                    "Stores one armored public key for the mail account and links it to `email`. \
                     When the key is already stored, the server keeps the stored key and adds the address. \
                     Returns 400 for an unsupported key or address, 404 for an unknown mail account, \
                     409 when the account has 64 keys or the key has 16 addresses, and 429 when busy or rate limited.",
                )
            })
            .layer(DefaultBodyLimit::max(ARMOR_LIMIT * 2)),
        )
        .api_route(
            "/api/accounts/{id}/public-keys/{fingerprint}",
            put_with(update_key, |op| {
                op.summary("Replace the addresses linked to a public key.")
                    .description(
                        "Replaces the full list of addresses linked to the stored public key. \
                         Send from 1 through 16 addresses. \
                         Returns 400 for an invalid fingerprint or address, \
                         and 404 for an unknown mail account or key.",
                    )
            })
            .delete_with(delete_key, |op| {
                op.summary("Remove an OpenPGP public key.").description(
                    "Deletes the stored public key and its linked addresses from the mail account. \
                     Returns 400 for an invalid fingerprint and 404 for an unknown mail account or key.",
                )
            })
            .layer(DefaultBodyLimit::max(8192)),
        )
        .api_route(
            "/api/messages/{id}/openpgp",
            get_with(signature_evidence, |op| {
                op.summary("Check the OpenPGP signatures of a message.")
                    .description(
                        "Verifies the OpenPGP/MIME signatures in the stored original message. \
                         The check uses only the stored public keys of the mail account that holds the folder copy. \
                         The response field `problem` reports a check that could not complete. \
                         Returns 404 for an unknown message copy and 429 when busy or rate limited.",
                    )
            })
            .post_with(import_attachment, |op| {
                op.summary("Import a public key attached to a message.")
                    .description(
                        "Stores the OpenPGP key from one attachment of the message for the mail account \
                         that holds the folder copy, and links it to `email`. \
                         Returns 400 for a part that is not a key, 404 when the copy or original is missing, \
                         409 when the fingerprint does not match or a key limit is reached, \
                         413 for an original that is too large, and 429 when busy or rate limited.",
                    )
            })
            .layer(DefaultBodyLimit::max(4096)),
        )
}

/// The mail account in the path.
#[derive(Deserialize, JsonSchema)]
struct AccountPath {
    /// Mail account that owns the public keys.
    id: i64,
}

/// The stored public key in the path.
#[derive(Deserialize, JsonSchema)]
struct KeyPath {
    /// Mail account that owns the public key.
    id: i64,
    /// OpenPGP fingerprint as 40 or 64 lowercase hexadecimal characters.
    fingerprint: String,
}

/// The folder copy of the message to check.
#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct SignatureQuery {
    /// ID of the folder copy of the message. Its mail account supplies the public keys.
    placement_id: i64,
}

#[derive(sqlx::FromRow)]
struct Source {
    account_id: i64,
    too_large: bool,
    bytes: Option<Vec<u8>>,
}

// The same source can occur in two accounts. Never guess which account should
// verify a signature or receive an imported certificate.
async fn source_for_copy(
    db: &sqlx::SqlitePool,
    id: i64,
    placement: i64,
) -> Result<Source, ApiError> {
    sqlx::query_as(
        "SELECT f.account_id,coalesce(length(s.raw),m.size)>?1 AS too_large,
                CASE WHEN length(s.raw)<=?1 THEN s.raw END AS bytes
         FROM placements p JOIN folders f ON f.id=p.folder_id AND p.uid_validity=f.uid_validity
         JOIN messages m ON m.id=p.message_id LEFT JOIN message_sources s ON s.message_id=m.id
         WHERE m.id=?2 AND p.id=?3 AND f.selectable=1",
    )
    .bind(SOURCE_LIMIT as i64)
    .bind(id)
    .bind(placement)
    .fetch_optional(db)
    .await
    .map_err(ApiError::internal)?
    .ok_or_else(|| missing("Message copy not found."))
}

#[derive(Serialize, JsonSchema)]
/// A stored fingerprint and the addresses the user associated with it.
struct PublicKeyView {
    /// OpenPGP fingerprint as lowercase hexadecimal characters.
    fingerprint: String,
    /// Mailbox addresses linked to this key, sorted.
    emails: Vec<String>,
}

/// The stored public keys of a mail account.
#[derive(Serialize, JsonSchema)]
#[schemars(rename = "PublicKeyList")]
struct KeyList {
    /// Up to 64 keys, newest first.
    keys: Vec<PublicKeyView>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
/// Link an address to a public key. Reimporting preserves any stored revocation.
struct KeyInput {
    /// One armored OpenPGP public key, up to 96 KiB.
    #[schemars(length(min = 1, max = 98304))]
    armor: String,
    /// Mailbox address to link to the key.
    email: String,
}

/// A key attachment to import from a message.
#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct AttachmentInput {
    /// Dotted MIME part path from the signature report.
    #[schemars(length(max = 48), regex(pattern = r"^\d+(?:\.\d+)*$"))]
    part: String,
    /// Expected fingerprint from the signature report.
    #[schemars(regex(pattern = r"^(?:[0-9a-f]{40}|[0-9a-f]{64})$"))]
    fingerprint: String,
    /// Address to associate with this certificate.
    email: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
/// Replace all mailbox addresses linked to this public key.
struct BindingsInput {
    /// The new full list of 1 through 16 mailbox addresses.
    #[schemars(length(min = 1, max = 16))]
    emails: Vec<String>,
}

/// The public key that the server stored or already had.
#[derive(Serialize, JsonSchema)]
struct ImportedKey {
    /// OpenPGP fingerprint as lowercase hexadecimal characters.
    fingerprint: String,
}

/// Confirmation of a public key change.
#[derive(Serialize, JsonSchema)]
struct KeyChange {
    /// Always true.
    ok: bool,
}

/// The reason a signature check could not complete.
///
/// - `unavailable`: the server has no stored original of the message.
/// - `limit`: the message or the check exceeds a size, count or time limit.
/// - `malformed`: the MIME structure or signature data is not valid.
/// - `key-store`: the server could not read the stored public keys.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
enum EvidenceProblem {
    Unavailable,
    Limit,
    Malformed,
    KeyStore,
}

/// The result of one signature check.
///
/// - `matching`: a stored key that is linked to the From address made the valid signature.
/// - `different`: a stored key made the valid signature, but the key is not linked to the From address.
/// - `unknown`: no stored key matches the signature issuer.
/// - `bad`: a stored key matches the issuer, but the signature fails verification or policy.
/// - `unusable`: the signature verifies, but the key is now expired, revoked or not valid for signing.
/// - `unchecked`: the signature type is not supported, it names no issuer, or more than one stored key verifies it.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
enum SignatureStatus {
    Matching,
    Different,
    Unknown,
    Bad,
    Unusable,
    Unchecked,
}

/// An OpenPGP public key attached to the message.
#[derive(Clone, Serialize, JsonSchema)]
struct KeyAttachment {
    /// Dotted MIME part path. Send it as `part` to import the key.
    part: String,
    /// Attachment file name, when present.
    name: Option<String>,
    /// OpenPGP fingerprint of the attached key.
    fingerprint: String,
}

/// The result for one signer of a signed part.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct MailSignature {
    /// Verification result.
    status: SignatureStatus,
    /// Lowercase hexadecimal issuer key ID from the signature, when present.
    key_id: Option<String>,
    /// Fingerprint of the stored key that matches the signature, when exactly one matches.
    fingerprint: Option<String>,
    /// Addresses linked to the matched stored key.
    emails: Vec<String>,
    /// Attached keys from this message that verify an `unknown` signature.
    importable: Vec<KeyAttachment>,
}

/// A MIME part that a signature covers.
#[derive(Serialize, JsonSchema)]
struct CoveredPart {
    /// Dotted MIME part path.
    part: String,
    /// Lowercase MIME media type, such as `text/plain`.
    #[serde(rename = "type")]
    media_type: String,
    /// Attachment file name, when present.
    name: Option<String>,
}

/// One signed MIME entity and its signatures.
#[derive(Serialize, JsonSchema)]
struct SignedPart {
    /// Dotted MIME part path of the signed entity.
    part: String,
    /// Leaf MIME parts inside the signed entity.
    covers: Vec<CoveredPart>,
    /// Signature results, without duplicates.
    signatures: Vec<MailSignature>,
}

#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
/// Offline verification using keys from the selected copy's account.
struct MailSignatureEvidence {
    /// The single From address of the message, when it has exactly one.
    from: Option<String>,
    /// Signed parts of the message, in MIME order.
    parts: Vec<SignedPart>,
    /// Up to four public keys attached to this message that the user can import.
    key_attachments: Vec<KeyAttachment>,
    /// The reason that verification could not complete, if any.
    problem: Option<EvidenceProblem>,
}

impl MailSignatureEvidence {
    fn problem(reason: EvidenceProblem) -> Self {
        Self {
            from: None,
            parts: Vec::new(),
            key_attachments: Vec::new(),
            problem: Some(reason),
        }
    }
}

fn problem(code: StatusCode, message: &str) -> ApiError {
    ApiError(code, message.into())
}

fn missing(message: &str) -> ApiError {
    problem(StatusCode::NOT_FOUND, message)
}

fn bad(message: &str) -> ApiError {
    problem(StatusCode::BAD_REQUEST, message)
}

fn positive(id: i64) -> Result<i64, ApiError> {
    if id > 0 {
        Ok(id)
    } else {
        Err(bad("Use a positive ID."))
    }
}

fn path_id(path: Result<Path<AccountPath>, PathRejection>) -> Result<i64, ApiError> {
    positive(path.map_err(|_| bad("Invalid ID."))?.0.id)
}

fn key_path(path: Result<Path<KeyPath>, PathRejection>) -> Result<(i64, String), ApiError> {
    let Path(KeyPath { id, fingerprint }) =
        path.map_err(|_| bad("Invalid mail account or fingerprint."))?;
    validate_fingerprint(&fingerprint)?;
    Ok((positive(id)?, fingerprint))
}

fn validate_fingerprint(fingerprint: &str) -> Result<(), ApiError> {
    if !matches!(fingerprint.len(), 40 | 64)
        || !fingerprint
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return Err(bad("Enter a lowercase OpenPGP fingerprint."));
    }
    Ok(())
}

fn validate_part(part: &str) -> Result<(), ApiError> {
    if part.len() > 48
        || !part
            .split('.')
            .all(|segment| !segment.is_empty() && segment.bytes().all(|b| b.is_ascii_digit()))
    {
        return Err(bad("Invalid MIME part."));
    }
    Ok(())
}

fn email(value: &str) -> Result<String, ApiError> {
    email_address(value).ok_or_else(|| bad("Enter a valid mailbox address."))
}

fn permit() -> Result<SemaphorePermit<'static>, ApiError> {
    ACTIVE.try_acquire().map_err(|_| {
        problem(
            StatusCode::TOO_MANY_REQUESTS,
            "Signature checks are busy. Try again shortly.",
        )
    })
}

fn parse_import(bytes: &[u8]) -> Result<PublicKey, ApiError> {
    PublicKey::parse(bytes).map_err(|_| bad("Import one supported OpenPGP public key."))
}

async fn list_keys(
    Actor(user): Actor,
    State(state): State<Server>,
    path: Result<Path<AccountPath>, PathRejection>,
) -> Result<Json<KeyList>, ApiError> {
    let id = path_id(path)?;
    let mailbox = state
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(keys::list(&mailbox.db, id).await?))
}

async fn import_key(
    Actor(user): Actor,
    State(state): State<Server>,
    source: RequestSource,
    path: Result<Path<AccountPath>, PathRejection>,
    Body(input): Body<KeyInput>,
) -> Result<Json<ImportedKey>, ApiError> {
    rate_limit_for(&state.store, source, "mail-openpgp-import", 10, RATE_WINDOW).await?;
    let id = path_id(path)?;
    let email = email(&input.email)?;
    if input.armor.is_empty() || input.armor.len() > ARMOR_LIMIT {
        return Err(bad("Import one supported OpenPGP public key."));
    }
    let permit = permit()?;
    let key = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        parse_import(input.armor.as_bytes())
    })
    .await
    .map_err(ApiError::internal)??;
    let mailbox = state
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(
        keys::import(&mailbox.db, id, None, key.fingerprint, key.bytes, email).await?,
    ))
}

async fn update_key(
    Actor(user): Actor,
    State(state): State<Server>,
    path: Result<Path<KeyPath>, PathRejection>,
    Body(input): Body<BindingsInput>,
) -> Result<Json<KeyChange>, ApiError> {
    let (id, fingerprint) = key_path(path)?;
    if input.emails.is_empty() || input.emails.len() > MAX_ADDRESSES {
        return Err(bad("Enter between 1 and 16 mailbox addresses."));
    }
    let emails = input
        .emails
        .iter()
        .map(|value| email(value))
        .collect::<Result<Vec<_>, _>>()?;
    let mailbox = state
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    keys::replace_bindings(&mailbox.db, id, &fingerprint, &emails).await?;
    Ok(Json(KeyChange { ok: true }))
}

async fn delete_key(
    Actor(user): Actor,
    State(state): State<Server>,
    path: Result<Path<KeyPath>, PathRejection>,
) -> Result<Json<KeyChange>, ApiError> {
    let (id, fingerprint) = key_path(path)?;
    let mailbox = state
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    keys::remove(&mailbox.db, id, &fingerprint).await?;
    Ok(Json(KeyChange { ok: true }))
}

async fn signature_evidence(
    Actor(user): Actor,
    State(state): State<Server>,
    source: RequestSource,
    path: Result<Path<MessagePath>, PathRejection>,
    Query(copy): Query<SignatureQuery>,
) -> Result<Json<MailSignatureEvidence>, ApiError> {
    rate_limit_for(&state.store, source, "mail-openpgp", 30, RATE_WINDOW).await?;
    let id = MessagePath::parse(path)?;
    let permit = permit()?;
    let mailbox = state
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let source = source_for_copy(&mailbox.db, id, copy.placement_id).await?;
    let Some(bytes) = source.bytes else {
        return Ok(Json(MailSignatureEvidence::problem(if source.too_large {
            EvidenceProblem::Limit
        } else {
            EvidenceProblem::Unavailable
        })));
    };
    let service = source.account_id;
    let parsed = tokio::task::spawn_blocking(move || {
        WireMime::read(&bytes).map(|mime| (bytes, mime, permit))
    })
    .await
    .map_err(ApiError::internal)?;
    let (bytes, mime, permit) = match parsed {
        Ok(parsed) => parsed,
        Err(reason) => return Ok(Json(MailSignatureEvidence::problem(reason))),
    };
    let stored = if mime.wrappers().next().is_some() {
        keys::load(&mailbox.db, service).await
    } else {
        Ok(Vec::new())
    };
    let evidence = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        verify::inspect(&bytes, mime, stored)
    })
    .await
    .map_err(ApiError::internal)?;
    Ok(Json(evidence))
}

async fn import_attachment(
    Actor(user): Actor,
    State(state): State<Server>,
    source: RequestSource,
    path: Result<Path<MessagePath>, PathRejection>,
    Query(copy): Query<SignatureQuery>,
    Body(input): Body<AttachmentInput>,
) -> Result<Json<ImportedKey>, ApiError> {
    rate_limit_for(&state.store, source, "mail-openpgp-import", 10, RATE_WINDOW).await?;
    let id = MessagePath::parse(path)?;
    validate_part(&input.part)?;
    validate_fingerprint(&input.fingerprint)?;
    let email = email(&input.email)?;
    let permit = permit()?;
    let mailbox = state
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let source = source_for_copy(&mailbox.db, id, copy.placement_id).await?;
    if source.too_large {
        return Err(problem(
            StatusCode::PAYLOAD_TOO_LARGE,
            "The original message is too large.",
        ));
    }
    let bytes = source
        .bytes
        .ok_or_else(|| missing("The original message is unavailable."))?;
    let service = source.account_id;
    let key = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        parse_attachment(&bytes, &input.part, &input.fingerprint)
    })
    .await
    .map_err(ApiError::internal)??;
    Ok(Json(
        keys::import(
            &mailbox.db,
            service,
            Some(id),
            key.fingerprint,
            key.bytes,
            email,
        )
        .await?,
    ))
}

fn parse_attachment(source: &[u8], part: &str, fingerprint: &str) -> Result<PublicKey, ApiError> {
    let invalid = || bad("This MIME part is not a supported OpenPGP key attachment.");
    let mime = WireMime::read(source).map_err(|_| invalid())?;
    let key = mime
        .key_parts()
        .find(|node| node.attachment_part() == part)
        .ok_or_else(invalid)?;
    let bytes = key.decode(source, ARMOR_LIMIT).map_err(|_| invalid())?;
    let key = parse_import(&bytes)?;
    if fingerprint != key.fingerprint {
        return Err(problem(
            StatusCode::CONFLICT,
            "The attachment fingerprint changed. Check the original again.",
        ));
    }
    Ok(key)
}
