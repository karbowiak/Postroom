mod protocol;
mod review;
mod state;

use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use sqlx::{Sqlite, Transaction};

use super::{journal, *};
use crate::imap::transport::ImapSession;
use journal::Destination;

pub(super) use review::routes;
pub(super) use state::{blocks, exists, insert, undo_plan};

#[derive(Clone, Debug, Deserialize, Serialize)]
struct AccountFolder {
    service_id: i64,
    generation: i64,
    folder: Destination,
}

impl AccountFolder {
    fn place(&self, uid: u32, flags: Vec<String>) -> MailActionLocation {
        MailActionLocation {
            mail_account_id: self.service_id,
            folder_id: self.folder.id,
            folder: self.folder.name.clone(),
            uid_validity: self.folder.uid_validity,
            uid,
            flags,
        }
    }

    fn source(source: &journal::Source) -> Self {
        Self {
            service_id: source.service_id,
            generation: source.generation,
            folder: Destination {
                id: source.folder_id,
                name: source.name.clone(),
                wire_name: source.wire_name.clone(),
                uid_validity: source.uid_validity,
            },
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
struct Restore {
    placement_id: i64,
    folder: AccountFolder,
    place: MailActionLocation,
    digest: String,
}

#[derive(Deserialize, Serialize)]
pub(super) struct Plan {
    destination: AccountFolder,
    trash: AccountFolder,
    restore: Option<Restore>,
}

pub(super) async fn plan(
    tx: &mut Transaction<'_, Sqlite>,
    source: &journal::Source,
    input: &MailActionRequest,
) -> Result<Plan, ApiError> {
    let dest = input
        .mail_account_id
        .expect("cross-account move has a destination");
    let name = input
        .folder
        .as_deref()
        .expect("Move has a destination folder");
    let destination = state::folder(tx, dest, Some(name))
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| journal::conflict("Choose an existing synchronized destination folder."))?;
    let trash = state::trash(tx, source.service_id).await?;
    Ok(Plan {
        destination,
        trash,
        restore: None,
    })
}

impl Plan {
    pub(super) async fn current(&self, tx: &mut Transaction<'_, Sqlite>) -> Result<bool> {
        if !state::current_folder(tx, &self.destination).await?
            || !state::current_folder(tx, &self.trash).await?
            || !state::current_trash(tx, &self.trash).await?
        {
            return Ok(false);
        }
        match &self.restore {
            Some(restore) => {
                let Some(row) = journal::source(tx, restore.placement_id).await? else {
                    return Ok(false);
                };
                Ok(row.revision == 0
                    && row.place(row.flags.0.clone()) == restore.place
                    && state::current_folder(tx, &restore.folder).await?
                    && !journal::blocked(tx, &row, true, true).await?)
            }
            None => Ok(true),
        }
    }
}

async fn connect(
    server: &Server,
    user: i64,
    db: &SqlitePool,
    folder: &AccountFolder,
) -> Result<ImapSession> {
    imap::login_at(
        &server.store,
        db,
        user,
        folder.service_id,
        folder.generation,
    )
    .await
}

pub(super) async fn run(
    server: &Server,
    user: i64,
    db: &SqlitePool,
    id: &str,
    action: &journal::Plan,
) -> Result<()> {
    let plan = action.transfer.as_ref().context("missing transfer plan")?;
    if execute(server, user, db, id, action, plan).await.is_err() {
        journal::fail_item(db, id, action.source.placement_id,
            "The accounts, folders or message could not be verified for transfer. Synchronize before trying again.").await?;
        journal::uncertain_item(db, id, action.source.placement_id,
            "The transfer stopped after a remote write may have begun. Review its locations before making another move.").await?;
    }
    Ok(())
}

struct Execution<'a> {
    server: &'a Server,
    user: i64,
    db: &'a SqlitePool,
    id: &'a str,
    action: &'a journal::Plan,
    plan: &'a Plan,
    source: AccountFolder,
    before: MailActionLocation,
}

async fn execute(
    server: &Server,
    user: i64,
    db: &SqlitePool,
    id: &str,
    action: &journal::Plan,
    plan: &Plan,
) -> Result<()> {
    let source = AccountFolder::source(&action.source);
    let mut ids = [source.service_id, plan.destination.service_id];
    ids.sort_unstable();
    ensure!(ids[0] != ids[1], "the transfer requires two mail accounts");
    let _guards = wait_for_account_locks(&server.store, user, &ids)
        .await?
        .context("an account is busy")?;
    ensure!(
        imap::active_user(&server.store, user).await?,
        "user disabled"
    );
    ensure!(
        journal::review_current(db, id, action).await?,
        "cached transfer changed"
    );

    let mut from = connect(server, user, db, &source).await?;
    let mut to = connect(server, user, db, &plan.destination).await?;
    if source.folder.id != plan.trash.folder.id {
        protocol::verify_move_target(&mut from, &plan.trash).await?;
    }
    protocol::select_exact(&mut from, &source).await?;
    let message = protocol::message(&mut from, action.source.uid, source.folder.uid_validity)
        .await?
        .context("source message disappeared")?;
    ensure!(
        !message.flags.iter().any(|flag| flag == "\\Deleted"),
        "source marked deleted"
    );
    let before = action.source.place(message.flags.clone());
    let execution = Execution {
        server,
        user,
        db,
        id,
        action,
        plan,
        source,
        before,
    };
    let (after, retained) = match &plan.restore {
        Some(restore) => {
            execution
                .restore(&mut from, &mut to, restore, &message)
                .await?
        }
        None => {
            execution
                .move_to_account(&mut from, &mut to, &message)
                .await?
        }
    };
    state::complete(&execution, &after, &retained).await
}

impl Execution<'_> {
    async fn move_to_account(
        &self,
        from: &mut ImapSession,
        to: &mut ImapSession,
        message: &protocol::Message,
    ) -> Result<(MailActionLocation, MailActionLocation)> {
        use state::Phase::*;
        let target = &self.plan.destination;
        protocol::require_append_uid(to).await?;
        protocol::select_exact(to, target).await?;
        let flags = protocol::portable_flags(&message.flags);
        let digest = message.digest();
        state::begin(self, Appending, &digest).await?;
        let uid = protocol::append(to, target, message, &flags).await?;
        let after = target.place(uid, flags);
        state::advance(self, Appending, AppendConfirmed, Some(&after), None).await?;
        let retained = self.keep_in_trash(from, to, &after, &digest).await?;
        Ok((after, retained))
    }

    async fn restore(
        &self,
        from: &mut ImapSession,
        to: &mut ImapSession,
        restore: &Restore,
        message: &protocol::Message,
    ) -> Result<(MailActionLocation, MailActionLocation)> {
        use state::Phase::*;
        let home = &self.plan.destination;
        let digest = &restore.digest;
        ensure!(
            message.digest() == *digest && message.flags == self.action.source.flags.0,
            "the destination copy changed"
        );
        if restore.folder.folder.id != home.folder.id {
            protocol::verify_move_target(to, home).await?;
        }
        protocol::select_exact(to, &restore.folder).await?;
        protocol::verify_message(to, &restore.folder, &restore.place, digest).await?;
        state::begin(self, RestoringOriginal, digest).await?;
        let after = protocol::move_or_keep(to, &restore.place, home).await?;
        state::advance(
            self,
            RestoringOriginal,
            OriginalRestored,
            Some(&after),
            None,
        )
        .await?;
        protocol::select_exact(to, home).await?;
        let retained = self.keep_in_trash(from, to, &after, digest).await?;
        Ok((after, retained))
    }

    async fn keep_in_trash(
        &self,
        from: &mut ImapSession,
        to: &mut ImapSession,
        destination: &MailActionLocation,
        digest: &str,
    ) -> Result<MailActionLocation> {
        use state::Phase::*;
        let (confirmed, writing, kept) = if self.plan.restore.is_some() {
            (OriginalRestored, TrashingCopy, CopyTrashed)
        } else {
            (AppendConfirmed, PreservingSource, SourcePreserved)
        };
        let trash = &self.plan.trash;
        if self.source.folder.id != trash.folder.id {
            protocol::verify_validity(from, trash).await?;
        }
        tokio::try_join!(
            protocol::verify_message(from, &self.source, &self.before, digest),
            protocol::verify_message(to, &self.plan.destination, destination, digest),
        )?;
        // Check the user and both account generations again before the second write.
        ensure!(
            imap::active_user(&self.server.store, self.user).await?,
            "user disabled"
        );
        state::authorize_cleanup(self, confirmed, writing).await?;
        let retained = protocol::move_or_keep(from, &self.before, trash).await?;
        state::advance(self, writing, kept, None, Some(&retained)).await?;
        if self.source.folder.id != trash.folder.id {
            protocol::select_exact(from, trash).await?;
            protocol::verify_message(from, trash, &retained, digest).await?;
        }
        Ok(retained)
    }
}
