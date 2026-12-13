use anyhow::Result;
use riverqueue::database::begin_sqlite_write;
use sqlx::{SqliteConnection, SqlitePool, types::Json as SqlJson};

use super::{
    CLASSIFIED_SENSITIVE, Source,
    candidates::Candidates,
    message_text::Excerpt,
    practical,
    settings::{HighlightMode, HighlightSettings, Quota},
};
use crate::{
    db::configuration::{self, Area},
    search_ai::{highlight_provider, queue::Claim},
    storage::Store,
};

async fn reserve_text(conn: &mut SqliteConnection) -> Result<bool> {
    let today = crate::auth::now() / 86_400_000;
    let mut quota = configuration::read::<Quota>(conn).await?;
    if quota.text_request_day != today {
        quota.text_request_day = today;
        quota.text_requests = 0;
    }
    if quota.text_requests >= 100 {
        return Ok(false);
    }
    quota.text_requests += 1;
    configuration::write(conn, &quota).await?;
    Ok(true)
}

async fn eligible(conn: &mut SqliteConnection, source: &Source, generation: i64) -> Result<bool> {
    let mut sql = sqlx::QueryBuilder::new(
        "SELECT EXISTS(SELECT 1 FROM messages s JOIN highlights h ON h.message_id=s.id
        WHERE s.id=? AND (h.model_generation IS NOT ? OR h.model_facts IS NULL)
        AND NOT EXISTS(SELECT 1 FROM json_each(h.facts) f WHERE json_extract(f.value,'$.kind')<>'documents')
        AND NOT ",
    );
    sql.push(CLASSIFIED_SENSITIVE).push(")");
    Ok(sql
        .build_query_scalar()
        .bind(source.id)
        .bind(generation)
        .fetch_one(conn)
        .await?)
}

pub(super) async fn process(
    store: &Store,
    user: i64,
    db: &SqlitePool,
    claim: &Claim,
    source: &Source,
) -> Result<()> {
    let mut tx = begin_sqlite_write(db).await?;
    let settings = configuration::read::<HighlightSettings>(&mut tx).await?;
    let generation = configuration::generation(&mut tx, HighlightSettings::PREFIX).await?;
    if !settings.enabled
        || !eligible(&mut tx, source, generation).await?
        || !source.current(&mut tx).await?
    {
        claim.finish(&mut tx).await?;
        tx.commit().await?;
        return Ok(());
    }
    let selection = match settings.mode {
        HighlightMode::CandidateMetadata
            if source.subject.chars().count() <= 512 && source.text.chars().count() <= 8000 =>
        {
            Candidates::from_mail(&source.subject, &source.text).map(Request::Metadata)
        }
        HighlightMode::CandidateMetadata => None,
        HighlightMode::MessageText => {
            Excerpt::from_mail(&source.subject, &source.text).map(Request::Text)
        }
    };
    let model = highlight_provider::load(&mut tx, settings.chat_model).await?;
    let Some(selection) = selection.filter(|_| model.approved()) else {
        claim.finish(&mut tx).await?;
        tx.commit().await?;
        return Ok(());
    };
    if settings.mode == HighlightMode::MessageText && !reserve_text(&mut tx).await? {
        let tomorrow = (crate::auth::now() / 86_400_000 + 1) * 86400;
        sqlx::query("UPDATE highlights SET retry_at=? WHERE message_id=?")
            .bind(tomorrow)
            .bind(source.id)
            .execute(&mut *tx)
            .await?;
        claim
            .retry(&mut tx, "Daily text quota reached.", Some(tomorrow))
            .await?;
        tx.commit().await?;
        return Ok(());
    }
    tx.commit().await?;
    let outcome = match selection {
        Request::Metadata(candidates) => model
            .select(store, user, &candidates.descriptors())
            .await
            .map(|response| candidates.selected(&response)),
        Request::Text(excerpt) => model
            .infer(store, user, &excerpt)
            .await
            .map(|response| practical::text_fact(&excerpt, &response)),
    };
    let mut tx = begin_sqlite_write(db).await?;
    if !claim.current(&mut tx).await? {
        return Ok(());
    }
    let current = configuration::generation(&mut tx, HighlightSettings::PREFIX).await?;
    if generation != current || !source.current(&mut tx).await? {
        claim.reschedule(&mut tx, current).await?;
    } else if !eligible(&mut tx, source, generation).await? {
        claim.finish(&mut tx).await?;
    } else {
        match outcome {
            Ok(fact) => {
                let visible = fact.is_some();
                sqlx::query(
                    "UPDATE highlights SET model_generation=?,model_facts=?,attempts=0,retry_at=NULL WHERE message_id=?",
                )
                .bind(generation)
                .bind(SqlJson(fact.into_iter().collect::<Vec<_>>()))
                .bind(source.id)
                .execute(&mut *tx)
                .await?;
                claim.finish(&mut tx).await?;
                if visible {
                    crate::live::publish(&mut *tx, crate::live::Topic::Mail).await?;
                }
            }
            Err(_) => {
                let attempts: i64 = sqlx::query_scalar(
                    "UPDATE highlights SET model_generation=?,model_facts=NULL,attempts=attempts+1 WHERE message_id=? RETURNING attempts",
                )
                .bind(generation)
                .bind(source.id)
                .fetch_one(&mut *tx)
                .await?;
                let retry = (attempts < 3).then_some(crate::auth::now() / 1000 + 60 * attempts);
                sqlx::query("UPDATE highlights SET retry_at=? WHERE message_id=?")
                    .bind(retry)
                    .bind(source.id)
                    .execute(&mut *tx)
                    .await?;
                claim
                    .retry(&mut tx, "Highlight request failed.", retry)
                    .await?;
            }
        }
    }
    tx.commit().await?;
    Ok(())
}

enum Request {
    Metadata(Candidates),
    Text(Excerpt),
}
