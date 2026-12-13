mod consent;
mod store;

use std::{collections::BTreeSet, net::Ipv4Addr};

use aide::{
    axum::{
        ApiRouter,
        routing::{get_with, post_with},
    },
    operation::OperationOutput,
    transform::TransformOperation,
};
use axum::{
    Json,
    body::Bytes,
    extract::{DefaultBodyLimit, FromRequest, Request, State},
    http::{HeaderValue, Method, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, NoContent, Response},
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Map, Value};
use url::{Host, Url, form_urlencoded};

use crate::{
    api::{ApiError, Body, Server},
    auth::{RequestSource, public_origin, random_token, rate_limit_for},
};

use super::{MAIL_READ, MCP_ACCESS_OFF};

pub(super) use store::access_credential;

pub(super) const CHATGPT_ORIGIN: &str = "https://chatgpt.com";
pub(super) const CLAUDE_ORIGIN: &str = "https://claude.ai";
pub(super) const ACCESS_PREFIX: &str = "pr_oat_";
const REFRESH_PREFIX: &str = "pr_ort_";
const CODE_PREFIX: &str = "pr_oac_";
const RESOURCE_METADATA_PATH: &str = "/.well-known/oauth-protected-resource/mcp";
pub(super) const READ_SCOPES: &[&str] = &[MAIL_READ, "calendar.read", "contacts.read"];
const SCOPES: &[&str] = &[
    MAIL_READ,
    "calendar.read",
    "contacts.read",
    "mail.write",
    "mail.send",
    "calendar.write",
    "contacts.write",
];

pub(super) fn routes() -> ApiRouter<Server> {
    let discovery = || {
        get_with(authorization_server, |op| {
            server_errors(op)
                .summary("Read OAuth authorization server metadata.")
                .description(
                    "Returns the issuer, endpoints, scopes and PKCE method for OAuth (Open \
                     Authorization) clients of the MCP server. Postroom supports public clients \
                     with S256 PKCE, authorization codes and refresh tokens. This endpoint needs \
                     no sign-in.",
                )
        })
        .options_with(preflight, preflight_docs)
    };
    let metadata = || {
        get_with(protected_resource, |op| {
            server_errors(op)
                .summary("Read OAuth protected resource metadata.")
                .description(
                    "Returns the MCP resource URL, its authorization server and the supported \
                     scopes. Clients send access tokens in the Authorization header. This \
                     endpoint needs no sign-in.",
                )
        })
        .options_with(preflight, preflight_docs)
    };
    let unsupported = || {
        get_with(unsupported_discovery, |op| {
            op.summary("Reject path-specific issuer discovery.")
                .description(
                    "Always returns 404 with error not_found. Clients find the issuer metadata \
                     at the origin, without the /mcp suffix.",
                )
                .response::<404, Json<OAuthProblem>>()
        })
        .options_with(preflight, preflight_docs)
    };
    ApiRouter::new()
        .api_route("/.well-known/oauth-authorization-server", discovery())
        .api_route("/.well-known/oauth-authorization-server/mcp", unsupported())
        .api_route("/.well-known/openid-configuration", discovery())
        .api_route("/.well-known/openid-configuration/mcp", unsupported())
        .api_route("/.well-known/oauth-protected-resource", metadata())
        .api_route(RESOURCE_METADATA_PATH, metadata())
        .api_route(
            "/oauth/register",
            post_with(register, |op| {
                public_errors(op)
                    .summary("Register a public OAuth client.")
                    .description(
                        "Registers an MCP client and returns its client_id with status 201. \
                         Redirect URIs must be the ChatGPT or Claude callbacks or loopback \
                         addresses. Returns 400 with invalid_client_metadata or \
                         invalid_redirect_uri for rejected input, and 429 after 30 registrations \
                         per hour from one source.",
                    )
                    .response::<201, Json<RegisteredClient>>()
                    .response::<429, Json<OAuthProblem>>()
            })
            .options_with(preflight, preflight_docs),
        )
        .api_route(
            "/oauth/token",
            post_with(token, |op| {
                public_errors(form_or_json::<TokenRequest>(op))
                    .summary("Exchange an authorization code or refresh token.")
                    .description(
                        "Exchanges an authorization code with its PKCE verifier, or a refresh \
                         token, for a one-hour access token and a new 30-day refresh token. Each \
                         refresh replaces the old refresh token. Accepts JSON or form parameters. \
                         Returns 400 with an OAuth error code for invalid input, 403 \
                         access_denied when MCP access is off, and 429 after 100 requests per \
                         minute.",
                    )
                    .response::<403, Json<OAuthProblem>>()
                    .response::<429, Json<OAuthProblem>>()
            })
            .options_with(preflight, preflight_docs),
        )
        .api_route(
            "/oauth/revoke",
            post_with(revoke, |op| {
                public_errors(form_or_json::<RevokeRequest>(op))
                    .summary("Revoke an OAuth token.")
                    .description(
                        "Deletes the grant that holds the access or refresh token, if one \
                         matches, and records the revocation in the audit log. Accepts JSON or \
                         form parameters. Returns 200 with an empty object, also for unknown \
                         tokens.",
                    )
            })
            .options_with(preflight, preflight_docs),
        )
        .layer(middleware::from_fn(oauth_cors))
        .merge(consent::routes())
        .merge(store::settings_routes())
        .layer(DefaultBodyLimit::max(24 * 1024))
}

// Public OAuth endpoints use the protocol's error envelope. Consent uses the app's ApiError.
impl OperationOutput for OAuthError {
    type Inner = OAuthProblem;
}

fn server_errors(op: TransformOperation<'_>) -> TransformOperation<'_> {
    op.response::<500, Json<OAuthProblem>>()
}

fn public_errors(op: TransformOperation<'_>) -> TransformOperation<'_> {
    server_errors(op)
        .response::<400, Json<OAuthProblem>>()
        .response::<413, Json<OAuthProblem>>()
        .response::<415, Json<OAuthProblem>>()
}

/// Token exchange, revocation and approval accept JSON or form parameters.
fn form_or_json<T: JsonSchema>(op: TransformOperation<'_>) -> TransformOperation<'_> {
    let mut op = op.input::<Body<T>>();
    let body = op
        .inner_mut()
        .request_body
        .as_mut()
        .and_then(|b| b.as_item_mut())
        .expect("JSON body");
    body.content.insert(
        "application/x-www-form-urlencoded".into(),
        body.content["application/json"].clone(),
    );
    op
}

async fn preflight() -> NoContent {
    NoContent
}

fn preflight_docs(op: TransformOperation<'_>) -> TransformOperation<'_> {
    op.summary("Answer a CORS preflight request.").description(
        "Returns 204 with no body. For the ChatGPT and Claude origins, the response allows the \
         endpoint's method and the Content-Type and MCP-Protocol-Version headers.",
    )
}

// A path-specific issuer does not exist. Clients should discover the origin issuer.
async fn unsupported_discovery() -> OAuthError {
    OAuthError::new(StatusCode::NOT_FOUND, "not_found", None)
}

pub(super) fn resource(issuer: &str) -> String {
    format!("{issuer}/mcp")
}

pub(super) fn resource_metadata(issuer: &str) -> String {
    format!("{issuer}{RESOURCE_METADATA_PATH}")
}

fn normalize_scopes<'a>(scopes: impl IntoIterator<Item = &'a str>) -> Option<String> {
    let scopes: BTreeSet<_> = scopes.into_iter().collect();
    (!scopes.is_empty() && scopes.iter().all(|scope| SCOPES.contains(scope)))
        .then(|| scopes.into_iter().collect::<Vec<_>>().join(" "))
}

fn scopes_are_subset(requested: &str, granted: &str) -> bool {
    requested
        .split_whitespace()
        .all(|scope| granted.split_whitespace().any(|allowed| allowed == scope))
}

pub(super) fn valid_secret(token: &str, prefix: &str) -> bool {
    token.strip_prefix(prefix).is_some_and(|secret| {
        secret.len() == 43
            && secret
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    })
}

/// OAuth error response.
#[derive(Serialize, JsonSchema)]
struct OAuthProblem {
    /// OAuth error code, such as `invalid_request`, `invalid_grant` or `access_denied`.
    error: &'static str,
    /// Human-readable explanation, when available.
    #[serde(skip_serializing_if = "Option::is_none")]
    error_description: Option<String>,
}

struct OAuthError(StatusCode, OAuthProblem);

impl OAuthError {
    fn new(status: StatusCode, error: &'static str, description: Option<String>) -> Self {
        Self(
            status,
            OAuthProblem {
                error,
                error_description: description,
            },
        )
    }

    fn bad(error: &'static str) -> Self {
        Self::new(StatusCode::BAD_REQUEST, error, None)
    }

    fn mcp_disabled() -> Self {
        Self::new(
            StatusCode::FORBIDDEN,
            "access_denied",
            Some(MCP_ACCESS_OFF.into()),
        )
    }

    fn internal(error: impl std::fmt::Display + 'static) -> Self {
        Self::from(ApiError::internal(error))
    }
}

impl From<ApiError> for OAuthError {
    fn from(error: ApiError) -> Self {
        let code = match error.0 {
            StatusCode::TOO_MANY_REQUESTS => "slow_down",
            status if status.is_server_error() => "server_error",
            _ => "invalid_request",
        };
        Self::new(error.0, code, Some(error.1))
    }
}

impl IntoResponse for OAuthError {
    fn into_response(self) -> Response {
        (self.0, Json(self.1)).into_response()
    }
}

async fn oauth_cors(request: Request, next: Next) -> Response {
    let mut origins = request.headers().get_all(header::ORIGIN).iter();
    let origin = origins.next().cloned().filter(|origin| {
        origins.next().is_none() && matches!(origin.to_str(), Ok(CHATGPT_ORIGIN | CLAUDE_ORIGIN))
    });
    let path = request.uri().path();
    let discovery = path.starts_with("/.well-known/");
    let preflight = request.method() == Method::OPTIONS;
    let token_endpoint = path == "/oauth/token";
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    headers.append(header::VARY, HeaderValue::from_static("Origin"));
    if token_endpoint {
        headers.insert(header::PRAGMA, HeaderValue::from_static("no-cache"));
    }
    if let Some(origin) = origin {
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin);
        if preflight {
            headers.insert(
                header::ACCESS_CONTROL_ALLOW_METHODS,
                HeaderValue::from_static(if discovery { "GET" } else { "POST" }),
            );
            headers.insert(
                header::ACCESS_CONTROL_ALLOW_HEADERS,
                HeaderValue::from_static("Content-Type, MCP-Protocol-Version"),
            );
        }
    }
    response
}

/// OAuth discovery metadata for Postroom's public PKCE clients.
#[derive(Serialize, JsonSchema)]
struct AuthorizationMetadata {
    /// Issuer identifier: Postroom's public origin.
    issuer: &'static str,
    /// URL that starts authorization in the browser.
    authorization_endpoint: String,
    /// URL that exchanges codes and refresh tokens.
    token_endpoint: String,
    /// URL for dynamic client registration.
    registration_endpoint: String,
    /// URL that revokes tokens.
    revocation_endpoint: String,
    /// Supported response types: only `code`.
    response_types_supported: [ResponseType; 1],
    /// Supported response modes: only `query`.
    response_modes_supported: [&'static str; 1],
    /// Supported grant types.
    grant_types_supported: [GrantType; 2],
    /// Supported client authentication: only `none`, for public clients.
    token_endpoint_auth_methods_supported: [ClientAuth; 1],
    /// Supported PKCE methods: only `S256`.
    code_challenge_methods_supported: [&'static str; 1],
    /// Scopes a client can request.
    scopes_supported: &'static [&'static str],
    /// Always true: the authorization response includes the iss parameter.
    authorization_response_iss_parameter_supported: bool,
}

async fn authorization_server() -> Result<Json<AuthorizationMetadata>, OAuthError> {
    let issuer = public_origin().map_err(OAuthError::internal)?;
    Ok(Json(AuthorizationMetadata {
        issuer,
        authorization_endpoint: format!("{issuer}/oauth/authorize"),
        token_endpoint: format!("{issuer}/oauth/token"),
        registration_endpoint: format!("{issuer}/oauth/register"),
        revocation_endpoint: format!("{issuer}/oauth/revoke"),
        response_types_supported: [ResponseType::Code],
        response_modes_supported: ["query"],
        grant_types_supported: GRANT_TYPES,
        token_endpoint_auth_methods_supported: [ClientAuth::None],
        code_challenge_methods_supported: ["S256"],
        scopes_supported: SCOPES,
        authorization_response_iss_parameter_supported: true,
    }))
}

/// OAuth protected resource metadata for the MCP endpoint.
#[derive(Serialize, JsonSchema)]
struct ResourceMetadata {
    /// The issuer's `/mcp` URL.
    resource: String,
    /// Always `Postroom`.
    resource_name: &'static str,
    /// The issuer that grants access tokens for this resource.
    authorization_servers: [&'static str; 1],
    /// Scopes a client can request.
    scopes_supported: &'static [&'static str],
    /// How clients send access tokens: only `header`.
    bearer_methods_supported: [&'static str; 1],
}

async fn protected_resource() -> Result<Json<ResourceMetadata>, OAuthError> {
    let issuer = public_origin().map_err(OAuthError::internal)?;
    Ok(Json(ResourceMetadata {
        resource: resource(issuer),
        resource_name: "Postroom",
        authorization_servers: [issuer],
        scopes_supported: SCOPES,
        bearer_methods_supported: ["header"],
    }))
}

/// OAuth grant type: `authorization_code` exchanges a code for tokens, and `refresh_token`
/// exchanges a refresh token for new tokens.
#[derive(Clone, Copy, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
enum GrantType {
    AuthorizationCode,
    RefreshToken,
}

const GRANT_TYPES: [GrantType; 2] = [GrantType::AuthorizationCode, GrantType::RefreshToken];

/// OAuth response type. Only `code`, the authorization code flow.
#[derive(Clone, Copy, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
enum ResponseType {
    Code,
}

/// OAuth client authentication method at the token endpoint. Only `none`: a public client
/// without a secret, where PKCE protects the code exchange.
#[derive(Clone, Copy, Default, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
enum ClientAuth {
    #[default]
    None,
}

/// Dynamic client registration request.
#[derive(Deserialize, JsonSchema)]
struct RegistrationRequest {
    /// Display name shown during consent.
    #[serde(default = "default_client_name")]
    #[schemars(length(min = 1, max = 100))]
    client_name: String,
    /// Exact callbacks for ChatGPT, Claude or a loopback client.
    #[schemars(length(min = 1, max = 5))]
    redirect_uris: Vec<String>,
    /// Client authentication method. Only `none` is supported.
    #[serde(default)]
    token_endpoint_auth_method: ClientAuth,
    // Validate any advertised client sets; this server registers the same grants for every client.
    /// Requested grant types. Postroom registers both supported grant types for every client.
    #[serde(rename = "grant_types")]
    _grant_types: Option<Vec<GrantType>>,
    /// Requested response types. Only `code` is supported.
    #[serde(rename = "response_types")]
    _response_types: Option<Vec<ResponseType>>,
}

fn default_client_name() -> String {
    "MCP client".into()
}

/// A registered public OAuth client.
#[derive(Serialize, JsonSchema)]
struct RegisteredClient {
    /// Public client identifier for authorization and token requests.
    client_id: String,
    /// Display name shown during consent.
    client_name: String,
    /// Registered callbacks. Authorization requests must use one of them exactly.
    redirect_uris: Vec<String>,
    /// Always `none`.
    token_endpoint_auth_method: ClientAuth,
    /// Grant types the client can use.
    grant_types: [GrantType; 2],
    /// Response types the client can use.
    response_types: [ResponseType; 1],
}

async fn register(
    State(server): State<Server>,
    source: RequestSource,
    body: Result<Body<RegistrationRequest>, ApiError>,
) -> Result<Response, OAuthError> {
    rate_limit_for(&server.store, source, "oauth-register", 30, 3_600_000).await?;
    let Body(input) =
        body.map_err(|error| OAuthError::new(error.0, "invalid_client_metadata", None))?;
    if !(1..=100).contains(&input.client_name.encode_utf16().count())
        || !(1..=5).contains(&input.redirect_uris.len())
    {
        return Err(OAuthError::bad("invalid_client_metadata"));
    }
    if !input.redirect_uris.iter().all(|uri| allowed_redirect(uri)) {
        return Err(OAuthError::new(
            StatusCode::BAD_REQUEST,
            "invalid_redirect_uri",
            Some(
                "Only registered ChatGPT, Claude and loopback redirect addresses are allowed."
                    .into(),
            ),
        ));
    }
    let client = RegisteredClient {
        client_id: random_token().map_err(OAuthError::internal)?,
        client_name: input.client_name,
        redirect_uris: input.redirect_uris,
        token_endpoint_auth_method: input.token_endpoint_auth_method,
        grant_types: GRANT_TYPES,
        response_types: [ResponseType::Code],
    };
    store::insert_client(&server.store.server, &client).await?;
    Ok((StatusCode::CREATED, Json(client)).into_response())
}

fn allowed_redirect(uri: &str) -> bool {
    if uri.len() > 4096
        || uri
            .bytes()
            .any(|byte| byte.is_ascii_control() || matches!(byte, b' ' | b'\\'))
    {
        return false;
    }
    let Ok(url) = Url::parse(uri) else {
        return false;
    };
    if url.fragment().is_some() || !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    if uri.starts_with("http://") && url.scheme() == "http" {
        return match url.host() {
            Some(Host::Domain("localhost")) => true,
            Some(Host::Ipv4(address)) => address == Ipv4Addr::LOCALHOST,
            Some(Host::Ipv6(address)) => address.is_loopback(),
            _ => false,
        };
    }
    matches!(
        uri,
        "https://claude.ai/api/mcp/auth_callback"
            | "https://chatgpt.com/connector_platform_oauth_redirect"
    ) || uri
        .strip_prefix("https://chatgpt.com/connector/oauth/")
        .is_some_and(|id| {
            !id.is_empty()
                && id
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        })
}

/// Token request in JSON or form encoding.
#[derive(Deserialize, JsonSchema)]
struct TokenRequest {
    /// Public client identifier from registration.
    #[serde(default)]
    #[schemars(!default, length(min = 1, max = 256))]
    client_id: String,
    /// `authorization_code` or `refresh_token`.
    grant_type: String,
    #[serde(default, deserialize_with = "resource_parameter")]
    /// The issuer’s `/mcp` URL, when supplied.
    #[schemars(with = "Option<String>")]
    resource: ResourceParameter,
    /// Authorization code from the redirect. Required for `authorization_code`.
    code: Option<String>,
    /// The redirect URI of the authorization request. Required for `authorization_code`.
    redirect_uri: Option<String>,
    /// PKCE verifier, 43 through 128 characters. Required for `authorization_code`.
    code_verifier: Option<String>,
    /// Current refresh token. Required for `refresh_token`.
    refresh_token: Option<String>,
    /// Space-separated subset of the granted scopes for a refresh. Omit to keep all scopes.
    scope: Option<String>,
}

#[derive(Default)]
enum ResourceParameter {
    #[default]
    Missing,
    Url(String),
    Invalid,
}

fn resource_parameter<'de, D: serde::Deserializer<'de>>(
    input: D,
) -> Result<ResourceParameter, D::Error> {
    Ok(match Value::deserialize(input)? {
        Value::String(url) => ResourceParameter::Url(url),
        _ => ResourceParameter::Invalid,
    })
}

/// New OAuth tokens.
#[derive(Serialize, JsonSchema)]
struct TokenResponse {
    /// Bearer credential for MCP requests.
    access_token: String,
    /// Single-use credential rotated on refresh.
    refresh_token: String,
    /// Always `Bearer`.
    token_type: &'static str,
    /// Access token lifetime in seconds.
    expires_in: u32,
    /// Space-separated granted scopes.
    scope: String,
}

async fn token(
    State(server): State<Server>,
    source: RequestSource,
    request: Request,
) -> Result<Json<TokenResponse>, OAuthError> {
    rate_limit_for(&server.store, source, "oauth-token", 100, 60_000).await?;
    let (_, input): (_, TokenRequest) = read_body(request, &server, false).await?;
    let client = &input.client_id;
    if !valid_client_id(client) {
        return Err(OAuthError::bad("invalid_client"));
    }
    let resource = resource(public_origin().map_err(OAuthError::internal)?);
    match &input.resource {
        ResourceParameter::Missing => (),
        ResourceParameter::Url(url) if *url == resource => (),
        _ => return Err(OAuthError::bad("invalid_target")),
    }
    let db = &server.store.server;
    let tokens = match input.grant_type.as_str() {
        "authorization_code" => store::exchange_code(db, client, &resource, &input).await?,
        "refresh_token" => store::refresh(db, client, &resource, &input).await?,
        _ => return Err(OAuthError::bad("unsupported_grant_type")),
    };
    Ok(Json(tokens))
}

fn valid_client_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 256
}

/// Token revocation request in JSON or form encoding.
#[derive(Deserialize, JsonSchema)]
struct RevokeRequest {
    /// Access or refresh token to revoke. Revoking either one deletes the whole grant.
    token: Option<String>,
    /// When supplied, only a grant of this client is revoked.
    client_id: Option<String>,
}

/// Empty revocation result.
#[derive(Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct RevocationResponse {}

async fn revoke(
    State(server): State<Server>,
    request: Request,
) -> Result<Json<RevocationResponse>, OAuthError> {
    let (_, input): (_, RevokeRequest) = read_body(request, &server, false).await?;
    if let Some(token) = input.token {
        store::revoke_token(&server.store.server, &token, input.client_id.as_deref()).await?;
    }
    Ok(Json(RevocationResponse {}))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum BodyType {
    Json,
    Form,
}

fn body_type(request: &Request) -> Option<BodyType> {
    let content_type = request.headers().get(header::CONTENT_TYPE)?.to_str().ok()?;
    match content_type
        .split(';')
        .next()?
        .trim()
        .to_ascii_lowercase()
        .as_str()
    {
        "application/json" => Some(BodyType::Json),
        "application/x-www-form-urlencoded" => Some(BodyType::Form),
        _ => None,
    }
}

async fn read_body<T: DeserializeOwned>(
    request: Request,
    server: &Server,
    allow_scope_list: bool,
) -> Result<(BodyType, T), OAuthError> {
    let invalid = || OAuthError::bad("invalid_request");
    let format = body_type(&request).ok_or_else(|| {
        OAuthError::new(StatusCode::UNSUPPORTED_MEDIA_TYPE, "invalid_request", None)
    })?;
    let bytes = Bytes::from_request(request, server)
        .await
        .map_err(|error| OAuthError::new(error.status(), "invalid_request", None))?;
    let input = match format {
        BodyType::Json => serde_json::from_slice(&bytes).map_err(|_| invalid())?,
        BodyType::Form => {
            let mut fields = Map::new();
            let mut scopes = Vec::new();
            for (key, value) in form_urlencoded::parse(&bytes) {
                if allow_scope_list && key == "grantedScopes" {
                    scopes.push(Value::String(value.into_owned()));
                } else if fields
                    .insert(key.into_owned(), Value::String(value.into_owned()))
                    .is_some()
                {
                    return Err(invalid());
                }
            }
            if allow_scope_list {
                fields.insert("grantedScopes".into(), Value::Array(scopes));
            }
            serde_json::from_value(Value::Object(fields)).map_err(|_| invalid())?
        }
    };
    Ok((format, input))
}
