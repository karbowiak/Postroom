use crate::{
    ai::{Model, seed, wait_for, worker},
    support::App,
    tags::add_tag,
};
use reqwest::Method;
use serde_json::json;

const WORK: &str = "/api/ai/work";
const RETRY: &str = "/api/ai/work/retry";

#[tokio::test]
async fn work_overview_bounds_redacts_and_scopes_all_work_kinds() {
    let mut app = App::new();
    app.start("--http-only").await;
    let (owner, other) = app.users().await;
    app.get(WORK, None, 401).await;
    let empty = app.get(WORK, Some(&owner), 200).await;
    assert_eq!(empty.as_array().unwrap().len(), 5);
    let db = app.db(Some(&owner)).await;
    sqlx::raw_sql("INSERT INTO work(kind,target,state,error,payload)
        SELECT 'classify','message:'||value,'failed','private response','{\"private\":true}' FROM json_each('[1,2,3,4,5,6]');
        INSERT INTO work(kind,target,state) VALUES ('notify','message:1','queued'),('mirror','draft:5','running'),
        ('keyword','placement:1:tag:1','uncertain'),('highlight','message:1','failed'),('embed','message:1','failed');").execute(&db).await.unwrap();
    let summary = app.get(WORK, Some(&owner), 200).await;
    assert!(!summary.to_string().contains("private"));
    assert_eq!(summary[0]["failed"], 6);
    assert_eq!(summary[0]["problems"].as_array().unwrap().len(), 5);
    assert_eq!(summary[3]["failed"], 1);
    assert_eq!(summary[4]["running"], 1);
    assert_eq!(summary[3]["uncertain"], 1);
    assert_eq!(app.get(WORK, Some(&other), 200).await, empty);
    app.write(
        Method::POST,
        RETRY,
        Some(&owner),
        json!({"kind":"notify"}),
        400,
    )
    .await;
    let input = json!({"kind":"highlight"});
    let (a, b) = tokio::join!(
        app.write(Method::POST, RETRY, Some(&owner), input.clone(), 200),
        app.write(Method::POST, RETRY, Some(&owner), input, 200)
    );
    assert_eq!(
        a["retried"].as_u64().unwrap() + b["retried"].as_u64().unwrap(),
        1
    );
    assert_eq!(
        app.write(
            Method::POST,
            RETRY,
            Some(&owner),
            json!({"kind":"embed","id":1}),
            200
        )
        .await["retried"],
        0
    );
    assert_eq!(
        app.write(
            Method::POST,
            RETRY,
            Some(&owner),
            json!({"kind":"embed"}),
            200
        )
        .await["retried"],
        1
    );
}

#[tokio::test]
async fn retry_only_classifies_eligible_messages_for_this_user() {
    let (peer, provider) = Model::start(false).await;
    let mut app = App::new();
    app.env("POSTROOM_OLLAMA_ORIGINS", peer.origin());
    app.start("--http-only").await;
    let (owner, other) = app.users().await;
    add_tag(&app, &owner, "Invoice").await;
    let db = app.db(Some(&owner)).await;
    seed(&db).await;
    let mut settings = app
        .get("/api/configuration/ai/tagging", Some(&owner), 200)
        .await
        .clone();
    settings["enabled"] = json!(true);
    settings["baseUrl"] = json!(peer.origin());
    app.write(
        Method::PATCH,
        "/api/configuration/ai/tagging",
        Some(&owner),
        settings,
        200,
    )
    .await;
    let saved = app.get("/api/ai/tagging/status", Some(&owner), 200).await;
    sqlx::query("UPDATE messages SET classified_generation=? WHERE id=1")
        .bind(saved["generation"].as_i64().unwrap())
        .execute(&db)
        .await
        .unwrap();
    sqlx::query("INSERT INTO work(kind,target,state,attempts) SELECT 'classify','message:'||id,'failed',3 FROM messages WHERE id IN (1,2,5,6)").execute(&db).await.unwrap();
    for (user, n) in [(&other, 0), (&owner, 4)] {
        assert_eq!(
            app.write(
                Method::POST,
                RETRY,
                Some(user),
                json!({"kind":"classify"}),
                200
            )
            .await["retried"],
            n
        );
    }
    let mut process = worker(&app).await;
    wait_for(&db, "classify").await;
    assert_eq!(provider.count("/api/chat"), 1);
    let ids: Vec<i64> = sqlx::query_scalar("SELECT message_id FROM message_tags")
        .fetch_all(&db)
        .await
        .unwrap();
    assert_eq!(ids, [2]);
    process.terminate().await;
}
