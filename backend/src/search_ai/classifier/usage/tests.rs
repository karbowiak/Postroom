use anyhow::Result;
use serde_json::{json, to_value};

use super::*;

#[tokio::test]
async fn usage_windows_use_inclusive_bounds_and_preserve_missing_costs() -> Result<()> {
    let pool = SqlitePool::connect("sqlite::memory:").await?;
    sqlx::migrate!("./migrations/user").run(&pool).await?;
    let db = &pool;
    let now = 1_800_000_000_123;
    let day = now - DAY_MS;
    let month = now - 30 * DAY_MS;

    for (purpose, at) in [
        (UsagePurpose::Embed, month - 1),
        (UsagePurpose::Embed, month),
        (UsagePurpose::Search, day - 1),
        (UsagePurpose::Search, day),
        (UsagePurpose::Classify, now),
        (UsagePurpose::Test, now + 1),
    ] {
        save_measurement(
            db,
            Measurement {
                purpose,
                provider: Provider::OpenAi,
                model: "synthetic",
                duration_ms: 2,
                items: if matches!(purpose, UsagePurpose::Embed) {
                    3
                } else {
                    1
                },
                usage: ModelUsage {
                    input_tokens: Some(4),
                    output_tokens: None,
                    cost: matches!(purpose, UsagePurpose::Classify).then_some(0.25),
                },
                ok: !matches!(purpose, UsagePurpose::Classify),
            },
            at,
        )
        .await?;
    }
    let usage = to_value(windows(db, now).await?)?;
    assert_eq!(
        usage["day"],
        json!({
            "requests": 2, "failed": 1, "items": 2, "durationMs": 4,
            "inputTokens": 8, "outputTokens": null, "cost": 0.25
        })
    );
    assert_eq!(
        usage["month"],
        json!({
            "requests": 4, "failed": 1, "items": 6, "durationMs": 8,
            "inputTokens": 16, "outputTokens": null, "cost": 0.25
        })
    );
    assert_eq!(usage["models"][0]["lastAt"], now);
    assert_eq!(usage["models"][1]["lastAt"], day);
    assert_eq!(usage["models"][2]["lastAt"], month);
    assert_eq!(usage["models"][2]["cost"], serde_json::Value::Null);
    let aggregate = usage_summary(db)
        .await
        .map_err(|_| anyhow::anyhow!("aggregate failed"))?;
    assert_eq!(aggregate.len(), 4);
    let events: i64 = sqlx::query_scalar("SELECT count(*) FROM live_events WHERE topic='ai-usage'")
        .fetch_one(db)
        .await?;
    assert_eq!(events, 6);
    sqlx::raw_sql(
        "CREATE TRIGGER reject_usage_event BEFORE INSERT ON live_events
         WHEN new.topic='ai-usage' BEGIN SELECT RAISE(ABORT,'synthetic usage event failure'); END;",
    )
    .execute(db)
    .await?;
    let save = save_measurement(
        db,
        Measurement {
            purpose: UsagePurpose::Test,
            provider: Provider::Ollama,
            model: "synthetic",
            duration_ms: 1,
            items: 1,
            usage: ModelUsage::default(),
            ok: true,
        },
        now,
    )
    .await;
    assert!(save.is_err());
    assert_eq!(to_value(windows(db, now).await?)?, usage);
    Ok(())
}
