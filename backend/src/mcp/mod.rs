//! `/api/mcp/access` controls access, `/api/mcp/token` manages a personal token,
//! and `/api/mcp/grants` lists connected apps.
//! Each user can hold one personal token for read access and explicitly chosen write scopes.
//!
//! `POST /mcp` and compatible `POST /` requests use stateless Streamable HTTP with JSON replies.
//! Clients send a personal token or OAuth access token in `Authorization: Bearer …`.
//! Tool discovery and execution check the credential's scope. OAuth grants can carry separate
//! permissions for mail actions, reviewed sends, calendars and contacts.

mod oauth;
mod settings;
mod tools;
mod transport;

use crate::api::Server;
use aide::axum::ApiRouter;

pub fn routes() -> ApiRouter<Server> {
    settings::routes()
        .merge(oauth::routes())
        .merge(transport::routes())
}

const MAIL_READ: &str = "mail.read";
const TOKEN_PREFIX: &str = "pr_mcp_";
const MCP_ACCESS_OFF: &str = "MCP access is off. Turn it on in Postroom to reconnect.";
