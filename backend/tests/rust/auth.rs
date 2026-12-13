use std::{collections::BTreeSet, time::Duration};

use data_encoding::BASE32;
use futures_util::future::join_all;
use hmac::{Hmac, KeyInit, Mac};
use reqwest::{Method, Response, header};
use serde_json::{Value, json};
use sha1::Sha1;
use sha2::{Digest, Sha256};

use crate::{
    mcp::bearer,
    openapi::{elements, names},
    support::{App, PASSWORD, SETUP_CODE, User, eventually, response, string},
};

const ACCOUNT: &str = "/api/account";
const SESSION: &str = "/api/auth/session";
const REGISTER: &str = "/api/auth/register";
const LOGIN: &str = "/api/auth/login";
const RENEW: &str = "/api/auth/renew";
const RESET: &str = "/api/auth/reset";
const NEW_PASSWORD: &str = "synthetic replacement passphrase";
const RESET_PASSWORD: &str = "synthetic recovery passphrase";

pub(crate) async fn user(app: &App, session: &User) -> Value {
    app.get(SESSION, Some(session), 200).await["user"].clone()
}

pub(crate) fn cookie(reply: &Response) -> String {
    reply.headers()[header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_owned()
}

async fn sign_in(app: &App, reply: Response) -> User {
    let cookie = cookie(&reply);
    let mut session = User {
        id: String::new(),
        cookie,
    };
    session.id = string(&user(app, &session).await["accountId"]).to_owned();
    session
}

pub(crate) async fn login(app: &App, email: &str, password: &str) -> User {
    let reply = response(
        app.mutation(Method::POST, LOGIN, None)
            .json(&json!({"email":email,"password":password})),
        200,
    )
    .await;
    sign_in(app, reply).await
}

async fn send(
    app: &App,
    method: Method,
    path: &str,
    actor: &User,
    data: Option<Value>,
    status: u16,
) -> Value {
    let request = app.mutation(method, path, Some(actor));
    let request = if let Some(data) = data {
        request.json(&data)
    } else {
        request
    };
    let reply = response(request, status).await;
    assert_eq!(reply.headers()[header::CACHE_CONTROL], "no-store");
    reply.json().await.unwrap()
}

fn token(reply: &Value, kind: &str) -> String {
    let link = url::Url::parse(string(&reply["url"])).unwrap();
    assert_eq!(link.path(), "/login");
    link.query_pairs()
        .find(|(key, _)| key == kind)
        .unwrap()
        .1
        .into_owned()
}

async fn details(app: &App, kind: &str, token: &str) -> Value {
    let query = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("token", token)
        .finish();
    app.get(&format!("/api/auth/{kind}?{query}"), None, 200)
        .await
}

/// A bearer credential that no sign-in method issued.
const STRAY_BEARER: &str = "pr_00000000000000000000000000000000";

#[tokio::test]
async fn registered_users_have_separate_sessions() {
    let mut app = App::new();
    app.start("--http-only").await;
    let (owner, tenant) = app.users().await;
    assert_eq!(user(&app, &owner).await["role"], "admin");
    assert_eq!(user(&app, &tenant).await["role"], "user");
}

#[tokio::test]
async fn auth_cli_bootstrap() {
    let mut app = App::new();
    let file = tempfile::NamedTempFile::new_in(app.path()).unwrap();
    std::fs::write(file.path(), format!("{PASSWORD}\n")).unwrap();
    let args = [
        "user:create-admin",
        "cli@example.test",
        "--password-file",
        file.path().to_str().unwrap(),
    ];
    assert!(app.run(&args).await.status.success());
    let duplicate = app.run(&args).await;
    assert!(!duplicate.status.success());
    assert!(
        String::from_utf8(duplicate.stderr)
            .unwrap()
            .contains("production account already exists")
    );
    drop(file);
    app.start("--http-only").await;
    assert_eq!(
        app.get("/api/auth/options", None, 200).await,
        json!({"setup":false,"signup":false})
    );
    let admin = login(&app, "cli@example.test", PASSWORD).await;
    assert_eq!(user(&app, &admin).await["role"], "admin");
}

#[tokio::test]
async fn auth_signup_invites_passwords_sessions_and_admin_lifecycle() {
    let mut app = App::new();
    let stray = STRAY_BEARER;
    app.start("--http-only").await;
    let db = app.db(None).await;
    assert_eq!(
        app.get("/api/auth/options", None, 200).await,
        json!({"setup":true,"signup":false})
    );
    // The first administrator needs the server's setup code; its case and separators do not matter.
    for code in [None, Some("WRONG-SETUP-CODE")] {
        let mut attempt = json!({"email":"owner@example.test","password":PASSWORD});
        if let Some(code) = code {
            attempt["setupCode"] = json!(code);
        }
        let refused = app.write(Method::POST, REGISTER, None, attempt, 403).await;
        assert!(string(&refused["message"]).contains("setup code"));
    }
    let registration = json!({
        "email":"owner@example.test","password":PASSWORD,"name":"  Owner  ",
        "setupCode": SETUP_CODE.to_lowercase().replace('-', " "),
    });
    for origin in [
        None,
        Some("null".into()),
        Some(format!("{}/", app.origin())),
        Some(app.origin().replace("127.0.0.1", "localhost")),
    ] {
        let mut request = app.request(Method::POST, REGISTER).json(&registration);
        if let Some(origin) = origin {
            request = request.header(header::ORIGIN, origin);
        }
        response(request, 403).await;
    }
    response(
        app.mutation(Method::POST, REGISTER, None)
            .header(header::ORIGIN, "https://elsewhere.example.test")
            .json(&registration),
        403,
    )
    .await;
    let (a, b) = tokio::join!(
        app.mutation(Method::POST, REGISTER, None)
            .json(&registration)
            .send(),
        app.mutation(Method::POST, REGISTER, None)
            .json(&json!({"email":"other@example.test","password":PASSWORD,"name":"  Owner  ","setupCode":SETUP_CODE}))
            .send()
    );
    let mut candidates = [a.unwrap(), b.unwrap()];
    candidates.sort_by_key(Response::status);
    assert_eq!(
        candidates.each_ref().map(|reply| reply.status().as_u16()),
        [200, 403]
    );
    let [accepted, _] = candidates;
    let admin = sign_in(&app, accepted).await;
    let record = user(&app, &admin).await;
    let admin_email = string(&record["email"]);
    assert_eq!(record["role"], "admin");
    assert_eq!(record["name"], "Owner");
    assert_eq!(record["mailConnected"], false);
    assert_eq!(
        app.get("/api/auth/options", None, 200).await["setup"],
        false
    );
    let password: String = sqlx::query_scalar("SELECT password_hash FROM users")
        .fetch_one(&db)
        .await
        .unwrap();
    assert!(password.starts_with("$argon2id$"));
    let session: Vec<u8> = sqlx::query_scalar("SELECT token_digest FROM sessions")
        .fetch_one(&db)
        .await
        .unwrap();
    let clear = admin.cookie.split_once('=').unwrap().1;
    assert_eq!(session, Sha256::digest(clear).to_vec());
    let scheme =
        &app.get("/openapi.json", None, 200).await["components"]["securitySchemes"]["session"];
    assert_eq!(scheme["type"], "apiKey");
    assert_eq!(scheme["in"], "cookie");
    assert_eq!(scheme["name"], "imapmcp_session");
    let denied = response(bearer(&app, Method::GET, ACCOUNT, Some(stray)), 401).await;
    assert!(!denied.headers().contains_key(header::WWW_AUTHENTICATE));
    response(
        bearer(&app, Method::GET, "/api/admin/users", Some(stray)),
        401,
    )
    .await;
    response(bearer(&app, Method::GET, ACCOUNT, Some(clear)), 401).await;
    let duplicate = User {
        id: admin.id.clone(),
        cookie: format!("{}; {}", admin.cookie, admin.cookie),
    };
    assert!(user(&app, &duplicate).await.is_null());

    let admin_path = format!("/api/admin/users/{}", admin.id);
    for change in [json!({"role":"user"}), json!({"disabled":true})] {
        send(&app, Method::PATCH, &admin_path, &admin, Some(change), 409).await;
    }
    response(
        app.request(Method::PATCH, ACCOUNT)
            .header(header::COOKIE, &admin.cookie)
            .json(&json!({"name":"Blocked"})),
        403,
    )
    .await;
    send(
        &app,
        Method::PATCH,
        ACCOUNT,
        &admin,
        Some(json!({"name":"New owner"})),
        200,
    )
    .await;
    assert_eq!(
        app.get(ACCOUNT, Some(&admin), 200).await["name"],
        "New owner"
    );

    let invite_path = "/api/admin/invites";
    let member_email = "member@example.test";
    let invitation = token(
        &send(
            &app,
            Method::POST,
            invite_path,
            &admin,
            Some(json!({"email":member_email,"note":"local test"})),
            200,
        )
        .await,
        "invite",
    );
    assert_eq!(
        details(&app, "invite", &invitation).await,
        json!({"valid":true,"email":member_email,"role":"user"})
    );
    let digest: Vec<u8> = sqlx::query_scalar("SELECT token_digest FROM invites")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(digest, Sha256::digest(&invitation).to_vec());
    app.write(
        Method::POST,
        REGISTER,
        None,
        json!({"email":"wrong@example.test","invite":invitation,"password":PASSWORD}),
        403,
    )
    .await;
    let (a, b) = tokio::join!(
        app.mutation(Method::POST, REGISTER, None)
            .json(&json!({"email":member_email,"invite":invitation,"password":PASSWORD}))
            .send(),
        app.mutation(Method::POST, REGISTER, None)
            .json(&json!({"email":"Member@Example.Test","invite":invitation,"password":PASSWORD}))
            .send()
    );
    let mut candidates = [a.unwrap(), b.unwrap()];
    candidates.sort_by_key(Response::status);
    assert_eq!(
        candidates.each_ref().map(|reply| reply.status().as_u16()),
        [200, 403]
    );
    let [accepted, _] = candidates;
    let mut member = sign_in(&app, accepted).await;
    let profile = user(&app, &member).await;
    let member_email = string(&profile["email"]);
    assert_eq!(
        details(&app, "invite", &invitation).await,
        json!({"valid":false})
    );
    assert_eq!(
        app.get(invite_path, Some(&admin), 200).await[0]["used_by_email"],
        member_email
    );
    assert_eq!(
        app.get("/api/admin/overview", Some(&admin), 200).await["users"]["total"],
        2
    );
    // River stores finalized_at as text or integer Unix seconds; both count within the day.
    let before = app.get("/api/admin/overview", Some(&admin), 200).await["queue"].clone();
    sqlx::query(
        "INSERT INTO river_job(kind,state,finalized_at) VALUES
           ('overview_probe','completed',unixepoch()),
           ('overview_probe','completed',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
           ('overview_probe','discarded',unixepoch()-172800)",
    )
    .execute(&app.db(None).await)
    .await
    .unwrap();
    let after = app.get("/api/admin/overview", Some(&admin), 200).await["queue"].clone();
    assert_eq!(
        after["done"].as_i64(),
        before["done"].as_i64().map(|done| done + 2)
    );
    assert_eq!(after["failed"], before["failed"]);
    response(
        bearer(
            &app,
            Method::GET,
            "/api/configuration/appearance",
            Some(stray),
        ),
        401,
    )
    .await;
    app.get("/api/configuration/appearance", Some(&member), 200)
        .await;
    let member_db = app.db(Some(&member)).await;
    sqlx::query(
        "INSERT INTO accounts(type,provider,label,email,host,port,security,username,secret)
        VALUES('mail','manual','Fixture',?,'fixture.example.test',993,'tls','synthetic',x'00')",
    )
    .bind(member_email)
    .execute(&member_db)
    .await
    .unwrap();
    let usage = app.get("/api/admin/system", Some(&admin), 200).await;
    assert!(usage["database"].as_i64().unwrap() > 0);
    let started = usage["startedAt"].as_i64().unwrap();
    assert!(started > 1_700_000_000 && started <= jiff::Timestamp::now().as_second());
    // The breakdown is measured in the background: the first answer says so, a later one has it.
    let mut mine = app.get("/api/system", Some(&member), 200).await;
    assert_eq!(mine["storage"]["measuring"], true);
    for _ in 0..50 {
        if mine["storage"]["measuring"] == false {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        mine = app.get("/api/system", Some(&member), 200).await;
    }
    assert_eq!(mine["storage"]["measuring"], false);
    let parts = elements(&mine["storage"]["parts"]);
    let total = mine["storage"]["total"].as_i64().unwrap();
    assert!(total > 0);
    assert_eq!(
        parts
            .iter()
            .map(|part| part["bytes"].as_i64().unwrap())
            .sum::<i64>(),
        total
    );
    assert!(parts.iter().any(|part| part["kind"] == "mail"));
    assert_eq!(
        usage["totals"],
        json!({"users":2,"messages":0,"accounts":1})
    );
    let storage = elements(&usage["users"])
        .iter()
        .find(|row| row["id"] == member.id)
        .unwrap();
    assert!(storage["storage"].as_i64().unwrap() > 0);
    assert_eq!(user(&app, &member).await["mailConnected"], true);
    app.get("/api/admin/users", Some(&member), 403).await;
    send(
        &app,
        Method::PUT,
        "/api/admin/settings",
        &member,
        Some(json!({"signup":"open"})),
        403,
    )
    .await;
    let pending = token(
        &send(
            &app,
            Method::POST,
            invite_path,
            &admin,
            Some(json!({"days":1})),
            200,
        )
        .await,
        "invite",
    );
    assert_eq!(
        details(&app, "invite", &pending).await,
        json!({"valid":true,"email":null,"role":"user"})
    );
    sqlx::query("UPDATE invites SET expires_at=0 WHERE used_at IS NULL")
        .execute(&db)
        .await
        .unwrap();
    assert_eq!(
        details(&app, "invite", &pending).await,
        json!({"valid":false})
    );
    let revoked = token(
        &send(
            &app,
            Method::POST,
            invite_path,
            &admin,
            Some(json!({"note":"revoke me"})),
            200,
        )
        .await,
        "invite",
    );
    let invites = app.get(invite_path, Some(&admin), 200).await;
    let invite = elements(&invites)
        .iter()
        .find(|row| row["note"] == "revoke me")
        .unwrap();
    send(
        &app,
        Method::DELETE,
        &format!("{invite_path}/{}", string(&invite["id"])),
        &admin,
        None,
        200,
    )
    .await;
    assert_eq!(
        details(&app, "invite", &revoked).await,
        json!({"valid":false})
    );
    send(
        &app,
        Method::PUT,
        "/api/admin/settings",
        &admin,
        Some(json!({"signup":"open"})),
        200,
    )
    .await;
    assert_eq!(
        app.get("/api/auth/options", None, 200).await,
        json!({"setup":false,"signup":true})
    );
    let open = app.register("open").await;
    assert_eq!(user(&app, &open).await["role"], "user");

    let mut second = login(&app, &member_email.to_uppercase(), PASSWORD).await;
    let sessions = app.get("/api/account/sessions", Some(&member), 200).await;
    let mut current: Vec<_> = elements(&sessions)
        .iter()
        .map(|row| row["current"].as_bool().unwrap())
        .collect();
    current.sort_unstable();
    assert_eq!(current, [false, true]);
    let admin_session = app.get("/api/account/sessions", Some(&admin), 200).await;
    send(
        &app,
        Method::DELETE,
        &format!("/api/account/sessions/{}", string(&admin_session[0]["id"])),
        &member,
        None,
        404,
    )
    .await;
    let email = "new@example.test";
    for (email, password, status) in [
        (email.to_owned(), "incorrect", 403),
        (admin_email.to_uppercase(), PASSWORD, 409),
        (email.to_owned(), PASSWORD, 200),
    ] {
        send(
            &app,
            Method::PUT,
            "/api/account/email",
            &member,
            Some(json!({"email":email,"password":password})),
            status,
        )
        .await;
    }
    assert_eq!(user(&app, &second).await["email"], email);
    send(
        &app,
        Method::PUT,
        "/api/account/password",
        &member,
        Some(json!({"current":PASSWORD,"password":NEW_PASSWORD})),
        200,
    )
    .await;
    assert!(user(&app, &second).await.is_null());
    assert!(!user(&app, &member).await.is_null());
    app.write(
        Method::POST,
        LOGIN,
        None,
        json!({"email":email,"password":PASSWORD}),
        401,
    )
    .await;
    second = login(&app, email, NEW_PASSWORD).await;
    assert_eq!(
        send(
            &app,
            Method::POST,
            "/api/account/sessions/others",
            &member,
            None,
            200
        )
        .await["ended"],
        1
    );
    assert!(user(&app, &second).await.is_null());
    second = login(&app, email, NEW_PASSWORD).await;
    let sessions = app.get("/api/account/sessions", Some(&member), 200).await;
    let second_id = elements(&sessions)
        .iter()
        .find(|row| row["current"] == false)
        .unwrap();
    assert_eq!(
        send(
            &app,
            Method::DELETE,
            &format!("/api/account/sessions/{}", string(&second_id["id"])),
            &member,
            None,
            200
        )
        .await["ended"],
        1
    );
    assert!(user(&app, &second).await.is_null());

    let member_path = format!("/api/admin/users/{}", member.id);
    let reset_path = format!("{member_path}/reset");
    let expired = token(
        &send(&app, Method::POST, &reset_path, &admin, None, 200).await,
        "reset",
    );
    sqlx::query("UPDATE password_resets SET expires_at=1")
        .execute(&db)
        .await
        .unwrap();
    assert_eq!(
        details(&app, "reset", &expired).await,
        json!({"valid":false})
    );
    let replaced = token(
        &send(&app, Method::POST, &reset_path, &admin, None, 200).await,
        "reset",
    );
    let reset = token(
        &send(
            &app,
            Method::POST,
            &reset_path,
            &admin,
            Some(json!({})),
            200,
        )
        .await,
        "reset",
    );
    assert_eq!(
        details(&app, "reset", &replaced).await,
        json!({"valid":false})
    );
    assert_eq!(
        details(&app, "reset", &reset).await,
        json!({"valid":true,"email":email,"clearsTwoStep":false,"revokesApps":true,"passwordMinLength":15})
    );
    let statuses = join_all((0..2).map(|_| {
        app.mutation(Method::POST, RESET, None)
            .json(&json!({"token":reset,"password":RESET_PASSWORD}))
            .send()
    }))
    .await;
    let mut statuses: Vec<_> = statuses
        .into_iter()
        .map(|reply| reply.unwrap().status().as_u16())
        .collect();
    statuses.sort_unstable();
    assert_eq!(statuses, [200, 403]);
    assert!(user(&app, &member).await.is_null());
    member = login(&app, email, RESET_PASSWORD).await;
    assert_eq!(user(&app, &member).await["role"], "user");
    assert_eq!(details(&app, "reset", &reset).await, json!({"valid":false}));
    send(
        &app,
        Method::PATCH,
        &member_path,
        &admin,
        Some(json!({"role":"admin"})),
        200,
    )
    .await;
    assert_eq!(user(&app, &member).await["role"], "admin");
    app.get("/api/admin/users", Some(&member), 200).await;
    seed_app_access(&db, &member.id, "before-disable").await;
    send(
        &app,
        Method::PATCH,
        &member_path,
        &admin,
        Some(json!({"disabled":true})),
        200,
    )
    .await;
    // Disabling disconnects the apps for good: enabling again brings none back.
    assert_eq!(app_access(&db, &member.id).await, [0, 0, 0]);
    assert!(user(&app, &member).await.is_null());
    app.write(
        Method::POST,
        LOGIN,
        None,
        json!({"email":email,"password":RESET_PASSWORD}),
        401,
    )
    .await;
    send(
        &app,
        Method::PATCH,
        &member_path,
        &admin,
        Some(json!({"disabled":false})),
        200,
    )
    .await;
    member = login(&app, email, RESET_PASSWORD).await;
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM personal_tokens WHERE user_id=?")
            .bind(&member.id)
            .fetch_one(&db)
            .await
            .unwrap(),
        0
    );
    let audit = app.get("/api/admin/audit", Some(&admin), 200).await;
    let events: BTreeSet<_> = elements(&audit)
        .iter()
        .map(|row| string(&row["action"]))
        .collect();
    assert!(
        BTreeSet::from([
            "account.email",
            "account.password",
            "account.password-reset",
            "invite.revoke",
            "user.disable",
            "signup.change"
        ])
        .is_subset(&events)
    );
    response(
        app.request(Method::POST, "/api/auth/logout")
            .header(header::COOKIE, &admin.cookie),
        403,
    )
    .await;
    assert!(!user(&app, &admin).await.is_null());
    let logout = response(
        app.mutation(Method::POST, "/api/auth/logout", Some(&admin)),
        200,
    )
    .await;
    assert!(
        logout.headers()[header::SET_COOKIE]
            .to_str()
            .unwrap()
            .contains("Max-Age=0")
    );
    assert!(user(&app, &admin).await.is_null());
}

#[tokio::test]
async fn auth_sliding_session_rotation_is_concurrent_and_durable() {
    let mut app = App::new();
    app.env("POSTROOM_PUBLIC_URL", "https://mail.example.test");
    app.start("--http-only").await;
    let original = app.register("owner").await;
    let before = user(&app, &original).await;
    let old_id = app.get("/api/account/sessions", Some(&original), 200).await[0]["id"].clone();
    let fresh = response(app.mutation(Method::POST, RENEW, Some(&original)), 200).await;
    assert!(!fresh.headers().contains_key(header::SET_COOKIE));
    assert_eq!(fresh.json::<Value>().await.unwrap()["user"], before);
    let db = app.db(None).await;
    sqlx::query(
        "UPDATE sessions SET rotated_at=rotated_at-86400000,expires_at=expires_at-86400000",
    )
    .execute(&db)
    .await
    .unwrap();
    let replies =
        join_all((0..4).map(|_| response(app.mutation(Method::POST, RENEW, Some(&original)), 200)))
            .await;
    let renewed = User {
        id: original.id.clone(),
        cookie: cookie(&replies[0]),
    };
    assert_ne!(renewed.cookie, original.cookie);
    let expires = user(&app, &renewed).await["expires_at"].clone();
    for reply in replies {
        assert_eq!(cookie(&reply), renewed.cookie);
        assert_eq!(
            reply.json::<Value>().await.unwrap()["user"]["expires_at"],
            expires
        );
    }
    assert!(!user(&app, &original).await.is_null());
    assert_eq!(
        app.get("/api/account/sessions", Some(&renewed), 200).await[0]["id"],
        old_id
    );
    sqlx::query("UPDATE sessions SET previous_expires_at=1")
        .execute(&db)
        .await
        .unwrap();
    assert!(user(&app, &original).await.is_null());
    response(app.mutation(Method::POST, RENEW, Some(&original)), 401).await;
    assert!(!user(&app, &renewed).await.is_null());
    app.stop().await;
    app.start("--http-only").await;
    assert!(!user(&app, &renewed).await.is_null());
    sqlx::query("UPDATE sessions SET expires_at=1")
        .execute(&db)
        .await
        .unwrap();
    assert!(user(&app, &renewed).await.is_null());
    response(app.mutation(Method::POST, RENEW, Some(&renewed)), 401).await;
}

#[tokio::test]
async fn auth_rate_limit_persists_and_respects_proxy_configuration() {
    let mut app = App::new();
    app.start("--http-only").await;
    let bad = json!({"email":"absent@example.test","password":PASSWORD});
    let statuses = join_all((1..=12).map(|ip| {
        app.mutation(Method::POST, LOGIN, None)
            .header("X-Forwarded-For", format!("192.0.2.{ip}"))
            .json(&bad)
            .send()
    }))
    .await;
    let mut statuses: Vec<_> = statuses
        .into_iter()
        .map(|reply| reply.unwrap().status().as_u16())
        .collect();
    statuses.sort_unstable();
    assert_eq!(statuses, [&[401; 10][..], &[429; 2]].concat());
    app.stop().await;
    app.start("--http-only").await;
    app.write(Method::POST, LOGIN, None, bad.clone(), 429).await;
    sqlx::query("UPDATE rate_limits SET resets_at=1")
        .execute(&app.db(None).await)
        .await
        .unwrap();
    app.write(Method::POST, LOGIN, None, bad.clone(), 401).await;
    let mut trusted = App::new();
    trusted.env("POSTROOM_TRUST_PROXY", "true");
    trusted.start("--http-only").await;
    for ip in 1..=12 {
        let (forwarded, status) = match ip {
            11 => ("192.0.2.12, 198.51.100.1".into(), 429),
            12 => ("192.0.2.12, 198.51.100.2".into(), 401),
            _ => (format!("192.0.2.{ip}, 198.51.100.1"), 401),
        };
        response(
            trusted
                .mutation(Method::POST, LOGIN, None)
                .header("X-Forwarded-For", forwarded)
                .json(&bad),
            status,
        )
        .await;
    }
    // A listed proxy network (a cluster's ingress) is trusted without POSTROOM_TRUST_PROXY,
    // and the trusted hops after the client (a CDN in front of it) are skipped.
    let mut ingress = App::new();
    ingress.env("POSTROOM_TRUSTED_PROXIES", "127.0.0.0/8, 198.51.100.0/24");
    ingress.start("--http-only").await;
    for hop in 1..=11 {
        response(
            ingress
                .mutation(Method::POST, LOGIN, None)
                .header("X-Forwarded-For", format!("203.0.113.7, 198.51.100.{hop}"))
                .json(&bad),
            if hop == 11 { 429 } else { 401 },
        )
        .await;
    }
    response(
        ingress
            .mutation(Method::POST, LOGIN, None)
            .header("X-Forwarded-For", "203.0.113.8, 198.51.100.1")
            .json(&bad),
        401,
    )
    .await;
}

/// Gives a user an app's access: a personal MCP token, a connected OAuth app's grant and an
/// authorization waiting for its code exchange. `tag` keeps each call's rows apart.
async fn seed_app_access(db: &sqlx::SqlitePool, user: &str, tag: &str) {
    sqlx::query("INSERT INTO personal_tokens(user_id,token_digest,scopes,created_at) VALUES (?,randomblob(32),'mail.read',0)")
        .bind(user).execute(db).await.unwrap();
    sqlx::query("INSERT OR IGNORE INTO oauth_clients(id,name,redirect_uris,created_at) VALUES ('fixture','Fixture','[]',0)")
        .execute(db).await.unwrap();
    sqlx::query("INSERT INTO oauth_grants(id,client_id,user_id,resource,scopes,redirect_host,created_at,access_digest,access_expires_at,refresh_digest,refresh_expires_at)
        VALUES (?,'fixture',?,'fixture','mail.read','localhost',0,randomblob(32),9999999999999,randomblob(32),9999999999999)")
        .bind(tag).bind(user).execute(db).await.unwrap();
    sqlx::query("INSERT INTO oauth_codes(code_digest,client_id,user_id,redirect_uri,challenge,resource,scopes,expires_at)
        VALUES (randomblob(32),'fixture',?,'http://localhost/cb',?,'fixture','mail.read',9999999999999)")
        .bind(user).bind("c".repeat(43)).execute(db).await.unwrap();
}

/// How many personal tokens, OAuth grants and pending OAuth codes a user has.
async fn app_access(db: &sqlx::SqlitePool, user: &str) -> [i64; 3] {
    let mut counts = [0; 3];
    for (count, query) in counts.iter_mut().zip([
        "SELECT count(*) FROM personal_tokens WHERE user_id=?",
        "SELECT count(*) FROM oauth_grants WHERE user_id=?",
        "SELECT count(*) FROM oauth_codes WHERE user_id=?",
    ]) {
        *count = sqlx::query_scalar(query)
            .bind(user)
            .fetch_one(db)
            .await
            .unwrap();
    }
    counts
}

pub(crate) fn totp(secret: &str, step: i64) -> String {
    let mut mac = Hmac::<Sha1>::new_from_slice(&BASE32.decode(secret.as_bytes()).unwrap()).unwrap();
    mac.update(&step.to_be_bytes());
    let bytes = mac.finalize().into_bytes();
    let offset = usize::from(bytes[19] & 15);
    let value = u32::from_be_bytes(bytes[offset..offset + 4].try_into().unwrap()) & 0x7fff_ffff;
    format!("{:06}", value % 1_000_000)
}

pub(crate) async fn step() -> i64 {
    let now = jiff::Timestamp::now().as_millisecond();
    let remaining = 30_000 - now % 30_000;
    if remaining < 4_000 {
        tokio::time::sleep(Duration::from_millis((remaining + 100) as u64)).await;
    }
    jiff::Timestamp::now().as_second() / 30
}

async fn challenge(app: &App, email: &str, password: &str) -> String {
    let reply = response(
        app.mutation(Method::POST, LOGIN, None)
            .json(&json!({"email":email,"password":password})),
        200,
    )
    .await;
    assert!(!reply.headers().contains_key(header::SET_COOKIE));
    let body: Value = reply.json().await.unwrap();
    assert_eq!(names(&body), BTreeSet::from(["secondFactor"]));
    string(&body["secondFactor"]).to_owned()
}

#[tokio::test]
async fn auth_two_step_one_time_codes_and_recovery() {
    let mut app = App::new();
    app.start("--http-only").await;
    let (admin, mut member) = app.users().await;
    let email = "tenant@example.test";
    let device = login(&app, email, PASSWORD).await;
    let server = app.db(None).await;
    let setup = "/api/account/totp/setup";
    let enable = "/api/account/totp/enable";
    let verify = "/api/auth/second-factor";
    let enrolled = send(&app, Method::POST, setup, &member, None, 200).await;
    assert!(string(&enrolled["uri"]).starts_with("otpauth://totp/"));
    assert!(string(&enrolled["uri"]).contains("issuer=Postroom"));
    assert!(string(&enrolled["qr"]).contains("<svg"));
    let seed = string(&enrolled["secret"]);
    let stored: Vec<u8> =
        sqlx::query_scalar("SELECT totp_secret FROM users WHERE totp_secret IS NOT NULL")
            .fetch_one(&server)
            .await
            .unwrap();
    for clear in [
        seed.as_bytes().to_vec(),
        BASE32.decode(seed.as_bytes()).unwrap(),
    ] {
        assert!(!stored.windows(clear.len()).any(|window| window == clear));
    }
    sqlx::query("UPDATE users SET totp_setup_expires_at=1 WHERE totp_secret IS NOT NULL")
        .execute(&server)
        .await
        .unwrap();
    send(
        &app,
        Method::POST,
        enable,
        &member,
        Some(json!({"code":totp(seed,step().await)})),
        409,
    )
    .await;
    let enrolled = send(&app, Method::POST, setup, &member, None, 200).await;
    let seed = string(&enrolled["secret"]);
    let current = step().await;
    let code = json!({"code":totp(seed,current-1)});
    send(&app, Method::POST, enable, &device, Some(code.clone()), 409).await;
    let recovery = send(&app, Method::POST, enable, &member, Some(code), 200).await;
    let recovery = elements(&recovery["recoveryCodes"]);
    assert_eq!(
        recovery.iter().map(string).collect::<BTreeSet<_>>().len(),
        10
    );
    let status = app.get(ACCOUNT, Some(&member), 200).await;
    assert_eq!(status["totp"]["enabled"], true);
    assert_eq!(status["totp"]["recoveryCodesLeft"], 10);
    assert!(user(&app, &device).await.is_null());
    assert_eq!(
        app.get("/api/admin/overview", Some(&admin), 200).await["users"]["two_step"],
        1
    );
    let stored: Vec<Vec<u8>> = sqlx::query_scalar("SELECT code_digest FROM recovery_codes")
        .fetch_all(&server)
        .await
        .unwrap();
    assert_eq!(
        stored.into_iter().collect::<BTreeSet<_>>(),
        recovery
            .iter()
            .map(|code| Sha256::digest(string(code).replace('-', "")).to_vec())
            .collect()
    );

    let one = challenge(&app, email, PASSWORD).await;
    let two = challenge(&app, email, PASSWORD).await;
    let active: Vec<Vec<u8>> = sqlx::query_scalar("SELECT token_digest FROM challenges")
        .fetch_all(&server)
        .await
        .unwrap();
    assert_eq!(active.len(), 2);
    assert!(active.contains(&Sha256::digest(&one).to_vec()));
    let code = totp(seed, current);
    let (a, b) = tokio::join!(
        app.mutation(Method::POST, verify, None)
            .json(&json!({"challenge":one,"code":code}))
            .send(),
        app.mutation(Method::POST, verify, None)
            .json(&json!({"challenge":two,"code":code}))
            .send()
    );
    let pair = [a.unwrap().status().as_u16(), b.unwrap().status().as_u16()];
    let (winner, loser) = if pair == [200, 401] {
        (one, two)
    } else {
        assert_eq!(pair, [401, 200]);
        (two, one)
    };
    app.write(
        Method::POST,
        verify,
        None,
        json!({"challenge":winner,"code":recovery[0]}),
        401,
    )
    .await;
    for _ in 0..4 {
        app.write(
            Method::POST,
            verify,
            None,
            json!({"challenge":loser,"code":"zzzz-zzzz-zzzz"}),
            401,
        )
        .await;
    }
    app.write(
        Method::POST,
        verify,
        None,
        json!({"challenge":loser,"code":recovery[0]}),
        401,
    )
    .await;
    let attempts: i64 = sqlx::query_scalar("SELECT attempts FROM challenges")
        .fetch_one(&server)
        .await
        .unwrap();
    assert_eq!(attempts, 5);
    let fresh = challenge(&app, email, PASSWORD).await;
    let reply = response(
        app.mutation(Method::POST, verify, None)
            .json(&json!({"challenge":fresh,"code":string(&recovery[0]).to_uppercase()})),
        200,
    )
    .await;
    let recovered = sign_in(&app, reply).await;
    assert_eq!(user(&app, &recovered).await["email"], email);
    assert_eq!(
        app.get(ACCOUNT, Some(&member), 200).await["totp"]["recoveryCodesLeft"],
        9
    );
    let pending = challenge(&app, email, PASSWORD).await;
    app.write(
        Method::POST,
        verify,
        None,
        json!({"challenge":pending,"code":recovery[0]}),
        401,
    )
    .await;
    let replace = send(
        &app,
        Method::POST,
        "/api/account/recovery-codes",
        &member,
        Some(json!({"code":recovery[1]})),
        200,
    )
    .await;
    let replacements = elements(&replace["recoveryCodes"]);
    assert!(recovery.iter().all(|code| !replacements.contains(code)));
    assert_eq!(
        app.get(ACCOUNT, Some(&member), 200).await["totp"]["recoveryCodesLeft"],
        10
    );
    app.write(
        Method::POST,
        verify,
        None,
        json!({"challenge":pending,"code":recovery[2]}),
        401,
    )
    .await;
    sqlx::query("UPDATE challenges SET expires_at=1")
        .execute(&server)
        .await
        .unwrap();
    app.write(
        Method::POST,
        verify,
        None,
        json!({"challenge":pending,"code":replacements[0]}),
        401,
    )
    .await;
    let pending = challenge(&app, email, PASSWORD).await;
    for (password, status) in [("wrong", 403), (PASSWORD, 200)] {
        send(
            &app,
            Method::POST,
            "/api/account/totp/disable",
            &member,
            Some(json!({"password":password})),
            status,
        )
        .await;
    }
    assert_eq!(
        app.get(ACCOUNT, Some(&member), 200).await["totp"]["enabled"],
        false
    );
    // Without an active authenticator, both confirmed changes answer the same conflict.
    for path in ["/api/account/totp/disable", "/api/account/recovery-codes"] {
        send(
            &app,
            Method::POST,
            path,
            &member,
            Some(json!({"password":PASSWORD})),
            409,
        )
        .await;
    }
    app.write(
        Method::POST,
        verify,
        None,
        json!({"challenge":pending,"code":replacements[0]}),
        401,
    )
    .await;
    login(&app, email, PASSWORD).await;
    let enrolled = send(&app, Method::POST, setup, &member, None, 200).await;
    send(
        &app,
        Method::POST,
        enable,
        &member,
        Some(json!({"code":totp(string(&enrolled["secret"]),step().await)})),
        200,
    )
    .await;
    let reset_path = format!("/api/admin/users/{}/reset", member.id);
    let db = app.db(None).await;
    // A reset disconnects the user's apps unless the administrator says otherwise.
    seed_app_access(&db, &member.id, "before-reset").await;
    let reset = token(
        &send(
            &app,
            Method::POST,
            &reset_path,
            &admin,
            Some(json!({})),
            200,
        )
        .await,
        "reset",
    );
    assert_eq!(details(&app, "reset", &reset).await["revokesApps"], true);
    app.write(
        Method::POST,
        RESET,
        None,
        json!({"token":reset,"password":RESET_PASSWORD}),
        200,
    )
    .await;
    assert!(user(&app, &member).await.is_null());
    assert_eq!(app_access(&db, &member.id).await, [0, 0, 0]);
    let pre_reset = challenge(&app, email, RESET_PASSWORD).await;
    seed_app_access(&db, &member.id, "kept-by-reset").await;
    let reset = token(
        &send(
            &app,
            Method::POST,
            &reset_path,
            &admin,
            Some(json!({"clearTwoStep":true,"revokeApps":false})),
            200,
        )
        .await,
        "reset",
    );
    let status = details(&app, "reset", &reset).await;
    assert_eq!(status["clearsTwoStep"], true);
    assert_eq!(status["revokesApps"], false);
    app.write(
        Method::POST,
        RESET,
        None,
        json!({"token":reset,"password":NEW_PASSWORD}),
        200,
    )
    .await;
    assert_eq!(app_access(&db, &member.id).await, [1, 1, 1]);
    app.write(
        Method::POST,
        verify,
        None,
        json!({"challenge":pre_reset,"code":replacements[0]}),
        401,
    )
    .await;
    member = login(&app, email, NEW_PASSWORD).await;
    assert_eq!(
        app.get(ACCOUNT, Some(&member), 200).await["totp"]["enabled"],
        false
    );
    let remaining: i64 = sqlx::query_scalar("SELECT count(*) FROM recovery_codes")
        .fetch_one(&server)
        .await
        .unwrap();
    assert_eq!(remaining, 0);
    // Each authenticator change is in the audit log, in the transaction that made it.
    let actions: BTreeSet<String> = sqlx::query_scalar("SELECT action FROM audit_log")
        .fetch_all(&server)
        .await
        .unwrap()
        .into_iter()
        .collect();
    for action in [
        "two-step.enable",
        "two-step.recovery-codes",
        "two-step.disable",
    ] {
        assert!(actions.contains(action), "{action}: {actions:?}");
    }
}

#[cfg(unix)]
#[tokio::test]
async fn auth_account_purge_survives_http_crash_and_mailbox_lease() {
    use rustix::fs::{FlockOperation, flock};

    let mut app = App::new();
    app.start("--http-only").await;
    let (owner, member) = app.users().await;
    let path = format!("/api/admin/users/{}", member.id);
    let server = app.db(None).await;
    let member_id: i64 = member.id.parse().unwrap();
    let owner_id: i64 = owner.id.parse().unwrap();
    let spec = app.get("/openapi.json", None, 200).await;
    let operation = &spec["paths"]["/api/admin/users/{id}"]["delete"];
    assert_eq!(operation["operationId"], "deleteAdminUsersById");
    assert_eq!(operation["security"], json!([{"session":[]}]));
    send(&app, Method::DELETE, &path, &member, None, 403).await;
    response(
        app.request(Method::DELETE, &path)
            .header(header::COOKIE, &owner.cookie),
        403,
    )
    .await;
    response(app.mutation(Method::DELETE, &path, None), 401).await;
    send(
        &app,
        Method::DELETE,
        "/api/admin/users/987654",
        &owner,
        None,
        404,
    )
    .await;
    send(
        &app,
        Method::DELETE,
        &format!("/api/admin/users/{owner_id}"),
        &owner,
        None,
        409,
    )
    .await;
    let pending = || async {
        let count: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM users WHERE pending_sign_in_session IS NOT NULL AND id=?",
        )
        .bind(member_id)
        .fetch_one(&server)
        .await
        .unwrap();
        (count == 0).then_some(())
    };
    eventually("background sign-in", Duration::from_secs(10), pending).await;
    for user in [&owner, &member] {
        app.get("/api/configuration/appearance", Some(user), 200)
            .await;
    }
    let db = app.db(Some(&member)).await;
    sqlx::raw_sql(
        "INSERT INTO accounts(type,label,email,host,port,security,username,secret,last_attempt_at)
           VALUES ('mail','Fixture','tenant@example.test','localhost',993,'tls','fixture',x'00',unixepoch());
         INSERT INTO accounts(type,label,url,secret,sync_interval_seconds,next_sync_at)
           VALUES ('caldav','Fixture','https://localhost/',x'00',60,unixepoch()+3600);
         INSERT INTO configuration(key,value,updated_at) VALUES('ai.embeddings.enabled','true',unixepoch());
         INSERT INTO folders(id,account_id,path,name,role,uid_validity) VALUES(1,1,'INBOX','Inbox','inbox',1);
         INSERT INTO messages(id,identity,size,body_cached) VALUES(101,'purge-fixture',10,1);
         INSERT INTO placements(message_id,folder_id,uid_validity,uid) VALUES(101,1,1,1);
         INSERT INTO work(kind,target,generation) VALUES('embed','message:101',1);"
    ).execute(&db).await.unwrap();
    let jobs = |id| {
        sqlx::query_scalar::<_, String>(
            "SELECT kind FROM river_job WHERE json_extract(args,'$.user_id')=? ORDER BY kind",
        )
        .bind(id)
        .fetch_all(&server)
    };
    assert!(jobs(member_id).await.unwrap().is_empty());
    let member = login(&app, "tenant@example.test", PASSWORD).await;
    eventually("member sign-in jobs", Duration::from_secs(10), pending).await;
    assert_eq!(
        jobs(member_id).await.unwrap(),
        ["search_embed", "sync_dav", "sync_imap"]
    );
    assert!(jobs(owner_id).await.unwrap().is_empty());
    let session: String = sqlx::query_scalar("SELECT id FROM sessions WHERE user_id=? LIMIT 1")
        .bind(member_id)
        .fetch_one(&server)
        .await
        .unwrap();
    sqlx::query("INSERT INTO push_devices(id,user_id,session_id,transport,credentials,preview,always_notify,created_at,generation)
        VALUES(?,?,?,'desktop',X'00',0,0,1,'fixture')").bind("a".repeat(64)).bind(member_id).bind(session)
        .execute(&server).await.unwrap();
    sqlx::query("INSERT INTO personal_tokens(user_id,token_digest,scopes,created_at) VALUES (?,randomblob(32),'mail.read',0)").bind(member_id).execute(&server).await.unwrap();
    sqlx::query("INSERT INTO oauth_clients(id,name,redirect_uris,created_at) VALUES ('fixture','Fixture','[]',0)").execute(&server).await.unwrap();
    sqlx::query("INSERT INTO oauth_grants(id,client_id,user_id,resource,scopes,redirect_host,created_at,access_digest,access_expires_at,refresh_digest,refresh_expires_at)
        VALUES ('grant','fixture',?,'fixture','mail.read','localhost',0,randomblob(32),1,randomblob(32),1)").bind(member_id).execute(&server).await.unwrap();
    send(
        &app,
        Method::PATCH,
        &path,
        &owner,
        Some(json!({"role":"admin"})),
        200,
    )
    .await;
    let directory = app.path().join("users").join(&member.id);
    let lease = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(
            app.path()
                .join("mailbox-leases")
                .join(format!("{}.lock", member.id)),
        )
        .unwrap();
    flock(&lease, FlockOperation::LockShared).unwrap();
    assert_eq!(
        send(&app, Method::DELETE, &path, &owner, None, 200).await,
        json!({"ok":true})
    );
    assert!(directory.is_dir());
    assert!(user(&app, &member).await.is_null());
    app.write(
        Method::POST,
        LOGIN,
        None,
        json!({"email":"tenant@example.test","password":PASSWORD}),
        401,
    )
    .await;
    send(
        &app,
        Method::PATCH,
        &path,
        &owner,
        Some(json!({"disabled":false})),
        404,
    )
    .await;
    let purges: Vec<i64> =
        sqlx::query_scalar("SELECT id FROM users WHERE purge_requested_at IS NOT NULL")
            .fetch_all(&server)
            .await
            .unwrap();
    assert_eq!(purges, [member_id]);
    let deleted: i64 = sqlx::query_scalar("SELECT count(*) FROM users WHERE id=?")
        .bind(member_id)
        .fetch_one(&server)
        .await
        .unwrap();
    assert_eq!(deleted, 1);
    for query in [
        "SELECT count(*) FROM job_runs WHERE user_id=?",
        "SELECT count(*) FROM sessions WHERE user_id=?",
        "SELECT count(*) FROM push_devices WHERE user_id=?",
        "SELECT count(*) FROM personal_tokens WHERE user_id=?",
        "SELECT count(*) FROM oauth_grants WHERE user_id=?",
    ] {
        let count: i64 = sqlx::query_scalar(query)
            .bind(member_id)
            .fetch_one(&server)
            .await
            .unwrap();
        assert_eq!(count, 0, "{query}");
    }
    app.stop().await;
    assert!(app.run(&["cron:run", "--once"]).await.status.success());
    assert!(directory.is_dir());
    assert!(!jobs(member_id).await.unwrap().is_empty());
    drop(lease);
    assert!(app.run(&["cron:run", "--once"]).await.status.success());
    assert!(!directory.exists());
    assert!(jobs(member_id).await.unwrap().is_empty());
    let purges: i64 =
        sqlx::query_scalar("SELECT count(*) FROM users WHERE purge_requested_at IS NOT NULL")
            .fetch_one(&server)
            .await
            .unwrap();
    assert_eq!(purges, 0);
    let email: String =
        sqlx::query_scalar("SELECT target_email FROM audit_log WHERE action='user.delete'")
            .fetch_one(&server)
            .await
            .unwrap();
    assert_eq!(email, "tenant@example.test");
    assert!(
        app.path()
            .join("users")
            .join(&owner.id)
            .join("postroom.sqlite")
            .is_file()
    );
    app.start("--http-only").await;
    send(&app, Method::DELETE, &path, &owner, None, 404).await;
    assert_eq!(user(&app, &owner).await["role"], "admin");
    let replacement = app.register("tenant").await;
    assert_ne!(replacement.id, member.id);
    assert_eq!(user(&app, &replacement).await["mailConnected"], false);
    assert!(!directory.exists());
}
