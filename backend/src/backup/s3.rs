//! The S3 destination: archives go to an S3-compatible bucket through object_store. Each request
//! is signed with SigV4 over the SHA-256 of its body, so the store refuses a body that changed on
//! the way. An archive larger than one part goes up in parts, and any failure aborts the upload,
//! so no parts are left behind. After the upload, HEAD checks the stored object's size.
//!
//! TLS trusts the same roots as provider connections (`outbound::http_builder`). Plain HTTP is
//! allowed only to a loopback endpoint, for tests. The credentials go into object_store's signer
//! and nowhere else: failures are described by their category (`logging::Failure`), never by
//! the text of an error, which can quote what the store answered.

use std::{path::Path as FilePath, time::Duration};

use anyhow::{Context, Result, anyhow, bail, ensure};
use futures_util::{StreamExt, stream::FuturesUnordered};
use object_store::{
    Attribute, Attributes, BackoffConfig, ClientOptions, ObjectStore, ObjectStoreExt,
    PutMultipartOptions, PutOptions, PutPayload, RetryConfig, RetryError,
    aws::{AmazonS3, AmazonS3Builder},
    client::{HttpClient, HttpConnector, HttpError, HttpErrorKind},
    path::Path,
};
use tokio::io::AsyncReadExt;
use tokio_util::sync::CancellationToken;

use super::{archive::Written, archive_time, settings::S3};
use crate::logging::{Fixed, ProviderStatus};

/// The size of each part of a multipart upload, unless an archive needs larger parts to fit in
/// S3's 10,000. S3 takes parts of 5 MiB and more.
pub(super) const PART_SIZE: u64 = 8 * 1024 * 1024;
const MAX_PARTS: u64 = 10_000;
/// Parts uploaded at once.
const PARALLEL_PARTS: usize = 4;
/// The longest a request may take: a part over a slow link.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(600);

pub(crate) struct Bucket {
    store: AmazonS3,
    prefix: Option<Path>,
}

/// Builds the HTTP client of the S3 store on the shared outbound TLS roots.
#[derive(Debug)]
struct Connector {
    https_only: bool,
}

impl HttpConnector for Connector {
    fn connect(&self, _: &ClientOptions) -> object_store::Result<HttpClient> {
        let client = crate::outbound::http_builder()
            .ok()
            .and_then(|builder| {
                builder
                    .no_proxy()
                    .https_only(self.https_only)
                    .redirect(reqwest::redirect::Policy::none())
                    .connect_timeout(Duration::from_secs(20))
                    .timeout(REQUEST_TIMEOUT)
                    .build()
                    .ok()
            })
            .ok_or_else(|| object_store::Error::Generic {
                store: "S3",
                source: "The S3 HTTP client could not be built.".into(),
            })?;
        Ok(HttpClient::new(client))
    }
}

impl Bucket {
    pub(crate) fn open(settings: &S3) -> Result<Self> {
        let loopback_http = settings.loopback_http();
        let mut builder = AmazonS3Builder::new()
            .with_bucket_name(&settings.bucket)
            .with_region(&settings.region)
            .with_access_key_id(&settings.access_key_id)
            .with_secret_access_key(&settings.secret_access_key)
            .with_allow_http(loopback_http)
            // Pruning deletes a few objects one by one, which every S3-compatible service takes.
            .with_disable_bulk_delete(true)
            .with_http_connector(Connector {
                https_only: !loopback_http,
            })
            .with_client_options(
                ClientOptions::new()
                    .with_allow_http(loopback_http)
                    .with_timeout(REQUEST_TIMEOUT)
                    .with_connect_timeout(Duration::from_secs(20)),
            )
            .with_retry(RetryConfig {
                backoff: BackoffConfig {
                    init_backoff: Duration::from_millis(250),
                    max_backoff: Duration::from_secs(8),
                    base: 2.0,
                },
                max_retries: 4,
                retry_timeout: Duration::from_secs(300),
            });
        if let Some(token) = &settings.session_token {
            builder = builder.with_token(token);
        }
        builder = match &settings.endpoint {
            // Other S3-compatible services take the bucket in the path.
            Some(endpoint) => builder
                .with_endpoint(endpoint.as_str().trim_end_matches('/'))
                .with_virtual_hosted_style_request(false),
            // AWS takes it in the host name, which cannot hold a dot under TLS.
            None => builder.with_virtual_hosted_style_request(!settings.bucket.contains('.')),
        };
        let store = builder
            .build()
            .map_err(|_| anyhow!("The S3 settings could not be used."))?;
        let prefix = (!settings.prefix.is_empty())
            .then(|| Path::parse(&settings.prefix))
            .transpose()
            .map_err(|_| anyhow!("The prefix in POSTROOM_BACKUP_S3_URL is invalid."))?;
        Ok(Self { store, prefix })
    }

    fn location(&self, name: &str) -> Path {
        match &self.prefix {
            Some(prefix) => prefix.clone().join(name),
            None => Path::from(name),
        }
    }

    /// Uploads the archive at `archive` as `name`, with its SHA-256 in the object's metadata
    /// (`x-amz-meta-sha256`), and checks the stored size.
    pub(crate) async fn upload(
        &self,
        archive: &FilePath,
        name: &str,
        written: &Written,
        cancel: &CancellationToken,
    ) -> Result<()> {
        const STEP: &str = "Could not upload the archive to S3";
        let location = self.location(name);
        let attributes =
            Attributes::from_iter([(Attribute::Metadata("sha256".into()), written.sha256.clone())]);
        if written.size <= PART_SIZE {
            let data = tokio::fs::read(archive)
                .await
                .context("Read the backup archive")?;
            ensure!(
                data.len() as u64 == written.size,
                "The backup archive changed before its upload."
            );
            self.store
                .put_opts(
                    &location,
                    PutPayload::from(data),
                    PutOptions {
                        attributes,
                        ..PutOptions::default()
                    },
                )
                .await
                .map_err(|error| failure(STEP, &error))?;
        } else {
            let mut upload = self
                .store
                .put_multipart_opts(
                    &location,
                    PutMultipartOptions {
                        attributes,
                        ..PutMultipartOptions::default()
                    },
                )
                .await
                .map_err(|error| failure(STEP, &error))?;
            let sent = send_parts(upload.as_mut(), archive, written.size, cancel).await;
            let completed = match sent {
                Ok(()) => upload
                    .complete()
                    .await
                    .map(|_| ())
                    .map_err(|error| failure(STEP, &error)),
                Err(error) => Err(error),
            };
            if let Err(error) = completed {
                // Parts that S3 keeps cost storage until the upload is aborted.
                if let Err(abort) = upload.abort().await {
                    let failure = crate::logging::Failure::of(&failure(
                        "Could not abort the S3 upload",
                        &abort,
                    ));
                    tracing::warn!(%failure, "Backup upload left parts in S3");
                }
                return Err(error);
            }
        }
        let stored = self
            .store
            .head(&location)
            .await
            .map_err(|error| failure("Could not check the archive in S3", &error))?;
        ensure!(
            stored.size == written.size,
            "The archive in S3 does not have the size that was uploaded."
        );
        Ok(())
    }

    /// Deletes all but the `keep` newest archives in the bucket's prefix. Other objects stay.
    pub(crate) async fn prune(&self, keep: usize) -> Result<usize> {
        let mut names = Vec::new();
        let mut listing = self.store.list(self.prefix.as_ref());
        while let Some(object) = listing.next().await {
            let object =
                object.map_err(|error| failure("Could not list the archives in S3", &error))?;
            if let Some(name) = object.location.filename()
                && archive_time(name).is_some()
                && self.location(name) == object.location
            {
                names.push(name.to_owned());
            }
        }
        names.sort();
        let excess = names.len().saturating_sub(keep);
        for name in &names[..excess] {
            self.store
                .delete(&self.location(name))
                .await
                .map_err(|error| failure("Could not remove older archives from S3", &error))?;
        }
        Ok(excess)
    }
}

/// Uploads the archive at `archive`, `size` bytes, in parts, a few at a time.
async fn send_parts(
    upload: &mut dyn object_store::MultipartUpload,
    archive: &FilePath,
    size: u64,
    cancel: &CancellationToken,
) -> Result<()> {
    const STEP: &str = "Could not upload the archive to S3";
    let part_size = PART_SIZE.max(size.div_ceil(MAX_PARTS));
    let mut file = tokio::fs::File::open(archive)
        .await
        .context("Read the backup archive")?;
    let mut remaining = size;
    let mut sending = FuturesUnordered::new();
    while remaining > 0 {
        if cancel.is_cancelled() {
            bail!("The backup was interrupted.");
        }
        let length = remaining.min(part_size);
        let mut part = vec![0; usize::try_from(length)?];
        file.read_exact(&mut part)
            .await
            .context("Read the backup archive")?;
        sending.push(upload.put_part(PutPayload::from(part)));
        remaining -= length;
        if sending.len() >= PARALLEL_PARTS
            && let Some(sent) = sending.next().await
        {
            sent.map_err(|error| failure(STEP, &error))?;
        }
    }
    while let Some(sent) = sending.next().await {
        sent.map_err(|error| failure(STEP, &error))?;
    }
    Ok(())
}

/// `step` failed with `error`, described by its kind: an HTTP status or a connection failure,
/// never the text that the store answered.
fn failure(step: &'static str, error: &object_store::Error) -> anyhow::Error {
    let mut link: Option<&(dyn std::error::Error + 'static)> = Some(error);
    while let Some(current) = link {
        if let Some(status) = current
            .downcast_ref::<RetryError>()
            .and_then(RetryError::status)
        {
            return anyhow::Error::new(ProviderStatus {
                request: "S3",
                status: status.as_u16(),
            })
            .context(step);
        }
        if let Some(http) = current.downcast_ref::<HttpError>() {
            let kind = match http.kind() {
                HttpErrorKind::Connect => "could not connect to S3",
                HttpErrorKind::Timeout => "S3 did not answer in time",
                HttpErrorKind::Request | HttpErrorKind::Interrupted => {
                    "the connection to S3 broke off"
                }
                HttpErrorKind::Decode => "S3 sent an unreadable answer",
                HttpErrorKind::InvalidRequest => "the S3 request could not be made",
                _ => "the S3 request failed",
            };
            return anyhow::Error::new(Fixed::replacing(kind, http)).context(step);
        }
        link = current.source();
    }
    anyhow::Error::new(Fixed::new("the S3 request failed")).context(step)
}
