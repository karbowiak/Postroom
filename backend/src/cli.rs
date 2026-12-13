use std::{
    env,
    io::{IsTerminal, Write, stderr},
    net::{IpAddr, Ipv4Addr},
    path::{Path, PathBuf},
};

use anyhow::Context;
use clap::{
    Args, ColorChoice, CommandFactory, Parser, Subcommand, ValueEnum,
    builder::{
        Styles,
        styling::{AnsiColor, Effects},
    },
};
use tracing_subscriber::{EnvFilter, Layer, filter, layer::SubscriberExt, util::SubscriberInitExt};

const STYLES: Styles = Styles::styled()
    .header(AnsiColor::Green.on_default().effects(Effects::BOLD))
    .usage(AnsiColor::Green.on_default().effects(Effects::BOLD))
    .literal(AnsiColor::Cyan.on_default().effects(Effects::BOLD))
    .placeholder(AnsiColor::Blue.on_default())
    .valid(AnsiColor::Green.on_default())
    .invalid(AnsiColor::Yellow.on_default())
    .error(AnsiColor::Red.on_default().effects(Effects::BOLD));

pub async fn read_password(file: Option<&Path>, prompt: &str) -> anyhow::Result<String> {
    match file {
        Some(path) => Ok(tokio::fs::read_to_string(path)
            .await
            .context("read password file")?
            .trim_end_matches(['\r', '\n'])
            .to_owned()),
        None => Ok(rpassword::prompt_password(prompt)?),
    }
}

#[derive(Debug, Parser)]
#[command(name = "postroom-server", version, styles = STYLES)]
#[command(about = "Postroom · Mail, calendars and contacts")]
pub struct Cli {
    /// Directory for the server and per-user databases.
    #[arg(long, global = true, env = "POSTROOM_DATA_DIR", default_value = "data")]
    pub data_dir: PathBuf,

    /// Colorize help, errors and status output.
    #[arg(long, global = true, value_enum, default_value_t = Colors::Auto)]
    pub color: Colors,

    #[command(subcommand)]
    pub command: Option<Command>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, ValueEnum)]
pub enum Colors {
    #[default]
    Auto,
    Always,
    Never,
}

#[derive(Debug, Subcommand)]
pub enum Command {
    /// Start the HTTP server with optional background services.
    #[command(visible_alias = "server:serve", display_order = 1)]
    Serve(ServeArgs),

    /// Consume River jobs and run provider listeners.
    #[command(name = "queue:work", display_order = 2)]
    Work(WorkerArgs),

    /// Schedule due jobs and run periodic maintenance.
    #[command(name = "cron:run", display_order = 3)]
    Cron {
        /// Run a single pass and exit.
        #[arg(long)]
        once: bool,
    },

    /// Show job counts by state.
    #[command(name = "queue:status", display_order = 4)]
    QueueStatus,

    /// Apply server and existing user database migrations.
    #[command(name = "database:migrate", display_order = 5)]
    Migrate,

    /// Back up an offline data directory to a new directory, or a running one to the configured
    /// destinations.
    #[command(name = "database:backup", display_order = 6)]
    Backup {
        /// New backup directory. Its parent must exist.
        #[arg(required_unless_present = "to_configured")]
        destination: Option<PathBuf>,
        /// Back up now to POSTROOM_BACKUP_DIR and POSTROOM_BACKUP_S3_URL, as an archive, while
        /// the server runs or not.
        #[arg(long, conflicts_with = "destination")]
        to_configured: bool,
    },

    /// Verify a backup and restore it to a new --data-dir.
    #[command(name = "database:restore", display_order = 7)]
    Restore {
        /// Directory created by database:backup, or an archive file: .tar or .tar.age.
        backup: PathBuf,
        /// The master key the backup needs, which backups leave out. Without it, the key at
        /// POSTROOM_MASTER_KEY_FILE.
        #[arg(long, value_name = "FILE")]
        master_key: Option<PathBuf>,
        /// The age identity file that opens an encrypted archive (.tar.age).
        #[arg(long, value_name = "FILE")]
        identity: Option<PathBuf>,
    },

    /// Show the version, data directory and database engine.
    #[command(display_order = 8)]
    About,

    /// List the available commands.
    #[command(display_order = 9)]
    List,

    /// Create the first administrator account.
    #[command(name = "user:create-admin", display_order = 10)]
    CreateAdmin {
        /// Email address for the account.
        email: String,

        /// Read the password from a file instead of prompting.
        #[arg(long)]
        password_file: Option<PathBuf>,
    },

    /// Validate and connect an IMAP account for a Postroom user.
    #[command(name = "mail:account:add", display_order = 11)]
    AddMailAccount(AddMailAccountArgs),

    /// List a user's IMAP accounts and connection status.
    #[command(name = "mail:account:list", display_order = 12)]
    MailAccounts {
        /// Postroom sign-in email.
        #[arg(long)]
        user: String,
    },

    /// Queue a sync for one or all of a user's IMAP accounts.
    #[command(name = "mail:sync", display_order = 13)]
    MailSync(MailSyncArgs),

    /// List recently indexed messages for a user.
    #[command(name = "mail:list", display_order = 14)]
    MailList {
        #[command(flatten)]
        scope: MailScope,

        /// Maximum number of messages to show.
        #[arg(long, default_value_t = 20, value_parser = clap::value_parser!(u32).range(1..=100))]
        limit: u32,
    },
}

#[derive(Debug, Args)]
pub struct AddMailAccountArgs {
    /// Postroom sign-in email.
    #[arg(long)]
    pub user: String,

    /// IMAP login name, often an email address.
    #[arg(long)]
    pub username: String,

    /// Provider preset, or imap for a manually configured server.
    #[arg(long, value_parser = ["imap", "icloud", "fastmail", "gmail", "yahoo"])]
    pub provider: Option<String>,

    /// IMAP server hostname or URL. Required for a manual connection.
    #[arg(long)]
    pub host: Option<String>,

    /// IMAP port, defaulting to 993 for TLS and 143 for STARTTLS.
    #[arg(long)]
    pub port: Option<u16>,

    /// Connection security. An imap:// URL defaults to STARTTLS.
    #[arg(long, value_parser = ["tls", "starttls"])]
    pub security: Option<String>,

    /// Mail account address, defaulting to the IMAP login when it is an address.
    #[arg(long, default_value = "")]
    pub email: String,

    /// Display name for the account.
    #[arg(long, default_value = "")]
    pub label: String,

    /// Read the IMAP password from a file instead of prompting.
    #[arg(long)]
    pub password_file: Option<PathBuf>,
}

#[derive(Debug, Args)]
pub struct MailScope {
    /// Postroom sign-in email.
    #[arg(long)]
    pub user: String,

    /// Limit the operation to this IMAP account ID.
    #[arg(long, value_parser = clap::value_parser!(i64).range(1..))]
    pub account: Option<i64>,
}

#[derive(Debug, Args)]
pub struct MailSyncArgs {
    #[command(flatten)]
    pub scope: MailScope,

    /// Wait for the selected jobs to finish.
    #[arg(long)]
    pub wait: bool,

    /// Maximum seconds to wait after queueing.
    #[arg(long, requires = "wait", default_value_t = 300, value_parser = clap::value_parser!(u64).range(1..=3600))]
    pub timeout: u64,
}

#[derive(Debug, Args)]
pub struct ServeArgs {
    /// HTTP listen address.
    #[arg(long, env = "POSTROOM_BIND", default_value_t = IpAddr::V4(Ipv4Addr::LOCALHOST))]
    pub bind: IpAddr,

    /// HTTP listen port.
    #[arg(long, env = "POSTROOM_PORT", default_value_t = 3210)]
    pub port: u16,

    /// Serve the packaged web app (the output directory of `nsh package --target web`) at the
    /// origin's root, behind the API.
    #[arg(long, env = "POSTROOM_WEB_DIR")]
    pub web: Option<PathBuf>,

    /// Run HTTP, the queue worker and the scheduler together.
    #[arg(long)]
    pub all: bool,

    /// Run the queue worker and provider listeners alongside HTTP.
    #[arg(long)]
    pub queue: bool,

    /// Run the scheduler alongside HTTP.
    #[arg(long)]
    pub cron: bool,

    #[arg(long = "http-only", hide = true, conflicts_with_all = ["all", "queue", "cron"])]
    _http_only: bool,

    #[command(flatten)]
    pub worker: WorkerArgs,
}

#[derive(Debug, Args)]
pub struct WorkerArgs {
    /// Number of jobs the worker can run at once.
    #[arg(long, env = "POSTROOM_QUEUE_CONCURRENCY", default_value_t = 4, value_parser = clap::value_parser!(u8).range(1..=32))]
    pub concurrency: u8,
}

impl Cli {
    pub fn from_environment() -> Self {
        let args: Vec<_> = env::args_os().collect();
        let requested = args.iter().take_while(|arg| *arg != "--").enumerate().fold(
            Colors::Auto,
            |choice, (index, arg)| {
                let Some(arg) = arg.to_str() else {
                    return choice;
                };
                let value = arg.strip_prefix("--color=").or_else(|| {
                    if arg == "--color" {
                        args.get(index + 1).and_then(|value| value.to_str())
                    } else {
                        None
                    }
                });
                value
                    .and_then(|value| Colors::from_str(value, false).ok())
                    .unwrap_or(choice)
            },
        );
        let matches = Self::command()
            .color(requested.clap())
            .get_matches_from(args);
        <Self as clap::FromArgMatches>::from_arg_matches(&matches)
            .unwrap_or_else(|error| error.exit())
    }

    pub fn print_list(color: Colors) -> anyhow::Result<()> {
        Self::command().color(color.clap()).print_help()?;
        println!();
        Ok(())
    }
}

impl Colors {
    fn clap(self) -> ColorChoice {
        match self {
            Self::Always => ColorChoice::Always,
            Self::Never => ColorChoice::Never,
            Self::Auto if env::var_os("NO_COLOR").is_some() => ColorChoice::Never,
            Self::Auto => ColorChoice::Auto,
        }
    }
}

#[derive(Clone, Copy)]
pub struct Console {
    colored: bool,
}

impl Console {
    pub fn new(color: Colors) -> Self {
        Self {
            colored: match color.clap() {
                ColorChoice::Always => true,
                ColorChoice::Never => false,
                ColorChoice::Auto => {
                    stderr().is_terminal() && env::var("TERM").as_deref() != Ok("dumb")
                }
            },
        }
    }

    pub fn init_logging(self) {
        let level = EnvFilter::builder()
            .with_default_directive(filter::LevelFilter::INFO.into())
            .from_env_lossy();
        // Provider libraries can log protocol bytes. Only emit Postroom events, and sqlx's slow
        // statement warnings (their SQL, never bound values; storage::connect_options).
        let application = filter::filter_fn(|event| {
            event.target().split("::").next() == Some(env!("CARGO_CRATE_NAME"))
                || (event.target() == "sqlx::query" && *event.level() <= tracing::Level::WARN)
        });
        tracing_subscriber::registry()
            .with(
                tracing_subscriber::fmt::layer()
                    .with_writer(stderr)
                    .with_ansi(self.colored)
                    .with_target(false)
                    .with_filter(level)
                    .with_filter(application),
            )
            .init();
    }

    fn line(self, tone: AnsiColor, label: &str, message: impl std::fmt::Display) {
        let mut output = stderr().lock();
        let style = tone.on_default().effects(Effects::BOLD);
        let _ = if self.colored {
            writeln!(output, "{style}{label:>8}{style:#}  {message}")
        } else {
            writeln!(output, "{label:>8}  {message}")
        };
    }

    pub fn info(self, label: &str, message: impl std::fmt::Display) {
        self.line(AnsiColor::Cyan, label, message);
    }

    pub fn success(self, label: &str, message: impl std::fmt::Display) {
        self.line(AnsiColor::Green, label, message);
    }

    pub fn error(self, message: impl std::fmt::Display) {
        self.line(AnsiColor::Red, "error", message);
    }
}
