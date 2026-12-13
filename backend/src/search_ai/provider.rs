use std::{
    env,
    net::Ipv4Addr,
    time::{Duration, Instant},
};

use anyhow::{Context, Result, ensure};
use reqwest::{Client, Method, RequestBuilder};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use sqlx::SqlitePool;
use url::{Host, Url};

use super::{
    EmbeddingSettings,
    classifier::usage::{Measurement, UsagePurpose, record_measurement},
};
use crate::logging::Fixed;

const OLLAMA_ORIGINS: &str = "http://127.0.0.1:11434,http://localhost:11434,http://[::1]:11434";
const AI_ORIGINS: &str = "https://router.requesty.ai,https://router.eu.requesty.ai,https://openrouter.ai,https://api.openai.com";
pub(super) const DEFAULT_AI: &str = "https://router.requesty.ai/v1";

#[derive(
    Clone,
    Copy,
    Debug,
    Default,
    PartialEq,
    Eq,
    Deserialize,
    Serialize,
    sqlx::Type,
    schemars::JsonSchema,
)]
#[serde(rename_all = "lowercase")]
#[sqlx(rename_all = "lowercase")]
/// AI model service.
///
/// - `ollama`: an Ollama server at an origin the server operator approves.
/// - `openai`: the connected OpenAI-compatible provider from the AI provider settings.
pub(super) enum Provider {
    #[default]
    Ollama,
    #[serde(rename = "openai")]
    OpenAi,
}

impl Provider {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ollama => "ollama",
            Self::OpenAi => "openai",
        }
    }
}

pub(super) struct Connection {
    pub base: Url,
    pub key: String,
}

fn configured_origins(variable: &str, fallback: &str) -> Vec<String> {
    env::var(variable)
        .unwrap_or_else(|_| fallback.into())
        .split(',')
        .filter_map(|origin| plain_url(origin).ok())
        .map(|url| url.origin().ascii_serialization())
        .collect()
}

fn ollama_origins() -> Vec<String> {
    configured_origins("POSTROOM_OLLAMA_ORIGINS", OLLAMA_ORIGINS)
}

pub(super) fn approved_origins() -> Vec<String> {
    let mut origins = configured_origins("POSTROOM_AI_ORIGINS", AI_ORIGINS);
    origins.extend(ollama_origins());
    origins.sort_unstable();
    origins.dedup();
    origins
}

fn plain_url(value: &str) -> Result<Url> {
    let url = Url::parse(value.trim()).context("Enter a valid HTTP(S) provider address.")?;
    ensure!(
        matches!(url.scheme(), "http" | "https")
            && url.host().is_some()
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none(),
        "Use a plain HTTP(S) address without credentials, query parameters or fragments."
    );
    Ok(url)
}

pub(super) fn local_address(value: &str) -> Result<Url> {
    let url = plain_url(value)?;
    let local_address = match url.host().unwrap() {
        Host::Domain(host) => {
            matches!(host, "localhost" | "ollama")
                || host.ends_with(".svc")
                || host.ends_with(".svc.cluster.local")
        }
        Host::Ipv4(ip) => ip == Ipv4Addr::LOCALHOST || ip.is_private(),
        Host::Ipv6(ip) => ip.is_loopback(),
    };
    ensure!(
        local_address && url.path() == "/",
        "Use a local Ollama origin."
    );
    Ok(url)
}

pub(super) fn allowed_local(url: &Url) -> bool {
    ollama_origins().contains(&url.origin().ascii_serialization())
}

pub(super) fn approved_remote(value: &str) -> Result<(Url, bool)> {
    let url = plain_url(value)?;
    let local = allowed_local(&url);
    ensure!(
        (url.scheme() == "https"
            && approved_origins().contains(&url.origin().ascii_serialization()))
            || (local && local_address(&url.origin().ascii_serialization()).is_ok()),
        "This AI provider origin is not approved by the server operator."
    );
    Ok((url, local))
}

pub(super) fn validate_model(provider: Provider, name: &str) -> Result<()> {
    ensure!(
        !name.is_empty()
            && name.len() <= 200
            && name
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"._/:@+-".contains(&c)),
        "Enter a valid model name."
    );
    let name = name.to_ascii_lowercase();
    ensure!(
        provider != Provider::Ollama
            || !(name.contains("cloud") || name.contains("http:") || name.contains("https:")),
        "Choose a locally installed Ollama model."
    );
    Ok(())
}

pub(super) async fn request_client(url: &Url) -> Result<Client> {
    if !allowed_local(url) {
        return crate::outbound::http_client(url)
            .await
            .context("Cannot connect to the approved AI provider.");
    }
    local_address(&url.origin().ascii_serialization())?;
    Ok(crate::outbound::http_builder()?
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(8))
        .build()?)
}

pub(super) fn endpoint(base: &Url, path: &str) -> String {
    format!("{}{path}", base.as_str().trim_end_matches('/'))
}

/// A provider's non-success answer, with the reason from its error body when it gave one. The
/// reason is for the user's own answers; logs take only the status (`logging::Failure`).
#[derive(Debug)]
pub(crate) struct HttpStatus {
    pub status: u16,
    detail: Option<String>,
}

#[cfg(test)]
impl HttpStatus {
    pub(crate) fn fixture(status: u16, detail: &str) -> Self {
        Self {
            status,
            detail: Some(detail.to_owned()),
        }
    }
}

impl std::fmt::Display for HttpStatus {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match &self.detail {
            Some(detail) => write!(f, "AI provider returned HTTP {}: {detail}", self.status),
            None => write!(f, "AI provider returned HTTP {}.", self.status),
        }
    }
}

impl std::error::Error for HttpStatus {}

/// The status of a provider's HTTP error, if `error` is one.
pub(super) fn http_status(error: &anyhow::Error) -> Option<u16> {
    error.downcast_ref::<HttpStatus>().map(|error| error.status)
}

const ERROR_BODY_LIMIT: usize = 16 * 1024;
const ERROR_DETAIL_CHARS: usize = 300;

/// The message of an OpenAI- or Ollama-style error body: `{"error":{"message":…}}`,
/// `{"error":"…"}` or `{"message":…}`. Control characters are dropped and the text is bounded.
fn error_detail(bytes: &[u8]) -> Option<String> {
    let body: Value = serde_json::from_slice(bytes).ok()?;
    let text = [
        &body["error"]["message"],
        &body["error"],
        &body["message"],
        &body["detail"],
    ]
    .into_iter()
    .find_map(Value::as_str)?;
    let detail: String = text
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(ERROR_DETAIL_CHARS)
        .collect();
    let detail = detail.trim();
    (!detail.is_empty()).then(|| detail.to_owned())
}

async fn body(response: &mut reqwest::Response, limit: usize) -> Result<Option<Vec<u8>>> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| anyhow::anyhow!("AI provider response was interrupted."))?
    {
        if bytes.len() + chunk.len() > limit {
            return Ok(None);
        }
        bytes.extend(chunk);
    }
    Ok(Some(bytes))
}

pub(super) async fn read<T: DeserializeOwned>(request: RequestBuilder, limit: usize) -> Result<T> {
    let mut response = request
        .send()
        .await
        .map_err(|error| Fixed::replacing("AI provider did not respond.", &error))?;
    let status = response.status();
    if !status.is_success() {
        let detail = body(&mut response, ERROR_BODY_LIMIT)
            .await
            .ok()
            .flatten()
            .and_then(|bytes| error_detail(&bytes));
        return Err(HttpStatus {
            status: status.as_u16(),
            detail,
        }
        .into());
    }
    let bytes = body(&mut response, limit)
        .await?
        .context("AI provider response is too large.")?;
    serde_json::from_slice(&bytes)
        .map_err(|_| anyhow::anyhow!("AI provider returned an invalid response."))
}

pub(super) fn authorized(
    client: &Client,
    method: Method,
    connection: &Connection,
    path: &str,
) -> RequestBuilder {
    let request = client.request(method, endpoint(&connection.base, path));
    if connection.key.is_empty() {
        request
    } else {
        request.bearer_auth(&connection.key)
    }
}

#[derive(Deserialize)]
struct ModelInfo {
    remote_host: Option<String>,
    remote_model: Option<String>,
    capabilities: Option<Vec<String>>,
}

pub(super) async fn local_model(
    base: &str,
    model: &str,
    capability: &str,
) -> Result<(Url, Client)> {
    let url = local_address(base)?;
    ensure!(
        allowed_local(&url),
        "This Ollama origin is not approved by the server operator."
    );
    let client = request_client(&url).await?;
    let info: ModelInfo = read(
        client
            .post(endpoint(&url, "/api/show"))
            .timeout(Duration::from_secs(5))
            .json(&json!({"model": model})),
        1024 * 1024,
    )
    .await?;
    ensure!(
        info.remote_host.as_deref().unwrap_or_default().is_empty()
            && info.remote_model.as_deref().unwrap_or_default().is_empty(),
        "Choose a locally installed Ollama model."
    );
    ensure!(
        info.capabilities
            .as_ref()
            .is_some_and(|caps| caps.iter().any(|cap| cap == capability)),
        "The Ollama model does not support the requested operation."
    );
    Ok((url, client))
}

#[derive(Deserialize)]
struct OllamaVectors {
    embeddings: Vec<Vec<f32>>,
    #[serde(default)]
    prompt_eval_count: Value,
}

#[derive(Deserialize)]
struct RemoteVectors {
    data: Vec<RemoteVector>,
    #[serde(default)]
    usage: Value,
}

#[derive(Deserialize)]
struct RemoteVector {
    index: usize,
    embedding: Vec<f32>,
}

#[derive(Deserialize)]
struct RemoteModels {
    data: Vec<RemoteModel>,
}

#[derive(Deserialize)]
struct RemoteModel {
    id: String,
}

pub(super) async fn probe_connection(connection: &Connection) -> Result<usize> {
    approved_remote(connection.base.as_str())?;
    let client = request_client(&connection.base).await?;
    let models: RemoteModels = read(
        authorized(&client, Method::GET, connection, "/models").timeout(Duration::from_secs(15)),
        4 * 1024 * 1024,
    )
    .await?;
    Ok(models
        .data
        .iter()
        .filter(|model| !model.id.is_empty())
        .count())
}

#[derive(Clone, Copy)]
pub(super) enum Purpose {
    Passage,
    Query,
    Test,
}

#[derive(Default)]
pub(super) struct ModelUsage {
    pub input_tokens: Option<u32>,
    pub output_tokens: Option<u32>,
    pub cost: Option<f64>,
}

pub(super) fn token_count(field: &Value) -> Option<u32> {
    field
        .as_u64()
        .and_then(|value| u32::try_from(value).ok())
        .or_else(|| field.as_str().and_then(|value| value.parse().ok()))
}

impl ModelUsage {
    pub(super) fn from_openai(usage: &Value) -> Self {
        let cost = &usage["cost"];
        Self {
            input_tokens: token_count(&usage["prompt_tokens"]),
            output_tokens: token_count(&usage["completion_tokens"]),
            cost: cost
                .as_f64()
                .or_else(|| cost.as_str().and_then(|value| value.parse().ok())),
        }
    }
}

/// Where a JSON chat completion is sent. Callers resolve the target with their own errors.
pub(super) enum ChatTarget<'a> {
    /// An Ollama origin, checked against the approved local origins and model capabilities.
    Local(&'a str),
    /// An OpenAI-compatible connection, checked against the approved remote origins.
    Remote(&'a Connection),
}

/// One JSON-mode chat completion with a system prompt and a single user message.
pub(super) struct ChatRequest<'a> {
    pub target: ChatTarget<'a>,
    pub model: &'a str,
    pub system: &'a str,
    pub payload: &'a str,
    pub max_tokens: usize,
    pub timeout: Duration,
    /// Maximum response body size in bytes.
    pub limit: usize,
}

#[derive(Deserialize)]
struct ChatMessage {
    content: String,
}

#[derive(Deserialize)]
struct OllamaChat {
    message: ChatMessage,
    #[serde(default)]
    prompt_eval_count: Value,
    #[serde(default)]
    eval_count: Value,
}

#[derive(Deserialize)]
struct RemoteChat {
    choices: Vec<RemoteChoice>,
    #[serde(default)]
    usage: Value,
}

#[derive(Deserialize)]
struct RemoteChoice {
    message: ChatMessage,
}

/// Send a JSON chat completion and return the content of every reply choice.
///
/// Ollama replies with exactly one message. OpenAI-compatible providers may return any
/// number of choices, so callers decide how many they accept. Reported token counts and
/// cost are written to `usage` as soon as the response is read.
pub(super) async fn chat_json(
    request: ChatRequest<'_>,
    usage: &mut ModelUsage,
) -> Result<Vec<String>> {
    let messages = json!([
        {"role": "system", "content": request.system},
        {"role": "user", "content": request.payload}
    ]);
    match request.target {
        ChatTarget::Local(base) => {
            let (base, client) = local_model(base, request.model, "completion").await?;
            let response: OllamaChat = read(
                client
                    .post(endpoint(&base, "/api/chat"))
                    .timeout(request.timeout)
                    .json(&json!({
                        "model": request.model, "messages": messages, "stream": false,
                        "think": false, "format": "json",
                        "options": {"num_ctx": 8192, "num_predict": request.max_tokens},
                    })),
                request.limit,
            )
            .await?;
            usage.input_tokens = token_count(&response.prompt_eval_count);
            usage.output_tokens = token_count(&response.eval_count);
            Ok(vec![response.message.content])
        }
        ChatTarget::Remote(connection) => {
            approved_remote(connection.base.as_str())?;
            let client = request_client(&connection.base).await?;
            let response: RemoteChat = read(
                authorized(&client, Method::POST, connection, "/chat/completions")
                    .timeout(request.timeout)
                    .json(&json!({
                        "model": request.model, "messages": messages, "stream": false,
                        "response_format": {"type": "json_object"},
                        "max_completion_tokens": request.max_tokens
                    })),
                request.limit,
            )
            .await?;
            *usage = ModelUsage::from_openai(&response.usage);
            super::prices::fill_cost(connection, request.model, usage).await;
            Ok(response
                .choices
                .into_iter()
                .map(|choice| choice.message.content)
                .collect())
        }
    }
}

/// One System One decision request: questions answered about a single `state`.
pub(super) struct DecisionRequest<'a> {
    pub target: ChatTarget<'a>,
    pub model: &'a str,
    pub state: Value,
    pub questions: Value,
    pub timeout: Duration,
    /// Maximum response body size in bytes.
    pub limit: usize,
}

#[derive(Deserialize)]
struct Decisions {
    answers: serde_json::Map<String, Value>,
    #[serde(default)]
    usage: Value,
}

/// Ask a decision model its questions and return the answers by question ID. Decision models
/// take System One requests (`/systemone`, `/v1/systemone` on Ollama), not chat completions.
pub(super) async fn decide(
    request: DecisionRequest<'_>,
    usage: &mut ModelUsage,
) -> Result<serde_json::Map<String, Value>> {
    let body =
        json!({"model": request.model, "state": request.state, "questions": request.questions});
    let response: Decisions = match request.target {
        ChatTarget::Local(base) => {
            let (base, client) = local_model(base, request.model, "decision").await?;
            read(
                client
                    .post(endpoint(&base, "/v1/systemone"))
                    .timeout(request.timeout)
                    .json(&body),
                request.limit,
            )
            .await?
        }
        ChatTarget::Remote(connection) => {
            approved_remote(connection.base.as_str())?;
            let client = request_client(&connection.base).await?;
            read(
                authorized(&client, Method::POST, connection, "/systemone")
                    .timeout(request.timeout)
                    .json(&body),
                request.limit,
            )
            .await?
        }
    };
    usage.input_tokens = token_count(&response.usage["input_tokens"]);
    usage.output_tokens = token_count(&response.usage["output_tokens"]);
    usage.cost = response.usage["cost"].as_f64();
    if let ChatTarget::Remote(connection) = request.target {
        super::prices::fill_cost(connection, request.model, usage).await;
    }
    Ok(response.answers)
}

pub(super) async fn embed(
    db: &SqlitePool,
    settings: &EmbeddingSettings,
    connection: Option<&Connection>,
    purpose: Purpose,
    texts: &[String],
) -> Result<Vec<Vec<f32>>> {
    let start = Instant::now();
    let mut usage = ModelUsage::default();
    let result = request_embedding(settings, connection, purpose, texts, &mut usage).await;
    let purpose = match purpose {
        Purpose::Passage => UsagePurpose::Embed,
        Purpose::Query => UsagePurpose::Search,
        Purpose::Test => UsagePurpose::Test,
    };
    record_measurement(
        db,
        Measurement {
            purpose,
            provider: settings.provider,
            model: &settings.model,
            duration_ms: start.elapsed().as_millis() as i64,
            items: texts.len(),
            usage,
            ok: result.is_ok(),
        },
    )
    .await;
    result
}

async fn request_embedding(
    settings: &EmbeddingSettings,
    connection: Option<&Connection>,
    purpose: Purpose,
    texts: &[String],
    usage: &mut ModelUsage,
) -> Result<Vec<Vec<f32>>> {
    ensure!(settings.enabled, "Embeddings are disabled.");
    validate_model(settings.provider, &settings.model)?;
    let prefix = match purpose {
        Purpose::Passage | Purpose::Test => &settings.passage_prefix,
        Purpose::Query => &settings.query_prefix,
    };
    let input: Vec<_> = texts.iter().map(|text| format!("{prefix}{text}")).collect();
    let vectors = match settings.provider {
        Provider::Ollama => {
            let (url, client) =
                local_model(&settings.base_url, &settings.model, "embedding").await?;
            let response: OllamaVectors = read(
                client
                    .post(endpoint(&url, "/api/embed"))
                    .timeout(Duration::from_secs(120))
                    .json(&json!({"model": settings.model, "input": input,
                    "dimensions": settings.dimensions, "truncate": false, "keep_alive": "5m"})),
                16 * 1024 * 1024,
            )
            .await?;
            usage.input_tokens = token_count(&response.prompt_eval_count);
            response.embeddings
        }
        Provider::OpenAi => {
            let connection = connection.context("Connect an AI provider in Settings first.")?;
            approved_remote(connection.base.as_str())?;
            let client = request_client(&connection.base).await?;
            let mut response: RemoteVectors = read(
                authorized(&client, Method::POST, connection, "/embeddings")
                    .timeout(Duration::from_secs(120))
                    .json(&json!({"model": settings.model, "input": input,
                    "dimensions": settings.dimensions})),
                16 * 1024 * 1024,
            )
            .await?;
            *usage = ModelUsage::from_openai(&response.usage);
            super::prices::fill_cost(connection, &settings.model, usage).await;
            response.data.sort_unstable_by_key(|row| row.index);
            ensure!(
                response
                    .data
                    .iter()
                    .enumerate()
                    .all(|(index, row)| index == row.index),
                "AI provider returned invalid embedding indexes."
            );
            response.data.into_iter().map(|row| row.embedding).collect()
        }
    };
    ensure!(
        vectors.len() == texts.len()
            && vectors.iter().all(|vector| {
                vector.len() == usize::from(settings.dimensions)
                    && vector.iter().all(|v| v.is_finite())
                    && vector.iter().any(|v| *v != 0.0)
            }),
        "AI provider returned invalid embedding dimensions or values."
    );
    Ok(vectors)
}
