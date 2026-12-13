use crate::{
    ai::seed,
    support::{App, User},
};
use reqwest::Method;
use serde_json::{Value, json};

pub async fn add_tag(app: &App, user: &User, name: &str) -> i64 {
    app.write(
        Method::POST,
        "/api/tags",
        Some(user),
        json!({"name":name,"color":"blue","description":"Synthetic tag"}),
        200,
    )
    .await["id"]
        .as_i64()
        .unwrap()
}

#[tokio::test]
async fn tag_summary_preserves_order_filters_and_tenant_keyword_counts() {
    let mut app = App::new();
    app.start("--http-only").await;
    let (owner, other) = app.users().await;
    app.get("/api/tags", None, 401).await;
    let tag = add_tag(&app, &owner, "Reading").await;
    let second = add_tag(&app, &owner, "Travel").await;
    assert_eq!(app.get("/api/tags", Some(&other), 200).await, json!([]));
    let db = app.db(Some(&owner)).await;
    seed(&db).await;
    sqlx::raw_sql(
        "UPDATE placements SET keywords=json_array('Category') WHERE message_id=1;
        INSERT INTO message_tags(message_id,tag_id,source,state) VALUES(2,1,'ai','suggested');",
    )
    .execute(&db)
    .await
    .unwrap();
    let order = json!({"previousOrder":[tag,second],"order":[second,tag]});
    app.write(
        Method::PUT,
        "/api/tags/order",
        Some(&owner),
        order.clone(),
        200,
    )
    .await;
    app.write(Method::PUT, "/api/tags/order", Some(&owner), order, 409)
        .await;
    app.write(
        Method::PUT,
        "/api/tags/mirroring/1",
        Some(&owner),
        json!({"enabled":true}),
        200,
    )
    .await;
    let action = json!({"tagId":tag,"action":"apply"});
    app.write(
        Method::POST,
        "/api/messages/1/tags",
        Some(&owner),
        action.clone(),
        200,
    )
    .await;
    app.write(
        Method::POST,
        "/api/messages/1/tags",
        Some(&other),
        action,
        404,
    )
    .await;
    let summary = app.get("/api/tags/summary", Some(&owner), 200).await;
    assert_eq!(summary["tags"][0]["id"], second);
    assert_eq!(summary["tags"][1]["count"], 1);
    assert_eq!(summary["tags"][1]["suggestions"], 1);
    assert_eq!(
        summary["serverKeywords"],
        json!([{"keyword":"Category","count":2}])
    );
    assert_eq!(
        app.get("/api/tags/mirroring", Some(&owner), 200).await[0]["pending"],
        2
    );
    let work: Vec<String> =
        sqlx::query_scalar("SELECT target FROM work WHERE kind='keyword' ORDER BY target")
            .fetch_all(&db)
            .await
            .unwrap();
    assert_eq!(work, ["placement:1:tag:1", "placement:2:tag:1"]);
    sqlx::query("DELETE FROM placements WHERE id=1")
        .execute(&db)
        .await
        .unwrap();
    assert_eq!(
        app.get("/api/messages/1/tags", Some(&owner), 200).await["tags"][1]["selected"],
        1
    );
    let selection = app
        .write(
            Method::POST,
            "/api/tags/selection",
            Some(&owner),
            json!({"messageIds":[1,2,2]}),
            200,
        )
        .await;
    assert_eq!(selection["total"], 2);
    assert_eq!(selection["tags"][1]["suggested"], 1);
    app.write(
        Method::DELETE,
        "/api/tags/1",
        Some(&owner),
        Value::Null,
        409,
    )
    .await;
    app.write(
        Method::DELETE,
        "/api/tags/2",
        Some(&owner),
        Value::Null,
        200,
    )
    .await;
    app.write(
        Method::PUT,
        "/api/tags/mirroring/1",
        Some(&owner),
        json!({"enabled":false}),
        200,
    )
    .await;
    assert_eq!(
        app.get("/api/tags/mirroring", Some(&owner), 200).await[0]["pending"],
        0
    );
}

#[tokio::test]
async fn arrival_hold_ends_on_tagging_or_after_thirty_seconds() {
    let mut app = App::new();
    app.start("--http-only").await;
    let owner = app.register("owner").await;
    add_tag(&app, &owner, "Reading").await;
    let db = app.db(Some(&owner)).await;
    seed(&db).await;
    let mut settings = app
        .get("/api/configuration/ai/tagging", Some(&owner), 200)
        .await
        .clone();
    settings["enabled"] = json!(true);
    app.write(
        Method::PATCH,
        "/api/configuration/ai/tagging",
        Some(&owner),
        settings,
        200,
    )
    .await;
    sqlx::raw_sql("INSERT INTO work(kind,target) VALUES('classify','message:1'),('classify','message:2'),('classify','message:3');
        INSERT INTO message_tags(message_id,tag_id,source,state) SELECT id,1,'manual','accepted' FROM messages WHERE id<=3;
        INSERT INTO work(kind,target,created_at) VALUES('notify','message:1',unixepoch()),('notify','message:2',unixepoch()-30),('notify','message:3',unixepoch());
        UPDATE messages SET classified_generation=(SELECT value FROM configuration WHERE key='ai.tagging.generation') WHERE id=3;").execute(&db).await.unwrap();
    let summary = app.get("/api/tags/summary", Some(&owner), 200).await;
    assert_eq!(summary["tags"][0]["count"], 2);
    sqlx::query("UPDATE work SET state='failed' WHERE target='message:1'")
        .execute(&db)
        .await
        .unwrap();
    assert_eq!(
        app.get("/api/tags/summary", Some(&owner), 200).await["tags"][0]["count"],
        3
    );
}
