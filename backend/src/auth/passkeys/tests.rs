use axum::http::HeaderValue;
use reqwest::{Client, Method, Response};
use serde_json::{Value, json};
use webauthn_authenticator_rs::{prelude::*, softpasskey::SoftPasskey};

use super::*;

const ORIGIN: &str = "https://postroom.example.test";
const ENROLL: &str = "/api/account/passkeys";
const ENROLL_OPTIONS: &str = "/api/account/passkeys/options";
const LOGIN_OPTIONS: &str = "/api/auth/passkey/options";
const VERIFY: &str = "/api/auth/passkey/verify";

struct Service {
    root: tempfile::TempDir,
    store: Store,
    url: String,
    client: Client,
    task: tokio::task::JoinHandle<()>,
}

impl Service {
    async fn start() -> anyhow::Result<Self> {
        CONFIG.get_or_init(|| {
            Config::new(ORIGIN, false, Vec::new()).map_err(|error| error.to_string())
        });
        let root = tempfile::tempdir()?;
        let store = Store::open(root.path().to_owned()).await?;
        let queue = riverqueue::Client::builder(store.server.clone()).build()?;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let url = format!("http://{}", listener.local_addr()?);
        let router = crate::api::router(Server {
            store: store.clone(),
            queue,
        });
        let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let client = Client::builder().no_proxy().build()?;
        Ok(Self {
            root,
            store,
            url,
            client,
            task,
        })
    }

    async fn account(&self, email: &str) -> anyhow::Result<(i64, String)> {
        let mut tx = self.store.server.begin().await?;
        let user = insert_account(&mut tx, email, "", DUMMY_HASH, Role::User, now()).await?;
        tx.commit().await?;
        Ok((user, self.session(user).await?))
    }

    async fn session(&self, user: i64) -> anyhow::Result<String> {
        let mut tx = self.store.server.begin().await?;
        let cookie = start(&mut tx, user, &HeaderMap::new(), now())
            .await
            .map_err(|e| anyhow::anyhow!(e.1))?;
        tx.commit().await?;
        Ok(session_token(cookie.to_str()?))
    }

    async fn request(
        &self,
        method: Method,
        path: &str,
        cookie: Option<&str>,
        body: Option<&Value>,
        expected: StatusCode,
    ) -> anyhow::Result<Response> {
        let mut request = self
            .client
            .request(method.clone(), format!("{}{path}", self.url))
            .header(header::ORIGIN, ORIGIN);
        if let Some(cookie) = cookie {
            request = request.header(header::COOKIE, cookie);
        }
        if let Some(body) = body {
            request = request.json(body);
        }
        let response = request.send().await?;
        if response.status() != expected {
            anyhow::bail!(
                "{method} {path}: expected {expected}, got {} with {}",
                response.status(),
                response.text().await?
            );
        }
        Ok(response)
    }

    async fn options(&self, path: &str, cookie: Option<&str>) -> anyhow::Result<Value> {
        Ok(self
            .request(Method::POST, path, cookie, None, StatusCode::OK)
            .await?
            .json()
            .await?)
    }
}

impl Drop for Service {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn session_token(cookie: &str) -> String {
    cookie.split(';').next().unwrap().to_owned()
}

fn browser_credential(credential: impl Serialize) -> Value {
    let mut credential = serde_json::to_value(credential).unwrap();
    let fields = credential.as_object_mut().unwrap();
    let extensions = fields.remove("extensions").unwrap();
    fields.insert("clientExtensionResults".into(), extensions);
    credential
}

fn assertion(
    authenticator: &mut SoftPasskey,
    options: &Value,
    id: &str,
    handle: &[u8],
    origin: &str,
    rp_id: &str,
    verify_user: bool,
) -> Value {
    let mut public_key = options["options"].clone();
    // The test authenticator requires an explicit allow list and does not populate userHandle.
    public_key["allowCredentials"] = json!([{ "id": id, "type": "public-key" }]);
    public_key["rpId"] = json!(rp_id);
    if !verify_user {
        public_key["userVerification"] = json!("discouraged");
    }
    let options_for_client = serde_json::from_value(json!({ "publicKey": public_key })).unwrap();
    let mut response = authenticator
        .do_authentication(Url::parse(origin).unwrap(), options_for_client)
        .unwrap();
    response.response.user_handle = Some(handle.to_vec());
    json!({ "challengeId": options["challengeId"], "response": browser_credential(response) })
}

#[tokio::test]
async fn verifies_passkeys_through_the_published_routes() -> anyhow::Result<()> {
    let service = Service::start().await?;
    assert!(service.root.path().join("server.sqlite").is_file());
    let (alice, owner) = service.account("alice@example.test").await?;
    let other_session = service.session(alice).await?;
    let (bob, stranger) = service.account("bob@example.test").await?;
    let mut authenticator = SoftPasskey::new(true);
    let enroll = service.options(ENROLL_OPTIONS, Some(&owner)).await?;
    let mut options = enroll["options"].clone();
    let rp = options["rp"]["id"].as_str().unwrap().to_owned();
    assert_eq!(rp, "postroom.example.test");
    assert_eq!(options["authenticatorSelection"]["residentKey"], "required");
    assert_eq!(
        options["authenticatorSelection"]["userVerification"],
        "required"
    );
    let handle = URL_SAFE_NO_PAD.decode(options["user"]["id"].as_str().unwrap())?;
    assert_eq!(handle.len(), 16);
    // Emulate the browser's discoverable credential using the test authenticator's key store.
    options["authenticatorSelection"]["requireResidentKey"] = json!(false);
    let response = authenticator.do_registration(
        Url::parse(ORIGIN)?,
        serde_json::from_value(json!({ "publicKey": options }))?,
    )?;
    let id = response.id.clone();
    let mut enrollment = json!({ "challengeId": enroll["challengeId"], "name": "Laptop", "response": browser_credential(response) });
    enrollment["response"]["response"]["publicKey"] = json!("A".repeat(17 * 1024));
    for wrong_session in [&stranger, &other_session] {
        service
            .request(
                Method::POST,
                ENROLL,
                Some(wrong_session),
                Some(&enrollment),
                StatusCode::BAD_REQUEST,
            )
            .await?;
    }
    service
        .request(
            Method::POST,
            ENROLL,
            Some(&owner),
            Some(&enrollment),
            StatusCode::OK,
        )
        .await?;
    // The admin user list counts the enrolled passkey.
    let mut tx = service.store.server.begin().await?;
    let admin = insert_account(
        &mut tx,
        "admin@example.test",
        "",
        DUMMY_HASH,
        Role::Admin,
        now(),
    )
    .await?;
    tx.commit().await?;
    let admin = service.session(admin).await?;
    let users: Value = service
        .request(
            Method::GET,
            "/api/admin/users",
            Some(&admin),
            None,
            StatusCode::OK,
        )
        .await?
        .json()
        .await?;
    let count = |email: &str| {
        users
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["email"] == email)
            .unwrap()["passkey_count"]
            .clone()
    };
    assert_eq!(count("alice@example.test"), 1);
    assert_eq!(count("bob@example.test"), 0);
    service
        .request(
            Method::POST,
            ENROLL,
            Some(&owner),
            Some(&enrollment),
            StatusCode::BAD_REQUEST,
        )
        .await?;
    let another = service
        .options(ENROLL_OPTIONS, Some(&other_session))
        .await?;
    assert_eq!(another["options"]["excludeCredentials"][0]["id"], id);
    assert_eq!(
        another["options"]["user"]["id"],
        enroll["options"]["user"]["id"]
    );
    for _ in 1..SESSION_CHALLENGES {
        service
            .options(ENROLL_OPTIONS, Some(&other_session))
            .await?;
    }
    service
        .request(
            Method::POST,
            ENROLL_OPTIONS,
            Some(&other_session),
            None,
            StatusCode::TOO_MANY_REQUESTS,
        )
        .await?;

    let management = format!("{ENROLL}/{id}");
    service
        .request(
            Method::PATCH,
            &management,
            Some(&stranger),
            Some(&json!({"name":"stolen"})),
            StatusCode::NOT_FOUND,
        )
        .await?;
    service
        .request(
            Method::DELETE,
            &management,
            Some(&stranger),
            None,
            StatusCode::NOT_FOUND,
        )
        .await?;
    service
        .request(
            Method::PATCH,
            &management,
            Some(&owner),
            Some(&json!({"name":" Security key "})),
            StatusCode::OK,
        )
        .await?;

    // An enabled second factor still needs verification on the password path.
    sqlx::query(
        "UPDATE users SET totp_secret=x'01',totp_enabled_at=?2,totp_last_step=0 WHERE id=?1",
    )
    .bind(alice)
    .bind(now())
    .execute(&service.store.server)
    .await?;
    let first = service.options(LOGIN_OPTIONS, None).await?;
    assert_eq!(first["options"]["allowCredentials"], json!([]));
    assert_eq!(first["options"]["userVerification"], "required");
    let stale = assertion(&mut authenticator, &first, &id, &handle, ORIGIN, &rp, true);
    let next = service.options(LOGIN_OPTIONS, None).await?;
    let current = assertion(&mut authenticator, &next, &id, &handle, ORIGIN, &rp, true);
    let signed_in = service
        .request(Method::POST, VERIFY, None, Some(&current), StatusCode::OK)
        .await?;
    let cookie = signed_in.headers()[header::SET_COOKIE].to_str()?;
    assert!(cookie.contains("; HttpOnly; SameSite=Lax; Secure"));
    let signed_in_cookie = session_token(cookie);
    assert_eq!(
        signed_in.json::<Value>().await?["email"],
        "alice@example.test"
    );
    service
        .request(
            Method::POST,
            VERIFY,
            None,
            Some(&current),
            StatusCode::BAD_REQUEST,
        )
        .await?;
    service
        .request(
            Method::POST,
            VERIFY,
            None,
            Some(&stale),
            StatusCode::UNAUTHORIZED,
        )
        .await?;

    for (origin, assertion_rp, valid_user, selected_handle) in [
        (
            "https://postroom.example.test:8443",
            rp.as_str(),
            true,
            handle.as_slice(),
        ),
        (ORIGIN, "example.test", true, handle.as_slice()),
        (ORIGIN, rp.as_str(), false, handle.as_slice()),
        (ORIGIN, rp.as_str(), true, &[17; 16]),
    ] {
        let options = service.options(LOGIN_OPTIONS, None).await?;
        let invalid = assertion(
            &mut authenticator,
            &options,
            &id,
            selected_handle,
            origin,
            assertion_rp,
            valid_user,
        );
        service
            .request(
                Method::POST,
                VERIFY,
                None,
                Some(&invalid),
                StatusCode::UNAUTHORIZED,
            )
            .await?;
        service
            .request(
                Method::POST,
                VERIFY,
                None,
                Some(&invalid),
                StatusCode::BAD_REQUEST,
            )
            .await?;
    }
    let options = service.options(LOGIN_OPTIONS, None).await?;
    let mut tampered = assertion(
        &mut authenticator,
        &options,
        &id,
        &handle,
        ORIGIN,
        &rp,
        true,
    );
    let mut signature = URL_SAFE_NO_PAD.decode(
        tampered["response"]["response"]["signature"]
            .as_str()
            .unwrap(),
    )?;
    *signature.last_mut().unwrap() ^= 1;
    tampered["response"]["response"]["signature"] = json!(URL_SAFE_NO_PAD.encode(signature));
    service
        .request(
            Method::POST,
            VERIFY,
            None,
            Some(&tampered),
            StatusCode::UNAUTHORIZED,
        )
        .await?;

    let options = service.options(LOGIN_OPTIONS, None).await?;
    let valid = assertion(
        &mut authenticator,
        &options,
        &id,
        &handle,
        ORIGIN,
        &rp,
        true,
    );
    let request = service
        .client
        .post(format!("{}{}", service.url, VERIFY))
        .header(header::ORIGIN, ORIGIN)
        .json(&valid);
    let (a, b) = tokio::join!(request.try_clone().unwrap().send(), request.send());
    let mut statuses = [a?.status(), b?.status()];
    statuses.sort();
    assert_eq!(statuses, [StatusCode::OK, StatusCode::BAD_REQUEST]);

    let options = service.options(LOGIN_OPTIONS, None).await?;
    let expired = assertion(
        &mut authenticator,
        &options,
        &id,
        &handle,
        ORIGIN,
        &rp,
        true,
    );
    sqlx::query("UPDATE challenges SET expires_at = 0 WHERE token_digest = ?")
        .bind(token_digest(options["challengeId"].as_str().unwrap()))
        .execute(&service.store.server)
        .await?;
    service
        .request(
            Method::POST,
            VERIFY,
            None,
            Some(&expired),
            StatusCode::BAD_REQUEST,
        )
        .await?;

    let profile: Value = service
        .request(
            Method::GET,
            "/api/account",
            Some(&signed_in_cookie),
            None,
            StatusCode::OK,
        )
        .await?
        .json()
        .await?;
    assert_eq!(profile["passkeys"][0]["name"], "Security key");
    assert_eq!(profile["totp"]["enabled"], true);
    assert!(profile["passkeys"][0]["lastUsedAt"].is_u64());
    assert_eq!(
        list(&service.store, bob)
            .await
            .map_err(|e| anyhow::anyhow!(e.1))?
            .len(),
        0
    );

    let options = service.options(LOGIN_OPTIONS, None).await?;
    let disabled = assertion(
        &mut authenticator,
        &options,
        &id,
        &handle,
        ORIGIN,
        &rp,
        true,
    );
    sqlx::query("UPDATE users SET disabled_at = ? WHERE id = ?")
        .bind(now())
        .bind(alice)
        .execute(&service.store.server)
        .await?;
    service
        .request(
            Method::POST,
            VERIFY,
            None,
            Some(&disabled),
            StatusCode::FORBIDDEN,
        )
        .await?;
    sqlx::query("UPDATE users SET disabled_at = NULL WHERE id = ?")
        .bind(alice)
        .execute(&service.store.server)
        .await?;
    service
        .request(
            Method::DELETE,
            &management,
            Some(&owner),
            None,
            StatusCode::OK,
        )
        .await?;
    let options = service.options(LOGIN_OPTIONS, None).await?;
    let deleted = assertion(
        &mut authenticator,
        &options,
        &id,
        &handle,
        ORIGIN,
        &rp,
        true,
    );
    service
        .request(
            Method::POST,
            VERIFY,
            None,
            Some(&deleted),
            StatusCode::UNAUTHORIZED,
        )
        .await?;
    let forbidden = service
        .client
        .post(format!("{}{}", service.url, LOGIN_OPTIONS))
        .header(
            header::ORIGIN,
            HeaderValue::from_static("https://other.example.test"),
        )
        .send()
        .await?;
    assert_eq!(forbidden.status(), StatusCode::FORBIDDEN);

    let spec: Value = service
        .request(Method::GET, "/openapi.json", None, None, StatusCode::OK)
        .await?
        .json()
        .await?;
    let schemas = &spec["components"]["schemas"];
    assert_eq!(
        schemas["RegistrationOptions"]["properties"]["authenticatorSelection"]["$ref"],
        "#/components/schemas/AuthenticatorSelection"
    );
    assert_eq!(
        schemas["RegisterInput"]["properties"]["response"]["$ref"],
        "#/components/schemas/RegistrationCredential"
    );
    assert_eq!(
        schemas["AssertionResponse"]["properties"]["clientDataJSON"]["type"],
        "string"
    );
    for (method, path, input, output) in [
        ("post", ENROLL_OPTIONS, None, "RegistrationChallenge"),
        ("post", ENROLL, Some("RegisterInput"), "Done"),
        (
            "patch",
            "/api/account/passkeys/{id}",
            Some("RenamePasskey"),
            "Done",
        ),
        ("delete", "/api/account/passkeys/{id}", None, "Done"),
        ("post", LOGIN_OPTIONS, None, "LoginChallenge"),
        ("post", VERIFY, Some("VerifyInput"), "Email"),
    ] {
        let operation = &spec["paths"][path][method];
        assert_eq!(
            operation["responses"]["200"]["content"]["application/json"]["schema"]["$ref"],
            format!("#/components/schemas/{output}")
        );
        if let Some(input) = input {
            assert_eq!(
                operation["requestBody"]["content"]["application/json"]["schema"]["$ref"],
                format!("#/components/schemas/{input}")
            );
        }
        if path.ends_with("{id}") {
            assert_eq!(operation["parameters"][0]["schema"]["type"], "string");
        }
        assert_eq!(
            operation["responses"]["403"]["content"]["application/json"]["schema"]["$ref"],
            "#/components/schemas/Problem"
        );
    }
    Ok(())
}
