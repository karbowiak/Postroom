use super::*;
use crate::search_ai::{self, EmbeddingSettings, save_embeddings};

async fn fixture(db: &SqlitePool) -> Result<()> {
    sqlx::raw_sql("INSERT INTO accounts(type,label,created_at) VALUES('mail','fixture',0);
        INSERT INTO folders(account_id,path,name,role,uid_validity) VALUES (1,'INBOX','Inbox','inbox',1),(1,'Junk','Junk','junk',1);
        INSERT INTO messages(id,identity,subject,from_address,text,size,body_cached)
        VALUES(1,'a','Fixture','sender@example.test','body',800,1),(2,'b','Schedule','other@example.test','harbour',800,1),
        (3,'c','Ignore','junk@example.test','excluded',800,1),(4,'d','Large','other@example.test','large',20000000,1);
        INSERT INTO placements(message_id,folder_id,uid_validity,uid) VALUES(1,1,1,1),(1,1,1,2),(2,1,1,3),(3,2,1,4),(4,1,1,5);")
        .execute(db).await?;
    sqlx::query("UPDATE messages SET text=? WHERE id=1")
        .bind("é".repeat(1500))
        .execute(db)
        .await?;
    Ok(())
}

async fn settings(store: &Store, user: i64, db: &SqlitePool) -> Snapshot {
    let before = Snapshot::load(store, user, db).await.unwrap();
    assert!(!before.settings.enabled);
    assert!(!has_due(db).await.unwrap());
    let input = EmbeddingSettings {
        enabled: true,
        dimensions: 32,
        ..before.settings.clone()
    };
    assert!(save_embeddings(db, &before, &input, true).await.is_ok());
    Snapshot::load(store, user, db).await.unwrap()
}

fn vector(active: usize) -> Vec<f32> {
    let mut vector = vec![0.0; 32];
    vector[active] = 4.0;
    vector
}

#[tokio::test]
async fn durable_index_ranks_user_scoped_mail_and_excludes_junk() -> Result<()> {
    let root = tempfile::tempdir()?;
    let store = Store::open(root.path().to_owned()).await?;
    store.provision("alice").await?;
    store.provision("bob").await?;
    let db = &store.mailbox(1).await?.db;
    let second = &store.mailbox(2).await?.db;
    fixture(db).await?;
    fixture(second).await?;
    let snapshot = settings(&store, 1, db).await;
    let river = crate::sync::queue(store.clone())?;
    assert!(enqueue_for_user(&store, &river, 1).await?);
    assert!(!enqueue_for_user(&store, &river, 1).await?);
    assert!(!enqueue_for_user(&store, &river, 2).await?);
    let owner: i64 = sqlx::query_scalar("SELECT user_id FROM job_runs")
        .fetch_one(&store.server)
        .await?;
    assert_eq!(owner, 1);
    let passages = prepare(db, &snapshot).await?;
    assert_eq!(passages.len(), 2);
    assert!(prepare(db, &snapshot).await?.is_empty());
    let vectors = passages
        .iter()
        .flat_map(|p| {
            p.chunks
                .iter()
                .map(|text| vector(usize::from(text.contains('é'))))
        })
        .collect();
    finish(db, &snapshot, &passages, Ok(vectors)).await?;
    let mut conn = db.acquire().await?;
    // The corpus is sized from byte lengths: the two-byte é puts one passage over a chunk
    // boundary, so the estimate is one chunk above the three stored.
    assert_eq!(
        (
            corpus(&mut conn).await?.chunks,
            queue(&mut conn).await?.done
        ),
        (4, 3)
    );
    let scope = || QueryBuilder::new("WITH eligible AS (SELECT id FROM messages");
    assert_eq!(rank(&mut conn, scope(), &vector(1)).await?, [1, 2]);
    assert!(
        rank(&mut *second.acquire().await?, scope(), &vector(1))
            .await?
            .is_empty()
    );
    sqlx::query("UPDATE placements SET junk=1 WHERE message_id=1")
        .execute(db)
        .await?;
    assert_eq!(rank(&mut conn, scope(), &vector(1)).await?, [2]);
    let result = semantic_search_with(&store, 1, scope(), async |_, _| Ok(vector(1))).await;
    assert_eq!(
        result.map_err(|_| anyhow::anyhow!("query failed"))?.ids,
        [2]
    );
    assert!(matches!(
        semantic_search_with(&store, 2, scope(), async |_, _| panic!("disabled")).await,
        Err(ApiError(StatusCode::CONFLICT, _))
    ));
    Ok(())
}

#[tokio::test]
async fn vector_index_is_filled_by_the_upgrade_and_kept_in_step() -> Result<()> {
    let root = tempfile::tempdir()?;
    let store = Store::open(root.path().to_owned()).await?;
    store.provision("alice").await?;
    let db = &store.mailbox(1).await?.db;
    fixture(db).await?;
    settings(&store, 1, db).await;
    let mut conn = db.acquire().await?;
    let generation = configuration::generation(&mut conn, EmbeddingSettings::PREFIX).await?;
    // An upgraded mailbox: embeddings stored before the index, its data migration not run.
    sqlx::query("DELETE FROM data_migrations")
        .execute(&mut *conn)
        .await?;
    for (message, active) in [(1, 0), (2, 1)] {
        sqlx::query(
            "INSERT INTO embeddings(message_id,chunk,text,vector,generation) VALUES(?,0,'',?,?)",
        )
        .bind(message)
        .bind(vector_blob(&vector(active)))
        .bind(generation)
        .execute(&mut *conn)
        .await?;
        sqlx::query("UPDATE messages SET embedded_generation=? WHERE id=?")
            .bind(generation)
            .bind(message)
            .execute(&mut *conn)
            .await?;
    }
    let scope = || QueryBuilder::new("WITH eligible AS (SELECT id FROM messages");
    let indexed = async |conn: &mut SqliteConnection| -> Result<Vec<i64>> {
        Ok(
            sqlx::query_scalar("SELECT e.message_id FROM embedding_bits b JOIN embeddings e ON e.rowid=b.rowid ORDER BY 1")
                .fetch_all(conn)
                .await?,
        )
    };
    // Without the index, search reads every vector.
    assert!(!vectors::ready(&mut conn, generation, 32).await?);
    assert_eq!(rank(&mut conn, scope(), &vector(1)).await?, [2, 1]);
    let console = crate::cli::Console::new(crate::cli::Colors::Never);
    crate::upgrade::run(&store, console).await?;
    assert_eq!(indexed(&mut conn).await?, [1, 2]);
    assert!(vectors::ready(&mut conn, generation, 32).await?);
    assert!(!vectors::ready(&mut conn, generation, 16).await?);
    assert_eq!(rank(&mut conn, scope(), &vector(1)).await?, [2, 1]);
    assert_eq!(rank(&mut conn, scope(), &vector(0)).await?, [1, 2]);
    // Recorded once: a second start adds nothing and keeps what is there.
    crate::upgrade::run(&store, console).await?;
    assert_eq!(indexed(&mut conn).await?, [1, 2]);
    // A re-embedded chunk is indexed again; one of another generation leaves the index.
    sqlx::query("UPDATE embeddings SET vector=? WHERE message_id=1")
        .bind(vector_blob(&vector(1)))
        .execute(&mut *conn)
        .await?;
    assert_eq!(indexed(&mut conn).await?, [1, 2]);
    sqlx::query("UPDATE embeddings SET generation=generation+1 WHERE message_id=1")
        .execute(&mut *conn)
        .await?;
    assert_eq!(indexed(&mut conn).await?, [2]);
    assert_eq!(rank(&mut conn, scope(), &vector(0)).await?, [2]);
    // A deleted message's chunks leave with it.
    sqlx::query("DELETE FROM embeddings WHERE message_id=2")
        .execute(&mut *conn)
        .await?;
    assert!(indexed(&mut conn).await?.is_empty());
    // A new generation starts an empty index of its width.
    sqlx::query("UPDATE embeddings SET generation=? WHERE message_id=1")
        .bind(generation)
        .execute(&mut *conn)
        .await?;
    assert_eq!(indexed(&mut conn).await?, [1]);
    assert!(vectors::ensure(&mut conn, generation + 1, 64).await?);
    assert!(indexed(&mut conn).await?.is_empty());
    assert!(!vectors::ready(&mut conn, generation, 32).await?);
    assert!(vectors::ready(&mut conn, generation + 1, 64).await?);
    // Widths that are not whole bytes get no index.
    assert!(!vectors::ensure(&mut conn, generation + 2, 12).await?);
    Ok(())
}

#[tokio::test]
async fn retry_expiry_and_rebuild_do_not_commit_stale_vectors() -> Result<()> {
    let root = tempfile::tempdir()?;
    let store = Store::open(root.path().to_owned()).await?;
    store.provision("alice").await?;
    let db = &store.mailbox(1).await?.db;
    fixture(db).await?;
    let snapshot = settings(&store, 1, db).await;
    let first = prepare(db, &snapshot).await?;
    sqlx::query("UPDATE work SET lease_until=0")
        .execute(db)
        .await?;
    let reclaimed = prepare(db, &snapshot).await?;
    finish(db, &snapshot, &first, Ok(vec![vector(0); 3])).await?;
    finish(db, &snapshot, &reclaimed, Err(anyhow::anyhow!("synthetic"))).await?;
    let mut conn = db.acquire().await?;
    let q = queue(&mut conn).await?;
    assert_eq!((q.retry, q.done), (2, 0));
    sqlx::query("UPDATE work SET attempts=4,due_at=0")
        .execute(db)
        .await?;
    let last = prepare(db, &snapshot).await?;
    finish(db, &snapshot, &last, Err(anyhow::anyhow!("synthetic"))).await?;
    assert_eq!(queue(&mut conn).await?.failed, 2);
    let active = EmbeddingSettings {
        model: "replacement".into(),
        batch_size: 1,
        ..snapshot.settings.clone()
    };
    assert!(save_embeddings(db, &snapshot, &active, false).await.is_ok());
    let new = Snapshot::load(&store, 1, db).await?;
    let pending = prepare(db, &new).await?;
    assert!(save_embeddings(db, &new, &active, true).await.is_ok());
    finish(db, &new, &pending, Ok(vec![vector(1)])).await?;
    assert_eq!(queue(&mut conn).await?.done, 0);
    let new = Snapshot::load(&store, 1, db).await?;
    while has_due(db).await? {
        let batch = prepare(db, &new).await?;
        finish(db, &new, &batch, Ok(vec![vector(1)])).await?;
    }
    assert_eq!(queue(&mut conn).await?.done, 3);
    let paused = EmbeddingSettings {
        enabled: false,
        ..active
    };
    let scope = QueryBuilder::new("WITH eligible AS (SELECT id FROM messages");
    let result = semantic_search_with(&store, 1, scope, async |during, _| {
        assert!(save_embeddings(db, during, &paused, false).await.is_ok());
        Ok(vector(0))
    })
    .await;
    assert!(matches!(result, Err(ApiError(StatusCode::CONFLICT, _))));
    Ok(())
}

#[test]
fn vector_storage_and_chunk_edges() {
    for (length, count) in [(0, 0), (1, 1), (1400, 1), (1401, 2), (2640, 2), (2641, 3)] {
        let chunks = split_chunks(&"🌐".repeat(length));
        assert_eq!(chunks.len(), count);
        assert!(
            chunks
                .iter()
                .all(|chunk| chunk.chars().count() <= CHUNK_SIZE)
        );
    }
    let bytes = vector_blob(&[3.0, 4.0]);
    assert_eq!(bytes.len(), 8);
    assert!((compare_vector(&bytes, &[0.6, 0.8]).unwrap() - 1.0).abs() < 1e-6);
    assert!(compare_vector(&bytes, &[1.0]).is_err());
    let mut heap = BinaryHeap::new();
    for id in (1..=450).rev() {
        keep_best(
            &mut heap,
            Match {
                id,
                score: id as f64,
            },
        );
    }
    assert_eq!(
        heap.into_sorted_vec()
            .iter()
            .map(|row| row.id)
            .collect::<Vec<_>>(),
        (251..=450).rev().collect::<Vec<_>>()
    );
}

#[test]
fn settings_and_work_routes_have_typed_contracts() {
    aide::generate::infer_responses(true);
    let mut spec = aide::openapi::OpenApi::default();
    let _ = search_ai::routes().finish_api(&mut spec);
    let spec = serde_json::to_value(spec).unwrap();
    for (path, method) in [
        ("/api/configuration/ai/provider", "patch"),
        ("/api/ai/models", "get"),
        ("/api/ai/test", "post"),
        ("/api/configuration/ai/embeddings", "get"),
        ("/api/configuration/ai/embeddings", "patch"),
        ("/api/configuration/ai/tagging", "patch"),
        ("/api/configuration/ai/highlights", "patch"),
        ("/api/ai/work", "get"),
        ("/api/ai/work/retry", "post"),
        ("/api/tags", "get"),
        ("/api/messages/{id}/tags", "post"),
    ] {
        let op = &spec["paths"][path][method];
        assert!(
            op["responses"]["200"]["content"]["application/json"]["schema"].is_object(),
            "{path}"
        );
        assert!(op["responses"]["401"].is_object(), "{path}");
        assert!(op["security"][0]["session"].is_array());
        if (method == "patch"
            && matches!(
                path,
                "/api/configuration/ai/provider" | "/api/configuration/ai/embeddings"
            ))
            || path == "/api/ai/test"
        {
            assert!(op["responses"]["502"].is_object(), "{path}");
        }
        if method != "get" {
            assert!(op["requestBody"].is_object());
        }
    }
}
