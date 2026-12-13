use schemars::JsonSchema;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use axum::{
    extract::{Extension, Query, State, rejection::QueryRejection},
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    response::Response,
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::Deserialize;

use super::{Resource, binary_response, missing, resource, visible};
use crate::{
    api::{ApiError, Server},
    auth::{Session, live_session_active},
    storage::token_digest,
};

const LIFETIME: Duration = Duration::from_secs(60);
const MAX_PENDING: usize = 512;
const MAX_BYTES: usize = 64 * 1024 * 1024;
const MAX_PER_USER: usize = 16;

struct Ticket {
    user: i64,
    session_id: String,
    message_id: i64,
    expires: Instant,
    html: String,
    image_origins: Vec<String>,
}

#[derive(Default)]
pub(super) struct Frames(Mutex<HashMap<Vec<u8>, Ticket>>);

impl Frames {
    pub(super) fn issue(
        self: &Arc<Self>,
        user: i64,
        session_id: &str,
        message_id: i64,
        html: String,
        image_origins: Vec<String>,
    ) -> Result<String, ApiError> {
        let mut tickets = self
            .0
            .lock()
            .map_err(|_| ApiError::internal("message view tickets are unavailable"))?;
        let now = Instant::now();
        tickets.retain(|_, entry| entry.expires > now);
        let stored_bytes: usize = tickets.values().map(|ticket| ticket.html.len()).sum();
        let user_tickets = tickets
            .values()
            .filter(|ticket| ticket.user == user)
            .count();
        if tickets.len() >= MAX_PENDING
            || user_tickets >= MAX_PER_USER
            || stored_bytes + html.len() > MAX_BYTES
        {
            return Err(ApiError(
                StatusCode::SERVICE_UNAVAILABLE,
                "Too many pending message views. Try again.".into(),
            ));
        }
        let mut bytes = [0; 32];
        getrandom::fill(&mut bytes).map_err(ApiError::internal)?;
        let token = URL_SAFE_NO_PAD.encode(bytes);
        let digest = token_digest(&token);
        tickets.insert(
            digest.clone(),
            Ticket {
                user,
                session_id: session_id.to_owned(),
                message_id,
                expires: now + LIFETIME,
                html,
                image_origins,
            },
        );
        drop(tickets);
        let frames = Arc::downgrade(self);
        tokio::spawn(async move {
            tokio::time::sleep(LIFETIME).await;
            if let Some(frames) = frames.upgrade()
                && let Ok(mut tickets) = frames.0.lock()
            {
                tickets.remove(&digest);
            }
        });
        Ok(format!("/api/messages/{message_id}/frame?t={token}"))
    }

    fn take(&self, token: &str, message: i64, session: Option<&Session>) -> Option<Ticket> {
        if token.len() != 43
            || !token
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
        {
            return None;
        }
        let digest = token_digest(token);
        let mut tickets = self.0.lock().ok()?;
        let ticket = tickets.get(&digest)?;
        if ticket.message_id != message
            || session.is_some_and(|viewer| {
                viewer.id() != ticket.session_id || viewer.user_id() != ticket.user
            })
        {
            return None;
        }
        tickets
            .remove(&digest)
            .filter(|ticket| ticket.expires > Instant::now())
    }
}

/// The frame ticket from a render response.
#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct FrameQuery {
    /// Opaque, single-use token returned by the render endpoint.
    t: String,
}

fn has_session_cookie(headers: &HeaderMap) -> bool {
    headers.get_all(header::COOKIE).iter().any(|value| {
        value.to_str().map_or(true, |cookies| {
            cookies.split(';').any(|value| {
                value
                    .trim()
                    .split_once('=')
                    .is_some_and(|(name, _)| name == crate::auth::COOKIE_NAME)
            })
        })
    })
}

pub(super) fn ambient_image_request(headers: &HeaderMap) -> bool {
    headers
        .get("sec-purpose")
        .or_else(|| headers.get("purpose"))
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.contains("prefetch"))
        || matches!(
            headers.get("sec-fetch-site").and_then(|v| v.to_str().ok()),
            Some("cross-site" | "same-site")
        )
}

/// Redeem a sandboxed HTML mail frame from an active browser session.
pub(super) async fn frame(
    State(server): State<Server>,
    Extension(frames): Extension<Arc<Frames>>,
    path: Resource,
    method: Method,
    headers: HeaderMap,
    aide::NoApi(session): aide::NoApi<Result<Session, ApiError>>,
    query: Result<Query<FrameQuery>, QueryRejection>,
) -> Result<Response, ApiError> {
    let id = resource(path)?;
    let absent = || missing("The message view is unavailable.");
    if method != Method::GET
        || ambient_image_request(&headers)
        || headers
            .get("sec-fetch-dest")
            .is_some_and(|dest| dest != "iframe")
    {
        return Err(absent());
    }
    let viewer = match session {
        Ok(session) => Some(session),
        Err(_) if !has_session_cookie(&headers) => None,
        Err(_) => return Err(absent()),
    };
    let Query(FrameQuery { t }) = query.map_err(|_| absent())?;
    let ticket = frames.take(&t, id, viewer.as_ref()).ok_or_else(absent)?;
    if !live_session_active(&server.store, ticket.user, &ticket.session_id).await? {
        return Err(absent());
    }
    let mailbox = server
        .store
        .mailbox(ticket.user)
        .await
        .map_err(ApiError::internal)?;
    if !visible(&mailbox.db, id).await? {
        return Err(absent());
    }
    let mut response = binary_response(ticket.html, "text/html; charset=utf-8");
    response.headers_mut().insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_str(&super::document::csp(&ticket.image_origins))
            .map_err(ApiError::internal)?,
    );
    response.headers_mut().insert(
        header::X_FRAME_OPTIONS,
        HeaderValue::from_static("SAMEORIGIN"),
    );
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expired_ticket_cannot_deliver_document() {
        let token = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let frames = Frames::default();
        frames.0.lock().unwrap().insert(
            token_digest(token),
            Ticket {
                user: 1,
                session_id: "fixture".into(),
                message_id: 1,
                expires: Instant::now() - Duration::from_secs(1),
                html: "expired fixture".into(),
                image_origins: Vec::new(),
            },
        );
        assert!(frames.take(token, 1, None).is_none());
        assert!(frames.0.lock().unwrap().is_empty());
    }
}
