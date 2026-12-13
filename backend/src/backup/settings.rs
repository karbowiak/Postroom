//! The settings of scheduled backups, read from the environment: where archives go, how often a
//! backup runs, how many archives each destination keeps, and whom the archives are encrypted to.
//! Backups run only when at least one destination is set. Every process that serves, works or
//! schedules reads the same settings, and refuses to start when they are invalid.

use std::{
    fmt,
    io::ErrorKind,
    path::{Path, PathBuf},
    sync::Arc,
};

use anyhow::{Context, Result, anyhow, bail, ensure};
use url::{Host, Url};

pub(crate) const DEFAULT_INTERVAL_HOURS: u32 = 24;
pub(crate) const DEFAULT_KEEP: u32 = 7;
const DEFAULT_REGION: &str = "us-east-1";

const BAD_URL: &str = "POSTROOM_BACKUP_S3_URL must look like s3://bucket/prefix.";
const BAD_ENDPOINT: &str =
    "POSTROOM_BACKUP_S3_ENDPOINT must be an HTTPS origin, such as https://s3.example.com.";
const BAD_RECIPIENT: &str =
    "POSTROOM_BACKUP_AGE_RECIPIENT must list age public keys, such as age1…, separated by commas.";

pub(crate) struct Settings {
    /// `POSTROOM_BACKUP_DIR`, resolved: a directory outside the data directory.
    pub local: Option<PathBuf>,
    pub s3: Option<S3>,
    pub recipients: Recipients,
    pub interval_hours: u32,
    pub keep: u32,
}

/// The age recipients that archives are encrypted to. Empty: archives are not encrypted.
#[derive(Clone, Default)]
pub(crate) struct Recipients {
    keys: Vec<Arc<dyn age::Recipient + Send + Sync>>,
    /// Each key as the operator wrote it, `age1…`: public, so the status and manifest show it.
    pub names: Vec<String>,
}

/// An S3-compatible bucket. The credentials never leave this value: it prints without them.
pub(crate) struct S3 {
    pub bucket: String,
    /// The archives' folder in the bucket: empty, or segments without leading or trailing `/`.
    pub prefix: String,
    /// `POSTROOM_BACKUP_S3_ENDPOINT`: another S3-compatible service than AWS, such as MinIO or R2.
    pub endpoint: Option<Url>,
    pub region: String,
    pub(super) access_key_id: String,
    pub(super) secret_access_key: String,
    pub(super) session_token: Option<String>,
}

impl fmt::Debug for S3 {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("S3")
            .field("bucket", &self.bucket)
            .field("prefix", &self.prefix)
            .field("endpoint", &self.endpoint.as_ref().map(Url::as_str))
            .field("region", &self.region)
            .finish_non_exhaustive()
    }
}

impl S3 {
    /// Where archives go, for people: `s3://bucket/prefix`, and the endpoint's host when one is
    /// set. Never a credential.
    pub(crate) fn location(&self) -> String {
        let mut location = format!("s3://{}", self.bucket);
        if !self.prefix.is_empty() {
            location.push('/');
            location.push_str(&self.prefix);
        }
        if let Some(endpoint) = &self.endpoint {
            location.push_str(" at ");
            location.push_str(endpoint.host_str().unwrap_or_default());
            if let Some(port) = endpoint.port() {
                location.push_str(&format!(":{port}"));
            }
        }
        location
    }

    /// Whether the endpoint is plain HTTP on a loopback address, which only tests use.
    pub(super) fn loopback_http(&self) -> bool {
        self.endpoint
            .as_ref()
            .is_some_and(|endpoint| endpoint.scheme() == "http" && loopback(endpoint))
    }
}

impl Recipients {
    pub(crate) fn is_empty(&self) -> bool {
        self.keys.is_empty()
    }

    pub(super) fn keys(&self) -> impl Iterator<Item = &dyn age::Recipient> {
        self.keys
            .iter()
            .map(|key| key.as_ref() as &dyn age::Recipient)
    }
}

impl Settings {
    pub(crate) fn from_env(root: &Path) -> Result<Self> {
        Self::parse(root, |name| {
            std::env::var(name)
                .ok()
                .filter(|value| !value.trim().is_empty())
        })
    }

    /// Whether backups run: a local directory or a bucket is set.
    pub(crate) fn configured(&self) -> bool {
        self.local.is_some() || self.s3.is_some()
    }

    fn parse(root: &Path, var: impl Fn(&str) -> Option<String>) -> Result<Self> {
        let local = var("POSTROOM_BACKUP_DIR")
            .map(|dir| local_directory(root, Path::new(dir.trim())))
            .transpose()?;
        let s3 = match var("POSTROOM_BACKUP_S3_URL") {
            Some(url) => Some(S3::parse(&url, &var)?),
            None => {
                ensure!(
                    var("POSTROOM_BACKUP_S3_ENDPOINT").is_none()
                        && var("POSTROOM_BACKUP_S3_REGION").is_none(),
                    "POSTROOM_BACKUP_S3_ENDPOINT and POSTROOM_BACKUP_S3_REGION need POSTROOM_BACKUP_S3_URL."
                );
                None
            }
        };
        let recipients = var("POSTROOM_BACKUP_AGE_RECIPIENT")
            .map(|list| parse_recipients(&list))
            .transpose()?
            .unwrap_or_default();
        Ok(Self {
            local,
            s3,
            recipients,
            interval_hours: number(
                var("POSTROOM_BACKUP_INTERVAL_HOURS"),
                DEFAULT_INTERVAL_HOURS,
                8760,
                "POSTROOM_BACKUP_INTERVAL_HOURS must be a whole number of hours from 1 to 8760.",
            )?,
            keep: number(
                var("POSTROOM_BACKUP_KEEP"),
                DEFAULT_KEEP,
                1000,
                "POSTROOM_BACKUP_KEEP must be a whole number from 1 to 1000.",
            )?,
        })
    }
}

fn number(value: Option<String>, default: u32, max: u32, message: &'static str) -> Result<u32> {
    match value {
        None => Ok(default),
        Some(value) => value
            .trim()
            .parse::<u32>()
            .ok()
            .filter(|number| (1..=max).contains(number))
            .ok_or_else(|| anyhow!(message)),
    }
}

/// The local destination, resolved through symbolic links: outside the data directory `root`,
/// which must not be inside it either. It need not exist yet; the first backup makes it.
fn local_directory(root: &Path, dir: &Path) -> Result<PathBuf> {
    ensure!(
        dir.is_absolute(),
        "POSTROOM_BACKUP_DIR must be an absolute path."
    );
    let root = root.canonicalize().context("Open the data directory")?;
    let dir = resolve(dir)?;
    ensure!(
        !dir.starts_with(&root) && !root.starts_with(&dir),
        "POSTROOM_BACKUP_DIR must be outside the data directory."
    );
    Ok(dir)
}

/// `path` with its existing ancestors resolved, and the rest, which does not exist yet, kept.
fn resolve(path: &Path) -> Result<PathBuf> {
    let mut missing = Vec::new();
    let mut existing = path;
    loop {
        match existing.canonicalize() {
            Ok(found) => {
                return Ok(missing
                    .into_iter()
                    .rev()
                    .fold(found, |path: PathBuf, name| path.join(name)));
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {
                missing.push(
                    existing
                        .file_name()
                        .context("POSTROOM_BACKUP_DIR must name a directory.")?,
                );
                existing = existing
                    .parent()
                    .context("POSTROOM_BACKUP_DIR must name a directory.")?;
            }
            Err(error) => return Err(error).context("Open POSTROOM_BACKUP_DIR"),
        }
    }
}

impl S3 {
    fn parse(raw: &str, var: &impl Fn(&str) -> Option<String>) -> Result<Self> {
        let url = Url::parse(raw.trim()).map_err(|_| anyhow!(BAD_URL))?;
        ensure!(
            url.scheme() == "s3"
                && url.username().is_empty()
                && url.password().is_none()
                && url.port().is_none()
                && url.query().is_none()
                && url.fragment().is_none(),
            BAD_URL
        );
        let bucket = url.host_str().unwrap_or_default().to_owned();
        ensure!(
            valid_bucket(&bucket),
            "POSTROOM_BACKUP_S3_URL names an invalid bucket."
        );
        let prefix = url.path().trim_matches('/').to_owned();
        ensure!(
            prefix.is_empty() || valid_prefix(&prefix),
            "The prefix in POSTROOM_BACKUP_S3_URL may hold letters, digits and - _ . / only."
        );
        let endpoint = var("POSTROOM_BACKUP_S3_ENDPOINT")
            .map(|endpoint| parse_endpoint(&endpoint))
            .transpose()?;
        let region = var("POSTROOM_BACKUP_S3_REGION").map_or_else(
            || DEFAULT_REGION.to_owned(),
            |region| region.trim().to_owned(),
        );
        ensure!(
            region.len() <= 64
                && region
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-'),
            "POSTROOM_BACKUP_S3_REGION must be a region name, such as eu-central-1."
        );
        let (Some(access_key_id), Some(secret_access_key)) =
            (var("AWS_ACCESS_KEY_ID"), var("AWS_SECRET_ACCESS_KEY"))
        else {
            bail!("POSTROOM_BACKUP_S3_URL needs AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY.");
        };
        Ok(Self {
            bucket,
            prefix,
            endpoint,
            region,
            access_key_id: access_key_id.trim().to_owned(),
            secret_access_key: secret_access_key.trim().to_owned(),
            session_token: var("AWS_SESSION_TOKEN").map(|token| token.trim().to_owned()),
        })
    }
}

/// An S3 bucket name: 3 to 63 lowercase letters, digits, dots and hyphens, starting and ending
/// with a letter or digit.
fn valid_bucket(name: &str) -> bool {
    (3..=63).contains(&name.len())
        && name
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || b".-".contains(&byte))
        && name.starts_with(|c: char| c.is_ascii_alphanumeric())
        && name.ends_with(|c: char| c.is_ascii_alphanumeric())
}

fn valid_prefix(prefix: &str) -> bool {
    prefix.len() <= 512
        && prefix.split('/').all(|segment| {
            !segment.is_empty()
                && segment != "."
                && segment != ".."
                && segment
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte))
        })
}

fn parse_endpoint(raw: &str) -> Result<Url> {
    let url = Url::parse(raw.trim()).map_err(|_| anyhow!(BAD_ENDPOINT))?;
    ensure!(
        url.host().is_some()
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none()
            && matches!(url.path(), "" | "/"),
        BAD_ENDPOINT
    );
    match url.scheme() {
        "https" => Ok(url),
        "http" if loopback(&url) => Ok(url),
        "http" => {
            bail!("POSTROOM_BACKUP_S3_ENDPOINT must use HTTPS, except on a loopback address.")
        }
        _ => bail!(BAD_ENDPOINT),
    }
}

fn loopback(url: &Url) -> bool {
    match url.host() {
        Some(Host::Ipv4(ip)) => ip.is_loopback(),
        Some(Host::Ipv6(ip)) => ip.is_loopback(),
        Some(Host::Domain(name)) => name.eq_ignore_ascii_case("localhost"),
        None => false,
    }
}

/// Parses the comma-separated recipients: classic X25519 keys (`age1…`), which `age-keygen`
/// makes, or post-quantum ones (`age1pq1…`). One archive takes one kind: age refuses to mix them.
fn parse_recipients(list: &str) -> Result<Recipients> {
    let mut recipients = Recipients::default();
    for name in list
        .split(',')
        .map(str::trim)
        .filter(|name| !name.is_empty())
    {
        let key: Arc<dyn age::Recipient + Send + Sync> = if name.starts_with("age1pq1") {
            Arc::new(
                name.parse::<age::pq::Recipient>()
                    .map_err(|_| anyhow!(BAD_RECIPIENT))?,
            )
        } else {
            classic(name)?
        };
        recipients.keys.push(key);
        recipients.names.push(name.to_owned());
    }
    ensure!(!recipients.keys.is_empty(), BAD_RECIPIENT);
    age::Encryptor::with_recipients(recipients.keys()).map_err(|_| {
        anyhow!("POSTROOM_BACKUP_AGE_RECIPIENT cannot mix post-quantum and classic age keys.")
    })?;
    Ok(recipients)
}

/// age 0.13 marks classic X25519 recipients as deprecated for new keys, in favor of post-quantum
/// ones. `age-keygen` still makes X25519 keys by default, so Postroom accepts them.
#[allow(deprecated)]
fn classic(name: &str) -> Result<Arc<dyn age::Recipient + Send + Sync>> {
    Ok(Arc::new(
        name.parse::<age::x25519::Recipient>()
            .map_err(|_| anyhow!(BAD_RECIPIENT))?,
    ))
}

#[cfg(test)]
impl Settings {
    /// Backups to the local directory `local`, encrypted to `recipients` when given.
    pub(crate) fn for_tests(local: PathBuf, recipients: Option<&str>) -> Self {
        Self {
            local: Some(local),
            s3: None,
            recipients: recipients
                .map(|list| parse_recipients(list).unwrap())
                .unwrap_or_default(),
            interval_hours: DEFAULT_INTERVAL_HOURS,
            keep: DEFAULT_KEEP,
        }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;

    fn parse(root: &Path, values: &[(&str, &str)]) -> Result<Settings> {
        let values: HashMap<String, String> = values
            .iter()
            .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
            .collect();
        Settings::parse(root, |name| values.get(name).cloned())
    }

    fn error(root: &Path, values: &[(&str, &str)]) -> String {
        parse(root, values).err().map(|e| e.to_string()).unwrap()
    }

    #[test]
    fn no_destination_turns_backups_off() -> Result<()> {
        let scratch = tempfile::tempdir()?;
        let settings = parse(scratch.path(), &[])?;
        assert!(!settings.configured());
        assert!(settings.recipients.is_empty());
        assert_eq!((settings.interval_hours, settings.keep), (24, 7));
        Ok(())
    }

    #[test]
    fn a_local_directory_must_be_outside_the_data_directory() -> Result<()> {
        let scratch = tempfile::tempdir()?;
        let data = scratch.path().join("data");
        std::fs::create_dir(&data)?;
        let inside = data.join("backups");
        assert!(
            error(&data, &[("POSTROOM_BACKUP_DIR", inside.to_str().unwrap())])
                .contains("outside the data directory")
        );
        assert!(
            error(
                &data,
                &[("POSTROOM_BACKUP_DIR", scratch.path().to_str().unwrap())]
            )
            .contains("outside the data directory")
        );
        assert!(error(&data, &[("POSTROOM_BACKUP_DIR", "relative")]).contains("absolute"));
        let outside = scratch.path().join("backups/nightly");
        let settings = parse(&data, &[("POSTROOM_BACKUP_DIR", outside.to_str().unwrap())])?;
        assert_eq!(
            settings.local.unwrap(),
            scratch.path().canonicalize()?.join("backups/nightly")
        );
        #[cfg(unix)]
        {
            let alias = scratch.path().join("alias");
            std::os::unix::fs::symlink(&data, &alias)?;
            let through = alias.join("backups");
            assert!(
                error(&data, &[("POSTROOM_BACKUP_DIR", through.to_str().unwrap())])
                    .contains("outside the data directory")
            );
        }
        Ok(())
    }

    #[test]
    fn s3_needs_a_bucket_credentials_and_https() -> Result<()> {
        let scratch = tempfile::tempdir()?;
        let root = scratch.path();
        let keys = [
            ("AWS_ACCESS_KEY_ID", "SYNTHETICKEYID"),
            ("AWS_SECRET_ACCESS_KEY", "synthetic-secret"),
        ];
        let with = |extra: &[(&'static str, &'static str)]| {
            let mut values = keys.to_vec();
            values.extend_from_slice(extra);
            values
        };
        let settings = parse(
            root,
            &with(&[(
                "POSTROOM_BACKUP_S3_URL",
                "s3://postroom-backups/nightly/server-1/",
            )]),
        )?;
        let s3 = settings.s3.as_ref().unwrap();
        assert_eq!(
            (s3.bucket.as_str(), s3.prefix.as_str(), s3.region.as_str()),
            ("postroom-backups", "nightly/server-1", "us-east-1")
        );
        assert_eq!(s3.location(), "s3://postroom-backups/nightly/server-1");
        let printed = format!("{s3:?}");
        assert!(!printed.contains("synthetic-secret") && !printed.contains("SYNTHETICKEYID"));

        assert!(
            error(root, &[("POSTROOM_BACKUP_S3_URL", "s3://postroom-backups")])
                .contains("AWS_ACCESS_KEY_ID")
        );
        for url in [
            "https://postroom-backups/x",
            "s3://UPPER/x",
            "s3://ab",
            "s3://bucket/a b",
            "s3://bucket/a//b",
            "s3://bucket/x?y",
        ] {
            assert!(
                parse(root, &with(&[("POSTROOM_BACKUP_S3_URL", url)])).is_err(),
                "{url}"
            );
        }
        let url = ("POSTROOM_BACKUP_S3_URL", "s3://postroom-backups");
        for (endpoint, ok) in [
            ("https://s3.example.test", true),
            ("http://127.0.0.1:9000", true),
            ("http://[::1]:9000", true),
            ("http://localhost:9000", true),
            ("http://s3.example.test", false),
            ("http://10.0.0.5:9000", false),
            ("ftp://s3.example.test", false),
            ("https://user:pass@s3.example.test", false),
            ("https://s3.example.test/path", false),
        ] {
            let result = parse(
                root,
                &with(&[url, ("POSTROOM_BACKUP_S3_ENDPOINT", endpoint)]),
            );
            assert_eq!(result.is_ok(), ok, "{endpoint}");
        }
        let settings = parse(
            root,
            &with(&[
                url,
                ("POSTROOM_BACKUP_S3_ENDPOINT", "http://127.0.0.1:9000"),
            ]),
        )?;
        let s3 = settings.s3.unwrap();
        assert!(s3.loopback_http());
        assert_eq!(s3.location(), "s3://postroom-backups at 127.0.0.1:9000");
        assert!(
            error(
                root,
                &[("POSTROOM_BACKUP_S3_ENDPOINT", "https://s3.example.test")]
            )
            .contains("need POSTROOM_BACKUP_S3_URL")
        );
        Ok(())
    }

    #[test]
    #[allow(deprecated)]
    fn recipients_are_age_public_keys_of_one_kind() -> Result<()> {
        let scratch = tempfile::tempdir()?;
        let root = scratch.path();
        let classic = age::x25519::Identity::generate().to_public().to_string();
        let other = age::x25519::Identity::generate().to_public().to_string();
        let both = format!("{classic}, {other}");
        let settings = parse(root, &[("POSTROOM_BACKUP_AGE_RECIPIENT", &both)])?;
        assert_eq!(settings.recipients.names, [classic.clone(), other]);
        let quantum = age::pq::Identity::generate().to_public().to_string();
        assert!(quantum.starts_with("age1pq1"));
        parse(root, &[("POSTROOM_BACKUP_AGE_RECIPIENT", &quantum)])?;
        let mixed = format!("{classic},{quantum}");
        assert!(error(root, &[("POSTROOM_BACKUP_AGE_RECIPIENT", &mixed)]).contains("cannot mix"));
        assert!(
            error(
                root,
                &[("POSTROOM_BACKUP_AGE_RECIPIENT", "AGE-SECRET-KEY-1XYZ")]
            )
            .contains("age public keys")
        );
        for (name, value) in [
            ("POSTROOM_BACKUP_INTERVAL_HOURS", "0"),
            ("POSTROOM_BACKUP_INTERVAL_HOURS", "1.5"),
            ("POSTROOM_BACKUP_KEEP", "0"),
            ("POSTROOM_BACKUP_KEEP", "1001"),
        ] {
            assert!(parse(root, &[(name, value)]).is_err(), "{name}={value}");
        }
        let settings = parse(
            root,
            &[
                ("POSTROOM_BACKUP_INTERVAL_HOURS", "6"),
                ("POSTROOM_BACKUP_KEEP", "30"),
            ],
        )?;
        assert_eq!((settings.interval_hours, settings.keep), (6, 30));
        Ok(())
    }
}
