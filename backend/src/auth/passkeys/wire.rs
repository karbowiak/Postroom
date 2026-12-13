use webauthn_rs::prelude::{
    CreationChallengeResponse, PublicKeyCredential, RegisterPublicKeyCredential,
    RequestChallengeResponse,
};

use super::*;

#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
/// Complete a passkey enrollment issued to this session.
pub(super) struct RegisterInput {
    /// Opaque challenge ID returned with the creation options.
    pub challenge_id: String,
    /// Display name, up to 80 UTF-16 code units. An empty or omitted name becomes `Passkey`.
    #[serde(default)]
    #[schemars(length(max = 80))]
    pub name: String,
    // No doc comment: a described field becomes an `allOf` wrapper instead of a plain `$ref`.
    // `RegistrationCredential` describes this field.
    #[schemars(with = "RegistrationCredential")]
    pub response: RegisterPublicKeyCredential,
}

#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
/// Finish discoverable passkey sign-in.
pub(super) struct VerifyInput {
    /// Opaque challenge ID returned with the authentication options.
    pub challenge_id: String,
    /// The credential from `navigator.credentials.get()`, in WebAuthn JSON form.
    #[schemars(with = "AssertionCredential")]
    pub response: PublicKeyCredential,
}

// Schema views for the browser JSON. The library deserializes and verifies the protocol types.
/// A new public key credential from `navigator.credentials.create()`, in WebAuthn JSON form.
/// Binary values are base64url without padding.
#[derive(JsonSchema)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct RegistrationCredential {
    /// Credential ID.
    id: String,
    /// Credential ID. Must match `id`.
    raw_id: String,
    /// Always `public-key`.
    #[serde(rename = "type")]
    kind: CredentialType,
    /// The authenticator's attestation.
    response: AttestationResponse,
    /// How the authenticator is attached, when the browser reports it.
    authenticator_attachment: Option<Attachment>,
    /// Client extension outputs.
    client_extension_results: Option<RegistrationClientExtensions>,
}

/// The authenticator's answer to a creation request.
#[derive(JsonSchema)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct AttestationResponse {
    /// Client data JSON that the browser signed.
    #[serde(rename = "clientDataJSON")]
    client_data_json: String,
    /// CBOR attestation object.
    attestation_object: String,
    /// Transports that the authenticator supports, such as `internal` or `usb`.
    transports: Option<Vec<String>>,
    /// Authenticator data, when the browser includes it.
    authenticator_data: Option<String>,
    /// Public key in DER form, when the browser includes it.
    public_key: Option<String>,
    /// COSE algorithm of the public key, when the browser includes it.
    public_key_algorithm: Option<i64>,
}

/// Client extension outputs of a registration.
#[derive(JsonSchema)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct RegistrationClientExtensions {
    /// Result of the FIDO AppID extension.
    appid: Option<bool>,
    /// Credential properties.
    cred_props: Option<CredentialProperties>,
}

/// Properties of a new credential.
#[derive(JsonSchema)]
#[allow(dead_code)]
struct CredentialProperties {
    /// Whether the credential is discoverable. Postroom rejects `false`.
    rk: Option<bool>,
}

/// A signed passkey assertion from `navigator.credentials.get()`, in WebAuthn JSON form.
/// Binary values are base64url without padding.
#[derive(JsonSchema)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct AssertionCredential {
    /// Credential ID.
    id: String,
    /// Credential ID. Must match `id`.
    raw_id: String,
    /// Always `public-key`.
    #[serde(rename = "type")]
    kind: CredentialType,
    /// The authenticator's signature.
    response: AssertionResponse,
    /// How the authenticator is attached, when the browser reports it.
    authenticator_attachment: Option<Attachment>,
    /// Client extension outputs.
    client_extension_results: Option<AuthenticationClientExtensions>,
}

/// The authenticator's answer to a sign-in request.
#[derive(JsonSchema)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct AssertionResponse {
    /// Client data JSON that the browser signed.
    #[serde(rename = "clientDataJSON")]
    client_data_json: String,
    /// Authenticator data.
    authenticator_data: String,
    /// Assertion signature.
    signature: String,
    /// User handle that the passkey stores.
    user_handle: String,
}

/// Client extension outputs of a sign-in.
#[derive(JsonSchema)]
#[allow(dead_code)]
struct AuthenticationClientExtensions {
    /// Result of the FIDO AppID extension.
    appid: Option<bool>,
}

/// How an authenticator connects to the device: `platform` (built into the device) or
/// `cross-platform` (a separate device, such as a security key or a phone).
#[derive(JsonSchema)]
#[serde(rename_all = "kebab-case")]
#[schemars(rename = "AuthenticatorAttachment")]
#[allow(dead_code)]
enum Attachment {
    Platform,
    CrossPlatform,
}

#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
/// Browser credential creation options and their single-use identifier.
pub(super) struct RegistrationChallenge {
    /// Send this ID back to `POST /api/account/passkeys`.
    pub challenge_id: String,
    /// Options for `navigator.credentials.create()`.
    pub options: RegistrationOptions,
}

#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
/// Browser credential request options and their single-use identifier.
pub(super) struct LoginChallenge {
    /// Send this ID back with the assertion: to `POST /api/auth/passkey/verify` to sign in, or
    /// to `POST /api/account/verify/passkey` to confirm who you are in a session.
    pub challenge_id: String,
    /// Options for `navigator.credentials.get()`.
    pub options: AuthenticationOptions,
}

/// WebAuthn credential creation options. Binary values are base64url without padding.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct RegistrationOptions {
    /// The relying party: this Postroom server.
    rp: RelyingParty,
    /// The user that the passkey belongs to.
    user: PasskeyUser,
    /// Random challenge for the authenticator to sign.
    challenge: String,
    /// Accepted key types and algorithms, in order of preference.
    pub_key_cred_params: Vec<KeyParameters>,
    /// Time limit in milliseconds.
    timeout: Option<u32>,
    /// The user's existing passkeys, which the authenticator must not create again.
    exclude_credentials: Vec<CredentialDescriptor>,
    // No doc comment, as for `RegisterInput::response`. The type describes the requirements.
    authenticator_selection: AuthenticatorSelection,
    /// Attestation preference. Always `none`.
    attestation: Attestation,
    /// Requested extensions.
    extensions: RegistrationExtensions,
}

/// WebAuthn credential request options. Binary values are base64url without padding.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct AuthenticationOptions {
    /// Random challenge for the authenticator to sign.
    challenge: String,
    /// Time limit in milliseconds.
    timeout: Option<u32>,
    /// Relying party ID: the hostname of the public URL.
    rp_id: String,
    /// Always `required`.
    user_verification: Requirement,
    /// The passkeys that can answer. Empty for sign-in, so the device offers its own passkeys
    /// for this server; the signed-in user's passkeys to confirm who they are.
    allow_credentials: Vec<CredentialDescriptor>,
}

/// The relying party of a passkey.
#[derive(Serialize, JsonSchema)]
struct RelyingParty {
    /// Hostname of the public URL.
    id: String,
    /// Always `Postroom`.
    name: String,
}

/// The user entity of a new passkey.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct PasskeyUser {
    /// Stable passkey user handle, base64url without padding.
    id: String,
    /// Sign-in email address.
    name: String,
    /// Display name, or the email address when the name is empty.
    display_name: String,
}

/// An accepted key type and algorithm.
#[derive(Serialize, JsonSchema)]
struct KeyParameters {
    /// Always `public-key`.
    #[serde(rename = "type")]
    kind: CredentialType,
    /// COSE algorithm identifier.
    alg: i64,
}

/// A reference to an existing credential.
#[derive(Serialize, JsonSchema)]
struct CredentialDescriptor {
    /// Always `public-key`.
    #[serde(rename = "type")]
    kind: CredentialType,
    /// Credential ID, base64url without padding.
    id: String,
    /// Transports that the authenticator supports, when known.
    #[serde(skip_serializing_if = "Option::is_none")]
    transports: Option<Vec<String>>,
}

/// The WebAuthn credential type. Always `public-key`.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
enum CredentialType {
    PublicKey,
}

/// Requirements for the authenticator of a new passkey.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct AuthenticatorSelection {
    /// Always `required`: the passkey must be discoverable.
    resident_key: Requirement,
    /// Always true, for older browsers.
    require_resident_key: bool,
    /// Always `required`.
    user_verification: Requirement,
}

/// A WebAuthn requirement level. Always `required`: the authenticator must support the feature.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
enum Requirement {
    Required,
}

/// A WebAuthn attestation preference. Always `none`: Postroom does not ask for attestation.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
enum Attestation {
    None,
}

/// Extensions requested for a new passkey.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct RegistrationExtensions {
    /// Always true: report whether the credential is discoverable.
    cred_props: bool,
    /// Credential protection level to request.
    credential_protection_policy: CredentialProtection,
    /// Always false: the authenticator can register without credential protection.
    enforce_credential_protection_policy: bool,
}

/// A CTAP2 credential protection level. Always `userVerificationRequired`: the authenticator uses
/// the credential only after user verification.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
enum CredentialProtection {
    UserVerificationRequired,
}

impl RegistrationOptions {
    pub(super) fn new(challenge: CreationChallengeResponse, existing: Vec<Credential>) -> Self {
        let options = challenge.public_key;
        Self {
            rp: RelyingParty {
                id: options.rp.id,
                name: options.rp.name,
            },
            user: PasskeyUser {
                id: URL_SAFE_NO_PAD.encode(options.user.id),
                name: options.user.name,
                display_name: options.user.display_name,
            },
            challenge: URL_SAFE_NO_PAD.encode(options.challenge),
            pub_key_cred_params: options
                .pub_key_cred_params
                .into_iter()
                .map(|param| KeyParameters {
                    kind: CredentialType::PublicKey,
                    alg: param.alg,
                })
                .collect(),
            timeout: options.timeout,
            exclude_credentials: existing
                .into_iter()
                .map(|credential| CredentialDescriptor {
                    kind: CredentialType::PublicKey,
                    id: URL_SAFE_NO_PAD.encode(credential.cred_id),
                    transports: credential.transports.map(|transports| {
                        transports
                            .into_iter()
                            .map(|item| item.to_string())
                            .collect()
                    }),
                })
                .collect(),
            // Every Postroom credential must support account discovery for username-free sign-in.
            authenticator_selection: AuthenticatorSelection {
                resident_key: Requirement::Required,
                require_resident_key: true,
                user_verification: Requirement::Required,
            },
            attestation: Attestation::None,
            extensions: RegistrationExtensions {
                cred_props: true,
                credential_protection_policy: CredentialProtection::UserVerificationRequired,
                enforce_credential_protection_policy: false,
            },
        }
    }
}

impl From<RequestChallengeResponse> for AuthenticationOptions {
    fn from(challenge: RequestChallengeResponse) -> Self {
        let options = challenge.public_key;
        Self {
            challenge: URL_SAFE_NO_PAD.encode(options.challenge),
            timeout: options.timeout,
            rp_id: options.rp_id,
            user_verification: Requirement::Required,
            allow_credentials: Vec::new(),
        }
    }
}

impl AuthenticationOptions {
    /// Request options that name the passkeys the challenge allows, to confirm a signed-in user.
    pub(super) fn allowing(challenge: RequestChallengeResponse) -> Self {
        let allowed = challenge
            .public_key
            .allow_credentials
            .iter()
            .map(|credential| CredentialDescriptor {
                kind: CredentialType::PublicKey,
                id: URL_SAFE_NO_PAD.encode(&credential.id),
                transports: credential
                    .transports
                    .as_ref()
                    .map(|transports| transports.iter().map(ToString::to_string).collect()),
            })
            .collect();
        Self {
            allow_credentials: allowed,
            ..challenge.into()
        }
    }
}
