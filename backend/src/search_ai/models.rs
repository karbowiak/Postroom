use aide::axum::{ApiRouter, routing::get_with};
use std::time::Duration;

use anyhow::{Result, ensure};
use axum::{
    Json,
    extract::{Query, State},
};
use reqwest::Method;
use serde::{Deserialize, Serialize};

use super::{Connection, Provider, Snapshot, classifier::ClassifierSettings, provider};
use crate::{
    api::{Actor, ApiError, Server},
    db::configuration,
};

pub(super) fn routes() -> ApiRouter<Server> {
    ApiRouter::new().api_route(
        "/api/ai/models",
        get_with(list_models, |op| {
            op.summary("List models at an AI provider.").description(
                "Lists models of the requested kind at an approved Ollama origin or at the \
                 connected remote provider. This makes one or two model list requests to that \
                 provider. A provider error returns status 200 with no models and an error \
                 message. Without a connected remote provider, the remote list is empty.",
            )
        }),
    )
}

/// Model capability.
///
/// - `chat`: chat completion model, for chat tagging and Inbox highlights.
/// - `decision`: System One decision model, for decision tagging.
/// - `embedding`: embedding model, for semantic search.
/// - `any`: any capability. Used only as a filter.
#[derive(Clone, Copy, Default, PartialEq, Eq, Deserialize, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "lowercase")]
enum ModelKind {
    Chat,
    Decision,
    Embedding,
    #[default]
    Any,
}

/// Filter models at an approved provider.
#[derive(Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
struct ModelQuery {
    /// Service to query. Defaults to Ollama.
    #[serde(default)]
    provider: Provider,
    /// Requested capability. Defaults to any.
    #[serde(default)]
    kind: ModelKind,
    /// Ollama origin to query. Defaults to the saved tagging origin for chat and decision models,
    /// which tagging and Inbox highlights use, and to the saved embedding origin otherwise.
    base_url: Option<String>,
}

/// A model at the provider.
#[derive(Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
struct Model {
    /// Identifier to use in the settings area.
    id: String,
    /// Advertised model capability.
    kind: ModelKind,
    /// Provider description, up to 400 characters. For Ollama, the family and quantization.
    description: String,
    /// Maximum context in tokens when known.
    context: Option<u32>,
    /// Input cost in USD per million tokens.
    input_price: Option<f64>,
    /// Output cost in USD per million tokens.
    output_price: Option<f64>,
    /// Whether the model supports structured JSON output, when known.
    structured: Option<bool>,
    /// Whether the provider keeps request data, when known.
    retains: Option<bool>,
    /// Days the provider keeps request data, when known.
    retention_days: Option<u32>,
    /// Whether the provider uses request data for training, when known.
    training: Option<bool>,
    /// Where the provider processes requests, when known. `local` for Ollama.
    region: Option<String>,
    /// Provider privacy note, up to 300 characters, when known.
    privacy: Option<String>,
    /// Ollama parameter size, such as `4B`. Omitted for remote models.
    #[serde(skip_serializing_if = "Option::is_none")]
    parameters: Option<String>,
    /// Ollama model size in bytes. Omitted for remote models.
    #[serde(skip_serializing_if = "Option::is_none")]
    size: Option<u64>,
}

/// Models at the provider.
#[derive(Serialize, schemars::JsonSchema)]
struct ModelList {
    /// Models of the requested kind, sorted by ID for remote providers.
    models: Vec<Model>,
    /// Why the provider could not list models. Null on success.
    error: Option<String>,
}

/// List models advertised by a configured provider or approved local Ollama server.
async fn list_models(
    Actor(user): Actor,
    State(server): State<Server>,
    Query(ModelQuery {
        provider,
        kind,
        base_url,
    }): Query<ModelQuery>,
) -> Result<Json<ModelList>, ApiError> {
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let snapshot = Snapshot::load(&server.store, user, &mailbox.db)
        .await
        .map_err(ApiError::internal)?;
    let result = match provider {
        Provider::Ollama => {
            let base = match (base_url, kind) {
                (Some(base), _) => base,
                (None, ModelKind::Chat | ModelKind::Decision) => {
                    let mut conn = mailbox.db.acquire().await.map_err(ApiError::internal)?;
                    configuration::read::<ClassifierSettings>(&mut conn)
                        .await
                        .map_err(ApiError::internal)?
                        .base_url
                }
                (None, ModelKind::Embedding | ModelKind::Any) => snapshot.settings.base_url.clone(),
            };
            local_models(&base, kind).await
        }
        Provider::OpenAi => match snapshot.connection.as_ref() {
            Some(connection) => remote_models(connection, kind).await,
            None => Ok(Vec::new()),
        },
    };
    Ok(Json(match result {
        Ok(models) => ModelList {
            models,
            error: None,
        },
        Err(error) => ModelList {
            models: Vec::new(),
            error: Some(error.to_string()),
        },
    }))
}

#[derive(Deserialize)]
struct LocalModels {
    models: Vec<LocalModel>,
}

#[derive(Deserialize)]
struct LocalModel {
    name: String,
    remote_host: Option<String>,
    remote_model: Option<String>,
    capabilities: Option<Vec<String>>,
    size: Option<u64>,
    details: Option<LocalDetails>,
}

#[derive(Default, Deserialize)]
struct LocalDetails {
    family: Option<String>,
    quantization_level: Option<String>,
    parameter_size: Option<String>,
}

async fn local_models(base: &str, kind: ModelKind) -> Result<Vec<Model>> {
    let url = provider::local_address(base)?;
    ensure!(
        provider::allowed_local(&url),
        "This Ollama origin is not approved by the server operator."
    );
    let client = provider::request_client(&url).await?;
    let result: LocalModels = provider::read(
        client
            .get(provider::endpoint(&url, "/api/tags"))
            .timeout(Duration::from_secs(5)),
        4 * 1024 * 1024,
    )
    .await?;
    Ok(result
        .models
        .into_iter()
        .filter_map(|row| {
            if row
                .remote_host
                .as_ref()
                .is_some_and(|host| !host.is_empty())
                || row
                    .remote_model
                    .as_ref()
                    .is_some_and(|model| !model.is_empty())
                || provider::validate_model(Provider::Ollama, &row.name).is_err()
            {
                return None;
            }
            let has = |needle| {
                row.capabilities
                    .as_ref()
                    .is_some_and(|caps| caps.iter().any(|cap| cap == needle))
            };
            let observed = if has("decision") {
                ModelKind::Decision
            } else if has("embedding") {
                ModelKind::Embedding
            } else if kind == ModelKind::Any || row.capabilities.is_some() {
                ModelKind::Chat
            } else {
                kind
            };
            if kind != ModelKind::Any && kind != observed {
                return None;
            }
            let details = row.details.unwrap_or_default();
            let description = [details.family, details.quantization_level]
                .into_iter()
                .flatten()
                .collect::<Vec<_>>()
                .join(" · ");
            Some(Model {
                id: row.name,
                kind: observed,
                description,
                context: None,
                input_price: Some(0.0),
                output_price: Some(0.0),
                structured: Some(true),
                retains: Some(false),
                retention_days: Some(0),
                training: Some(false),
                region: Some("local".into()),
                privacy: Some("Runs on the selected Ollama host.".into()),
                parameters: details.parameter_size,
                size: row.size,
            })
        })
        .collect())
}

#[derive(Default, Deserialize)]
struct Pricing {
    prompt: Option<Price>,
    input: Option<Price>,
    input_text: Option<Price>,
    completion: Option<Price>,
    output: Option<Price>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum RemotePricing {
    Flat(Pricing),
    Tiered(Vec<PriceTier>),
}

#[derive(Deserialize)]
struct PriceTier {
    prompt_tokens_threshold: u64,
    input_price: Option<Price>,
    output_price: Option<Price>,
}

impl RemotePricing {
    fn base(self) -> Pricing {
        match self {
            Self::Flat(pricing) => pricing,
            Self::Tiered(tiers) => tiers
                .into_iter()
                .find(|tier| tier.prompt_tokens_threshold == 0)
                .map(|tier| Pricing {
                    input: tier.input_price,
                    output: tier.output_price,
                    ..Pricing::default()
                })
                .unwrap_or_default(),
        }
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Price {
    Number(f64),
    Text(String),
}

fn per_million(price: Price) -> Option<f64> {
    let price = match price {
        Price::Number(value) => value,
        Price::Text(value) => value.parse().ok()?,
    } * 1e6;
    (price.is_finite() && price >= 0.0).then_some(price)
}

#[derive(Deserialize)]
struct RemoteModel {
    id: String,
    api: Option<String>,
    description: Option<String>,
    context_window: Option<u32>,
    context_length: Option<u32>,
    input_price: Option<Price>,
    output_price: Option<Price>,
    pricing: Option<RemotePricing>,
    supports_output_json_schema: Option<bool>,
    supported_parameters: Option<Vec<String>>,
    data_retention: Option<bool>,
    data_retention_days: Option<u32>,
    data_used_for_training: Option<bool>,
    geolocation: Option<String>,
    privacy_comments: Option<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum RemoteModels {
    Nested { data: Vec<RemoteModel> },
    Flat(Vec<RemoteModel>),
}

async fn remote_list(
    connection: &Connection,
    client: &reqwest::Client,
    path: &str,
) -> Result<Vec<RemoteModel>> {
    let response: RemoteModels = provider::read(
        provider::authorized(client, Method::GET, connection, path)
            .timeout(Duration::from_secs(15)),
        8 * 1024 * 1024,
    )
    .await?;
    Ok(match response {
        RemoteModels::Nested { data } | RemoteModels::Flat(data) => data,
    })
}

fn map_remote(row: RemoteModel, forced_kind: Option<ModelKind>) -> Model {
    let kind = forced_kind.unwrap_or_else(|| match row.api.as_deref() {
        Some("decision") => ModelKind::Decision,
        Some("embedding") => ModelKind::Embedding,
        _ if row.id.to_ascii_lowercase().contains("embed") => ModelKind::Embedding,
        _ => ModelKind::Chat,
    });
    let pricing = row.pricing.map(RemotePricing::base).unwrap_or_default();
    Model {
        id: row.id,
        kind,
        description: row
            .description
            .unwrap_or_default()
            .chars()
            .take(400)
            .collect(),
        context: row.context_window.or(row.context_length),
        input_price: row
            .input_price
            .or(pricing.prompt)
            .or(pricing.input)
            .or(pricing.input_text)
            .and_then(per_million),
        output_price: row
            .output_price
            .or(pricing.completion)
            .or(pricing.output)
            .and_then(per_million),
        structured: row.supports_output_json_schema.or_else(|| {
            row.supported_parameters
                .map(|params| params.iter().any(|name| name == "structured_outputs"))
        }),
        retains: row.data_retention,
        retention_days: row.data_retention_days,
        training: row.data_used_for_training,
        region: row.geolocation,
        privacy: row
            .privacy_comments
            .filter(|value| !value.is_empty() && value != "N/A")
            .map(|value| value.chars().take(300).collect()),
        parameters: None,
        size: None,
    }
}

async fn remote_models(connection: &Connection, kind: ModelKind) -> Result<Vec<Model>> {
    provider::approved_remote(connection.base.as_str())?;
    let client = provider::request_client(&connection.base).await?;
    let path = match kind {
        ModelKind::Embedding => "/models/embedding",
        ModelKind::Decision => "/models/decision",
        _ => "/models",
    };
    let dedicated = path != "/models";
    let (rows, forced_kind) = match remote_list(connection, &client, path).await {
        Ok(rows) if kind != ModelKind::Embedding || !rows.is_empty() => {
            (rows, dedicated.then_some(kind))
        }
        Ok(_) => (remote_list(connection, &client, "/models").await?, None),
        Err(error) if dedicated && matches!(provider::http_status(&error), Some(404 | 405)) => {
            if kind == ModelKind::Decision {
                return Ok(Vec::new());
            }
            (remote_list(connection, &client, "/models").await?, None)
        }
        Err(error) => return Err(error),
    };
    let mut models: Vec<_> = rows
        .into_iter()
        .filter(|row| !row.id.is_empty())
        .map(|row| map_remote(row, forced_kind))
        .filter(|model| kind == ModelKind::Any || kind == model.kind)
        .collect();
    models.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(models)
}

/// Prices from the provider's model lists (chat, decision and embedding) by model ID.
pub(super) async fn price_list(
    connection: &Connection,
) -> Result<std::collections::HashMap<String, super::prices::Rates>> {
    provider::approved_remote(connection.base.as_str())?;
    let client = provider::request_client(&connection.base).await?;
    let mut prices = std::collections::HashMap::new();
    for path in ["/models", "/models/decision", "/models/embedding"] {
        let Ok(rows) = remote_list(connection, &client, path).await else {
            continue;
        };
        for model in rows.into_iter().map(|row| map_remote(row, None)) {
            prices.entry(model.id).or_insert(super::prices::Rates {
                input: model.input_price,
                output: model.output_price,
            });
        }
    }
    Ok(prices)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_flat_and_tiered_catalog_prices() {
        let response: RemoteModels = serde_json::from_value(serde_json::json!({
            "data": [
                {"id": "test/chat", "api": "chat", "pricing": [
                    {"prompt_tokens_threshold": 32768, "input_price": 0.000002},
                    {"prompt_tokens_threshold": 0, "input_price": 0.000001, "output_price": 0.000003}
                ]},
                {"id": "test/embedding", "api": "embedding", "pricing": {"input_text": "0.00000002"}}
            ]
        })).unwrap();
        let RemoteModels::Nested { data } = response else {
            panic!("expected a nested model catalog");
        };
        let mut models = data.into_iter().map(|model| map_remote(model, None));
        let chat = models.next().unwrap();
        assert_eq!(chat.input_price, Some(1.0));
        assert_eq!(chat.output_price, Some(3.0));
        let embedding = models.next().unwrap();
        assert_eq!(embedding.input_price, Some(0.02));
        assert_eq!(embedding.output_price, None);
    }
}
