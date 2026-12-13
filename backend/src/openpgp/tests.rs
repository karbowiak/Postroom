use std::time::{Duration, SystemTime};

use base64::{Engine as _, engine::general_purpose};
use sequoia_openpgp::{
    Cert, Packet, Profile, cert::prelude::*, packet::signature::SignatureBuilder,
    policy::StandardPolicy, serialize::SerializeInto, types::SignatureType,
};
use sqlx::{SqlitePool, types::Json as SqlJson};

use super::{crypto::*, keys::StoredKey, *};

const ALICE: &str = "Alice@example.invalid";
const BOB: &str = "bob@example.invalid";
const ENTITY: &str = "Content-Type: text/plain; charset=iso-8859-1\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nSynthetic mail caf=E9.\r\n";

fn sign(
    cert: &Cert,
    time: SystemTime,
    typ: SignatureType,
    entity: &[u8],
) -> anyhow::Result<Vec<u8>> {
    let policy = StandardPolicy::new();
    let mut signer = cert
        .keys()
        .secret()
        .with_policy(&policy, time)
        .alive()
        .for_signing()
        .next()
        .unwrap()
        .key()
        .clone()
        .into_keypair()?;
    let signature = SignatureBuilder::new(typ)
        .set_signature_creation_time(time)?
        .sign_message(&mut signer, entity)?;
    Packet::Signature(signature).to_vec()
}

fn wrapper(entity: &str, sig: &[u8]) -> String {
    [
        "Content-Type: multipart/signed; boundary=example;\r\n protocol=\"application/pgp-signature\"",
        "",
        "--example",
        entity,
        "--example",
        "Content-Type: application/pgp-signature",
        "Content-Transfer-Encoding: base64",
        "",
        &general_purpose::STANDARD.encode(sig),
        "--example--",
    ].join("\r\n")
}

fn mixed(parts: &[&str]) -> String {
    format!(
        "Content-Type: multipart/mixed; boundary=outer\r\n\r\n--outer\r\n{}\r\n--outer--",
        parts.join("\r\n--outer\r\n")
    )
}

fn message(from: &str, content: &str) -> String {
    format!("From: {from}\r\n{content}")
}

fn stored(cert: &Cert, addresses: &[&str]) -> anyhow::Result<StoredKey> {
    Ok(StoredKey {
        fingerprint: cert.fingerprint().to_hex().to_ascii_lowercase(),
        public_key: cert.to_vec()?,
        emails: SqlJson(addresses.iter().map(|value| value.to_string()).collect()),
    })
}

fn inspect(source: &str, keys: Vec<StoredKey>) -> MailSignatureEvidence {
    let bytes = source.as_bytes();
    match WireMime::read(bytes) {
        Ok(mime) => verify::inspect(bytes, mime, Ok(keys)),
        Err(reason) => MailSignatureEvidence::problem(reason),
    }
}

#[test]
fn verifies_canonical_entity_and_exact_mailbox_binding() -> anyhow::Result<()> {
    let (cert, _) = CertBuilder::general_purpose(Some("<alice@unrelated.invalid>")).generate()?;
    let time = SystemTime::now();
    for kind in [SignatureType::Binary, SignatureType::Text] {
        let signature = sign(&cert, time, kind, ENTITY.as_bytes())?;
        let original = wrapper(ENTITY, &signature);
        for (from, body, expected) in [
            (
                "Alice@EXAMPLE.INVALID",
                original.clone(),
                SignatureStatus::Matching,
            ),
            (
                "alice@example.invalid",
                original.clone(),
                SignatureStatus::Different,
            ),
            (BOB, original.clone(), SignatureStatus::Different),
            (
                "group: Alice@example.invalid;",
                original.clone(),
                SignatureStatus::Different,
            ),
            (
                "Alice@example.invalid, bob@example.invalid",
                original.clone(),
                SignatureStatus::Different,
            ),
            (
                "Alice@example.invalid\r\nFrom: Alice@example.invalid",
                original.clone(),
                SignatureStatus::Different,
            ),
            (
                ALICE,
                original.replace("caf=E9", "modified"),
                SignatureStatus::Bad,
            ),
            (
                ALICE,
                original.replace("iso-8859-1", "utf-8"),
                SignatureStatus::Bad,
            ),
        ] {
            let raw = message(from, &body).replace("\r\n", "\n");
            let evidence = inspect(&raw, vec![stored(&cert, &[ALICE])?]);
            assert_eq!(evidence.problem, None);
            assert_eq!(evidence.parts[0].part, "1");
            assert_eq!(evidence.parts[0].covers[0].media_type, "text/plain");
            assert_eq!(
                evidence.parts[0].signatures[0].status, expected,
                "{from} {body}"
            );
        }
    }
    Ok(())
}

#[test]
fn verifies_frozen_gnupg_text_signature() -> anyhow::Result<()> {
    // Frozen Nitro fixture generated with a disposable GnuPG 2.2.40 Ed25519 key.
    let public = b"-----BEGIN PGP PUBLIC KEY BLOCK-----

mDMEZ3SFgBYJKwYBBAHaRw8BAQdAX9bcTTcYQpOJsym+7bWFL/08WprHlKvafbTs
bovlcde0LFBvc3Ryb29tIEdudVBHIGZpeHR1cmUgPGdwZ0BleGFtcGxlLmludmFs
aWQ+iJAEExYIADgWIQSuQuowaLtfbHrjmwnwAGVXeQ0vRwUCZ3SFgAIbAwULCQgH
AgYVCgkICwIEFgIDAQIeAQIXgAAKCRDwAGVXeQ0vR7p+APwK0soLMjCiI9r92qBk
U0XzRyXeOTR9y/h5Ajc3ayIpMAEA7c5XdaQh6kWLRf29YkqZPwBYPv58Osssw5jG
E7MmDAg=
=jGx+
-----END PGP PUBLIC KEY BLOCK-----";
    let signature = "-----BEGIN PGP SIGNATURE-----

iHUEARYIAB0WIQSuQuowaLtfbHrjmwnwAGVXeQ0vRwUCZ3SFgQAKCRDwAGVXeQ0v
RzJ+AP9TdZWH1Ar9H0aUgP+faS0kKrICAVxh1RwKtjgsIgu8zQEAzKQwtIciI5EZ
hjUCXGU3+IoGtaM2JNOnymjcYjHZtAo=
=CCSw
-----END PGP SIGNATURE-----";
    let key = PublicKey::parse(public).ok().unwrap();
    let wire = message(
        "gpg@example.invalid",
        &wrapper(
            &ENTITY.replace("Synthetic mail caf=E9.", "Synthetic GnuPG fixture: caf=E9."),
            signature.as_bytes(),
        ),
    )
    .replace("\r\n", "\n");
    let evidence = inspect(&wire, vec![stored(&key.cert, &["gpg@example.invalid"])?]);
    assert_eq!(evidence.problem, None);
    assert_eq!(
        evidence.parts[0].signatures[0].status,
        SignatureStatus::Matching
    );
    Ok(())
}

#[test]
fn verifies_modern_openpgp_fingerprint() -> anyhow::Result<()> {
    let (cert, _) = CertBuilder::general_purpose(Some(ALICE))
        .set_profile(Profile::RFC9580)?
        .generate()?;
    let row = stored(&cert, &[ALICE])?;
    assert_eq!(row.fingerprint.len(), 64);
    assert!(validate_fingerprint(&row.fingerprint).is_ok());
    let sig = sign(
        &cert,
        SystemTime::now(),
        SignatureType::Binary,
        ENTITY.as_bytes(),
    )?;
    let wire = message(ALICE, &wrapper(ENTITY, &sig));
    let evidence = inspect(&wire, vec![row]);
    assert_eq!(evidence.problem, None);
    assert_eq!(
        evidence.parts[0].signatures[0].status,
        SignatureStatus::Matching
    );
    Ok(())
}

#[test]
fn reports_unknown_signers_offers_and_attachment_coverage() -> anyhow::Result<()> {
    let (cert, _) = CertBuilder::general_purpose(Some(ALICE)).generate()?;
    let (other, _) = CertBuilder::general_purpose(Some(BOB)).generate()?;
    let file = "Content-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=\"invoice.txt\"\r\n\r\nSynthetic invoice";
    let time = SystemTime::now();
    let sig = sign(&cert, time, SignatureType::Binary, file.as_bytes())?;
    let second = sign(&other, time, SignatureType::Binary, file.as_bytes())?;
    let detached = [&sig[..], &sig[..], &second[..]].concat();
    let public = std::str::from_utf8(&cert.armored().to_vec()?)?.to_owned();
    let key_attachment = format!(
        "Content-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=\"alice.ASC\"\r\n\r\n{public}"
    );
    let hidden =
        format!("Content-Type: message/rfc822; name=\"forward.eml\"\r\n\r\n{key_attachment}");
    let raw = message(
        ALICE,
        &mixed(&[ENTITY, &wrapper(file, &detached), &key_attachment, &hidden]),
    );
    let evidence = inspect(&raw, vec![stored(&other, &[BOB])?]);
    assert_eq!(evidence.problem, None);
    assert_eq!(evidence.parts.len(), 1);
    let signed = &evidence.parts[0];
    assert_eq!(&signed.part, "2.1");
    assert_eq!(signed.covers[0].name.as_deref(), Some("invoice.txt"));
    assert_eq!(signed.signatures.len(), 2);
    assert_eq!(signed.signatures[0].status, SignatureStatus::Unknown);
    assert!(signed.signatures[0].fingerprint.is_none());
    assert_eq!(signed.signatures[0].importable[0].part, "3");
    assert_eq!(signed.signatures[1].status, SignatureStatus::Different);
    assert_eq!(evidence.key_attachments.len(), 1);

    let fingerprint = cert.fingerprint().to_hex().to_ascii_lowercase();
    assert!(matches!(
        parse_attachment(raw.as_bytes(), "3", &"f".repeat(40)),
        Err(ApiError(StatusCode::CONFLICT, _))
    ));
    assert!(matches!(
        parse_attachment(raw.as_bytes(), "4.1", &fingerprint),
        Err(ApiError(StatusCode::BAD_REQUEST, _))
    ));
    assert_eq!(
        parse_attachment(raw.as_bytes(), "3", &fingerprint)
            .ok()
            .unwrap()
            .fingerprint,
        fingerprint
    );
    Ok(())
}

#[test]
fn rejects_secret_and_mixed_packets_and_withholds_trust_from_unusable_keys() -> anyhow::Result<()> {
    let now = SystemTime::now();
    let created = now - Duration::from_secs(3600);
    let (expired, _) = CertBuilder::general_purpose(Some(ALICE))
        .set_creation_time(created)
        .set_validity_period(Duration::from_secs(60))
        .generate()?;
    let (cert, revocation) = CertBuilder::general_purpose(Some(ALICE))
        .set_creation_time(created)
        .generate()?;
    let (revoked, _) = cert.clone().insert_packets([revocation])?;
    let private = cert.as_tsk().armored().to_vec()?;
    let public = cert.armored().to_vec()?;
    assert!(PublicKey::parse(&private).is_err());
    assert!(PublicKey::parse(&[public, private].concat()).is_err());
    assert!(PublicKey::parse(&[cert.to_vec()?, cert.as_tsk().to_vec()?].concat()).is_err());

    for (signer, stored_cert) in [(&cert, &revoked), (&expired, &expired)] {
        let sig = sign(
            signer,
            created + Duration::from_secs(10),
            SignatureType::Binary,
            ENTITY.as_bytes(),
        )?;
        let original = wrapper(ENTITY, &sig);
        let valid = inspect(
            &message(ALICE, &original),
            vec![stored(stored_cert, &[ALICE])?],
        );
        assert_eq!(
            valid.parts[0].signatures[0].status,
            SignatureStatus::Unusable
        );
        let tampered = inspect(
            &message(ALICE, &original.replace("caf=E9", "changed")),
            vec![stored(stored_cert, &[ALICE])?],
        );
        assert_eq!(tampered.parts[0].signatures[0].status, SignatureStatus::Bad);
    }
    Ok(())
}

#[test]
fn bounds_wire_mime_and_signature_counts() -> anyhow::Result<()> {
    let (cert, _) = CertBuilder::general_purpose(Some(ALICE)).generate()?;
    let sig = sign(
        &cert,
        SystemTime::now(),
        SignatureType::Binary,
        ENTITY.as_bytes(),
    )?;
    let oversized = message(ALICE, &wrapper(ENTITY, &sig.repeat(MAX_SIGNERS + 1)));
    assert_eq!(
        inspect(&oversized, Vec::new()).problem,
        Some(EvidenceProblem::Limit)
    );
    assert_eq!(
        WireMime::read(&vec![0; SOURCE_LIMIT + 1]).err(),
        Some(EvidenceProblem::Limit)
    );
    let many = mixed(&[ENTITY; 129]);
    assert_eq!(
        WireMime::read(many.as_bytes()).err(),
        Some(EvidenceProblem::Limit)
    );
    let mut deeply_nested = ENTITY.to_owned();
    for level in 0..14 {
        deeply_nested = format!(
            "Content-Type: multipart/mixed; boundary=x{level}\r\n\r\n--x{level}\r\n{deeply_nested}\r\n--x{level}--"
        );
    }
    assert_eq!(
        WireMime::read(deeply_nested.as_bytes()).err(),
        Some(EvidenceProblem::Limit)
    );
    let duplicate = "Content-Type: text/plain\r\nContent-Type: text/html\r\n\r\n";
    assert_eq!(
        WireMime::read(duplicate.as_bytes()).err(),
        Some(EvidenceProblem::Malformed)
    );
    let wrapped = message(ALICE, &wrapper(&ENTITY.replace("caf=E9", "a\rb"), &sig));
    assert_eq!(
        inspect(&wrapped, Vec::new()).problem,
        Some(EvidenceProblem::Malformed)
    );
    Ok(())
}

async fn service(db: &SqlitePool, username: &str) -> anyhow::Result<i64> {
    Ok(sqlx::query_scalar(
        "INSERT INTO accounts(type,label,username) VALUES ('mail','fixture',?) RETURNING id",
    )
    .bind(username)
    .fetch_one(db)
    .await?)
}

#[tokio::test]
async fn key_bindings_are_scoped_and_reimport_cannot_strip_revocation() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let store = crate::storage::Store::open(dir.path().into()).await?;
    store.provision("alice").await?;
    store.provision("bob").await?;
    let users: Vec<i64> = sqlx::query_scalar("SELECT id FROM users ORDER BY id")
        .fetch_all(&store.server)
        .await?;
    let first = store.mailbox(users[0]).await?;
    let other = store.mailbox(users[1]).await?;
    let service_id = service(&first.db, "first").await?;
    let another_service = service(&first.db, "second").await?;
    let other_user_service = service(&other.db, "other").await?;
    assert_eq!(service_id, other_user_service);
    let (cert, revocation) = CertBuilder::general_purpose(Some(ALICE)).generate()?;
    let (revoked, _) = cert.clone().insert_packets([revocation])?;
    let fingerprint = cert.fingerprint().to_hex().to_ascii_lowercase();
    let revoked_bytes = revoked.to_vec()?;
    let imported = keys::import(
        &first.db,
        service_id,
        None,
        fingerprint.clone(),
        revoked_bytes.clone(),
        ALICE.into(),
    )
    .await
    .ok()
    .unwrap();
    assert_eq!(imported.fingerprint, fingerprint);
    assert!(
        keys::import(
            &first.db,
            service_id,
            None,
            fingerprint.clone(),
            cert.to_vec()?,
            BOB.into()
        )
        .await
        .is_ok()
    );
    assert_eq!(
        keys::load(&first.db, service_id).await?[0].public_key,
        revoked_bytes
    );
    assert!(keys::load(&first.db, another_service).await?.is_empty());
    assert!(keys::load(&other.db, other_user_service).await?.is_empty());
    let first_keys = keys::list(&first.db, service_id).await.ok().unwrap();
    assert_eq!(first_keys.keys[0].emails, [ALICE, BOB]);
    assert!(
        keys::replace_bindings(&first.db, service_id, &fingerprint, &[BOB.into()])
            .await
            .is_ok()
    );
    assert_eq!(keys::load(&first.db, service_id).await?[0].emails.0, [BOB]);
    assert!(matches!(
        keys::remove(&other.db, other_user_service, &fingerprint).await,
        Err(ApiError(StatusCode::NOT_FOUND, _))
    ));
    assert!(
        keys::remove(&first.db, service_id, &fingerprint)
            .await
            .is_ok()
    );
    assert!(keys::load(&first.db, service_id).await?.is_empty());
    let binding_count: i64 = sqlx::query_scalar("SELECT count(*) FROM public_keys")
        .fetch_one(&first.db)
        .await?;
    assert_eq!(binding_count, 0);
    Ok(())
}

#[test]
fn openapi_registers_all_six_operations() {
    let spec = crate::mail_api::spec(routes());
    let paths = &spec["paths"];
    for (path, methods) in [
        ("/api/messages/{id}/openpgp", ["get", "post"]),
        ("/api/accounts/{id}/public-keys", ["get", "post"]),
        (
            "/api/accounts/{id}/public-keys/{fingerprint}",
            ["put", "delete"],
        ),
    ] {
        for method in methods {
            assert!(paths[path][method]["security"][0]["session"].is_array());
        }
    }
}
