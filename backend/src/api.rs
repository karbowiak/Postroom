//! The HTTP API: shared state, errors, the session extractor, JSON bodies and the OpenAPI
//! document. Handlers are plain axum handlers; aide reads the spec from their signatures. Each
//! route adds a summary and a description, and `tag_operations` groups it by its path.

use std::sync::Arc;

use aide::{
    axum::{
        ApiRouter,
        routing::{ApiMethodDocs, get_with},
    },
    generate::GenContext,
    openapi::{
        ApiKeyLocation, OpenApi, Operation, Response as ApiResponse, SecurityScheme,
        StatusCode as ApiStatus, Tag,
    },
    operation::{OperationInput, OperationOutput},
    transform::{TransformOpenApi, TransformOperation},
};
use axum::{
    Extension, Json, Router,
    extract::{FromRequest, FromRequestParts, Request},
    http::{StatusCode, header, request::Parts},
    response::{Html, IntoResponse, Redirect, Response},
};
use indexmap::IndexMap;
use riverqueue::Client;
use schemars::JsonSchema;
use serde::{Serialize, de::DeserializeOwned};

use crate::storage::Store;

/// When this server process started, in Unix seconds (forced at `serve`).
pub(crate) static STARTED_AT: std::sync::LazyLock<i64> =
    std::sync::LazyLock::new(|| jiff::Timestamp::now().as_second());

#[derive(Clone)]
pub struct Server {
    pub store: Store,
    pub queue: Client,
}

/// An error answer.
#[derive(Serialize, JsonSchema)]
pub(crate) struct Problem {
    /// What went wrong, written for the person using the app.
    message: String,
    /// What a client can do about it, for the errors that a client handles itself. Omitted for
    /// other errors.
    #[serde(skip_serializing_if = "Option::is_none")]
    code: Option<ProblemCode>,
}

/// An error that a client handles itself. `verification-required` (403): the session must
/// confirm who the user is with `POST /api/account/verify` or `POST /api/account/verify/passkey`,
/// then send the request again.
#[derive(Clone, Copy, Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum ProblemCode {
    VerificationRequired,
}

/// The message of `ApiError::verification_required`. With 403, it marks the answer's code.
const VERIFICATION_REQUIRED: &str = "Confirm it's you to make this change.";

pub(crate) struct ApiError(pub StatusCode, pub String);

impl ApiError {
    /// A failure the user cannot act on. Neither the answer nor the log shows `error`'s text, which
    /// can quote a provider's reply or stored data: the request's log line gets its category.
    pub(crate) fn internal(error: impl std::fmt::Display + 'static) -> Self {
        crate::logging::record(crate::logging::Failure::of_value(&error));
        Self(
            StatusCode::INTERNAL_SERVER_ERROR,
            "The request could not be completed.".into(),
        )
    }

    /// A provider's failure. The answer tells the signed-in user what the provider said about their
    /// own account; the request's log line gets only its category.
    pub(crate) fn provider(error: anyhow::Error) -> Self {
        crate::logging::record(crate::logging::Failure::of(&error));
        Self(StatusCode::BAD_GATEWAY, error.to_string())
    }

    pub(crate) fn bad(message: impl Into<String>) -> Self {
        Self(StatusCode::BAD_REQUEST, message.into())
    }

    pub(crate) fn not_found(message: impl Into<String>) -> Self {
        Self(StatusCode::NOT_FOUND, message.into())
    }

    pub(crate) fn conflict(message: impl Into<String>) -> Self {
        Self(StatusCode::CONFLICT, message.into())
    }

    /// A sensitive change without a recent proof of the user's identity: 403 with the code
    /// `verification-required`.
    pub(crate) fn verification_required() -> Self {
        Self(StatusCode::FORBIDDEN, VERIFICATION_REQUIRED.into())
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let code = (self.0 == StatusCode::FORBIDDEN && self.1 == VERIFICATION_REQUIRED)
            .then_some(ProblemCode::VerificationRequired);
        let problem = Problem {
            message: self.1,
            code,
        };
        let mut response = (self.0, Json(problem)).into_response();
        if self.0 == StatusCode::UNAUTHORIZED {
            response.headers_mut().insert(
                header::WWW_AUTHENTICATE,
                header::HeaderValue::from_static("Bearer"),
            );
        }
        response
    }
}

/// A `Problem` response with `description`, for the documented error answers.
fn problem(
    ctx: &mut GenContext,
    operation: &mut Operation,
    description: &str,
) -> Option<ApiResponse> {
    Json::<Problem>::operation_response(ctx, operation).map(|response| ApiResponse {
        description: description.into(),
        ..response
    })
}

impl OperationOutput for ApiError {
    type Inner = Problem;

    fn operation_response(ctx: &mut GenContext, operation: &mut Operation) -> Option<ApiResponse> {
        problem(ctx, operation, "The request could not be completed.")
    }

    // Every handler that can fail documents the same problem answers, declared once here.
    fn inferred_responses(
        ctx: &mut GenContext,
        operation: &mut Operation,
    ) -> Vec<(Option<ApiStatus>, ApiResponse)> {
        [
            (400, "The request is invalid."),
            (403, "The request is not allowed."),
            (404, "The resource does not exist."),
            (409, "The request conflicts with the current state."),
            (429, "Too many requests. Try again later."),
            (500, "The server could not complete the request."),
        ]
        .into_iter()
        .filter_map(|(code, description)| {
            Some((
                Some(ApiStatus::Code(code)),
                problem(ctx, operation, description)?,
            ))
        })
        .collect()
    }
}

/// The signed-in user, from the session cookie.
pub(crate) struct Actor(pub i64);

impl FromRequestParts<Server> for Actor {
    type Rejection = ApiError;
    async fn from_request_parts(
        parts: &mut Parts,
        state: &Server,
    ) -> Result<Self, Self::Rejection> {
        crate::auth::identify(&state.store, &parts.headers, &parts.method)
            .await?
            .map(Self)
            .ok_or_else(|| ApiError(StatusCode::UNAUTHORIZED, "Sign in to continue.".into()))
    }
}

impl OperationInput for Actor {
    fn operation_input(_: &mut GenContext, operation: &mut Operation) {
        operation
            .security
            .push(IndexMap::from_iter([(SESSION.to_owned(), Vec::new())]));
    }

    fn inferred_early_responses(
        ctx: &mut GenContext,
        operation: &mut Operation,
    ) -> Vec<(Option<ApiStatus>, ApiResponse)> {
        problem(ctx, operation, "Sign in first.")
            .map(|response| vec![(Some(ApiStatus::Code(401)), response)])
            .unwrap_or_default()
    }
}

const SESSION: &str = "session";

/// A JSON request body. A body that is not valid JSON for `T` answers with a `Problem`, like every
/// other error, instead of axum's plain-text rejection.
pub(crate) struct Body<T>(pub T);

impl<S, T> FromRequest<S> for Body<T>
where
    S: Send + Sync,
    T: DeserializeOwned,
{
    type Rejection = ApiError;

    async fn from_request(request: Request, state: &S) -> Result<Self, ApiError> {
        match Json::<T>::from_request(request, state).await {
            Ok(Json(value)) => Ok(Self(value)),
            Err(rejection) if rejection.status() == StatusCode::PAYLOAD_TOO_LARGE => Err(ApiError(
                StatusCode::PAYLOAD_TOO_LARGE,
                "The request body is too large.".into(),
            )),
            Err(_) => Err(ApiError::bad("Invalid JSON request body.")),
        }
    }
}

impl<T: JsonSchema> OperationInput for Body<T> {
    fn operation_input(ctx: &mut GenContext, operation: &mut Operation) {
        Json::<T>::operation_input(ctx, operation);
    }
}

/// Names each operation from its method and path, as `getMessagesSource` for
/// `GET /api/messages/{id}/source`, unless the route named it.
fn name_operations(spec: &mut OpenApi) {
    let Some(paths) = spec.paths.as_mut() else {
        return;
    };
    for (path, item) in paths.paths.iter_mut() {
        let Some(item) = item.as_item_mut() else {
            continue;
        };
        let words: String = path
            .split('/')
            .filter(|segment| !segment.is_empty() && *segment != "api")
            .map(
                |segment| match segment.strip_prefix('{').and_then(|s| s.strip_suffix('}')) {
                    Some(_) => "ById".to_owned(),
                    None => segment
                        .split(['-', '_', '.'])
                        .filter(|word| !word.is_empty())
                        .map(|word| {
                            let mut chars = word.chars();
                            chars.next().map_or_else(String::new, |first| {
                                first.to_uppercase().chain(chars).collect()
                            })
                        })
                        .collect(),
                },
            )
            .collect();
        for (method, operation) in [
            ("get", &mut item.get),
            ("put", &mut item.put),
            ("post", &mut item.post),
            ("patch", &mut item.patch),
            ("delete", &mut item.delete),
            ("options", &mut item.options),
        ] {
            if let Some(operation) = operation {
                operation
                    .operation_id
                    .get_or_insert_with(|| format!("{method}{words}"));
            }
        }
    }
}

const MCP_TAG: &str = "MCP";
/// The group of an operation that matches no prefix, such as a new route without a group.
const FALLBACK_TAG: &str = "Service";

/// A group of operations in the API reference.
struct TagGroup {
    name: &'static str,
    /// One sentence for the reference.
    description: &'static str,
    /// Each prefix matches the path itself and every path below it.
    prefixes: &'static [&'static str],
}

/// The groups in reference order. An operation joins the group with the longest matching prefix.
const TAG_GROUPS: &[TagGroup] = &[
    TagGroup {
        name: "Authentication",
        description: "Register, sign in with a password, a second step or a passkey, renew the session, sign out and redeem invitation or reset links.",
        prefixes: &["/api/auth"],
    },
    TagGroup {
        name: "Account",
        description: "Manage the signed-in user's name, email address, password, authenticator, recovery codes, passkeys and sessions.",
        prefixes: &["/api/account"],
    },
    TagGroup {
        name: "Notifications",
        description: "Register push and desktop notification devices, send test notifications and read the delivery activity.",
        prefixes: &["/api/account/notifications", "/api/queue/notifications"],
    },
    TagGroup {
        name: "Mail",
        description: "Read, search, render, move and send mail, and manage folders, drafts, the outbox, files and allowed senders.",
        prefixes: &[
            "/api/messages",
            "/api/folders",
            "/api/folder-operations",
            "/api/inbox",
            "/api/files",
            "/api/drafts",
            "/api/outbox",
            "/api/mail-queue",
            "/api/actions",
            "/api/triage",
            "/api/allowed-senders",
        ],
    },
    TagGroup {
        name: "Tags",
        description: "Define, order and apply mail tags, and mirror them to the mail provider.",
        prefixes: &["/api/tags"],
    },
    TagGroup {
        name: "Calendar",
        description: "Read and change calendars and events, and look up event places.",
        prefixes: &["/api/calendars", "/api/events", "/api/places"],
    },
    TagGroup {
        name: "Contacts",
        description: "Read and change address books and contacts.",
        prefixes: &["/api/address-books", "/api/contacts"],
    },
    TagGroup {
        name: "Connected accounts",
        description: "Connect mail, CalDAV, CardDAV and Nextcloud accounts, manage their keys and queue their synchronization.",
        prefixes: &["/api/accounts", "/api/sync"],
    },
    TagGroup {
        name: "AI",
        description: "Read AI models, tagging, embedding and usage status, and queue or retry AI work.",
        prefixes: &["/api/ai"],
    },
    TagGroup {
        name: "Settings",
        description: "Read and change the signed-in user's appearance, mail, calendar and AI settings.",
        prefixes: &["/api/configuration"],
    },
    TagGroup {
        name: "Status",
        description: "Read the signed-in user's workspace status, background job queue and system information.",
        prefixes: &["/api/status", "/api/queue", "/api/system"],
    },
    TagGroup {
        name: "Administration",
        description: "Manage users, invitations, registration policy and the audit log. Only administrators can call these operations.",
        prefixes: &["/api/admin"],
    },
    TagGroup {
        name: MCP_TAG,
        description: "Serve the Model Context Protocol (MCP) endpoint, its OAuth authorization server and the user's MCP access settings.",
        prefixes: &["/mcp", "/oauth", "/.well-known", "/api/mcp", "/api/oauth"],
    },
    TagGroup {
        name: FALLBACK_TAG,
        description: "Check the service, open the live event stream and read the API reference and the OpenAPI document.",
        prefixes: &["/health", "/live", "/docs", "/openapi.json"],
    },
];

/// The tag group of one operation.
fn tag_for(method: &str, path: &str) -> &'static str {
    // MCP clients also send requests to the origin root, where a GET opens the reference.
    if path == "/" && method != "get" {
        return MCP_TAG;
    }
    TAG_GROUPS
        .iter()
        .flat_map(|group| {
            group
                .prefixes
                .iter()
                .map(move |prefix| (group.name, *prefix))
        })
        .filter(|(_, prefix)| {
            path.strip_prefix(prefix)
                .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
        })
        .max_by_key(|(_, prefix)| prefix.len())
        .map_or(FALLBACK_TAG, |(name, _)| name)
}

/// Lists the tag groups in the document and gives each operation exactly one tag.
fn tag_operations(spec: &mut OpenApi) {
    spec.tags = TAG_GROUPS
        .iter()
        .map(|group| Tag {
            name: group.name.into(),
            description: Some(group.description.into()),
            ..Tag::default()
        })
        .collect();
    let Some(paths) = spec.paths.as_mut() else {
        return;
    };
    for (path, item) in paths.paths.iter_mut() {
        let Some(item) = item.as_item_mut() else {
            continue;
        };
        for (method, operation) in [
            ("get", &mut item.get),
            ("put", &mut item.put),
            ("post", &mut item.post),
            ("patch", &mut item.patch),
            ("delete", &mut item.delete),
            ("options", &mut item.options),
            ("head", &mut item.head),
            ("trace", &mut item.trace),
        ] {
            if let Some(operation) = operation {
                operation.tags = vec![tag_for(method, path).to_owned()];
            }
        }
    }
}

fn describe(api: TransformOpenApi<'_>) -> TransformOpenApi<'_> {
    api.title("Postroom")
        .version(env!("CARGO_PKG_VERSION"))
        .description(&format!(
            "Postroom keeps the mail, calendars and contacts of connected IMAP, SMTP, CalDAV and \
             CardDAV accounts in a local store. This API reads and changes that data, the user's \
             settings and the server administration.\n\n\
             Browser clients authenticate with the `{cookie}` session cookie that sign-in sets. \
             Requests that change data with this cookie, and the sign-in requests, must send one \
             `Origin` header that matches the configured public origin. Each user sees only their \
             own data, and the `/api/admin` routes require the administrator role.\n\n\
             MCP clients call `/mcp` with a bearer token: a personal token or an OAuth access \
             token. The bearer token does not authenticate the other routes.\n\n\
             Errors return a `Problem` object with a `message` for the user, and a `code` for \
             the errors that a client handles itself. The MCP and OAuth \
             routes return the error formats of their protocols.",
            cookie = crate::auth::COOKIE_NAME,
        ))
        .security_scheme(
            "mcpBearer",
            SecurityScheme::Http {
                scheme: "bearer".into(),
                bearer_format: None,
                description: Some(
                    "Personal token or OAuth access token for scoped MCP tools.".into(),
                ),
                extensions: Default::default(),
            },
        )
        .security_scheme(
            SESSION,
            SecurityScheme::ApiKey {
                location: ApiKeyLocation::Cookie,
                name: crate::auth::COOKIE_NAME.into(),
                description: Some("The session cookie set at sign-in.".into()),
                extensions: Default::default(),
            },
        )
}

pub fn router(state: Server) -> Router {
    let (api, spec) = documented();
    let docs = scalar_api_reference::axum::router(
        "/docs",
        &serde_json::json!({
            "url": "/openapi.json",
            "withDefaultFonts": false,
            "showDeveloperTools": "never",
            "agent": { "disabled": true },
        }),
    );
    api.with_state(state)
        .layer(Extension(Arc::new(spec)))
        .merge(docs)
        .layer(axum::middleware::map_response(
            |mut response: Response| async move {
                response.headers_mut().insert(
                    header::CACHE_CONTROL,
                    header::HeaderValue::from_static("no-store"),
                );
                response
            },
        ))
}

/// The API routes and the OpenAPI document that describes them.
fn documented() -> (Router<Server>, OpenApi) {
    aide::generate::infer_responses(true);
    aide::generate::extract_schemas(true);
    let mut spec = OpenApi::default();
    let api = ApiRouter::<Server>::new().api_route(
        "/health",
        get_with(health, |op| {
            op.summary("Check that the HTTP service accepts requests.")
                .description(
                    "Returns the plain text `ok`. \
                     This operation needs no authentication and reads no data.",
                )
        }),
    );
    let api = api
        .merge(crate::search_ai::routes())
        .merge(crate::appearance::routes())
        .merge(crate::auth::routes())
        .merge(crate::backup::routes())
        .merge(crate::connected_accounts::routes())
        .merge(crate::dav::routes())
        .merge(crate::export::routes())
        .merge(crate::live::routes())
        .merge(crate::mail_actions::routes())
        .merge(crate::mail_api::routes())
        .merge(crate::mail_conversation::routes())
        .merge(crate::mail_files::routes())
        .merge(crate::mail_folders::routes())
        .merge(crate::mail_grouped::routes())
        .merge(crate::mail_inbox_view::routes())
        .merge(crate::mail_render::routes())
        .merge(crate::openpgp::routes())
        .merge(crate::outbox::routes())
        .merge(crate::push::routes())
        .merge(crate::operations::routes())
        .merge(crate::mcp::routes())
        .api_route(
            "/",
            get_with(
                || async { Redirect::temporary("/docs") },
                |op| {
                    op.id("getRoot")
                        .summary("Redirect the origin root to the API reference.")
                        .description(
                            "Answers with 307 and the location `/docs`. \
                             This operation needs no authentication. \
                             MCP clients send their requests to the MCP operations at the same path. \
                             A server started with a web app (`serve --web`) answers a browser's \
                             request for an HTML page here with the app instead.",
                        )
                        .response::<307, Redirect>()
                },
            ),
        )
        .api_route(
            "/docs/",
            get_with(
                || async { Redirect::permanent("/docs") },
                |op| {
                    op.id("getDocsSlash")
                        .summary("Redirect to the API reference without a trailing slash.")
                        .description(
                            "Answers with 308 and the location `/docs`. \
                             This operation needs no authentication.",
                        )
                        .response::<308, Redirect>()
                },
            ),
        )
        .api_route(
            "/openapi.json",
            get_with(openapi, |op| {
                op.summary("Read the OpenAPI 3.1 document.")
                    .description(
                        "Returns this contract as JSON: every operation, its authentication, \
                         its request and response types and its error answers. \
                         This operation needs no authentication.",
                    )
                    .response::<200, Json<serde_json::Map<String, serde_json::Value>>>()
            }),
        )
        // Scalar supplies these two GET handlers on its own axum router below.
        .api_route_docs("/docs", scalar_page())
        .api_route_docs("/docs/scalar.js", scalar_script());
    let api = api.finish_api_with(&mut spec, describe);
    name_operations(&mut spec);
    tag_operations(&mut spec);
    (api, spec)
}

async fn openapi(Extension(spec): Extension<Arc<OpenApi>>) -> Response {
    Json(spec.as_ref()).into_response()
}

fn scalar_page() -> ApiMethodDocs {
    let mut op = Operation::default();
    let _ = TransformOperation::new(&mut op)
        .summary("Open the API reference.")
        .description(
            "Returns the HTML page of the Scalar API reference, which reads `/openapi.json`. \
             This operation needs no authentication.",
        )
        .response::<200, Html<String>>();
    ApiMethodDocs::new("get", op)
}

fn scalar_script() -> ApiMethodDocs {
    let mut op = Operation::default();
    let _ = TransformOperation::new(&mut op)
        .summary("Download the API reference script.")
        .description(
            "Returns the Scalar JavaScript that the `/docs` page loads. \
             This operation needs no authentication.",
        )
        .response_with::<200, String, _>(|mut res| {
            let content = &mut res.inner().content;
            content.clear();
            content.insert("application/javascript".into(), Default::default());
            res.description("Scalar API reference script.")
        });
    ApiMethodDocs::new("get", op)
}

/// The service answers "ok" once it accepts requests.
async fn health() -> &'static str {
    "ok"
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use super::*;

    #[test]
    fn every_operation_has_exactly_one_listed_tag() {
        let (_, spec) = documented();
        let listed: BTreeSet<&str> = spec.tags.iter().map(|tag| tag.name.as_str()).collect();
        assert_eq!(listed.len(), TAG_GROUPS.len(), "tag names repeat");
        let mut used = BTreeSet::new();
        for (path, item) in spec.paths.as_ref().expect("documented paths").iter() {
            let item = item.as_item().expect("inline path item");
            for (method, operation) in item.iter() {
                let [tag] = operation.tags.as_slice() else {
                    panic!("{method} {path} has tags {:?}", operation.tags);
                };
                assert!(listed.contains(tag.as_str()), "{method} {path} uses {tag}");
                used.insert(tag.as_str());
            }
        }
        assert_eq!(used, listed, "a listed tag has no operation");
    }

    #[test]
    fn tags_follow_the_longest_whole_segment_prefix() {
        for (method, path, tag) in [
            ("get", "/api/account", "Account"),
            ("get", "/api/account/notifications/devices", "Notifications"),
            ("get", "/api/accounts/{id}/reporter", "Connected accounts"),
            ("get", "/api/queue", "Status"),
            (
                "post",
                "/api/queue/notifications/{id}/retry",
                "Notifications",
            ),
            ("get", "/", FALLBACK_TAG),
            ("post", "/", MCP_TAG),
            ("get", "/.well-known/oauth-protected-resource/mcp", MCP_TAG),
            ("get", "/api/added-later", FALLBACK_TAG),
            ("get", "/healthz", FALLBACK_TAG),
            ("get", "/api/statuses", FALLBACK_TAG),
        ] {
            assert_eq!(tag_for(method, path), tag, "{method} {path}");
        }
    }
}
