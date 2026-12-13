mod api;
mod appearance;
mod auth;
mod backup;
mod cli;
mod connected_accounts;
mod cron;
mod dav;
mod db;
mod encryption;
mod export;
mod imap;
mod live;
mod logging;
mod mail_actions;
mod mail_api;
mod mail_cli;
mod mail_conversation;
mod mail_files;
mod mail_folders;
mod mail_grouped;
mod mail_inbox_view;
mod mail_render;
mod mcp;
mod openpgp;
mod operations;
pub(crate) mod outbound;
mod outbox;
mod push;
mod search_ai;
pub(crate) mod secrets;
mod storage;
mod sync;
mod upgrade;
mod web_app;

use std::{net::SocketAddr, path::Path, time::Duration};

use anyhow::{Context, Result};
use cli::{Cli, Command, Console, ServeArgs, WorkerArgs};
use riverqueue::Client;
use storage::Store;
use tokio::{
    net::TcpListener,
    time::{MissedTickBehavior, interval},
};
use tokio_util::sync::CancellationToken;

fn shutdown_signal() -> Result<CancellationToken> {
    let shutdown = CancellationToken::new();
    let signal = shutdown.clone();
    #[cfg(unix)]
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    tokio::spawn(async move {
        #[cfg(unix)]
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {},
            _ = term.recv() => {},
        }
        #[cfg(not(unix))]
        let _ = tokio::signal::ctrl_c().await;
        signal.cancel();
    });
    Ok(shutdown)
}

async fn run_workers(
    store: Store,
    queue: Client,
    args: &WorkerArgs,
    shutdown: CancellationToken,
    console: Console,
) -> Result<()> {
    let mut workers = queue.start()?;
    workers.wait_ready().await?;
    let stop_background = shutdown.child_token();
    let watch = tokio::spawn(imap::supervise_idle(
        store.clone(),
        queue.clone(),
        stop_background.clone(),
    ));
    console.success(
        "queue",
        format_args!("Worker ready · concurrency {}", args.concurrency),
    );
    let worker = async {
        let result = tokio::select! {
            result = workers.wait() => result,
            _ = shutdown.cancelled() => {
                console.info("queue", "Pausing IMAP sync and finishing other jobs");
                workers.stop().await
            },
        };
        stop_background.cancel();
        result
    };
    let (result, (), (), ()) = tokio::join!(
        worker,
        poll_worker_task(stop_background.clone(), "push delivery", async || {
            push::process(&store).await
        }),
        poll_worker_task(
            stop_background.clone(),
            "classification scheduling",
            async || { search_ai::classifier::enqueue_due(&store, &queue).await }
        ),
        poll_worker_task(
            stop_background.clone(),
            "mail label mirroring",
            async || { search_ai::classifier::labels::process(&store).await }
        ),
    );
    watch.await?;
    result?;
    Ok(())
}

async fn poll_worker_task(
    shutdown: CancellationToken,
    task: &'static str,
    mut poll: impl AsyncFnMut() -> Result<usize>,
) {
    let mut ticks = interval(Duration::from_secs(3));
    ticks.set_missed_tick_behavior(MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            _ = shutdown.cancelled() => return,
            _ = ticks.tick() => {}
        }
        tokio::select! {
            _ = shutdown.cancelled() => return,
            result = poll() => match result {
                Ok(0) => {},
                Ok(count) => tracing::info!(task, count, "Processed background work"),
                Err(error) => {
                    let failure = logging::Failure::of(&error);
                    tracing::warn!(task, %failure, "Background work pass failed");
                }
            }
        }
    }
}

/// Opens the store for a process that serves or works: first the databases are encrypted or
/// decrypted as `POSTROOM_ENCRYPT_DATABASES` asks, and after the schema migrations come the data
/// migrations. Each reports its progress.
async fn open_store(root: &Path, console: Console) -> Result<Store> {
    if let Some(encrypt) = encryption::wanted()? {
        encryption::convert(root, encrypt, console).await?;
    }
    let store = Store::open(root.to_path_buf()).await?;
    upgrade::run(&store, console).await?;
    Ok(store)
}

async fn serve(root: &Path, args: ServeArgs, console: Console) -> Result<()> {
    std::sync::LazyLock::force(&api::STARTED_AT);
    let run_queue = args.all || args.queue;
    let run_cron = args.all || args.cron;
    let _server_lock = storage::lock_server(root).await?;
    let _queue_lock = if run_queue {
        Some(storage::lock_role(root, "queue").await?)
    } else {
        None
    };
    let _cron_lock = if run_cron {
        Some(storage::lock_role(root, "cron").await?)
    } else {
        None
    };
    let socket = TcpListener::bind((args.bind, args.port))
        .await
        .context("bind HTTP listener")?;
    let address = socket.local_addr()?;
    auth::validate_config(address)?;
    backup::announce(root, console)?;
    let store = open_store(root, console).await?;
    let shutdown = shutdown_signal()?;
    let queue = if run_queue {
        sync::queue_with_concurrency(
            store.clone(),
            usize::from(args.worker.concurrency),
            shutdown.clone(),
        )?
    } else {
        Client::builder(store.server.clone()).build()?
    };
    let router = api::router(api::Server {
        store: store.clone(),
        queue: queue.clone(),
    })
    .layer(axum::Extension(shutdown.clone()));
    let web = args.web.as_deref().map(web_app::WebApp::open).transpose()?;
    let served = web.as_ref().map(|web| web.dir().to_path_buf());
    let router = logging::request_ids(match web {
        Some(web) => web.mount(router),
        None => router,
    });
    console.success("server", format_args!("HTTP listening on http://{address}"));
    if let Some(dir) = &served {
        console.info(
            "web",
            format_args!("serving {} at http://{address}/", dir.display()),
        );
    }
    console.info("docs", format_args!("http://{address}/docs/"));
    // A server without users takes its first administrator only with the setup code.
    let code = auth::setup_code()?;
    let unclaimed: bool = sqlx::query_scalar("SELECT NOT EXISTS(SELECT 1 FROM users)")
        .fetch_one(&store.server)
        .await?;
    if unclaimed && code.configured {
        console.info(
            "setup",
            "No administrator yet: register the first one with POSTROOM_SETUP_CODE",
        );
    } else if unclaimed {
        console.info(
            "setup",
            format_args!(
                "No administrator yet: register the first one with setup code {}",
                code.display()
            ),
        );
    }

    let http = async {
        let result = axum::serve(
            socket,
            router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .with_graceful_shutdown(shutdown.clone().cancelled_owned())
        .await
        .context("serve HTTP");
        shutdown.cancel();
        result
    };
    let worker = async {
        if run_queue {
            let result = run_workers(
                store.clone(),
                queue.clone(),
                &args.worker,
                shutdown.clone(),
                console,
            )
            .await;
            shutdown.cancel();
            result?;
        }
        Ok::<(), anyhow::Error>(())
    };
    let scheduler = async {
        if run_cron {
            cron::run(store.clone(), queue.clone(), shutdown.clone(), console).await;
        }
    };
    let (http_result, worker_result, ()) = tokio::join!(http, worker, scheduler);
    http_result?;
    worker_result?;
    console.info("server", "Stopped");
    Ok(())
}

async fn run(cli: Cli, console: Console) -> Result<()> {
    let root = cli.data_dir;
    match cli.command {
        None | Some(Command::List) => Cli::print_list(cli.color)?,
        Some(Command::About) => {
            println!("Postroom {}", env!("CARGO_PKG_VERSION"));
            println!("Data directory  {}", std::path::absolute(root)?.display());
            println!("Storage         SQLite · one database per user");
            println!("Queue           River");
        }
        Some(Command::Serve(args)) => serve(&root, args, console).await?,
        Some(Command::Work(args)) => {
            let _lock = storage::lock_role(&root, "queue").await?;
            backup::announce(&root, console)?;
            let store = open_store(&root, console).await?;
            let shutdown = shutdown_signal()?;
            let queue = sync::queue_with_concurrency(
                store.clone(),
                usize::from(args.concurrency),
                shutdown.clone(),
            )?;
            run_workers(store, queue, &args, shutdown, console).await?;
        }
        Some(Command::Cron { once }) => {
            let _lock = storage::lock_role(&root, "cron").await?;
            backup::announce(&root, console)?;
            let store = Store::open(root).await?;
            let queue = Client::builder(store.server.clone()).build()?;
            if once {
                cron::run_once(&store, &queue, console).await?;
            } else {
                cron::run(store, queue, shutdown_signal()?, console).await;
            }
        }
        Some(Command::QueueStatus) => {
            let store = Store::open(root).await?;
            let rows: Vec<(String, i64)> = sqlx::query_as(
                "SELECT state, COUNT(*) FROM river_job GROUP BY state ORDER BY state",
            )
            .fetch_all(&store.server)
            .await?;
            if rows.is_empty() {
                println!("No jobs.");
            } else {
                println!("{:<14} {:>8}", "State", "Jobs");
                for (state, count) in rows {
                    println!("{state:<14} {count:>8}");
                }
            }
        }
        Some(Command::Migrate) => {
            let store = open_store(&root, console).await?;
            let count = store.migrate_user_databases().await?;
            console.success(
                "database",
                format_args!("Server and {count} user databases up to date"),
            );
        }
        Some(Command::Backup {
            destination,
            to_configured,
        }) => match destination {
            Some(destination) if !to_configured => {
                let users = backup::create(&root, &destination).await?;
                console.success("backup", format_args!("Saved · {users} user databases"));
            }
            _ => backup::run_configured(&root, console).await?,
        },
        Some(Command::Restore {
            backup,
            master_key,
            identity,
        }) => {
            let users =
                backup::restore(&backup, &root, master_key.as_deref(), identity.as_deref()).await?;
            console.success("restore", format_args!("Complete · {users} user databases"));
        }
        Some(Command::CreateAdmin {
            email,
            password_file,
        }) => {
            let password = cli::read_password(password_file.as_deref(), "Password: ").await?;
            if password_file.is_none() {
                let confirmation = cli::read_password(None, "Confirm password: ").await?;
                anyhow::ensure!(password == confirmation, "Passwords did not match.");
            }
            let store = Store::open(root).await?;
            let user = auth::create_admin(&store, &email, &password).await?;
            console.success("user", format_args!("Administrator created · user {user}"));
        }
        Some(Command::AddMailAccount(args)) => {
            mail_cli::add_account(&Store::open(root).await?, args, console).await?;
        }
        Some(Command::MailAccounts { user }) => {
            mail_cli::accounts(&Store::open(root).await?, &user).await?;
        }
        Some(Command::MailSync(args)) => {
            mail_cli::enqueue(&Store::open(root).await?, args, console).await?;
        }
        Some(Command::MailList { scope, limit }) => {
            mail_cli::messages(&Store::open(root).await?, scope, limit).await?;
        }
    }
    Ok(())
}

#[tokio::main]
async fn main() -> std::process::ExitCode {
    let cli = Cli::from_environment();
    let console = Console::new(cli.color);
    console.init_logging();
    logging::redact_panics();
    let result = run(cli, console).await;
    // Every database closes before the process exits (storage::close_all).
    storage::close_all().await;
    match result {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            console.error(format_args!("{error:#}"));
            std::process::ExitCode::FAILURE
        }
    }
}
