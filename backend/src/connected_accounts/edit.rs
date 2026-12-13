use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sqlx::SqliteConnection;

use super::{
    Account, ApiError, FolderOverrides, Kind, MailEndpoint, RequestSource, Security, Server,
    accounts, dav, imap, outbox,
};
use crate::{auth::validate_email, db::accounts::NewAccount, storage::Store};

/// Settings for a single account. PUT replaces the settings and retains omitted passwords
/// only for the same endpoint and username.
#[derive(Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "lowercase", deny_unknown_fields)]
pub(super) enum AccountInput {
    /// Incoming and optional outgoing mail.
    Mail(Box<MailInput>),
    /// Calendar service.
    Caldav(DavInput),
    /// Address book service.
    Carddav(DavInput),
    /// One installation with a calendar and an address book service.
    Nextcloud(DavInput),
    /// A named group for independently managed accounts.
    Group {
        /// Display name.
        label: String,
    },
}

/// IMAP or SMTP connection over TLS.
#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct Login {
    /// Host without a scheme or port.
    pub host: String,
    /// TCP port.
    pub port: u16,
    /// TLS connection mode.
    pub security: Security,
    /// Provider login name.
    pub username: String,
    /// Required for a new or changed connection.
    #[schemars(extend("writeOnly" = true))]
    pub password: Option<String>,
}

/// Mail settings. Omitting SMTP disables sending from this account.
#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct MailInput {
    /// Display name.
    pub label: String,
    /// Optional provider group.
    pub parent_id: Option<i64>,
    /// Sender address.
    pub email: String,
    /// Incoming server login.
    pub imap: Login,
    /// Outgoing server login.
    pub smtp: Option<Login>,
    /// IMAP paths for special roles. An empty object restores automatic choices.
    pub folders: Option<FolderOverrides>,
    /// Write tags as IMAP keywords. Defaults to false.
    #[serde(default)]
    pub keyword_mirroring: bool,
    /// Poll interval from 60 through 86400 seconds, or null for the default.
    pub sync_interval_seconds: Option<i64>,
}

/// Credentials for a DAV service or a Nextcloud installation.
#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct DavInput {
    /// Display name.
    pub label: String,
    /// Optional provider group.
    pub parent_id: Option<i64>,
    /// DAV collection discovery URL or Nextcloud installation URL.
    pub url: String,
    /// Provider login.
    pub username: String,
    /// Required on creation and for changes to the URL or username.
    #[schemars(extend("writeOnly" = true))]
    pub password: Option<String>,
    /// Poll interval from 60 through 86400 seconds, or null for the default.
    pub sync_interval_seconds: Option<i64>,
}

#[derive(Serialize, Deserialize)]
struct DavLogin {
    username: String,
    password: String,
}

pub(super) struct Prepared {
    pub kind: Kind,
    pub parent_id: Option<i64>,
    pub provider: Option<String>,
    pub children: Vec<Self>,
    label: String,
    mail: Option<MailInput>,
    url: Option<String>,
    username: Option<String>,
    dav_secret: Option<Vec<u8>>,
    interval: Option<i64>,
}

fn label(value: &str) -> Result<String, ApiError> {
    let value = value.trim();
    if value.is_empty() || value.len() > 100 || value.chars().any(char::is_control) {
        return Err(ApiError::bad("Enter a name of up to 100 bytes."));
    }
    Ok(value.to_owned())
}

fn interval(seconds: Option<i64>) -> Result<Option<i64>, ApiError> {
    if seconds.is_some_and(|s| !(60..=86400).contains(&s)) {
        return Err(ApiError::bad(
            "Use a sync interval of 60 through 86400 seconds.",
        ));
    }
    Ok(seconds)
}

impl AccountInput {
    pub(super) async fn prepare(
        self,
        state: &Server,
        user: i64,
        source: RequestSource,
        old: Option<&Account>,
    ) -> Result<Prepared, ApiError> {
        let kind = match self {
            Self::Group { .. } => Kind::Group,
            Self::Mail(_) => Kind::Mail,
            Self::Caldav(_) => Kind::Caldav,
            Self::Carddav(_) => Kind::Carddav,
            Self::Nextcloud(_) => Kind::Nextcloud,
        };
        if old.is_some_and(|a| a.kind != kind) {
            return Err(ApiError::bad("The type of an account cannot change."));
        }
        let mut plan = match self {
            Self::Group { label } => Prepared::group(&label)?,
            Self::Mail(input) => {
                if input
                    .smtp
                    .as_ref()
                    .is_some_and(|login| login.password.is_some())
                {
                    outbox::settings::rate_limit_smtp(&state.store, source, user).await?;
                }
                Prepared::mail(*input, old).await?
            }
            Self::Caldav(input) | Self::Carddav(input) | Self::Nextcloud(input) => {
                Prepared::dav(kind, input, old).await?
            }
        };
        plan.provider = old.and_then(|a| a.provider.clone());
        Ok(plan)
    }
}

impl Login {
    fn unchanged(&self, previous: Option<MailEndpoint>) -> bool {
        previous.is_some_and(|endpoint| {
            self.host == endpoint.host
                && self.port == endpoint.port
                && self.security == endpoint.security
                && self.username == endpoint.username
        })
    }
}

fn imap_security(security: Security) -> String {
    match security {
        Security::Tls => "tls",
        Security::Starttls => "starttls",
    }
    .into()
}

async fn verify_imap(connection: &imap::Connection, password: &str) -> Result<(), ApiError> {
    imap::verify(connection, password)
        .await
        .map_err(|_| ApiError::bad("Could not verify the IMAP login and open Inbox over TLS."))
}

async fn discover(kind: Kind, url: &str, username: &str, password: &str) -> Result<(), ApiError> {
    let protocol = match kind {
        Kind::Caldav => dav::Kind::Caldav,
        Kind::Carddav => dav::Kind::Carddav,
        _ => return Err(ApiError::bad("Expected a DAV service.")),
    };
    dav::discover(protocol, url, username, password).await?;
    Ok(())
}

pub(super) async fn test_saved(
    store: &Store,
    user: i64,
    account: &Account,
) -> Result<(), ApiError> {
    let secret = accounts::open_secret(store, user, account).map_err(ApiError::internal)?;
    if account.kind == Kind::Mail {
        let incoming = MailEndpoint::imap(account)
            .ok_or_else(|| ApiError::conflict("Missing IMAP settings."))?;
        let connection = imap::Connection {
            host: incoming.host,
            port: incoming.port,
            security: imap_security(incoming.security),
            username: incoming.username,
        };
        verify_imap(
            &connection,
            std::str::from_utf8(&secret).map_err(ApiError::internal)?,
        )
        .await?;
        if let Some(smtp) = MailEndpoint::smtp(account) {
            let password =
                accounts::open_smtp_secret(store, user, account).map_err(ApiError::internal)?;
            outbox::settings::verify_login(
                &smtp.host,
                smtp.port,
                smtp.security,
                &smtp.username,
                std::str::from_utf8(&password).map_err(ApiError::internal)?,
            )
            .await?;
        }
    } else {
        let login: DavLogin = serde_json::from_slice(&secret).map_err(ApiError::internal)?;
        let url = account
            .url
            .as_deref()
            .ok_or_else(|| ApiError::conflict("Missing DAV endpoint."))?;
        discover(account.kind, url, &login.username, &login.password).await?;
    }
    Ok(())
}

impl Prepared {
    pub(super) fn group(name: &str) -> Result<Self, ApiError> {
        Ok(Self {
            kind: Kind::Group,
            label: label(name)?,
            provider: None,
            parent_id: None,
            mail: None,
            url: None,
            username: None,
            dav_secret: None,
            interval: None,
            children: vec![],
        })
    }

    pub(super) async fn mail(
        mut input: MailInput,
        old: Option<&Account>,
    ) -> Result<Self, ApiError> {
        let mut plan = Self::group(&input.label)?;
        plan.kind = Kind::Mail;
        plan.parent_id = input.parent_id;
        plan.interval = interval(input.sync_interval_seconds)?;
        input.email = validate_email(&input.email)?.to_owned();
        if input.folders.as_ref().is_some_and(|f| !f.valid()) {
            return Err(ApiError::bad(
                "Choose a different valid path for each special folder.",
            ));
        }
        if let Some(smtp) = &mut input.smtp {
            smtp.host = outbox::settings::smtp_host(&smtp.host)?;
            if smtp.password.is_none() && !smtp.unchanged(old.and_then(MailEndpoint::smtp)) {
                return Err(ApiError::bad("Enter a password for the new SMTP login."));
            }
        }
        let login = &mut input.imap;
        let settings = imap::Setup {
            provider: None,
            label: input.label.clone(),
            email: input.email.clone(),
            server: Some(login.host.clone()),
            port: Some(login.port),
            security: Some(imap_security(login.security)),
            user: login.username.clone(),
            password: login.password.clone(),
        }
        .validate()
        .map_err(|e| ApiError::bad(e.to_string()))?;
        login.host = settings.connection.host.clone();
        login.username = settings.connection.username.clone();
        if let Some(password) = &login.password {
            verify_imap(&settings.connection, password).await?;
        } else if !login.unchanged(old.and_then(MailEndpoint::imap)) {
            return Err(ApiError::bad("Enter a password for the new IMAP login."));
        }
        if let Some(smtp) = &input.smtp
            && let Some(password) = &smtp.password
        {
            outbox::settings::verify_login(
                &smtp.host,
                smtp.port,
                smtp.security,
                &smtp.username,
                password,
            )
            .await?;
        }
        plan.mail = Some(input);
        Ok(plan)
    }

    pub(super) async fn dav(
        kind: Kind,
        input: DavInput,
        old: Option<&Account>,
    ) -> Result<Self, ApiError> {
        let mut plan = Self::group(&input.label)?;
        plan.kind = kind;
        plan.parent_id = input.parent_id;
        plan.interval = interval(input.sync_interval_seconds)?;
        let (url, endpoint) = if kind == Kind::Nextcloud {
            let (site, dav) = dav::nextcloud_urls(&input.url)?;
            (site.to_string(), dav.to_string())
        } else {
            (input.url.clone(), input.url)
        };
        let protocols: &[Kind] = if kind == Kind::Nextcloud {
            &[Kind::Caldav, Kind::Carddav]
        } else {
            std::slice::from_ref(&kind)
        };
        if let Some(password) = input.password {
            for protocol in protocols {
                discover(*protocol, &endpoint, &input.username, &password).await?;
            }
            plan.dav_secret = Some(
                serde_json::to_vec(&DavLogin {
                    username: input.username.clone(),
                    password,
                })
                .map_err(ApiError::internal)?,
            );
        } else if !old.is_some_and(|a| {
            a.url.as_ref() == Some(&url) && a.username.as_ref() == Some(&input.username)
        }) {
            return Err(ApiError::bad("Enter a password for the new DAV login."));
        }
        plan.username = Some(input.username);
        plan.url = Some(url);
        if kind == Kind::Nextcloud {
            for (protocol, suffix) in [(Kind::Caldav, "calendars"), (Kind::Carddav, "contacts")] {
                let mut child = Self::group(&plan.label)?;
                child.kind = protocol;
                child.label = format!("{} {suffix}", plan.label);
                child.url = Some(endpoint.clone());
                child.username = plan.username.clone();
                child.dav_secret = plan.dav_secret.clone();
                child.interval = plan.interval;
                plan.children.push(child);
            }
        }
        Ok(plan)
    }

    fn fields(&self, parent_id: Option<i64>) -> NewAccount<'_> {
        let mut fields = NewAccount {
            kind: Some(self.kind),
            parent_id,
            label: &self.label,
            provider: self.provider.as_deref(),
            url: self.url.as_deref(),
            username: self.username.as_deref(),
            password: self.dav_secret.as_deref(),
            sync_interval_seconds: self.interval,
            ..Default::default()
        };
        if let Some(mail) = &self.mail {
            fields.email = Some(&mail.email);
            fields.keyword_mirroring = mail.keyword_mirroring;
            fields.host = Some(&mail.imap.host);
            fields.port = Some(mail.imap.port);
            fields.security = Some(mail.imap.security);
            fields.username = Some(&mail.imap.username);
            fields.password = mail.imap.password.as_deref().map(str::as_bytes);
            if let Some(smtp) = &mail.smtp {
                fields.smtp_host = Some(&smtp.host);
                fields.smtp_port = Some(smtp.port);
                fields.smtp_security = Some(smtp.security);
                fields.smtp_username = Some(&smtp.username);
                fields.smtp_password = smtp.password.as_deref().map(str::as_bytes);
            }
        }
        fields
    }

    pub(super) async fn write(
        &self,
        conn: &mut SqliteConnection,
        state: &Server,
        user: i64,
        old: Option<&Account>,
        parent_id: Option<i64>,
    ) -> Result<i64, ApiError> {
        let fields = self.fields(parent_id);
        let id = if let Some(previous) = old {
            let replaced = previous.host.as_deref() != fields.host
                || previous.port != fields.port
                || previous.username.as_deref() != fields.username
                || previous.url.as_deref() != fields.url;
            if !accounts::update(conn, &state.store, user, previous, fields)
                .await
                .map_err(save_error)?
            {
                return Err(ApiError::conflict("Account changed during verification."));
            }
            if replaced {
                if previous.kind == Kind::Mail {
                    sqlx::query("DELETE FROM folders WHERE account_id=?")
                        .bind(previous.id)
                        .execute(&mut *conn)
                        .await
                        .map_err(ApiError::internal)?;
                } else if matches!(previous.kind, Kind::Caldav | Kind::Carddav) {
                    sqlx::query("DELETE FROM collections WHERE account_id=?")
                        .bind(previous.id)
                        .execute(&mut *conn)
                        .await
                        .map_err(ApiError::internal)?;
                    accounts::clear_dangling_defaults(conn)
                        .await
                        .map_err(ApiError::internal)?;
                }
            }
            previous.id
        } else {
            accounts::insert(conn, &state.store, user, fields)
                .await
                .map_err(save_error)?
        };
        if let Some(overrides) = self.mail.as_ref().and_then(|m| m.folders.as_ref()) {
            imap::reconcile::set_overrides(conn, id, overrides)
                .await
                .map_err(ApiError::internal)?;
        }
        Ok(id)
    }
}

fn save_error(error: anyhow::Error) -> ApiError {
    if let Some(sqlx::Error::Database(database)) = error.downcast_ref::<sqlx::Error>()
        && database.is_unique_violation()
    {
        return ApiError::conflict("That login is already configured.");
    }
    ApiError::internal(error)
}
