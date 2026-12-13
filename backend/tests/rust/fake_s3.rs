//! A minimal S3-compatible store on loopback, for the backup tests: PUT, HEAD, GET and DELETE of
//! objects, multipart create, upload, complete and abort, and ListObjectsV2, in path style. Like S3,
//! it checks that each request is signed with the expected access key and that the body matches
//! the SHA-256 in `x-amz-content-sha256`. It can fail one part of every upload with HTTP 500, with
//! provider text that no log may quote.

use std::{
    collections::{BTreeMap, HashMap},
    sync::{Arc, Mutex},
};

use axum::{
    Router,
    body::Bytes,
    extract::{DefaultBodyLimit, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, Uri, header},
    response::{IntoResponse, Response},
};
use percent_encoding::percent_decode_str;
use sha2::{Digest, Sha256};

pub const BUCKET: &str = "postroom-fixture";
pub const ACCESS_KEY: &str = "AKIASYNTHETIC0000001";
pub const SECRET_KEY: &str = "synthetic/Secret+Key/0001abcdefghijklmnop";
/// The text of the fake's error answers.
pub const PROVIDER_DETAIL: &str = "synthetic-provider-detail-5e1";

#[derive(Default)]
pub struct Bucket {
    pub objects: BTreeMap<String, Object>,
    pub uploads: HashMap<String, Upload>,
    /// Each request, as `PUT object`, `POST create`, `PUT part 2`, `POST complete`,
    /// `DELETE abort`, `DELETE object`, `GET list`, `HEAD object` or `GET object`.
    pub requests: Vec<String>,
    /// Fails this part number of every upload with HTTP 500.
    pub fail_part: Option<u32>,
    uploaded: u32,
}

pub struct Object {
    pub data: Vec<u8>,
    /// The `x-amz-meta-sha256` that came with it.
    pub sha256: Option<String>,
}

pub struct Upload {
    key: String,
    parts: BTreeMap<u32, Vec<u8>>,
    sha256: Option<String>,
}

pub struct FakeS3 {
    pub origin: String,
    pub bucket: Arc<Mutex<Bucket>>,
}

impl FakeS3 {
    pub async fn start() -> Self {
        let bucket = Arc::new(Mutex::new(Bucket::default()));
        let app = Router::new()
            .fallback(handle)
            .layer(DefaultBodyLimit::disable())
            .with_state(bucket.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Self {
            origin: format!("http://{address}"),
            bucket,
        }
    }

    pub fn put(&self, key: &str, data: &[u8]) {
        self.bucket.lock().unwrap().objects.insert(
            key.to_owned(),
            Object {
                data: data.to_vec(),
                sha256: None,
            },
        );
    }

    pub fn keys(&self) -> Vec<String> {
        self.bucket
            .lock()
            .unwrap()
            .objects
            .keys()
            .cloned()
            .collect()
    }
}

pub fn hex(bytes: &[u8]) -> String {
    data_encoding::HEXLOWER.encode(bytes)
}

fn error(status: StatusCode, code: &str) -> Response {
    (
        status,
        [(header::CONTENT_TYPE, "application/xml")],
        format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?><Error><Code>{code}</Code><Message>{PROVIDER_DETAIL}</Message></Error>"
        ),
    )
        .into_response()
}

fn xml(body: String) -> Response {
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/xml")],
        format!("<?xml version=\"1.0\" encoding=\"UTF-8\"?>{body}"),
    )
        .into_response()
}

fn etag(data: &[u8]) -> HeaderValue {
    HeaderValue::from_str(&format!("\"{}\"", &hex(&Sha256::digest(data))[..32])).unwrap()
}

async fn handle(
    State(bucket): State<Arc<Mutex<Bucket>>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let text = |name: &str| {
        headers
            .get(name)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .to_owned()
    };
    // SigV4 with the expected key, over this very body.
    let authorization = text("authorization");
    if !authorization.starts_with(&format!("AWS4-HMAC-SHA256 Credential={ACCESS_KEY}/"))
        || !authorization.contains("Signature=")
        || text("x-amz-date").is_empty()
    {
        return error(StatusCode::FORBIDDEN, "AccessDenied");
    }
    if text("x-amz-content-sha256") != hex(&Sha256::digest(&body)) {
        return error(StatusCode::BAD_REQUEST, "XAmzContentSHA256Mismatch");
    }
    let path = uri.path().trim_start_matches('/');
    let (name, key) = path.split_once('/').unwrap_or((path, ""));
    if name != BUCKET {
        return error(StatusCode::NOT_FOUND, "NoSuchBucket");
    }
    let key = percent_decode_str(key).decode_utf8().unwrap().into_owned();
    let query: HashMap<String, String> =
        url::form_urlencoded::parse(uri.query().unwrap_or("").as_bytes())
            .into_owned()
            .collect();
    let mut bucket = bucket.lock().unwrap();
    let upload_id = query.get("uploadId").cloned();
    match (method, key.is_empty()) {
        (Method::GET, true) if query.get("list-type").map(String::as_str) == Some("2") => {
            bucket.requests.push("GET list".into());
            let prefix = query.get("prefix").cloned().unwrap_or_default();
            let contents: String = bucket
                .objects
                .iter()
                .filter(|(key, _)| key.starts_with(&prefix))
                .map(|(key, object)| {
                    format!(
                        "<Contents><Key>{key}</Key><LastModified>2026-12-13T00:00:00.000Z</LastModified><ETag>{}</ETag><Size>{}</Size><StorageClass>STANDARD</StorageClass></Contents>",
                        etag(&object.data).to_str().unwrap().replace('"', "&quot;"),
                        object.data.len()
                    )
                })
                .collect();
            xml(format!(
                "<ListBucketResult xmlns=\"http://s3.amazonaws.com/doc/2006-03-01/\"><Name>{BUCKET}</Name><Prefix>{prefix}</Prefix><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>{contents}</ListBucketResult>"
            ))
        }
        (Method::POST, false) if query.contains_key("uploads") => {
            bucket.requests.push("POST create".into());
            bucket.uploaded += 1;
            let id = format!("upload-{}", bucket.uploaded);
            let sha256 = Some(text("x-amz-meta-sha256")).filter(|value| !value.is_empty());
            bucket.uploads.insert(
                id.clone(),
                Upload {
                    key: key.clone(),
                    parts: BTreeMap::new(),
                    sha256,
                },
            );
            xml(format!(
                "<InitiateMultipartUploadResult><Bucket>{BUCKET}</Bucket><Key>{key}</Key><UploadId>{id}</UploadId></InitiateMultipartUploadResult>"
            ))
        }
        (Method::PUT, false) if upload_id.is_some() => {
            let number: u32 = query["partNumber"].parse().unwrap();
            bucket.requests.push(format!("PUT part {number}"));
            if bucket.fail_part == Some(number) {
                return error(StatusCode::INTERNAL_SERVER_ERROR, "InternalError");
            }
            let Some(upload) = bucket.uploads.get_mut(upload_id.as_deref().unwrap()) else {
                return error(StatusCode::NOT_FOUND, "NoSuchUpload");
            };
            let tag = etag(&body);
            upload.parts.insert(number, body.to_vec());
            (StatusCode::OK, [(header::ETAG, tag)]).into_response()
        }
        (Method::POST, false) if upload_id.is_some() => {
            bucket.requests.push("POST complete".into());
            let Some(upload) = bucket.uploads.remove(upload_id.as_deref().unwrap()) else {
                return error(StatusCode::NOT_FOUND, "NoSuchUpload");
            };
            let data: Vec<u8> = upload.parts.into_values().flatten().collect();
            let tag = etag(&data);
            bucket.objects.insert(
                upload.key.clone(),
                Object {
                    data,
                    sha256: upload.sha256,
                },
            );
            xml(format!(
                "<CompleteMultipartUploadResult><Bucket>{BUCKET}</Bucket><Key>{}</Key><ETag>{}</ETag></CompleteMultipartUploadResult>",
                upload.key,
                tag.to_str().unwrap().replace('"', "&quot;")
            ))
        }
        (Method::DELETE, false) if upload_id.is_some() => {
            bucket.requests.push("DELETE abort".into());
            bucket.uploads.remove(upload_id.as_deref().unwrap());
            StatusCode::NO_CONTENT.into_response()
        }
        (Method::PUT, false) => {
            bucket.requests.push("PUT object".into());
            let tag = etag(&body);
            let sha256 = Some(text("x-amz-meta-sha256")).filter(|value| !value.is_empty());
            bucket.objects.insert(
                key,
                Object {
                    data: body.to_vec(),
                    sha256,
                },
            );
            (StatusCode::OK, [(header::ETAG, tag)]).into_response()
        }
        (Method::DELETE, false) => {
            bucket.requests.push("DELETE object".into());
            bucket.objects.remove(&key);
            StatusCode::NO_CONTENT.into_response()
        }
        (method @ (Method::HEAD | Method::GET), false) => {
            bucket.requests.push(format!("{method} object"));
            let Some(object) = bucket.objects.get(&key) else {
                return error(StatusCode::NOT_FOUND, "NoSuchKey");
            };
            let mut response = if method == Method::HEAD {
                StatusCode::OK.into_response()
            } else {
                (StatusCode::OK, object.data.clone()).into_response()
            };
            let headers = response.headers_mut();
            headers.insert(header::CONTENT_LENGTH, object.data.len().into());
            headers.insert(
                header::LAST_MODIFIED,
                HeaderValue::from_static("Sun, 13 Dec 2026 00:00:00 GMT"),
            );
            headers.insert(header::ETAG, etag(&object.data));
            if let Some(sha256) = &object.sha256 {
                headers.insert("x-amz-meta-sha256", HeaderValue::from_str(sha256).unwrap());
            }
            response
        }
        _ => error(StatusCode::BAD_REQUEST, "InvalidRequest"),
    }
}
