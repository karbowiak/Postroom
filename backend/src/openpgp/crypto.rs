use std::{borrow::Cow, io::Read};

use sequoia_openpgp::{
    Cert, Packet,
    armor::{Kind, Reader, ReaderMode},
    packet::Signature,
    parse::Parse,
};

use super::EvidenceProblem;

pub(super) const ARMOR_LIMIT: usize = 96 * 1024;
const KEY_LIMIT: usize = 64 * 1024;
pub(super) const SIGNATURE_LIMIT: usize = 24 * 1024;
pub(super) const MAX_SIGNERS: usize = 8;

pub(super) struct PublicKey {
    pub cert: Cert,
    pub fingerprint: String,
    pub bytes: Vec<u8>,
}

impl PublicKey {
    pub fn parse(input: &[u8]) -> Result<Self, EvidenceProblem> {
        let bytes = pgp_bytes(input, Kind::PublicKey, KEY_LIMIT)?;
        check_packets(&bytes, false)?;
        let cert = Cert::from_bytes(&bytes).map_err(|_| EvidenceProblem::Malformed)?;
        if cert.is_tsk() {
            return Err(EvidenceProblem::Malformed);
        }
        let fingerprint = cert.fingerprint().to_hex().to_ascii_lowercase();
        Ok(Self {
            cert,
            fingerprint,
            bytes: bytes.into_owned(),
        })
    }
}

pub(super) fn detached_signatures(input: &[u8]) -> Result<Vec<Signature>, EvidenceProblem> {
    let bytes = pgp_bytes(input, Kind::Signature, SIGNATURE_LIMIT)?;
    check_packets(&bytes, true)?
        .into_iter()
        .map(|wire| match Packet::from_bytes(wire) {
            Ok(Packet::Signature(signature)) => Ok(signature),
            _ => Err(EvidenceProblem::Malformed),
        })
        .collect()
}

fn pgp_bytes(input: &[u8], kind: Kind, max_bytes: usize) -> Result<Cow<'_, [u8]>, EvidenceProblem> {
    if input.first().is_some_and(|byte| *byte >= 128) {
        if input.len() > max_bytes {
            return Err(EvidenceProblem::Limit);
        }
        return Ok(Cow::Borrowed(input));
    }
    if input.len() > ARMOR_LIMIT {
        return Err(EvidenceProblem::Limit);
    }
    let armor = std::str::from_utf8(input)
        .map_err(|_| EvidenceProblem::Malformed)?
        .trim();
    let (begin, end) = match kind {
        Kind::PublicKey => (
            "-----BEGIN PGP PUBLIC KEY BLOCK-----",
            "-----END PGP PUBLIC KEY BLOCK-----",
        ),
        Kind::Signature => (
            "-----BEGIN PGP SIGNATURE-----",
            "-----END PGP SIGNATURE-----",
        ),
        _ => return Err(EvidenceProblem::Malformed),
    };
    let inside = armor
        .strip_prefix(begin)
        .and_then(|value| value.strip_suffix(end));
    if inside.is_none_or(|value| value.contains("-----BEGIN ") || value.contains(end)) {
        return Err(EvidenceProblem::Malformed);
    }
    let mut bytes = Vec::new();
    Reader::from_bytes(armor.as_bytes(), ReaderMode::Tolerant(Some(kind)))
        .take((max_bytes + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| EvidenceProblem::Malformed)?;
    if bytes.len() > max_bytes {
        return Err(EvidenceProblem::Limit);
    }
    Ok(Cow::Owned(bytes))
}

// Bound packet lengths, complexity and allowed types before the library parses them.
// In particular, certificates cannot contain secret packets or nested messages.
fn check_packets(mut input: &[u8], signature_only: bool) -> Result<Vec<&[u8]>, EvidenceProblem> {
    let maximum = if signature_only { MAX_SIGNERS } else { 64 };
    let mut packets = Vec::new();
    while let Some((&header, rest)) = input.split_first() {
        if packets.len() == maximum {
            return Err(EvidenceProblem::Limit);
        }
        if header & 0x80 == 0 {
            return Err(EvidenceProblem::Malformed);
        }
        let (tag, length, rest) = if header & 0x40 != 0 {
            let (length, rest) = definite_length(rest, false)?;
            (header & 0x3f, length, rest)
        } else {
            let width = match header & 3 {
                0 => 1,
                1 => 2,
                2 => 4,
                _ => return Err(EvidenceProblem::Malformed),
            };
            let (length, rest) = fixed_length(rest, width)?;
            ((header >> 2) & 0x0f, length, rest)
        };
        let (body, remaining) = rest
            .split_at_checked(length)
            .ok_or(EvidenceProblem::Malformed)?;
        if body.is_empty()
            || (signature_only && tag != 2)
            || (!signature_only && ((tag == 6) != packets.is_empty()))
        {
            return Err(EvidenceProblem::Malformed);
        }
        match tag {
            2 => check_signature(body, 0)?,
            6 | 14 => check_key(body)?,
            13 | 17 => {}
            _ => return Err(EvidenceProblem::Malformed),
        }
        packets.push(&input[..input.len() - remaining.len()]);
        input = remaining;
    }
    if packets.is_empty() {
        return Err(EvidenceProblem::Malformed);
    }
    Ok(packets)
}

fn definite_length(bytes: &[u8], subpacket: bool) -> Result<(usize, &[u8]), EvidenceProblem> {
    match bytes {
        [0..=191, rest @ ..] => Ok((bytes[0] as usize, rest)),
        [255, rest @ ..] => fixed_length(rest, 4),
        [high, low, rest @ ..] if *high < 224 || subpacket => Ok((
            ((usize::from(*high) - 192) << 8) + usize::from(*low) + 192,
            rest,
        )),
        _ => Err(EvidenceProblem::Malformed),
    }
}

fn fixed_length(bytes: &[u8], width: usize) -> Result<(usize, &[u8]), EvidenceProblem> {
    let (length, tail) = bytes
        .split_at_checked(width)
        .ok_or(EvidenceProblem::Malformed)?;
    Ok((
        length
            .iter()
            .fold(0, |value, &byte| (value << 8) | usize::from(byte)),
        tail,
    ))
}

fn check_signature(body: &[u8], depth: usize) -> Result<(), EvidenceProblem> {
    if depth > 1 || body.len() > 8192 {
        return Err(EvidenceProblem::Malformed);
    }
    let (width, rest) = match body {
        [4 | 5, _, _, _, rest @ ..] => (2, rest),
        [6, _, _, _, rest @ ..] => (4, rest),
        _ => return Err(EvidenceProblem::Malformed),
    };
    let rest = check_subpackets(rest, width, depth)?;
    check_subpackets(rest, width, depth)?;
    Ok(())
}

fn check_subpackets(bytes: &[u8], width: usize, depth: usize) -> Result<&[u8], EvidenceProblem> {
    let (length, rest) = fixed_length(bytes, width)?;
    let (mut packets, tail) = rest
        .split_at_checked(length)
        .ok_or(EvidenceProblem::Malformed)?;
    let mut count = 0;
    while !packets.is_empty() {
        count += 1;
        if count > 64 {
            return Err(EvidenceProblem::Malformed);
        }
        let (length, rest) = definite_length(packets, true)?;
        let (packet, remaining) = rest
            .split_at_checked(length)
            .ok_or(EvidenceProblem::Malformed)?;
        let (typ, body) = packet.split_first().ok_or(EvidenceProblem::Malformed)?;
        if typ & 0x7f == 32 {
            check_signature(body, depth + 1)?;
        }
        packets = remaining;
    }
    Ok(tail)
}

fn check_key(body: &[u8]) -> Result<(), EvidenceProblem> {
    let offset = match body.first() {
        Some(4) => 6,
        Some(5 | 6) => 10,
        _ => return Err(EvidenceProblem::Malformed),
    };
    if body.len() < offset + 2 || body.len() > 4096 {
        return Err(EvidenceProblem::Malformed);
    }
    if matches!(body[5], 1 | 2 | 3 | 16 | 17)
        && u16::from_be_bytes([body[offset], body[offset + 1]]) > 8192
    {
        return Err(EvidenceProblem::Malformed);
    }
    Ok(())
}
