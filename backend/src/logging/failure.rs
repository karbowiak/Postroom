//! A failure's category for the log: what failed and what kind of cause it had, built only from
//! fixed text in Postroom's code, error types and numbers. An error's own text never enters it,
//! because that text can quote what a provider, a database trigger or a parser read: mail,
//! addresses, account details or credentials.

use std::{any::Any, borrow::Cow, error::Error, fmt, io};

/// An error shown as fixed text, such as "IMAP server rejected the login". Users and job histories
/// read only that text. A log names it wherever it sits in an error chain, with the category of the
/// error it replaced; an `anyhow!` literal counts only as the outermost message.
#[derive(Clone, Debug)]
pub(crate) struct Fixed {
    message: &'static str,
    replaced: Option<Failure>,
}

impl Fixed {
    pub(crate) const fn new(message: &'static str) -> Self {
        Self {
            message,
            replaced: None,
        }
    }

    /// `message` in place of `error`, whose text can quote a provider.
    pub(crate) fn replacing(message: &'static str, error: &(dyn Error + 'static)) -> Self {
        Self {
            message,
            replaced: Some(Failure::of_error(error)),
        }
    }
}

impl fmt::Display for Fixed {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str(self.message)
    }
}

impl Error for Fixed {}

/// A provider's answer with a status other than the one expected: "`request` returned HTTP
/// `status`".
#[derive(Clone, Copy, Debug)]
pub(crate) struct ProviderStatus {
    pub request: &'static str,
    pub status: u16,
}

impl fmt::Display for ProviderStatus {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(out, "{} returned HTTP {}", self.request, self.status)
    }
}

impl Error for ProviderStatus {}

/// A failure, described for the log.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Failure {
    /// The outermost fixed message in Postroom's code, such as "IMAP connection or login failed":
    /// an `anyhow!`, `bail!`, `ensure!` or `context` with a string literal.
    step: Option<&'static str>,
    /// The causes whose types are known, such as "connection refused" or
    /// "AI provider returned HTTP 503".
    cause: Option<Cow<'static, str>>,
}

impl fmt::Display for Failure {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match (self.step, &self.cause) {
            (Some(step), Some(cause)) => write!(out, "{step}: {cause}"),
            (Some(step), None) => out.write_str(step),
            (None, Some(cause)) => out.write_str(cause),
            (None, None) => out.write_str("unrecognized error"),
        }
    }
}

impl Failure {
    /// The category of an `anyhow` error.
    pub(crate) fn of(error: &anyhow::Error) -> Self {
        Self {
            step: error.downcast_ref::<&'static str>().copied(),
            cause: known(error.chain()),
        }
    }

    /// The category of a standard error and its sources.
    pub(crate) fn of_error(error: &(dyn Error + 'static)) -> Self {
        Self {
            step: None,
            cause: known(std::iter::successors(Some(error), |&link| link.source())),
        }
    }

    /// The category of any error value: an `anyhow` error, a fixed message, a known error type,
    /// or else only the name of its type.
    pub(crate) fn of_value<T: Any>(value: &T) -> Self {
        let any: &dyn Any = value;
        if let Some(error) = any.downcast_ref::<anyhow::Error>() {
            return Self::of(error);
        }
        if let Some(step) = any.downcast_ref::<&'static str>() {
            return Self {
                step: Some(step),
                cause: None,
            };
        }
        macro_rules! known {
            ($($error:ty),* $(,)?) => {
                $(if let Some(error) = any.downcast_ref::<$error>() {
                    return Self::of_error(error);
                })*
            };
        }
        known!(
            sqlx::Error,
            io::Error,
            reqwest::Error,
            serde_json::Error,
            riverqueue::Error,
            async_imap::error::Error,
            rustls::Error,
            tokio::task::JoinError,
            tokio::time::error::Elapsed,
        );
        Self {
            step: None,
            cause: Some(Cow::Owned(format!(
                "unrecognized {}",
                std::any::type_name::<T>()
            ))),
        }
    }
}

/// The links of `chain` whose type is known, outermost first, as "HTTP connection failed:
/// connection refused".
fn known<'a>(chain: impl Iterator<Item = &'a (dyn Error + 'static)>) -> Option<Cow<'static, str>> {
    let mut parts: Vec<Cow<'static, str>> = Vec::new();
    for part in chain.filter_map(cause) {
        // An error that wraps an I/O error can describe it the same way.
        if parts.last() != Some(&part) {
            parts.push(part);
        }
    }
    match parts.len() {
        0 => None,
        1 => parts.pop(),
        _ => Some(Cow::Owned(parts.join(": "))),
    }
}

/// What one link of an error chain is, when its type is known.
fn cause(link: &(dyn Error + 'static)) -> Option<Cow<'static, str>> {
    use Cow::{Borrowed, Owned};
    if let Some(fixed) = link.downcast_ref::<Fixed>() {
        return Some(match &fixed.replaced {
            Some(replaced) if replaced.cause.is_some() => {
                Owned(format!("{}: {replaced}", fixed.message))
            }
            _ => Borrowed(fixed.message),
        });
    }
    if let Some(error) = link.downcast_ref::<ProviderStatus>() {
        return Some(Owned(error.to_string()));
    }
    if let Some(error) = link.downcast_ref::<crate::search_ai::AiHttpStatus>() {
        return Some(Owned(match error.status {
            400..=499 => format!("AI provider rejected the request: HTTP {}", error.status),
            status => format!("AI provider returned HTTP {status}"),
        }));
    }
    if let Some(error) = link.downcast_ref::<crate::dav::ObjectHttpStatus>() {
        return Some(Owned(format!(
            "DAV provider returned HTTP {}",
            error.0.as_u16()
        )));
    }
    if link
        .downcast_ref::<crate::imap::transport::CommandRejected>()
        .is_some()
    {
        return Some(Borrowed("IMAP server rejected a command"));
    }
    if let Some(error) = link.downcast_ref::<io::Error>() {
        return Some(io_cause(error));
    }
    if let Some(error) = link.downcast_ref::<rustls::Error>() {
        return Some(tls(error));
    }
    if let Some(error) = link.downcast_ref::<reqwest::Error>() {
        return Some(http(error));
    }
    if let Some(error) = link.downcast_ref::<sqlx::Error>() {
        return Some(database(error));
    }
    if let Some(error) = link.downcast_ref::<riverqueue::Error>() {
        return Some(match error {
            riverqueue::Error::Database(error) => database(error),
            _ => Borrowed("job queue error"),
        });
    }
    if let Some(error) = link.downcast_ref::<async_imap::error::Error>() {
        use async_imap::error::Error as Imap;
        return Some(Borrowed(match error {
            // The I/O error is the next link of the chain.
            Imap::Io(_) => "IMAP connection error",
            Imap::No(_) => "IMAP server answered NO",
            Imap::Bad(_) => "IMAP server answered BAD",
            Imap::ConnectionLost => "IMAP connection lost",
            Imap::Parse(_) => "IMAP response could not be parsed",
            Imap::Validate(_) => "invalid IMAP command input",
            Imap::Append => "IMAP server did not store the message",
            _ => "IMAP error",
        }));
    }
    if let Some(error) = link.downcast_ref::<serde_json::Error>() {
        use serde_json::error::Category;
        return Some(Borrowed(match error.classify() {
            Category::Io => "JSON could not be read",
            Category::Syntax => "invalid JSON",
            Category::Data => "JSON has an unexpected shape",
            Category::Eof => "JSON ends early",
        }));
    }
    if link.downcast_ref::<tokio::time::error::Elapsed>().is_some() {
        return Some(Borrowed("timed out"));
    }
    if let Some(error) = link.downcast_ref::<tokio::task::JoinError>() {
        return Some(Borrowed(if error.is_panic() {
            "background task panicked"
        } else {
            "background task was cancelled"
        }));
    }
    let fixed = if link.is::<url::ParseError>() {
        "invalid URL"
    } else if link.is::<std::str::Utf8Error>() || link.is::<std::string::FromUtf8Error>() {
        "invalid UTF-8"
    } else if link.is::<std::num::ParseIntError>() {
        "invalid number"
    } else if link.is::<quick_xml::Error>() {
        "invalid XML"
    } else if link.is::<image::ImageError>() {
        "image could not be decoded"
    } else if link.is::<sequoia_openpgp::Error>() {
        "OpenPGP error"
    } else if link.is::<jiff::Error>() {
        "invalid date or time"
    } else {
        return None;
    };
    Some(Borrowed(fixed))
}

fn io_cause(error: &io::Error) -> Cow<'static, str> {
    use io::ErrorKind as Kind;
    // tokio-rustls reports a failed handshake as an I/O error around rustls' own.
    if let Some(tls_error) = error
        .get_ref()
        .and_then(|inner| inner.downcast_ref::<rustls::Error>())
    {
        return tls(tls_error);
    }
    Cow::Borrowed(match error.kind() {
        Kind::ConnectionRefused => "connection refused",
        Kind::ConnectionReset
        | Kind::ConnectionAborted
        | Kind::BrokenPipe
        | Kind::UnexpectedEof
        | Kind::NotConnected => "connection closed",
        Kind::TimedOut => "timed out",
        Kind::HostUnreachable => "host unreachable",
        Kind::NetworkUnreachable => "network unreachable",
        Kind::AddrNotAvailable | Kind::AddrInUse => "address unavailable",
        Kind::NotFound => "file not found",
        Kind::PermissionDenied => "permission denied",
        Kind::StorageFull => "storage full",
        Kind::InvalidData => "invalid data",
        _ => "I/O error",
    })
}

fn tls(error: &rustls::Error) -> Cow<'static, str> {
    use rustls::{CertificateError as Certificate, Error as Tls};
    Cow::Borrowed(match error {
        Tls::InvalidCertificate(reason) => match reason {
            Certificate::UnknownIssuer => "TLS certificate rejected: unknown issuer",
            Certificate::Expired | Certificate::ExpiredContext { .. } => {
                "TLS certificate rejected: expired"
            }
            Certificate::NotValidYet | Certificate::NotValidYetContext { .. } => {
                "TLS certificate rejected: not valid yet"
            }
            Certificate::NotValidForName | Certificate::NotValidForNameContext { .. } => {
                "TLS certificate rejected: wrong host name"
            }
            Certificate::Revoked => "TLS certificate rejected: revoked",
            _ => "TLS certificate rejected",
        },
        Tls::AlertReceived(_) => "TLS alert from the server",
        Tls::PeerIncompatible(_) => "TLS versions or ciphers do not match",
        Tls::NoCertificatesPresented => "TLS server sent no certificate",
        _ => "TLS error",
    })
}

fn http(error: &reqwest::Error) -> Cow<'static, str> {
    if let Some(status) = error.status() {
        return Cow::Owned(format!("provider returned HTTP {}", status.as_u16()));
    }
    Cow::Borrowed(if error.is_timeout() {
        "timed out"
    } else if error.is_connect() {
        "HTTP connection failed"
    } else if error.is_redirect() {
        "HTTP redirect refused"
    } else if error.is_decode() {
        "HTTP response could not be decoded"
    } else if error.is_body() {
        "HTTP body could not be read"
    } else if error.is_builder() {
        "HTTP request could not be built"
    } else {
        "HTTP request failed"
    })
}

fn database(error: &sqlx::Error) -> Cow<'static, str> {
    use sqlx::{Error as Sql, error::ErrorKind};
    match error {
        // SQLite's message can quote a trigger's text or a value; its code cannot.
        Sql::Database(database) => {
            let kind = match database.kind() {
                ErrorKind::UniqueViolation => "unique constraint failed",
                ErrorKind::ForeignKeyViolation => "foreign key constraint failed",
                ErrorKind::NotNullViolation => "not-null constraint failed",
                ErrorKind::CheckViolation => "check constraint failed",
                _ => "database error",
            };
            match database
                .code()
                .filter(|code| code.bytes().all(|b| b.is_ascii_digit()))
            {
                Some(code) => Cow::Owned(format!("{kind} (SQLite code {code})")),
                None => Cow::Borrowed(kind),
            }
        }
        Sql::RowNotFound => Cow::Borrowed("database row not found"),
        Sql::PoolTimedOut => Cow::Borrowed("database pool timed out"),
        Sql::PoolClosed => Cow::Borrowed("database closed"),
        Sql::WorkerCrashed => Cow::Borrowed("database worker stopped"),
        Sql::ColumnDecode { .. } | Sql::Decode(_) => {
            Cow::Borrowed("database value could not be decoded")
        }
        Sql::Encode(_) => Cow::Borrowed("database value could not be encoded"),
        Sql::Configuration(_) => Cow::Borrowed("database configuration error"),
        Sql::Migrate(_) => Cow::Borrowed("database migration failed"),
        Sql::BeginFailed | Sql::InvalidSavePointStatement => {
            Cow::Borrowed("database transaction error")
        }
        // The I/O error is the next link of the chain, and describes itself.
        Sql::Io(_) => Cow::Borrowed("database I/O error"),
        _ => Cow::Borrowed("database error"),
    }
}

#[cfg(test)]
mod tests {
    use anyhow::{Context, anyhow};

    use super::*;

    const SECRET: &str = "synthetic-secret-7d1f";

    fn describe(error: &anyhow::Error) -> String {
        let text = Failure::of(error).to_string();
        assert!(!text.contains(SECRET), "{text}");
        text
    }

    #[test]
    fn fixed_messages_name_the_step_and_formatted_ones_do_not() {
        assert_eq!(
            describe(&anyhow!("IMAP server rejected the login")),
            "IMAP server rejected the login"
        );
        assert_eq!(
            describe(&anyhow!("provider said {SECRET}")),
            "unrecognized error"
        );
        let refused = io::Error::new(io::ErrorKind::ConnectionRefused, SECRET);
        assert_eq!(
            describe(&anyhow::Error::from(refused).context("could not connect to IMAP server")),
            "could not connect to IMAP server: connection refused"
        );
        let nested = Err::<(), _>(anyhow!("provider said {SECRET}"))
            .context("DAV sync failed")
            .context(format!("account {SECRET}"))
            .unwrap_err();
        assert_eq!(describe(&nested), "DAV sync failed");
        let fixed = anyhow::Error::new(Fixed::new("IMAP server rejected the connection"))
            .context("IMAP connection or login failed");
        assert_eq!(
            describe(&fixed),
            "IMAP connection or login failed: IMAP server rejected the connection"
        );
        let refusal = async_imap::error::Error::No(format!("[AUTHENTICATIONFAILED] {SECRET}"));
        let replaced = Fixed::replacing("IMAP server rejected the login", &refusal);
        assert_eq!(replaced.to_string(), "IMAP server rejected the login");
        assert_eq!(
            describe(&anyhow::Error::new(replaced).context("IMAP connection or login failed")),
            "IMAP connection or login failed: IMAP server rejected the login: IMAP server answered NO"
        );
        let status = anyhow::Error::new(ProviderStatus {
            request: "DAV XML request",
            status: 401,
        });
        assert_eq!(describe(&status), "DAV XML request returned HTTP 401");
    }

    #[test]
    fn provider_statuses_keep_the_code_and_drop_the_detail() {
        let rejected: anyhow::Error = crate::search_ai::AiHttpStatus::fixture(401, SECRET).into();
        assert_eq!(
            describe(&rejected),
            "AI provider rejected the request: HTTP 401"
        );
        let failed: anyhow::Error = crate::search_ai::AiHttpStatus::fixture(503, SECRET).into();
        assert_eq!(
            describe(&failed.context("Embedding request failed.")),
            "Embedding request failed.: AI provider returned HTTP 503"
        );
        let imap = async_imap::error::Error::No(format!("[AUTHENTICATIONFAILED] {SECRET}"));
        assert_eq!(
            describe(&anyhow::Error::from(imap)),
            "IMAP server answered NO"
        );
        let json = serde_json::from_str::<u32>(&format!("\"{SECRET}\"")).unwrap_err();
        assert_eq!(
            describe(&anyhow::Error::from(json)),
            "JSON has an unexpected shape"
        );
    }

    #[test]
    fn tls_failures_inside_io_errors_are_named() {
        let tls = io::Error::new(
            io::ErrorKind::InvalidData,
            rustls::Error::InvalidCertificate(rustls::CertificateError::UnknownIssuer),
        );
        assert_eq!(
            describe(&anyhow::Error::from(tls).context("IMAP TLS handshake failed")),
            "IMAP TLS handshake failed: TLS certificate rejected: unknown issuer"
        );
    }

    #[test]
    fn values_of_any_type_are_described_without_their_text() {
        assert_eq!(
            Failure::of_value(&"session rotation is missing its nonce").to_string(),
            "session rotation is missing its nonce"
        );
        assert_eq!(
            Failure::of_value(&SECRET.to_owned()).to_string(),
            "unrecognized alloc::string::String"
        );
        assert_eq!(
            Failure::of_value(&sqlx::Error::RowNotFound).to_string(),
            "database row not found"
        );
        assert_eq!(
            Failure::of_value(&sqlx::Error::Protocol(SECRET.into())).to_string(),
            "database error"
        );
        let denied = io::Error::new(io::ErrorKind::PermissionDenied, SECRET);
        assert_eq!(
            Failure::of_value(&sqlx::Error::Io(denied)).to_string(),
            "database I/O error: permission denied"
        );
    }

    #[tokio::test]
    async fn database_errors_keep_the_code_and_drop_the_message() -> anyhow::Result<()> {
        let db = sqlx::SqlitePool::connect("sqlite::memory:").await?;
        sqlx::raw_sql(
            "CREATE TABLE probe(value);
             CREATE TRIGGER refuse BEFORE INSERT ON probe
             BEGIN SELECT RAISE(ABORT, 'synthetic-secret-7d1f'); END;",
        )
        .execute(&db)
        .await?;
        let error = sqlx::query("INSERT INTO probe VALUES (1)")
            .execute(&db)
            .await
            .unwrap_err();
        assert!(error.to_string().contains(SECRET));
        let described = Failure::of_value(&error).to_string();
        assert!(described.starts_with("database error"), "{described}");
        assert!(!described.contains(SECRET));
        Ok(())
    }
}
