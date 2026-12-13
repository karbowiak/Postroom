//! Model prices for requests whose provider does not report a cost, in USD per million tokens.
//! The provider's own model list comes first; models.dev's catalogue fills the gaps for remote
//! providers (OpenAI's list, for example, has no prices). Both are cached in memory.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use anyhow::{Context, Result};
use serde::Deserialize;

use super::{
    Connection,
    models::price_list,
    provider::{self, ModelUsage},
};

const CATALOG_URL: &str = "https://models.dev/api.json";
const CATALOG_LIMIT: usize = 16 * 1024 * 1024;
const PROVIDER_TTL: Duration = Duration::from_secs(6 * 60 * 60);
const CATALOG_TTL: Duration = Duration::from_secs(24 * 60 * 60);
/// A failed fetch is retried after this long instead of on every request.
const FAILURE_TTL: Duration = Duration::from_secs(15 * 60);

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(super) struct Rates {
    pub input: Option<f64>,
    pub output: Option<f64>,
}

type Prices = HashMap<String, Rates>;

struct Cached<T> {
    until: Instant,
    value: Arc<T>,
}

/// Provider model lists by base URL.
static LISTS: Mutex<Option<HashMap<String, Cached<Prices>>>> = Mutex::new(None);
/// models.dev prices by catalogue provider, then model ID.
static CATALOG: Mutex<Option<Cached<HashMap<String, Prices>>>> = Mutex::new(None);

/// Sets `usage.cost` from the model's prices when the provider reported tokens but no cost.
/// Output tokens a provider does not price, such as a decision model's, cost nothing.
pub(super) async fn fill_cost(connection: &Connection, model: &str, usage: &mut ModelUsage) {
    if usage.cost.is_some() {
        return;
    }
    let Some(input_tokens) = usage.input_tokens else {
        return;
    };
    let Some(Rates {
        input: Some(input),
        output,
    }) = rates(connection, model).await
    else {
        return;
    };
    let output_tokens = f64::from(usage.output_tokens.unwrap_or(0));
    let cost = (f64::from(input_tokens) * input + output_tokens * output.unwrap_or(0.0)) / 1e6;
    usage.cost = cost.is_finite().then_some(cost);
}

async fn rates(connection: &Connection, model: &str) -> Option<Rates> {
    let listed = provider_prices(connection).await;
    if let Some(rates) = listed.get(model).filter(|rates| rates.input.is_some()) {
        return Some(*rates);
    }
    if provider::allowed_local(&connection.base) {
        return None;
    }
    catalog_rates(&*catalog().await, connection.base.host_str()?, model)
}

async fn provider_prices(connection: &Connection) -> Arc<Prices> {
    let key = connection.base.as_str().to_owned();
    if let Some(cached) = LISTS
        .lock()
        .unwrap()
        .get_or_insert_default()
        .get(&key)
        .filter(|cached| cached.until > Instant::now())
    {
        return cached.value.clone();
    }
    let (value, ttl) = match price_list(connection).await {
        Ok(prices) => (prices, PROVIDER_TTL),
        Err(_) => (Prices::new(), FAILURE_TTL),
    };
    let value = Arc::new(value);
    LISTS.lock().unwrap().get_or_insert_default().insert(
        key,
        Cached {
            until: Instant::now() + ttl,
            value: value.clone(),
        },
    );
    value
}

async fn catalog() -> Arc<HashMap<String, Prices>> {
    if let Some(cached) = CATALOG
        .lock()
        .unwrap()
        .as_ref()
        .filter(|cached| cached.until > Instant::now())
    {
        return cached.value.clone();
    }
    let (value, ttl) = match fetch_catalog().await {
        Ok(catalog) => (catalog, CATALOG_TTL),
        Err(_) => {
            tracing::warn!("Could not read the model price catalogue");
            (HashMap::new(), FAILURE_TTL)
        }
    };
    let value = Arc::new(value);
    *CATALOG.lock().unwrap() = Some(Cached {
        until: Instant::now() + ttl,
        value: value.clone(),
    });
    value
}

#[derive(Deserialize)]
struct CatalogProvider {
    #[serde(default)]
    models: HashMap<String, CatalogModel>,
}

#[derive(Deserialize)]
struct CatalogModel {
    cost: Option<CatalogCost>,
}

#[derive(Deserialize)]
struct CatalogCost {
    input: Option<f64>,
    output: Option<f64>,
}

/// Operators can point `POSTROOM_MODEL_CATALOG_URL` at another copy of the models.dev catalogue
/// allowed by the outbound policy, or set it empty to use provider lists only.
async fn fetch_catalog() -> Result<HashMap<String, Prices>> {
    let address =
        std::env::var("POSTROOM_MODEL_CATALOG_URL").unwrap_or_else(|_| CATALOG_URL.into());
    if address.is_empty() {
        return Ok(HashMap::new());
    }
    let url = url::Url::parse(&address).context("invalid model catalogue address")?;
    let client = crate::outbound::http_client(&url).await?;
    let providers: HashMap<String, CatalogProvider> =
        provider::read(client.get(url), CATALOG_LIMIT).await?;
    Ok(parse_catalog(providers))
}

fn price(value: Option<f64>) -> Option<f64> {
    value.filter(|price| price.is_finite() && *price >= 0.0)
}

fn parse_catalog(providers: HashMap<String, CatalogProvider>) -> HashMap<String, Prices> {
    providers
        .into_iter()
        .map(|(id, provider)| {
            let prices = provider
                .models
                .into_iter()
                .filter_map(|(model, entry)| {
                    let cost = entry.cost?;
                    Some((
                        model,
                        Rates {
                            input: price(cost.input),
                            output: price(cost.output),
                        },
                    ))
                })
                .collect();
            (id, prices)
        })
        .collect()
}

/// The catalogue's provider for an approved provider host.
fn catalog_provider(host: &str) -> Option<&'static str> {
    match host {
        "router.requesty.ai" | "router.eu.requesty.ai" => Some("requesty"),
        "openrouter.ai" => Some("openrouter"),
        "api.openai.com" => Some("openai"),
        _ => None,
    }
}

/// The provider's own catalogue entry, else the model's maker's entry for a routed
/// `maker/model` ID.
fn catalog_rates(catalog: &HashMap<String, Prices>, host: &str, model: &str) -> Option<Rates> {
    let listed = |provider: &str, model: &str| {
        catalog
            .get(provider)?
            .get(model)
            .copied()
            .filter(|rates| rates.input.is_some())
    };
    catalog_provider(host)
        .and_then(|provider| listed(provider, model))
        .or_else(|| {
            let (maker, name) = model.split_once('/')?;
            listed(maker, name)
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_catalogue_prices_for_the_provider_or_the_model_maker() {
        let catalog = parse_catalog(
            serde_json::from_value(serde_json::json!({
                "openai": {"models": {"gpt-fixture": {"cost": {"input": 0.15, "output": 0.6}},
                                      "free-fixture": {}}},
                "openrouter": {"models": {"vendor/routed": {"cost": {"input": 1.0, "output": 2.0}}}}
            }))
            .unwrap(),
        );
        let rates = |input, output| {
            Some(Rates {
                input: Some(input),
                output: Some(output),
            })
        };
        assert_eq!(
            catalog_rates(&catalog, "api.openai.com", "gpt-fixture"),
            rates(0.15, 0.6)
        );
        assert_eq!(
            catalog_rates(&catalog, "openrouter.ai", "vendor/routed"),
            rates(1.0, 2.0)
        );
        assert_eq!(
            catalog_rates(&catalog, "router.requesty.ai", "openai/gpt-fixture"),
            rates(0.15, 0.6)
        );
        assert_eq!(
            catalog_rates(&catalog, "api.openai.com", "free-fixture"),
            None
        );
        assert_eq!(catalog_rates(&catalog, "example.test", "unknown"), None);
    }
}
