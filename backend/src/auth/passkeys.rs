#[cfg(test)]
mod tests;
mod wire;

use std::time::Duration;

use axum::{Json, extract::State};
use webauthn_rs::prelude::{
    Credential, DiscoverableAuthentication, Passkey, PasskeyAuthentication, PasskeyRegistration,
    Webauthn, WebauthnBuilder,
};

use super::{
    session::{Verified, mark_verified, start, with_cookie},
    *,
};
use wire::{
    AuthenticationOptions, LoginChallenge, RegisterInput, RegistrationChallenge,
    RegistrationOptions, VerifyInput,
};

const CHALLENGE_TTL: i64 = 300_000;
const SIGN_IN_CHALLENGES: i64 = 4096;
const SESSION_CHALLENGES: i64 = 8;
const ACCOUNT_PASSKEYS: i64 = 20;
const CREDENTIAL_ID_LIMIT: usize = 1023;

pub(super) fn routes() -> ApiRouter<Server> {
    ApiRouter::new()
        .api_route(
            "/api/account/passkeys/options",
            aide::axum::routing::post_with(registration_options, |op| {
                op.summary("Start passkey registration.")
                    .description(
                        "Returns WebAuthn creation options and a single-use `challengeId` \
                         for the current session. The challenge expires after five minutes. \
                         Needs a proof of identity from the last ten minutes \
                         (`POST /api/account/verify`). \
                         Returns 403 with the code `verification-required` without one, \
                         409 when the user has 20 passkeys, 429 for too many open requests, \
                         and 503 when the public URL has no hostname.",
                    )
                    .response::<503, ApiError>()
            }),
        )
        .merge(
            ApiRouter::new()
                .api_route(
                    "/api/account/passkeys",
                    aide::axum::routing::post_with(register, |op| {
                        op.summary("Finish passkey registration.")
                            .description(
                                "Verifies the browser credential against the challenge and saves the passkey \
                                 under the given name. Each attempt uses up the challenge. \
                                 Needs a proof of identity from the last ten minutes \
                                 (`POST /api/account/verify`); a request without one keeps the challenge. \
                                 Returns 400 when verification fails or the challenge expired, \
                                 403 with the code `verification-required` without a recent proof, \
                                 409 for a duplicate passkey or the limit of 20, and 503 when the public URL has no hostname.",
                            )
                            .response::<503, ApiError>()
                    }),
                )
                .layer(DefaultBodyLimit::max(384 * 1024)),
        )
        .api_route(
            "/api/account/passkeys/{id}",
            aide::axum::routing::patch_with(rename, |op| {
                op.summary("Rename a passkey.").description(
                    "Sets the display name of one of the signed-in user's passkeys. \
                     An empty name becomes `Passkey`. \
                     Returns 404 when the user has no passkey with this ID.",
                )
            })
            .delete_with(remove, |op| {
                op.summary("Remove a passkey.").description(
                    "Deletes one of the signed-in user's passkeys, so it can no longer sign in. \
                     Needs a proof of identity from the last ten minutes (`POST /api/account/verify`). \
                     Returns 403 with the code `verification-required` without one, \
                     and 404 when the user has no passkey with this ID.",
                )
            }),
        )
        .api_route(
            "/api/account/verify/passkey/options",
            aide::axum::routing::post_with(proof_options, |op| {
                op.summary("Start confirming who you are with a passkey.")
                    .description(
                        "Returns WebAuthn request options that list the signed-in user's passkeys, \
                         and a single-use `challengeId` for the current session. \
                         The challenge expires after five minutes. \
                         Send the assertion to `POST /api/account/verify/passkey`. \
                         Returns 409 when the user has no passkey, 429 for too many open requests, \
                         and 503 when the public URL has no hostname.",
                    )
                    .response::<503, ApiError>()
            }),
        )
        .merge(
            ApiRouter::new()
                .api_route(
                    "/api/account/verify/passkey",
                    aide::axum::routing::post_with(prove, |op| {
                        op.summary("Confirm who you are with a passkey.")
                            .description(
                                "Verifies the browser assertion against the challenge from \
                                 `POST /api/account/verify/passkey/options`. A passkey of the signed-in \
                                 user proves their identity for the current session, so it can make \
                                 sensitive changes for the next ten minutes, as \
                                 `POST /api/account/verify` does. Each attempt uses up the challenge. \
                                 Returns 400 for an expired challenge, 403 when verification fails, \
                                 and 503 when the public URL has no hostname.",
                            )
                            .response::<503, ApiError>()
                    }),
                )
                .layer(DefaultBodyLimit::max(384 * 1024)),
        )
        .api_route(
            "/api/auth/passkey/options",
            aide::axum::routing::post_with(login_options, |op| {
                op.summary("Start passkey sign-in.")
                    .description(
                        "Returns WebAuthn request options for a discoverable passkey and a single-use `challengeId`. \
                         This operation needs no session, but it needs a matching `Origin` header. \
                         Returns 429 for too many requests and 503 when the public URL has no hostname.",
                    )
                    .response::<503, ApiError>()
            }),
        )
        .api_route(
            "/api/auth/passkey/verify",
            aide::axum::routing::post_with(verify, |op| {
                op.summary("Finish passkey sign-in.")
                    .description(
                        "Verifies the browser assertion, sets the session cookie and returns the email address. \
                         Each attempt uses up the challenge. \
                         Returns 400 for an expired challenge, 401 when verification fails, \
                         403 for a disabled user, and 503 when the public URL has no hostname.",
                    )
                    .response::<503, ApiError>()
                    .response::<401, ApiError>()
            }),
        )
}

fn webauthn() -> Result<&'static Webauthn, ApiError> {
    static WEBAUTHN: OnceLock<anyhow::Result<Option<Webauthn>>> = OnceLock::new();
    WEBAUTHN.get_or_init(|| {
        let origin = Url::parse(public_origin()?)?;
        let Some(host) = origin.domain() else {
            return Ok(None);
        };
        Ok(Some(WebauthnBuilder::new(host, &origin)?
            .rp_name("Postroom")
            .timeout(Duration::from_millis(CHALLENGE_TTL as u64))
            .build()?))
    }).as_ref().map_err(ApiError::internal)?.as_ref().ok_or_else(|| {
        problem(StatusCode::SERVICE_UNAVAILABLE, "Passkeys require a hostname in POSTROOM_PUBLIC_URL. Use localhost for local development.")
    })
}

fn too_many_challenges() -> ApiError {
    problem(
        StatusCode::TOO_MANY_REQUESTS,
        "Too many active passkey requests. Try again later.",
    )
}

// The serialized ceremony state stays server-side. Only the random lookup token leaves Postroom.
async fn issue_challenge(
    db: &mut SqliteConnection,
    session: Option<&str>,
    state: &impl Serialize,
) -> Result<String, ApiError> {
    let at = now();
    let token = random_token().map_err(ApiError::internal)?;
    let state = serde_json::to_string(state).map_err(ApiError::internal)?;
    let limit = if session.is_some() {
        SESSION_CHALLENGES
    } else {
        SIGN_IN_CHALLENGES
    };
    let result = sqlx::query(
        "INSERT INTO challenges (kind, token_digest, session_id, state, expires_at)
         SELECT 'passkey', ?, ?, ?, ? WHERE (
             SELECT count(*) FROM challenges WHERE kind='passkey' AND session_id IS ? AND expires_at > ?
         ) < ?",
    )
    .bind(token_digest(&token))
    .bind(session)
    .bind(state)
    .bind(at + CHALLENGE_TTL)
    .bind(session)
    .bind(at)
    .bind(limit)
    .execute(db)
    .await
    .map_err(ApiError::internal)?;
    if result.rows_affected() != 1 {
        return Err(too_many_challenges());
    }
    Ok(token)
}

async fn take_challenge<T: serde::de::DeserializeOwned>(
    store: &Store,
    session: Option<&str>,
    token: &str,
) -> Result<T, ApiError> {
    let expired = || invalid("This passkey request expired. Try again.");
    if token.len() != 43 || URL_SAFE_NO_PAD.decode(token).is_err() {
        return Err(expired());
    }
    let state: String = sqlx::query_scalar(
        "DELETE FROM challenges
         WHERE kind='passkey' AND token_digest = ? AND session_id IS ? AND expires_at > ? RETURNING state",
    )
    .bind(token_digest(token))
    .bind(session)
    .bind(now())
    .fetch_optional(&store.server)
    .await
    .map_err(ApiError::internal)?
    .ok_or_else(expired)?;
    // The deletion commits before verification, so rejected responses also consume their challenge.
    // A session's registration and proof challenges share a table: one sent to the other's route
    // does not read as this ceremony, and counts as expired.
    serde_json::from_str(&state).map_err(|_| expired())
}

#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
/// An enrolled credential, without the WebAuthn key material.
pub(super) struct PasskeyStatus {
    /// Base64url credential ID.
    id: String,
    /// User-selected display name.
    name: String,
    /// The authenticator reported a backup of this credential.
    synced: bool,
    /// When the passkey was registered, in Unix milliseconds.
    created_at: i64,
    /// Last sign-in with this passkey, in Unix milliseconds.
    last_used_at: Option<i64>,
}

#[derive(sqlx::FromRow)]
struct StoredPasskeyStatus {
    id: Vec<u8>,
    name: String,
    synced: bool,
    created_at: i64,
    last_used_at: Option<i64>,
}

pub(super) async fn list(store: &Store, user: i64) -> Result<Vec<PasskeyStatus>, ApiError> {
    let rows: Vec<StoredPasskeyStatus> = sqlx::query_as(
        "SELECT id, name, backed_up AS synced, created_at, last_used_at FROM passkeys
         WHERE user_id = ? ORDER BY created_at, id",
    )
    .bind(user)
    .fetch_all(&store.server)
    .await
    .map_err(ApiError::internal)?;
    Ok(rows
        .into_iter()
        .map(|row| PasskeyStatus {
            id: URL_SAFE_NO_PAD.encode(row.id),
            name: row.name,
            synced: row.synced,
            created_at: row.created_at,
            last_used_at: row.last_used_at,
        })
        .collect())
}

fn credential_id(id: &str) -> Option<Vec<u8>> {
    if id.is_empty() || id.len() > CREDENTIAL_ID_LIMIT.div_ceil(3) * 4 {
        return None;
    }
    URL_SAFE_NO_PAD
        .decode(id)
        .ok()
        .filter(|bytes| !bytes.is_empty() && bytes.len() <= CREDENTIAL_ID_LIMIT)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClientData<'a> {
    origin: &'a str,
    #[serde(default)]
    cross_origin: bool,
    top_origin: Option<&'a str>,
}

fn valid_client(id: &str, raw_id: &[u8], kind: &str, client_data: &[u8]) -> Result<bool, ApiError> {
    let origin = public_origin().map_err(ApiError::internal)?;
    Ok(kind == "public-key"
        && credential_id(id).is_some_and(|decoded| decoded == raw_id)
        && serde_json::from_slice::<ClientData>(client_data).is_ok_and(|data| {
            data.origin.strip_suffix('/').unwrap_or(data.origin) == origin
                && !data.cross_origin
                && data.top_origin.is_none()
        }))
}

fn name(value: &str) -> Result<&str, ApiError> {
    let trimmed = bounded_text(value, 80, "Use a passkey name with at most 80 characters.")?;
    Ok(if trimmed.is_empty() {
        "Passkey"
    } else {
        trimmed
    })
}

async fn registration_options(
    State(state): State<Server>,
    session: Session,
    source: RequestSource,
) -> Result<Json<RegistrationChallenge>, ApiError> {
    let webauthn = webauthn()?;
    session.require_recent_proof()?;
    rate_limit(&state.store, source, "passkey-registration-options", 20).await?;
    let mut tx = write_transaction(&state.store).await?;
    session.require_live(&mut tx).await?;
    let user = session.user_id();
    let (handle, email, name): (String, String, String) = sqlx::query_as(
        "UPDATE users SET passkey_handle = coalesce(passkey_handle, ?)
         WHERE id = ? RETURNING passkey_handle, email, name",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(user)
    .fetch_one(&mut *tx)
    .await
    .map_err(ApiError::internal)?;
    let handle = Uuid::parse_str(&handle).map_err(ApiError::internal)?;
    let existing: Vec<String> =
        sqlx::query_scalar("SELECT credential FROM passkeys WHERE user_id = ? LIMIT ?")
            .bind(user)
            .bind(ACCOUNT_PASSKEYS)
            .fetch_all(&mut *tx)
            .await
            .map_err(ApiError::internal)?;
    if existing.len() as i64 >= ACCOUNT_PASSKEYS {
        return Err(conflict(
            "Remove an existing passkey before adding another.",
        ));
    }
    let existing: Vec<Credential> = existing
        .iter()
        .map(|value| serde_json::from_str(value))
        .collect::<Result<_, _>>()
        .map_err(ApiError::internal)?;
    let excluded = existing
        .iter()
        .map(|credential| credential.cred_id.clone())
        .collect();
    let display = if name.is_empty() { &email } else { &name };
    let (options, registration) = webauthn
        .start_passkey_registration(handle, &email, display, Some(excluded))
        .map_err(ApiError::internal)?;
    let challenge_id = issue_challenge(&mut tx, Some(session.id()), &registration).await?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Json(RegistrationChallenge {
        challenge_id,
        options: RegistrationOptions::new(options, existing),
    }))
}

async fn register(
    State(state): State<Server>,
    session: Session,
    source: RequestSource,
    Body(input): Body<RegisterInput>,
) -> Result<Json<Done>, ApiError> {
    // Before the challenge is taken, so the app can confirm the user and send it again.
    session.require_recent_proof()?;
    rate_limit(&state.store, source, "passkey-register", 20).await?;
    let ceremony: PasskeyRegistration =
        take_challenge(&state.store, Some(session.id()), &input.challenge_id).await?;
    let failed = || invalid("The passkey could not be verified.");
    let response = &input.response;
    if !valid_client(
        &response.id,
        &response.raw_id,
        &response.type_,
        &response.response.client_data_json,
    )? || response
        .extensions
        .cred_props
        .as_ref()
        .and_then(|props| props.rk)
        == Some(false)
    {
        return Err(failed());
    }
    let credential: Credential = webauthn()?
        .finish_passkey_registration(response, &ceremony)
        .map_err(|_| failed())?
        .into();
    if credential.cred_id != response.raw_id {
        return Err(failed());
    }
    let name = name(&input.name)?;
    let mut tx = write_transaction(&state.store).await?;
    session.require_live(&mut tx).await?;
    let user = session.user_id();
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM passkeys WHERE user_id = ?")
        .bind(user)
        .fetch_one(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
    if count >= ACCOUNT_PASSKEYS {
        return Err(conflict(
            "Remove an existing passkey before adding another.",
        ));
    }
    let result = sqlx::query(
        "INSERT INTO passkeys (id, user_id, credential, name, backed_up, created_at)
         VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING",
    )
    .bind(&credential.cred_id)
    .bind(user)
    .bind(serde_json::to_string(&credential).map_err(ApiError::internal)?)
    .bind(name)
    .bind(credential.backup_state)
    .bind(now())
    .execute(&mut *tx)
    .await
    .map_err(ApiError::internal)?;
    if result.rows_affected() != 1 {
        return Err(conflict("That passkey is already registered."));
    }
    audit(&mut tx, user, "passkey.register", Some(user), "").await?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Json(Done { ok: true }))
}

async fn login_options(
    WriteOrigin: WriteOrigin,
    State(state): State<Server>,
    source: RequestSource,
) -> Result<Json<LoginChallenge>, ApiError> {
    let webauthn = webauthn()?;
    rate_limit(&state.store, source, "passkey", 30).await?;
    let (options, ceremony) = webauthn
        .start_discoverable_authentication()
        .map_err(ApiError::internal)?;
    let mut db = state
        .store
        .server
        .acquire()
        .await
        .map_err(ApiError::internal)?;
    let challenge_id = issue_challenge(&mut db, None, &ceremony).await?;
    Ok(Json(LoginChallenge {
        challenge_id,
        options: options.into(),
    }))
}

async fn verify(
    WriteOrigin: WriteOrigin,
    State(state): State<Server>,
    source: RequestSource,
    headers: HeaderMap,
    Body(input): Body<VerifyInput>,
) -> Result<super::session::SessionReply<Email>, ApiError> {
    rate_limit(&state.store, source, "passkey", 30).await?;
    let ceremony: DiscoverableAuthentication =
        take_challenge(&state.store, None, &input.challenge_id).await?;
    let failed = || {
        problem(
            StatusCode::UNAUTHORIZED,
            "The passkey could not be verified.",
        )
    };
    let response = &input.response;
    if !valid_client(
        &response.id,
        &response.raw_id,
        &response.type_,
        &response.response.client_data_json,
    )? {
        return Err(failed());
    }
    let webauthn = webauthn()?;
    let (handle, id) = webauthn
        .identify_discoverable_authentication(response)
        .map_err(|_| failed())?;
    // Read the latest counter and update it under the same write lock that creates the session.
    let mut tx = write_transaction(&state.store).await?;
    let (user, email, disabled, credential): (i64, String, Option<i64>, String) = sqlx::query_as(
        "SELECT a.id, a.email, a.disabled_at, p.credential FROM passkeys p JOIN users a ON a.id = p.user_id WHERE p.id = ? AND a.passkey_handle = ? AND a.purge_requested_at IS NULL",
    )
    .bind(id)
    .bind(handle.to_string())
    .fetch_optional(&mut *tx)
    .await
    .map_err(ApiError::internal)?
    .ok_or_else(failed)?;
    let mut credential: Credential =
        serde_json::from_str(&credential).map_err(ApiError::internal)?;
    let result = webauthn
        .finish_discoverable_authentication_v2(response, ceremony, &credential)
        .map_err(|_| failed())?;
    let counter = result.counter();
    if !result.user_verified()
        || ((counter != 0 || credential.counter != 0) && counter <= credential.counter)
    {
        return Err(failed());
    }
    if disabled.is_some() {
        return Err(forbidden("This account is disabled. Ask an administrator."));
    }
    credential.counter = counter;
    credential.backup_state = result.backup_state();
    let at = now();
    sqlx::query("UPDATE passkeys SET credential = ?, backed_up = ?, last_used_at = ? WHERE id = ?")
        .bind(serde_json::to_string(&credential).map_err(ApiError::internal)?)
        .bind(credential.backup_state)
        .bind(at)
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
    let cookie = start(&mut tx, user, &headers, at).await?;
    tx.commit().await.map_err(ApiError::internal)?;
    lifecycle::kick_sign_in(state, user);
    Ok(with_cookie(cookie, Email { email }))
}

async fn proof_options(
    State(state): State<Server>,
    session: Session,
    source: RequestSource,
) -> Result<Json<LoginChallenge>, ApiError> {
    let webauthn = webauthn()?;
    rate_limit(&state.store, source, "passkey-proof-options", 20).await?;
    let mut tx = write_transaction(&state.store).await?;
    session.require_live(&mut tx).await?;
    let stored: Vec<String> =
        sqlx::query_scalar("SELECT credential FROM passkeys WHERE user_id = ? LIMIT ?")
            .bind(session.user_id())
            .bind(ACCOUNT_PASSKEYS)
            .fetch_all(&mut *tx)
            .await
            .map_err(ApiError::internal)?;
    if stored.is_empty() {
        return Err(conflict(
            "You have no passkey. Confirm with your password instead.",
        ));
    }
    let passkeys: Vec<Passkey> = stored
        .iter()
        .map(|value| serde_json::from_str::<Credential>(value).map(Passkey::from))
        .collect::<Result<_, _>>()
        .map_err(ApiError::internal)?;
    let (options, ceremony) = webauthn
        .start_passkey_authentication(&passkeys)
        .map_err(ApiError::internal)?;
    let challenge_id = issue_challenge(&mut tx, Some(session.id()), &ceremony).await?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Json(LoginChallenge {
        challenge_id,
        options: AuthenticationOptions::allowing(options),
    }))
}

async fn prove(
    State(state): State<Server>,
    session: Session,
    source: RequestSource,
    Body(input): Body<VerifyInput>,
) -> Result<Json<Verified>, ApiError> {
    rate_limit(&state.store, source, "passkey-proof", 20).await?;
    let ceremony: PasskeyAuthentication =
        take_challenge(&state.store, Some(session.id()), &input.challenge_id).await?;
    // 403, not 401: a failed proof leaves the session signed in.
    let failed = || forbidden("The passkey could not be verified.");
    let response = &input.response;
    if !valid_client(
        &response.id,
        &response.raw_id,
        &response.type_,
        &response.response.client_data_json,
    )? {
        return Err(failed());
    }
    let result = webauthn()?
        .finish_passkey_authentication(response, &ceremony)
        .map_err(|_| failed())?;
    if !result.user_verified() {
        return Err(failed());
    }
    let mut tx = write_transaction(&state.store).await?;
    session.require_live(&mut tx).await?;
    let stored: String =
        sqlx::query_scalar("SELECT credential FROM passkeys WHERE id = ? AND user_id = ?")
            .bind(result.cred_id().as_slice())
            .bind(session.user_id())
            .fetch_optional(&mut *tx)
            .await
            .map_err(ApiError::internal)?
            .ok_or_else(failed)?;
    let mut credential: Credential = serde_json::from_str(&stored).map_err(ApiError::internal)?;
    let counter = result.counter();
    if (counter != 0 || credential.counter != 0) && counter <= credential.counter {
        return Err(failed());
    }
    credential.counter = counter;
    credential.backup_state = result.backup_state();
    let at = now();
    sqlx::query("UPDATE passkeys SET credential = ?, backed_up = ?, last_used_at = ? WHERE id = ?")
        .bind(serde_json::to_string(&credential).map_err(ApiError::internal)?)
        .bind(credential.backup_state)
        .bind(at)
        .bind(result.cred_id().as_slice())
        .execute(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
    let verified = mark_verified(&mut tx, session.id(), at).await?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Json(verified))
}

/// The passkey in this route.
#[derive(Deserialize, JsonSchema)]
struct PasskeyPath {
    /// Base64url-encoded credential ID.
    id: String,
}

#[derive(Deserialize, JsonSchema)]
/// New display name for a registered passkey.
struct RenamePasskey {
    /// Display name, up to 80 UTF-16 code units. An empty name becomes `Passkey`.
    #[schemars(length(max = 80))]
    name: String,
}

async fn rename(
    State(state): State<Server>,
    session: Session,
    AuthPath(path): AuthPath<PasskeyPath>,
    Body(input): Body<RenamePasskey>,
) -> Result<Json<Done>, ApiError> {
    let name = name(&input.name)?;
    let missing = || not_found("Passkey not found.");
    let id = credential_id(&path.id).ok_or_else(missing)?;
    let user = session.user_id();
    let mut tx = write_transaction(&state.store).await?;
    session.require_live(&mut tx).await?;
    let updated = sqlx::query("UPDATE passkeys SET name = ? WHERE id = ? AND user_id = ?")
        .bind(name)
        .bind(id)
        .bind(user)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
    if updated.rows_affected() != 1 {
        return Err(missing());
    }
    audit(&mut tx, user, "passkey.rename", Some(user), "").await?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Json(Done { ok: true }))
}

async fn remove(
    State(state): State<Server>,
    session: Session,
    AuthPath(path): AuthPath<PasskeyPath>,
) -> Result<Json<Done>, ApiError> {
    session.require_recent_proof()?;
    let missing = || not_found("Passkey not found.");
    let id = credential_id(&path.id).ok_or_else(missing)?;
    let user = session.user_id();
    let mut tx = write_transaction(&state.store).await?;
    session.require_live(&mut tx).await?;
    let deleted = sqlx::query("DELETE FROM passkeys WHERE id = ? AND user_id = ?")
        .bind(id)
        .bind(user)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
    if deleted.rows_affected() != 1 {
        return Err(missing());
    }
    audit(&mut tx, user, "passkey.delete", Some(user), "").await?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Json(Done { ok: true }))
}
