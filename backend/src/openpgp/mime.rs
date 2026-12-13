use std::{borrow::Cow, collections::HashSet, ops::Range};

use base64::{Engine as _, engine::general_purpose};
use mail_parser::{HeaderName, Message, MessageParser};

use super::{CoveredPart, EvidenceProblem};

pub(super) const SOURCE_LIMIT: usize = 8 * 1024 * 1024;
pub(super) const SIGNATURE_TYPE: &str = "application/pgp-signature";
const HEADER_LIMIT: usize = 32 * 1024;
const MAX_DEPTH: usize = 12;
const MAX_PARTS: usize = 128;

pub(super) struct WireMime {
    parts: Vec<MimePart>,
    pub from: Option<String>,
}

pub(super) struct MimePart {
    pub part: String,
    pub media_type: String,
    pub name: Option<String>,
    protocol: Option<String>,
    encoding: String,
    entity: Range<usize>,
    body: Range<usize>,
    children: Vec<usize>,
}

impl MimePart {
    pub fn is_key(&self) -> bool {
        self.children.is_empty()
            && (self.media_type == "application/pgp-keys"
                || self.name.as_deref().is_some_and(|name| {
                    name.rsplit_once('.')
                        .is_some_and(|(_, ext)| ext.eq_ignore_ascii_case("asc"))
                }))
    }

    pub fn is_signature_wrapper(&self) -> bool {
        self.media_type == "multipart/signed" && self.protocol.as_deref() == Some(SIGNATURE_TYPE)
    }

    pub fn attachment_part(&self) -> &str {
        if self.part.is_empty() {
            "1"
        } else {
            &self.part
        }
    }

    pub fn decode<'a>(
        &self,
        source: &'a [u8],
        limit: usize,
    ) -> Result<Cow<'a, [u8]>, EvidenceProblem> {
        if self.body.len() > limit {
            return Err(EvidenceProblem::Limit);
        }
        let body = &source[self.body.clone()];
        match self.encoding.as_str() {
            "7bit" | "8bit" | "binary" => Ok(Cow::Borrowed(body)),
            "base64" => {
                let compact: Vec<u8> = body
                    .iter()
                    .copied()
                    .filter(|b| !matches!(b, b' ' | b'\t' | b'\r' | b'\n'))
                    .collect();
                general_purpose::STANDARD
                    .decode(compact)
                    .map(Cow::Owned)
                    .map_err(|_| EvidenceProblem::Malformed)
            }
            "quoted-printable" => decode_quoted_printable(body).map(Cow::Owned),
            _ => Err(EvidenceProblem::Malformed),
        }
    }
}

impl WireMime {
    pub fn read(source: &[u8]) -> Result<Self, EvidenceProblem> {
        if source.len() > SOURCE_LIMIT {
            return Err(EvidenceProblem::Limit);
        }
        let mut mime = Self {
            parts: Vec::new(),
            from: None,
        };
        mime.walk(source, 0..source.len(), String::new(), 0)?;
        Ok(mime)
    }

    pub fn key_parts(&self) -> impl Iterator<Item = &MimePart> {
        self.parts.iter().filter(|part| part.is_key())
    }

    pub fn wrappers(&self) -> impl Iterator<Item = &MimePart> {
        self.parts.iter().filter(|part| part.is_signature_wrapper())
    }

    pub fn signed_parts<'a>(
        &'a self,
        wrapper: &MimePart,
    ) -> Result<(&'a MimePart, &'a MimePart), EvidenceProblem> {
        let [entity, signature] = wrapper.children.as_slice() else {
            return Err(EvidenceProblem::Malformed);
        };
        let signature = &self.parts[*signature];
        if signature.media_type != SIGNATURE_TYPE {
            return Err(EvidenceProblem::Malformed);
        }
        Ok((&self.parts[*entity], signature))
    }

    pub fn coverage(&self, part: &MimePart, covers: &mut Vec<CoveredPart>) {
        if part.children.is_empty() {
            covers.push(CoveredPart {
                part: part.part.clone(),
                media_type: part.media_type.clone(),
                name: part.name.clone(),
            });
        }
        for &child in &part.children {
            self.coverage(&self.parts[child], covers);
        }
    }

    pub fn canonical_entity(
        &self,
        source: &[u8],
        part: &MimePart,
    ) -> Result<Vec<u8>, EvidenceProblem> {
        if self.has_binary_entity(part) {
            return Err(EvidenceProblem::Malformed);
        }
        let bytes = &source[part.entity.clone()];
        let mut canonical = Vec::with_capacity(bytes.len());
        for (i, &b) in bytes.iter().enumerate() {
            if b == b'\r' && bytes.get(i + 1) != Some(&b'\n') {
                return Err(EvidenceProblem::Malformed);
            }
            if b == b'\n' && (i == 0 || bytes[i - 1] != b'\r') {
                canonical.push(b'\r');
            }
            canonical.push(b);
        }
        Ok(canonical)
    }

    fn has_binary_entity(&self, part: &MimePart) -> bool {
        part.encoding == "binary"
            || part
                .children
                .iter()
                .any(|&i| self.has_binary_entity(&self.parts[i]))
    }

    fn walk(
        &mut self,
        source: &[u8],
        entity: Range<usize>,
        part: String,
        depth: usize,
    ) -> Result<usize, EvidenceProblem> {
        if depth > MAX_DEPTH || self.parts.len() == MAX_PARTS {
            return Err(EvidenceProblem::Limit);
        }
        let body = entity.start + header_length(&source[entity.clone()])?;
        let message = MessageParser::default().parse_headers(&source[entity.start..body]);
        let headers = message.as_ref().map(Message::root_part);
        if depth == 0 {
            self.from = message.as_ref().and_then(from_address);
        }
        let media = headers.and_then(|part| part.content_type());
        let media_type = media.map_or_else(
            || "text/plain".into(),
            |media| {
                media.subtype().map_or_else(
                    || media.ctype().to_ascii_lowercase(),
                    |subtype| format!("{}/{}", media.ctype(), subtype).to_ascii_lowercase(),
                )
            },
        );
        let multipart = media_type.starts_with("multipart/");
        let encoding = headers
            .and_then(|part| part.content_transfer_encoding())
            .unwrap_or("7bit")
            .trim()
            .to_ascii_lowercase();
        let end = entity.end;
        let index = self.parts.len();
        self.parts.push(MimePart {
            part: part.clone(),
            media_type,
            name: headers
                .and_then(|part| part.attachment_name())
                .and_then(mime_name),
            protocol: media
                .and_then(|m| m.attribute("protocol"))
                .map(str::to_ascii_lowercase),
            encoding,
            entity,
            body: body..end,
            children: Vec::new(),
        });
        // A message/rfc822 attachment has its own From and MIME namespace.
        if multipart {
            let boundary = media
                .and_then(|media| media.attribute("boundary"))
                .filter(|value| valid_boundary(value.as_bytes()))
                .ok_or(EvidenceProblem::Malformed)?;
            if !matches!(
                self.parts[index].encoding.as_str(),
                "7bit" | "8bit" | "binary"
            ) {
                return Err(EvidenceProblem::Malformed);
            }
            for (position, range) in multipart_ranges(source, body..end, boundary)?
                .into_iter()
                .enumerate()
            {
                let position = position + 1;
                let name = if part.is_empty() {
                    position.to_string()
                } else {
                    format!("{part}.{position}")
                };
                let child = self.walk(source, range, name, depth + 1)?;
                self.parts[index].children.push(child);
            }
        }
        Ok(index)
    }
}

// Keep the signed bytes and boundary offsets independent from the display parser.
fn header_length(source: &[u8]) -> Result<usize, EvidenceProblem> {
    let prefix = &source[..source.len().min(HEADER_LIMIT)];
    let mut consumed = 0;
    let mut seen_content = HashSet::new();
    for line in prefix.split_inclusive(|&byte| byte == b'\n') {
        let Some(line_content) = line.strip_suffix(b"\n") else {
            break;
        };
        let content = line_content.strip_suffix(b"\r").unwrap_or(line_content);
        if content.contains(&b'\r') {
            return Err(EvidenceProblem::Malformed);
        }
        if content.is_empty() {
            return Ok(consumed + line.len());
        }
        match content.first() {
            Some(b' ' | b'\t') if consumed > 0 => {}
            _ => {
                let colon = content
                    .iter()
                    .position(|&b| b == b':')
                    .ok_or(EvidenceProblem::Malformed)?;
                let name = &content[..colon];
                if name.is_empty() || !name.iter().all(|byte| matches!(byte, b'!'..=b'~')) {
                    return Err(EvidenceProblem::Malformed);
                }
                let name = name.to_ascii_lowercase();
                if name.starts_with(b"content-") && !seen_content.insert(name) {
                    return Err(EvidenceProblem::Malformed);
                }
            }
        }
        consumed += line.len();
    }
    Err(if source.len() >= HEADER_LIMIT {
        EvidenceProblem::Limit
    } else {
        EvidenceProblem::Malformed
    })
}

fn valid_boundary(boundary: &[u8]) -> bool {
    (1..=70).contains(&boundary.len())
        && !boundary.ends_with(b" ")
        && boundary
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || b"'()+_,./:=? -".contains(b))
}

fn multipart_ranges(
    source: &[u8],
    body: Range<usize>,
    boundary: &str,
) -> Result<Vec<Range<usize>>, EvidenceProblem> {
    let marker = format!("--{boundary}");
    let mut ranges = Vec::new();
    let mut previous = None;
    let mut start = body.start;
    for line in source[body.clone()].split_inclusive(|&byte| byte == b'\n') {
        let next = start + line.len();
        if let Some(closed) = delimiter(line, marker.as_bytes()) {
            if let Some(first) = previous {
                // A MIME delimiter owns the preceding line break.
                let length = if source[..start].ends_with(b"\r\n") {
                    2
                } else {
                    1
                };
                let end = start
                    .checked_sub(length)
                    .filter(|end| *end >= first)
                    .ok_or(EvidenceProblem::Malformed)?;
                if ranges.len() == MAX_PARTS {
                    return Err(EvidenceProblem::Limit);
                }
                ranges.push(first..end);
            }
            if closed {
                return Ok(ranges);
            }
            previous = Some(next);
        }
        start = next;
    }
    Err(EvidenceProblem::Malformed)
}

fn delimiter(line: &[u8], marker: &[u8]) -> Option<bool> {
    let suffix = line.strip_prefix(marker)?;
    let (closed, rest) = suffix
        .strip_prefix(b"--")
        .map_or((false, suffix), |rest| (true, rest));
    let padding = match rest.strip_suffix(b"\n") {
        Some(rest) => rest.strip_suffix(b"\r").unwrap_or(rest),
        None if closed => rest,
        None => return None,
    };
    padding
        .iter()
        .all(|b| matches!(b, b' ' | b'\t'))
        .then_some(closed)
}

fn decode_quoted_printable(body: &[u8]) -> Result<Vec<u8>, EvidenceProblem> {
    let mut cursor = body;
    let mut decoded = Vec::with_capacity(body.len());
    while let Some((&byte, rest)) = cursor.split_first() {
        cursor = rest;
        if byte == b'=' {
            if let Some(tail) = rest
                .strip_prefix(b"\r\n")
                .or_else(|| rest.strip_prefix(b"\n"))
            {
                cursor = tail;
            } else if let [a, b, tail @ ..] = rest
                && let (Some(high), Some(low)) =
                    ((*a as char).to_digit(16), (*b as char).to_digit(16))
            {
                decoded.push(((high << 4) | low) as u8);
                cursor = tail;
            } else {
                return Err(EvidenceProblem::Malformed);
            }
        } else {
            decoded.push(byte);
        }
    }
    Ok(decoded)
}

fn mime_name(value: &str) -> Option<String> {
    let name: String = value
        .chars()
        .filter(|&c| {
            !c.is_control()
                && !matches!(c,
            '\u{ad}' | '\u{600}'..='\u{605}' | '\u{61c}' | '\u{6dd}' | '\u{70f}' |
            '\u{890}'..='\u{891}' | '\u{8e2}' | '\u{180e}' | '\u{200b}'..='\u{200f}' |
            '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}' |
            '\u{fff9}'..='\u{fffb}' | '\u{110bd}' | '\u{110cd}' | '\u{13430}'..='\u{1343f}' |
            '\u{1bca0}'..='\u{1bca3}' | '\u{1d173}'..='\u{1d17a}' | '\u{e0001}' |
            '\u{e0020}'..='\u{e007f}')
        })
        .take(160)
        .collect();
    let name = name.trim();
    (!name.is_empty()).then(|| name.to_owned())
}

/// An address in the account rule (auth::valid_email) within 254 bytes, with its domain lowercased.
pub(super) fn email_address(value: &str) -> Option<String> {
    if value.len() > 254 || !crate::auth::valid_email(value) {
        return None;
    }
    let (local, domain) = value.split_once('@')?;
    Some(format!("{local}@{}", domain.to_ascii_lowercase()))
}

fn from_address(message: &Message<'_>) -> Option<String> {
    // Exactly one From field holding exactly one mailbox and no group.
    let mut fields = message.headers().all(HeaderName::From);
    let value = fields.next()?.value();
    if fields.next().is_some() {
        return None;
    }
    let list = value.as_address()?;
    if list.has_groups() {
        return None;
    }
    let mut mailboxes = list.mailboxes();
    let address = mailboxes.next()?;
    if mailboxes.next().is_some() {
        return None;
    }
    email_address(address.address()?)
}
