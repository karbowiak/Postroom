use aide::axum::{ApiRouter, routing::get_with};
use schemars::JsonSchema;
use std::io::Cursor;

use axum::{
    Json,
    extract::{Path, State, rejection::PathRejection},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::Response,
};
use image::{
    ExtendedColorType, ImageEncoder as _, ImageFormat, ImageReader, codecs::webp::WebPEncoder,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::{FromRow, SqlitePool};

use super::{
    Resource, bad, binary_response, bytes, codec_permit, frame::ambient_image_request, mailbox,
    missing, resource, visible,
};
use crate::api::{Actor, ApiError, Server};
use crate::mail_api::AttachmentPath;

pub(super) const MAX_IMAGE_INPUT: usize = 4 * 1024 * 1024;
const MAX_IMAGE_OUTPUT: usize = 2 * 1024 * 1024;
const MAX_PIXELS: u64 = 20_000_000;

pub(super) fn raster(bytes: &[u8], declared: &str, thumbnail: bool) -> Option<Vec<u8>> {
    let format = match declared
        .split(';')
        .next()?
        .trim()
        .to_ascii_lowercase()
        .as_str()
    {
        "image/png" => ImageFormat::Png,
        "image/jpeg" => ImageFormat::Jpeg,
        "image/gif" if !thumbnail => ImageFormat::Gif,
        "image/webp" => ImageFormat::WebP,
        _ => return None,
    };
    if image::guess_format(bytes).ok()? != format {
        return None;
    }
    encode_raster(bytes, format, thumbnail)
}

fn encode_raster(bytes: &[u8], format: ImageFormat, thumbnail: bool) -> Option<Vec<u8>> {
    if bytes.is_empty() || bytes.len() > MAX_IMAGE_INPUT {
        return None;
    }
    let reader = || ImageReader::with_format(Cursor::new(bytes), format);
    let mut limits = image::Limits::default();
    limits.max_alloc = Some(96 * 1024 * 1024);
    let mut dimension_reader = reader();
    dimension_reader.limits(limits.clone());
    let (width, height) = dimension_reader.into_dimensions().ok()?;
    if width == 0 || height == 0 || u64::from(width) * u64::from(height) > MAX_PIXELS {
        return None;
    }
    let mut image_reader = reader();
    limits.max_image_width = Some(width);
    limits.max_image_height = Some(height);
    image_reader.limits(limits);
    let mut pixels = image_reader.decode().ok()?;
    if thumbnail {
        let edge = width.max(height).min(512);
        pixels = pixels.thumbnail(edge, edge);
    }
    let pixels = pixels.into_rgba8();
    let mut output = Vec::new();
    WebPEncoder::new_lossless(&mut output)
        .write_image(
            &pixels,
            pixels.width(),
            pixels.height(),
            ExtendedColorType::Rgba8,
        )
        .ok()?;
    (output.len() <= MAX_IMAGE_OUTPUT).then_some(output)
}

pub(crate) async fn attachment_preview(
    db: &SqlitePool,
    attachment: &AttachmentPath,
    headers: &HeaderMap,
) -> Result<Response, ApiError> {
    let absent = || missing("Attachment not found.");
    if ambient_image_request(headers) {
        return Err(absent());
    }
    let unsupported = || {
        ApiError(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "Attachment preview is unavailable.".into(),
        )
    };
    let permit = codec_permit().await?;
    // Keep an oversized attachment's bytes out of the preview process while
    // distinguishing it from an attachment missing from this user's cache.
    let mut sql = sqlx::QueryBuilder::new("SELECT CASE WHEN length(a.data) BETWEEN 1 AND ");
    sql.push_bind(MAX_IMAGE_INPUT as i64)
        .push(" THEN a.data END");
    attachment.restrict(&mut sql);
    let contents: Option<Vec<u8>> = sql
        .build_query_scalar()
        .fetch_optional(db)
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(absent)?;
    let contents = contents.ok_or_else(unsupported)?;
    let image = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        // The sender controls both the MIME type and filename. Only decoded
        // pixels from the allowlisted byte formats reach the WebP response.
        let format = image::guess_format(&contents).ok()?;
        if !matches!(
            format,
            ImageFormat::Jpeg | ImageFormat::Png | ImageFormat::Gif | ImageFormat::WebP
        ) {
            return None;
        }
        encode_raster(&contents, format, false)
    })
    .await
    .map_err(ApiError::internal)?
    .ok_or_else(unsupported)?;
    let mut response = binary_response(image, "image/webp");
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_static("inline"),
    );
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("default-src 'none'; sandbox; frame-ancestors 'none'"),
    );
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    Ok(response)
}

pub(super) fn routes() -> ApiRouter<Server> {
    ApiRouter::new()
        .api_route(
            "/api/messages/{id}/inline/{part}",
            get_with(inline_image, |op| {
                bytes(op, "image/webp", "Sanitized inline raster.")
                    .summary("Show an inline image from a message.")
                    .description(
                        "Returns a cached inline part with a Content-ID, re-encoded as WebP. \
                         The part must be a JPEG, PNG, GIF or WebP image of at most 4 MiB and 20 million pixels. \
                         Returns 404 when the image is unavailable or the request is a prefetch or cross-site load. \
                         Returns 503 when the image decoders stay busy.",
                    )
                    .response::<503, ApiError>()
            }),
        )
        .api_route(
            "/api/messages/{id}/card-images",
            get_with(card_images, |op| {
                op.summary("List image attachments for a mail card.")
                    .description(
                        "Returns up to three cached JPEG, PNG or WebP attachments of a message with a current Inbox copy. \
                         Images that fail decoding are left out, and `more` counts matching attachments after the first three. \
                         Returns 404 when the message has no current copy and 503 when the image decoders stay busy.",
                    )
                    .response::<503, ApiError>()
            }),
        )
        .api_route(
            "/api/messages/{id}/card-images/{image}",
            get_with(card_image, |op| {
                bytes(op, "image/webp", "Sanitized thumbnail.")
                    .summary("Show a thumbnail of a mail card image.")
                    .description(
                        "Returns a WebP thumbnail, at most 512 pixels on the long edge, of an image from the card-images list. \
                         The `image` ID binds the part number to a digest of its bytes, so a changed part returns 404. \
                         Prefetch and cross-site loads also return 404. \
                         Returns 503 when the image decoders stay busy.",
                    )
                    .response::<503, ApiError>()
            }),
        )
}

/// Preview a locally cached inline raster MIME part. The response is re-encoded as WebP.
async fn inline_image(
    Actor(user): Actor,
    State(server): State<Server>,
    headers: HeaderMap,
    path: Result<Path<AttachmentPath>, PathRejection>,
) -> Result<Response, ApiError> {
    let attachment = AttachmentPath::parse(path)?;
    let absent = || missing("The inline image is unavailable.");
    if ambient_image_request(&headers) {
        return Err(absent());
    }
    let permit = codec_permit().await?;
    let mailbox = mailbox(&server, user).await?;
    let mut sql = sqlx::QueryBuilder::new("SELECT a.content_type,a.data");
    attachment.restrict(&mut sql);
    let (mime, bytes): (String, Vec<u8>) = sql
        .push(" AND a.inline AND a.content_id IS NOT NULL AND length(a.data) BETWEEN 1 AND ")
        .push_bind(MAX_IMAGE_INPUT as i64)
        .build_query_as()
        .fetch_optional(&mailbox.db)
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(absent)?;
    let image = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        raster(&bytes, &mime, false)
    })
    .await
    .map_err(ApiError::internal)?
    .ok_or_else(absent)?;
    Ok(binary_response(image, "image/webp"))
}

#[derive(FromRow)]
struct Photo {
    part_index: i64,
    filename: String,
    media_type: String,
    contents: Vec<u8>,
    candidate_count: i64,
}

/// One image attachment that a mail card can show.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct PhotoInfo {
    /// Image ID for the thumbnail route: the part number and a digest of the bytes.
    id: String,
    /// Cached MIME part number.
    part: i64,
    /// Filename, cut to 180 characters.
    filename: String,
    /// MIME type: `image/jpeg`, `image/png` or `image/webp`.
    content_type: String,
    /// Size of the cached part in bytes.
    size: usize,
}

/// Image attachments for a mail card.
#[derive(Serialize, JsonSchema)]
struct Photos {
    /// Up to three images that decode, in part order.
    items: Vec<PhotoInfo>,
    /// Matching image attachments after the first three.
    more: usize,
}

impl Photo {
    fn id(&self) -> String {
        let digest = data_encoding::HEXLOWER.encode(&Sha256::digest(&self.contents));
        format!("{}-{}", self.part_index, &digest[..16])
    }
}

async fn photos(db: &SqlitePool, id: i64) -> Result<Vec<Photo>, ApiError> {
    sqlx::query_as(
        "WITH candidates AS (
           SELECT a.part,count(*) OVER () AS candidate_count
           FROM attachments a
           WHERE a.message_id=? AND NOT a.inline AND length(a.data) BETWEEN 1 AND ?
             AND lower(a.content_type) IN ('image/jpeg','image/png','image/webp')
             AND EXISTS (SELECT 1 FROM placements p JOIN folders f ON f.id=p.folder_id
                         AND f.uid_validity=p.uid_validity WHERE p.message_id=a.message_id
                         AND f.selectable=1 AND f.role='inbox' AND NOT (p.deleted OR p.draft OR p.junk))
           ORDER BY a.part LIMIT 3
         )
         SELECT a.part AS part_index,coalesce(a.filename,'attachment') AS filename,
                a.content_type AS media_type,a.data AS contents,c.candidate_count
         FROM candidates c JOIN attachments a ON a.message_id=? AND a.part=c.part
         ORDER BY a.part",
    )
    .bind(id).bind(MAX_IMAGE_INPUT as i64)
    .bind(id)
    .fetch_all(db).await.map_err(ApiError::internal)
}

/// List up to three locally available image attachments for an inbox mail card.
async fn card_images(
    Actor(user): Actor,
    State(server): State<Server>,
    path: Resource,
) -> Result<Json<Photos>, ApiError> {
    let permit = codec_permit().await?;
    let mailbox = mailbox(&server, user).await?;
    let id = resource(path)?;
    if !visible(&mailbox.db, id).await? {
        return Err(missing("Message not found."));
    }
    let photos = photos(&mailbox.db, id).await?;
    let candidates = photos
        .first()
        .map_or(0, |photo| photo.candidate_count as usize);
    let checked = photos.len();
    let items = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        photos
            .into_iter()
            .filter_map(|photo| {
                raster(&photo.contents, &photo.media_type, true)?;
                Some(PhotoInfo {
                    id: photo.id(),
                    part: photo.part_index,
                    filename: photo.filename.chars().take(180).collect(),
                    content_type: photo.media_type,
                    size: photo.contents.len(),
                })
            })
            .collect()
    })
    .await
    .map_err(ApiError::internal)?;
    Ok(Json(Photos {
        items,
        more: candidates.saturating_sub(checked),
    }))
}

/// Path to one mail card image.
#[derive(Deserialize, JsonSchema)]
struct CardPath {
    /// Logical message ID.
    id: i64,
    /// Image ID from the card-images list.
    image: String,
}

fn photo_id(value: &str) -> Option<i64> {
    let (index, digest) = value.split_once('-')?;
    if digest.len() != 16
        || !digest
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
        || index.is_empty()
        || index.len() > 9
        || (index.len() > 1 && index.starts_with('0'))
        || !index.bytes().all(|c| c.is_ascii_digit())
    {
        return None;
    }
    index.parse().ok()
}

/// Read a digest-scoped, bounded WebP thumbnail of a cached inbox attachment.
async fn card_image(
    Actor(user): Actor,
    State(server): State<Server>,
    headers: HeaderMap,
    path: Result<Path<CardPath>, PathRejection>,
) -> Result<Response, ApiError> {
    let Path(CardPath { id, image }) = path.map_err(|_| bad("Invalid message or image ID."))?;
    if id <= 0 {
        return Err(bad("Invalid message ID."));
    }
    let absent = || missing("The mail card image is unavailable.");
    if ambient_image_request(&headers) {
        return Err(absent());
    }
    let part = photo_id(&image).ok_or_else(absent)?;
    let permit = codec_permit().await?;
    let mailbox = mailbox(&server, user).await?;
    let photo = photos(&mailbox.db, id)
        .await?
        .into_iter()
        .find(|photo| photo.part_index == part)
        .ok_or_else(absent)?;
    let image = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        if photo.id() != image {
            return None;
        }
        raster(&photo.contents, &photo.media_type, true)
    })
    .await
    .map_err(ApiError::internal)?
    .ok_or_else(absent)?;
    Ok(binary_response(image, "image/webp"))
}
