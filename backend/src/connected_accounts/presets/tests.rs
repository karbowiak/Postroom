use std::env;

use anyhow::{Result, anyhow};
use serde_json::{Value, json};
use sqlx::SqlitePool;

use super::*;
use crate::{secrets, storage::Store, sync};
use axum::http::StatusCode;

#[path = "../../../tests/rust/preset_fixture.rs"]
mod preset_fixture;
#[path = "../../../tests/rust/provider.rs"]
mod provider;

const PASSWORD: &str = "synthetic-preset-password";

fn input(provider: Provider, email: &str, services: Vec<Selection>) -> Setup {
    Setup {
        provider,
        label: " ".into(),
        email: email.into(),
        password: PASSWORD.into(),
        services,
    }
}

fn checked<T>(result: Result<T, ApiError>) -> Result<T> {
    result.map_err(|ApiError(status, message)| anyhow!("{status}: {message}"))
}

#[tokio::test]
async fn catalogue_and_selection_use_the_same_presets() -> Result<()> {
    let Json(catalogue) = connected_account_presets(Actor(1)).await;
    let json = serde_json::to_value(catalogue)?;
    let rows = json.as_array().unwrap();
    assert_eq!(rows.len(), 4);
    for (provider, row) in Provider::ALL.into_iter().zip(rows) {
        let preset = provider.preset();
        let mail = preset.mail;
        assert_eq!(row["provider"], provider.name());
        assert_eq!(row["label"], preset.label);
        assert_eq!(
            row["services"],
            serde_json::to_value(preset.services().collect::<Vec<_>>())?
        );
        assert_eq!(mail.imap_port, 993);
        let expected = match provider {
            Provider::Icloud => (
                "imap.mail.me.com",
                "smtp.mail.me.com",
                587,
                "https://caldav.icloud.com",
                "https://contacts.icloud.com",
            ),
            Provider::Fastmail => (
                "imap.fastmail.com",
                "smtp.fastmail.com",
                465,
                "https://caldav.fastmail.com",
                "https://carddav.fastmail.com",
            ),
            Provider::Gmail => ("imap.gmail.com", "smtp.gmail.com", 465, "", ""),
            Provider::Yahoo => ("imap.mail.yahoo.com", "smtp.mail.yahoo.com", 465, "", ""),
        };
        assert_eq!(
            (
                mail.imap_host,
                mail.smtp_host,
                mail.smtp_port,
                preset.caldav.unwrap_or(""),
                preset.carddav.unwrap_or("")
            ),
            expected
        );
        assert!(matches!(mail.smtp_security, SmtpSecurity::Starttls) == (expected.2 == 587));
        let selectable = [Selection::Mail, Selection::Calendars, Selection::Contacts];
        for mask in 0..8 {
            let selected: Vec<_> = selectable
                .into_iter()
                .enumerate()
                .filter_map(|(bit, service)| ((mask & (1 << bit)) != 0).then_some(service))
                .collect();
            let supported = !selected.is_empty()
                && selected
                    .iter()
                    .all(|service| preset.services().any(|entry| entry == *service));
            let plan = Plan::new(
                input(provider, "owner@example.test", selected.clone()),
                provider.preset(),
            );
            assert_eq!(plan.is_ok(), supported);
            if let Ok(plan) = plan {
                assert_eq!(plan.mail.is_some(), selected.contains(&Selection::Mail));
                assert_eq!(
                    plan.caldav.is_some(),
                    selected.contains(&Selection::Calendars)
                );
                assert_eq!(
                    plan.carddav.is_some(),
                    selected.contains(&Selection::Contacts)
                );
            }
        }
        assert!(
            Plan::new(
                input(provider, "owner@example.test", vec![Selection::Mail; 2]),
                provider.preset()
            )
            .is_err()
        );
    }
    let base = json!({"provider":"gmail","email":"owner@example.test","password":PASSWORD,"services":["mail"]});
    for (key, value) in [
        ("provider", json!("manual")),
        ("services", json!(["smtp"])),
        ("server", json!("invalid.example.test")),
        ("smtp", json!({"port":25})),
        ("caldav", json!("https://invalid.example.test")),
    ] {
        let mut request = base.clone();
        request[key] = value;
        assert!(serde_json::from_value::<Setup>(request).is_err());
    }
    Ok(())
}

fn fixture_preset<'a>(
    provider: Provider,
    dav: &'a str,
    imap_port: u16,
    smtp_port: u16,
) -> Preset<'a> {
    let preset = provider.preset();
    Preset {
        mail: Mail {
            imap_host: "127.0.0.1",
            imap_port,
            smtp_host: "127.0.0.1",
            smtp_port,
            smtp_security: SmtpSecurity::Tls,
        },
        caldav: preset.caldav.map(|_| dav),
        carddav: preset.carddav.map(|_| dav),
        ..preset
    }
}

async fn counts(db: &SqlitePool) -> Result<(i64, i64, i64, i64, i64)> {
    Ok(sqlx::query_as(
        "SELECT (SELECT COUNT(*) FROM accounts WHERE type='group'),
                (SELECT COUNT(*) FROM accounts WHERE type='mail'),
                (SELECT COUNT(*) FROM accounts WHERE smtp_secret IS NOT NULL),
                (SELECT COUNT(*) FROM accounts WHERE type IN ('caldav','carddav')),
                (SELECT COUNT(*) FROM live_events WHERE topic='settings')",
    )
    .fetch_one(db)
    .await?)
}

#[tokio::test]
#[ignore = "run in an isolated child by loopback_setup_with_rust_fixtures"]
async fn loopback_setup() -> Result<()> {
    let imap_port = env::var("POSTROOM_PRESET_TEST_IMAP_PORT")?.parse()?;
    let smtp_port = env::var("POSTROOM_PRESET_TEST_SMTP_PORT")?.parse()?;
    let dav = match env::var("POSTROOM_PRESET_TEST_DAV_URL") {
        Ok(url) => url,
        Err(_) => {
            let port: u16 = env::var("POSTROOM_PRESET_TEST_DAV_PORT")?.parse()?;
            format!("http://127.0.0.1:{port}/dav/")
        }
    };
    let preset = |provider| fixture_preset(provider, &dav, imap_port, smtp_port);
    let directory = tempfile::tempdir()?;
    let store = Store::open(directory.path().into()).await?;
    store.provision("alice").await?;
    store.provision("bob").await?;
    let queue = riverqueue::Client::builder(store.server.clone()).build()?;
    let state = Server { store, queue };
    let user = 1;
    let mailbox = state.store.mailbox(user).await?;
    let db = &mailbox.db;
    let all = vec![Selection::Mail, Selection::Calendars, Selection::Contacts];
    let mail = vec![Selection::Mail];
    let setup = |provider, email, services| -> Result<_> {
        checked(Plan::new(
            input(provider, email, services),
            preset(provider),
        ))
    };

    for (email, status, message) in [
        (
            "imap-reject@example.test",
            StatusCode::BAD_REQUEST,
            "Could not verify the IMAP login and open Inbox over TLS.",
        ),
        (
            "smtp-reject@example.test",
            StatusCode::BAD_REQUEST,
            "Could not verify the SMTP server or credentials.",
        ),
        (
            "caldav-reject@example.test",
            StatusCode::BAD_GATEWAY,
            "The DAV provider discovery did not complete.",
        ),
        (
            "carddav-reject@example.test",
            StatusCode::BAD_GATEWAY,
            "The DAV provider discovery did not complete.",
        ),
    ] {
        let result =
            verify_and_save(&state, user, setup(Provider::Fastmail, email, all.clone())?).await;
        let Err(ApiError(actual_status, actual_message)) = result else {
            panic!("The fixture accepted {email}");
        };
        assert_eq!(
            (actual_status, actual_message.as_str()),
            (status, message),
            "{email}"
        );
        assert_eq!(counts(db).await?, (0, 0, 0, 0, 0));
    }
    sqlx::raw_sql(
        "CREATE TRIGGER reject_contacts BEFORE INSERT ON accounts WHEN NEW.type='carddav'
         BEGIN SELECT RAISE(ABORT,'synthetic contacts insertion failure'); END;",
    )
    .execute(db)
    .await?;
    let result = verify_and_save(
        &state,
        user,
        setup(Provider::Fastmail, "store-reject@example.test", all.clone())?,
    )
    .await;
    assert!(matches!(
        result,
        Err(ApiError(StatusCode::INTERNAL_SERVER_ERROR, _))
    ));
    assert_eq!(counts(db).await?, (0, 0, 0, 0, 0));
    let empty: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM river_job")
        .fetch_one(&state.store.server)
        .await?;
    assert_eq!(empty, 0);
    sqlx::query("DROP TRIGGER reject_contacts")
        .execute(db)
        .await?;

    sqlx::raw_sql(
        "CREATE TRIGGER reject_initial_sync BEFORE INSERT ON river_job
         BEGIN SELECT RAISE(ABORT,'synthetic queue failure'); END;",
    )
    .execute(&state.store.server)
    .await?;
    let group = checked(
        verify_and_save(
            &state,
            user,
            setup(Provider::Fastmail, "all@example.test", all.clone())?,
        )
        .await,
    )?;
    assert_eq!(group.label, "Fastmail");
    let output: Value = serde_json::to_value(&group)?;
    assert_eq!(
        output["children"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| &value["type"])
            .collect::<Vec<_>>(),
        vec!["mail", "caldav", "carddav"]
    );
    assert_eq!(counts(db).await?, (1, 1, 1, 2, 1));
    let (id, cipher, smtp): (i64, Vec<u8>, Vec<u8>) =
        sqlx::query_as("SELECT id,secret,smtp_secret FROM accounts WHERE type='mail'")
            .fetch_one(db)
            .await?;
    assert!(
        secrets::open(state.store.root(), user, &format!("account:{id}"), &cipher)?
            == PASSWORD.as_bytes()
    );
    assert!(
        secrets::open(
            state.store.root(),
            user,
            &format!("account-smtp:{id}"),
            &smtp
        )? == PASSWORD.as_bytes()
    );
    for (id, credentials) in sqlx::query_as::<_, (i64, Vec<u8>)>(
        "SELECT id,secret FROM accounts WHERE type IN ('caldav','carddav')",
    )
    .fetch_all(db)
    .await?
    {
        let plain = secrets::open(
            state.store.root(),
            user,
            &format!("account:{id}"),
            &credentials,
        )?;
        assert!(
            serde_json::from_slice::<Value>(&plain)?
                == json!({"username":"all@example.test","password":PASSWORD})
        );
    }
    sqlx::query("DROP TRIGGER reject_initial_sync")
        .execute(&state.store.server)
        .await?;
    assert_eq!(sync::enqueue_due(&state.store, &state.queue).await?, 1);
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            // Due now: DAV marks an edited account's one-off refresh (dav::sync::EDIT_REFRESH_DUE).
            "SELECT count(*) FROM accounts WHERE type IN ('caldav','carddav') AND next_sync_at<=unixepoch()"
        )
        .fetch_one(db)
        .await?,
        2
    );

    let repeated = verify_and_save(
        &state,
        user,
        setup(Provider::Fastmail, "all@example.test", all)?,
    )
    .await;
    assert!(matches!(repeated, Err(ApiError(StatusCode::CONFLICT, _))));
    assert_eq!(counts(db).await?, (1, 1, 1, 2, 1));
    let mail_only = checked(
        verify_and_save(
            &state,
            user,
            setup(Provider::Gmail, "mail-only@example.test", mail)?,
        )
        .await,
    )?;
    assert_eq!(mail_only.children.len(), 1);
    let dav_only = checked(
        verify_and_save(
            &state,
            user,
            setup(
                Provider::Fastmail,
                "dav-only@example.test",
                vec![Selection::Contacts],
            )?,
        )
        .await,
    )?;
    assert_eq!(dav_only.children.len(), 1);
    assert_eq!(counts(db).await?, (3, 2, 2, 3, 3));
    let jobs: Vec<(String, i64)> = sqlx::query_as(
        "SELECT kind,COUNT(*) FROM river_job WHERE kind='sync_imap' GROUP BY kind ORDER BY kind",
    )
    .fetch_all(&state.store.server)
    .await?;
    assert_eq!(jobs, [("sync_imap".into(), 2)]);
    let other = state.store.mailbox(2).await?;
    assert_eq!(counts(&other.db).await?, (0, 0, 0, 0, 0));
    Ok(())
}
