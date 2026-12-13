//! SMTP authentication for the selected mail account.
use anyhow::Context;
use sqlx::SqlitePool;

use crate::{
    api::ApiError,
    auth::{self, RequestSource},
    db::accounts::{self, Account, Security},
    outbound,
    storage::Store,
};

use super::{bad, smtp};

pub(crate) async fn rate_limit_smtp(
    store: &Store,
    source: RequestSource,
    user: i64,
) -> Result<(), ApiError> {
    auth::rate_limit_for(store, source, &format!("smtp-test:{user}"), 10, 60_000).await
}

pub(super) struct Saved {
    pub generation: i64,
    account: Account,
}

impl Saved {
    pub(super) fn credentials(
        &self,
        store: &Store,
        user: i64,
        account: i64,
    ) -> anyhow::Result<smtp::Credentials> {
        anyhow::ensure!(account == self.account.id, "SMTP account changed");
        let password = accounts::open_smtp_secret(store, user, &self.account)?;
        Ok(smtp::Credentials {
            host: self
                .account
                .smtp_host
                .clone()
                .context("missing SMTP host")?,
            port: self.account.smtp_port.context("missing SMTP port")?,
            security: security(
                self.account
                    .smtp_security
                    .context("missing SMTP security")?,
            )
            .to_owned(),
            username: self
                .account
                .smtp_username
                .clone()
                .context("missing SMTP username")?,
            password: String::from_utf8(password)?,
        })
    }
}

pub(super) async fn saved(db: &SqlitePool, account: i64) -> anyhow::Result<Option<Saved>> {
    Ok(accounts::get(&mut *db.acquire().await?, account)
        .await?
        .filter(|a| a.kind == accounts::Kind::Mail && a.smtp_secret.is_some())
        .map(|account| Saved {
            generation: account.generation,
            account,
        }))
}

fn security(mode: Security) -> &'static str {
    match mode {
        Security::Tls => "tls",
        Security::Starttls => "starttls",
    }
}

pub(crate) fn smtp_host(host: &str) -> Result<String, ApiError> {
    let host = host.trim().trim_end_matches('.');
    let host = host
        .strip_prefix('[')
        .and_then(|host| host.strip_suffix(']'))
        .unwrap_or(host);
    let host = if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        ip.to_string()
    } else {
        match url::Host::parse(host) {
            Ok(url::Host::Domain(host)) => host.to_ascii_lowercase(),
            Ok(url::Host::Ipv4(ip)) => ip.to_string(),
            _ => {
                return Err(bad(
                    "Enter an SMTP hostname without a port, path or credentials.",
                ));
            }
        }
    };
    outbound::check_host(&host).map_err(|_| bad("The SMTP host is invalid or disallowed."))?;
    Ok(host)
}

pub(crate) async fn verify_login(
    host: &str,
    port: u16,
    mode: Security,
    username: &str,
    password: &str,
) -> Result<(), ApiError> {
    if port == 0
        || username.trim().is_empty()
        || username.len() > 512
        || username.chars().any(char::is_control)
        || password.is_empty()
        || password.len() > 512
        || password.chars().any(char::is_control)
    {
        return Err(bad("Enter a valid SMTP port, username and password."));
    }
    let credentials = smtp::Credentials {
        host: smtp_host(host)?,
        port,
        security: security(mode).into(),
        username: username.into(),
        password: password.into(),
    };
    smtp::verify(&credentials)
        .await
        .map_err(|_| bad("Could not verify the SMTP server or credentials."))
}
