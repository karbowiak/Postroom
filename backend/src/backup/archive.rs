//! The backup archive: a tar stream of the backup tree, `manifest.json` first, then
//! `server.sqlite` and each `users/<id>/postroom.sqlite`. With age recipients the whole stream is
//! age-encrypted to them. Reading an archive unpacks only those paths, each once and as a regular
//! file, into private staging: no links, devices, absolute paths or `..`.

use std::{
    fs::File,
    io::{self, BufRead, BufReader, BufWriter, Read, Write},
    path::Path,
};

use anyhow::{Context, Result, anyhow, bail, ensure};
use data_encoding::HEXLOWER;
use sha2::{Digest, Sha256};

use super::{MANIFEST, SERVER, mailbox_id, open_regular, private_file, settings::Recipients};
use crate::storage;

/// The start of every age file.
const AGE_MAGIC: &[u8] = b"age-encryption.org/";
/// The largest manifest a restore reads: about 100 bytes per user database.
const MANIFEST_LIMIT: u64 = 16 * 1024 * 1024;
const DAMAGED: &str = "The archive is damaged or incomplete.";
const UNEXPECTED: &str = "The archive contains an unexpected entry.";
const WRITE: &str = "Write the backup archive";

/// What an archive is on disk: its size in bytes and its SHA-256, in lowercase hexadecimal.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Written {
    pub size: u64,
    pub sha256: String,
}

/// Counts and hashes the bytes on their way to `inner`.
struct Hashing<W> {
    inner: W,
    hash: Sha256,
    size: u64,
}

impl<W: Write> Write for Hashing<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let written = self.inner.write(buf)?;
        self.hash.update(&buf[..written]);
        self.size += written as u64;
        Ok(written)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

/// Writes `files` of the tree at `root` as a tar stream into `output`, in their order, each a
/// regular file with mode 0600 dated `mtime` (Unix seconds). With `recipients`, the stream is
/// age-encrypted to them. Flushes and syncs `output`.
pub(crate) fn write(
    root: &Path,
    files: &[String],
    mtime: u64,
    recipients: &Recipients,
    output: File,
) -> Result<Written> {
    let mut hashing = Hashing {
        inner: BufWriter::with_capacity(1024 * 1024, output),
        hash: Sha256::new(),
        size: 0,
    };
    if recipients.is_empty() {
        append(root, files, mtime, &mut hashing)?;
    } else {
        let encryptor = age::Encryptor::with_recipients(recipients.keys())
            .map_err(|_| anyhow!("Could not encrypt the backup archive."))?;
        let mut stream = encryptor.wrap_output(&mut hashing).context(WRITE)?;
        append(root, files, mtime, &mut stream)?;
        stream.finish().context(WRITE)?;
    }
    let Hashing { inner, hash, size } = hashing;
    let file = inner
        .into_inner()
        .map_err(io::IntoInnerError::into_error)
        .context(WRITE)?;
    file.sync_all().context(WRITE)?;
    Ok(Written {
        size,
        sha256: HEXLOWER.encode(&hash.finalize()),
    })
}

fn append(root: &Path, files: &[String], mtime: u64, output: impl Write) -> Result<()> {
    let mut builder = tar::Builder::new(output);
    for path in files {
        let file = open_regular(&root.join(path))?;
        let mut header = tar::Header::new_ustar();
        header.set_entry_type(tar::EntryType::Regular);
        header.set_size(file.metadata()?.len());
        header.set_mode(0o600);
        header.set_mtime(mtime);
        builder
            .append_data(&mut header, path, file)
            .context(WRITE)?;
    }
    // Writes the two empty blocks that end a tar stream.
    builder.into_inner().context(WRITE)?;
    Ok(())
}

/// The size and SHA-256 of the file at `path`, read back from the disk.
pub(crate) fn digest(path: &Path) -> Result<Written> {
    let mut file = open_regular(path)?;
    let mut hashing = Hashing {
        inner: io::sink(),
        hash: Sha256::new(),
        size: 0,
    };
    io::copy(&mut file, &mut hashing).context("Read the backup archive back")?;
    Ok(Written {
        size: hashing.size,
        sha256: HEXLOWER.encode(&hashing.hash.finalize()),
    })
}

/// Unpacks the archive at `path` into the empty private directory `stage`. An encrypted archive
/// needs the age identity file `identity`. The archive is read to its end, so age checks its last
/// chunk: a truncated or altered archive fails here or in the checks that follow.
pub(crate) fn unpack(path: &Path, identity: Option<&Path>, stage: &Path) -> Result<()> {
    let mut input = BufReader::new(open_regular(path).context("Open the backup archive")?);
    let encrypted = input
        .fill_buf()
        .context("Read the backup archive")?
        .starts_with(AGE_MAGIC);
    let reader: Box<dyn Read> = if encrypted {
        let identity = identity
            .context("The archive is encrypted. Give its age identity file with --identity.")?;
        Box::new(decrypt(input, identity)?)
    } else {
        Box::new(input)
    };
    let mut archive = tar::Archive::new(reader);
    for entry in archive.entries().context(DAMAGED)? {
        let mut entry = entry.context(DAMAGED)?;
        let kind = entry.header().entry_type();
        let name =
            String::from_utf8(entry.path_bytes().into_owned()).map_err(|_| anyhow!(UNEXPECTED))?;
        if kind.is_dir() {
            let name = name.trim_end_matches('/');
            ensure!(name == "users" || user_directory(name), UNEXPECTED);
            storage::private_dir(&stage.join(name))?;
            continue;
        }
        ensure!(
            kind.is_file() && (name == MANIFEST || name == SERVER || mailbox_id(&name).is_some()),
            UNEXPECTED
        );
        let size = entry.size();
        ensure!(
            name != MANIFEST || size <= MANIFEST_LIMIT,
            "The backup manifest is invalid."
        );
        let target = stage.join(&name);
        if let Some(parent) = target.parent() {
            storage::private_dir(parent)?;
        }
        let mut file = match private_file(&target) {
            Ok(file) => file,
            Err(error)
                if error
                    .downcast_ref::<io::Error>()
                    .is_some_and(|error| error.kind() == io::ErrorKind::AlreadyExists) =>
            {
                bail!("The archive contains a file twice.")
            }
            Err(error) => return Err(error),
        };
        let copied = io::copy(&mut entry, &mut file).context(DAMAGED)?;
        ensure!(copied == size, DAMAGED);
    }
    let mut rest = archive.into_inner();
    io::copy(&mut rest, &mut io::sink()).context(DAMAGED)?;
    Ok(())
}

/// `users/<id>`, for a user ID as backups write it.
fn user_directory(name: &str) -> bool {
    name.strip_prefix("users/")
        .and_then(|id| id.parse::<i64>().ok())
        .is_some_and(|id| id > 0 && name == format!("users/{id}"))
}

fn decrypt(input: BufReader<File>, identity: &Path) -> Result<impl Read> {
    // An identity file can be a mounted secret, which is often a symbolic link.
    let identities = File::open(identity)
        .map(BufReader::new)
        .and_then(age::IdentityFile::from_buffer)
        .map_err(|_| anyhow!("The age identity file could not be read."))?
        .into_identities()
        .map_err(|_| anyhow!("The age identity file could not be read."))?;
    let decryptor = age::Decryptor::new_buffered(input)
        .map_err(|_| anyhow!("The archive is not a valid age file."))?;
    decryptor
        .decrypt(
            identities
                .iter()
                .map(|identity| identity.as_ref() as &dyn age::Identity),
        )
        .map_err(|error| match error {
            age::DecryptError::NoMatchingKeys => {
                anyhow!("This age identity does not open the archive.")
            }
            _ => anyhow!("The archive could not be decrypted."),
        })
}
