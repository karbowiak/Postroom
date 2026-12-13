//! Settings as dotted keys in one table. Each area of settings is a typed struct (an [`Area`])
//! owned by the module that uses it: its fields are the keys under the area's prefix, and its
//! `Default` is what a missing key means. Values are stored as JSON.

use std::collections::BTreeMap;

use anyhow::{Context, Result};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Map, Value};
use sqlx::SqliteConnection;

/// A group of settings stored under one key prefix, such as `ai.tagging`.
pub(crate) trait Area: Default + Serialize + DeserializeOwned {
    /// The key prefix, without the trailing dot.
    const PREFIX: &'static str;

    /// Fields whose change makes earlier results of this area stale. Saving a change to any of
    /// them bumps `<PREFIX>.generation`, which fences queued work and cached results.
    const GENERATION_FIELDS: &'static [&'static str] = &[];
}

fn key(prefix: &str, field: &str) -> String {
    format!("{prefix}.{field}")
}

/// The stored keys under `prefix`, by field name.
async fn stored(conn: &mut SqliteConnection, prefix: &str) -> Result<BTreeMap<String, Value>> {
    let rows: Vec<(String, String)> =
        sqlx::query_as("SELECT key,value FROM configuration WHERE key GLOB ?")
            .bind(format!("{prefix}.*"))
            .fetch_all(conn)
            .await?;
    rows.into_iter()
        .map(|(key, value)| {
            let field = key[prefix.len() + 1..].to_owned();
            Ok((
                field,
                serde_json::from_str(&value).context("invalid stored setting")?,
            ))
        })
        .collect()
}

fn fields<A: Area>(value: &A) -> Result<Map<String, Value>> {
    match serde_json::to_value(value)? {
        Value::Object(map) => Ok(map),
        _ => anyhow::bail!("settings area {} must serialize to an object", A::PREFIX),
    }
}

/// Read an area: its defaults, overlaid with the keys that were saved. Keys a newer or older
/// struct doesn't know are ignored.
pub(crate) async fn read<A: Area>(conn: &mut SqliteConnection) -> Result<A> {
    let mut map = fields(&A::default())?;
    for (field, value) in stored(conn, A::PREFIX).await? {
        if let Some(slot) = map.get_mut(&field) {
            *slot = value;
        }
    }
    serde_json::from_value(Value::Object(map)).context("invalid stored settings")
}

/// Save an area, writing only the keys that differ from what is stored. Returns the changed field
/// names; a change to a generation field also bumps the area's generation.
pub(crate) async fn write<A: Area>(conn: &mut SqliteConnection, value: &A) -> Result<Vec<String>> {
    let before = fields(&read::<A>(&mut *conn).await?)?;
    let mut changed = Vec::new();
    for (field, value) in fields(value)? {
        if before.get(&field) == Some(&value) {
            continue;
        }
        sqlx::query(
            "INSERT INTO configuration(key,value,updated_at) VALUES (?,?,unixepoch())
             ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
        )
        .bind(key(A::PREFIX, &field))
        .bind(value.to_string())
        .execute(&mut *conn)
        .await?;
        changed.push(field);
    }
    if changed
        .iter()
        .any(|field| A::GENERATION_FIELDS.contains(&field.as_str()))
    {
        bump_generation(conn, A::PREFIX).await?;
    }
    Ok(changed)
}

/// The area's generation: 1 until a generation field first changes.
pub(crate) async fn generation(conn: &mut SqliteConnection, prefix: &str) -> Result<i64> {
    let value: Option<String> = sqlx::query_scalar("SELECT value FROM configuration WHERE key=?")
        .bind(key(prefix, "generation"))
        .fetch_optional(conn)
        .await?;
    Ok(value.and_then(|value| value.parse().ok()).unwrap_or(1))
}

pub(crate) async fn bump_generation(conn: &mut SqliteConnection, prefix: &str) -> Result<i64> {
    let next = generation(&mut *conn, prefix).await? + 1;
    sqlx::query(
        "INSERT INTO configuration(key,value,updated_at) VALUES (?,?,unixepoch())
         ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
    )
    .bind(key(prefix, "generation"))
    .bind(next.to_string())
    .execute(conn)
    .await?;
    Ok(next)
}

#[cfg(test)]
mod tests {
    use serde::Deserialize;

    use super::*;

    #[derive(Debug, Default, PartialEq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase", default)]
    struct Sample {
        enabled: bool,
        model: String,
        threshold: f64,
    }

    impl Area for Sample {
        const PREFIX: &'static str = "ai.sample";
        const GENERATION_FIELDS: &'static [&'static str] = &["model"];
    }

    #[tokio::test]
    async fn areas_read_defaults_write_changes_and_bump_generations() -> Result<()> {
        let db = sqlx::SqlitePool::connect("sqlite::memory:").await?;
        sqlx::migrate!("./migrations/user").run(&db).await?;
        let mut conn = db.acquire().await?;
        assert_eq!(read::<Sample>(&mut conn).await?, Sample::default());
        let mut value = Sample {
            enabled: true,
            ..Sample::default()
        };
        assert_eq!(write(&mut conn, &value).await?, ["enabled"]);
        assert_eq!(generation(&mut conn, Sample::PREFIX).await?, 1);
        value.model = "fixture-model".into();
        assert_eq!(write(&mut conn, &value).await?, ["model"]);
        assert_eq!(generation(&mut conn, Sample::PREFIX).await?, 2);
        assert!(write(&mut conn, &value).await?.is_empty());
        assert_eq!(read::<Sample>(&mut conn).await?, value);
        let keys: Vec<String> = sqlx::query_scalar("SELECT key FROM configuration ORDER BY key")
            .fetch_all(&mut *conn)
            .await?;
        assert_eq!(
            keys,
            [
                "ai.sample.enabled",
                "ai.sample.generation",
                "ai.sample.model"
            ]
        );
        Ok(())
    }
}
