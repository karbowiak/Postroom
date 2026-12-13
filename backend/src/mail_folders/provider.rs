use std::collections::{BTreeSet, HashMap};

use anyhow::{Context, Result, ensure};
use async_imap::{
    Session,
    imap_proto::{MailboxDatum, Response, ResponseCode, rfc4315::UidSetMember},
};
use axum::http::StatusCode;
use base64::{Engine as _, engine::general_purpose::STANDARD_NO_PAD};
use sqlx::SqlitePool;

use crate::{
    api::ApiError,
    imap::{
        FolderOverrides, Service,
        reconcile::{self, Folder},
        transport::{
            CommandRejected, Wire, command, examine, quote, response_code, select, status_validity,
            verify_selection,
        },
    },
    mail_actions::protocol::supports_move,
};

use super::{INTERRUPTED, Operation, journal, problem};

const STALE: &str =
    "The folder changed at the provider. Refresh the mail account before trying again.";
const READ_FAILED: &str = "The mail server did not confirm the folder state.";
const TRASH_REQUIRED: &str = "This mail account needs a designated, selectable Trash folder.";
const MOVE_REQUIRED: &str =
    "The mail server must support UID MOVE with COPYUID to preserve all messages in Trash.";
const BATCH_SIZE: usize = 50;
const ROLES: &[&str] = &["archive", "drafts", "junk", "sent", "trash"];

pub(super) enum Failure {
    Stopped(&'static str),
    Uncertain(&'static str),
}

fn uncertain(_: anyhow::Error) -> Failure {
    Failure::Uncertain(INTERRUPTED)
}

fn read_failed(_: anyhow::Error) -> Failure {
    Failure::Stopped(READ_FAILED)
}

pub(super) fn read_problem(_: anyhow::Error) -> ApiError {
    problem(StatusCode::BAD_GATEWAY, READ_FAILED)
}

pub(super) enum Plan {
    Unchanged,
    Create {
        wire: String,
    },
    Rename {
        tree: Vec<Folder>,
        destination: String,
    },
    Delete {
        tree: Vec<Folder>,
        trash: Option<Folder>,
    },
}

impl Plan {
    pub(super) fn is_change(&self) -> bool {
        !matches!(self, Self::Unchanged)
    }
}

fn in_tree(path: &str, root: &str, delimiter: Option<&str>) -> bool {
    path == root
        || delimiter.is_some_and(|delimiter| {
            !delimiter.is_empty()
                && path
                    .strip_prefix(root)
                    .is_some_and(|tail| tail.starts_with(delimiter))
        })
}

fn has_protected(tree: &[&Folder], root: &Folder, overrides: &FolderOverrides) -> bool {
    tree.iter().any(|folder| {
        folder.wire.eq_ignore_ascii_case("INBOX")
            || folder.special_use.is_some()
            || folder.role.is_some()
    }) || ROLES
        .iter()
        .filter_map(|role| overrides.for_role(role))
        .any(|path| {
            in_tree(path, &root.name, root.delimiter.as_deref())
                || in_tree(path, &root.wire, root.delimiter.as_deref())
        })
}

fn designated_trash(folders: &[Folder], overrides: &FolderOverrides) -> Option<usize> {
    if let Some(path) = overrides.for_role("trash") {
        let mut matches = folders.iter().enumerate().filter(|(_, folder)| {
            folder.selectable && (folder.name == path || folder.wire == path)
        });
        let (index, folder) = matches.next()?;
        return (matches.next().is_none() && folder.role == Some("trash")).then_some(index);
    }
    let mut advertised = folders
        .iter()
        .enumerate()
        .filter(|(_, folder)| folder.selectable && folder.special_use == Some("trash"));
    if let Some((index, folder)) = advertised.next() {
        return (advertised.next().is_none() && folder.role == Some("trash")).then_some(index);
    }
    folders
        .iter()
        .position(|folder| folder.selectable && folder.role == Some("trash"))
}

fn destination_wire(path: &str, folders: &[Folder]) -> Result<(String, Option<String>), ApiError> {
    let delimiter = folders
        .iter()
        .filter(|folder| in_tree(path, &folder.name, folder.delimiter.as_deref()))
        .max_by_key(|folder| folder.name.len())
        .or_else(|| folders.iter().find(|folder| folder.wire == "INBOX"))
        .or_else(|| folders.first())
        .and_then(|folder| folder.delimiter.as_deref());
    if delimiter.is_some_and(|delimiter| {
        delimiter.is_empty()
            || path
                .split(delimiter)
                .any(|component| component.trim().is_empty())
    }) {
        return Err(problem(
            StatusCode::BAD_REQUEST,
            "Folder paths need a name in every level of the hierarchy.",
        ));
    }
    Ok((encode_name(path), delimiter.map(str::to_owned)))
}

pub(super) fn encode_name(name: &str) -> String {
    fn flush(output: &mut String, wide: &mut Vec<u8>) {
        if !wide.is_empty() {
            output.push('&');
            output.push_str(&STANDARD_NO_PAD.encode(&*wide).replace('/', ","));
            output.push('-');
            wide.clear();
        }
    }

    let mut output = String::new();
    let mut wide = Vec::new();
    for character in name.chars() {
        if (' '..='~').contains(&character) {
            flush(&mut output, &mut wide);
            output.push(character);
            if character == '&' {
                output.push('-');
            }
        } else {
            for word in character.encode_utf16(&mut [0; 2]) {
                wide.extend(word.to_be_bytes());
            }
        }
    }
    flush(&mut output, &mut wide);
    output
}

pub(super) fn plan(
    operation: &Operation,
    folders: Vec<Folder>,
    overrides: &FolderOverrides,
) -> Result<Plan, ApiError> {
    let path = operation.path();
    if matches!(operation, Operation::Create { .. }) {
        let (wire, _) = destination_wire(path, &folders)?;
        return if folders
            .iter()
            .any(|folder| folder.wire == wire || folder.name == path)
        {
            Ok(Plan::Unchanged)
        } else {
            Ok(Plan::Create { wire })
        };
    }
    let mut matches = folders.iter().filter(|folder| folder.name == path);
    let root = matches.next().ok_or_else(|| {
        problem(
            StatusCode::NOT_FOUND,
            "Folder not found on the mail server.",
        )
    })?;
    if matches.next().is_some() {
        return Err(problem(
            StatusCode::CONFLICT,
            "The mail server reported an ambiguous folder path.",
        ));
    }
    if root
        .delimiter
        .as_deref()
        .is_some_and(|delimiter| delimiter.is_empty() || root.wire.ends_with(delimiter))
    {
        return Err(problem(
            StatusCode::CONFLICT,
            "The mail server reported an ambiguous folder hierarchy.",
        ));
    }
    let tree = folders
        .iter()
        .filter(|folder| in_tree(&folder.wire, &root.wire, root.delimiter.as_deref()))
        .collect::<Vec<_>>();
    if has_protected(&tree, root, overrides) {
        return Err(problem(
            StatusCode::CONFLICT,
            "This folder or a descendant is a protected mailbox.",
        ));
    }
    let root_wire = root.wire.clone();
    let delimiter = root.delimiter.clone();
    let destination = if let Some(path) = operation.destination() {
        let (wire, target_delimiter) = destination_wire(path, &folders)?;
        if wire == root.wire {
            return Ok(Plan::Unchanged);
        }
        if delimiter != target_delimiter
            || in_tree(&wire, &root.wire, delimiter.as_deref())
            || in_tree(&root.wire, &wire, delimiter.as_deref())
            || folders
                .iter()
                .any(|folder| in_tree(&folder.wire, &wire, delimiter.as_deref()))
        {
            return Err(problem(
                StatusCode::CONFLICT,
                "Choose an available destination outside the folder tree in the same hierarchy.",
            ));
        }
        Some(wire)
    } else {
        None
    };
    let trash = if destination.is_none() {
        designated_trash(&folders, overrides).and_then(|index| {
            let trash = &folders[index];
            (!in_tree(&trash.wire, &root.wire, delimiter.as_deref())).then(|| trash.wire.clone())
        })
    } else {
        None
    };
    let (mut tree, mut other): (Vec<_>, Vec<_>) = folders
        .into_iter()
        .partition(|folder| in_tree(&folder.wire, &root_wire, delimiter.as_deref()));
    // Keep the root at index zero. Deletion works from the end back to the root.
    tree.sort_by_key(|folder| folder.wire.len());
    if let Some(destination) = destination {
        Ok(Plan::Rename { tree, destination })
    } else {
        let trash = other
            .drain(..)
            .find(|folder| Some(&folder.wire) == trash.as_ref());
        Ok(Plan::Delete { tree, trash })
    }
}

pub(super) async fn execute(
    session: &mut Session<impl Wire>,
    service: &Service,
    overrides: &FolderOverrides,
    db: &SqlitePool,
    request_id: &str,
    plan: Plan,
) -> Result<(), Failure> {
    let operation = Provider {
        session,
        service,
        overrides,
        db,
        request_id,
    };
    match plan {
        Plan::Unchanged => Ok(()),
        Plan::Create { wire } => operation.create(&wire).await,
        Plan::Rename { tree, destination } => operation.rename(&tree, &destination).await,
        Plan::Delete { tree, trash } => operation.delete(&tree, trash.as_ref()).await,
    }
}

struct Provider<'a, W: Wire> {
    session: &'a mut Session<W>,
    service: &'a Service,
    overrides: &'a FolderOverrides,
    db: &'a SqlitePool,
    request_id: &'a str,
}

impl<W: Wire> Provider<'_, W> {
    async fn folders(&mut self) -> Result<Vec<Folder>> {
        let mut folders = reconcile::discover(self.session).await?;
        reconcile::assign_roles(&mut folders, self.overrides);
        Ok(folders)
    }

    async fn write(&mut self, command_text: &str) -> Result<(), Failure> {
        command(self.session, command_text, |_| Ok(()))
            .await
            .map_err(|error| {
                if error.downcast_ref::<CommandRejected>().is_some() {
                    Failure::Stopped("The mail server rejected the folder change.")
                } else {
                    uncertain(error)
                }
            })
    }

    async fn create(mut self, wire: &str) -> Result<(), Failure> {
        let name = quote(wire).map_err(read_failed)?;
        self.write(&format!("CREATE {name}")).await?;
        let current = self.folders().await.map_err(uncertain)?;
        let folder = current
            .iter()
            .find(|folder| folder.wire == wire)
            .ok_or(Failure::Uncertain(INTERRUPTED))?;
        journal::created(self.db, self.service, self.request_id, folder)
            .await
            .map_err(uncertain)
    }

    async fn rename(mut self, tree: &[Folder], destination: &str) -> Result<(), Failure> {
        let root = &tree[0];
        let from = quote(&root.wire).map_err(read_failed)?;
        let to = quote(destination).map_err(read_failed)?;
        self.write(&format!("RENAME {from} {to}")).await?;
        let current = self.folders().await.map_err(uncertain)?;
        if current
            .iter()
            .any(|folder| in_tree(&folder.wire, &root.wire, root.delimiter.as_deref()))
        {
            return Err(Failure::Uncertain(INTERRUPTED));
        }
        let mut changes = Vec::new();
        for folder in tree {
            let next_wire = format!("{destination}{}", &folder.wire[root.wire.len()..]);
            let next = current
                .iter()
                .find(|folder| folder.wire == next_wire)
                .ok_or(Failure::Uncertain(INTERRUPTED))?;
            if folder.delimiter != next.delimiter || folder.selectable != next.selectable {
                return Err(Failure::Uncertain(INTERRUPTED));
            }
            let validity = if next.selectable {
                Some(examine(self.session, &next.wire).await.map_err(uncertain)?)
            } else {
                None
            };
            changes.push(journal::Rename {
                old_wire: &folder.wire,
                new_folder: next,
                validity,
            });
        }
        journal::renamed(
            self.db,
            self.service,
            self.request_id,
            root,
            destination,
            &changes,
        )
        .await
        .map_err(uncertain)
    }

    async fn review(&mut self, folder: &Folder) -> Result<u32, Failure> {
        let validity = examine(self.session, &folder.wire)
            .await
            .map_err(read_failed)?;
        let cached = journal::cached_validity(self.db, self.service.id, &folder.wire)
            .await
            .map_err(read_failed)?;
        if cached.is_some_and(|cached| cached != validity) {
            return Err(Failure::Stopped(STALE));
        }
        Ok(validity)
    }

    async fn delete(mut self, tree: &[Folder], trash: Option<&Folder>) -> Result<(), Failure> {
        let root = &tree[0];
        let mut inventory = HashMap::new();
        for folder in tree.iter().filter(|folder| folder.selectable) {
            let validity = self.review(folder).await?;
            let uids = search(self.session, "ALL", validity)
                .await
                .map_err(read_failed)?;
            inventory.insert(folder.wire.as_str(), (validity, uids));
        }
        let trash = if inventory.values().any(|(_, uids)| !uids.is_empty()) {
            let folder = trash.ok_or(Failure::Stopped(TRASH_REQUIRED))?;
            if !supports_move(self.session).await.map_err(read_failed)? {
                return Err(Failure::Stopped(MOVE_REQUIRED));
            }
            let validity = self.review(folder).await?;
            Some((folder, validity))
        } else {
            None
        };

        let mut preserved = BTreeSet::new();
        let mut by_folder = HashMap::<_, Vec<_>>::new();
        if let Some((trash, validity)) = trash {
            for folder in tree.iter().filter(|folder| folder.selectable) {
                let (source_validity, uids) = &inventory[folder.wire.as_str()];
                let uids: Vec<_> = uids.iter().copied().collect();
                for batch in uids.chunks(BATCH_SIZE) {
                    if select(self.session, &folder.wire)
                        .await
                        .map_err(read_failed)?
                        != *source_validity
                        || status_validity(self.session, &trash.wire)
                            .await
                            .map_err(read_failed)?
                            != validity
                    {
                        return Err(Failure::Stopped(STALE));
                    }
                    let staged = journal::stage_moves(
                        self.db,
                        self.service,
                        self.request_id,
                        folder,
                        *source_validity,
                        batch,
                    )
                    .await
                    .map_err(read_failed)?;
                    let pairs =
                        move_batch(self.session, batch, *source_validity, &trash.wire, validity)
                            .await
                            .map_err(uncertain)?;
                    let mapped: BTreeSet<_> = pairs.values().copied().collect();
                    if !preserved.is_disjoint(&mapped) {
                        return Err(Failure::Uncertain(INTERRUPTED));
                    }
                    self.confirm_trash(
                        trash,
                        validity,
                        &mapped.iter().copied().collect::<Vec<_>>(),
                    )
                    .await
                    .map_err(uncertain)?;
                    journal::moved(
                        self.db,
                        self.service,
                        self.request_id,
                        staged,
                        &pairs,
                        trash,
                        validity,
                    )
                    .await
                    .map_err(uncertain)?;
                    by_folder
                        .entry(folder.wire.as_str())
                        .or_default()
                        .extend(&mapped);
                    preserved.extend(mapped);
                }
            }
        }

        let mut current = self.folders().await.map_err(read_failed)?;
        let mut expected: BTreeSet<_> = tree.iter().map(|folder| folder.wire.as_str()).collect();
        for folder in tree.iter().rev() {
            let final_tree = folder.wire == root.wire;
            let live = current
                .iter()
                .filter(|folder| in_tree(&folder.wire, &root.wire, root.delimiter.as_deref()))
                .collect::<Vec<_>>();
            if live
                .iter()
                .any(|folder| !expected.contains(folder.wire.as_str()))
                || has_protected(&live, root, self.overrides)
            {
                return Err(Failure::Stopped(STALE));
            }
            let Some(found) = live.iter().find(|found| found.wire == folder.wire) else {
                if folder.selectable {
                    return Err(Failure::Stopped(STALE));
                }
                // Providers can drop implicit parent entries once their last child goes away.
                journal::deleted(self.db, self.service, self.request_id, folder, final_tree)
                    .await
                    .map_err(uncertain)?;
                expected.remove(folder.wire.as_str());
                continue;
            };
            if found.selectable != folder.selectable || found.delimiter != folder.delimiter {
                return Err(Failure::Stopped(STALE));
            }
            if let Some((trash, validity)) = trash {
                let designated =
                    designated_trash(&current, self.overrides).map(|idx| &current[idx]);
                if designated.is_none_or(|current| current.wire != trash.wire)
                    || status_validity(self.session, &trash.wire)
                        .await
                        .map_err(read_failed)?
                        != validity
                {
                    return Err(Failure::Stopped(STALE));
                }
                if let Some(uids) = by_folder.get(folder.wire.as_str()) {
                    for batch in uids.chunks(BATCH_SIZE) {
                        self.confirm_trash(trash, validity, batch)
                            .await
                            .map_err(read_failed)?;
                    }
                }
            }
            if let Some((validity, _)) = inventory.get(folder.wire.as_str())
                && (examine(self.session, &folder.wire)
                    .await
                    .map_err(read_failed)?
                    != *validity
                    || !search(self.session, "ALL", *validity)
                        .await
                        .map_err(read_failed)?
                        .is_empty())
            {
                return Err(Failure::Stopped(
                    "The source folder changed or received new mail. The folder was kept.",
                ));
            }
            let name = quote(&folder.wire).map_err(read_failed)?;
            // IMAP has no conditional DELETE. The empty check above is the
            // last provider command before DELETE, and the service is locked
            // against concurrent Postroom writers.
            self.write(&format!("DELETE {name}")).await?;
            current = self.folders().await.map_err(uncertain)?;
            if current.iter().any(|current| {
                current.wire == folder.wire
                    || final_tree && in_tree(&current.wire, &root.wire, root.delimiter.as_deref())
            }) {
                return Err(Failure::Uncertain(INTERRUPTED));
            }
            journal::deleted(self.db, self.service, self.request_id, folder, final_tree)
                .await
                .map_err(uncertain)?;
            expected.remove(folder.wire.as_str());
        }
        if current
            .iter()
            .any(|folder| in_tree(&folder.wire, &root.wire, root.delimiter.as_deref()))
        {
            return Err(Failure::Stopped(STALE));
        }
        Ok(())
    }

    async fn confirm_trash(&mut self, folder: &Folder, validity: u32, uids: &[u32]) -> Result<()> {
        ensure!(
            examine(self.session, &folder.wire).await? == validity,
            "Trash UIDVALIDITY changed"
        );
        let actual = search(self.session, &format!("UID {}", uid_set(uids)), validity).await?;
        ensure!(
            actual.len() == uids.len() && uids.iter().all(|uid| actual.contains(uid)),
            "a moved UID was not present in Trash"
        );
        Ok(())
    }
}

fn uid_set(uids: &[u32]) -> String {
    uids.iter()
        .map(u32::to_string)
        .collect::<Vec<_>>()
        .join(",")
}

async fn search(
    session: &mut Session<impl Wire>,
    criteria: &str,
    validity: u32,
) -> Result<BTreeSet<u32>> {
    let mut found = None;
    command(session, &format!("UID SEARCH {criteria}"), |response| {
        match response_code(response) {
            Some(ResponseCode::UidValidity(value)) => {
                ensure!(
                    *value == validity,
                    "mailbox UIDVALIDITY changed during search"
                );
            }
            Some(ResponseCode::UidNotSticky) => anyhow::bail!("mailbox UIDs are not persistent"),
            _ => {}
        }
        if let Response::MailboxData(MailboxDatum::Search(uids)) = response {
            ensure!(
                !uids.contains(&0) && found.is_none(),
                "invalid search result"
            );
            let unique = uids.iter().copied().collect::<BTreeSet<_>>();
            ensure!(
                unique.len() == uids.len(),
                "duplicate UIDs in search result"
            );
            found = Some(unique);
        }
        Ok(())
    })
    .await?;
    found.context("IMAP search returned no UID set")
}

fn checked_uid_set(members: &[UidSetMember], count: usize) -> Result<Vec<u32>> {
    let mut result = Vec::new();
    for member in members {
        let (start, end) = match member {
            UidSetMember::Uid(uid) => (*uid, *uid),
            UidSetMember::UidRange(range) => (*range.start(), *range.end()),
        };
        ensure!(
            start > 0 && end >= start && u64::from(end) - u64::from(start) < count as u64,
            "invalid COPYUID range"
        );
        for uid in start..=end {
            ensure!(
                result.len() < count && !result.contains(&uid),
                "invalid COPYUID set"
            );
            result.push(uid);
        }
    }
    ensure!(result.len() == count, "incomplete COPYUID set");
    Ok(result)
}

async fn move_batch(
    session: &mut Session<impl Wire>,
    uids: &[u32],
    source: u32,
    trash: &str,
    validity: u32,
) -> Result<HashMap<u32, u32>> {
    let mut mapped = None;
    let request = format!("UID MOVE {} {}", uid_set(uids), quote(trash)?);
    command(session, &request, |response| {
        verify_selection(response, source)?;
        if let Some(ResponseCode::CopyUid(generation, from, to)) = response_code(response) {
            ensure!(
                *generation == validity,
                "Trash UIDVALIDITY changed during MOVE"
            );
            let from = checked_uid_set(from, uids.len())?;
            let to = checked_uid_set(to, uids.len())?;
            ensure!(
                uids.iter().all(|uid| from.contains(uid)),
                "COPYUID omitted a source UID"
            );
            let to: HashMap<_, _> = from.into_iter().zip(to).collect();
            ensure!(
                mapped.as_ref().is_none_or(|current| current == &to),
                "conflicting COPYUID mappings"
            );
            mapped = Some(to);
        }
        Ok(())
    })
    .await?;
    mapped.context("MOVE did not return COPYUID")
}
