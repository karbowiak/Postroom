use anyhow::bail;
use async_imap::imap_proto::{AttributeValue, MailboxDatum, Response, ResponseCode, Status};
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;

use super::*;
use crate::imap::transport::{
    Wire, capabilities, command, quote, response_code, select, status_validity, verify_selection,
};
use crate::mail_actions::protocol::{canonical_flag, move_message, single_uid, supports_move};

const MAX_SOURCE_BYTES: usize = 10 * 1024 * 1024;
const APPEND_TIMEOUT: Duration = Duration::from_secs(30);

pub(super) fn portable_flags(flags: &[String]) -> Vec<String> {
    flags
        .iter()
        .filter(|flag| {
            matches!(
                flag.as_str(),
                "\\Seen" | "\\Flagged" | "\\Answered" | "\\Draft"
            )
        })
        .cloned()
        .collect()
}

pub(super) async fn require_append_uid(session: &mut Session<impl Wire>) -> Result<()> {
    let capabilities = capabilities(session).await?;
    ensure!(
        capabilities.contains("UIDPLUS") || capabilities.contains("IMAP4REV2"),
        "mail server cannot confirm APPENDUID"
    );
    Ok(())
}

pub(super) async fn verify_validity(
    session: &mut Session<impl Wire>,
    target: &AccountFolder,
) -> Result<()> {
    ensure!(
        status_validity(session, &target.folder.wire_name).await? == target.folder.uid_validity,
        "target UIDVALIDITY changed"
    );
    Ok(())
}

pub(super) async fn verify_move_target(
    session: &mut Session<impl Wire>,
    target: &AccountFolder,
) -> Result<()> {
    ensure!(
        supports_move(session).await?,
        "mail server cannot confirm safe MOVE"
    );
    verify_validity(session, target).await
}

pub(super) async fn select_exact(
    session: &mut Session<impl Wire>,
    target: &AccountFolder,
) -> Result<()> {
    ensure!(
        select(session, &target.folder.wire_name).await? == target.folder.uid_validity,
        "mailbox UIDVALIDITY changed"
    );
    Ok(())
}

pub(super) struct Message {
    bytes: Vec<u8>,
    pub flags: Vec<String>,
    internal_date: String,
}

impl Message {
    pub(super) fn digest(&self) -> String {
        data_encoding::HEXLOWER.encode(&Sha256::digest(&self.bytes))
    }
}

pub(super) async fn message(
    session: &mut Session<impl Wire>,
    uid: u32,
    validity: u32,
) -> Result<Option<Message>> {
    let mut found = None;
    command(
        session,
        &format!(
            "UID FETCH {uid} (UID FLAGS RFC822.SIZE INTERNALDATE BODY.PEEK[]<0.{}>)",
            MAX_SOURCE_BYTES + 1,
        ),
        |response| {
            verify_selection(response, validity)?;
            let Response::Fetch(_, attrs) = response else {
                return Ok(());
            };
            if !attrs
                .iter()
                .any(|attr| matches!(attr, AttributeValue::Uid(observed) if *observed == uid))
            {
                return Ok(());
            }
            let mut bytes = None;
            let mut size = None;
            let mut flags = None;
            let mut date = None;
            for attr in attrs {
                match attr {
                    AttributeValue::BodySection {
                        section: None,
                        index,
                        data: Some(data),
                    } if index.is_none_or(|value| value == 0) => {
                        ensure!(
                            bytes.replace(data.as_ref()).is_none(),
                            "multiple message bodies"
                        );
                    }
                    AttributeValue::Rfc822Size(value) => size = Some(*value as usize),
                    AttributeValue::InternalDate(value) => date = Some(value.as_ref()),
                    AttributeValue::Flags(values) => flags = Some(values),
                    _ => {}
                }
            }
            let Some(bytes) = bytes else {
                return Ok(());
            }; // An unsolicited flags update.
            ensure!(
                found.is_none()
                    && !bytes.is_empty()
                    && bytes.len() <= MAX_SOURCE_BYTES
                    && size == Some(bytes.len()),
                "IMAP did not return one complete message"
            );
            let mut flags: Vec<String> = flags
                .context("missing IMAP flags")?
                .iter()
                .map(|value| canonical_flag(value))
                .filter(|flag| *flag != "\\Recent")
                .map(str::to_owned)
                .collect();
            flags.sort_unstable();
            flags.dedup();
            let date = date.context("missing IMAP internal date")?;
            ensure!(
                date.len() <= 32
                    && date
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b" :-+".contains(&c)),
                "invalid IMAP internal date"
            );
            found = Some(Message {
                bytes: bytes.to_vec(),
                flags,
                internal_date: date.into(),
            });
            Ok(())
        },
    )
    .await?;
    Ok(found)
}

pub(super) async fn verify_message(
    session: &mut Session<impl Wire>,
    folder: &AccountFolder,
    expected: &MailActionLocation,
    digest: &str,
) -> Result<()> {
    let actual = message(session, expected.uid, folder.folder.uid_validity)
        .await?
        .context("message disappeared")?;
    ensure!(
        actual.flags == expected.flags && actual.digest() == digest,
        "message does not match the recorded transfer"
    );
    Ok(())
}

pub(super) async fn move_or_keep(
    session: &mut Session<impl Wire>,
    before: &MailActionLocation,
    target: &AccountFolder,
) -> Result<MailActionLocation> {
    if before.folder_id == target.folder.id {
        return Ok(before.clone());
    }
    let uid = move_message(session, before.uid, before.uid_validity, &target.folder).await?;
    Ok(target.place(uid, before.flags.clone()))
}

pub(super) async fn presence(
    session: &mut Session<impl Wire>,
    target: &AccountFolder,
    uid: u32,
) -> Result<Option<bool>> {
    let mut validity = None;
    let mut readonly = false;
    command(
        session,
        &format!("EXAMINE {}", quote(&target.folder.wire_name)?),
        |response| {
            match response_code(response) {
                Some(ResponseCode::UidValidity(value)) => {
                    ensure!(
                        validity.is_none_or(|old| old == *value),
                        "conflicting UIDVALIDITY"
                    );
                    validity = Some(*value);
                }
                Some(ResponseCode::ReadOnly) => readonly = true,
                Some(ResponseCode::ReadWrite | ResponseCode::UidNotSticky) => {
                    bail!("unsafe review selection")
                }
                _ => {}
            }
            Ok(())
        },
    )
    .await?;
    ensure!(readonly, "the mail server did not confirm read-only access");
    if validity != Some(target.folder.uid_validity) {
        return Ok(None);
    }
    let mut found = None;
    command(session, &format!("UID SEARCH UID {uid}"), |response| {
        verify_selection(response, target.folder.uid_validity)?;
        if let Response::MailboxData(MailboxDatum::Search(uids)) = response {
            ensure!(
                found.is_none() && (uids.is_empty() || uids.as_slice() == [uid]),
                "unconfirmed UID search"
            );
            found = Some(!uids.is_empty());
        }
        Ok(())
    })
    .await?;
    Ok(Some(found.context(
        "the mail server did not confirm message presence",
    )?))
}

// async-imap's APPEND convenience method discards the tagged APPENDUID.
pub(super) async fn append(
    session: &mut Session<impl Wire>,
    target: &AccountFolder,
    message: &Message,
    flags: &[String],
) -> Result<u32> {
    let request = format!(
        "APPEND {} ({}) \"{}\" {{{}}}",
        quote(&target.folder.wire_name)?,
        flags.join(" "),
        message.internal_date,
        message.bytes.len()
    );
    tokio::time::timeout(APPEND_TIMEOUT, async {
        let tag = session.run_command(&request).await?;
        let mut sent = false;
        while let Some(reply) = session.read_response().await? {
            let reply = reply.parsed();
            verify_selection(reply, target.folder.uid_validity)?;
            match reply {
                Response::Continue { .. } if !sent => {
                    session.get_mut().write_all(&message.bytes).await?;
                    session.get_mut().write_all(b"\r\n").await?;
                    session.get_mut().flush().await?;
                    sent = true;
                }
                Response::Done {
                    tag: got,
                    status: Status::Ok,
                    ..
                } if *got == tag && sent => {
                    if let Some(ResponseCode::AppendUid(validity, set)) = response_code(reply)
                        && *validity == target.folder.uid_validity
                        && let Some(uid) = single_uid(set)
                    {
                        return Ok(uid);
                    }
                    bail!("APPEND did not confirm one UID in the expected mailbox");
                }
                Response::Done { .. }
                | Response::Continue { .. }
                | Response::Data {
                    status: Status::Bye,
                    ..
                } => bail!("APPEND was not confirmed"),
                _ => {}
            }
        }
        bail!("connection closed during APPEND");
    })
    .await
    .context("APPEND timed out")?
}
