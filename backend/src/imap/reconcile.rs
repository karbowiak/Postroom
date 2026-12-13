use std::collections::{BTreeMap, BTreeSet, HashMap};

use anyhow::{Result, ensure};
use async_imap::{
    Session,
    imap_proto::{AttributeValue, MailboxDatum, NameAttribute, Response},
};
use base64::{Engine as _, engine::general_purpose::STANDARD_NO_PAD};
use mail_parser::{HeaderName, MessageParser, PartKind};
use sha2::{Digest, Sha256};
use sqlx::{FromRow, Sqlite, SqlitePool, Transaction};

use crate::db::{accounts, configuration, work};

use super::{
    FolderOverrides, Service, SyncStats,
    transport::{
        CommandRejected, FolderStatus, Wire, capabilities, command, examine, folder_status, search,
    },
};

const FLAGS_BATCH: usize = 200;
/// Every folder gets a full pass this often (seconds): every message's flags read again, in case a
/// server's mod-sequences missed a change, and on a server without CONDSTORE the flag changes the
/// scheduled check cannot see. Between full passes a folder is read only when it changed.
const FULL_SYNC_EVERY: i64 = 24 * 60 * 60;
/// Placements removed in one write transaction, so a folder that lost many messages does not
/// hold the mailbox's write lock while it deletes them all.
const DELETE_BATCH: usize = 500;
/// The message bytes saved in one write transaction (a larger message is saved alone).
const SAVE_BATCH_BYTES: usize = 1024 * 1024;
const BODY_LIMIT: usize = 10 * 1024 * 1024;
const HEADER_LIMIT: usize = 128 * 1024;

pub(crate) struct Folder {
    pub(crate) wire: String,
    pub(crate) name: String,
    pub(crate) delimiter: Option<String>,
    pub(crate) selectable: bool,
    pub(crate) special_use: Option<&'static str>,
    pub(crate) role: Option<&'static str>,
}

/// How a pass reads a folder.
#[derive(Clone, Copy)]
struct Mode {
    /// The server has CONDSTORE: STATUS reports the folder's HIGHESTMODSEQ, and a pass reads only
    /// the messages that changed since the last one.
    condstore: bool,
    /// The scheduled check: STATUS decides whether the folder is read, also without CONDSTORE.
    check: bool,
}

pub(super) async fn run(
    db: &SqlitePool,
    service: &Service,
    session: &mut Session<impl Wire>,
    mut lock: Option<&mut super::SyncLock>,
    scope: super::SyncScope,
) -> Result<SyncStats> {
    // The sync lock keeps a second sync out for the whole run, so two snapshots cannot prune
    // each other's state. Between folders the account lock may pass to a waiting action.
    let capabilities = capabilities(session).await?;
    let condstore = capabilities.contains("CONDSTORE");
    if let super::SyncScope::Folder(id) = scope
        && let Some(wire) = selectable_path(db, service.id, id).await?
    {
        if let Some(lock) = lock.as_deref_mut() {
            lock.yield_to_waiters().await?;
        }
        let mode = Mode {
            condstore,
            check: false,
        };
        match sync_folder(db, service, session, id, &wire, mode, lock.as_deref_mut()).await {
            Ok((remote, imported)) => {
                return Ok(SyncStats {
                    folders_synced: 1,
                    messages_remote: remote,
                    messages_imported: imported,
                    ..SyncStats::default()
                });
            }
            // The server has no folder by that name now, such as after a rename in another
            // client: list the folders again and check every one.
            Err(error) if error.downcast_ref::<CommandRejected>().is_some() => {}
            Err(error) => return Err(error),
        }
    }
    let mode = Mode {
        condstore,
        check: scope != super::SyncScope::Account,
    };
    let mut folders = list(session, capabilities.contains("SPECIAL-USE")).await?;
    let overrides = serde_json::from_str(&service.folder_overrides)?;
    assign_roles(&mut folders, &overrides);
    folders.sort_by_key(|folder| folder.role != Some("inbox"));
    let folders = save_folders(db, service, folders).await?;
    let mut stats = SyncStats {
        folders_discovered: folders.len(),
        every_folder: true,
        ..SyncStats::default()
    };
    let mut rejected = false;
    for (id, folder) in folders.into_iter().filter(|(_, folder)| folder.selectable) {
        if let Some(lock) = lock.as_deref_mut() {
            lock.yield_to_waiters().await?;
        }
        match sync_folder(
            db,
            service,
            session,
            id,
            &folder.wire,
            mode,
            lock.as_deref_mut(),
        )
        .await
        {
            Ok((remote, imported)) => {
                stats.folders_synced += 1;
                stats.messages_remote += remote;
                stats.messages_imported += imported;
            }
            Err(error) if error.downcast_ref::<CommandRejected>().is_some() => {
                rejected = true;
            }
            Err(error) => return Err(error),
        }
    }
    ensure!(
        !rejected,
        "one or more IMAP folders could not be synchronized"
    );
    Ok(stats)
}

pub(crate) async fn discover(session: &mut Session<impl Wire>) -> Result<Vec<Folder>> {
    let special_use = capabilities(session).await?.contains("SPECIAL-USE");
    list(session, special_use).await
}

async fn list(session: &mut Session<impl Wire>, special_use: bool) -> Result<Vec<Folder>> {
    let mut folders = BTreeMap::new();
    let mut collect = |response: &Response<'_>| {
        if let Response::MailboxData(MailboxDatum::List(item)) = response {
            let wire = if item.name.eq_ignore_ascii_case("INBOX") {
                "INBOX".to_owned()
            } else {
                item.name.to_string()
            };
            ensure!(!wire.is_empty(), "IMAP listed an empty folder name");
            let mut selectable = true;
            let mut special_use = None;
            for attribute in &item.name_attributes {
                match attribute {
                    NameAttribute::NoSelect => selectable = false,
                    NameAttribute::Extension(value)
                        if value.eq_ignore_ascii_case("\\NonExistent") =>
                    {
                        selectable = false
                    }
                    NameAttribute::Archive => special_use = Some("archive"),
                    NameAttribute::Drafts => special_use = Some("drafts"),
                    NameAttribute::Junk => special_use = Some("junk"),
                    NameAttribute::Sent => special_use = Some("sent"),
                    NameAttribute::Trash => special_use = Some("trash"),
                    NameAttribute::All => special_use = Some("all"),
                    NameAttribute::Flagged => special_use = Some("flagged"),
                    _ => {}
                }
            }
            folders.insert(
                wire.clone(),
                Folder {
                    name: decode_name(&wire),
                    wire,
                    delimiter: item.delimiter.as_deref().map(str::to_owned),
                    selectable,
                    special_use,
                    role: None,
                },
            );
        }
        Ok(())
    };
    let request = if special_use {
        "LIST \"\" \"*\" RETURN (SPECIAL-USE)"
    } else {
        "LIST \"\" \"*\""
    };
    command(session, request, &mut collect).await?;
    Ok(folders.into_values().collect())
}

// Keep IMAP's wire name for commands and use decoded modified UTF-7 in the API.
fn decode_name(wire: &str) -> String {
    fn decode(wire: &str) -> Option<String> {
        let mut output = String::new();
        let mut rest = wire;
        while let Some((before, after)) = rest.split_once('&') {
            output.push_str(before);
            let (encoded, tail) = after.split_once('-')?;
            if encoded.is_empty() {
                output.push('&');
            } else {
                let bytes = STANDARD_NO_PAD.decode(encoded.replace(',', "/")).ok()?;
                let (pairs, remainder) = bytes.as_chunks::<2>();
                if !remainder.is_empty() {
                    return None;
                }
                let words: Vec<_> = pairs.iter().copied().map(u16::from_be_bytes).collect();
                output.push_str(&String::from_utf16(&words).ok()?);
            }
            rest = tail;
        }
        output.push_str(rest);
        Some(output)
    }
    decode(wire).unwrap_or_else(|| wire.to_owned())
}

/// A folder name compared with the common role names: lowercase, without spaces, hyphens or underscores.
fn common_name(name: &str) -> String {
    name.chars()
        .filter(|c| !matches!(c, ' ' | '-' | '_'))
        .flat_map(char::to_lowercase)
        .collect()
}

/// Gives each role at most one folder per account: a user override, then the folder's SPECIAL-USE
/// flag, then a top-level folder with a common name. The stored role is what every mail view,
/// action and MCP tool uses to find Sent, Archive, Junk, Trash, Drafts and the provider Outbox.
pub(crate) fn assign_roles(folders: &mut [Folder], overrides: &FolderOverrides) {
    for folder in folders.iter_mut().filter(|folder| folder.selectable) {
        if folder.wire == "INBOX" {
            folder.role = Some("inbox");
        }
    }
    for role in ["archive", "drafts", "sent", "trash", "junk"] {
        if let Some(path) = overrides.for_role(role)
            && let Some(folder) = folders
                .iter_mut()
                .find(|f| f.selectable && f.role.is_none() && f.wire == path)
        {
            folder.role = Some(role);
        }
    }
    for (role, common_names) in [
        ("archive", &["archive", "archives"][..]),
        ("drafts", &["drafts", "draft"][..]),
        ("junk", &["junk", "spam", "bulkmail", "junkmail"][..]),
        (
            "sent",
            &["sent", "sentitems", "sentmail", "sentmessages"][..],
        ),
        (
            "trash",
            &["trash", "deleteditems", "deletedmessages", "bin", "deleted"][..],
        ),
        ("outbox", &["outbox"][..]),
    ] {
        if folders.iter().any(|f| f.role == Some(role)) {
            continue;
        }
        let best = folders
            .iter_mut()
            .filter(|f| f.selectable && f.role.is_none())
            .filter_map(|folder| {
                let root = folder
                    .delimiter
                    .as_deref()
                    .is_none_or(|d| !folder.name.contains(d));
                let rank = if folder.special_use == Some(role) {
                    2
                } else if root && common_names.contains(&common_name(&folder.name).as_str()) {
                    1
                } else {
                    return None;
                };
                Some((rank, folder))
            })
            .max_by_key(|(rank, _)| *rank);
        if let Some((_, folder)) = best {
            folder.role = Some(role);
        }
    }
}

/// Persist choices on folders and recompute effective roles before the next sync.
pub(crate) async fn set_overrides(
    conn: &mut sqlx::SqliteConnection,
    account: i64,
    overrides: &FolderOverrides,
) -> Result<()> {
    sqlx::query("UPDATE folders SET role_override=NULL WHERE account_id=?")
        .bind(account)
        .execute(&mut *conn)
        .await?;
    for (role, path) in overrides.paths() {
        // A newly created account has no LIST snapshot yet. Only LIST can mark it selectable.
        sqlx::query(
            "INSERT INTO folders(account_id,path,name,selectable,role_override) VALUES (?,?,?,0,?)
             ON CONFLICT(account_id,path) DO UPDATE SET role_override=excluded.role_override",
        )
        .bind(account)
        .bind(path)
        .bind(decode_name(path))
        .bind(role)
        .execute(&mut *conn)
        .await?;
    }
    #[derive(FromRow)]
    struct SavedFolder {
        path: String,
        name: String,
        delimiter: Option<String>,
        selectable: bool,
        special_use: Option<String>,
    }
    let rows: Vec<SavedFolder> = sqlx::query_as("SELECT path,name,delimiter,selectable,special_use FROM folders WHERE account_id=? ORDER BY path")
        .bind(account).fetch_all(&mut *conn).await?;
    let mut folders: Vec<_> = rows
        .into_iter()
        .map(|row| Folder {
            wire: row.path,
            name: row.name,
            delimiter: row.delimiter,
            selectable: row.selectable,
            special_use: ["archive", "drafts", "junk", "sent", "trash"]
                .into_iter()
                .find(|&role| row.special_use.as_deref() == Some(role)),
            role: None,
        })
        .collect();
    assign_roles(&mut folders, overrides);
    for folder in folders {
        sqlx::query("UPDATE folders SET role=? WHERE account_id=? AND path=?")
            .bind(folder.role)
            .bind(account)
            .bind(folder.wire)
            .execute(&mut *conn)
            .await?;
    }
    Ok(())
}

/// The IMAP path of the account's folder `id`, while it is selectable.
async fn selectable_path(db: &SqlitePool, account: i64, id: i64) -> Result<Option<String>> {
    Ok(
        sqlx::query_scalar("SELECT path FROM folders WHERE id=? AND account_id=? AND selectable")
            .bind(id)
            .bind(account)
            .fetch_optional(db)
            .await?,
    )
}

async fn fenced<'a>(db: &'a SqlitePool, service: &Service) -> Result<Transaction<'a, Sqlite>> {
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    let current = accounts::get(&mut tx, service.id)
        .await?
        .is_some_and(|row| {
            row.kind == accounts::Kind::Mail && row.generation == service.generation
        });
    ensure!(current, "IMAP connection settings changed during sync");
    Ok(tx)
}

async fn save_folders(
    db: &SqlitePool,
    service: &Service,
    folders: Vec<Folder>,
) -> Result<Vec<(i64, Folder)>> {
    let mut tx = fenced(db, service).await?;
    let old: Vec<(i64, String)> = sqlx::query_as("SELECT id,path FROM folders WHERE account_id=?")
        .bind(service.id)
        .fetch_all(&mut *tx)
        .await?;
    let mut saved = Vec::new();
    let current: BTreeSet<_> = folders.iter().map(|f| f.wire.as_str()).collect();
    let known: BTreeSet<i64> = old.iter().map(|(id, _)| *id).collect();
    // The folder list changed when a folder appeared or disappeared.
    let mut changed = old.iter().any(|(_, wire)| !current.contains(wire.as_str()));
    for (id, _) in old
        .iter()
        .filter(|(_, wire)| !current.contains(wire.as_str()))
    {
        sqlx::query("DELETE FROM folders WHERE id=?")
            .bind(id)
            .execute(&mut *tx)
            .await?;
    }
    for folder in folders {
        let id: i64 = sqlx::query_scalar(
            "INSERT INTO folders(account_id,path,name,delimiter,selectable,role,special_use)
             VALUES (?,?,?,?,?,?,?) ON CONFLICT(account_id,path) DO UPDATE SET
               name=excluded.name,delimiter=excluded.delimiter,selectable=excluded.selectable,
               role=excluded.role,special_use=excluded.special_use RETURNING id",
        )
        .bind(service.id)
        .bind(&folder.wire)
        .bind(&folder.name)
        .bind(&folder.delimiter)
        .bind(folder.selectable)
        .bind(folder.role)
        .bind(folder.special_use)
        .fetch_one(&mut *tx)
        .await?;
        if !folder.selectable {
            sqlx::query("DELETE FROM folder_watches WHERE folder_id=?")
                .bind(id)
                .execute(&mut *tx)
                .await?;
            sqlx::query("DELETE FROM placements WHERE folder_id=?")
                .bind(id)
                .execute(&mut *tx)
                .await?;
            sqlx::query("UPDATE folders SET uid_validity=NULL,arrival_high_uid=NULL,message_count=0,synced_at=NULL,full_synced_at=NULL,highest_modseq=NULL WHERE id=?")
                .bind(id).execute(&mut *tx).await?;
        }
        changed |= !known.contains(&id);
        saved.push((id, folder));
    }
    if changed {
        crate::live::publish(&mut *tx, crate::live::Topic::Mail).await?;
    }
    tx.commit().await?;
    Ok(saved)
}

#[derive(FromRow)]
struct Snapshot {
    uid_validity: Option<u32>,
    highest_modseq: Option<i64>,
    /// The UIDNEXT and message count of the STATUS a finished pass started from.
    uid_next: Option<u32>,
    status_messages: Option<u32>,
    message_count: i64,
    /// The last sync of the folder finished, and a full pass happened within FULL_SYNC_EVERY.
    recent: bool,
}

/// The mod-sequence an incremental pass can start from: the folder's last sync finished on
/// the same UIDVALIDITY with a mod-sequence, and a full pass is not due.
fn since(snapshot: &Snapshot, status: &FolderStatus) -> Option<u64> {
    let modseq = u64::try_from(snapshot.highest_modseq?).ok()?;
    (snapshot.recent && snapshot.uid_validity == Some(status.validity) && status.modseq.is_some())
        .then_some(modseq)
}

/// Whether the folder is as its last pass left it, so this pass can end at STATUS. The same
/// UIDVALIDITY, UIDNEXT and message count mean no message arrived or left (a new message raises
/// UIDNEXT, and a removed one lowers the count for good). An unchanged HIGHESTMODSEQ means no flag
/// changed either. A folder without mod-sequences cannot show flag changes, so only the scheduled
/// check ends there, and the folder's daily full pass reads them.
fn unchanged(snapshot: &Snapshot, status: &FolderStatus, check: bool) -> bool {
    let messages = snapshot.recent
        && snapshot.uid_validity == Some(status.validity)
        && snapshot.uid_next == status.uid_next
        && status.messages.is_some()
        && snapshot.status_messages == status.messages;
    let flags = match status.modseq {
        Some(modseq) => snapshot.highest_modseq == i64::try_from(modseq).ok(),
        None => check,
    };
    messages && flags
}

async fn sync_folder(
    db: &SqlitePool,
    service: &Service,
    session: &mut Session<impl Wire>,
    folder: i64,
    wire: &str,
    mode: Mode,
    mut lock: Option<&mut super::SyncLock>,
) -> Result<(i64, usize)> {
    // STATUS first where it can end the pass: on a CONDSTORE server, and in the scheduled check.
    // Without CONDSTORE a requested pass reads the whole folder, as STATUS cannot show flags.
    let status = if mode.condstore || mode.check {
        Some(folder_status(session, wire, mode.condstore).await?)
    } else {
        None
    };
    let snapshot: Snapshot = sqlx::query_as(
        "SELECT uid_validity,highest_modseq,uid_next,status_messages,message_count,
           synced_at IS NOT NULL AND coalesce(full_synced_at,0)>unixepoch()-? AS recent
         FROM folders WHERE id=?",
    )
    .bind(FULL_SYNC_EVERY)
    .bind(folder)
    .fetch_one(db)
    .await?;
    let since = status.as_ref().and_then(|status| since(&snapshot, status));
    if status
        .as_ref()
        .is_some_and(|status| unchanged(&snapshot, status, mode.check))
    {
        // Nothing in the folder changed since its last sync.
        let mut tx = fenced(db, service).await?;
        sqlx::query("UPDATE folders SET synced_at=unixepoch() WHERE id=?")
            .bind(folder)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        return Ok((snapshot.message_count, 0));
    }
    let validity = examine(session, wire).await?;
    let remote = search(session, "ALL").await?;
    let high_uid = remote.last().copied().unwrap_or_default();
    let (cached, baseline) =
        prepare_folder(db, service, folder, validity, &remote, high_uid).await?;
    // An incremental pass reads new UIDs and those whose flags changed since the last sync.
    let changed = match since {
        Some(since)
            if validity == snapshot.uid_validity.unwrap_or_default() && !remote.is_empty() =>
        {
            Some(changed_since(session, since).await?)
        }
        _ => None,
    };
    let wanted = |uid: &u32| {
        changed
            .as_ref()
            .is_none_or(|changed| !cached.contains_key(uid) || changed.contains(uid))
    };
    // Import missing history before newer copies can claim its identities.
    // Keep the usual newest-first order for the remaining work, so refreshing
    // cached flags in a large Inbox does not delay indexing new mail.
    let missing_history = |uid| uid <= baseline && !cached.contains_key(&uid);
    let descending = remote.iter().rev().copied();
    let order: Vec<_> = descending
        .clone()
        .filter(|&uid| missing_history(uid))
        .chain(descending.filter(|&uid| !missing_history(uid)))
        .filter(wanted)
        .collect();
    let mut present = remote.len() as i64;
    let mut imported = 0;
    for uids in order.chunks(FLAGS_BATCH) {
        let metadata = fetch_metadata(session, uids).await?;
        let mut changed_flags = Vec::new();
        let mut new = Vec::new();
        let vanished: Vec<u32> = uids
            .iter()
            .copied()
            .filter(|uid| !metadata.contains_key(uid))
            .collect();
        present -= vanished.len() as i64;
        let forgotten = forget(db, service, folder, validity, &vanished).await?;
        for uid in uids {
            let Some(info) = metadata.get(uid) else {
                continue;
            };
            if let Some(cached) = cached.get(uid) {
                if cached.flags != info.flags {
                    changed_flags.push((*uid, info));
                }
            } else {
                new.push((*uid, info));
            }
        }
        // Flags first: after a handover below, an action may have changed them since this fetch.
        if !changed_flags.is_empty() || forgotten != 0 {
            let mut tx = fenced(db, service).await?;
            for (uid, info) in changed_flags {
                let flags = &info.flags;
                sqlx::query("UPDATE placements SET seen=?,flagged=?,answered=?,draft=?,deleted=?,junk=?,keywords=?
                             WHERE folder_id=? AND uid_validity=? AND uid=?")
                    .bind(flags.seen).bind(flags.flagged).bind(flags.answered).bind(flags.draft)
                    .bind(flags.deleted).bind(flags.junk).bind(&flags.keywords)
                    .bind(folder).bind(validity).bind(uid).execute(&mut *tx).await?;
            }
            crate::live::publish(&mut *tx, crate::live::Topic::Mail).await?;
            tx.commit().await?;
        }
        for batch in body_batches(&new) {
            // A person waiting for the account goes first, between batches rather than folders.
            if let Some(lock) = lock.as_deref_mut() {
                lock.yield_to_waiters().await?;
            }
            let (mut sources, fetched) = read_sources(session, batch).await;
            let missing: Vec<u32> = batch
                .iter()
                .map(|&(uid, _)| uid)
                .filter(|uid| !sources.contains_key(uid))
                .collect();
            let mut messages = Vec::with_capacity(sources.len());
            for &(uid, info) in batch {
                if let Some(source) = sources.remove(&uid) {
                    messages.push((uid, info, parse_message(source, info)?));
                }
            }
            let location = |uid| Location {
                folder,
                validity,
                uid,
            };
            imported +=
                save_messages(db, service, wire == "INBOX", baseline, location, messages).await?;
            // What arrived before a broken connection is kept; the rest waits for the next sync.
            fetched?;
            if !missing.is_empty() {
                ensure!(
                    search(
                        session,
                        &format!("UID {}", uid_set(missing.iter().copied()))
                    )
                    .await?
                    .is_empty(),
                    "IMAP omitted a requested message"
                );
                present -= missing.len() as i64;
            }
        }
    }
    let status = status.filter(|status| status.validity == validity);
    let modseq = status
        .as_ref()
        .and_then(|status| status.modseq)
        .and_then(|modseq| i64::try_from(modseq).ok());
    // The STATUS this pass started from is what the next check compares. A pass without STATUS
    // keeps the last one: it still describes mail that a finished pass has read.
    let mut tx = fenced(db, service).await?;
    sqlx::query(
        "UPDATE folders SET synced_at=unixepoch(),message_count=?,
           arrival_high_uid=MAX(arrival_high_uid,?),highest_modseq=?,
           uid_next=CASE WHEN ? THEN ? ELSE uid_next END,
           status_messages=CASE WHEN ? THEN ? ELSE status_messages END,
           full_synced_at=CASE WHEN ? THEN full_synced_at ELSE unixepoch() END
         WHERE id=? AND uid_validity=?",
    )
    .bind(present)
    .bind(high_uid)
    .bind(modseq)
    .bind(status.is_some())
    .bind(status.as_ref().and_then(|status| status.uid_next))
    .bind(status.is_some())
    .bind(status.as_ref().and_then(|status| status.messages))
    .bind(changed.is_some())
    .bind(folder)
    .bind(validity)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok((present, imported))
}

/// UIDs whose metadata changed after mod-sequence `since` (RFC 7162 CHANGEDSINCE).
async fn changed_since(session: &mut Session<impl Wire>, since: u64) -> Result<BTreeSet<u32>> {
    let mut changed = BTreeSet::new();
    command(
        session,
        &format!("UID FETCH 1:* (UID FLAGS) (CHANGEDSINCE {since})"),
        |response| {
            if let Response::Fetch(_, attributes) = response
                && let Some(uid) = fetch_uid(attributes)
            {
                changed.insert(uid);
            }
            Ok(())
        },
    )
    .await?;
    Ok(changed)
}

#[derive(FromRow)]
struct CachedMessage {
    uid: u32,
    #[sqlx(flatten)]
    flags: Flags,
}

async fn prepare_folder(
    db: &SqlitePool,
    service: &Service,
    folder: i64,
    validity: u32,
    remote: &BTreeSet<u32>,
    high_uid: u32,
) -> Result<(HashMap<u32, CachedMessage>, u32)> {
    // Read the folder's cached messages before taking the write lock: in a large folder (an
    // archive of 74,000) they take about a second to read, and every other writer of the mailbox
    // would wait that long. A message cached or removed meanwhile is settled by the next pass.
    let local: Vec<CachedMessage> = sqlx::query_as(
        "SELECT uid,seen,flagged,answered,draft,deleted,junk,keywords FROM placements
         WHERE folder_id=? AND uid_validity=?",
    )
    .bind(folder)
    .bind(validity)
    .fetch_all(db)
    .await?;
    // Copies from an earlier UIDVALIDITY, which a new UIDVALIDITY leaves, or an interrupted pass
    // left, behind.
    let outdated: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM placements WHERE folder_id=? AND uid_validity<>?)",
    )
    .bind(folder)
    .bind(validity)
    .fetch_one(db)
    .await?;
    let (mut cached, gone): (HashMap<u32, CachedMessage>, Vec<u32>) =
        local
            .into_iter()
            .fold(Default::default(), |(mut cached, mut gone), message| {
                if remote.contains(&message.uid) {
                    cached.insert(message.uid, message);
                } else {
                    gone.push(message.uid);
                }
                (cached, gone)
            });
    let mut tx = fenced(db, service).await?;
    let (old, high): (Option<u32>, Option<u32>) =
        sqlx::query_as("SELECT uid_validity,arrival_high_uid FROM folders WHERE id=?")
            .bind(folder)
            .fetch_one(&mut *tx)
            .await?;
    if old != Some(validity) {
        cached.clear();
    }
    // Arrivals count only above a complete UID snapshot. Empty Inbox and a new UIDVALIDITY are
    // both valid silent baselines.
    // Only finishing a snapshot advances an established baseline, so a
    // lower new UID can still qualify after a partial import of higher UIDs.
    let baseline = if old == Some(validity) {
        high.unwrap_or(high_uid)
    } else {
        high_uid
    };
    // A new UIDVALIDITY also drops the STATUS the next check would compare.
    sqlx::query(
        "UPDATE folders SET uid_validity=?,arrival_high_uid=?,message_count=?,synced_at=NULL,
           uid_next=CASE WHEN uid_validity IS ? THEN uid_next END,
           status_messages=CASE WHEN uid_validity IS ? THEN status_messages END
         WHERE id=?",
    )
    .bind(validity)
    .bind(baseline)
    .bind(remote.len() as i64)
    .bind(validity)
    .bind(validity)
    .bind(folder)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    // The folder now names its new UIDVALIDITY, so its old copies no longer show. Delete them, and
    // the copies that left the folder, a batch at a time.
    let mut removed = 0;
    if outdated || old != Some(validity) {
        loop {
            let mut tx = fenced(db, service).await?;
            let deleted = sqlx::query(
                "DELETE FROM placements WHERE id IN
                   (SELECT id FROM placements WHERE folder_id=? AND uid_validity<>? LIMIT ?)",
            )
            .bind(folder)
            .bind(validity)
            .bind(DELETE_BATCH as i64)
            .execute(&mut *tx)
            .await?
            .rows_affected();
            tx.commit().await?;
            removed += deleted;
            if deleted < DELETE_BATCH as u64 {
                break;
            }
        }
    }
    removed += forget(db, service, folder, validity, &gone).await?;
    if removed != 0 {
        let mut tx = fenced(db, service).await?;
        crate::live::publish(&mut *tx, crate::live::Topic::Mail).await?;
        tx.commit().await?;
    }
    Ok((cached, baseline))
}

/// Deletes the folder's copies of `uids`, DELETE_BATCH in each write transaction, and returns how
/// many it deleted. The caller tells connected clients.
async fn forget(
    db: &SqlitePool,
    service: &Service,
    folder: i64,
    validity: u32,
    uids: &[u32],
) -> Result<u64> {
    let mut removed = 0;
    for batch in uids.chunks(DELETE_BATCH) {
        let mut tx = fenced(db, service).await?;
        removed += sqlx::query(
            "DELETE FROM placements WHERE folder_id=? AND uid_validity=?
               AND uid IN (SELECT value FROM json_each(?))",
        )
        .bind(folder)
        .bind(validity)
        .bind(serde_json::to_string(batch)?)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        tx.commit().await?;
    }
    Ok(removed)
}

#[derive(Default, FromRow, PartialEq)]
struct Flags {
    seen: bool,
    flagged: bool,
    answered: bool,
    draft: bool,
    deleted: bool,
    junk: bool,
    keywords: sqlx::types::Json<Vec<String>>,
}

impl Flags {
    fn parse<'a>(values: impl Iterator<Item = &'a str>) -> Self {
        let mut flags = Self::default();
        for value in values {
            match value.to_ascii_lowercase().as_str() {
                "\\seen" => flags.seen = true,
                "\\flagged" => flags.flagged = true,
                "\\answered" => flags.answered = true,
                "\\draft" => flags.draft = true,
                "\\deleted" => flags.deleted = true,
                "$junk" | "\\junk" => flags.junk = true,
                "\\recent" => {}
                _ => flags.keywords.push(value.to_owned()),
            }
        }
        flags.keywords.sort_unstable();
        flags.keywords.dedup();
        flags
    }
}

struct Metadata {
    flags: Flags,
    size: u32,
    received_at: Option<i64>,
}

fn uid_set(uids: impl IntoIterator<Item = u32>) -> String {
    uids.into_iter()
        .map(|n| n.to_string())
        .collect::<Vec<_>>()
        .join(",")
}

fn fetch_uid(attributes: &[AttributeValue<'_>]) -> Option<u32> {
    attributes.iter().find_map(|attribute| match attribute {
        AttributeValue::Uid(uid) => Some(*uid),
        _ => None,
    })
}

async fn fetch_metadata(
    session: &mut Session<impl Wire>,
    uids: &[u32],
) -> Result<HashMap<u32, Metadata>> {
    let mut found = HashMap::new();
    command(
        session,
        &format!(
            "UID FETCH {} (UID FLAGS RFC822.SIZE INTERNALDATE)",
            uid_set(uids.iter().copied())
        ),
        |response| {
            let Response::Fetch(_, attributes) = response else {
                return Ok(());
            };
            let Some(uid) = fetch_uid(attributes) else {
                return Ok(());
            };
            let mut flags = None;
            let mut size = None;
            let mut received_at = None;
            for attribute in attributes {
                match attribute {
                    AttributeValue::Flags(values) => flags = Some(values),
                    AttributeValue::Rfc822Size(value) => size = Some(*value),
                    AttributeValue::InternalDate(value) => received_at = parse_internal_date(value),
                    _ => {}
                }
            }
            if let (Some(flags), Some(size)) = (flags, size) {
                ensure!(uids.contains(&uid), "unexpected UID in IMAP metadata");
                let flags = Flags::parse(flags.iter().map(|value| value.as_ref()));
                found.insert(
                    uid,
                    Metadata {
                        flags,
                        size,
                        received_at,
                    },
                );
            }
            Ok(())
        },
    )
    .await?;
    let missing: Vec<_> = uids
        .iter()
        .copied()
        .filter(|uid| !found.contains_key(uid))
        .collect();
    if !missing.is_empty() {
        ensure!(
            search(session, &format!("UID {}", uid_set(missing)))
                .await?
                .is_empty(),
            "IMAP omitted requested UID metadata"
        );
    }
    Ok(found)
}

fn parse_internal_date(value: &str) -> Option<i64> {
    let (day, rest) = value.trim().split_once('-')?;
    let (month, rest) = rest.split_once('-')?;
    mail_parser::DateTime::parse_rfc822(&format!("{day} {month} {rest}"))
        .filter(|date| date.is_valid())
        .map(|date| date.to_timestamp())
}

struct Message {
    subject: String,
    sender: String,
    sender_name: String,
    addresses: Vec<Address>,
    in_reply_to: Option<String>,
    /// The conversation root it names (mail_conversation::root), before it is resolved.
    conversation: Option<String>,
    headers: BTreeMap<String, Vec<String>>,
    message_id: Option<String>,
    sent_at: Option<i64>,
    snippet: String,
    text: String,
    body_cached: bool,
    smtp_trace: bool,
    raw_source: Option<Vec<u8>>,
    identity: String,
    attachments: Vec<Attachment>,
}

struct Address {
    role: &'static str,
    position: i64,
    name: String,
    address: String,
}

struct Attachment {
    filename: Option<String>,
    media_type: String,
    content_id: Option<String>,
    inline: bool,
    contents: Vec<u8>,
}

struct FetchedSource {
    bytes: Vec<u8>,
    full: bool,
}

/// Messages a body batch asks for at most, and the bytes it asks for at most: one round trip
/// brings many messages, and a batch stays small enough to hold in memory and to hand the account
/// over between batches within a second or two.
const BODY_BATCH: usize = 50;
const BODY_BATCH_BYTES: usize = 8 * 1024 * 1024;

/// The bytes a message's fetch asks for: the whole message, or the headers of a larger one.
fn fetched_size(info: &Metadata) -> usize {
    if (info.size as usize) <= BODY_LIMIT {
        info.size as usize
    } else {
        HEADER_LIMIT
    }
}

/// New messages in fetch order, in batches of at most BODY_BATCH messages and BODY_BATCH_BYTES (a
/// larger message is a batch of its own).
fn body_batches<'a>(new: &'a [(u32, &'a Metadata)]) -> Vec<&'a [(u32, &'a Metadata)]> {
    let mut batches = Vec::new();
    let (mut start, mut bytes) = (0, 0);
    for (index, (_, info)) in new.iter().enumerate() {
        let size = fetched_size(info);
        if index > start && (index - start == BODY_BATCH || bytes + size > BODY_BATCH_BYTES) {
            batches.push(&new[start..index]);
            (start, bytes) = (index, 0);
        }
        bytes += size;
    }
    if start < new.len() {
        batches.push(&new[start..]);
    }
    batches
}

/// Fetches a batch's sources: whole messages up to BODY_LIMIT in one command, the headers of larger
/// ones in another. The sources that arrived before a command failed come back with its error, so a
/// broken connection keeps what was already read.
async fn read_sources(
    session: &mut Session<impl Wire>,
    batch: &[(u32, &Metadata)],
) -> (HashMap<u32, FetchedSource>, Result<()>) {
    let mut sources = HashMap::new();
    for full in [true, false] {
        let wanted: HashMap<u32, u32> = batch
            .iter()
            .filter(|(_, info)| ((info.size as usize) <= BODY_LIMIT) == full)
            .map(|&(uid, info)| (uid, info.size))
            .collect();
        if wanted.is_empty() {
            continue;
        }
        let uids = uid_set(
            batch
                .iter()
                .map(|&(uid, _)| uid)
                .filter(|uid| wanted.contains_key(uid)),
        );
        let request = if full {
            format!("UID FETCH {uids} (UID BODY.PEEK[]<0.{}>)", BODY_LIMIT + 1)
        } else {
            format!("UID FETCH {uids} (UID BODY.PEEK[HEADER]<0.{HEADER_LIMIT}>)")
        };
        let fetched = command(session, &request, |response| {
            let Response::Fetch(_, attributes) = response else {
                return Ok(());
            };
            let Some((data, header)) = attributes.iter().find_map(|value| match value {
                AttributeValue::BodySection {
                    section,
                    index,
                    data: Some(data),
                } if index.is_none_or(|i| i == 0) => Some((data.as_ref(), section.is_some())),
                _ => None,
            }) else {
                return Ok(());
            };
            let uid = fetch_uid(attributes).filter(|uid| wanted.contains_key(uid));
            ensure!(
                uid.is_some() && full != header,
                "unexpected IMAP body response"
            );
            let uid = uid.unwrap_or_default();
            let limit = if full { BODY_LIMIT } else { HEADER_LIMIT };
            ensure!(data.len() <= limit, "IMAP message exceeded the fetch limit");
            ensure!(
                !full || data.len() == wanted[&uid] as usize,
                "IMAP returned an incomplete message"
            );
            sources.insert(
                uid,
                FetchedSource {
                    bytes: data.to_vec(),
                    full,
                },
            );
            Ok(())
        })
        .await;
        if fetched.is_err() {
            return (sources, fetched);
        }
    }
    (sources, Ok(()))
}

fn parse_message(source: FetchedSource, metadata: &Metadata) -> Result<Message> {
    let FetchedSource {
        bytes,
        full: body_cached,
    } = source;
    let parser = MessageParser::default();
    let parsed = if body_cached {
        parser.parse(&bytes)
    } else {
        parser.parse_headers(&bytes)
    };
    let subject = parsed
        .as_ref()
        .and_then(|m| m.subject())
        .unwrap_or_default()
        .chars()
        .take(4096)
        .collect();
    let sender: String = parsed
        .as_ref()
        .and_then(|m| m.from()?.first()?.address())
        .unwrap_or_default()
        .chars()
        .take(512)
        .collect();
    let sender_name = sender_name(parsed.as_ref(), &sender);
    let mut addresses = Vec::new();
    let mut headers: BTreeMap<String, Vec<String>> = BTreeMap::new();
    if let Some(message) = &parsed {
        let mut positions = HashMap::new();
        for field in message.headers() {
            let name = field.raw_name().to_ascii_lowercase();
            let role = match name.as_str() {
                "to" => "to",
                "cc" => "cc",
                "bcc" => "bcc",
                "reply-to" => "reply_to",
                "from" | "subject" | "date" | "message-id" | "in-reply-to" => continue,
                _ => {
                    headers
                        .entry(name)
                        .or_default()
                        .push(String::from_utf8_lossy(field.raw_value()).trim().to_owned());
                    continue;
                }
            };
            if let Some(list) = field.value().as_address() {
                for mailbox in list.mailboxes() {
                    if let Some(address) = mailbox.address() {
                        let position = positions.entry(role).or_insert(0);
                        addresses.push(Address {
                            role,
                            position: *position,
                            name: mailbox.name().unwrap_or_default().to_owned(),
                            address: address.to_owned(),
                        });
                        *position += 1;
                    }
                }
            }
        }
    }
    let in_reply_to = parsed
        .as_ref()
        .and_then(|m| m.in_reply_to()?.iter().last())
        .map(str::to_owned);
    let message_id: Option<String> = parsed
        .as_ref()
        .and_then(|m| m.message_id())
        .map(|value| value.chars().take(1024).collect());
    let conversation = crate::mail_conversation::root(
        parsed.as_ref().and_then(|m| m.references()?.iter().next()),
        in_reply_to.as_deref(),
        message_id.as_deref(),
    );
    let smtp_trace = parsed
        .as_ref()
        .is_some_and(|message| message.headers().contains(HeaderName::Received));
    let sent_at = parsed
        .as_ref()
        .and_then(|m| m.date())
        .filter(|date| date.is_valid())
        .map(|date| date.to_timestamp())
        .or(metadata.received_at);
    let text: String = parsed
        .as_ref()
        .and_then(|m| m.body_text(0))
        .unwrap_or_default()
        .chars()
        .take(250_000)
        .collect();
    let snippet = text
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(280)
        .collect();
    let attachments = if body_cached {
        parsed
            .iter()
            .flat_map(crate::mail_render::file_parts)
            .filter(|part| !part.is_multipart())
            .map(|part| {
                let disposition = part.content_disposition();
                let content_id = part
                    .content_id()
                    .map(|value| value.chars().take(1024).collect());
                let inline = disposition.is_some_and(|v| v.is_inline())
                    || (disposition.is_none()
                        && (content_id.is_some() || matches!(part.kind(), PartKind::InlineBinary)));
                Attachment {
                    filename: part
                        .attachment_name()
                        .map(|value| value.chars().take(1024).collect()),
                    media_type: part
                        .content_type()
                        .and_then(|value| Some(format!("{}/{}", value.ctype(), value.subtype()?)))
                        .unwrap_or_else(|| "application/octet-stream".into()),
                    content_id,
                    inline,
                    contents: part.decoded().into_owned(),
                }
            })
            .collect()
    } else {
        Vec::new()
    };
    let source_hash = data_encoding::HEXLOWER.encode(&Sha256::digest(&bytes));
    let identity = if body_cached {
        source_hash
    } else {
        format!("header:{}:{source_hash}", metadata.size)
    };
    Ok(Message {
        subject,
        sender,
        sender_name,
        addresses,
        in_reply_to,
        conversation,
        headers,
        message_id,
        sent_at,
        snippet,
        text,
        body_cached,
        smtp_trace,
        raw_source: body_cached.then_some(bytes),
        identity,
        attachments,
    })
}

/// The From header's display name, without control characters; empty when it has none or
/// only repeats the address.
fn sender_name(parsed: Option<&mail_parser::Message<'_>>, address: &str) -> String {
    let name: String = parsed
        .and_then(|m| m.from()?.first()?.name())
        .unwrap_or_default()
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(256)
        .collect();
    let name = name.trim().trim_matches(['"', '\'']).trim();
    if name.eq_ignore_ascii_case(address) {
        String::new()
    } else {
        name.to_owned()
    }
}

struct Location {
    folder: i64,
    validity: u32,
    uid: u32,
}

/// Saves a batch of fetched messages, SAVE_BATCH_BYTES of them in each write transaction, so a
/// batch of large messages does not hold the mailbox's write lock while it writes them all. Each
/// message has a savepoint: a copy another import placed first rolls back alone, with the logical
/// row and work it created. The local copy itself is the durable checkpoint: missing UIDs are
/// found by set difference, even when a previous run imported higher UIDs first. Connected clients
/// hear of the batch once.
async fn save_messages(
    db: &SqlitePool,
    service: &Service,
    inbox: bool,
    baseline: u32,
    location: impl Fn(u32) -> Location,
    messages: Vec<(u32, &Metadata, Message)>,
) -> Result<usize> {
    let mut saved = 0;
    let mut rest = messages.into_iter().peekable();
    while rest.peek().is_some() {
        let mut tx = fenced(db, service).await?;
        // Every message is embedded for search. Tagging and highlights follow the Inbox copies
        // (search_ai::queue::queue_inbox), so an imported archive costs no model requests.
        let work = [(
            work::Kind::Embed,
            configuration::generation(&mut tx, "ai.embeddings").await?,
        )];
        let now = jiff::Timestamp::now().as_second();
        let mut bytes = 0;
        while let Some((uid, metadata, message)) = rest.next_if(|(_, metadata, _)| {
            bytes == 0 || bytes + fetched_size(metadata) <= SAVE_BATCH_BYTES
        }) {
            bytes += fetched_size(metadata).max(1);
            let mut copy = sqlx::Acquire::begin(&mut tx).await?;
            let candidate = inbox && uid > baseline;
            if save_message(
                &mut copy,
                service,
                location(uid),
                metadata,
                &message,
                candidate,
                &work,
                now,
            )
            .await?
            {
                copy.commit().await?;
                saved += 1;
            } else {
                copy.rollback().await?;
            }
        }
        if rest.peek().is_none() && saved > 0 {
            crate::live::publish(&mut *tx, crate::live::Topic::Mail).await?;
        }
        tx.commit().await?;
    }
    Ok(saved)
}

/// Saves one message and its copy; false when another import placed this copy first.
#[allow(clippy::too_many_arguments)]
async fn save_message(
    tx: &mut sqlx::SqliteConnection,
    service: &Service,
    Location {
        folder,
        validity,
        uid,
    }: Location,
    metadata: &Metadata,
    message: &Message,
    candidate: bool,
    work: &[(work::Kind, i64)],
    now: i64,
) -> Result<bool> {
    let inserted = sqlx::query_scalar::<_, i64>(
        "INSERT INTO messages(identity,message_id,in_reply_to,subject,from_name,from_address,
          sent_at,size,snippet,text,has_attachments,body_cached,smtp_trace,headers)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(identity) DO NOTHING RETURNING id",
    )
    .bind(&message.identity)
    .bind(&message.message_id)
    .bind(&message.in_reply_to)
    .bind(&message.subject)
    .bind(&message.sender_name)
    .bind(&message.sender)
    .bind(message.sent_at)
    .bind(metadata.size)
    .bind(&message.snippet)
    .bind(&message.text)
    .bind(message.attachments.iter().any(|part| !part.inline))
    .bind(message.body_cached)
    .bind(message.smtp_trace)
    .bind(sqlx::types::Json(&message.headers))
    .fetch_optional(&mut *tx)
    .await?;
    let id = if let Some(id) = inserted {
        save_content(&mut *tx, id, message).await?;
        crate::mail_conversation::assign(
            &mut *tx,
            id,
            message.message_id.as_deref(),
            message.conversation.clone(),
        )
        .await?;
        let target = format!("message:{id}");
        for &(kind, generation) in work {
            work::enqueue(&mut *tx, kind, &target, generation, now).await?;
        }
        if candidate {
            work::enqueue(
                &mut *tx,
                work::Kind::Notify,
                &target,
                service.generation,
                now,
            )
            .await?;
        }
        id
    } else {
        sqlx::query_scalar("SELECT id FROM messages WHERE identity=?")
            .bind(&message.identity)
            .fetch_one(&mut *tx)
            .await?
    };
    let flags = &metadata.flags;
    let placed = sqlx::query(
        "INSERT INTO placements(message_id,folder_id,uid_validity,uid,sent_at,seen,flagged,answered,draft,deleted,junk,keywords)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(folder_id,uid_validity,uid) DO NOTHING",
    )
    .bind(id).bind(folder).bind(validity).bind(uid).bind(message.sent_at)
    .bind(flags.seen).bind(flags.flagged).bind(flags.answered).bind(flags.draft)
    .bind(flags.deleted).bind(flags.junk).bind(&flags.keywords)
    .execute(&mut *tx).await?.rows_affected();
    // A copy in the Inbox, new mail or mail moved there, is tagged and highlighted.
    if placed != 0 {
        crate::search_ai::queue::queue_inbox(&mut *tx, id, folder).await?;
    }
    // A new Inbox arrival is a delivery Postroom saw: its headers can verify the sender later.
    if placed != 0
        && candidate
        && let Some(raw) = &message.raw_source
    {
        let (sender, reporter) = crate::mail_render::delivery_evidence(raw);
        sqlx::query(
            "INSERT INTO reporter_observations(account_id,generation,digest,observed_at,sender,reporter)
             VALUES (?,?,?,?,?,?) ON CONFLICT DO NOTHING",
        )
        .bind(service.id)
        .bind(service.generation)
        .bind(data_encoding::HEXLOWER.encode(&Sha256::digest(raw)))
        .bind(crate::auth::now())
        .bind(sender)
        .bind(reporter)
        .execute(&mut *tx)
        .await?;
    }
    Ok(placed != 0)
}

async fn save_content(tx: &mut sqlx::SqliteConnection, id: i64, message: &Message) -> Result<()> {
    let mut recipients = Vec::new();
    for entry in &message.addresses {
        sqlx::query("INSERT INTO message_addresses(message_id,role,position,name,address) VALUES (?,?,?,?,?)")
            .bind(id).bind(entry.role).bind(entry.position).bind(&entry.name).bind(&entry.address)
            .execute(&mut *tx).await?;
        if entry.role != "reply_to" {
            recipients.push(format!("{} {}", entry.name, entry.address));
        }
    }
    sqlx::query(
        "INSERT INTO message_search(rowid,subject,sender,recipients,text) VALUES (?,?,?,?,?)",
    )
    .bind(id)
    .bind(&message.subject)
    .bind(format!("{} {}", message.sender_name, message.sender))
    .bind(recipients.join(" "))
    .bind(&message.text)
    .execute(&mut *tx)
    .await?;
    if let Some(raw) = &message.raw_source {
        sqlx::query("INSERT INTO message_sources(message_id,raw) VALUES (?,?)")
            .bind(id)
            .bind(raw)
            .execute(&mut *tx)
            .await?;
    }
    for (index, part) in message.attachments.iter().enumerate() {
        sqlx::query(
            "INSERT INTO attachments(message_id,part,filename,content_type,content_id,inline,data)
                     VALUES (?,?,?,?,?,?,?)",
        )
        .bind(id)
        .bind(index as i64)
        .bind(&part.filename)
        .bind(&part.media_type)
        .bind(&part.content_id)
        .bind(part.inline)
        .bind(&part.contents)
        .execute(&mut *tx)
        .await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identity_uses_source_bytes_and_headers_keep_repeated_fields() -> Result<()> {
        let bytes = b"From: Sender <from@example.test>\r\nTo: A <a@example.test>\r\n\
            To: b@example.test\r\nCc: c@example.test\r\nBcc: h@example.test\r\n\
            Reply-To: Desk <desk@example.test>\r\nMessage-ID: <shared@example.test>\r\n\
            In-Reply-To: <parent@example.test>\r\nX-Test: first\r\nx-test: second\r\n\r\n";
        let metadata = Metadata {
            flags: Flags::default(),
            size: 20_000_000,
            received_at: None,
        };
        let parse = |full| {
            parse_message(
                FetchedSource {
                    bytes: bytes.to_vec(),
                    full,
                },
                &metadata,
            )
        };
        let partial = parse(false)?;
        let hash = data_encoding::HEXLOWER.encode(&Sha256::digest(bytes));
        assert_eq!(partial.identity, format!("header:20000000:{hash}"));
        assert_eq!(parse(true)?.identity, hash);
        assert!(partial.raw_source.is_none());
        assert_eq!(partial.headers["x-test"], ["first", "second"]);
        assert_eq!(partial.headers.len(), 1);
        assert_eq!(partial.in_reply_to.as_deref(), Some("parent@example.test"));
        let addresses: Vec<_> = partial
            .addresses
            .iter()
            .map(|a| (a.role, a.position, a.name.as_str(), a.address.as_str()))
            .collect();
        assert_eq!(
            addresses,
            [
                ("to", 0, "A", "a@example.test"),
                ("to", 1, "", "b@example.test"),
                ("cc", 0, "", "c@example.test"),
                ("bcc", 0, "", "h@example.test"),
                ("reply_to", 0, "Desk", "desk@example.test"),
            ]
        );
        Ok(())
    }

    fn folder(name: &str, special_use: Option<&'static str>) -> Folder {
        Folder {
            wire: name.into(),
            name: name.into(),
            delimiter: Some("/".into()),
            selectable: true,
            special_use,
            role: None,
        }
    }

    #[test]
    fn assigns_one_folder_per_role_by_override_flag_then_common_name() {
        let mut folders: Vec<Folder> = [
            "INBOX",
            "Sent Messages",
            "Deleted",
            "Bulk-Mail",
            "Outbox",
            "Drafts",
            "Projects/Sent",
        ]
        .into_iter()
        .map(|name| folder(name, None))
        .collect();
        folders.push(folder("Papierkorb", Some("trash")));
        folders.push(folder("Old", None));
        let overrides: FolderOverrides =
            serde_json::from_value(serde_json::json!({"archive":"Old"})).unwrap();
        assign_roles(&mut folders, &overrides);
        let role = |name: &str| folders.iter().find(|f| f.name == name).unwrap().role;
        assert_eq!(role("INBOX"), Some("inbox"));
        assert_eq!(role("Sent Messages"), Some("sent"));
        assert_eq!(role("Bulk-Mail"), Some("junk"));
        assert_eq!(role("Outbox"), Some("outbox"));
        assert_eq!(role("Drafts"), Some("drafts"));
        assert_eq!(role("Old"), Some("archive"));
        // The SPECIAL-USE flag outranks a common name, and only one folder takes a role.
        assert_eq!(role("Papierkorb"), Some("trash"));
        assert_eq!(role("Deleted"), None);
        // Common names only count at the top level.
        assert_eq!(role("Projects/Sent"), None);
    }
}
