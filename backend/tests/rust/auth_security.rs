//! Session limits, the recent proof of identity that sensitive changes need, and the rule for new
//! passwords.

use argon2::{Argon2, PasswordHasher};
use reqwest::{Method, header};
use serde_json::{Value, json};

use crate::{
    auth::{cookie, login, step, totp, user},
    openapi::elements,
    support::{App, PASSWORD, SETUP_CODE, User, response, string},
};

const DAY: i64 = 86_400_000;
const REGISTER: &str = "/api/auth/register";
const RENEW: &str = "/api/auth/renew";
const SESSIONS: &str = "/api/account/sessions";
const VERIFY: &str = "/api/account/verify";
const CHANGE_PASSWORD: &str = "/api/account/password";
const NEW_PASSWORD: &str = "synthetic replacement passphrase";

fn now() -> i64 {
    jiff::Timestamp::now().as_millisecond()
}

/// The `Max-Age` of a reply's session cookie, in seconds.
fn max_age(reply: &reqwest::Response) -> i64 {
    let cookie = reply.headers()[header::SET_COOKIE].to_str().unwrap();
    cookie
        .split(';')
        .find_map(|part| part.trim().strip_prefix("Max-Age="))
        .unwrap()
        .parse()
        .unwrap()
}

/// The ID of the session that authenticates `user`.
async fn session_id(app: &App, user: &User) -> String {
    let sessions = app.get(SESSIONS, Some(user), 200).await;
    let current = elements(&sessions)
        .iter()
        .find(|session| session["current"] == true)
        .unwrap();
    string(&current["id"]).to_owned()
}

/// Ages every session's proof of identity past the ten-minute window.
async fn forget_proofs(app: &App) {
    sqlx::query("UPDATE sessions SET verified_at = 0")
        .execute(&app.db(None).await)
        .await
        .unwrap();
}

/// A sensitive change that the server refuses until the session proves who the user is.
async fn needs_proof(app: &App, method: Method, path: &str, user: &User, body: Value) {
    let problem = app.write(method.clone(), path, Some(user), body, 403).await;
    assert_eq!(problem["code"], "verification-required", "{method} {path}");
    assert_eq!(
        problem["message"], "Confirm it's you to make this change.",
        "{method} {path}"
    );
}

#[tokio::test]
async fn sessions_end_after_their_idle_and_absolute_limits() {
    // The settings are whole days from 1 to 3650; the server does not start with another value.
    let mut refused = App::new();
    refused.env("POSTROOM_SESSION_MAX_DAYS", "0");
    let output = refused
        .run(&["serve", "--bind", "127.0.0.1", "--port", "0", "--http-only"])
        .await;
    assert!(!output.status.success());
    assert!(
        String::from_utf8_lossy(&output.stderr)
            .contains("POSTROOM_SESSION_MAX_DAYS must be a whole number of days from 1 to 3650.")
    );

    let mut app = App::new();
    app.env("POSTROOM_SESSION_IDLE_DAYS", "7");
    app.env("POSTROOM_SESSION_MAX_DAYS", "30");
    app.start("--http-only").await;
    let email = "owner@example.test";
    let registered = response(
        app.mutation(Method::POST, REGISTER, None)
            .json(&json!({"email":email,"password":PASSWORD,"setupCode":SETUP_CODE})),
        200,
    )
    .await;
    // The cookie lasts until the absolute limit; the server ends an idle session sooner.
    assert_eq!(max_age(&registered), 30 * 86_400);
    let started = now();
    let owner = User {
        id: String::new(),
        cookie: cookie(&registered),
    };
    let expires = user(&app, &owner).await["expires_at"].as_i64().unwrap();
    assert!((started - 5_000 + 7 * DAY..=now() + 7 * DAY).contains(&expires));
    assert_eq!(
        app.get(SESSIONS, Some(&owner), 200).await[0]["expiresAt"],
        expires
    );

    // Unused for longer than the idle limit, the session has ended.
    let db = app.db(None).await;
    sqlx::query("UPDATE sessions SET last_seen_at = ?")
        .bind(now() - 7 * DAY - 60_000)
        .execute(&db)
        .await
        .unwrap();
    assert!(user(&app, &owner).await.is_null());
    app.get("/api/account", Some(&owner), 401).await;
    response(app.mutation(Method::POST, RENEW, Some(&owner)), 401).await;

    // In use all along, a session from 29 days ago gets a new token but not a longer life, even
    // with an expiry that a renewal before these limits set a year ahead.
    let used = login(&app, email, PASSWORD).await;
    let id = session_id(&app, &used).await;
    let signed_in = now() - 29 * DAY;
    sqlx::query("UPDATE sessions SET created_at = ?, rotated_at = ?, expires_at = ? WHERE id = ?")
        .bind(signed_in)
        .bind(now() - 2 * DAY)
        .bind(now() + 365 * DAY)
        .bind(&id)
        .execute(&db)
        .await
        .unwrap();
    let renewed = response(app.mutation(Method::POST, RENEW, Some(&used)), 200).await;
    assert!((1..=86_400).contains(&max_age(&renewed)));
    let renewed = User {
        id: String::new(),
        cookie: cookie(&renewed),
    };
    assert_ne!(renewed.cookie, used.cookie);
    let expires = user(&app, &renewed).await["expires_at"].as_i64().unwrap();
    assert!(expires <= signed_in + 30 * DAY, "{expires}");

    // Past the absolute limit, the session has ended however recently it was used.
    sqlx::query("UPDATE sessions SET created_at = ? WHERE id = ?")
        .bind(now() - 30 * DAY - 60_000)
        .bind(&id)
        .execute(&db)
        .await
        .unwrap();
    assert!(user(&app, &renewed).await.is_null());
    response(app.mutation(Method::POST, RENEW, Some(&renewed)), 401).await;

    // Ended sessions are neither listed nor counted.
    let fresh = login(&app, email, PASSWORD).await;
    assert_eq!(
        elements(&app.get(SESSIONS, Some(&fresh), 200).await).len(),
        1
    );
    assert_eq!(
        app.get("/api/admin/users", Some(&fresh), 200).await[0]["session_count"],
        1
    );
    // Using a session records it at most every five minutes, and moves its expiry with it.
    let id = session_id(&app, &fresh).await;
    sqlx::query("UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id = ?")
        .bind(now() - 6 * DAY)
        .bind(now() + DAY)
        .bind(&id)
        .execute(&db)
        .await
        .unwrap();
    let before = now();
    let expires = user(&app, &fresh).await["expires_at"].as_i64().unwrap();
    assert!(expires >= before + 7 * DAY, "{expires}");
    let (seen, stored): (i64, i64) =
        sqlx::query_as("SELECT last_seen_at, expires_at FROM sessions WHERE id = ?")
            .bind(&id)
            .fetch_one(&db)
            .await
            .unwrap();
    assert!(seen >= before);
    assert_eq!(stored, expires);
}

#[tokio::test]
async fn sensitive_changes_need_a_recent_proof_of_identity() {
    let mut app = App::new();
    app.env("POSTROOM_PUBLIC_URL", "https://mail.example.test");
    app.start("--http-only").await;
    let (owner, tenant) = app.users().await;
    let email = "owner@example.test";
    // Signing in counts as a proof, so a new session can make sensitive changes at once.
    for enabled in [true, false] {
        app.write(
            Method::PATCH,
            "/api/mcp/access",
            Some(&owner),
            json!({"enabled":enabled}),
            200,
        )
        .await;
    }

    forget_proofs(&app).await;
    let reset = format!("/api/admin/users/{}/reset", tenant.id);
    let manage = format!("/api/admin/users/{}", tenant.id);
    for (method, path, body) in [
        (Method::POST, "/api/account/totp/setup", json!({})),
        (
            Method::POST,
            "/api/account/totp/enable",
            json!({"code":"123456"}),
        ),
        (Method::POST, "/api/account/totp/disable", json!({})),
        (Method::POST, "/api/account/recovery-codes", json!({})),
        (Method::POST, "/api/account/passkeys/options", json!({})),
        (Method::DELETE, "/api/account/passkeys/AAAA", json!({})),
        (Method::PATCH, "/api/mcp/access", json!({"enabled":true})),
        (Method::POST, "/api/mcp/token", json!({})),
        (Method::POST, reset.as_str(), json!({})),
        (Method::POST, "/api/admin/invites", json!({})),
        (Method::PATCH, manage.as_str(), json!({"role":"admin"})),
        (Method::PATCH, manage.as_str(), json!({"disabled":true})),
        (Method::DELETE, manage.as_str(), json!({})),
    ] {
        needs_proof(&app, method, path, &owner, body).await;
    }
    // Changes that hand over nothing need no proof.
    app.write(
        Method::PATCH,
        "/api/mcp/access",
        Some(&owner),
        json!({"enabled":false}),
        200,
    )
    .await;
    app.write(
        Method::PATCH,
        &manage,
        Some(&owner),
        json!({"role":"user","disabled":false}),
        200,
    )
    .await;
    app.write(
        Method::PATCH,
        "/api/account",
        Some(&owner),
        json!({"name":"Owner"}),
        200,
    )
    .await;
    // Without a passkey, only the password can confirm.
    app.write(
        Method::POST,
        "/api/account/verify/passkey/options",
        Some(&owner),
        json!({}),
        409,
    )
    .await;

    // A password change asks for the current password, but it proves nothing for later changes.
    app.write(
        Method::PUT,
        CHANGE_PASSWORD,
        Some(&owner),
        json!({"current":PASSWORD,"password":NEW_PASSWORD}),
        200,
    )
    .await;
    needs_proof(&app, Method::POST, "/api/mcp/token", &owner, json!({})).await;

    let wrong = app
        .write(
            Method::POST,
            VERIFY,
            Some(&owner),
            json!({"password":PASSWORD}),
            403,
        )
        .await;
    assert_eq!(wrong["message"], "Your password is not correct.");
    assert!(wrong.get("code").is_none());
    let before = now();
    let verified = app
        .write(
            Method::POST,
            VERIFY,
            Some(&owner),
            json!({"password":NEW_PASSWORD}),
            200,
        )
        .await;
    let until = verified["verifiedUntil"].as_i64().unwrap();
    assert!((before + 10 * 60_000..=now() + 10 * 60_000).contains(&until));
    app.write(Method::POST, "/api/mcp/token", Some(&owner), json!({}), 200)
        .await;
    app.write(Method::POST, &reset, Some(&owner), json!({}), 200)
        .await;
    // The proof belongs to the session that made it.
    needs_proof(&app, Method::POST, "/api/mcp/token", &tenant, json!({})).await;

    // Turning on two-step sign-in, within the proof.
    let enrolled = app
        .write(
            Method::POST,
            "/api/account/totp/setup",
            Some(&owner),
            json!({}),
            200,
        )
        .await;
    let seed = string(&enrolled["secret"]).to_owned();
    let current = step().await;
    let codes = app
        .write(
            Method::POST,
            "/api/account/totp/enable",
            Some(&owner),
            json!({"code":totp(&seed, current)}),
            200,
        )
        .await;
    let recovery: Vec<&str> = elements(&codes["recoveryCodes"])
        .iter()
        .map(string)
        .collect();

    // With two-step sign-in on, the password alone proves nothing.
    forget_proofs(&app).await;
    let missing = app
        .write(
            Method::POST,
            VERIFY,
            Some(&owner),
            json!({"password":NEW_PASSWORD}),
            403,
        )
        .await;
    assert_eq!(
        missing["message"],
        "Enter the code from your authenticator app, or a recovery code."
    );
    app.write(
        Method::POST,
        VERIFY,
        Some(&owner),
        json!({"password":NEW_PASSWORD,"code":totp(&seed, current - 10)}),
        403,
    )
    .await;
    app.write(
        Method::POST,
        VERIFY,
        Some(&owner),
        json!({"password":NEW_PASSWORD,"code":recovery[0]}),
        200,
    )
    .await;
    // A recovery code works once.
    forget_proofs(&app).await;
    app.write(
        Method::POST,
        VERIFY,
        Some(&owner),
        json!({"password":NEW_PASSWORD,"code":recovery[0]}),
        403,
    )
    .await;
    app.write(
        Method::POST,
        VERIFY,
        Some(&owner),
        json!({"password":NEW_PASSWORD,"code":recovery[1]}),
        200,
    )
    .await;
    // Turning it off still checks a password the body sends, and otherwise relies on the proof.
    app.write(
        Method::POST,
        "/api/account/totp/disable",
        Some(&owner),
        json!({"password":PASSWORD}),
        403,
    )
    .await;
    app.write(
        Method::POST,
        "/api/account/totp/disable",
        Some(&owner),
        json!({}),
        200,
    )
    .await;

    // A new sign-in proves who the user is.
    forget_proofs(&app).await;
    let signed_in = login(&app, email, NEW_PASSWORD).await;
    app.write(Method::DELETE, &manage, Some(&signed_in), json!({}), 200)
        .await;
}

#[tokio::test]
async fn new_passwords_follow_the_length_and_common_password_rule() {
    // The first administrator from the command line follows the rule too.
    let cli = App::new();
    let file = tempfile::NamedTempFile::new_in(cli.path()).unwrap();
    std::fs::write(file.path(), "fourteen chars\n").unwrap();
    let refused = cli
        .run(&[
            "user:create-admin",
            "cli@example.test",
            "--password-file",
            file.path().to_str().unwrap(),
        ])
        .await;
    assert!(!refused.status.success());
    assert!(
        String::from_utf8_lossy(&refused.stderr)
            .contains("Use a password with at least 15 characters.")
    );

    let mut app = App::new();
    app.start("--http-only").await;
    let email = "owner@example.test";
    let register =
        |password: &str| json!({"email":email,"password":password,"setupCode":SETUP_CODE});
    for (password, message) in [
        // 14 Unicode code points: length counts characters, not bytes or UTF-16 units.
        (
            "🦀".repeat(14),
            "Use a password with at least 15 characters.",
        ),
        (
            "x".repeat(1025),
            "Use a password with at most 1024 characters.",
        ),
        // A common password, in any letter case.
        (
            "1234567890QWERTYUIOP".into(),
            "This password is on a list of common passwords. Choose another.",
        ),
    ] {
        let problem = app
            .write(Method::POST, REGISTER, None, register(&password), 400)
            .await;
        assert_eq!(problem["message"], message);
    }
    let owner = response(
        app.mutation(Method::POST, REGISTER, None)
            .json(&register(PASSWORD)),
        200,
    )
    .await;
    let owner = User {
        id: String::new(),
        cookie: cookie(&owner),
    };

    // Without a second factor, a changed password needs 15 characters too.
    assert_eq!(
        app.get("/api/account", Some(&owner), 200).await["passwordMinLength"],
        15
    );
    let change = |password: &str| json!({"current":PASSWORD,"password":password});
    let short = app
        .write(
            Method::PUT,
            CHANGE_PASSWORD,
            Some(&owner),
            change("kx7#vq2m"),
            400,
        )
        .await;
    assert_eq!(
        short["message"],
        "Use a password with at least 15 characters."
    );

    // With an authenticator, 8 are enough, but still not a common one.
    let enrolled = app
        .write(
            Method::POST,
            "/api/account/totp/setup",
            Some(&owner),
            json!({}),
            200,
        )
        .await;
    app.write(
        Method::POST,
        "/api/account/totp/enable",
        Some(&owner),
        json!({"code":totp(string(&enrolled["secret"]), step().await)}),
        200,
    )
    .await;
    assert_eq!(
        app.get("/api/account", Some(&owner), 200).await["passwordMinLength"],
        8
    );
    for (password, message) in [
        ("seven c", "Use a password with at least 8 characters."),
        (
            "Password1",
            "This password is on a list of common passwords. Choose another.",
        ),
    ] {
        let problem = app
            .write(
                Method::PUT,
                CHANGE_PASSWORD,
                Some(&owner),
                change(password),
                400,
            )
            .await;
        assert_eq!(problem["message"], message);
    }
    app.write(
        Method::PUT,
        CHANGE_PASSWORD,
        Some(&owner),
        change("kx7#vq2m"),
        200,
    )
    .await;
    let challenge = app
        .write(
            Method::POST,
            "/api/auth/login",
            None,
            json!({"email":email,"password":"kx7#vq2m"}),
            200,
        )
        .await;
    assert!(challenge["secondFactor"].is_string());

    // A reset link's rule follows the second factor the account keeps after it.
    app.write(
        Method::PUT,
        "/api/admin/settings",
        Some(&owner),
        json!({"signup":"open"}),
        200,
    )
    .await;
    let member = app.register("member").await;
    let enrolled = app
        .write(
            Method::POST,
            "/api/account/totp/setup",
            Some(&member),
            json!({}),
            200,
        )
        .await;
    app.write(
        Method::POST,
        "/api/account/totp/enable",
        Some(&member),
        json!({"code":totp(string(&enrolled["secret"]), step().await)}),
        200,
    )
    .await;
    let reset_path = format!("/api/admin/users/{}/reset", member.id);
    for (clear_two_step, minimum, status) in [(true, 15, 400), (false, 8, 200)] {
        let link = app
            .write(
                Method::POST,
                &reset_path,
                Some(&owner),
                json!({"clearTwoStep":clear_two_step}),
                200,
            )
            .await;
        let link = url::Url::parse(string(&link["url"])).unwrap();
        let token = link
            .query_pairs()
            .find(|(key, _)| key == "reset")
            .unwrap()
            .1
            .into_owned();
        let query = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("token", &token)
            .finish();
        let status_reply = app
            .get(&format!("/api/auth/reset?{query}"), None, 200)
            .await;
        assert_eq!(status_reply["passwordMinLength"], minimum);
        app.write(
            Method::POST,
            "/api/auth/reset",
            None,
            json!({"token":token,"password":"kx7#vq2m"}),
            status,
        )
        .await;
    }

    // A password set before this rule keeps signing in.
    let hash = Argon2::default()
        .hash_password(b"tenletters")
        .unwrap()
        .to_string();
    sqlx::query("UPDATE users SET password_hash = ? WHERE email = ?")
        .bind(hash)
        .bind("member@example.test")
        .execute(&app.db(None).await)
        .await
        .unwrap();
    let challenge = app
        .write(
            Method::POST,
            "/api/auth/login",
            None,
            json!({"email":"member@example.test","password":"tenletters"}),
            200,
        )
        .await;
    assert!(challenge["secondFactor"].is_string());
}
