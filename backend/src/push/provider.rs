use std::{
    sync::{Arc, LazyLock},
    time::Duration,
};

use aes_gcm::{Aes128Gcm, KeyInit, Nonce, aead::Aead};
use anyhow::{Result, anyhow, ensure};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD as BASE64},
};
use hkdf::Hkdf;
use reqwest::{
    Client, Url,
    dns::{Name, Resolve, Resolving},
};
use ring::{
    agreement,
    rand::SystemRandom,
    signature::{self, KeyPair},
};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::Sha256;
use tokio::sync::{Mutex, OnceCell};
use url::Host;

use super::{EncryptedSubscription, FcmSubscription, Notice, Transport};
use crate::{auth, outbound, secrets, storage::Store};

const TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
const VAPID_SCOPE: &str = "push:vapid";
const WEB_PUSH_RECORD_SIZE: u32 = 4096;
const FCM_CREDENTIALS_VAR: &str = "POSTROOM_FCM_SERVICE_ACCOUNT_FILE";
static CLIENT: LazyLock<Client> = LazyLock::new(|| {
    crate::outbound::http_builder()
        .expect("push TLS roots")
        .https_only(true)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .dns_resolver(Arc::new(PublicDns))
        .timeout(Duration::from_secs(10))
        .build()
        .expect("static push HTTP client configuration")
});
static FCM: OnceCell<Fcm> = OnceCell::const_new();

struct PublicDns;

impl Resolve for PublicDns {
    fn resolve(&self, name: Name) -> Resolving {
        Box::pin(async move {
            // Return the addresses we validated to the connector itself. A second lookup would
            // allow the hostname to resolve differently when the TLS socket is opened.
            let addresses: Vec<_> = tokio::net::lookup_host((name.as_str(), 0)).await?.collect();
            if addresses.is_empty()
                || addresses
                    .iter()
                    .any(|addr| !outbound::public_address(addr.ip()))
            {
                return Err(
                    std::io::Error::other("Push endpoint requires a public address").into(),
                );
            }
            Ok(Box::new(addresses.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

fn same_domain(host: &str, domain: &str) -> bool {
    host == domain
        || host
            .strip_suffix(domain)
            .is_some_and(|prefix| prefix.ends_with('.'))
}

pub(super) fn endpoint(value: &str, transport: Transport) -> Result<Url> {
    ensure!(
        value.len() <= 2048
            && value.starts_with("https://")
            && !value
                .bytes()
                .any(|b| b.is_ascii_control() || matches!(b, b' ' | b'\\')),
        "Invalid HTTPS push endpoint"
    );
    let authority = value[8..].split(['/', '?', '#']).next().unwrap_or_default();
    let url = Url::parse(value)
        .ok()
        .ok_or_else(|| anyhow!("Invalid HTTPS push endpoint"))?;
    ensure!(
        !authority.is_empty()
            && !authority.contains('@')
            && url.username().is_empty()
            && url.password().is_none()
            && url.fragment().is_none(),
        "Invalid HTTPS push endpoint"
    );
    match (transport, url.host()) {
        (Transport::Web, Some(Host::Domain(host))) => {
            ensure!(
                url.port().is_none()
                    && (host == "fcm.googleapis.com"
                        || [
                            "push.services.mozilla.com",
                            "push.apple.com",
                            "notify.windows.com"
                        ]
                        .iter()
                        .any(|domain| same_domain(host, domain))),
                "Unsupported browser push endpoint"
            );
        }
        (Transport::Unifiedpush, Some(Host::Domain(host))) => {
            let host = host.trim_end_matches('.');
            ensure!(
                outbound::check_host(host).is_ok()
                    && host.contains('.')
                    && ![
                        "localhost",
                        "local",
                        "internal",
                        "home.arpa",
                        "test",
                        "invalid",
                        "lan",
                        "home"
                    ]
                    .iter()
                    .any(|domain| same_domain(host, domain)),
                "UnifiedPush requires a public HTTPS endpoint"
            );
        }
        (Transport::Unifiedpush, Some(Host::Ipv4(ip))) => ensure!(
            outbound::public_address(ip.into()),
            "UnifiedPush requires a public HTTPS endpoint"
        ),
        (Transport::Unifiedpush, Some(Host::Ipv6(ip))) => ensure!(
            outbound::public_address(ip.into()),
            "UnifiedPush requires a public HTTPS endpoint"
        ),
        _ => return Err(anyhow!("Invalid HTTPS push endpoint")),
    }
    Ok(url)
}

pub(super) fn distributor(url: &Url) -> Option<&'static str> {
    url.domain()
        .filter(|host| same_domain(host, "ntfy.sh"))
        .map(|_| "ntfy")
}

fn decode_keys(subscription: &EncryptedSubscription) -> Result<(Vec<u8>, Vec<u8>)> {
    ensure!(
        subscription.keys.p256dh.len() == 87 && subscription.keys.auth.len() == 22,
        "Invalid push encryption key lengths"
    );
    let public = BASE64.decode(&subscription.keys.p256dh)?;
    let auth = BASE64.decode(&subscription.keys.auth)?;
    ensure!(
        public.len() == 65 && public[0] == 4 && auth.len() == 16,
        "Invalid push encryption keys"
    );
    Ok((public, auth))
}

fn agree(recipient: &[u8]) -> Result<(Vec<u8>, Vec<u8>)> {
    let rng = SystemRandom::new();
    let private = agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &rng)
        .map_err(|_| anyhow!("Could not generate push encryption key"))?;
    let public = private
        .compute_public_key()
        .map_err(|_| anyhow!("Could not derive push encryption key"))?;
    let recipient = agreement::UnparsedPublicKey::new(&agreement::ECDH_P256, recipient);
    let shared = agreement::agree_ephemeral(private, &recipient, |secret| secret.to_vec())
        .map_err(|_| anyhow!("Invalid recipient push key"))?;
    Ok((public.as_ref().to_vec(), shared))
}

pub(super) fn validate_keys(subscription: &EncryptedSubscription) -> Result<()> {
    let (recipient, _) = decode_keys(subscription)?;
    agree(&recipient)?;
    Ok(())
}

// RFC 8291 is a single aes128gcm record. The encrypted content carries the originator key.
fn encrypt_web(subscription: &EncryptedSubscription, payload: &[u8]) -> Result<Vec<u8>> {
    ensure!(payload.len() <= 3993, "Push payload exceeds provider limit");
    let (recipient, auth) = decode_keys(subscription)?;
    let (public, shared) = agree(&recipient)?;
    let info = [b"WebPush: info\0".as_slice(), &recipient, &public].concat();
    let mut ikm = [0; 32];
    Hkdf::<Sha256>::new(Some(&auth), &shared)
        .expand(&info, &mut ikm)
        .map_err(|_| anyhow!("Push key derivation failed"))?;

    let mut salt = [0; 16];
    getrandom::fill(&mut salt).map_err(|_| anyhow!("Could not generate push salt"))?;
    let content = Hkdf::<Sha256>::new(Some(&salt), &ikm);
    let mut key = [0; 16];
    let mut nonce = [0; 12];
    content
        .expand(b"Content-Encoding: aes128gcm\0", &mut key)
        .map_err(|_| anyhow!("Push key derivation failed"))?;
    content
        .expand(b"Content-Encoding: nonce\0", &mut nonce)
        .map_err(|_| anyhow!("Push nonce derivation failed"))?;
    let mut record = payload.to_vec();
    record.push(2);
    let ciphertext = Aes128Gcm::new(&key.into())
        .encrypt(&Nonce::from(nonce), record.as_slice())
        .map_err(|_| anyhow!("Push payload encryption failed"))?;
    Ok([
        salt.as_slice(),
        &WEB_PUSH_RECORD_SIZE.to_be_bytes(),
        &[65],
        &public,
        &ciphertext,
    ]
    .concat())
}

pub(super) async fn public_key(store: &Store) -> Result<String> {
    if let Some(key) = sqlx::query_scalar(
        "SELECT vapid_public_key FROM server_settings WHERE id=1 AND vapid_public_key IS NOT NULL",
    )
    .fetch_optional(&store.server)
    .await?
    {
        return Ok(key);
    }
    let rng = SystemRandom::new();
    let private =
        signature::EcdsaKeyPair::generate_pkcs8(&signature::ECDSA_P256_SHA256_FIXED_SIGNING, &rng)
            .map_err(|_| anyhow!("Could not generate VAPID key"))?;
    let key = signature::EcdsaKeyPair::from_pkcs8(
        &signature::ECDSA_P256_SHA256_FIXED_SIGNING,
        private.as_ref(),
        &rng,
    )
    .map_err(|_| anyhow!("Could not load generated VAPID key"))?;
    let public = BASE64.encode(key.public_key().as_ref());
    let sealed = secrets::seal(store.root(), 0, VAPID_SCOPE, private.as_ref())?;
    sqlx::query("UPDATE server_settings SET vapid_public_key=?, vapid_private_key=? WHERE id=1 AND vapid_public_key IS NULL")
        .bind(public).bind(sealed).execute(&store.server).await?;
    Ok(sqlx::query_scalar(
        "SELECT vapid_public_key FROM server_settings WHERE id=1 AND vapid_public_key IS NOT NULL",
    )
    .fetch_one(&store.server)
    .await?)
}

fn jwt_data(algorithm: &str, claims: Value) -> String {
    format!(
        "{}.{}",
        BASE64.encode(json!({"alg": algorithm, "typ": "JWT"}).to_string()),
        BASE64.encode(claims.to_string())
    )
}

fn vapid_subject() -> String {
    std::env::var("POSTROOM_WEB_PUSH_SUBJECT")
        .ok()
        .filter(|value| value.starts_with("https://") || value.starts_with("mailto:"))
        .or_else(|| {
            auth::public_origin()
                .ok()
                .map(str::to_owned)
                .or_else(|| std::env::var("POSTROOM_PUBLIC_URL").ok())
                .and_then(|value| Url::parse(&value).ok())
                .filter(|url| url.scheme() == "https")
                .map(|url| url.origin().ascii_serialization())
        })
        .unwrap_or_else(|| "mailto:postmaster@localhost".into())
}

async fn vapid(store: &Store, target: &Url) -> Result<String> {
    let (public, sealed): (String, Vec<u8>) = sqlx::query_as(
        "SELECT vapid_public_key, vapid_private_key FROM server_settings WHERE id=1",
    )
    .fetch_one(&store.server)
    .await?;
    let subject = vapid_subject();
    let data = jwt_data(
        "ES256",
        json!({
            "aud": target.origin().ascii_serialization(), "exp": auth::now() / 1000 + 43_200, "sub": subject,
        }),
    );
    let rng = SystemRandom::new();
    let private = secrets::open(store.root(), 0, VAPID_SCOPE, &sealed)?;
    let signer = signature::EcdsaKeyPair::from_pkcs8(
        &signature::ECDSA_P256_SHA256_FIXED_SIGNING,
        &private,
        &rng,
    )
    .map_err(|_| anyhow!("Could not load VAPID key"))?;
    let signature = signer
        .sign(&rng, data.as_bytes())
        .map_err(|_| anyhow!("Could not sign VAPID token"))?;
    Ok(format!(
        "vapid t={data}.{}, k={public}",
        BASE64.encode(signature.as_ref())
    ))
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum Failure {
    Network,
    Connect,
    Preflight,
    Configuration,
    Http(u16),
    AuthRejected,
    Expired,
}

impl Failure {
    pub(super) fn message(self) -> String {
        match self {
            Self::Network => "Push service did not confirm delivery.".into(),
            Self::Connect => "Push service could not be reached.".into(),
            Self::Preflight => "Push service authentication was unavailable.".into(),
            Self::Configuration => "Push delivery could not be configured.".into(),
            Self::Http(status) => format!("Push service returned HTTP {status}."),
            Self::AuthRejected => "Push service rejected its credentials.".into(),
            Self::Expired => {
                "This notification subscription expired. Disable and enable notifications again."
                    .into()
            }
        }
    }

    pub(super) fn retry(self) -> bool {
        matches!(
            self,
            Self::Connect | Self::Preflight | Self::Http(429) | Self::AuthRejected
        )
    }

    pub(super) fn rejected(self) -> bool {
        matches!(
            self,
            Self::Http(400 | 401 | 403 | 413 | 415 | 422 | 429) | Self::AuthRejected
        )
    }

    pub(super) fn uncertain(self) -> bool {
        // A proxy/server error or a lost response may follow provider acceptance.
        matches!(self, Self::Network | Self::Http(_)) && !self.rejected()
    }
}

fn transport_failure(error: reqwest::Error) -> Failure {
    if error.is_connect() {
        Failure::Connect
    } else {
        Failure::Network
    }
}

fn ttl(notice: &Notice) -> i64 {
    ((notice.expires_at - auth::now() + 999) / 1000).clamp(0, 3600)
}

async fn web_request(
    store: &Store,
    transport: Transport,
    subscription: &EncryptedSubscription,
    notice: &Notice,
) -> Result<reqwest::Request, Failure> {
    let target = endpoint(&subscription.endpoint, transport).map_err(|_| Failure::Configuration)?;
    let payload = serde_json::to_vec(notice).map_err(|_| Failure::Configuration)?;
    let body = encrypt_web(subscription, &payload).map_err(|_| Failure::Configuration)?;
    let authorization = vapid(store, &target)
        .await
        .map_err(|_| Failure::Configuration)?;
    let request = CLIENT
        .post(target)
        .header("Authorization", authorization)
        .header("Content-Encoding", "aes128gcm")
        .header("Content-Type", "application/octet-stream")
        .header("TTL", ttl(notice).to_string())
        .header("Urgency", "normal")
        .body(body);
    let request = if transport == Transport::Unifiedpush {
        request.header("X-UnifiedPush", "1")
    } else {
        request
    };
    request.build().map_err(|_| Failure::Configuration)
}

pub(super) async fn send_web(
    store: &Store,
    transport: Transport,
    subscription: &EncryptedSubscription,
    notice: &Notice,
) -> Result<(), Failure> {
    let request = web_request(store, transport, subscription, notice).await?;
    let response = CLIENT.execute(request).await.map_err(transport_failure)?;
    match response.status().as_u16() {
        200..=299 => Ok(()),
        404 | 410 => Err(Failure::Expired),
        status => Err(Failure::Http(status)),
    }
}

#[derive(Deserialize)]
struct RawFcm {
    #[serde(rename = "type")]
    kind: String,
    project_id: String,
    client_email: String,
    private_key: String,
}

struct Fcm {
    project: String,
    email: String,
    key: signature::RsaKeyPair,
    bearer: Mutex<Option<FcmAccess>>,
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    expires_in: i64,
}

struct FcmAccess {
    value: String,
    expires_at: i64,
}

fn rsa_key(pem: &str) -> Result<signature::RsaKeyPair> {
    let pem = pem
        .trim()
        .strip_prefix("-----BEGIN PRIVATE KEY-----")
        .and_then(|key| key.strip_suffix("-----END PRIVATE KEY-----"))
        .ok_or_else(|| anyhow!("Invalid FCM private key"))?;
    let encoded: String = pem.chars().filter(|c| !c.is_ascii_whitespace()).collect();
    signature::RsaKeyPair::from_pkcs8(&STANDARD.decode(encoded)?)
        .map_err(|_| anyhow!("Invalid FCM private key"))
}

async fn fcm() -> Result<&'static Fcm> {
    FCM.get_or_try_init(|| async {
        let path = std::env::var_os(FCM_CREDENTIALS_VAR)
            .ok_or_else(|| anyhow!("FCM is not configured"))?;
        let raw: RawFcm = serde_json::from_slice(&tokio::fs::read(path).await?)?;
        ensure!(
            raw.kind == "service_account"
                && !raw.project_id.is_empty()
                && raw.project_id.len() <= 63
                && raw.project_id.as_bytes()[0].is_ascii_alphanumeric()
                && raw
                    .project_id
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
                && raw.client_email.contains('@')
                && !raw.client_email.chars().any(char::is_whitespace),
            "Invalid FCM service account"
        );
        Ok(Fcm {
            project: raw.project_id,
            email: raw.client_email,
            key: rsa_key(&raw.private_key)?,
            bearer: Mutex::new(None),
        })
    })
    .await
}

pub(super) fn fcm_available() -> bool {
    std::env::var_os(FCM_CREDENTIALS_VAR).is_some()
}

pub(super) async fn validate_fcm() -> Result<(), Failure> {
    fcm().await.map(|_| ()).map_err(|_| Failure::Configuration)
}

impl Fcm {
    async fn token(&self, http: &Client, url: &str) -> Result<String, Failure> {
        let mut bearer = self.bearer.lock().await;
        if let Some(token) = bearer
            .as_ref()
            .filter(|token| token.expires_at > auth::now() + 60_000)
        {
            return Ok(token.value.clone());
        }
        let iat = auth::now() / 1000;
        let assertion = jwt_data(
            "RS256",
            json!({
                "iss": self.email, "scope": "https://www.googleapis.com/auth/firebase.messaging",
                "aud": TOKEN_URL, "iat": iat, "exp": iat + 3600,
            }),
        );
        let mut signed = vec![0; self.key.public().modulus_len()];
        self.key
            .sign(
                &signature::RSA_PKCS1_SHA256,
                &SystemRandom::new(),
                assertion.as_bytes(),
                &mut signed,
            )
            .map_err(|_| Failure::Configuration)?;
        let response = http
            .post(url)
            .form(&[
                (
                    "grant_type",
                    "urn:ietf:params:oauth:grant-type:jwt-bearer".to_string(),
                ),
                (
                    "assertion",
                    format!("{assertion}.{}", BASE64.encode(signed)),
                ),
            ])
            .send()
            .await
            .map_err(|_| Failure::Preflight)?;
        if !response.status().is_success() {
            return Err(Failure::Preflight);
        }
        let token: TokenResponse = bounded_json(response).await.ok_or(Failure::Preflight)?;
        if token.access_token.is_empty() || token.expires_in <= 0 {
            return Err(Failure::Preflight);
        }
        *bearer = Some(FcmAccess {
            expires_at: auth::now() + token.expires_in.clamp(1, 86_400) * 1000,
            value: token.access_token.clone(),
        });
        Ok(token.access_token)
    }
}

async fn bounded_json<T: serde::de::DeserializeOwned>(
    mut response: reqwest::Response,
) -> Option<T> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if bytes.len() + chunk.len() > 32_768 {
            return None;
        }
        bytes.extend(chunk);
    }
    serde_json::from_slice(&bytes).ok()
}

pub(super) async fn send_fcm(
    subscription: &FcmSubscription,
    notice: &Notice,
) -> Result<(), Failure> {
    let fcm = fcm().await.map_err(|_| Failure::Configuration)?;
    let target = format!(
        "https://fcm.googleapis.com/v1/projects/{}/messages:send",
        fcm.project
    );
    dispatch_fcm(fcm, &CLIENT, TOKEN_URL, &target, subscription, notice).await
}

async fn dispatch_fcm(
    fcm: &Fcm,
    http: &Client,
    token_url: &str,
    message_url: &str,
    subscription: &FcmSubscription,
    notice: &Notice,
) -> Result<(), Failure> {
    let bearer = fcm.token(http, token_url).await?;
    let mut data = serde_json::to_value(notice).map_err(|_| Failure::Configuration)?;
    data["expiresAt"] = Value::String(notice.expires_at.to_string());
    let response = http
        .post(message_url)
        .bearer_auth(&bearer)
        .json(&json!({
            "message": { "token": subscription.token, "data": data,
                "android": { "priority": "high", "ttl": format!("{}s", ttl(notice)) } }
        }))
        .send()
        .await
        .map_err(transport_failure)?;
    let status = response.status().as_u16();
    if response.status().is_success() {
        return Ok(());
    }
    if status == 401 {
        let mut token = fcm.bearer.lock().await;
        if token.as_ref().is_some_and(|token| token.value == bearer) {
            *token = None;
        }
    }
    if let Some(error) = bounded_json::<Value>(response).await
        && error["error"]["details"].as_array().is_some_and(|details| {
            details
                .iter()
                .any(|detail| detail["errorCode"] == "UNREGISTERED")
        })
    {
        return Err(Failure::Expired);
    }
    Err(if status == 401 {
        Failure::AuthRejected
    } else {
        Failure::Http(status)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::push::PushKeys;

    #[tokio::test]
    async fn fcm_oauth_and_device_delivery_use_a_mock_receiver() {
        use axum::{
            Form, Json, Router,
            http::{HeaderMap, StatusCode},
            routing::post,
        };
        use std::{
            collections::HashMap,
            sync::atomic::{AtomicUsize, Ordering},
        };

        let fcm = Fcm {
            project: "fixture".into(),
            email: "fixture@example.test".into(),
            key: rsa_key(include_str!("../../tests/fixtures/imap-test-key.pem")).unwrap(),
            bearer: Mutex::new(None),
        };
        let public = fcm.key.public().as_ref().to_vec();
        let exchanges = Arc::new(AtomicUsize::new(0));
        let sends = Arc::new(AtomicUsize::new(0));
        let receivers = Router::new()
            .route("/token", post({
                let exchanges = exchanges.clone();
                move |Form(form): Form<HashMap<String, String>>| {
                    let public = public.clone();
                    let exchanges = exchanges.clone();
                    async move {
                        assert_eq!(form["grant_type"], "urn:ietf:params:oauth:grant-type:jwt-bearer");
                        let (data, sig) = form["assertion"].rsplit_once('.').unwrap();
                        signature::UnparsedPublicKey::new(&signature::RSA_PKCS1_2048_8192_SHA256, public)
                            .verify(data.as_bytes(), &BASE64.decode(sig).unwrap()).unwrap();
                        let claims: Value = serde_json::from_slice(
                            &BASE64.decode(data.split_once('.').unwrap().1).unwrap()).unwrap();
                        assert_eq!(claims["aud"], TOKEN_URL);
                        assert_eq!(claims["iss"], "fixture@example.test");
                        assert_eq!(claims["exp"].as_i64().unwrap() - claims["iat"].as_i64().unwrap(), 3600);
                        let attempt = exchanges.fetch_add(1, Ordering::SeqCst) + 1;
                        Json(json!({"access_token": format!("fixture-bearer-{attempt}"), "expires_in":3600}))
                    }
                }
            }))
            .route("/message", post({
                let sends = sends.clone();
                move |headers: HeaderMap, Json(body): Json<Value>| {
                    let sends = sends.clone();
                    async move {
                        let attempt = sends.fetch_add(1, Ordering::SeqCst);
                        assert_eq!(headers["authorization"], if attempt < 2 { "Bearer fixture-bearer-1" } else { "Bearer fixture-bearer-2" });
                        assert_eq!(body["message"]["token"], "fixture-registration-token");
                        assert_eq!(body["message"]["data"]["deviceId"], "fixture-device");
                        assert!(body["message"]["data"]["expiresAt"].is_string());
                        match attempt {
                            0 => (StatusCode::OK, Json(json!({"name":"fixture-sent"}))),
                            1 => (StatusCode::UNAUTHORIZED, Json(json!({}))),
                            _ => (StatusCode::NOT_FOUND, Json(json!({"error":{"details":[{"errorCode":"UNREGISTERED"}]}}))),
                        }
                    }
                }
            }));
        let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = socket.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(socket, receivers).await });
        let client = Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(3))
            .build()
            .unwrap();
        let token_url = format!("http://{address}/token");
        let message_url = format!("http://{address}/message");
        let subscription = FcmSubscription {
            token: "fixture-registration-token".into(),
        };
        let notice = Notice {
            id: "fixture".into(),
            account_id: "1".into(),
            title: "Postroom".into(),
            body: "New mail in your Inbox.".into(),
            url: "/mail/2".into(),
            expires_at: auth::now() + 60_000,
            device_id: Some("fixture-device".into()),
            test: None,
        };
        let send = || {
            dispatch_fcm(
                &fcm,
                &client,
                &token_url,
                &message_url,
                &subscription,
                &notice,
            )
        };
        assert_eq!(send().await, Ok(()));
        assert_eq!(send().await, Err(Failure::AuthRejected));
        assert_eq!(send().await, Err(Failure::Expired));
        assert_eq!(exchanges.load(Ordering::SeqCst), 2);
        assert_eq!(sends.load(Ordering::SeqCst), 3);
        server.abort();
    }

    #[tokio::test]
    async fn encrypted_push_and_vapid_round_trip_at_a_mock_receiver() {
        let root = tempfile::tempdir().unwrap();
        let store = Store::open(root.path().to_owned()).await.unwrap();
        let vapid_public = public_key(&store).await.unwrap();
        let recipient =
            agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &SystemRandom::new())
                .unwrap();
        let recipient_public = recipient.compute_public_key().unwrap();
        let auth_secret = [7; 16];
        let subscription = EncryptedSubscription {
            endpoint: "https://ntfy.sh/mock-capability".into(),
            expiration_time: None,
            keys: PushKeys {
                p256dh: BASE64.encode(recipient_public.as_ref()),
                auth: BASE64.encode(auth_secret),
            },
        };
        let notice = Notice {
            id: "fixture-notice".into(),
            account_id: "1".into(),
            title: "Postroom".into(),
            body: "New mail in your Inbox.".into(),
            url: "/mail/2".into(),
            expires_at: auth::now() + 60_000,
            device_id: Some("fixture-device".into()),
            test: None,
        };
        let mut request = web_request(&store, Transport::Unifiedpush, &subscription, &notice)
            .await
            .unwrap();
        assert_eq!(request.url().path(), "/mock-capability");

        let (captured, receive) = tokio::sync::oneshot::channel();
        let capture = Arc::new(Mutex::new(Some(captured)));
        let receiver = axum::Router::new().route(
            "/mock-capability",
            axum::routing::post(
                move |headers: axum::http::HeaderMap, content: axum::body::Bytes| {
                    let capture = capture.clone();
                    async move {
                        if let Some(captured) = capture.lock().await.take() {
                            captured.send((headers, content)).unwrap();
                        }
                        axum::http::StatusCode::CREATED
                    }
                },
            ),
        );
        let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = socket.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(socket, receiver).await });
        *request.url_mut() = Url::parse(&format!("http://{address}/mock-capability")).unwrap();
        let client = Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(3))
            .build()
            .unwrap();
        let response = client.execute(request).await.unwrap();
        server.abort();
        assert_eq!(response.status(), reqwest::StatusCode::CREATED);

        let (headers, content) = receive.await.unwrap();
        assert_eq!(headers["content-encoding"], "aes128gcm");
        assert_eq!(headers["content-type"], "application/octet-stream");
        assert_eq!(headers["x-unifiedpush"], "1");
        assert!(headers["ttl"].to_str().unwrap().parse::<i64>().unwrap() <= 60);
        assert_eq!(&content[16..20], &4096_u32.to_be_bytes());
        assert_eq!(content[20], 65);
        let sender = agreement::UnparsedPublicKey::new(&agreement::ECDH_P256, &content[21..86]);
        let shared =
            agreement::agree_ephemeral(recipient, &sender, |secret| secret.to_vec()).unwrap();
        let info = [
            b"WebPush: info\0".as_slice(),
            recipient_public.as_ref(),
            &content[21..86],
        ]
        .concat();
        let mut ikm = [0; 32];
        Hkdf::<Sha256>::new(Some(&auth_secret), &shared)
            .expand(&info, &mut ikm)
            .unwrap();
        let hkdf = Hkdf::<Sha256>::new(Some(&content[..16]), &ikm);
        let mut key = [0; 16];
        let mut nonce = [0; 12];
        hkdf.expand(b"Content-Encoding: aes128gcm\0", &mut key)
            .unwrap();
        hkdf.expand(b"Content-Encoding: nonce\0", &mut nonce)
            .unwrap();
        let mut plain = Aes128Gcm::new(&key.into())
            .decrypt(&Nonce::from(nonce), &content[86..])
            .unwrap();
        assert_eq!(plain.pop(), Some(2));
        assert_eq!(
            serde_json::from_slice::<Value>(&plain).unwrap(),
            serde_json::to_value(notice).unwrap()
        );

        let (token, public) = headers["authorization"]
            .to_str()
            .unwrap()
            .strip_prefix("vapid t=")
            .unwrap()
            .split_once(", k=")
            .unwrap();
        assert_eq!(public, vapid_public);
        let (data, sig) = token.rsplit_once('.').unwrap();
        signature::UnparsedPublicKey::new(
            &signature::ECDSA_P256_SHA256_FIXED,
            BASE64.decode(public).unwrap(),
        )
        .verify(data.as_bytes(), &BASE64.decode(sig).unwrap())
        .unwrap();
        let claims: Value =
            serde_json::from_slice(&BASE64.decode(data.split_once('.').unwrap().1).unwrap())
                .unwrap();
        assert_eq!(claims["aud"], "https://ntfy.sh");
        assert!(claims["exp"].as_i64().unwrap() > auth::now() / 1000);
    }
}
