//! The export archive at rest. The file is AES-256-GCM over chunks of 64 KiB under a key of the
//! export's own, in the STREAM construction (Hoang, Reyhanitabar, Rogaway and Vizár, 2015): a
//! chunk's nonce is the file's random prefix, the chunk's number and whether it is the last, so a
//! file whose chunks were reordered, repeated or cut off does not open.
//!
//! The file starts with `MAGIC` and the 7-byte nonce prefix, which every chunk authenticates. Each
//! chunk is its ciphertext and a 16-byte tag. Every chunk but the last holds 64 KiB; the last holds
//! the rest, possibly nothing.
//!
//! The data key never touches the disk in the clear. The user's database stores it wrapped
//! (AES-256-GCM) under a key that HKDF derives from the master key for this user and this export.

use std::io::{self, Write};

use aes_gcm::{
    Aes256Gcm, KeyInit, Nonce,
    aead::{Aead, Payload},
};
use anyhow::{Context, Result, anyhow, ensure};
use tokio::io::AsyncReadExt;

use crate::secrets;

const MAGIC: &[u8; 16] = b"POSTROOM-EXPORT\x01";
const PREFIX: usize = 7;
const HEADER: usize = MAGIC.len() + PREFIX;
pub(super) const CHUNK: usize = 64 * 1024;
const TAG: usize = 16;
const SEALED_CHUNK: u64 = (CHUNK + TAG) as u64;
/// The wrapped key: a version, the nonce, then the key's ciphertext and tag.
const WRAP_VERSION: u8 = 1;
const WRAP_SALT: &[u8] = b"Postroom data export v1";

/// A fresh data key for one export.
pub(super) fn new_key() -> Result<[u8; 32]> {
    secrets::random_bytes()
}

/// The key that wraps export `export`'s data key, for user `user` alone.
fn wrapping_cipher(master: &[u8; 32], user: i64, export: &str) -> Result<Aes256Gcm> {
    let key = secrets::derive(
        master,
        WRAP_SALT,
        format!("export-key:{user}:{export}").as_bytes(),
    )?;
    Aes256Gcm::new_from_slice(&key).map_err(|_| anyhow!("invalid export wrapping key"))
}

fn wrap_scope(user: i64, export: &str) -> String {
    format!("export:{user}:{export}")
}

/// `key` wrapped for user `user` and export `export`.
pub(super) fn wrap(master: &[u8; 32], user: i64, export: &str, key: &[u8; 32]) -> Result<Vec<u8>> {
    let nonce = secrets::random_bytes::<12>()?;
    let scope = wrap_scope(user, export);
    let ciphertext = wrapping_cipher(master, user, export)?
        .encrypt(
            &Nonce::from(nonce),
            Payload {
                msg: key,
                aad: scope.as_bytes(),
            },
        )
        .map_err(|_| anyhow!("could not wrap the export key"))?;
    let mut wrapped = Vec::with_capacity(1 + nonce.len() + ciphertext.len());
    wrapped.push(WRAP_VERSION);
    wrapped.extend(nonce);
    wrapped.extend(ciphertext);
    Ok(wrapped)
}

/// The data key that `wrap` wrapped. Fails for another user, another export or another master key.
pub(super) fn unwrap(
    master: &[u8; 32],
    user: i64,
    export: &str,
    wrapped: &[u8],
) -> Result<[u8; 32]> {
    ensure!(
        wrapped.len() == 1 + 12 + 32 + TAG && wrapped[0] == WRAP_VERSION,
        "invalid wrapped export key"
    );
    let nonce = <[u8; 12]>::try_from(&wrapped[1..13])?;
    let scope = wrap_scope(user, export);
    let key = wrapping_cipher(master, user, export)?
        .decrypt(
            &Nonce::from(nonce),
            Payload {
                msg: &wrapped[13..],
                aad: scope.as_bytes(),
            },
        )
        .map_err(|_| anyhow!("the export key could not be authenticated"))?;
    key.try_into()
        .map_err(|_| anyhow!("invalid export key length"))
}

fn chunk_nonce(prefix: &[u8; PREFIX], counter: u32, last: bool) -> [u8; 12] {
    let mut nonce = [0; 12];
    nonce[..PREFIX].copy_from_slice(prefix);
    nonce[PREFIX..11].copy_from_slice(&counter.to_be_bytes());
    nonce[11] = u8::from(last);
    nonce
}

fn data_cipher(key: &[u8; 32]) -> io::Result<Aes256Gcm> {
    Aes256Gcm::new_from_slice(key).map_err(|_| io::Error::other("invalid export key"))
}

/// Encrypts what is written to it into `out`. `finish` seals the last chunk: a file without it
/// does not open.
pub(super) struct Sealer<W: Write> {
    out: W,
    cipher: Aes256Gcm,
    header: [u8; HEADER],
    counter: u32,
    buffer: Vec<u8>,
}

impl<W: Write> Sealer<W> {
    pub(super) fn new(mut out: W, key: &[u8; 32]) -> Result<Self> {
        let prefix = secrets::random_bytes::<PREFIX>()?;
        let mut header = [0; HEADER];
        header[..MAGIC.len()].copy_from_slice(MAGIC);
        header[MAGIC.len()..].copy_from_slice(&prefix);
        out.write_all(&header)?;
        Ok(Self {
            out,
            cipher: data_cipher(key)?,
            header,
            counter: 0,
            buffer: Vec::with_capacity(2 * CHUNK),
        })
    }

    fn seal(&mut self, length: usize, last: bool) -> io::Result<()> {
        let prefix: &[u8; PREFIX] = self.header[MAGIC.len()..].try_into().expect("prefix");
        let nonce = chunk_nonce(prefix, self.counter, last);
        let sealed = self
            .cipher
            .encrypt(
                &Nonce::from(nonce),
                Payload {
                    msg: &self.buffer[..length],
                    aad: &self.header,
                },
            )
            .map_err(|_| io::Error::other("could not encrypt the export"))?;
        self.out.write_all(&sealed)?;
        self.buffer.drain(..length);
        self.counter = self
            .counter
            .checked_add(1)
            .ok_or_else(|| io::Error::other("the export is too large"))?;
        Ok(())
    }

    /// Seals what is left as the last chunk, and returns the destination.
    pub(super) fn finish(mut self) -> io::Result<W> {
        self.seal(self.buffer.len(), true)?;
        self.out.flush()?;
        Ok(self.out)
    }
}

impl<W: Write> Write for Sealer<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.buffer.extend_from_slice(buf);
        // A full chunk is sealed once more data follows it: the last chunk is sealed by `finish`.
        while self.buffer.len() > CHUNK {
            self.seal(CHUNK, false)?;
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        self.out.flush()
    }
}

/// The plaintext length of a sealed file of `length` bytes, or None when no sealed file has it.
pub(super) fn plain_length(length: u64) -> Option<u64> {
    let body = length.checked_sub(HEADER as u64)?;
    let chunks = body.div_ceil(SEALED_CHUNK);
    (chunks > 0 && body - (chunks - 1) * SEALED_CHUNK >= TAG as u64)
        .then(|| body - chunks * TAG as u64)
}

/// Reads a sealed file back, a chunk at a time.
pub(super) struct Opener {
    file: tokio::fs::File,
    cipher: Aes256Gcm,
    header: [u8; HEADER],
    counter: u32,
    remaining: u64,
}

impl Opener {
    /// Opens the sealed file `file` of `length` bytes with its data key.
    pub(super) async fn new(
        mut file: tokio::fs::File,
        length: u64,
        key: &[u8; 32],
    ) -> Result<Self> {
        plain_length(length).context("the export file has an invalid length")?;
        let mut header = [0; HEADER];
        file.read_exact(&mut header).await?;
        ensure!(
            header.starts_with(MAGIC),
            "the file is not a Postroom export"
        );
        Ok(Self {
            file,
            cipher: data_cipher(key)?,
            header,
            counter: 0,
            remaining: length - HEADER as u64,
        })
    }

    /// The next chunk's plaintext, or None after the last.
    pub(super) async fn next(&mut self) -> io::Result<Option<Vec<u8>>> {
        if self.remaining == 0 {
            return Ok(None);
        }
        let length = self.remaining.min(SEALED_CHUNK);
        let last = length == self.remaining;
        let mut sealed = vec![0; length as usize];
        self.file.read_exact(&mut sealed).await?;
        let prefix: &[u8; PREFIX] = self.header[MAGIC.len()..].try_into().expect("prefix");
        let plain = self
            .cipher
            .decrypt(
                &Nonce::from(chunk_nonce(prefix, self.counter, last)),
                Payload {
                    msg: &sealed,
                    aad: &self.header,
                },
            )
            .map_err(|_| io::Error::other("the export file could not be authenticated"))?;
        self.remaining -= length;
        self.counter = self.counter.wrapping_add(1);
        Ok(Some(plain))
    }
}
