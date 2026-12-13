//! Connected services: mail, CalDAV, CardDAV, Nextcloud and provider groups, one table.

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, SqliteConnection};

use crate::{secrets, storage::Store};

#[derive(
    Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, sqlx::Type, schemars::JsonSchema,
)]
#[serde(rename_all = "lowercase")]
#[sqlx(rename_all = "lowercase")]
pub(crate) enum Kind {
    Mail,
    Caldav,
    Carddav,
    Nextcloud,
    Group,
}

#[derive(
    Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, sqlx::Type, schemars::JsonSchema,
)]
#[serde(rename_all = "lowercase")]
#[sqlx(rename_all = "lowercase")]
pub(crate) enum Security {
    Tls,
    Starttls,
}

/// One row of `accounts`. Secrets stay sealed here; [`open_secret`] and [`open_smtp_secret`]
/// unseal them for the connection that needs them.
#[derive(Clone, Debug, FromRow)]
pub(crate) struct Account {
    pub id: i64,
    #[sqlx(rename = "type")]
    pub kind: Kind,
    pub parent_id: Option<i64>,
    pub label: String,
    pub provider: Option<String>,
    pub email: Option<String>,
    pub url: Option<String>,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub security: Option<Security>,
    pub username: Option<String>,
    pub secret: Option<Vec<u8>>,
    pub smtp_host: Option<String>,
    pub smtp_port: Option<u16>,
    pub smtp_security: Option<Security>,
    pub smtp_username: Option<String>,
    pub smtp_secret: Option<Vec<u8>>,
    pub keyword_mirroring: bool,
    pub sync_interval_seconds: Option<i64>,
    pub next_sync_at: i64,
    pub last_attempt_at: Option<i64>,
    pub last_synced_at: Option<i64>,
    pub last_error: Option<String>,
    pub idle_state: Option<String>,
    pub idle_checked_at: Option<i64>,
    pub generation: i64,
}

impl Account {
    pub(crate) fn current_idle_state(&self) -> Option<String> {
        let ttl = if self.idle_state.as_deref() == Some("polling") {
            390
        } else {
            90
        };
        self.idle_state.clone().filter(|_| {
            self.idle_checked_at
                .is_some_and(|checked| checked >= jiff::Timestamp::now().as_second() - ttl)
        })
    }
}

/// `SELECT <every Account column> FROM accounts <rest>`, composed at compile time.
macro_rules! select {
    ($rest:literal) => {
        concat!(
            "SELECT id,type,parent_id,label,provider,email,url,host,port,security,username,secret,
               smtp_host,smtp_port,smtp_security,smtp_username,smtp_secret,keyword_mirroring,
               sync_interval_seconds,next_sync_at,last_attempt_at,last_synced_at,last_error,
               idle_state,idle_checked_at,generation FROM accounts ",
            $rest
        )
    };
}

pub(crate) async fn list(conn: &mut SqliteConnection) -> Result<Vec<Account>> {
    Ok(sqlx::query_as(select!("ORDER BY id"))
        .fetch_all(conn)
        .await?)
}

pub(crate) async fn list_kind(conn: &mut SqliteConnection, kind: Kind) -> Result<Vec<Account>> {
    Ok(sqlx::query_as(select!("WHERE type=? ORDER BY id"))
        .bind(kind)
        .fetch_all(conn)
        .await?)
}

pub(crate) async fn get(conn: &mut SqliteConnection, id: i64) -> Result<Option<Account>> {
    Ok(sqlx::query_as(select!("WHERE id=?"))
        .bind(id)
        .fetch_optional(conn)
        .await?)
}

/// What a new account needs. Passwords are given in plain text and sealed after the row exists,
/// because the seal is bound to the row id.
#[derive(Default)]
pub(crate) struct NewAccount<'a> {
    pub kind: Option<Kind>,
    pub parent_id: Option<i64>,
    pub label: &'a str,
    pub provider: Option<&'a str>,
    pub email: Option<&'a str>,
    pub url: Option<&'a str>,
    pub host: Option<&'a str>,
    pub port: Option<u16>,
    pub security: Option<Security>,
    pub username: Option<&'a str>,
    pub password: Option<&'a [u8]>,
    pub smtp_host: Option<&'a str>,
    pub smtp_port: Option<u16>,
    pub smtp_security: Option<Security>,
    pub smtp_username: Option<&'a str>,
    pub smtp_password: Option<&'a [u8]>,
    pub keyword_mirroring: bool,
    pub sync_interval_seconds: Option<i64>,
}

pub(crate) async fn insert(
    conn: &mut SqliteConnection,
    store: &Store,
    user: i64,
    new: NewAccount<'_>,
) -> Result<i64> {
    let kind = new.kind.context("an account needs a type")?;
    let id: i64 = sqlx::query_scalar(
        "INSERT INTO accounts(type,parent_id,label,provider,email,url,host,port,security,username,
           smtp_host,smtp_port,smtp_security,smtp_username,keyword_mirroring,sync_interval_seconds)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id",
    )
    .bind(kind)
    .bind(new.parent_id)
    .bind(new.label)
    .bind(new.provider)
    .bind(new.email)
    .bind(new.url)
    .bind(new.host)
    .bind(new.port)
    .bind(new.security)
    .bind(new.username)
    .bind(new.smtp_host)
    .bind(new.smtp_port)
    .bind(new.smtp_security)
    .bind(new.smtp_username)
    .bind(new.keyword_mirroring)
    .bind(new.sync_interval_seconds)
    .fetch_one(&mut *conn)
    .await?;
    if let Some(password) = new.password {
        set_secret(conn, store, user, id, password).await?;
    }
    if let Some(password) = new.smtp_password {
        set_smtp_secret(conn, store, user, id, password).await?;
    }
    Ok(id)
}

/// Replace an account in the caller's write transaction. Omitted credentials keep the
/// existing sealed value for the same endpoint. Removing SMTP clears its secret as well.
pub(crate) async fn update(
    conn: &mut SqliteConnection,
    store: &Store,
    user: i64,
    old: &Account,
    new: NewAccount<'_>,
) -> Result<bool> {
    anyhow::ensure!(new.kind == Some(old.kind), "account type cannot change");
    let endpoint_changed = old.host.as_deref() != new.host
        || old.port != new.port
        || old.security != new.security
        || old.username.as_deref() != new.username
        || old.url.as_deref() != new.url;
    let smtp_changed = old.smtp_host.as_deref() != new.smtp_host
        || old.smtp_port != new.smtp_port
        || old.smtp_security != new.smtp_security
        || old.smtp_username.as_deref() != new.smtp_username;
    anyhow::ensure!(
        !endpoint_changed || new.password.is_some(),
        "missing replacement login"
    );
    anyhow::ensure!(
        !smtp_changed || new.smtp_host.is_none() || new.smtp_password.is_some(),
        "missing replacement SMTP login"
    );
    let changed = endpoint_changed
        || smtp_changed
        || new
            .password
            .is_some_and(|p| open_secret(store, user, old).as_deref().ok() != Some(p))
        || new
            .smtp_password
            .is_some_and(|p| open_smtp_secret(store, user, old).as_deref().ok() != Some(p));
    let updated = sqlx::query(
        "UPDATE accounts SET parent_id=?,label=?,provider=?,email=?,url=?,host=?,port=?,security=?,username=?,
            smtp_host=?,smtp_port=?,smtp_security=?,smtp_username=?,
            smtp_secret=CASE WHEN ? IS NULL THEN NULL ELSE smtp_secret END,
            keyword_mirroring=?,sync_interval_seconds=?,generation=generation+?,
            next_sync_at=CASE WHEN ? OR sync_interval_seconds IS NOT ? THEN 0 ELSE next_sync_at END,
            last_attempt_at=CASE WHEN ? THEN NULL ELSE last_attempt_at END,
            last_synced_at=CASE WHEN ? THEN NULL ELSE last_synced_at END,
            last_error=CASE WHEN ? THEN NULL ELSE last_error END,
            idle_state=CASE WHEN ? THEN NULL ELSE idle_state END,
            idle_checked_at=CASE WHEN ? THEN NULL ELSE idle_checked_at END
         WHERE id=? AND generation=? AND type=? AND parent_id IS ? AND label=? AND email IS ?
            AND sync_interval_seconds IS ? AND keyword_mirroring=?",
    )
    .bind(new.parent_id).bind(new.label).bind(new.provider).bind(new.email)
    .bind(new.url).bind(new.host).bind(new.port).bind(new.security).bind(new.username)
    .bind(new.smtp_host).bind(new.smtp_port).bind(new.smtp_security).bind(new.smtp_username)
    .bind(new.smtp_host).bind(new.keyword_mirroring).bind(new.sync_interval_seconds)
    .bind(changed).bind(changed).bind(new.sync_interval_seconds)
    .bind(changed).bind(changed).bind(changed).bind(changed).bind(changed)
    .bind(old.id).bind(old.generation).bind(old.kind).bind(old.parent_id).bind(&old.label)
    .bind(&old.email).bind(old.sync_interval_seconds).bind(old.keyword_mirroring)
    .execute(&mut *conn).await?.rows_affected() != 0;
    if updated {
        if let Some(password) = new.password {
            set_secret(conn, store, user, old.id, password).await?;
        }
        if let Some(password) = new.smtp_password {
            set_smtp_secret(conn, store, user, old.id, password).await?;
        }
    }
    Ok(updated)
}

/// Claim the current mail login for a scheduled or interactive attempt. With `default_interval`,
/// the attempt also sets when the next scheduled one is due: the account's own interval from now,
/// or that default.
pub(crate) async fn start_mail_sync(
    conn: &mut SqliteConnection,
    id: i64,
    generation: i64,
    default_interval: Option<i64>,
) -> Result<bool> {
    Ok(sqlx::query(
        "UPDATE accounts SET last_attempt_at=unixepoch(),
        next_sync_at=CASE WHEN ? IS NULL THEN next_sync_at
          ELSE unixepoch()+coalesce(sync_interval_seconds,?) END
        WHERE type='mail' AND id=? AND generation=?",
    )
    .bind(default_interval)
    .bind(default_interval)
    .bind(id)
    .bind(generation)
    .execute(conn)
    .await?
    .rows_affected()
        != 0)
}

/// Only a result for the current login may change the account's health.
pub(crate) async fn finish_mail_sync(
    conn: &mut SqliteConnection,
    id: i64,
    generation: i64,
    error: Option<&str>,
) -> Result<bool> {
    let current = sqlx::query(
        "UPDATE accounts SET last_error=?,
        last_synced_at=CASE WHEN ? IS NULL THEN unixepoch() ELSE last_synced_at END
        WHERE type='mail' AND id=? AND generation=?",
    )
    .bind(error)
    .bind(error)
    .bind(id)
    .bind(generation)
    .execute(&mut *conn)
    .await?
    .rows_affected()
        != 0;
    if current {
        // The account's sync health changed: clients refresh their connection status.
        crate::live::publish(conn, crate::live::Topic::Connection).await?;
    }
    Ok(current)
}

pub(crate) async fn set_idle_state(
    conn: &mut SqliteConnection,
    id: i64,
    generation: i64,
    state: &str,
) -> Result<bool> {
    let before: Option<Option<String>> = sqlx::query_scalar(
        "SELECT idle_state FROM accounts WHERE type='mail' AND id=? AND generation=?",
    )
    .bind(id)
    .bind(generation)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(before) = before else {
        return Ok(false);
    };
    sqlx::query(
        "UPDATE accounts SET idle_state=?,idle_checked_at=unixepoch()
        WHERE type='mail' AND id=? AND generation=?",
    )
    .bind(state)
    .bind(id)
    .bind(generation)
    .execute(&mut *conn)
    .await?;
    // The health check repeats every few seconds; only a new state is news to clients.
    if before.as_deref() != Some(state) {
        crate::live::publish(conn, crate::live::Topic::Connection).await?;
    }
    Ok(true)
}

fn scope(id: i64) -> String {
    format!("account:{id}")
}

fn smtp_scope(id: i64) -> String {
    format!("account-smtp:{id}")
}

pub(crate) async fn set_secret(
    conn: &mut SqliteConnection,
    store: &Store,
    user: i64,
    id: i64,
    plain: &[u8],
) -> Result<()> {
    let sealed = secrets::seal(store.root(), user, &scope(id), plain)?;
    sqlx::query("UPDATE accounts SET secret=? WHERE id=?")
        .bind(sealed)
        .bind(id)
        .execute(conn)
        .await?;
    Ok(())
}

pub(crate) async fn set_smtp_secret(
    conn: &mut SqliteConnection,
    store: &Store,
    user: i64,
    id: i64,
    plain: &[u8],
) -> Result<()> {
    let sealed = secrets::seal(store.root(), user, &smtp_scope(id), plain)?;
    sqlx::query("UPDATE accounts SET smtp_secret=? WHERE id=?")
        .bind(sealed)
        .bind(id)
        .execute(conn)
        .await?;
    Ok(())
}

/// The account's login secret: an IMAP password, or the JSON DAV login. Errors never carry it.
pub(crate) fn open_secret(store: &Store, user: i64, account: &Account) -> Result<Vec<u8>> {
    let sealed = account
        .secret
        .as_deref()
        .context("the account has no stored login")?;
    secrets::open(store.root(), user, &scope(account.id), sealed)
}

pub(crate) fn open_smtp_secret(store: &Store, user: i64, account: &Account) -> Result<Vec<u8>> {
    let sealed = account
        .smtp_secret
        .as_deref()
        .context("the account has no stored SMTP login")?;
    secrets::open(store.root(), user, &smtp_scope(account.id), sealed)
}

/// Delete an account and everything under it: child accounts, folders, mail copies, collections.
/// Configuration keys that named a deleted row fall back to their defaults.
pub(crate) async fn delete(conn: &mut SqliteConnection, id: i64) -> Result<bool> {
    let deleted = sqlx::query("DELETE FROM accounts WHERE id=?")
        .bind(id)
        .execute(&mut *conn)
        .await?
        .rows_affected()
        != 0;
    if deleted {
        clear_dangling_defaults(conn).await?;
    }
    Ok(deleted)
}

/// Remove the configuration keys that hold the id of a row that no longer exists: the default
/// mail account, calendar and address book. Call it after deleting accounts or collections.
pub(crate) async fn clear_dangling_defaults(conn: &mut SqliteConnection) -> Result<()> {
    sqlx::query(
        "DELETE FROM configuration WHERE
           (key='mail.compose.defaultAccount'
             AND CAST(value AS INTEGER) NOT IN (SELECT id FROM accounts))
           OR (key IN ('calendar.defaultCalendar','calendar.defaultAddressBook')
             AND CAST(value AS INTEGER) NOT IN (SELECT id FROM collections))",
    )
    .execute(conn)
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn replacing_a_login_fences_updates_sync_and_idle() -> Result<()> {
        let root = tempfile::tempdir()?;
        let store = Store::open(root.path().into()).await?;
        let user = store.provision("owner").await?;
        let mailbox = store.mailbox(user).await?;
        let mut tx = mailbox.db.begin().await?;
        let input = |label, password| NewAccount {
            kind: Some(Kind::Mail),
            label,
            password,
            host: Some("imap.example.test"),
            smtp_host: Some("smtp.example.test"),
            ..Default::default()
        };
        let id = insert(&mut tx, &store, user, input("one", Some(b"fixture"))).await?;
        let row = get(&mut tx, id).await?.unwrap();
        let mut rename = input("two", None);
        rename.keyword_mirroring = true;
        assert!(update(&mut tx, &store, user, &row, rename).await?);
        let renamed = get(&mut tx, id).await?.unwrap();
        assert_eq!(renamed.generation, row.generation);
        assert!(renamed.keyword_mirroring);
        let mut change = input("two", Some(b"changed"));
        change.smtp_password = Some(b"outgoing");
        assert!(update(&mut tx, &store, user, &renamed, change).await?);
        let latest = get(&mut tx, id).await?.unwrap();
        assert_eq!(latest.generation, 2);
        assert!(open_secret(&store, user, &latest)? == b"changed");
        assert!(open_smtp_secret(&store, user, &latest)? == b"outgoing");
        assert!(!update(&mut tx, &store, user, &renamed, input("stale", None)).await?);
        assert!(!start_mail_sync(&mut tx, id, 1, Some(300)).await?);
        assert!(!finish_mail_sync(&mut tx, id, 1, Some("failed")).await?);
        assert!(!set_idle_state(&mut tx, id, 1, "idle").await?);
        // One folder's sync leaves the schedule; a pass of every folder sets the next one.
        assert!(start_mail_sync(&mut tx, id, 2, None).await?);
        assert_eq!(get(&mut tx, id).await?.unwrap().next_sync_at, 0);
        assert!(start_mail_sync(&mut tx, id, 2, Some(300)).await?);
        assert!(get(&mut tx, id).await?.unwrap().next_sync_at > 300);
        assert!(finish_mail_sync(&mut tx, id, 2, None).await?);
        assert!(set_idle_state(&mut tx, id, 2, "idle").await?);
        Ok(())
    }

    #[tokio::test]
    async fn accounts_seal_secrets_per_row_and_clear_default_keys_on_delete() -> Result<()> {
        let root = tempfile::tempdir()?;
        let store = Store::open(root.path().into()).await?;
        let db = sqlx::SqlitePool::connect("sqlite::memory:").await?;
        sqlx::migrate!("./migrations/user").run(&db).await?;
        let mut conn = db.acquire().await?;
        let id = insert(
            &mut conn,
            &store,
            7,
            NewAccount {
                kind: Some(Kind::Mail),
                label: "Fixture mail",
                email: Some("reader@example.test"),
                host: Some("mail.example.test"),
                port: Some(993),
                security: Some(Security::Tls),
                username: Some("reader"),
                password: Some(b"synthetic-password"),
                ..NewAccount::default()
            },
        )
        .await?;
        let account = get(&mut conn, id).await?.context("inserted account")?;
        assert_eq!(account.kind, Kind::Mail);
        assert_eq!(open_secret(&store, 7, &account)?, b"synthetic-password");
        assert!(open_secret(&store, 8, &account).is_err());
        sqlx::query(
            "INSERT INTO configuration(key,value) VALUES ('mail.compose.defaultAccount',?)",
        )
        .bind(id.to_string())
        .execute(&mut *conn)
        .await?;
        // A Nextcloud parent's calendar, set as the default, goes with the parent.
        let cloud = insert(
            &mut conn,
            &store,
            7,
            NewAccount {
                kind: Some(Kind::Nextcloud),
                label: "Fixture cloud",
                url: Some("https://cloud.example.test/"),
                ..NewAccount::default()
            },
        )
        .await?;
        let calendar = insert(
            &mut conn,
            &store,
            7,
            NewAccount {
                kind: Some(Kind::Caldav),
                parent_id: Some(cloud),
                label: "Fixture cloud",
                url: Some("https://cloud.example.test/remote.php/dav/"),
                ..NewAccount::default()
            },
        )
        .await?;
        let collection: i64 = sqlx::query_scalar(
            "INSERT INTO collections(account_id,kind,url,name)
             VALUES (?,'calendar','https://cloud.example.test/cal/','Work') RETURNING id",
        )
        .bind(calendar)
        .fetch_one(&mut *conn)
        .await?;
        sqlx::query("INSERT INTO configuration(key,value) VALUES ('calendar.defaultCalendar',?)")
            .bind(collection.to_string())
            .execute(&mut *conn)
            .await?;
        assert!(delete(&mut conn, cloud).await?);
        let remaining: Vec<String> = sqlx::query_scalar("SELECT key FROM configuration")
            .fetch_all(&mut *conn)
            .await?;
        assert_eq!(remaining, ["mail.compose.defaultAccount"]);
        assert!(delete(&mut conn, id).await?);
        let keys: i64 = sqlx::query_scalar("SELECT count(*) FROM configuration")
            .fetch_one(&mut *conn)
            .await?;
        assert_eq!(keys, 0);
        Ok(())
    }
}
