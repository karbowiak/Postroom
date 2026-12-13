use axum::{Json, extract::State};
use data_encoding::BASE32_NOPAD;
use hmac::{Hmac, KeyInit, Mac};
use qrcode::{QrCode, render::svg};
use sha1::Sha1;
use sqlx::FromRow;
use subtle::ConstantTimeEq;

use super::{
    session::{Session, start, validate_link_token, with_cookie},
    *,
};
use crate::secrets;

const CHALLENGE_LIFETIME: i64 = 5 * 60_000;
const SETUP_LIFETIME: i64 = 10 * 60_000;
const PERIOD: i64 = 30_000;
const SECRET_SCOPE: &str = "auth:totp";

pub(super) fn routes() -> ApiRouter<Server> {
    ApiRouter::new()
        .api_route(
            "/api/auth/second-factor",
            aide::axum::routing::post_with(second_factor, |op| {
                op.summary("Finish sign-in with an authenticator or recovery code.")
                    .description(
                        "Redeems the `secondFactor` challenge from `POST /api/auth/login` and sets the session cookie. \
                         A recovery code works once. A challenge expires after five minutes or five wrong codes. \
                         Returns 400 for a malformed challenge or code, 401 for a wrong code \
                         or an expired challenge, and 429 after too many attempts.",
                    )
                    .response::<401, ApiError>()
            }),
        )
        .api_route(
            "/api/account/totp/setup",
            aide::axum::routing::post_with(setup, |op| {
                op.summary("Start authenticator enrollment.").description(
                    "Creates a new TOTP secret for the current session and returns it as text, \
                     an `otpauth` URI and an SVG QR code. \
                     The enrollment expires after ten minutes. \
                     Needs a proof of identity from the last ten minutes (`POST /api/account/verify`). \
                     Returns 403 with the code `verification-required` without one, \
                     and 409 when an authenticator is already active.",
                )
            }),
        )
        .api_route(
            "/api/account/totp/enable",
            aide::axum::routing::post_with(enable, |op| {
                op.summary("Turn on the authenticator.").description(
                    "Confirms the enrollment from the same session with a current code. \
                     The change ends every other session and returns ten new recovery codes once. \
                     Needs a proof of identity from the last ten minutes (`POST /api/account/verify`). \
                     Returns 400 for a wrong code, 403 with the code `verification-required` \
                     without a recent proof, and 409 when no enrollment is pending for this session.",
                )
            }),
        )
        .api_route(
            "/api/account/totp/disable",
            aide::axum::routing::post_with(disable, |op| {
                op.summary("Turn off the authenticator.").description(
                    "Removes the authenticator and all recovery codes. \
                     Needs a proof of identity from the last ten minutes (`POST /api/account/verify`). \
                     The body can also confirm the change with the password or a current code; \
                     an empty body relies on the proof alone. \
                     Returns 403 with the code `verification-required` without a recent proof, \
                     403 when a sent password or code is wrong, 409 when no authenticator is active \
                     and 429 after too many attempts.",
                )
            }),
        )
        .api_route(
            "/api/account/recovery-codes",
            aide::axum::routing::post_with(replace_recovery_codes, |op| {
                op.summary("Replace the recovery codes.").description(
                    "Invalidates the old recovery codes and returns ten new ones once. \
                     Needs a proof of identity from the last ten minutes (`POST /api/account/verify`). \
                     The body can also confirm the change with the password or a current code; \
                     an empty body relies on the proof alone. \
                     Returns 403 with the code `verification-required` without a recent proof, \
                     403 when a sent password or code is wrong, \
                     and 409 when no authenticator is active.",
                )
            }),
        )
        .api_route(
            "/api/account/verify",
            aide::axum::routing::post_with(verify, |op| {
                op.summary("Confirm who you are with your password.").description(
                    "Proves the signed-in user's identity for the current session, so it can make \
                     sensitive changes for the next ten minutes: passkeys, two-step sign-in, MCP \
                     access and tokens, OAuth app approval, and the administrator's changes to \
                     users. Those operations answer 403 with the code `verification-required` \
                     without a recent proof; signing in counts as one. \
                     Needs the password, and with two-step sign-in on also a current authenticator \
                     code or an unused recovery code, which is used up. \
                     Returns 403 for a wrong password or code, or a missing code, \
                     and 429 after too many attempts.",
                )
            }),
        )
}

fn code_at(secret: &[u8], step: i64) -> [u8; 6] {
    let mut mac = Hmac::<Sha1>::new_from_slice(secret).expect("HMAC accepts any key length");
    mac.update(&step.to_be_bytes());
    let hash = mac.finalize().into_bytes();
    let offset = usize::from(hash[19] & 15);
    let value = u32::from_be_bytes(
        hash[offset..offset + 4]
            .try_into()
            .expect("HMAC truncation"),
    ) & 0x7fff_ffff;
    let mut digits = [b'0'; 6];
    let mut value = value % 1_000_000;
    for digit in digits.iter_mut().rev() {
        *digit += (value % 10) as u8;
        value /= 10;
    }
    digits
}

fn verify_code(secret: &[u8], input: &str, at: i64, previous_step: Option<i64>) -> Option<i64> {
    let input: String = input.chars().filter(|ch| !ch.is_whitespace()).collect();
    if input.len() != 6 || !input.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let current = at / PERIOD;
    [current, current - 1, current + 1]
        .into_iter()
        .find(|&step| {
            step >= 0
                && previous_step.is_none_or(|previous| step > previous)
                && bool::from(code_at(secret, step).as_slice().ct_eq(input.as_bytes()))
        })
}

pub(super) async fn challenge(
    db: &mut SqliteConnection,
    user: i64,
    at: i64,
) -> Result<Option<String>, ApiError> {
    let enabled: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM users WHERE id = ? AND totp_enabled_at IS NOT NULL)",
    )
    .bind(user)
    .fetch_one(&mut *db)
    .await
    .map_err(ApiError::internal)?;
    if !enabled {
        return Ok(None);
    }
    let token = random_token().map_err(ApiError::internal)?;
    sqlx::query(
        "INSERT INTO challenges (kind, token_digest, user_id, expires_at) VALUES ('two_step', ?, ?, ?)",
    )
    .bind(token_digest(&token))
    .bind(user)
    .bind(at + CHALLENGE_LIFETIME)
    .execute(db)
    .await
    .map_err(ApiError::internal)?;
    Ok(Some(token))
}

pub(super) async fn invalidate_challenges(
    db: &mut SqliteConnection,
    user: i64,
) -> Result<(), ApiError> {
    sqlx::query("DELETE FROM challenges WHERE kind='two_step' AND user_id = ?")
        .bind(user)
        .execute(db)
        .await
        .map_err(ApiError::internal)?;
    Ok(())
}

pub(super) async fn clear(db: &mut SqliteConnection, user: i64) -> Result<(), ApiError> {
    sqlx::query(
        "UPDATE users SET totp_secret=NULL, totp_setup_session_id=NULL, totp_setup_expires_at=NULL,
         totp_enabled_at=NULL, totp_last_step=NULL WHERE id=?",
    )
    .bind(user)
    .execute(&mut *db)
    .await
    .map_err(ApiError::internal)?;
    sqlx::query("DELETE FROM recovery_codes WHERE user_id=?")
        .bind(user)
        .execute(&mut *db)
        .await
        .map_err(ApiError::internal)?;
    invalidate_challenges(db, user).await
}

async fn consume(
    db: &mut SqliteConnection,
    store: &Store,
    user: i64,
    input: &str,
    at: i64,
) -> Result<bool, ApiError> {
    let clean: String = input.chars().filter(|ch| !ch.is_whitespace()).collect();
    if clean.len() == 6 && clean.bytes().all(|byte| byte.is_ascii_digit()) {
        let factor: Option<(Vec<u8>, i64)> = sqlx::query_as(
            "SELECT totp_secret, totp_last_step FROM users WHERE id = ? AND totp_enabled_at IS NOT NULL",
        )
        .bind(user)
        .fetch_optional(&mut *db)
        .await
        .map_err(ApiError::internal)?;
        let Some((sealed, last_step)) = factor else {
            return Ok(false);
        };
        let secret =
            secrets::open(store.root(), user, SECRET_SCOPE, &sealed).map_err(ApiError::internal)?;
        let Some(step) = verify_code(&secret, &clean, at, Some(last_step)) else {
            return Ok(false);
        };
        let used =
            sqlx::query("UPDATE users SET totp_last_step = ? WHERE id = ? AND totp_last_step < ?")
                .bind(step)
                .bind(user)
                .bind(step)
                .execute(db)
                .await
                .map_err(ApiError::internal)?;
        return Ok(used.rows_affected() == 1);
    }
    let recovery = clean.replace('-', "").to_ascii_lowercase();
    if recovery.len() != 12
        || !recovery
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || (b'2'..=b'7').contains(&byte))
    {
        return Ok(false);
    }
    let used = sqlx::query(
        "UPDATE recovery_codes SET used_at = ? WHERE user_id = ? AND code_digest = ? AND used_at IS NULL",
    ).bind(at).bind(user).bind(token_digest(&recovery)).execute(db).await.map_err(ApiError::internal)?;
    Ok(used.rows_affected() == 1)
}

#[derive(Deserialize, JsonSchema)]
/// Complete a password sign-in that requires a second step.
struct SecondFactorInput {
    /// The secondFactor value returned by sign-in.
    challenge: String,
    /// Current six-digit authenticator code or an unused recovery code.
    code: String,
}

async fn second_factor(
    WriteOrigin: WriteOrigin,
    State(state): State<Server>,
    source: RequestSource,
    headers: HeaderMap,
    Body(input): Body<SecondFactorInput>,
) -> Result<super::session::SessionReply<Email>, ApiError> {
    rate_limit(&state.store, source, "second-factor", 20).await?;
    validate_link_token(&input.challenge)?;
    validate_factor_input(&input.code)?;
    let mut tx = write_transaction(&state.store).await?;
    let at = now();
    let digest = token_digest(&input.challenge);
    let pending: Option<(i64, String)> = sqlx::query_as(
        "SELECT c.user_id, a.email FROM challenges c JOIN users a ON a.id = c.user_id
         WHERE c.kind='two_step' AND c.token_digest = ? AND c.expires_at > ? AND c.attempts < 5 AND a.disabled_at IS NULL AND a.purge_requested_at IS NULL",
    ).bind(&digest).bind(at).fetch_optional(&mut *tx).await.map_err(ApiError::internal)?;
    let Some((user, email)) = pending else {
        return Err(problem(
            StatusCode::UNAUTHORIZED,
            "This sign-in expired. Enter your password again.",
        ));
    };
    if !consume(&mut tx, &state.store, user, &input.code, at).await? {
        sqlx::query(
            "UPDATE challenges SET attempts = attempts + 1 WHERE kind='two_step' AND token_digest = ?",
        )
        .bind(digest)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
        tx.commit().await.map_err(ApiError::internal)?;
        return Err(problem(
            StatusCode::UNAUTHORIZED,
            "That code did not match. Try the current one.",
        ));
    }
    sqlx::query("DELETE FROM challenges WHERE kind='two_step' AND token_digest = ?")
        .bind(digest)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
    let cookie = start(&mut tx, user, &headers, at).await?;
    tx.commit().await.map_err(ApiError::internal)?;
    lifecycle::kick_sign_in(state, user);
    Ok(with_cookie(cookie, Email { email }))
}

fn validate_factor_input(input: &str) -> Result<(), ApiError> {
    if !(6..=32).contains(&input.trim().len()) {
        return Err(invalid("Enter an authenticator or recovery code."));
    }
    Ok(())
}

#[derive(Serialize, JsonSchema)]
/// A pending authenticator enrollment tied to the current session.
struct TotpSetup {
    /// Base32 secret for manual entry into an authenticator.
    secret: String,
    /// Enrollment URI using the otpauth scheme.
    uri: String,
    /// SVG QR code encoding the same URI.
    qr: String,
}

fn enrollment(secret: String, email: &str) -> Result<TotpSetup, ApiError> {
    let label: String =
        url::form_urlencoded::byte_serialize(format!("Postroom:{email}").as_bytes()).collect();
    let uri = format!(
        "otpauth://totp/{label}?secret={secret}&issuer=Postroom&algorithm=SHA1&digits=6&period=30"
    );
    let qr = QrCode::new(uri.as_bytes())
        .map_err(ApiError::internal)?
        .render::<svg::Color>()
        .min_dimensions(192, 192)
        .build();
    Ok(TotpSetup { secret, uri, qr })
}

async fn setup(
    State(state): State<Server>,
    session: Session,
    source: RequestSource,
) -> Result<Json<TotpSetup>, ApiError> {
    session.require_recent_proof()?;
    rate_limit(&state.store, source, "totp", 20).await?;
    let user = session.user_id();
    let secret = random_bytes::<20>().map_err(ApiError::internal)?;
    let sealed = secrets::seal(state.store.root(), user, SECRET_SCOPE, &secret)
        .map_err(ApiError::internal)?;
    let mut tx = write_transaction(&state.store).await?;
    session.require_live(&mut tx).await?;
    let at = now();
    let updated = sqlx::query(
        "UPDATE users SET totp_secret = ?2, totp_setup_session_id = ?3, totp_setup_expires_at = ?4
         WHERE id = ?1 AND totp_enabled_at IS NULL",
    )
    .bind(user)
    .bind(sealed)
    .bind(session.id())
    .bind(at + SETUP_LIFETIME)
    .execute(&mut *tx)
    .await
    .map_err(ApiError::internal)?;
    if updated.rows_affected() == 0 {
        return Err(conflict("An authenticator is already active."));
    }
    let email: String = sqlx::query_scalar("SELECT email FROM users WHERE id = ?")
        .bind(user)
        .fetch_one(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
    let setup = enrollment(BASE32_NOPAD.encode(&secret), &email)?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Json(setup))
}

/// A code that confirms authenticator enrollment.
#[derive(Deserialize, JsonSchema)]
struct AuthenticatorCode {
    /// Six digits from the authenticator being enrolled.
    code: String,
}

#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
/// Newly issued codes, displayed only at creation.
struct RecoveryCodes {
    /// Each code can complete one sign-in.
    recovery_codes: Vec<String>,
}

async fn new_recovery_codes(
    db: &mut SqliteConnection,
    user: i64,
) -> Result<RecoveryCodes, ApiError> {
    sqlx::query("DELETE FROM recovery_codes WHERE user_id = ?")
        .bind(user)
        .execute(&mut *db)
        .await
        .map_err(ApiError::internal)?;
    let mut codes = Vec::with_capacity(10);
    for _ in 0..10 {
        let bytes = random_bytes::<8>().map_err(ApiError::internal)?;
        let raw = BASE32_NOPAD.encode(&bytes).to_ascii_lowercase();
        let code = &raw[..12];
        sqlx::query("INSERT INTO recovery_codes (user_id, code_digest) VALUES (?, ?)")
            .bind(user)
            .bind(token_digest(code))
            .execute(&mut *db)
            .await
            .map_err(ApiError::internal)?;
        codes.push(format!("{}-{}-{}", &code[..4], &code[4..8], &code[8..]));
    }
    Ok(RecoveryCodes {
        recovery_codes: codes,
    })
}

async fn enable(
    State(state): State<Server>,
    session: Session,
    source: RequestSource,
    Body(input): Body<AuthenticatorCode>,
) -> Result<Json<RecoveryCodes>, ApiError> {
    session.require_recent_proof()?;
    rate_limit(&state.store, source, "totp", 20).await?;
    validate_factor_input(&input.code)?;
    let mut tx = write_transaction(&state.store).await?;
    session.require_live(&mut tx).await?;
    let user = session.user_id();
    let at = now();
    let sealed: Vec<u8> = sqlx::query_scalar(
        "SELECT totp_secret FROM users WHERE id = ? AND totp_setup_session_id = ? AND totp_setup_expires_at > ?",
    ).bind(user).bind(session.id()).bind(at).fetch_optional(&mut *tx).await.map_err(ApiError::internal)?
        .ok_or_else(|| conflict("Start authenticator setup again."))?;
    let secret = secrets::open(state.store.root(), user, SECRET_SCOPE, &sealed)
        .map_err(ApiError::internal)?;
    let step = verify_code(&secret, &input.code, at, None)
        .ok_or_else(|| invalid("That code did not match. Check the time on your phone."))?;
    sqlx::query(
        "UPDATE users SET totp_setup_session_id = NULL, totp_setup_expires_at = NULL, totp_enabled_at = ?, totp_last_step = ?
         WHERE id = ?",
    ).bind(at).bind(step).bind(user).execute(&mut *tx).await.map_err(ApiError::internal)?;
    sqlx::query("DELETE FROM sessions WHERE user_id = ? AND id <> ?")
        .bind(user)
        .bind(session.id())
        .execute(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
    invalidate_challenges(&mut tx, user).await?;
    let recovery = new_recovery_codes(&mut tx, user).await?;
    audit(&mut tx, user, "two-step.enable", Some(user), "").await?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Json(recovery))
}

#[derive(Deserialize, JsonSchema)]
/// Confirm a change with the current password or a code, besides the session's recent proof of
/// identity. Send an empty object to rely on the proof alone.
struct Confirmation {
    /// Current account password. Optional; when sent, it must be correct, unless `code` is.
    #[schemars(extend("writeOnly" = true))]
    password: Option<String>,
    /// Current authenticator code or an unused recovery code. A recovery code is used up.
    /// Optional; when sent, it or `password` must be correct.
    code: Option<String>,
}

struct Credentials {
    password_hash: Option<String>,
    code: Option<String>,
}

impl Credentials {
    /// None when the body confirms nothing, so the session's recent proof alone allows the change.
    async fn prepare(
        store: &Store,
        user: i64,
        input: Confirmation,
    ) -> Result<Option<Self>, ApiError> {
        let password = input.password.filter(|value| !value.is_empty());
        let code = input.code.filter(|value| !value.trim().is_empty());
        if password.is_none() && code.is_none() {
            return Ok(None);
        }
        if let Some(code) = &code {
            validate_factor_input(code)?;
        }
        let password_hash = if let Some(password) = password {
            match super::account::verified_hash(
                store,
                user,
                password,
                "Confirm with your password or an authenticator code.",
            )
            .await
            {
                Ok(hash) => Some(hash),
                Err(ApiError(StatusCode::FORBIDDEN, _)) if code.is_some() => None,
                Err(error) => return Err(error),
            }
        } else {
            None
        };
        Ok(Some(Self {
            password_hash,
            code,
        }))
    }

    async fn confirm(
        self,
        db: &mut SqliteConnection,
        store: &Store,
        user: i64,
    ) -> Result<(), ApiError> {
        if let Some(hash) = self.password_hash {
            let unchanged: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM users WHERE id = ? AND password_hash = ?)",
            )
            .bind(user)
            .bind(hash)
            .fetch_one(&mut *db)
            .await
            .map_err(ApiError::internal)?;
            if unchanged {
                return Ok(());
            }
        }
        if let Some(code) = self.code
            && consume(db, store, user, &code, now()).await?
        {
            return Ok(());
        }
        Err(forbidden(
            "Confirm with your password or an authenticator code.",
        ))
    }
}

async fn require_active(db: &mut SqliteConnection, user: i64) -> Result<(), ApiError> {
    let enabled: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM users WHERE id = ? AND totp_enabled_at IS NOT NULL)",
    )
    .bind(user)
    .fetch_one(db)
    .await
    .map_err(ApiError::internal)?;
    if !enabled {
        return Err(conflict("No authenticator is active."));
    }
    Ok(())
}

async fn disable(
    State(state): State<Server>,
    session: Session,
    source: RequestSource,
    Body(input): Body<Confirmation>,
) -> Result<Json<Done>, ApiError> {
    session.require_recent_proof()?;
    rate_limit(&state.store, source, "totp", 20).await?;
    let user = session.user_id();
    let confirmation = Credentials::prepare(&state.store, user, input).await?;
    let mut tx = write_transaction(&state.store).await?;
    session.require_live(&mut tx).await?;
    require_active(&mut tx, user).await?;
    if let Some(confirmation) = confirmation {
        confirmation.confirm(&mut tx, &state.store, user).await?;
    }
    clear(&mut tx, user).await?;
    audit(&mut tx, user, "two-step.disable", Some(user), "").await?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Json(Done { ok: true }))
}

async fn replace_recovery_codes(
    State(state): State<Server>,
    session: Session,
    source: RequestSource,
    Body(input): Body<Confirmation>,
) -> Result<Json<RecoveryCodes>, ApiError> {
    session.require_recent_proof()?;
    rate_limit(&state.store, source, "totp", 20).await?;
    let user = session.user_id();
    let confirmation = Credentials::prepare(&state.store, user, input).await?;
    let mut tx = write_transaction(&state.store).await?;
    session.require_live(&mut tx).await?;
    require_active(&mut tx, user).await?;
    if let Some(confirmation) = confirmation {
        confirmation.confirm(&mut tx, &state.store, user).await?;
    }
    let recovery = new_recovery_codes(&mut tx, user).await?;
    audit(&mut tx, user, "two-step.recovery-codes", Some(user), "").await?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Json(recovery))
}

#[derive(Deserialize, JsonSchema)]
/// Prove who you are before a sensitive change.
struct Verification {
    /// Current account password.
    #[schemars(extend("writeOnly" = true))]
    password: String,
    /// Current six-digit authenticator code or an unused recovery code, which is used up.
    /// Needed when two-step sign-in is on.
    code: Option<String>,
}

async fn verify(
    State(state): State<Server>,
    session: Session,
    source: RequestSource,
    Body(input): Body<Verification>,
) -> Result<Json<super::session::Verified>, ApiError> {
    rate_limit(&state.store, source, "verify", 10).await?;
    let code = input.code.filter(|code| !code.trim().is_empty());
    if let Some(code) = &code {
        validate_factor_input(code)?;
    }
    let user = session.user_id();
    let hash = super::account::verified_hash(
        &state.store,
        user,
        input.password,
        "Your password is not correct.",
    )
    .await?;
    let mut tx = write_transaction(&state.store).await?;
    session.require_live(&mut tx).await?;
    let (unchanged, two_step): (bool, bool) = sqlx::query_as(
        "SELECT password_hash = ?, totp_enabled_at IS NOT NULL FROM users WHERE id = ?",
    )
    .bind(hash)
    .bind(user)
    .fetch_one(&mut *tx)
    .await
    .map_err(ApiError::internal)?;
    if !unchanged {
        return Err(conflict("Your password changed. Try again."));
    }
    let at = now();
    if two_step {
        let Some(code) = code else {
            return Err(forbidden(
                "Enter the code from your authenticator app, or a recovery code.",
            ));
        };
        if !consume(&mut tx, &state.store, user, &code, at).await? {
            return Err(forbidden("That code did not match. Try the current one."));
        }
    }
    let verified = super::session::mark_verified(&mut tx, session.id(), at).await?;
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Json(verified))
}

#[derive(FromRow)]
pub(super) struct FactorStatus {
    pub enabled_at: Option<i64>,
    pub codes_left: u32,
}

pub(super) async fn status(store: &Store, user: i64) -> Result<FactorStatus, ApiError> {
    sqlx::query_as(
        "SELECT (SELECT totp_enabled_at FROM users WHERE id = ?) AS enabled_at,
         (SELECT count(*) FROM recovery_codes WHERE user_id = ? AND used_at IS NULL) AS codes_left",
    )
    .bind(user)
    .bind(user)
    .fetch_one(&store.server)
    .await
    .map_err(ApiError::internal)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_rfc6238_sha1_vectors_and_prevents_reuse() {
        let secret = b"12345678901234567890";
        for (seconds, code) in [
            (59, "287082"),
            (1_111_111_109, "081804"),
            (1_111_111_111, "050471"),
            (1_234_567_890, "005924"),
            (2_000_000_000, "279037"),
            (20_000_000_000, "353130"),
        ] {
            let step = seconds / 30;
            let at = seconds * 1000;
            assert_eq!(verify_code(secret, code, at, None), Some(step));
            assert_eq!(
                verify_code(secret, code, at + PERIOD, Some(step - 1)),
                Some(step)
            );
            assert_eq!(verify_code(secret, code, at - PERIOD, None), Some(step));
            assert_eq!(verify_code(secret, code, at, Some(step)), None);
            assert_eq!(verify_code(secret, code, at + 2 * PERIOD, None), None);
        }
    }
}
