use std::fmt::Write;

use base64::{Engine, engine::general_purpose::STANDARD};

use super::drafts::{Attachment, Fields, thread_id};

pub(super) fn message(
    id: &str,
    message_id: &str,
    from: &str,
    send_at: i64,
    fields: &Fields,
    attachments: &[Attachment],
    keep_bcc: bool,
) -> Vec<u8> {
    let mut wire = String::new();
    let date = mail_parser::DateTime::from_timestamp(send_at / 1000).to_rfc822();
    write!(
        wire,
        "From: {from}\r\nDate: {date}\r\nMessage-ID: {message_id}\r\n"
    )
    .unwrap();
    address_header(&mut wire, "To", &fields.to);
    address_header(&mut wire, "Cc", &fields.cc);
    if keep_bcc {
        address_header(&mut wire, "Bcc", &fields.bcc);
    }
    if let Some(reply) = fields.in_reply_to.as_deref().and_then(thread_id) {
        write!(wire, "In-Reply-To: {reply}\r\n").unwrap();
    }
    let mut references = fields
        .references
        .iter()
        .filter_map(|value| thread_id(value));
    if let Some(first) = references.next() {
        write!(wire, "References: {first}").unwrap();
        for reference in references {
            write!(wire, "\r\n {reference}").unwrap();
        }
        wire.push_str("\r\n");
    }
    subject_header(&mut wire, &fields.subject);
    wire.push_str("MIME-Version: 1.0\r\n");

    // The base64 body never contains a MIME boundary or an SMTP terminator.
    let body = fields
        .text
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .replace('\n', "\r\n");
    if attachments.is_empty() {
        text_part(&mut wire, body.as_bytes());
        return wire.into_bytes();
    }

    let boundary = format!("postroom-{id}");
    write!(
        wire,
        "Content-Type: multipart/mixed; boundary=\"{boundary}\"\r\n\r\n--{boundary}\r\n"
    )
    .unwrap();
    text_part(&mut wire, body.as_bytes());
    for attachment in attachments {
        write!(
            wire,
            "--{boundary}\r\nContent-Type: {}\r\nContent-Disposition: attachment;\r\n",
            attachment.content_type
        )
        .unwrap();
        filename_parameter(&mut wire, &attachment.filename);
        wire.push_str("Content-Transfer-Encoding: base64\r\n\r\n");
        base64_lines(&mut wire, &attachment.data);
    }
    write!(wire, "--{boundary}--\r\n").unwrap();
    wire.into_bytes()
}

fn address_header(wire: &mut String, name: &str, values: &[String]) {
    if let Some((first, rest)) = values.split_first() {
        write!(wire, "{name}: {first}").unwrap();
        for address in rest {
            write!(wire, ",\r\n {address}").unwrap();
        }
        wire.push_str("\r\n");
    }
}

fn subject_header(wire: &mut String, mut subject: &str) {
    wire.push_str("Subject: ");
    while !subject.is_empty() {
        let boundary = subject.floor_char_boundary(42.min(subject.len()));
        let (word, rest) = subject.split_at(boundary);
        write!(wire, "=?UTF-8?B?{}?=", STANDARD.encode(word)).unwrap();
        if !rest.is_empty() {
            wire.push_str("\r\n ");
        }
        subject = rest;
    }
    wire.push_str("\r\n");
}

fn filename_parameter(wire: &mut String, filename: &str) {
    for (index, chunk) in filename.as_bytes().chunks(18).enumerate() {
        if index != 0 {
            wire.push_str(";\r\n");
        }
        write!(wire, " filename*{index}*=").unwrap();
        if index == 0 {
            wire.push_str("UTF-8''");
        }
        for byte in chunk {
            write!(wire, "%{byte:02X}").unwrap();
        }
    }
    wire.push_str("\r\n");
}

fn text_part(wire: &mut String, body: &[u8]) {
    wire.push_str(
        "Content-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n",
    );
    base64_lines(wire, body);
}

fn base64_lines(wire: &mut String, bytes: &[u8]) {
    for line in bytes.chunks(57) {
        wire.push_str(&STANDARD.encode(line));
        wire.push_str("\r\n");
    }
}
