use std::time::{Duration, Instant, SystemTime};

use sequoia_openpgp::{
    Cert, KeyHandle, KeyID,
    cert::prelude::*,
    packet::Signature,
    policy::{Policy, StandardPolicy},
    types::{RevocationStatus, SignatureType},
};

use super::{
    EvidenceProblem, KeyAttachment, MailSignature, MailSignatureEvidence, SignatureStatus,
    SignedPart,
    crypto::{ARMOR_LIMIT, MAX_SIGNERS, PublicKey, SIGNATURE_LIMIT, detached_signatures},
    keys::StoredKey,
    mime::{MimePart, WireMime},
};

const MAX_WRAPPERS: usize = 8;
const MAX_ATTACHMENTS: usize = 4;
const VERIFY_BUDGET: Duration = Duration::from_secs(4);

struct BoundKey {
    cert: Cert,
    fingerprint: String,
    emails: Vec<String>,
}

struct KeyOffer {
    attachment: KeyAttachment,
    cert: Cert,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum KeyCheck {
    Bad,
    Unusable,
    Usable,
}

pub(super) fn inspect(
    source: &[u8],
    mime: WireMime,
    stored: Result<Vec<StoredKey>, sqlx::Error>,
) -> MailSignatureEvidence {
    let wrappers: Vec<_> = mime.wrappers().collect();
    if wrappers.len() > MAX_WRAPPERS {
        return MailSignatureEvidence::problem(EvidenceProblem::Limit);
    }
    let keys = if wrappers.is_empty() {
        Vec::new()
    } else {
        match stored
            .map_err(|_| EvidenceProblem::KeyStore)
            .and_then(parse_keys)
        {
            Ok(keys) => keys,
            Err(reason) => {
                return MailSignatureEvidence {
                    from: mime.from,
                    ..MailSignatureEvidence::problem(reason)
                };
            }
        }
    };
    let offers: Vec<_> = mime
        .key_parts()
        .take(MAX_ATTACHMENTS)
        .filter_map(|part| {
            let key = PublicKey::parse(&part.decode(source, ARMOR_LIMIT).ok()?).ok()?;
            Some(KeyOffer {
                attachment: KeyAttachment {
                    part: part.attachment_part().into(),
                    name: part.name.clone(),
                    fingerprint: key.fingerprint,
                },
                cert: key.cert,
            })
        })
        .collect();
    let mut verifier = Verifier {
        source,
        mime: &mime,
        keys,
        offers,
        policy: StandardPolicy::new(),
        now: SystemTime::now(),
        deadline: Instant::now() + VERIFY_BUDGET,
        remaining: MAX_SIGNERS,
    };
    let mut parts = Vec::new();
    let mut problem = None;
    for wrapper in wrappers {
        match verifier.check_wrapper(wrapper) {
            Ok(signed) => parts.push(signed),
            Err(reason) => {
                problem = Some(reason);
                if reason == EvidenceProblem::Limit {
                    break;
                }
            }
        }
    }
    let key_attachments = verifier
        .offers
        .into_iter()
        .map(|offer| offer.attachment)
        .collect();
    MailSignatureEvidence {
        from: mime.from,
        parts,
        key_attachments,
        problem,
    }
}

fn parse_keys(rows: Vec<StoredKey>) -> Result<Vec<BoundKey>, EvidenceProblem> {
    rows.into_iter()
        .map(|row| {
            let public =
                PublicKey::parse(&row.public_key).map_err(|_| EvidenceProblem::KeyStore)?;
            if public.fingerprint != row.fingerprint {
                return Err(EvidenceProblem::KeyStore);
            }
            Ok(BoundKey {
                cert: public.cert,
                fingerprint: row.fingerprint,
                emails: row.emails.0,
            })
        })
        .collect()
}

struct Verifier<'a> {
    source: &'a [u8],
    mime: &'a WireMime,
    keys: Vec<BoundKey>,
    offers: Vec<KeyOffer>,
    policy: StandardPolicy<'static>,
    now: SystemTime,
    deadline: Instant,
    remaining: usize,
}

impl Verifier<'_> {
    fn check_wrapper(&mut self, wrapper: &MimePart) -> Result<SignedPart, EvidenceProblem> {
        let (entity, signature) = self.mime.signed_parts(wrapper)?;
        let detached = signature.decode(self.source, SIGNATURE_LIMIT * 2)?;
        let signatures = detached_signatures(&detached)?;
        let canonical = self.mime.canonical_entity(self.source, entity)?;
        let mut results: Vec<MailSignature> = Vec::new();
        for signature in signatures {
            self.remaining = self
                .remaining
                .checked_sub(1)
                .ok_or(EvidenceProblem::Limit)?;
            self.check_deadline()?;
            let result = self.check_signer(&canonical, &signature)?;
            if let Some(previous) = results.iter_mut().find(|previous| {
                previous.status == result.status
                    && previous.key_id == result.key_id
                    && previous.fingerprint == result.fingerprint
            }) {
                *previous = result;
            } else {
                results.push(result);
            }
        }
        let mut covers = Vec::new();
        self.mime.coverage(entity, &mut covers);
        Ok(SignedPart {
            part: entity.part.clone(),
            covers,
            signatures: results,
        })
    }

    fn check_signer(
        &self,
        bytes: &[u8],
        sig: &Signature,
    ) -> Result<MailSignature, EvidenceProblem> {
        let issuers = sig.get_issuers();
        let key_id = issuers
            .first()
            .map(|issuer| KeyID::from(issuer).to_hex().to_ascii_lowercase());
        if !matches!(sig.typ(), SignatureType::Binary | SignatureType::Text) || issuers.is_empty() {
            return Ok(outcome(SignatureStatus::Unchecked, key_id, None));
        }
        let suitable_signature = sig.signature_alive(self.now, Duration::ZERO).is_ok()
            && self.policy.signature(sig, Default::default()).is_ok();
        let mut known = None;
        let mut candidates = 0;
        let mut checked = None;
        for key in self
            .keys
            .iter()
            .filter(|key| has_issuer(&key.cert, &issuers))
        {
            candidates += 1;
            known = Some(key);
            if suitable_signature {
                let check = self.check_key(&key.cert, &issuers, bytes, sig)?;
                if check != KeyCheck::Bad && checked.replace((key, check)).is_some() {
                    return Ok(outcome(SignatureStatus::Unchecked, key_id, None));
                }
            }
        }
        if let Some((key, check)) = checked {
            let status = if check == KeyCheck::Unusable {
                SignatureStatus::Unusable
            } else if self
                .mime
                .from
                .as_ref()
                .is_some_and(|from| key.emails.contains(from))
            {
                SignatureStatus::Matching
            } else {
                SignatureStatus::Different
            };
            return Ok(outcome(status, key_id, Some(key)));
        }
        if candidates > 0 {
            return Ok(outcome(
                SignatureStatus::Bad,
                key_id,
                known.filter(|_| candidates == 1),
            ));
        }
        let mut result = outcome(SignatureStatus::Unknown, key_id, None);
        if suitable_signature {
            for offer in self
                .offers
                .iter()
                .filter(|offer| has_issuer(&offer.cert, &issuers))
            {
                if self.check_key(&offer.cert, &issuers, bytes, sig)? == KeyCheck::Usable {
                    result.importable.push(offer.attachment.clone());
                }
            }
        }
        Ok(result)
    }

    fn check_key(
        &self,
        cert: &Cert,
        issuers: &[KeyHandle],
        bytes: &[u8],
        sig: &Signature,
    ) -> Result<KeyCheck, EvidenceProblem> {
        let Some(created) = sig.signature_creation_time() else {
            return Ok(KeyCheck::Bad);
        };
        let mut result = KeyCheck::Bad;
        for key in cert.keys().key_handles(issuers.to_vec()) {
            self.check_deadline()?;
            let Ok(key) = key.with_policy(&self.policy, created) else {
                continue;
            };
            if !key.for_signing()
                || key.alive().is_err()
                || sig.verify_message(key.key(), bytes).is_err()
            {
                continue;
            }
            // A signature's claimed date cannot make a currently unusable signing key trusted.
            let historical_revoked =
                matches!(key.revocation_status(), RevocationStatus::Revoked(_))
                    || matches!(
                        key.valid_cert().revocation_status(),
                        RevocationStatus::Revoked(_)
                    );
            let current = cert
                .keys()
                .with_policy(&self.policy, self.now)
                .key_handles([key.key().key_handle()])
                .supported()
                .alive()
                .revoked(false)
                .for_signing()
                .any(|key| {
                    !matches!(
                        key.valid_cert().revocation_status(),
                        RevocationStatus::Revoked(_)
                    )
                });
            if current && !historical_revoked {
                return Ok(KeyCheck::Usable);
            }
            result = KeyCheck::Unusable;
        }
        Ok(result)
    }

    fn check_deadline(&self) -> Result<(), EvidenceProblem> {
        if Instant::now() > self.deadline {
            Err(EvidenceProblem::Limit)
        } else {
            Ok(())
        }
    }
}

fn has_issuer(cert: &Cert, issuers: &[KeyHandle]) -> bool {
    cert.keys().key_handles(issuers.to_vec()).next().is_some()
}

fn outcome(
    status: SignatureStatus,
    key_id: Option<String>,
    key: Option<&BoundKey>,
) -> MailSignature {
    MailSignature {
        status,
        key_id,
        fingerprint: key.map(|key| key.fingerprint.clone()),
        emails: key.map(|key| key.emails.clone()).unwrap_or_default(),
        importable: Vec::new(),
    }
}
