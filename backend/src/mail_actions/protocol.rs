use anyhow::{Context, Result, ensure};
use async_imap::{
    Session,
    imap_proto::{AttributeValue, Response, ResponseCode, rfc4315::UidSetMember},
};

use crate::imap::transport::{
    CommandRejected, Wire, capabilities, command, quote, response_code, select_mailbox,
    verify_selection,
};

use super::journal::Destination;

pub(crate) async fn supports_move(session: &mut Session<impl Wire>) -> Result<bool> {
    let capabilities = capabilities(session).await?;
    let has = |name| capabilities.contains(name);
    Ok(has("IMAP4REV2") || (has("MOVE") && has("UIDPLUS")))
}

/// Return the selected UID namespace and permission to persist this keyword.
pub(crate) async fn select_keyword(
    session: &mut Session<impl Wire>,
    folder: &str,
    keyword: &str,
) -> Result<(u32, bool)> {
    ensure!(
        !keyword.is_empty()
            && keyword
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-'),
        "invalid IMAP keyword"
    );
    select_flags(session, folder, &[keyword]).await
}

pub(super) async fn select_flags(
    session: &mut Session<impl Wire>,
    folder: &str,
    requested: &[&str],
) -> Result<(u32, bool)> {
    select_mailbox(session, folder, "", requested).await
}

pub(super) async fn select_condstore(
    session: &mut Session<impl Wire>,
    folder: &str,
) -> Result<u32> {
    Ok(select_mailbox(session, folder, " (CONDSTORE)", &[])
        .await?
        .0)
}

pub(super) fn canonical_flag(flag: &str) -> &str {
    if flag.eq_ignore_ascii_case("$junk") || flag.eq_ignore_ascii_case("\\junk") {
        return "$Junk";
    }
    [
        "\\Seen",
        "\\Answered",
        "\\Flagged",
        "\\Deleted",
        "\\Draft",
        "\\Recent",
    ]
    .into_iter()
    .find(|system| flag.eq_ignore_ascii_case(system))
    .unwrap_or(flag)
}

pub(crate) async fn flags(
    session: &mut Session<impl Wire>,
    uid: u32,
    validity: u32,
) -> Result<Option<Vec<String>>> {
    Ok(fetch_flags(session, uid, validity, "UID FLAGS")
        .await?
        .map(|(flags, _)| flags))
}

pub(super) async fn checked_flags(
    session: &mut Session<impl Wire>,
    uid: u32,
    validity: u32,
) -> Result<Option<(Vec<String>, u64)>> {
    let Some((flags, modseq)) = fetch_flags(session, uid, validity, "UID FLAGS MODSEQ").await?
    else {
        return Ok(None);
    };
    let modseq = modseq
        .filter(|value| *value != 0)
        .context("message did not have MODSEQ")?;
    Ok(Some((flags, modseq)))
}

async fn fetch_flags(
    session: &mut Session<impl Wire>,
    uid: u32,
    validity: u32,
    attributes: &str,
) -> Result<Option<(Vec<String>, Option<u64>)>> {
    let mut message = None;
    command(
        session,
        &format!("UID FETCH {uid} ({attributes})"),
        |response| {
            verify_selection(response, validity)?;
            let Response::Fetch(_, attrs) = response else {
                return Ok(());
            };
            if !attrs
                .iter()
                .any(|attr| matches!(attr, AttributeValue::Uid(value) if *value == uid))
            {
                return Ok(());
            }
            if let Some(AttributeValue::Flags(values)) = attrs
                .iter()
                .find(|attr| matches!(attr, AttributeValue::Flags(_)))
            {
                let mut observed = values
                    .iter()
                    .map(|value| canonical_flag(value))
                    .filter(|flag| *flag != "\\Recent")
                    .map(str::to_owned)
                    .collect::<Vec<_>>();
                observed.sort_unstable();
                observed.dedup();
                let modseq = attrs.iter().find_map(|attr| match attr {
                    AttributeValue::ModSeq(value) => Some(*value),
                    _ => None,
                });
                message = Some((observed, modseq));
            }
            Ok(())
        },
    )
    .await?;
    Ok(message)
}

/// A tagged rejection with readback confirming the flag stayed unchanged is a
/// definite failure. All other errors after STORE begins leave its outcome unknown.
pub(crate) async fn store_flag(
    session: &mut Session<impl Wire>,
    uid: u32,
    validity: u32,
    flag: &str,
    add: bool,
    modseq: Option<u64>,
) -> Result<Option<Vec<String>>> {
    store_flags(session, uid, validity, &[flag], add, modseq).await
}

/// Apply only flags that readback showed needed a change. A partially applied
/// set or a lost response leaves the write unconfirmed.
pub(super) async fn store_flags(
    session: &mut Session<impl Wire>,
    uid: u32,
    validity: u32,
    changed_flags: &[&str],
    add: bool,
    modseq: Option<u64>,
) -> Result<Option<Vec<String>>> {
    let operator = if add { "+" } else { "-" };
    let condition = modseq
        .map(|value| format!(" (UNCHANGEDSINCE {value})"))
        .unwrap_or_default();
    let mut modified = false;
    let accepted = match command(
        session,
        &format!(
            "UID STORE {uid}{condition} {operator}FLAGS.SILENT ({})",
            changed_flags.join(" ")
        ),
        |response| {
            verify_selection(response, validity)?;
            // imap-proto exposes unrecognized response codes as response text.
            if modseq.is_some()
                && let Response::Done { outcome, .. } = response
                && let Some(rest) = outcome
                    .information
                    .as_deref()
                    .and_then(|text| text.strip_prefix('['))
                && let Some((code, rest)) = rest.split_once(' ')
                && code.eq_ignore_ascii_case("MODIFIED")
            {
                let (set, _) = rest.split_once(']').context("invalid MODIFIED result")?;
                ensure!(set == uid.to_string(), "unexpected MODIFIED UID set");
                modified = true;
            }
            Ok(())
        },
    )
    .await
    {
        Ok(()) => true,
        Err(error) if error.downcast_ref::<CommandRejected>().is_some() => false,
        Err(error) => return Err(error),
    };
    if modified {
        return Ok(None);
    }
    let observed = flags(session, uid, validity)
        .await?
        .context("message absent after flag change")?;
    ensure!(
        changed_flags.iter().all(|flag| {
            let present = observed
                .iter()
                .any(|value| value.eq_ignore_ascii_case(flag));
            (present == add) == accepted
        }),
        "flag readback does not match the tagged result"
    );
    Ok(accepted.then_some(observed))
}

pub(super) fn single_uid(set: &[UidSetMember]) -> Option<u32> {
    match set {
        [UidSetMember::Uid(uid)] if *uid != 0 => Some(*uid),
        [UidSetMember::UidRange(range)] if range.start() == range.end() && *range.start() != 0 => {
            Some(*range.start())
        }
        _ => None,
    }
}

pub(super) async fn move_message(
    session: &mut Session<impl Wire>,
    uid: u32,
    validity: u32,
    target: &Destination,
) -> Result<u32> {
    let mut mapped = None;
    command(
        session,
        &format!("UID MOVE {uid} {}", quote(&target.wire_name)?),
        |response| {
            verify_selection(response, validity)?;
            if let Some(ResponseCode::CopyUid(generation, source, destination)) =
                response_code(response)
            {
                ensure!(
                    *generation == target.uid_validity,
                    "destination UIDVALIDITY changed during MOVE"
                );
                ensure!(
                    single_uid(source) == Some(uid),
                    "COPYUID did not confirm the source UID"
                );
                let new_uid = single_uid(destination)
                    .context("COPYUID did not confirm a single destination UID")?;
                ensure!(
                    mapped.is_none_or(|old| old == new_uid),
                    "conflicting COPYUID mappings"
                );
                mapped = Some(new_uid);
            }
            Ok(())
        },
    )
    .await?;
    mapped.context("MOVE did not return COPYUID")
}
