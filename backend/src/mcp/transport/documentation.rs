//! JSON-RPC is decoded by the transport so it can return protocol errors, authenticate
//! before reading large bodies and accept notifications without a response body.
#![allow(dead_code)]

use aide::{
    axum::{ApiRouter, routing::post_with},
    generate::GenContext,
    openapi::Operation,
    operation::{OperationInput, ParamLocation, add_parameters, parameters_from_schema},
    transform::TransformOperation,
};
use axum::{Json, response::NoContent};
use schemars::JsonSchema;
use serde_json::Value;
use std::collections::BTreeMap;

use crate::api::Server;

use super::{
    super::tools::{EmptyArgs, ToolCallParams, ToolData},
    request,
};

/// JSON-RPC request ID.
#[derive(JsonSchema)]
#[serde(untagged)]
enum RpcId {
    /// Integer ID.
    Number(i64),
    /// String ID.
    String(String),
}

/// JSON-RPC request or notification.
#[derive(JsonSchema)]
struct RpcRequest {
    /// Always `2.0`.
    #[schemars(extend("const" = "2.0"))]
    jsonrpc: String,
    /// Request ID. Omit it for a notification, which gets no reply.
    id: Option<RpcId>,
    #[serde(flatten)]
    method: RpcMethod,
}

/// Successful JSON-RPC reply.
#[derive(JsonSchema)]
struct RpcSuccess {
    /// Always `2.0`.
    #[schemars(extend("const" = "2.0"))]
    jsonrpc: String,
    /// ID of the request.
    id: RpcId,
    /// Method result.
    result: RpcResult,
}

/// MCP method and its parameters.
#[derive(JsonSchema)]
#[serde(tag = "method")]
enum RpcMethod {
    /// Start a connection and agree on the protocol version.
    #[serde(rename = "initialize")]
    Initialize {
        /// Client version and capabilities.
        params: InitializeParams,
    },
    /// Check that the server answers.
    #[serde(rename = "ping")]
    Ping {
        /// Optional request metadata.
        params: Option<RequestMeta>,
    },
    /// List the tools that the credential's scopes allow.
    #[serde(rename = "tools/list")]
    ListTools {
        /// Optional cursor and metadata. All tools come in one page.
        params: Option<ListParams>,
    },
    /// Run one tool.
    #[serde(rename = "tools/call")]
    CallTool {
        /// Tool name and arguments.
        params: ToolCallParams,
    },
    /// Notify the server that initialization finished.
    #[serde(rename = "notifications/initialized")]
    Initialized {
        /// Optional request metadata.
        params: Option<RequestMeta>,
    },
}

/// Parameters of the initialize request.
#[derive(JsonSchema)]
#[serde(rename_all = "camelCase")]
struct InitializeParams {
    /// Protocol version the client wants. The server answers with it when supported, or with its
    /// latest version.
    protocol_version: String,
    /// Client capabilities. The server accepts and ignores them.
    capabilities: BTreeMap<String, BTreeMap<String, Value>>,
    /// Client name and version.
    client_info: Implementation,
}

/// Name and version of an MCP client or server.
#[derive(JsonSchema)]
struct Implementation {
    /// Program name.
    name: String,
    /// Program version.
    version: String,
    /// Display name.
    title: Option<String>,
    /// Short description.
    description: Option<String>,
}

/// Request metadata.
#[derive(JsonSchema)]
struct RequestMeta {
    /// Free-form metadata. The server ignores it.
    #[serde(rename = "_meta")]
    meta: Option<BTreeMap<String, Value>>,
}

/// Parameters of tools/list.
#[derive(JsonSchema)]
struct ListParams {
    /// Pagination cursor. The server ignores it and returns all tools.
    cursor: Option<String>,
    #[serde(flatten)]
    meta: RequestMeta,
}

/// Result of an MCP method.
#[derive(JsonSchema)]
#[serde(untagged)]
enum RpcResult {
    /// Result of initialize.
    Initialization(Initialized),
    /// Result of tools/list.
    Tools(ToolList),
    /// Successful tools/call result.
    ToolSuccess(Box<ToolSuccess>),
    /// Failed tools/call result.
    ToolFailure(ToolFailure),
    /// Empty result of ping.
    Empty(EmptyArgs),
}

/// Result of initialize.
#[derive(JsonSchema)]
#[serde(rename_all = "camelCase")]
struct Initialized {
    /// Protocol version for this connection.
    protocol_version: String,
    /// Server capabilities.
    capabilities: ServerCapabilities,
    /// Server name and version.
    server_info: Implementation,
    /// Usage guidance for the model, such as treating mail content as untrusted data.
    instructions: String,
}

/// Server capabilities.
#[derive(JsonSchema)]
struct ServerCapabilities {
    /// Tool support.
    tools: ToolsCapability,
}

/// Tool support details.
#[derive(JsonSchema)]
#[serde(rename_all = "camelCase")]
struct ToolsCapability {
    /// Always false: the server sends no tool list change notifications.
    list_changed: bool,
}

/// Result of tools/list.
#[derive(JsonSchema)]
struct ToolList {
    /// Tools the credential's scopes allow.
    tools: Vec<ToolDefinition>,
}

/// One MCP tool.
#[derive(JsonSchema)]
#[serde(rename_all = "camelCase")]
struct ToolDefinition {
    /// Tool name for tools/call.
    name: String,
    /// Display name.
    title: String,
    /// What the tool does.
    description: String,
    /// JSON Schema of the arguments.
    input_schema: ToolSchema,
    /// JSON Schema of the structured result.
    output_schema: ToolSchema,
    /// Behavior hints.
    annotations: ToolAnnotations,
    /// Postroom metadata.
    #[serde(rename = "_meta")]
    meta: ToolScope,
}

/// Postroom tool metadata.
#[derive(JsonSchema)]
struct ToolScope {
    /// Scope the tool requires, such as `mail.read`.
    #[serde(rename = "postroom/scope")]
    scope: String,
}

/// Standalone JSON Schema with local definitions.
type ToolSchema = BTreeMap<String, Value>;

/// MCP tool behavior hints.
#[derive(JsonSchema)]
#[serde(rename_all = "camelCase")]
struct ToolAnnotations {
    /// The tool changes nothing.
    read_only_hint: bool,
    /// The tool can delete or replace data.
    destructive_hint: bool,
    /// Repeating the call with the same arguments has no further effect.
    idempotent_hint: bool,
    /// The tool contacts a mail, calendar, contacts or AI provider.
    open_world_hint: bool,
}

/// Successful tools/call result.
#[derive(JsonSchema)]
#[serde(rename_all = "camelCase")]
struct ToolSuccess {
    /// The result as JSON text.
    content: Vec<ToolText>,
    /// The result as structured data that matches the tool's output schema.
    structured_content: ToolData,
}

/// Failed tools/call result.
#[derive(JsonSchema)]
#[serde(rename_all = "camelCase")]
struct ToolFailure {
    /// Always true.
    is_error: bool,
    /// Error message for the model.
    content: Vec<ToolText>,
    /// Present when the credential lacks the tool's scope.
    #[serde(rename = "_meta")]
    meta: Option<AuthenticationChallenge>,
}

/// Text content.
#[derive(JsonSchema)]
struct ToolText {
    /// Always `text`.
    #[serde(rename = "type")]
    kind: TextContentType,
    /// The text.
    text: String,
}

/// Content type. Only `text`.
#[derive(JsonSchema)]
#[serde(rename_all = "lowercase")]
enum TextContentType {
    Text,
}

/// Reauthorization challenge for a missing scope.
#[derive(JsonSchema)]
struct AuthenticationChallenge {
    /// WWW-Authenticate values with error insufficient_scope and the scopes to request.
    #[serde(rename = "mcp/www_authenticate")]
    challenge: Vec<String>,
}

/// JSON-RPC error.
#[derive(JsonSchema)]
struct RpcError {
    /// JSON-RPC error code, such as -32600 for an invalid request or -32000 for an HTTP error.
    code: i32,
    /// Error message.
    message: String,
}

/// Failed JSON-RPC reply.
#[derive(JsonSchema)]
struct RpcFailure {
    /// Always `2.0`.
    #[schemars(extend("const" = "2.0"))]
    jsonrpc: String,
    /// ID of the request, or null when the request could not be read.
    id: Option<RpcId>,
    /// Error details.
    error: RpcError,
}

/// A message from the MCP client.
#[derive(JsonSchema)]
#[serde(untagged)]
enum Incoming {
    /// A request or notification.
    Request(RpcRequest),
    /// A reply to a server request.
    ClientReply(ClientReply),
}

/// A client reply to a server request.
#[derive(JsonSchema)]
#[serde(untagged)]
enum ClientReply {
    /// A successful reply.
    Success(ClientSuccess),
    /// A failed reply.
    Failure(RpcFailure),
}

/// A successful client reply.
#[derive(JsonSchema)]
#[serde(deny_unknown_fields)]
struct ClientSuccess {
    /// Always `2.0`.
    #[schemars(extend("const" = "2.0"))]
    jsonrpc: String,
    /// ID of the server request.
    id: RpcId,
    /// Reply data. The server ignores it.
    result: Value,
}

/// Server reply to a JSON-RPC request.
#[derive(JsonSchema)]
#[serde(untagged)]
enum RpcReply {
    /// Successful reply.
    Success(Box<RpcSuccess>),
    /// Failed reply.
    Failure(RpcFailure),
}

struct ProtocolHeader;

impl OperationInput for ProtocolHeader {
    fn operation_input(ctx: &mut GenContext, operation: &mut Operation) {
        let schema = schemars::json_schema!({"type":"object","properties":{
            "MCP-Protocol-Version":{"type":"string","enum":super::VERSIONS}
        }});
        let params = parameters_from_schema(ctx, schema, ParamLocation::Header);
        add_parameters(ctx, operation, params);
    }
}

fn authenticated(op: TransformOperation<'_>) -> TransformOperation<'_> {
    op.security_requirement("mcpBearer")
        .input::<ProtocolHeader>()
        .response::<400, Json<RpcFailure>>()
        .response_with::<401, Json<RpcFailure>, _>(|res| {
            res.description("Supply a bearer token. See WWW-Authenticate for resource metadata.")
        })
        .response::<403, Json<RpcFailure>>()
        .response::<500, Json<RpcFailure>>()
}

fn post(op: TransformOperation<'_>) -> TransformOperation<'_> {
    authenticated(op)
        .summary("Send a JSON-RPC request, notification or client reply.")
        .description(
            "Handles one JSON-RPC 2.0 message for MCP (Model Context Protocol) over stateless \
             Streamable HTTP, with JSON replies. Methods are initialize, ping, tools/list and \
             tools/call; the bearer credential's scopes decide which tools exist. Notifications \
             and client replies return 202. Returns 401 without a valid bearer token, 403 when \
             MCP access is off or the origin is not allowed, and 413 for an oversized body.",
        )
        .input::<Json<Incoming>>()
        .response::<200, Json<RpcReply>>()
        .response_with::<202, NoContent, _>(|res| {
            res.description("Notification or client reply received.")
        })
        .response::<406, Json<RpcFailure>>()
        .response::<413, Json<RpcFailure>>()
        .response::<415, Json<RpcFailure>>()
}

fn unsupported(op: TransformOperation<'_>) -> TransformOperation<'_> {
    authenticated(op)
        .summary("Reject a non-POST MCP request.")
        .description(
            "Returns 405 after authentication, because this server offers no event stream or \
             session to open or close. Returns 401 without a valid bearer token.",
        )
        .response_with::<405, Json<RpcFailure>, _>(|res| {
            res.description("MCP accepts POST requests.")
        })
}

fn preflight(op: TransformOperation<'_>) -> TransformOperation<'_> {
    op.summary("Answer a CORS preflight for MCP.")
        .description(
            "Returns 204. For the ChatGPT, Claude or Postroom origin, the response allows POST with \
             the Authorization, Content-Type and MCP headers. Returns 403 for another origin.",
        )
        .response::<204, NoContent>()
        .response::<403, Json<RpcFailure>>()
}

pub(in crate::mcp) fn routes() -> ApiRouter<Server> {
    ApiRouter::new()
        .api_route(
            "/mcp",
            post_with(request, post)
                .options_with(request, preflight)
                .get_with(request, unsupported)
                .delete_with(request, unsupported),
        )
        .api_route(
            "/mcp/",
            post_with(request, |op| post(op).id("postMcpSlash"))
                .options_with(request, |op| preflight(op).id("optionsMcpSlash"))
                .get_with(request, |op| unsupported(op).id("getMcpSlash"))
                .delete_with(request, |op| unsupported(op).id("deleteMcpSlash")),
        )
        .api_route(
            "/",
            post_with(request, |op| {
                post(op)
                    .id("postRootMcp")
                    .description(
                        "Handles MCP requests at the origin root for clients that use the bare \
                         origin. A form post, or a POST with no JSON content type, event-stream \
                         Accept header or bearer token, returns 405. Otherwise it works like POST \
                         /mcp, with 401 without a valid bearer token and 403 when MCP access is \
                         off.",
                    )
                    .response::<405, NoContent>()
            })
            .options_with(request, |op| preflight(op).id("optionsRootMcp")),
        )
}
