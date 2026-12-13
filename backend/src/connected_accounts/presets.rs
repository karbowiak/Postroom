use super::{
    AccountView, Prepared,
    edit::{DavInput, Login, MailInput},
    save,
};
use crate::{
    api::{Actor, ApiError, Body, Server},
    auth::{RequestSource, validate_email},
    db::accounts::{Kind, Security as SmtpSecurity},
    outbox::settings::rate_limit_smtp,
};
use aide::axum::{ApiRouter, routing::get_with};
use axum::{Json, extract::State};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[cfg(test)]
mod tests;

pub(super) fn routes() -> ApiRouter<Server> {
    ApiRouter::new().api_route(
        "/api/accounts/presets",
        get_with(connected_account_presets, |op| {
            op.summary("List the account presets.").description(
                "Returns the built-in providers with their display names, services and app password pages. \
                 The list is the same for each user.",
            )
        })
        .post_with(setup_connected_account_preset, |op| {
            op.summary("Add an account group from a preset.").description(
                "Creates a group with a mail, CalDAV or CardDAV service for each selected service. \
                 The server checks the app password with the provider before it saves the group. \
                 It then queues a refresh of each service. \
                 Returns 400 for invalid input or a failed login, 409 for a duplicate login, \
                 429 after too many SMTP checks, and 502 when DAV discovery fails.",
            )
        }),
    )
}

/// A provider with built-in server settings.
///
/// - `icloud`: Apple iCloud mail, calendars and contacts.
/// - `fastmail`: Fastmail mail, calendars and contacts.
/// - `gmail`: Gmail mail only.
/// - `yahoo`: Yahoo mail only.
#[derive(Clone, Copy, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
#[schemars(rename = "ConnectedAccountPresetProvider")]
enum Provider {
    Icloud,
    Fastmail,
    Gmail,
    Yahoo,
}

impl Provider {
    const ALL: [Self; 4] = [Self::Icloud, Self::Fastmail, Self::Gmail, Self::Yahoo];

    fn name(self) -> &'static str {
        match self {
            Self::Icloud => "icloud",
            Self::Fastmail => "fastmail",
            Self::Gmail => "gmail",
            Self::Yahoo => "yahoo",
        }
    }

    fn preset(self) -> Preset<'static> {
        match self {
            Self::Icloud => Preset {
                label: "iCloud",
                mail: Mail::new(
                    "imap.mail.me.com",
                    "smtp.mail.me.com",
                    SmtpSecurity::Starttls,
                ),
                caldav: Some("https://caldav.icloud.com"),
                carddav: Some("https://contacts.icloud.com"),
                app_passwords: "https://account.apple.com/account/manage",
                note: "Use your Apple Account email and an app-specific password.",
            },
            Self::Fastmail => Preset {
                label: "Fastmail",
                mail: Mail::new("imap.fastmail.com", "smtp.fastmail.com", SmtpSecurity::Tls),
                caldav: Some("https://caldav.fastmail.com"),
                carddav: Some("https://carddav.fastmail.com"),
                app_passwords: "https://app.fastmail.com/settings/security/apps",
                note: "Use your Fastmail address and an app password.",
            },
            Self::Gmail => Preset {
                label: "Gmail",
                mail: Mail::new("imap.gmail.com", "smtp.gmail.com", SmtpSecurity::Tls),
                caldav: None,
                carddav: None,
                app_passwords: "https://myaccount.google.com/apppasswords",
                note: "Enable 2-Step Verification and create an app password.",
            },
            Self::Yahoo => Preset {
                label: "Yahoo",
                mail: Mail::new(
                    "imap.mail.yahoo.com",
                    "smtp.mail.yahoo.com",
                    SmtpSecurity::Tls,
                ),
                caldav: None,
                carddav: None,
                app_passwords: "https://login.yahoo.com/account/security",
                note: "Create an app password for Postroom.",
            },
        }
    }
}

/// A service that a preset can set up.
///
/// - `mail`: IMAP for incoming mail and SMTP for outgoing mail.
/// - `calendars`: CalDAV calendars.
/// - `contacts`: CardDAV address books.
#[derive(Clone, Copy, Deserialize, Eq, PartialEq, Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
#[schemars(rename = "ConnectedAccountPresetService")]
enum Selection {
    Mail,
    Calendars,
    Contacts,
}

#[derive(Clone, Copy)]
struct Mail<'a> {
    imap_host: &'a str,
    imap_port: u16,
    smtp_host: &'a str,
    smtp_port: u16,
    smtp_security: SmtpSecurity,
}

impl<'a> Mail<'a> {
    fn new(imap_host: &'a str, smtp_host: &'a str, smtp_security: SmtpSecurity) -> Self {
        Self {
            imap_host,
            imap_port: 993,
            smtp_host,
            smtp_port: match smtp_security {
                SmtpSecurity::Tls => 465,
                SmtpSecurity::Starttls => 587,
            },
            smtp_security,
        }
    }
}

struct Preset<'a> {
    label: &'static str,
    mail: Mail<'a>,
    caldav: Option<&'a str>,
    carddav: Option<&'a str>,
    app_passwords: &'static str,
    note: &'static str,
}

impl Preset<'_> {
    fn services(&self) -> impl Iterator<Item = Selection> {
        [
            Some(Selection::Mail),
            self.caldav.map(|_| Selection::Calendars),
            self.carddav.map(|_| Selection::Contacts),
        ]
        .into_iter()
        .flatten()
    }
}

/// One built-in provider and the services that it supports.
#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(rename = "ConnectedAccountPreset")]
struct CatalogueEntry {
    /// Provider name to send when you set up the preset.
    provider: Provider,
    /// Provider name to display.
    label: &'static str,
    /// Supported services. Mail includes both IMAP and SMTP.
    services: Vec<Selection>,
    /// URL of the provider page where the user creates an app password.
    app_passwords: &'static str,
    /// Short sign-in hint to show with the form.
    note: &'static str,
}

/// Login details for a new account group from a preset.
#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
#[schemars(rename = "ConnectedAccountPresetSetup")]
struct Setup {
    /// Preset to use.
    provider: Provider,
    /// Group name of up to 100 bytes. Defaults to the preset name.
    #[serde(default)]
    label: String,
    /// Email address. It is also the login name for each service.
    email: String,
    /// App password for the selected services. Mail passwords can be up to 512 bytes.
    #[schemars(extend("writeOnly" = true))]
    password: String,
    /// Choose at least one supported service. Mail includes both IMAP and SMTP.
    services: Vec<Selection>,
}

struct Plan<'a> {
    provider: Provider,
    label: String,
    email: String,
    password: String,
    mail: Option<Mail<'a>>,
    caldav: Option<&'a str>,
    carddav: Option<&'a str>,
}

impl<'a> Plan<'a> {
    fn new(input: Setup, preset: Preset<'a>) -> Result<Self, ApiError> {
        if input.services.is_empty() || input.services.len() > 3 {
            return Err(ApiError::bad(
                "Choose one or more services for this preset.",
            ));
        }
        for (index, service) in input.services.iter().enumerate() {
            if input.services[..index].contains(service) {
                return Err(ApiError::bad("Choose each preset service once."));
            }
            if !preset.services().any(|supported| supported == *service) {
                return Err(ApiError::bad(
                    "This preset does not support a selected service.",
                ));
            }
        }
        let label = input.label.trim();
        if label.len() > 100 || label.chars().any(char::is_control) {
            return Err(ApiError::bad("Use a group name of up to 100 bytes."));
        }
        let email = validate_email(&input.email)?.to_owned();
        let wants_mail = input.services.contains(&Selection::Mail);
        let max_password = if wants_mail { 512 } else { 1024 };
        if input.password.is_empty()
            || input.password.len() > max_password
            || input.password.chars().any(char::is_control)
        {
            return Err(ApiError::bad(
                "Enter a valid app password for the selected services.",
            ));
        }
        Ok(Self {
            provider: input.provider,
            label: if label.is_empty() {
                preset.label
            } else {
                label
            }
            .to_owned(),
            email,
            password: input.password,
            mail: wants_mail.then_some(preset.mail),
            caldav: preset
                .caldav
                .filter(|_| input.services.contains(&Selection::Calendars)),
            carddav: preset
                .carddav
                .filter(|_| input.services.contains(&Selection::Contacts)),
        })
    }
}

/// List the preset providers and the services that each provider supports.
async fn connected_account_presets(Actor(_): Actor) -> Json<Vec<CatalogueEntry>> {
    Json(
        Provider::ALL
            .into_iter()
            .map(|provider| {
                let preset = provider.preset();
                CatalogueEntry {
                    provider,
                    label: preset.label,
                    services: preset.services().collect(),
                    app_passwords: preset.app_passwords,
                    note: preset.note,
                }
            })
            .collect(),
    )
}

async fn setup_connected_account_preset(
    Actor(user): Actor,
    source: RequestSource,
    State(state): State<Server>,
    Body(input): Body<Setup>,
) -> Result<Json<AccountView>, ApiError> {
    let preset = input.provider.preset();
    let plan = Plan::new(input, preset)?;
    if plan.mail.is_some() {
        rate_limit_smtp(&state.store, source, user).await?;
    }
    verify_and_save(&state, user, plan).await.map(Json)
}

async fn verify_and_save(
    state: &Server,
    user: i64,
    plan: Plan<'_>,
) -> Result<AccountView, ApiError> {
    let mut group = Prepared::group(&plan.label)?;
    group.provider = Some(plan.provider.name().to_owned());
    if let Some(mail) = plan.mail {
        let login = |host: &str, port, security| Login {
            host: host.to_owned(),
            port,
            security,
            username: plan.email.clone(),
            password: Some(plan.password.clone()),
        };
        let input = MailInput {
            label: plan.label.clone(),
            email: plan.email.clone(),
            parent_id: None,
            imap: login(mail.imap_host, mail.imap_port, SmtpSecurity::Tls),
            smtp: Some(login(mail.smtp_host, mail.smtp_port, mail.smtp_security)),
            keyword_mirroring: false,
            folders: None,
            sync_interval_seconds: None,
        };
        let mut child = Prepared::mail(input, None).await?;
        child.provider = group.provider.clone();
        group.children.push(child);
    }
    for (endpoint, kind) in [(plan.caldav, Kind::Caldav), (plan.carddav, Kind::Carddav)] {
        if let Some(url) = endpoint {
            let input = DavInput {
                label: plan.label.clone(),
                parent_id: None,
                url: url.to_owned(),
                username: plan.email.clone(),
                password: Some(plan.password.clone()),
                sync_interval_seconds: None,
            };
            let mut child = Prepared::dav(kind, input, None).await?;
            child.provider = group.provider.clone();
            group.children.push(child);
        }
    }
    save(state, user, group, None).await
}
