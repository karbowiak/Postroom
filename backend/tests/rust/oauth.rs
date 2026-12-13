use std::collections::{BTreeMap, BTreeSet};

use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use reqwest::{Method, Response, header};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::{
    mcp::{CALLBACK, VERIFIER, bearer, oauth_access, oauth_client, rpc, seed_mail, tool},
    openapi::{elements, members, names, strings},
    support::{App, User, response, string},
};

const METADATA: &str = "/.well-known/oauth-protected-resource/mcp";
const GRANTS: &str = "/api/mcp/grants";
const SCOPES: [&str; 7] = [
    "calendar.read",
    "calendar.write",
    "contacts.read",
    "contacts.write",
    "mail.read",
    "mail.send",
    "mail.write",
];

fn query(payload: &Value) -> String {
    let mut serializer = url::form_urlencoded::Serializer::new(String::new());
    for (key, value) in members(payload) {
        if value.is_string() {
            serializer.append_pair(key, string(value));
        }
        for item in elements(value) {
            serializer.append_pair(key, string(item));
        }
    }
    serializer.finish()
}

fn replace(base: &Value, changes: Value) -> Value {
    let mut result = base.clone();
    result
        .as_object_mut()
        .unwrap()
        .extend(changes.as_object().unwrap().clone());
    result
}

async fn discover(app: &App) {
    let meta = response(
        app.request(Method::GET, METADATA)
            .header(header::HOST, "spoof.invalid")
            .header(header::ORIGIN, "https://chatgpt.com"),
        200,
    )
    .await;
    assert_eq!(
        meta.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN],
        "https://chatgpt.com"
    );
    let meta: Value = meta.json().await.unwrap();
    assert_eq!(meta["resource"], format!("{}/mcp", app.origin()));
    assert_eq!(meta["authorization_servers"], json!([app.origin()]));
    assert_eq!(
        strings(&meta["scopes_supported"]),
        SCOPES.into_iter().collect()
    );
    assert_eq!(
        app.get("/.well-known/oauth-protected-resource", None, 200)
            .await,
        meta
    );
    let wrong = response(
        app.request(Method::GET, METADATA)
            .header(header::ORIGIN, "https://other.invalid"),
        200,
    )
    .await;
    assert!(
        !wrong
            .headers()
            .contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN)
    );
    let issuer = app
        .get("/.well-known/oauth-authorization-server", None, 200)
        .await;
    assert_eq!(issuer["issuer"], app.origin());
    assert_eq!(
        issuer["authorization_endpoint"],
        format!("{}/oauth/authorize", app.origin())
    );
    assert_eq!(issuer["code_challenge_methods_supported"], json!(["S256"]));
    assert_eq!(
        issuer["authorization_response_iss_parameter_supported"],
        true
    );
    assert_eq!(
        issuer["token_endpoint_auth_methods_supported"],
        json!(["none"])
    );
    assert_eq!(
        app.get("/.well-known/openid-configuration", None, 200)
            .await,
        issuer
    );
    for (method, path, status) in [
        (
            Method::GET,
            "/.well-known/oauth-authorization-server/mcp",
            404,
        ),
        (Method::OPTIONS, "/oauth/token", 204),
    ] {
        let reply = response(
            app.request(method, path)
                .header(header::ORIGIN, "https://claude.ai"),
            status,
        )
        .await;
        assert_eq!(
            reply.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN],
            "https://claude.ai"
        );
        if status == 204 {
            assert_eq!(
                reply.headers()[header::ACCESS_CONTROL_ALLOW_METHODS],
                "POST"
            );
        }
    }
    let challenge = ping(app, "/mcp", None, 401).await;
    assert!(
        challenge.headers()[header::WWW_AUTHENTICATE]
            .to_str()
            .unwrap()
            .contains(&format!("resource_metadata=\"{}{METADATA}\"", app.origin()))
    );
}

async fn ping(app: &App, path: &str, token: Option<&str>, status: u16) -> Response {
    response(
        bearer(app, Method::POST, path, token)
            .header(header::ACCEPT, "application/json, text/event-stream")
            .json(&json!({"jsonrpc":"2.0","id":17,"method":"ping"})),
        status,
    )
    .await
}

fn contract(spec: &Value) {
    let routes = &spec["paths"];
    for path in ["/mcp", "/mcp/", "/"] {
        let post = &routes[path]["post"];
        assert!(
            post["requestBody"]["content"]
                .get("application/json")
                .is_some()
        );
        assert!(
            post["responses"]["200"]["content"]
                .get("application/json")
                .is_some()
        );
        assert!(post["responses"]["202"].get("content").is_none());
        assert!(routes[path].get("options").is_some());
    }
    assert_eq!(
        names(&routes["/oauth/token"]["post"]["requestBody"]["content"]),
        ["application/json", "application/x-www-form-urlencoded"]
            .into_iter()
            .collect()
    );
    assert_eq!(
        routes["/oauth/register"]["post"]["operationId"],
        "postOauthRegister"
    );
    assert_eq!(
        spec["components"]["schemas"]["RevocationResponse"]["additionalProperties"],
        false
    );
    assert_eq!(
        routes[format!("{GRANTS}/{{id}}")]["delete"]["parameters"][0]["required"],
        true
    );
}

struct Consent<'a> {
    app: &'a App,
    fields: Value,
}

impl Consent<'_> {
    async fn approve(
        &self,
        user: Option<&User>,
        selected: &[&str],
        changes: Value,
        form: bool,
        status: u16,
    ) -> String {
        let payload = replace(
            &replace(&self.fields, changes),
            json!({"grantedScopes":selected}),
        );
        let request = self.app.mutation(Method::POST, "/api/oauth/approve", user);
        let request = if form {
            request
                .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
                .body(query(&payload))
        } else {
            request.json(&payload)
        };
        let reply = response(request, status).await;
        if status != 200 {
            return reply.text().await.unwrap();
        }
        let redirect = if form {
            let body = reply.text().await.unwrap();
            let (_, href) = body
                .split_once("href=\"")
                .expect("consent page has an outbound callback link");
            href.split('"').next().unwrap().replace("&amp;", "&")
        } else {
            string(&reply.json::<Value>().await.unwrap()["redirect"]).to_owned()
        };
        let redirect = url::Url::parse(&redirect).unwrap();
        assert_eq!(redirect.host_str(), Some("127.0.0.1"));
        assert_eq!(redirect.port(), Some(49152));
        assert_eq!(redirect.path(), "/callback");
        let params: BTreeMap<_, _> = redirect.query_pairs().collect();
        assert_eq!(params["kept"], "1");
        assert_eq!(params["iss"], self.app.origin());
        assert_eq!(params["state"], string(&self.fields["state"]));
        params["code"].to_string()
    }

    fn exchange(&self, code: &str) -> Value {
        json!({"client_id":self.fields["client_id"],"redirect_uri":CALLBACK,"grant_type":"authorization_code",
            "code":code,"code_verifier":VERIFIER,"resource":format!("{}/mcp",self.app.origin())})
    }
}

async fn exchange(app: &App, payload: Value, status: u16) -> Value {
    response(
        app.request(Method::POST, "/oauth/token")
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body(query(&payload)),
        status,
    )
    .await
    .json()
    .await
    .unwrap()
}

async fn race(app: &App, payload: &Value) -> Value {
    let request = || {
        app.request(Method::POST, "/oauth/token")
            .json(payload)
            .send()
    };
    let (a, b) = tokio::join!(request(), request());
    let mut replies = [a.unwrap(), b.unwrap()];
    replies.sort_by_key(Response::status);
    assert_eq!(
        replies.each_ref().map(|reply| reply.status().as_u16()),
        [200, 400]
    );
    let [accepted, rejected] = replies;
    assert_eq!(
        rejected.json::<Value>().await.unwrap(),
        json!({"error":"invalid_grant"})
    );
    accepted.json().await.unwrap()
}

async fn revoke(app: &App, token: &str, client: &Value) {
    assert_eq!(
        app.write(
            Method::POST,
            "/oauth/revoke",
            None,
            json!({"token":token,"client_id":client}),
            200
        )
        .await,
        json!({})
    );
}

async fn grant_delete(app: &App, user: &User, path: &str, revoked: bool) {
    let reply: Value = response(app.mutation(Method::DELETE, path, Some(user)), 200)
        .await
        .json()
        .await
        .unwrap();
    assert_eq!(reply, json!({"revoked":revoked}));
}

#[tokio::test]
async fn oauth_discovery_consent_pkce_refresh_and_tenant_revocation() {
    let mut app = App::new();
    app.start("--http-only").await;
    let (alice, bob) = app.users().await;
    let audience = format!("{}/mcp", app.origin());
    let db = app.db(None).await;
    for (user, id, subject) in [(&alice, 101, "Alice project"), (&bob, 202, "Bob project")] {
        crate::mcp::enable(&app, user).await;
        app.get("/api/messages", Some(user), 200).await;
        seed_mail(&app.db(Some(user)).await, id, subject).await;
    }
    discover(&app).await;
    contract(&app.get("/openapi.json", None, 200).await);
    let name = "Fixture <img src=x onerror=\"untrusted\">";
    let registration = json!({"client_name":name,"redirect_uris":[CALLBACK]});
    let client = app
        .write(
            Method::POST,
            "/oauth/register",
            None,
            registration.clone(),
            201,
        )
        .await;
    let other = app
        .write(Method::POST, "/oauth/register", None, registration, 201)
        .await;
    assert_eq!(client["client_name"], name);
    assert_eq!(client["redirect_uris"], json!([CALLBACK]));
    assert_eq!(client["token_endpoint_auth_method"], "none");
    for unsafe_uri in [
        "https://fixture.invalid/callback",
        "http://127.0.0.1.evil.invalid/callback",
        "http://127.0.0.1:49152/callback#fragment",
        "http://user@localhost/callback",
        "https://chatgpt.com/connector/oauth/safe?unexpected=1",
    ] {
        assert_eq!(
            app.write(
                Method::POST,
                "/oauth/register",
                None,
                json!({"redirect_uris":[unsafe_uri]}),
                400
            )
            .await["error"],
            "invalid_redirect_uri"
        );
    }
    for allowed in [
        "https://claude.ai/api/mcp/auth_callback",
        "https://chatgpt.com/connector_platform_oauth_redirect",
        "https://chatgpt.com/connector/oauth/connector-1",
        "http://[::1]:49152/callback",
    ] {
        app.write(
            Method::POST,
            "/oauth/register",
            None,
            json!({"redirect_uris":[allowed]}),
            201,
        )
        .await;
    }
    let fields = json!({"client_id":client["client_id"],"redirect_uri":CALLBACK,"response_type":"code",
        "code_challenge":URL_SAFE_NO_PAD.encode(Sha256::digest(VERIFIER)),"code_challenge_method":"S256","state":"state & fixture"});
    let consent = Consent { app: &app, fields };
    let authorize = |changes| {
        format!(
            "/oauth/authorize?{}",
            query(&replace(&consent.fields, changes))
        )
    };
    for invalid in [
        json!({"resource":"https://different.invalid/mcp"}),
        json!({"resource":format!("{audience}/")}),
        json!({"code_challenge_method":"plain"}),
        json!({"scope":"unknown.scope"}),
        json!({"redirect_uri":format!("{CALLBACK}&unexpected=1")}),
        json!({"redirect_uri":CALLBACK.replace("127.0.0.1","localhost")}),
    ] {
        let reply = response(app.request(Method::GET, &authorize(invalid)), 400).await;
        assert!(!reply.headers().contains_key(header::LOCATION));
    }
    let redirect = response(app.request(Method::GET, &authorize(json!({}))), 302).await;
    let location = redirect.headers()[header::LOCATION].to_str().unwrap();
    assert_eq!(location.split('?').next().unwrap(), "/oauth/consent");
    let page = response(app.request(Method::GET, location), 200).await;
    assert_eq!(page.headers()["referrer-policy"], "same-origin");
    assert!(
        page.headers()["content-security-policy"]
            .to_str()
            .unwrap()
            .contains("frame-ancestors 'none'")
    );
    assert!(page.text().await.unwrap().contains("Sign in to Postroom"));
    let script = response(app.request(Method::GET, "/oauth/consent/sign-in.js"), 200).await;
    assert!(
        script.headers()[header::CONTENT_TYPE]
            .to_str()
            .unwrap()
            .starts_with("text/javascript")
    );
    assert!(
        script
            .text()
            .await
            .unwrap()
            .contains("/api/auth/second-factor")
    );
    let page = response(
        app.request(Method::GET, location)
            .header(header::COOKIE, &alice.cookie),
        200,
    )
    .await
    .text()
    .await
    .unwrap();
    assert!(page.contains("Fixture &lt;img"));
    assert!(!page.contains("<img"));
    // The note covers every scope's tools, not only mail reading.
    assert!(page.contains("read and change mail, calendars and contacts, and to send email"));
    let consent_path = format!("/api{location}");
    app.get(&consent_path, None, 401).await;
    assert_eq!(
        app.get(&consent_path, Some(&alice), 200).await,
        json!({"clientName":name,"redirectUri":CALLBACK,"scopes":["calendar.read","contacts.read","mail.read"],"mcpEnabled":true})
    );
    consent
        .approve(None, &["mail.read"], json!({}), false, 401)
        .await;
    response(
        app.request(Method::POST, "/api/oauth/approve")
            .header(header::COOKIE, &alice.cookie)
            .json(&replace(
                &consent.fields,
                json!({"grantedScopes":["mail.read"]}),
            )),
        403,
    )
    .await;
    for selected in [&[][..], &["mail.send"]] {
        consent
            .approve(Some(&alice), selected, json!({}), false, 400)
            .await;
    }
    assert!(
        consent
            .approve(Some(&alice), &[], json!({}), true, 400)
            .await
            .contains("Back to the permissions")
    );
    let code_count =
        || sqlx::query_scalar::<_, i64>("SELECT count(*) FROM oauth_codes").fetch_one(&db);
    assert_eq!(code_count().await.unwrap(), 0);

    // Ten minutes after the last proof of identity, approval waits for a new one.
    sqlx::query("UPDATE sessions SET verified_at = 0 WHERE user_id = ?")
        .bind(&alice.id)
        .execute(&db)
        .await
        .unwrap();
    let page = || async {
        response(
            app.request(Method::GET, location)
                .header(header::COOKIE, &alice.cookie),
            200,
        )
        .await
        .text()
        .await
        .unwrap()
    };
    let confirm = page().await;
    assert!(confirm.contains("<h1>Confirm it's you</h1>"));
    assert!(confirm.contains("action=\"/api/account/verify\""));
    assert!(!confirm.contains("verify-code"));
    assert!(!confirm.contains("grantedScopes"));
    let refused: Value = serde_json::from_str(
        &consent
            .approve(Some(&alice), &["mail.read"], json!({}), false, 403)
            .await,
    )
    .unwrap();
    assert_eq!(refused["code"], "verification-required");
    assert!(
        consent
            .approve(Some(&alice), &["mail.read"], json!({}), true, 403)
            .await
            .contains("Confirm it&#39;s you")
    );
    assert_eq!(code_count().await.unwrap(), 0);
    app.write(
        Method::POST,
        "/api/account/verify",
        Some(&alice),
        json!({"password":crate::support::PASSWORD}),
        200,
    )
    .await;
    assert!(page().await.contains("grantedScopes"));

    let code = consent
        .approve(
            Some(&alice),
            &["mail.read", "contacts.read"],
            json!({}),
            false,
            200,
        )
        .await;
    let stored: (Vec<u8>, i64, String) =
        sqlx::query_as("SELECT code_digest,user_id,resource FROM oauth_codes")
            .fetch_one(&db)
            .await
            .unwrap();
    let alice_id = alice.id.parse::<i64>().unwrap();
    let bob_id = bob.id.parse::<i64>().unwrap();
    assert_eq!(
        stored,
        (Sha256::digest(&code).to_vec(), alice_id, audience.clone())
    );
    let payload = consent.exchange(&code);
    for (change, error) in [
        (
            json!({"resource":"https://different.invalid/mcp"}),
            "invalid_target",
        ),
        (json!({"client_id":other["client_id"]}), "invalid_grant"),
        (json!({"code_verifier":"x".repeat(43)}), "invalid_grant"),
        (
            json!({"redirect_uri":format!("{CALLBACK}&wrong=1")}),
            "invalid_grant",
        ),
    ] {
        assert_eq!(
            exchange(&app, replace(&payload, change), 400).await["error"],
            error
        );
    }
    assert_eq!(
        app.write(
            Method::POST,
            "/oauth/token",
            None,
            replace(&payload, json!({"resource":null})),
            400
        )
        .await["error"],
        "invalid_target"
    );
    let tokens = race(&app, &payload).await;
    let access = string(&tokens["access_token"]);
    let refresh = string(&tokens["refresh_token"]);
    assert_eq!(tokens["scope"], "contacts.read mail.read");
    assert_eq!(tokens["expires_in"], 3600);
    assert_eq!(tokens["token_type"], "Bearer");
    assert_eq!(code_count().await.unwrap(), 0);
    let hashes: (Vec<u8>, Vec<u8>, i64) =
        sqlx::query_as("SELECT access_digest,refresh_digest,user_id FROM oauth_grants")
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(
        hashes,
        (
            Sha256::digest(access).to_vec(),
            Sha256::digest(refresh).to_vec(),
            alice_id
        )
    );
    for path in [GRANTS, "/api/account"] {
        response(bearer(&app, Method::GET, path, Some(access)), 401).await;
    }
    ping(&app, "/mcp", Some(refresh), 401).await;
    let grant = app.get(GRANTS, Some(&alice), 200).await["grants"][0].clone();
    let gid = string(&grant["id"]);
    let grant_path = format!("{GRANTS}/{gid}");
    assert!(grant["lastUsedAt"].is_null());
    assert_eq!(grant["name"], name);
    assert_eq!(grant["redirectHost"], "127.0.0.1:49152");
    assert!(grant["expiresAt"].as_i64() > grant["createdAt"].as_i64());
    assert_eq!(grant["scopes"], json!(["contacts.read", "mail.read"]));
    assert_eq!(app.get(GRANTS, Some(&bob), 200).await, json!({"grants":[]}));
    grant_delete(&app, &bob, &grant_path, false).await;
    response(
        app.request(Method::DELETE, &grant_path)
            .header(header::COOKIE, &alice.cookie),
        403,
    )
    .await;
    assert_eq!(
        tool(&app, access, "mail_get", json!({"id":101})).await["structuredContent"]["subject"],
        "Alice project"
    );
    assert_eq!(
        tool(&app, access, "mail_get", json!({"id":202})).await["isError"],
        true
    );
    ping(&app, "/", Some(access), 200).await;
    let set_audience = "UPDATE oauth_grants SET resource=? WHERE id=?";
    sqlx::query(set_audience)
        .bind("https://different.invalid/mcp")
        .bind(gid)
        .execute(&db)
        .await
        .unwrap();
    ping(&app, "/mcp", Some(access), 401).await;
    let refresh_request = json!({"client_id":client["client_id"],"grant_type":"refresh_token","refresh_token":refresh});
    assert_eq!(
        exchange(&app, refresh_request.clone(), 400).await["error"],
        "invalid_grant"
    );
    sqlx::query(set_audience)
        .bind(&audience)
        .bind(gid)
        .execute(&db)
        .await
        .unwrap();
    assert!(
        app.get(GRANTS, Some(&alice), 200).await["grants"][0]["lastUsedAt"].as_i64()
            >= grant["createdAt"].as_i64()
    );
    for (change, error) in [
        (
            json!({"resource":"https://different.invalid/mcp"}),
            "invalid_target",
        ),
        (json!({"scope":"mail.send"}), "invalid_scope"),
        (json!({"client_id":other["client_id"]}), "invalid_grant"),
    ] {
        assert_eq!(
            exchange(&app, replace(&refresh_request, change), 400).await["error"],
            error
        );
    }
    let access_flag = "/api/mcp/access";
    app.write(
        Method::PATCH,
        access_flag,
        Some(&alice),
        json!({"enabled":false}),
        200,
    )
    .await;
    ping(&app, "/mcp", Some(access), 403).await;
    assert_eq!(
        exchange(&app, refresh_request.clone(), 403).await["error"],
        "access_denied"
    );
    assert_eq!(
        app.get(&consent_path, Some(&alice), 200).await["mcpEnabled"],
        false
    );
    consent
        .approve(Some(&alice), &["mail.read"], json!({}), false, 403)
        .await;
    app.write(
        Method::PATCH,
        access_flag,
        Some(&alice),
        json!({"enabled":true}),
        200,
    )
    .await;
    let rotated = race(
        &app,
        &replace(&refresh_request, json!({"scope":"contacts.read"})),
    )
    .await;
    ping(&app, "/mcp", Some(access), 401).await;
    assert_eq!(
        exchange(&app, refresh_request.clone(), 400).await["error"],
        "invalid_grant"
    );
    let no_mail = string(&rotated["access_token"]);
    let listed = rpc(&app, no_mail, "tools/list", Value::Null).await;
    let names: BTreeSet<_> = elements(&listed["result"]["tools"])
        .iter()
        .map(|row| string(&row["name"]))
        .collect();
    assert_eq!(
        names,
        [
            "contacts_address_books",
            "contacts_search",
            "contacts_get",
            "contacts_field_schema",
            "contacts_sync",
            "contacts_groups",
            "contacts_duplicates",
            "contacts_merge_preview",
            "contacts_capabilities",
            "contacts_collection_access",
            "contacts_dav_read"
        ]
        .into_iter()
        .collect()
    );
    let forbidden = tool(&app, no_mail, "mail_get", json!({"id":101})).await;
    assert_eq!(forbidden["isError"], true);
    assert!(
        string(&forbidden["_meta"]["mcp/www_authenticate"][0])
            .contains("scope=\"contacts.read mail.read\"")
    );
    let narrowed = app.get(GRANTS, Some(&alice), 200).await["grants"][0].clone();
    assert_eq!(narrowed["id"], gid);
    assert_eq!(narrowed["createdAt"], grant["createdAt"]);
    assert_eq!(narrowed["scopes"], json!(["contacts.read"]));
    grant_delete(&app, &alice, &grant_path, true).await;
    grant_delete(&app, &alice, &grant_path, false).await;
    ping(&app, "/mcp", Some(no_mail), 401).await;
    assert_eq!(
        exchange(
            &app,
            replace(
                &refresh_request,
                json!({"refresh_token":rotated["refresh_token"]})
            ),
            400
        )
        .await["error"],
        "invalid_grant"
    );

    let code = consent
        .approve(Some(&bob), &["mail.read"], json!({}), true, 200)
        .await;
    let bob_tokens = exchange(&app, consent.exchange(&code), 200).await;
    let bob_access = string(&bob_tokens["access_token"]);
    let bob_refresh = string(&bob_tokens["refresh_token"]);
    assert_eq!(
        tool(&app, bob_access, "mail_get", json!({"id":202})).await["structuredContent"]["subject"],
        "Bob project"
    );
    assert_eq!(
        tool(&app, bob_access, "mail_get", json!({"id":101})).await["isError"],
        true
    );
    assert_eq!(
        tool(&app, bob_access, "contacts_get", json!({"id":80})).await["isError"],
        true
    );
    sqlx::query("UPDATE users SET disabled_at=1 WHERE id=?")
        .bind(bob_id)
        .execute(&db)
        .await
        .unwrap();
    ping(&app, "/mcp", Some(bob_access), 401).await;
    app.get(GRANTS, Some(&bob), 401).await;
    sqlx::query("UPDATE users SET disabled_at=NULL WHERE id=?")
        .bind(bob_id)
        .execute(&db)
        .await
        .unwrap();
    revoke(&app, bob_refresh, &other["client_id"]).await;
    ping(&app, "/mcp", Some(bob_access), 200).await;
    revoke(&app, bob_refresh, &client["client_id"]).await;
    ping(&app, "/mcp", Some(bob_access), 401).await;
    assert_eq!(app.get(GRANTS, Some(&bob), 200).await, json!({"grants":[]}));
    let audited: Vec<String> = sqlx::query_scalar(
        "SELECT actor_email FROM audit_log WHERE action='oauth.revoke' ORDER BY id",
    )
    .fetch_all(&db)
    .await
    .unwrap();
    assert_eq!(audited, ["owner@example.test", "tenant@example.test"]);

    let elapsed = consent
        .approve(Some(&alice), &["mail.read"], json!({}), false, 200)
        .await;
    sqlx::query("UPDATE oauth_codes SET expires_at=1")
        .execute(&db)
        .await
        .unwrap();
    assert_eq!(
        exchange(&app, consent.exchange(&elapsed), 400).await["error"],
        "invalid_grant"
    );
    let code = consent
        .approve(Some(&alice), &["mail.read"], json!({}), false, 200)
        .await;
    let expiring = exchange(&app, consent.exchange(&code), 200).await;
    sqlx::query("UPDATE oauth_grants SET access_expires_at=1,refresh_expires_at=1")
        .execute(&db)
        .await
        .unwrap();
    ping(&app, "/mcp", Some(string(&expiring["access_token"])), 401).await;
    assert_eq!(
        app.get(GRANTS, Some(&alice), 200).await,
        json!({"grants":[]})
    );
    assert_eq!(
        exchange(
            &app,
            replace(
                &refresh_request,
                json!({"refresh_token":expiring["refresh_token"]})
            ),
            400
        )
        .await["error"],
        "invalid_grant"
    );
    let code = consent
        .approve(Some(&bob), &["mail.read"], json!({}), false, 200)
        .await;
    let removed = exchange(&app, consent.exchange(&code), 200).await;
    let pending = consent
        .approve(Some(&bob), &["mail.read"], json!({}), false, 200)
        .await;
    let deleted: Value = response(
        app.mutation(
            Method::DELETE,
            &format!("/api/admin/users/{bob_id}"),
            Some(&alice),
        ),
        200,
    )
    .await
    .json()
    .await
    .unwrap();
    assert_eq!(deleted, json!({"ok":true}));
    for query in [
        "SELECT count(*) FROM oauth_codes WHERE user_id=?",
        "SELECT count(*) FROM oauth_grants WHERE user_id=?",
    ] {
        let count: i64 = sqlx::query_scalar(query)
            .bind(bob_id)
            .fetch_one(&db)
            .await
            .unwrap();
        assert_eq!(count, 0);
    }
    ping(&app, "/mcp", Some(string(&removed["access_token"])), 401).await;
    assert_eq!(
        exchange(&app, consent.exchange(&pending), 400).await["error"],
        "invalid_grant"
    );
}

#[tokio::test]
async fn oauth_refresh_token_reuse_after_the_leeway_revokes_the_grant() {
    let mut app = App::new();
    app.start("--http-only").await;
    let (alice, _) = app.users().await;
    crate::mcp::enable(&app, &alice).await;
    let db = app.db(None).await;
    let client = app
        .write(
            Method::POST,
            "/oauth/register",
            None,
            json!({"client_name":"Reuse fixture","redirect_uris":[CALLBACK]}),
            201,
        )
        .await;
    let fields = json!({"client_id":client["client_id"],"redirect_uri":CALLBACK,"response_type":"code",
        "code_challenge":URL_SAFE_NO_PAD.encode(Sha256::digest(VERIFIER)),"code_challenge_method":"S256","state":"reuse"});
    let consent = Consent { app: &app, fields };
    let code = consent
        .approve(Some(&alice), &["mail.read"], json!({}), false, 200)
        .await;
    let first = exchange(&app, consent.exchange(&code), 200).await;
    let refresh = |token: &Value| json!({"client_id":client["client_id"],"grant_type":"refresh_token","refresh_token":token});
    let second = exchange(&app, refresh(&first["refresh_token"]), 200).await;
    // Within the leeway the retired token is only refused: a client's own concurrent refresh.
    assert_eq!(
        exchange(&app, refresh(&first["refresh_token"]), 400).await["error"],
        "invalid_grant"
    );
    ping(&app, "/mcp", Some(string(&second["access_token"])), 200).await;
    // Later, someone else holds a copy: the grant goes, with every token it issued since.
    sqlx::query("UPDATE oauth_retired_refresh SET retired_at = retired_at - 60000")
        .execute(&db)
        .await
        .unwrap();
    assert_eq!(
        exchange(&app, refresh(&first["refresh_token"]), 400).await["error"],
        "invalid_grant"
    );
    ping(&app, "/mcp", Some(string(&second["access_token"])), 401).await;
    assert_eq!(
        exchange(&app, refresh(&second["refresh_token"]), 400).await["error"],
        "invalid_grant"
    );
    assert_eq!(
        app.get(GRANTS, Some(&alice), 200).await,
        json!({"grants":[]})
    );
    let audited: Vec<(String, String)> = sqlx::query_as(
        "SELECT action, detail FROM audit_log WHERE action GLOB 'oauth.*' ORDER BY id",
    )
    .fetch_all(&db)
    .await
    .unwrap();
    assert_eq!(
        audited,
        [
            ("oauth.approve".into(), "Reuse fixture · mail.read".into()),
            ("oauth.refresh-reuse".into(), "Reuse fixture".into())
        ]
    );
}

fn schema_references(value: &Value, refs: &mut BTreeSet<String>) {
    if let Some(reference) = value.get("$ref") {
        refs.insert(string(reference).to_owned());
    }
    for (_, child) in members(value) {
        schema_references(child, refs);
    }
    for child in elements(value) {
        schema_references(child, refs);
    }
}

pub async fn tool_contract(app: &App, token: &str, schemas: &Value) {
    let listed = rpc(app, token, "tools/list", Value::Null).await;
    let tools = elements(&listed["result"]["tools"]);
    let documented: BTreeMap<_, _> = elements(&schemas["ToolCallParams"]["oneOf"])
        .iter()
        .map(|schema| (string(&schema["properties"]["name"]["enum"][0]), schema))
        .collect();
    assert_eq!(
        tools
            .iter()
            .map(|tool| string(&tool["name"]))
            .collect::<BTreeSet<_>>(),
        documented.keys().copied().collect()
    );
    assert!(strings(&documented["mail_get"]["required"]).contains("arguments"));
    assert!(!strings(&documented["index_status"]["required"]).contains("arguments"));
    assert!(schemas["ToolData"]["anyOf"].is_array());
    for tool in tools {
        for schema in [&tool["inputSchema"], &tool["outputSchema"]] {
            assert_eq!(schema["type"], "object");
            let mut refs = BTreeSet::new();
            schema_references(schema, &mut refs);
            for reference in refs {
                let target = reference
                    .strip_prefix("#/$defs/")
                    .unwrap_or_else(|| panic!("{reference}"));
                assert!(schema["$defs"].get(target).is_some(), "{reference}");
            }
        }
    }
}

#[tokio::test]
async fn oauth_mcp_tool_schema_and_scope_bound_draft_writes() {
    let mut app = App::new();
    app.start("--http-only").await;
    let user = app.register("owner").await;
    app.get("/api/messages", Some(&user), 200).await;
    let mailbox = app.db(Some(&user)).await;
    seed_mail(&mailbox, 101, "Alice project").await;
    sqlx::raw_sql("INSERT INTO folders(id,account_id,path,name,selectable,role,uid_validity,message_count)
        VALUES(2,1,'Sent','Sent',1,'sent',2,0);
        UPDATE accounts SET smtp_host='provider.invalid',smtp_port=465,smtp_security='tls',smtp_username='fixture',smtp_secret=x'01' WHERE id=1;")
        .execute(&mailbox).await.unwrap();
    let client = oauth_client(&app).await;
    let writer = oauth_access(&app, &user, &client, &["mail.write", "mail.read"]).await;
    let sender = oauth_access(&app, &user, &client, &["mail.send"]).await;
    let full = oauth_access(&app, &user, &client, &SCOPES).await;
    tool_contract(
        &app,
        &full,
        &app.get("/openapi.json", None, 200).await["components"]["schemas"],
    )
    .await;
    let creation = uuid::Uuid::new_v4().to_string();
    let args = json!({"creationId":creation,"accountId":1});
    let draft = tool(&app, &writer, "mail_draft_create", args.clone()).await;
    let draft = &draft["structuredContent"];
    assert_eq!(
        tool(&app, &writer, "mail_draft_create", args.clone()).await["structuredContent"]["id"],
        draft["id"]
    );
    assert_eq!(
        tool(&app, &sender, "mail_draft_create", args).await["isError"],
        true
    );
    let uploaded = tool(
        &app,
        &writer,
        "mail_draft_attachment_add",
        json!({"draftId":draft["id"],"filename":"fixture.txt",
        "contentType":"text/plain","data":STANDARD.encode(vec![b'x';70_000])}),
    )
    .await;
    assert_eq!(uploaded["structuredContent"]["size"], 70_000);
    let mut payload = json!({"id":draft["id"],"revision":draft["revision"],"to":["recipient@example.invalid"],
        "subject":"Synthetic approval","text":"Reviewed","attachmentIds":[uploaded["structuredContent"]["id"]]});
    let current =
        tool(&app, &writer, "mail_draft_save", payload.clone()).await["structuredContent"].clone();
    assert_eq!(
        tool(&app, &writer, "mail_draft_save", payload.clone()).await["isError"],
        true
    );
    payload["revision"] = current["revision"].clone();
    assert_eq!(
        tool(&app, &writer, "mail_send", payload.clone()).await["isError"],
        true
    );
    assert_eq!(
        tool(
            &app,
            &sender,
            "mail_send",
            replace(&payload, json!({"text":"Different"}))
        )
        .await["isError"],
        true
    );
    assert_eq!(
        tool(&app, &writer, "mail_drafts", json!({"id":draft["id"]})).await["structuredContent"]["state"],
        "draft"
    );
    let queued =
        tool(&app, &sender, "mail_send", payload.clone()).await["structuredContent"].clone();
    assert_eq!(queued["state"], "queued");
    assert_eq!(
        tool(&app, &sender, "mail_send", payload.clone()).await["structuredContent"]["sendAt"],
        queued["sendAt"]
    );
    let jobs: i64 = sqlx::query_scalar("SELECT count(*) FROM river_job WHERE kind='mail_outbox'")
        .fetch_one(&app.db(None).await)
        .await
        .unwrap();
    assert_eq!(jobs, 1);
    let revision = json!({"id":draft["id"],"revision":current["revision"]});
    let cancelled =
        tool(&app, &sender, "mail_send_cancel", revision.clone()).await["structuredContent"]
            .clone();
    assert_eq!(cancelled["state"], "draft");
    assert_eq!(
        tool(&app, &sender, "mail_send", payload).await["isError"],
        true
    );
    assert_eq!(
        tool(&app, &writer, "mail_draft_delete", revision).await["isError"],
        true
    );
    assert_eq!(
        tool(
            &app,
            &writer,
            "mail_draft_delete",
            json!({"id":draft["id"],"revision":cancelled["revision"]})
        )
        .await["structuredContent"],
        json!({"discarded":true})
    );
    for token in [&writer, &sender, &full] {
        revoke(&app, token, &json!(client)).await;
    }
}

#[tokio::test]
async fn oauth_mcp_reads_cached_calendar_contacts_and_fences_provider_writes() {
    use std::sync::{Arc, Mutex};

    use crate::{
        dav::{BOOK, CALENDAR},
        dav_remote::{register, seed_collection},
        dav_writable::{Writable, writable},
        mcp::{oauth_access, oauth_client},
        mcp_dav_reads::{data, invalid},
        openapi::elements,
        provider::HOST,
    };

    let state = Arc::new(Mutex::new(Writable::default()));
    let provider = writable(&state, false).await;
    let mut app = App::new();
    app.env("POSTROOM_PRIVATE_SERVERS", HOST);
    app.start("--http-only").await;
    let owner = app.register("oauth-groupware").await;
    let client = oauth_client(&app).await;
    let contact = oauth_access(&app, &owner, &client, &["contacts.read", "contacts.write"]).await;
    let calendar = oauth_access(
        &app,
        &owner,
        &client,
        &[
            "calendar.read",
            "calendar.write",
            "contacts.read",
            "contacts.write",
        ],
    )
    .await;
    app.get("/api/contacts", Some(&owner), 200).await;
    let db = app.db(Some(&owner)).await;
    for (service, collection, kind, title) in [
        (7, 17, "carddav", "Fixture address book"),
        (8, 18, "caldav", "Fixture calendar"),
    ] {
        sqlx::query(
            "INSERT INTO accounts(id,type,label,url,secret,sync_interval_seconds)
            VALUES(?,?,?,'https://provider.invalid/',x'01',600)",
        )
        .bind(service)
        .bind(kind)
        .bind(title)
        .execute(&db)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO collections(id,account_id,kind,url,name,writable,generation,last_error)
            VALUES(?,?,?,?,?,1,0,'opaque-upstream-error')",
        )
        .bind(collection)
        .bind(service)
        .bind(if kind == "caldav" {
            "calendar"
        } else {
            "address_book"
        })
        .bind(format!("https://provider.invalid/{kind}/"))
        .bind(title)
        .execute(&db)
        .await
        .unwrap();
    }
    for (id, collection, raw, title, uid, fields) in [
        (
            80,
            17,
            "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:fixture\r\nFN:Fixture Contact\r\nEMAIL:fixture@example.invalid\r\nEND:VCARD\r\n",
            "Fixture Contact",
            "fixture",
            json!({"kind":"contact","emails":["fixture@example.invalid"],"phones":[],"organization":null}),
        ),
        (
            90,
            18,
            concat!(
                "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:fixture-event\r\n",
                "DTSTART:20261207T090000Z\r\nDTEND:20261207T100000Z\r\nRRULE:FREQ=DAILY;COUNT=3\r\n",
                "SUMMARY:Fixture Event\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
            ),
            "Fixture Event",
            "fixture-event",
            json!({"kind":"calendar","component":"VEVENT","start":null,"end":null,
                "duration":null,"location":null,"recurring":true,"status":null}),
        ),
    ] {
        sqlx::query(
            "INSERT INTO items(id,collection_id,url,etag,raw,summary,search_text,generation)
            VALUES(?,?,?,'\"r1\"',?,?,?,0)",
        )
        .bind(id)
        .bind(collection)
        .bind(format!("https://provider.invalid/object/{id}"))
        .bind(raw)
        .bind(json!({"title":title,"uid":uid,"fields":fields}).to_string())
        .bind(title.to_lowercase())
        .execute(&db)
        .await
        .unwrap();
    }
    let books = data(&app, &contact, "contacts_address_books", json!({})).await;
    assert_eq!(books["addressBooks"][0]["id"], 17);
    assert_eq!(books["addressBooks"][0]["hasSyncError"], true);
    assert!(!books.to_string().contains("opaque-upstream-error"));
    let found = data(
        &app,
        &contact,
        "contacts_search",
        json!({"query":"contact","addressBookId":17}),
    )
    .await;
    assert!(found["nextOffset"].is_null());
    assert_eq!(found["items"][0]["id"], 80);
    let person = data(&app, &contact, "contacts_get", json!({"id":80})).await;
    assert_eq!(person["displayName"], "Fixture Contact");
    assert_eq!(person["etag"], "\"r1\"");
    invalid(&app, &contact, "contacts_get", json!({"id":90})).await;
    invalid(&app, &contact, "calendar_list", json!({})).await;
    let fields = data(&app, &contact, "contacts_field_schema", json!({})).await;
    let name = elements(&fields["fields"])
        .iter()
        .find(|row| row["name"] == "n")
        .unwrap();
    assert_eq!(
        &elements(&name["components"])[..2],
        &[json!("family"), json!("given")]
    );
    let calendars = data(&app, &calendar, "calendar_list", json!({})).await;
    assert_eq!(
        elements(&calendars["calendars"])
            .iter()
            .map(|row| row["id"].as_i64().unwrap())
            .collect::<Vec<_>>(),
        [18]
    );
    assert_eq!(
        data(&app, &calendar, "calendar_search", json!({"calendarId":18})).await["items"][0]["id"],
        90
    );
    let start = "2026-12-07T00:00:00Z";
    let events = data(
        &app,
        &calendar,
        "calendar_events",
        json!({"start":start,"end":"2026-12-11T00:00:00Z","calendarId":18,"limit":1}),
    )
    .await;
    assert_eq!(events["total"], 3);
    assert_eq!(events["nextOffset"], 1);
    assert_eq!(events["events"][0]["summary"], "Fixture Event");
    let event = data(&app, &calendar, "calendar_get", json!({"id":90})).await;
    assert_eq!(event["etag"], "\"r1\"");
    assert!(string(&event["raw"]).contains("RRULE"));
    for (tool, args) in [
        ("calendar_get", json!({"id":80})),
        (
            "calendar_update",
            json!({"id":90,"etag":"\"stale\"","patch":{"summary":"Stale"}}),
        ),
        ("calendar_delete", json!({"id":90,"etag":"*"})),
        (
            "calendar_delete",
            json!({"id":90,"etag":"\"r1\"","occurrence":start}),
        ),
    ] {
        invalid(&app, &calendar, tool, args).await;
    }
    let queue = app.db(None).await;
    for (token, name, svc) in [
        (&contact, "contacts_sync", 7),
        (&calendar, "calendar_sync", 8),
    ] {
        let scheduled = data(&app, token, name, json!({})).await;
        let [job] = elements(&scheduled["jobIds"]) else {
            panic!("{scheduled}");
        };
        assert_eq!(
            sqlx::query_scalar::<_, i64>(
                "SELECT json_extract(args,'$.service_id') FROM river_job WHERE id=?"
            )
            .bind(job.as_i64().unwrap())
            .fetch_one(&queue)
            .await
            .unwrap(),
            svc
        );
    }
    let a = register(
        &app,
        &owner,
        "caldav",
        &format!("{}{CALENDAR}", provider.origin()),
    )
    .await;
    let b = register(
        &app,
        &owner,
        "carddav",
        &format!("{}{BOOK}", provider.origin()),
    )
    .await;
    let a = seed_collection(&db, a, &format!("{}{CALENDAR}", provider.origin()), true).await;
    let b = seed_collection(&db, b, &format!("{}{BOOK}", provider.origin()), true).await;
    for (name, key, create, patch) in [
        (
            "calendar",
            "event",
            json!({"calendarId":a,"summary":"Synthetic event","allDay":true,"start":"2026-12-10","end":"2026-12-11"}),
            json!({"summary":"Updated fixture event"}),
        ),
        (
            "contacts",
            "contact",
            json!({"addressBookId":b,"displayName":"Synthetic contact"}),
            json!({"displayName":"Updated fixture contact","photo":null}),
        ),
    ] {
        let created = data(&app, &calendar, &format!("{name}_create"), create).await[key].clone();
        let updated = data(
            &app,
            &calendar,
            &format!("{name}_update"),
            json!({"id":created["id"],"etag":created["etag"],"patch":patch}),
        )
        .await[key]
            .clone();
        assert_ne!(updated["etag"], created["etag"]);
        if key == "event" {
            assert!(string(&updated["raw"]).contains("Updated fixture event"));
        } else {
            assert_eq!(updated["displayName"], "Updated fixture contact");
        }
        invalid(
            &app,
            &calendar,
            &format!("{name}_delete"),
            json!({"id":created["id"],"etag":created["etag"]}),
        )
        .await;
        assert_eq!(
            data(
                &app,
                &calendar,
                &format!("{name}_delete"),
                json!({"id":created["id"],"etag":updated["etag"]})
            )
            .await["ok"],
            true
        );
    }
    let fixture = state.lock().unwrap();
    assert!(fixture.objects.is_empty());
    assert_eq!(
        fixture
            .calls
            .iter()
            .filter(|call| call.method == "DELETE")
            .count(),
        2
    );
}
