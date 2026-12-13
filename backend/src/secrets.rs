use std::{
    fs::{self, File, OpenOptions},
    io::{ErrorKind, Write},
    path::Path,
};

use aes_gcm::{
    Aes256Gcm, KeyInit, Nonce,
    aead::{Aead, Payload},
};
use anyhow::{Context, Result, anyhow, ensure};
use hkdf::Hkdf;
use sha2::Sha256;
use uuid::Uuid;

pub(crate) const KEY_FILE: &str = "master.key";
const VERSION: u8 = 1;
const NONCE_SIZE: usize = 12;

/// Bytes from the operating system's random source.
pub(crate) fn random_bytes<const N: usize>() -> Result<[u8; N]> {
    let mut bytes = [0; N];
    getrandom::fill(&mut bytes).map_err(|error| anyhow!("system randomness failed: {error}"))?;
    Ok(bytes)
}

fn read_key(path: &Path) -> Result<[u8; 32]> {
    fs::read(path)?
        .try_into()
        .map_err(|_| anyhow!("invalid Postroom master key length"))
}

fn master_key(root: &Path, create: bool) -> Result<[u8; 32]> {
    let path = root.join(KEY_FILE);
    match read_key(&path) {
        Ok(key) => return Ok(key),
        Err(error)
            if create
                && error
                    .downcast_ref::<std::io::Error>()
                    .is_some_and(|err| err.kind() == ErrorKind::NotFound) => {}
        Err(error) => return Err(error).context("read Postroom master key"),
    }

    let temporary = root.join(format!(".master-{}.tmp", Uuid::new_v4()));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temporary)?;
    let result = (|| {
        file.write_all(&random_bytes::<32>()?)?;
        file.sync_all()?;
        match fs::hard_link(&temporary, &path) {
            Ok(()) => {
                #[cfg(unix)]
                File::open(root)?.sync_all()?;
            }
            Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error.into()),
        }
        read_key(&path)
    })();
    drop(file);
    let _ = fs::remove_file(temporary);
    result
}

fn cipher(root: &Path, user_id: i64, create: bool) -> Result<Aes256Gcm> {
    let key = master_key(root, create)?;
    let mut user_key = [0_u8; 32];
    Hkdf::<Sha256>::new(Some(b"Postroom provider secrets v1"), &key)
        .expand(&user_id.to_be_bytes(), &mut user_key)
        .map_err(|_| anyhow!("could not derive provider secret key"))?;
    Aes256Gcm::new_from_slice(&user_key).map_err(|_| anyhow!("invalid provider secret key"))
}

pub fn seal(root: &Path, user_id: i64, scope: &str, plaintext: &[u8]) -> Result<Vec<u8>> {
    let cipher = cipher(root, user_id, true)?;
    let nonce = random_bytes::<NONCE_SIZE>()?;
    let ciphertext = cipher
        .encrypt(
            &Nonce::from(nonce),
            Payload {
                msg: plaintext,
                aad: scope.as_bytes(),
            },
        )
        .map_err(|_| anyhow!("could not encrypt provider secret"))?;
    let mut sealed = Vec::with_capacity(1 + NONCE_SIZE + ciphertext.len());
    sealed.push(VERSION);
    sealed.extend(nonce);
    sealed.extend(ciphertext);
    Ok(sealed)
}

pub fn open(root: &Path, user_id: i64, scope: &str, sealed: &[u8]) -> Result<Vec<u8>> {
    ensure!(
        sealed.len() >= 1 + NONCE_SIZE + 16 && sealed[0] == VERSION,
        "invalid provider secret envelope"
    );
    let (nonce, ciphertext) = sealed[1..].split_at(NONCE_SIZE);
    let nonce = <[u8; NONCE_SIZE]>::try_from(nonce)?;
    cipher(root, user_id, false)?
        .decrypt(
            &Nonce::from(nonce),
            Payload {
                msg: ciphertext,
                aad: scope.as_bytes(),
            },
        )
        .map_err(|_| anyhow!("provider secret could not be authenticated"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secret_requires_matching_user_and_scope() {
        let root = tempfile::tempdir().unwrap();
        let sealed = seal(root.path(), 3, "imap:8", b"fixture secret").unwrap();
        assert_eq!(
            open(root.path(), 3, "imap:8", &sealed).unwrap(),
            b"fixture secret"
        );
        assert!(open(root.path(), 4, "imap:8", &sealed).is_err());
        assert!(open(root.path(), 3, "imap:9", &sealed).is_err());
        assert!(open(root.path(), 3, "imap:8", &sealed[..10]).is_err());
    }
}
