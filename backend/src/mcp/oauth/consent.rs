use std::fmt::Write as _;

use aide::axum::{
    ApiRouter,
    routing::{get_with, post_with},
};
use axum::response::NoContent;
use axum::{
    Json,
    extract::{Query, Request, State, rejection::QueryRejection},
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    middleware,
    response::{Html, IntoResponse, Redirect, Response},
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use url::{Url, form_urlencoded};

use crate::{
    api::{Actor, ApiError, Problem, Server},
    auth::{Session, current_session, public_origin},
};

use super::{
    BodyType, MCP_ACCESS_OFF, READ_SCOPES, normalize_scopes, read_body, resource,
    scopes_are_subset, store, valid_client_id,
};

const CONSENT_PATH: &str = "/oauth/consent";
const SECURITY_POLICY: &str = "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
const CONTINUE_POLICY: &str = "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'";

pub(super) fn routes() -> ApiRouter<Server> {
    ApiRouter::new()
        .api_route(
            "/oauth/authorize",
            get_with(authorize, |op| {
                op.summary("Start OAuth authorization.")
                    .description(
                        "Checks the client, redirect URI, PKCE challenge, scopes and resource, \
                         then redirects with 302 to the consent page. Without scope, the client \
                         requests the read scopes. Returns 400 for an invalid request or an \
                         unknown client or redirect URI.",
                    )
                    .response_with::<302, NoContent, _>(|res| {
                        res.description("Continue to the consent page.")
                    })
            }),
        )
        .api_route(
            CONSENT_PATH,
            get_with(consent_page, |op| {
                op.id("getOauthConsentPage")
                    .summary("Show the OAuth consent page.")
                    .description(
                        "Returns an HTML page with a sign-in form, the permission choices, or a \
                         notice that MCP access is off. A session without a proof of identity \
                         from the last ten minutes gets a form that confirms the user with \
                         `POST /api/account/verify` first. Returns 400 for an invalid \
                         authorization request.",
                    )
                    .response::<200, Html<String>>()
            }),
        )
        .api_route(
            "/oauth/consent/sign-in.js",
            get_with(sign_in_script, |op| {
                op.summary("Read the consent page sign-in script.")
                    .description(
                        "Returns the JavaScript that signs the user in on the consent page.",
                    )
                    .response_with::<200, String, _>(|mut res| {
                        let content = &mut res.inner().content;
                        content.clear();
                        content.insert("text/javascript".into(), Default::default());
                        res.description("Sign-in script for the consent page.")
                    })
            }),
        )
        .api_route(
            "/api/oauth/consent",
            get_with(consent, |op| {
                op.summary("Read an OAuth consent request.").description(
                    "Checks the authorization request in the query. Returns the client name, \
                     redirect URI, requested scopes and whether MCP access is on for the \
                     signed-in user. Returns 400 for an invalid request or an unknown client or \
                     redirect URI.",
                )
            }),
        )
        .api_route(
            "/api/oauth/approve",
            post_with(approve, |op| {
                let mut op = super::form_or_json::<ApprovalRequest>(op)
                    .summary("Approve an OAuth authorization request.")
                    .description(
                        "Issues a two-minute authorization code for the granted scopes and \
                         returns the client redirect URL with code, iss and state. \
                         grantedScopes must be a nonempty subset of the requested scopes. \
                         Approval needs a proof of identity from the last ten minutes \
                         (`POST /api/account/verify`); signing in on the consent page counts. \
                         A form post returns an HTML page instead of JSON. Returns 400 for \
                         invalid input, 403 with the code `verification-required` without a \
                         recent proof, and 403 when MCP access is off.",
                    )
                    .response::<200, Json<Approval>>()
                    .response::<413, Json<Problem>>()
                    .response::<415, Json<Problem>>();
                // Browser form submissions return a continuation or error page.
                if let Some(responses) = &mut op.inner_mut().responses {
                    for status in [200, 400, 403] {
                        if let Some(response) = responses
                            .responses
                            .get_mut(&aide::openapi::StatusCode::Code(status))
                            .and_then(|r| r.as_item_mut())
                        {
                            response.content.insert(
                                "text/html".into(),
                                aide::openapi::MediaType {
                                    schema: Some(aide::openapi::SchemaObject {
                                        json_schema: schemars::schema_for!(String),
                                        example: None,
                                        external_docs: None,
                                    }),
                                    ..Default::default()
                                },
                            );
                        }
                    }
                }
                op
            }),
        )
        .layer(middleware::map_response(
            |mut response: Response| async move {
                let headers = response.headers_mut();
                headers
                    .entry(header::REFERRER_POLICY)
                    .or_insert(HeaderValue::from_static("no-referrer"));
                headers.insert(
                    header::X_CONTENT_TYPE_OPTIONS,
                    HeaderValue::from_static("nosniff"),
                );
                response
            },
        ))
}

/// OAuth authorization request parameters.
#[derive(Deserialize, JsonSchema)]
struct AuthorizationRequest {
    /// Public client identifier from registration.
    #[schemars(length(min = 1, max = 256))]
    client_id: String,
    /// Exact registered callback.
    redirect_uri: String,
    /// Must be `code`.
    #[schemars(example = &"code")]
    response_type: String,
    /// URL-safe S256 PKCE challenge without padding.
    #[schemars(extend("pattern" = "^[A-Za-z0-9_-]{43}$"))]
    code_challenge: String,
    /// Must be `S256`.
    #[schemars(example = &"S256")]
    code_challenge_method: String,
    /// Opaque client value, returned unchanged in the redirect.
    #[schemars(length(max = 2048))]
    state: Option<String>,
    /// Space-separated scopes to request. Defaults to the mail, calendar and contacts read scopes.
    scope: Option<String>,
    /// The issuer's `/mcp` URL, when supplied.
    resource: Option<String>,
}

impl AuthorizationRequest {
    fn fields(&self) -> impl Iterator<Item = (&'static str, &str)> {
        [
            ("client_id", Some(self.client_id.as_str())),
            ("redirect_uri", Some(self.redirect_uri.as_str())),
            ("response_type", Some(self.response_type.as_str())),
            ("code_challenge", Some(self.code_challenge.as_str())),
            (
                "code_challenge_method",
                Some(self.code_challenge_method.as_str()),
            ),
            ("state", self.state.as_deref()),
            ("scope", self.scope.as_deref()),
            ("resource", self.resource.as_deref()),
        ]
        .into_iter()
        .filter_map(|(name, value)| value.map(|value| (name, value)))
    }

    fn consent_location(&self) -> String {
        let query = form_urlencoded::Serializer::new(String::new())
            .extend_pairs(self.fields())
            .finish();
        format!("{CONSENT_PATH}?{query}")
    }
}

struct ValidatedRequest {
    input: AuthorizationRequest,
    client_name: String,
    scopes: String,
    resource: String,
    issuer: &'static str,
}

async fn validate(
    server: &Server,
    input: AuthorizationRequest,
) -> Result<ValidatedRequest, ApiError> {
    if input.response_type != "code"
        || input.code_challenge_method != "S256"
        || !valid_client_id(&input.client_id)
        || input.code_challenge.len() != 43
        || !input
            .code_challenge
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        || input
            .state
            .as_ref()
            .is_some_and(|state| state.encode_utf16().count() > 2048)
    {
        return Err(bad_request(
            "Invalid OAuth authorization request. S256 PKCE is required.",
        ));
    }
    let issuer = public_origin().map_err(ApiError::internal)?;
    let resource = resource(issuer);
    if input
        .resource
        .as_ref()
        .is_some_and(|value| *value != resource)
    {
        return Err(bad_request("Invalid resource."));
    }
    let scopes = match &input.scope {
        Some(value) => normalize_scopes(value.split_whitespace())
            .ok_or_else(|| bad_request("Request at least one supported permission."))?,
        None => {
            normalize_scopes(READ_SCOPES.iter().copied()).expect("default scopes are supported")
        }
    };
    let client_name =
        store::client_name(&server.store.server, &input.client_id, &input.redirect_uri)
            .await?
            .ok_or_else(|| bad_request("Unknown OAuth client or redirect URI."))?;
    Ok(ValidatedRequest {
        input,
        client_name,
        scopes,
        resource,
        issuer,
    })
}

fn bad_request(message: &str) -> ApiError {
    ApiError(StatusCode::BAD_REQUEST, message.into())
}

fn query(
    input: Result<Query<AuthorizationRequest>, QueryRejection>,
) -> Result<AuthorizationRequest, ApiError> {
    input
        .map(|Query(value)| value)
        .map_err(|_| bad_request("Invalid OAuth authorization request. S256 PKCE is required."))
}

async fn authorize(
    State(server): State<Server>,
    input: Result<Query<AuthorizationRequest>, QueryRejection>,
) -> Result<Response, ApiError> {
    let validated = validate(&server, query(input)?).await?;
    Ok((
        StatusCode::FOUND,
        Redirect::to(&validated.input.consent_location()),
    )
        .into_response())
}

/// What an OAuth client asks the signed-in user to approve.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct Consent {
    /// Registered client name.
    client_name: String,
    /// Callback that receives the authorization code.
    redirect_uri: String,
    /// Requested scopes.
    scopes: Vec<String>,
    /// Whether MCP access is on. Approval fails while it is off.
    mcp_enabled: bool,
}

async fn consent(
    Actor(user): Actor,
    State(server): State<Server>,
    input: Result<Query<AuthorizationRequest>, QueryRejection>,
) -> Result<Json<Consent>, ApiError> {
    let validated = validate(&server, query(input)?).await?;
    Ok(Json(Consent {
        client_name: validated.client_name,
        redirect_uri: validated.input.redirect_uri,
        scopes: validated
            .scopes
            .split_whitespace()
            .map(str::to_owned)
            .collect(),
        mcp_enabled: enabled(&server, user).await?,
    }))
}

async fn enabled(server: &Server, user: i64) -> Result<bool, ApiError> {
    let mut db = server
        .store
        .server
        .acquire()
        .await
        .map_err(ApiError::internal)?;
    store::mcp_enabled(&mut db, user).await
}

/// Granted scopes as a list or one scope.
#[derive(Deserialize, JsonSchema)]
#[serde(untagged)]
enum SelectedScopes {
    /// Several scopes.
    Multiple(Vec<String>),
    /// One scope.
    Single(String),
}

impl SelectedScopes {
    fn normalized(&self) -> Option<String> {
        match self {
            Self::Multiple(scopes) => normalize_scopes(scopes.iter().map(String::as_str)),
            Self::Single(scope) => normalize_scopes([scope.as_str()]),
        }
    }
}

/// The authorization request and the scopes the user grants.
#[derive(Deserialize, JsonSchema)]
struct ApprovalRequest {
    #[serde(flatten)]
    authorization: AuthorizationRequest,
    /// Nonempty subset of the requested permissions.
    #[serde(rename = "grantedScopes")]
    granted_scopes: Option<SelectedScopes>,
}

/// Approved authorization.
#[derive(Serialize, JsonSchema)]
struct Approval {
    /// Client callback URL with code, iss and state query parameters.
    redirect: String,
}

async fn approve(
    session: Session,
    State(server): State<Server>,
    request: Request,
) -> Result<Response, ApiError> {
    let (format, input): (_, ApprovalRequest) = read_body(request, &server, true)
        .await
        .map_err(|error| ApiError(error.0, "Invalid OAuth approval request.".into()))?;
    let back = input.authorization.consent_location();
    let redirect = approve_request(&server, &session, input).await;
    if format == BodyType::Form {
        return match redirect {
            Ok(redirect) => Ok(continue_page(&redirect)),
            Err(error) if !error.0.is_server_error() => Ok(html_page(
                error.0,
                "Could not connect",
                "",
                &format!(
                    "<h1>Could not connect</h1><p>{}</p><p><a href=\"{}\">Back to the permissions</a></p>",
                    escape(&error.1),
                    escape(&back)
                ),
                CONTINUE_POLICY,
            )),
            Err(error) => Err(error),
        };
    }
    Ok(Json(Approval {
        redirect: redirect?,
    })
    .into_response())
}

async fn approve_request(
    server: &Server,
    session: &Session,
    input: ApprovalRequest,
) -> Result<String, ApiError> {
    let validated = validate(server, input.authorization).await?;
    let selected = input
        .granted_scopes
        .as_ref()
        .and_then(SelectedScopes::normalized)
        .ok_or_else(|| bad_request("Select at least one valid permission."))?;
    if !scopes_are_subset(&selected, &validated.scopes) {
        return Err(bad_request(
            "Cannot grant permissions the client did not request.",
        ));
    }
    // Connecting an app hands it access to the account.
    session.require_recent_proof()?;
    let input = &validated.input;
    let mut redirect = Url::parse(&input.redirect_uri).map_err(ApiError::internal)?;
    let code = store::issue_code(
        &server.store.server,
        session,
        store::NewCode {
            client: &input.client_id,
            redirect: &input.redirect_uri,
            challenge: &input.code_challenge,
            resource: &validated.resource,
            scopes: &selected,
        },
    )
    .await?;
    // Replace reserved response fields and preserve unrelated redirect query parameters.
    let params: Vec<_> = redirect
        .query_pairs()
        .filter(|(name, _)| {
            !matches!(
                name.as_ref(),
                "code" | "iss" | "state" | "error" | "error_description" | "error_uri"
            )
        })
        .map(|(name, value)| (name.into_owned(), value.into_owned()))
        .collect();
    {
        let mut query = redirect.query_pairs_mut();
        query
            .clear()
            .extend_pairs(params)
            .append_pair("code", &code)
            .append_pair("iss", validated.issuer);
        if let Some(state) = &input.state {
            query.append_pair("state", state);
        }
    }
    Ok(redirect.into())
}

async fn consent_page(
    State(server): State<Server>,
    headers: HeaderMap,
    input: Result<Query<AuthorizationRequest>, QueryRejection>,
) -> Result<Response, ApiError> {
    let validated = validate(&server, query(input)?).await?;
    let session = current_session(&server.store, &headers, &Method::GET).await?;
    let body = match session {
        None => SIGN_IN_FORM.into(),
        Some(session) if !enabled(&server, session.user_id()).await? => {
            format!("<h1>MCP access is off</h1><p>{MCP_ACCESS_OFF}</p>")
        }
        // Approval needs a recent proof of identity; a session from earlier confirms first.
        Some(session) if !session.recently_verified() => {
            verify_form(two_step(&server, session.user_id()).await?)
        }
        Some(_) => approval_form(&validated),
    };
    let mut response = html_page(
        StatusCode::OK,
        "Connect to Postroom",
        "",
        &body,
        SECURITY_POLICY,
    );
    // Same-origin form posts carry Origin, while external links receive no referrer.
    response.headers_mut().insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("same-origin"),
    );
    Ok(response)
}

const SIGN_IN_FORM: &str = r#"<h1>Sign in to Postroom</h1>
<form id="sign-in" method="post" action="/api/auth/login">
  <label>Email <input id="email" type="email" autocomplete="username" required></label>
  <label>Password <input id="password" type="password" autocomplete="current-password" required></label>
  <button type="submit">Sign in</button>
</form>
<form id="second-factor" method="post" action="/api/auth/second-factor" hidden>
  <label>Verification or recovery code <input id="verification" autocomplete="one-time-code" required></label>
  <button type="submit">Verify</button>
</form>
<p id="status" role="alert"></p><noscript>Enable JavaScript to sign in.</noscript>
<script src="/oauth/consent/sign-in.js" defer></script>"#;

/// Asks a signed-in user to confirm who they are before the permission choices.
fn verify_form(two_step: bool) -> String {
    let (what, code) = if two_step {
        (
            "your password and a code from your authenticator app",
            "\n  <label>Authenticator or recovery code <input id=\"verify-code\" autocomplete=\"one-time-code\" required></label>",
        )
    } else {
        ("your password", "")
    };
    format!(
        r#"<h1>Confirm it's you</h1>
<p>Enter {what} before you connect an app.</p>
<form id="verify" method="post" action="/api/account/verify">
  <label>Password <input id="verify-password" type="password" autocomplete="current-password" required></label>{code}
  <button type="submit">Confirm</button>
</form>
<p id="status" role="alert"></p><noscript>Enable JavaScript to continue.</noscript>
<script src="/oauth/consent/sign-in.js" defer></script>"#
    )
}

/// Whether the user has two-step sign-in on, so confirming needs a code too.
async fn two_step(server: &Server, user: i64) -> Result<bool, ApiError> {
    sqlx::query_scalar("SELECT totp_enabled_at IS NOT NULL FROM users WHERE id = ?")
        .bind(user)
        .fetch_one(&server.store.server)
        .await
        .map_err(ApiError::internal)
}

async fn sign_in_script() -> Response {
    (
        [(header::CONTENT_TYPE, "text/javascript; charset=utf-8")],
        include_str!("sign-in.js"),
    )
        .into_response()
}

fn approval_form(request: &ValidatedRequest) -> String {
    let mut body = format!(
        "<h1>Connect {}?</h1><p>Choose the permissions to grant.</p><form method=\"post\" action=\"/api/oauth/approve\">",
        escape(&request.client_name),
    );
    for (name, value) in request.input.fields() {
        let _ = write!(
            body,
            "<input type=\"hidden\" name=\"{name}\" value=\"{}\">",
            escape(value)
        );
    }
    body.push_str("<fieldset><legend>Permissions</legend>");
    for scope in request.scopes.split_whitespace() {
        let (label, checked) = match scope {
            "mail.read" => ("Read mail", " checked"),
            "calendar.read" => ("Read calendars and events", " checked"),
            "contacts.read" => ("Read contacts", " checked"),
            "mail.write" => ("Change mail, folders and drafts", ""),
            "mail.send" => ("Send email as you", ""),
            "calendar.write" => ("Change calendars, events and tasks", ""),
            "contacts.write" => ("Change contacts and address books", ""),
            _ => continue,
        };
        let _ = write!(
            body,
            "<label><input type=\"checkbox\" name=\"grantedScopes\" value=\"{scope}\"{checked}> {label}</label>"
        );
    }
    let _ = write!(
        body,
        "</fieldset><p>This server offers tools to read and change mail, calendars and contacts, and to send email. Each permission enables only the tools that need it.</p><p>Return address <code>{}</code></p><button type=\"submit\">Allow selected access</button> <a href=\"/\">Cancel</a></form>",
        escape(&request.input.redirect_uri),
    );
    body
}

fn continue_page(redirect: &str) -> Response {
    let target = escape(redirect);
    html_page(
        StatusCode::OK,
        "Returning to your MCP client",
        &format!("<meta http-equiv=\"refresh\" content=\"0;url={target}\">"),
        &format!(
            "<h1>Access granted</h1><p><a href=\"{target}\">Continue to your MCP client</a></p>"
        ),
        CONTINUE_POLICY,
    )
}

fn html_page(
    status: StatusCode,
    title: &str,
    head: &str,
    body: &str,
    csp: &'static str,
) -> Response {
    (status, [(header::CONTENT_SECURITY_POLICY, csp)], Html(format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">{head}<title>{}</title><style>body{{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:10vh auto;padding:0 16px;color-scheme:light dark}}label{{display:block;margin-bottom:.6em}}code{{overflow-wrap:anywhere}}button{{margin-top:.5em}}</style></head><body><main>{body}</main></body></html>",
        escape(title),
    ))).into_response()
}

fn escape(value: &str) -> String {
    let mut escaped = String::new();
    for character in value.chars() {
        match character {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            '\'' => escaped.push_str("&#39;"),
            '\r' => escaped.push_str("&#13;"),
            '\n' => escaped.push_str("&#10;"),
            _ => escaped.push(character),
        }
    }
    escaped
}
