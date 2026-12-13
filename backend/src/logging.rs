//! What the server's log lines carry. A failure is logged by its category, such as "connection
//! refused" or "AI provider returned HTTP 503", never by an error's text: that text can quote what a
//! provider answered, and so mail, addresses or account details. Each HTTP request has an ID, sent
//! back as `X-Request-Id` and carried by every line logged while it is served. Each job attempt's
//! lines carry the job's ID and kind.

mod failure;

use std::{cell::RefCell, time::Instant};

use axum::{
    Router,
    extract::{MatchedPath, Request},
    http::{HeaderName, HeaderValue, StatusCode},
    middleware::{self, Next},
    response::Response,
};
pub(crate) use failure::{Failure, Fixed, ProviderStatus};
use riverqueue::{Job, JobArgs, WorkContext, WorkError, WorkOutcome, Worker, WorkerTimeout};
use tracing::Instrument;

/// The response header that carries a request's ID.
pub(crate) const REQUEST_ID: HeaderName = HeaderName::from_static("x-request-id");

tokio::task_local! {
    /// The failure of the request being served, for its log line.
    static FAILURE: RefCell<Option<Failure>>;
}

/// Gives each request that `router` serves an ID: its `X-Request-Id` and its log lines carry it.
/// A request that answers with a 5xx status or recorded a failure logs one `Request failed` line
/// with its status and failure category; any other logs `Request served` at debug level.
pub fn request_ids(router: Router) -> Router {
    router.layer(middleware::from_fn(identify))
}

async fn identify(request: Request, next: Next) -> Response {
    let id = new_id();
    // The route's pattern, never the path or query, which can hold search words or tokens.
    let route = request
        .extensions()
        .get::<MatchedPath>()
        .map_or("unmatched", MatchedPath::as_str);
    let span = tracing::info_span!(
        "request",
        request_id = %id,
        method = %request.method(),
        route = %route,
    );
    let started = Instant::now();
    let (mut response, failure) = FAILURE
        .scope(RefCell::new(None), async {
            let response = next.run(request).await;
            (response, FAILURE.with(RefCell::take))
        })
        .instrument(span.clone())
        .await;
    let status = response.status();
    let elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    span.in_scope(|| {
        // A recorded failure logs whatever the status: an MCP tool answers 200 with its error.
        let failed = failure.is_some() || status.is_server_error();
        let failure = failure.as_ref().map(tracing::field::display);
        let code = status.as_u16();
        if status == StatusCode::INTERNAL_SERVER_ERROR {
            tracing::error!(status = code, elapsed_ms, failure, "Request failed");
        } else if failed {
            tracing::warn!(status = code, elapsed_ms, failure, "Request failed");
        } else {
            tracing::debug!(status = code, elapsed_ms, "Request served");
        }
    });
    if let Ok(value) = HeaderValue::from_str(&id) {
        response.headers_mut().insert(REQUEST_ID, value);
    }
    response
}

/// 16 hexadecimal digits from the system's random source.
fn new_id() -> String {
    let bytes = crate::secrets::random_bytes::<8>()
        .unwrap_or_else(|_| uuid::Uuid::new_v4().as_u64_pair().1.to_le_bytes());
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Notes `failure` for the log line of the request being served. Outside a request, logs it at
/// once.
pub(crate) fn record(failure: Failure) {
    let outside = FAILURE
        .try_with(|slot| slot.replace(Some(failure.clone())))
        .is_err();
    if outside {
        tracing::error!(failure = %failure, "Operation failed");
    }
}

/// A River worker whose attempts log with the job's ID, kind and attempt, and whose failures log
/// their category. Every worker is registered in one.
pub(crate) struct Logged<W>(pub W);

impl<A, W> Worker<A> for Logged<W>
where
    A: JobArgs,
    W: Worker<A, Error = anyhow::Error>,
{
    type Error = anyhow::Error;

    fn next_retry(
        &self,
        job: &Job<A>,
        error: &WorkError,
        now: riverqueue::jiff::Timestamp,
    ) -> Option<std::time::Duration> {
        self.0.next_retry(job, error, now)
    }

    fn timeout(&self, job: &Job<A>) -> WorkerTimeout {
        self.0.timeout(job)
    }

    async fn work(&self, context: WorkContext, job: Job<A>) -> anyhow::Result<WorkOutcome> {
        let span = tracing::info_span!(
            "job",
            job_id = job.id(),
            kind = %job.row.kind,
            attempt = job.row.attempt,
        );
        async {
            let started = Instant::now();
            let result = self.0.work(context, job).await;
            if let Err(error) = &result {
                let elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
                tracing::warn!(elapsed_ms, failure = %Failure::of(error), "Job failed");
            }
            result
        }
        .instrument(span)
        .await
    }
}

/// Logs a panic with its location, and its message only when the message is fixed text. A
/// formatted panic message, such as an `unwrap` of an error or a bad string slice, can quote data.
pub fn redact_panics() {
    std::panic::set_hook(Box::new(|info| {
        let location = info
            .location()
            .map(|place| format!("{}:{}", place.file(), place.line()));
        let message = info.payload().downcast_ref::<&'static str>().copied();
        let backtrace = std::backtrace::Backtrace::capture();
        let backtrace = (backtrace.status() == std::backtrace::BacktraceStatus::Captured)
            .then(|| tracing::field::display(backtrace));
        tracing::error!(location, message, backtrace, "Panicked");
    }));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_ids_are_short_random_hex() {
        let (first, second) = (new_id(), new_id());
        assert_eq!(first.len(), 16);
        assert!(first.bytes().all(|byte| byte.is_ascii_hexdigit()));
        assert_ne!(first, second);
        assert!(HeaderValue::from_str(&first).is_ok());
    }
}
