use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::{Method, RequestBuilder, Response, header};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::SqlitePool;

use crate::{
    openapi::{elements, names, strings},
    support::{App, User, response, string},
};

const TOKEN: &str = "/api/mcp/token";
const ACCESS: &str = "/api/mcp/access";
const RPC_ACCEPT: &str = "application/json, text/event-stream";
const READ: [&str; 3] = ["mail.read", "calendar.read", "contacts.read"];
pub const CALLBACK: &str = "http://127.0.0.1:49152/callback?kept=1";
pub const VERIFIER: &str = "synthetic-pkce-verifier-ABCDEFGHIJKLMNOPQRSTUVWXYZ";

pub async fn seed_mail(db: &SqlitePool, message: i64, subject: &str) {
    let mut tx = db.begin().await.unwrap();
    sqlx::query("INSERT INTO accounts(id, type, label, email, host, port, security, username, secret, last_synced_at)
        VALUES (1, 'mail', 'Synthetic mailbox', 'fixture@example.test', 'provider.invalid', 993, 'tls', 'synthetic', x'0102', 1700000000)")
        .execute(&mut *tx).await.unwrap();
    sqlx::query("INSERT INTO folders(id, account_id, path, name, selectable, role, uid_validity, message_count)
        VALUES (1, 1, 'INBOX', 'INBOX', 1, 'inbox', 2, 1)")
        .execute(&mut *tx).await.unwrap();
    sqlx::query(
        "INSERT INTO messages(id, identity, subject, from_address, sent_at, snippet, text, has_attachments, size, body_cached)
         VALUES (?, 'fixture', ?, 'sender@example.test', 1700000000, 'Synthetic cached body', 'æ😀 text needle', 1, 42, 1)",
    )
    .bind(message)
    .bind(subject)
    .execute(&mut *tx)
    .await
    .unwrap();
    for query in [
        "INSERT INTO placements(id,message_id,folder_id,uid_validity,uid,sent_at)
         VALUES (?1+1000,?1,1,2,12,1700000000)",
        "INSERT INTO message_addresses(message_id,role,position,address) VALUES (?,'to',0,'fixture@example.test')",
        "INSERT INTO message_search(rowid,subject,sender,recipients,text)
         SELECT id,subject,from_address,'fixture@example.test',text FROM messages WHERE id=?",
        "INSERT INTO attachments(message_id,part,filename,content_type,inline,data)
         VALUES (?,0,'example.txt','text/plain',0,x'78')",
    ] {
        sqlx::query(query)
            .bind(message)
            .execute(&mut *tx)
            .await
            .unwrap();
    }
    tx.commit().await.unwrap();
}

pub fn bearer(app: &App, method: Method, path: &str, token: Option<&str>) -> RequestBuilder {
    let request = app.request(method, path);
    if let Some(token) = token {
        request.bearer_auth(token)
    } else {
        request
    }
}

fn rpc_request(
    app: &App,
    path: &str,
    token: Option<&str>,
    method: &str,
    params: Value,
) -> RequestBuilder {
    let mut message = json!({"jsonrpc": "2.0", "method": method});
    if !method.starts_with("notifications/") {
        message["id"] = json!(17);
    }
    if !params.is_null() {
        message["params"] = params;
    }
    bearer(app, Method::POST, path, token)
        .header(header::ACCEPT, RPC_ACCEPT)
        .json(&message)
}

async fn rpc_response(request: RequestBuilder, status: u16) -> Response {
    let reply = response(request, status).await;
    assert_eq!(reply.headers()[header::CACHE_CONTROL], "no-store");
    assert!(!reply.headers().contains_key("Mcp-Session-Id"));
    reply
}

pub async fn rpc(app: &App, token: &str, method: &str, params: Value) -> Value {
    rpc_response(rpc_request(app, "/mcp", Some(token), method, params), 200)
        .await
        .json()
        .await
        .unwrap()
}

pub async fn tool(app: &App, token: &str, name: &str, args: Value) -> Value {
    let reply = rpc(
        app,
        token,
        "tools/call",
        json!({"name": name, "arguments": args}),
    )
    .await;
    assert_eq!(reply["id"], 17);
    let outcome = reply
        .get("result")
        .unwrap_or_else(|| panic!("tool {name}: {reply}"));
    if let Some(data) = outcome.get("structuredContent") {
        let text: Value = serde_json::from_str(string(&outcome["content"][0]["text"])).unwrap();
        assert_eq!(
            &text, data,
            "tool {name} has inconsistent JSON and text output"
        );
    }
    outcome.clone()
}

pub async fn enable(app: &App, user: &User) {
    app.write(
        Method::PATCH,
        ACCESS,
        Some(user),
        json!({"enabled":true}),
        200,
    )
    .await;
}

pub async fn issue(app: &App, user: &User, options: Value, scopes: &[&str]) -> String {
    enable(app, user).await;
    let reply = response(
        app.mutation(Method::POST, TOKEN, Some(user)).json(&options),
        200,
    )
    .await;
    assert_eq!(reply.headers()[header::CACHE_CONTROL], "no-store");
    let data: Value = reply.json().await.unwrap();
    assert_eq!(data["scopes"], json!(scopes));
    string(&data["token"]).to_owned()
}

pub async fn oauth_client(app: &App) -> String {
    let client = app
        .write(
            Method::POST,
            "/oauth/register",
            None,
            json!({
                "redirect_uris": [CALLBACK], "client_name": "Acceptance tests",
            }),
            201,
        )
        .await;
    string(&client["client_id"]).to_owned()
}

pub async fn oauth_access(app: &App, user: &User, client: &str, scopes: &[&str]) -> String {
    enable(app, user).await;
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(VERIFIER));
    let approval = app
        .write(
            Method::POST,
            "/api/oauth/approve",
            Some(user),
            json!({
                "client_id": client, "redirect_uri": CALLBACK, "response_type": "code",
                "code_challenge": challenge, "code_challenge_method": "S256",
                "scope": scopes.join(" "), "grantedScopes": scopes,
            }),
            200,
        )
        .await;
    let redirect = url::Url::parse(string(&approval["redirect"])).unwrap();
    let (_, code) = redirect
        .query_pairs()
        .find(|(key, _)| key == "code")
        .unwrap();
    let token = app.write(Method::POST, "/oauth/token", None, json!({
        "client_id": client, "redirect_uri": CALLBACK, "grant_type": "authorization_code",
        "code": code, "code_verifier": VERIFIER, "resource": format!("{}/mcp", app.origin()),
    }), 200).await;
    string(&token["access_token"]).to_owned()
}

async fn transport(app: &App, alice: &User, token: &str, stray: &str) {
    let info = json!({"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "fixture", "version": "1"}});
    for path in ["/mcp", "/mcp/", "/"] {
        let error = rpc_response(
            rpc_request(app, path, None, "initialize", info.clone()),
            401,
        )
        .await;
        let challenge = error.headers()[header::WWW_AUTHENTICATE].to_str().unwrap();
        assert!(challenge.starts_with("Bearer "));
        assert!(challenge.contains(&format!(
            "resource_metadata=\"{}/.well-known/oauth-protected-resource/mcp\"",
            app.origin()
        )));
        assert_eq!(
            error.json::<Value>().await.unwrap()["error"]["code"],
            -32000
        );
        let denied = rpc_response(
            rpc_request(app, path, Some(stray), "initialize", info.clone())
                .header(header::COOKIE, &alice.cookie),
            401,
        )
        .await;
        assert!(
            denied.headers()[header::WWW_AUTHENTICATE]
                .to_str()
                .unwrap()
                .contains("error=\"invalid_token\"")
        );
    }
    rpc_response(
        rpc_request(app, "/mcp", None, "initialize", info.clone())
            .header(header::COOKIE, &alice.cookie),
        401,
    )
    .await;
    let initialized: Value = rpc_response(
        rpc_request(app, "/", Some(token), "initialize", info.clone()),
        200,
    )
    .await
    .json()
    .await
    .unwrap();
    assert_eq!(initialized["id"], 17);
    assert_eq!(initialized["result"]["serverInfo"]["name"], "Postroom");
    assert_eq!(initialized["result"]["protocolVersion"], "2025-03-26");
    assert!(string(&initialized["result"]["instructions"]).contains("untrusted"));
    // mail_search uses mail_api::fts_term: every word as a prefix, in any order.
    assert!(
        string(&initialized["result"]["instructions"])
            .contains("every query word as a word prefix, in any order")
    );
    let mut obsolete = info;
    obsolete["protocolVersion"] = json!("2000-01-01");
    assert_eq!(
        rpc(app, token, "initialize", obsolete).await["result"]["protocolVersion"],
        "2025-11-25"
    );
    let notified = rpc_response(
        rpc_request(
            app,
            "/mcp",
            Some(token),
            "notifications/initialized",
            Value::Null,
        ),
        202,
    )
    .await;
    assert!(notified.bytes().await.unwrap().is_empty());
    rpc_response(
        rpc_request(app, "/mcp", Some(token), "ping", Value::Null)
            .header("MCP-Protocol-Version", "2000-01-01"),
        400,
    )
    .await;
    response(app.request(Method::GET, "/mcp"), 401).await;
    for method in [Method::GET, Method::DELETE] {
        response(bearer(app, method, "/mcp", Some(token)), 405).await;
    }
    for (body, status) in [
        ("invalid".to_owned(), 400),
        (r#"[{"jsonrpc":"2.0"}]"#.to_owned(), 400),
        (" ".repeat(65537), 413),
    ] {
        response(
            bearer(app, Method::POST, "/mcp", Some(token))
                .header(header::CONTENT_TYPE, "application/json")
                .body(body),
            status,
        )
        .await;
    }
    let rejected = bearer(app, Method::POST, "/mcp", Some(token))
        .header(header::ACCEPT, "application/json;q=0, */*")
        .json(&json!({"jsonrpc":"2.0","id":17,"method":"ping"}));
    rpc_response(rejected, 406).await;
    rpc_response(
        rpc_request(app, "/mcp", Some(token), "ping", Value::Null)
            .header(header::ORIGIN, "https://untrusted.invalid"),
        403,
    )
    .await;
    let preflight = response(
        app.request(Method::OPTIONS, "/mcp")
            .header(header::ORIGIN, app.origin())
            .header(header::ACCESS_CONTROL_REQUEST_METHOD, "POST"),
        204,
    )
    .await;
    assert_eq!(
        preflight.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN],
        app.origin()
    );
}

async fn tools(app: &App, token: &str, scopes: &[&str]) -> Vec<Value> {
    let reply = rpc(app, token, "tools/list", Value::Null).await;
    let tools = elements(&reply["result"]["tools"]);
    assert_eq!(
        tools
            .iter()
            .map(|tool| string(&tool["_meta"]["postroom/scope"]))
            .collect::<std::collections::BTreeSet<_>>(),
        scopes.iter().copied().collect()
    );
    tools.to_vec()
}

async fn ping_status(app: &App, token: &str, status: u16) {
    rpc_response(
        rpc_request(app, "/mcp", Some(token), "ping", Value::Null),
        status,
    )
    .await;
}

#[tokio::test]
async fn mcp_transport_personal_tokens_and_cached_mail() {
    let mut app = App::new();
    // A bearer credential that no sign-in method issued.
    let stray = "pr_00000000000000000000000000000000";
    app.start("--http-only").await;
    let (alice, bob) = app.users().await;
    let server = app.db(None).await;
    let bob_id: i64 = bob.id.parse().unwrap();
    let alice_id: i64 = alice.id.parse().unwrap();

    let spec = app.get("/openapi.json", None, 200).await;
    assert_eq!(
        names(&spec["paths"][ACCESS]),
        ["get", "patch"].into_iter().collect()
    );
    assert_eq!(
        names(&spec["paths"][TOKEN]),
        ["get", "post", "delete"].into_iter().collect()
    );
    response(app.request(Method::GET, "/"), 307).await;
    assert_eq!(
        app.get("/.well-known/oauth-protected-resource/mcp", None, 200)
            .await["resource"],
        format!("{}/mcp", app.origin())
    );
    assert_eq!(
        app.get(ACCESS, Some(&alice), 200).await,
        json!({"enabled": false})
    );
    assert_eq!(
        app.get(TOKEN, Some(&alice), 200).await,
        json!({"personalToken": null})
    );
    response(bearer(&app, Method::GET, TOKEN, Some(stray)), 401).await;
    response(
        app.request(Method::POST, TOKEN)
            .header(header::COOKIE, &alice.cookie)
            .json(&json!({})),
        403,
    )
    .await;
    for invalid in [json!({"admin": true}), json!({"write": "yes"})] {
        app.write(Method::POST, TOKEN, Some(&alice), invalid, 400)
            .await;
    }
    let alice_token = issue(&app, &alice, json!({}), &READ).await;
    let bob_token = issue(&app, &bob, json!({}), &READ).await;
    assert_ne!(alice_token, bob_token);
    sqlx::query("UPDATE personal_tokens SET scopes='mail.read' WHERE user_id=?")
        .bind(bob_id)
        .execute(&server)
        .await
        .unwrap();
    let (digest, used): (Vec<u8>, Option<i64>) =
        sqlx::query_as("SELECT token_digest,last_used_at FROM personal_tokens WHERE user_id=?")
            .bind(alice_id)
            .fetch_one(&server)
            .await
            .unwrap();
    assert_eq!(digest, Sha256::digest(alice_token.as_bytes()).to_vec());
    assert_eq!(used, None);
    for path in [TOKEN, ACCESS] {
        response(bearer(&app, Method::GET, path, Some(&alice_token)), 401).await;
    }
    transport(&app, &alice, &alice_token, stray).await;

    let listed = tools(&app, &alice_token, &READ).await;
    assert!(
        listed
            .iter()
            .all(|tool| tool["annotations"]["readOnlyHint"] == true)
    );
    let mail: Vec<_> = listed
        .iter()
        .filter(|tool| tool["_meta"]["postroom/scope"] == "mail.read")
        .collect();
    assert_eq!(
        mail.iter()
            .map(|tool| string(&tool["name"]))
            .collect::<std::collections::BTreeSet<_>>(),
        [
            "index_status",
            "mail_folders",
            "mail_search",
            "mail_get",
            "mail_inspect",
            "mail_attachment_get",
            "mail_action_status",
            "mail_sync",
            "mail_drafts",
            "mail_tags",
            "mail_labels_selection",
        ]
        .into_iter()
        .collect()
    );
    // mail_labels_selection returns bundleCounts, so its description must not call them unavailable.
    let labels = mail
        .iter()
        .find(|tool| tool["name"] == "mail_labels_selection")
        .unwrap();
    assert!(string(&labels["description"]).contains("per-tag bundle counts"));
    assert!(!string(&labels["description"]).contains("Per-bundle aggregation"));
    for tool in mail {
        assert_eq!(tool["inputSchema"]["type"], "object");
        assert_eq!(tool["outputSchema"]["type"], "object");
        assert_eq!(tool["inputSchema"]["additionalProperties"], false);
    }
    for token in [&alice_token, &bob_token] {
        assert_eq!(
            tool(&app, token, "index_status", json!({})).await["structuredContent"]["indexedMessages"],
            0
        );
    }
    seed_mail(&app.db(Some(&alice)).await, 101, "Alice project").await;
    seed_mail(&app.db(Some(&bob)).await, 202, "Bob project").await;
    cached_mail(&app, &alice_token, &bob_token, &alice, &server).await;

    let metadata = app.get(TOKEN, Some(&alice), 200).await["personalToken"].clone();
    assert!(metadata["lastUsedAt"].as_i64().unwrap() >= metadata["createdAt"].as_i64().unwrap());
    assert!(metadata.get("token").is_none());
    assert_eq!(metadata["scopes"], json!(READ));
    app.write(
        Method::PATCH,
        ACCESS,
        Some(&alice),
        json!({"enabled": false}),
        200,
    )
    .await;
    ping_status(&app, &alice_token, 403).await;
    ping_status(&app, &bob_token, 200).await;
    app.write(
        Method::PATCH,
        ACCESS,
        Some(&alice),
        json!({"enabled": true}),
        200,
    )
    .await;
    ping_status(&app, &alice_token, 200).await;
    sqlx::query("UPDATE users SET disabled_at=1 WHERE id=?")
        .bind(bob_id)
        .execute(&server)
        .await
        .unwrap();
    ping_status(&app, &bob_token, 401).await;
    app.get(TOKEN, Some(&bob), 401).await;
    let replacement_scopes = [&READ[..], &["mail.write", "mail.send", "calendar.write"]].concat();
    let replacement = issue(
        &app,
        &alice,
        json!({"send": true, "calendarWrite": true}),
        &replacement_scopes,
    )
    .await;
    assert_ne!(replacement, alice_token);
    ping_status(&app, &alice_token, 401).await;
    ping_status(&app, &replacement, 200).await;
    tools(&app, &replacement, &replacement_scopes).await;
    let denied = tool(&app, &replacement, "contacts_create", json!({})).await;
    assert!(string(&denied["content"][0]["text"]).contains("needs contacts.write"));
    let contact_scopes = [&READ[..], &["mail.write", "contacts.write"]].concat();
    let contacts = issue(
        &app,
        &alice,
        json!({"write": true, "contactsWrite": true}),
        &contact_scopes,
    )
    .await;
    ping_status(&app, &replacement, 401).await;
    tools(&app, &contacts, &contact_scopes).await;
    assert_eq!(
        strings(&app.get(TOKEN, Some(&alice), 200).await["personalToken"]["scopes"]),
        contact_scopes.iter().copied().collect()
    );
    for revoked in [true, false] {
        let reply: Value = response(app.mutation(Method::DELETE, TOKEN, Some(&alice)), 200)
            .await
            .json()
            .await
            .unwrap();
        assert_eq!(reply, json!({"revoked": revoked}));
    }
    ping_status(&app, &contacts, 401).await;
    // Access and token changes are in the audit log; a revocation that found no token is not.
    let alice_email = string(&app.get("/api/account", Some(&alice), 200).await["email"]).to_owned();
    let audited: Vec<(String, String)> = sqlx::query_as(
        "SELECT action, detail FROM audit_log WHERE actor_email=? AND action GLOB '[mt][co]*' ORDER BY id",
    )
    .bind(&alice_email)
    .fetch_all(&server)
    .await
    .unwrap();
    let actions: Vec<&str> = audited.iter().map(|(action, _)| action.as_str()).collect();
    assert_eq!(
        actions,
        [
            "mcp.enable",
            "token.create",
            "mcp.disable",
            "mcp.enable",
            "token.create",
            "token.create",
            "token.revoke"
        ]
    );
    assert_eq!(audited[1].1, READ.join(" "));
}

async fn cached_mail(app: &App, owner: &str, other: &str, alice: &User, server: &SqlitePool) {
    assert_eq!(
        tool(app, owner, "index_status", json!({})).await["structuredContent"]["indexedMessages"],
        1
    );
    let folders = tool(app, owner, "mail_folders", json!({})).await;
    assert_eq!(folders["structuredContent"]["folders"][0]["name"], "INBOX");
    assert_eq!(
        folders["structuredContent"]["folders"][0]["indexedMessages"],
        1
    );
    let found = tool(
        app,
        owner,
        "mail_search",
        json!({"query":"text needle","accountId":1,"folder":"INBOX"}),
    )
    .await;
    assert_eq!(
        elements(&found["structuredContent"]["items"])
            .iter()
            .map(|item| string(&item["subject"]))
            .collect::<Vec<_>>(),
        ["Alice project"]
    );
    let hit = &found["structuredContent"]["items"][0];
    assert_eq!(hit["id"], 101);
    assert_eq!(hit["placementId"], 1101);
    for (token, query) in [(owner, "Bob"), (other, "Alice")] {
        assert_eq!(
            tool(app, token, "mail_search", json!({"query":query})).await["structuredContent"]["items"],
            json!([])
        );
    }
    for (token, id) in [(owner, 202), (other, 101)] {
        assert_eq!(
            tool(app, token, "mail_get", json!({"id":id})).await["isError"],
            true
        );
    }
    assert_eq!(
        tool(app, owner, "mail_search", json!({"mode":"semantic"})).await["isError"],
        true
    );
    let detail =
        tool(app, owner, "mail_get", json!({"id":101,"length":2})).await["structuredContent"]
            .clone();
    assert_eq!(detail["text"], "æ😀");
    assert_eq!(detail["nextOffset"], 2);
    assert_eq!(detail["placements"][0]["unread"], true);
    assert_eq!(detail["placements"][0]["placementId"], 1101);
    assert_eq!(detail["recipients"], json!(["fixture@example.test"]));
    assert_eq!(
        detail["attachments"],
        json!([{"partIndex":0,"filename":"example.txt","mediaType":"text/plain","inline":false,"size":1}])
    );
    assert_eq!(
        tool(app, owner, "mail_get", json!({"id":101,"offset":2})).await["structuredContent"]["text"],
        " text needle"
    );
    assert_eq!(
        tool(
            app,
            owner,
            "mail_attachment_get",
            json!({"id":101,"index":0,"length":1})
        )
        .await["structuredContent"],
        json!({
            "filename":"example.txt","contentType":"text/plain","size":1,"encoding":"base64","data":"eA==",
            "offset":0,"nextOffset":null,"text":"x"
        })
    );
    assert_eq!(
        tool(
            app,
            other,
            "mail_attachment_get",
            json!({"id":101,"index":0})
        )
        .await["isError"],
        true
    );
    assert_eq!(
        tool(
            app,
            owner,
            "mail_search",
            json!({"unread":true,"sender":"sender@example.test"})
        )
        .await["structuredContent"]["items"][0]["id"],
        101
    );
    assert_eq!(
        tool(app, owner, "mail_search", json!({"unread":false})).await["structuredContent"]["items"],
        json!([])
    );
    assert_eq!(
        tool(
            app,
            owner,
            "mail_search",
            json!({"collection":"sent","folder":"INBOX"})
        )
        .await["isError"],
        true
    );
    let fallback = tool(
        app,
        owner,
        "mail_search",
        json!({"query":"needle","mode":"hybrid"}),
    )
    .await["structuredContent"]
        .clone();
    assert_eq!(fallback["mode"], "keyword");
    assert!(!elements(&fallback["warnings"]).is_empty());
    assert_eq!(
        elements(&fallback["items"])
            .iter()
            .map(|item| item["id"].as_i64().unwrap())
            .collect::<Vec<_>>(),
        [101]
    );
    assert_eq!(
        tool(app, owner, "mail_action_status", json!({})).await["structuredContent"],
        json!({"actions":[]})
    );
    assert_eq!(
        tool(app, owner, "mail_drafts", json!({})).await["structuredContent"],
        json!({"drafts":[]})
    );
    let scheduled = tool(app, owner, "mail_sync", json!({})).await;
    let [job] = elements(&scheduled["structuredContent"]["jobIds"]) else {
        panic!("{scheduled}")
    };
    let actor: i64 = sqlx::query_scalar("SELECT user_id FROM job_runs WHERE job_id=?")
        .bind(job.as_i64().unwrap())
        .fetch_one(server)
        .await
        .unwrap();
    assert_eq!(actor.to_string(), alice.id);
    let tag = app
        .write(
            Method::POST,
            "/api/tags",
            Some(alice),
            json!({"name":"Fixture tag","color":"teal","bundle":true}),
            200,
        )
        .await;
    assert_eq!(
        tool(app, owner, "mail_tags", json!({})).await["structuredContent"],
        json!({"tags":[tag]})
    );
    assert_eq!(
        tool(app, other, "mail_tags", json!({})).await["structuredContent"],
        json!({"tags":[]})
    );
    for name in ["calendar_list", "contacts_address_books"] {
        assert_ne!(tool(app, owner, name, json!({})).await["isError"], true);
    }
    for (token, name, scope) in [
        (other, "calendar_list", "calendar.read"),
        (owner, "mail_send", "mail.send"),
        (owner, "mail_draft_create", "mail.write"),
        (owner, "calendar_create", "calendar.write"),
        (owner, "contacts_create", "contacts.write"),
    ] {
        let denied = tool(app, token, name, json!({})).await;
        assert_eq!(denied["isError"], true);
        assert!(string(&denied["content"][0]["text"]).contains(&format!("needs {scope}")));
    }
    assert_eq!(
        rpc(app, owner, "tools/call", json!({"name":"unknown_tool"})).await["error"]["code"],
        -32602
    );
}
