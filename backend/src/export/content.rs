//! What goes into the archive's entries: safe entry names, mboxrd messages, one iCalendar file per
//! calendar, one vCard file per address book, and the README with the completeness report. These
//! work on bytes and text only; `build` reads the database and writes the archive.

use std::{
    collections::HashSet,
    fmt::{self, Write as _},
};

/// The longest name part, in bytes: file systems allow 255.
const MAX_PART: usize = 120;

/// A name part that every common file system takes: no path separators, no control characters,
/// none of the characters Windows refuses, no leading or trailing dots or spaces, no name Windows
/// reserves, and at most 120 bytes.
pub(super) fn safe_part(raw: &str, fallback: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .collect();
    let mut part = cleaned.trim_matches([' ', '.']).to_owned();
    if part.len() > MAX_PART {
        let mut end = MAX_PART;
        while !part.is_char_boundary(end) {
            end -= 1;
        }
        part.truncate(end);
        part = part.trim_end_matches([' ', '.']).to_owned();
    }
    if part.is_empty() {
        return fallback.to_owned();
    }
    let stem = part
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (stem.len() == 4
            && (stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.as_bytes()[3].is_ascii_digit());
    if reserved {
        part.insert(0, '_');
    }
    part
}

/// Entry names already given out. Two names that differ only in case would overwrite each other on
/// macOS and Windows, so they count as the same.
#[derive(Default)]
pub(super) struct Names {
    used: HashSet<String>,
}

impl Names {
    /// `directory/stem.extension` (no dot without an extension), numbered `stem (2)` and on while
    /// taken. `directory` and `stem` must already be safe.
    pub(super) fn unique(&mut self, directory: &str, stem: &str, extension: &str) -> String {
        for n in 1.. {
            let numbered = if n == 1 {
                stem.to_owned()
            } else {
                format!("{stem} ({n})")
            };
            let mut name = format!("{directory}/{numbered}");
            if !extension.is_empty() {
                name.push('.');
                name.push_str(extension);
            }
            if self.used.insert(name.to_lowercase()) {
                return name;
            }
        }
        unreachable!("an unused name exists")
    }
}

/// The path of a folder below its account's directory: one safe part per level of `name`, split at
/// the folder's hierarchy delimiter.
pub(super) fn folder_path(name: &str, delimiter: Option<&str>) -> String {
    let parts: Vec<String> = match delimiter.filter(|delimiter| !delimiter.is_empty()) {
        Some(delimiter) => name
            .split(delimiter)
            .filter(|part| !part.is_empty())
            .map(|part| safe_part(part, "_"))
            .collect(),
        None => vec![safe_part(name, "_")],
    };
    if parts.is_empty() {
        "Folder".into()
    } else {
        parts.join("/")
    }
}

const WEEKDAYS: [&str; 7] = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

/// A message as mboxrd stores it (`out` gets it): a `From ` line with the envelope sender and the
/// time in UTC, the source with `>` before every line that starts with `>`s and `From `, and a
/// blank line. Reading the file reverses the quoting, so the source comes back byte for byte.
pub(super) fn mbox_message(sender: &str, at_seconds: i64, source: &[u8], out: &mut Vec<u8>) {
    let sender = sender.trim();
    let sender = if sender.is_empty()
        || sender.len() > 254
        || sender
            .bytes()
            .any(|byte| byte.is_ascii_whitespace() || byte.is_ascii_control() || !byte.is_ascii())
    {
        "MAILER-DAEMON"
    } else {
        sender
    };
    let at = jiff::Timestamp::from_second(at_seconds)
        .unwrap_or(jiff::Timestamp::UNIX_EPOCH)
        .to_zoned_datetime(jiff::tz::TimeZone::UTC);
    let _ = writeln!(
        Ascii(out),
        "From {sender} {} {} {:>2} {:02}:{:02}:{:02} {}",
        WEEKDAYS[at.weekday().to_monday_zero_offset() as usize],
        MONTHS[at.month() as usize - 1],
        at.day(),
        at.hour(),
        at.minute(),
        at.second(),
        at.year(),
    );
    out.reserve(source.len() + 2);
    for line in source.split_inclusive(|byte| *byte == b'\n') {
        if line
            .iter()
            .skip_while(|byte| **byte == b'>')
            .take(5)
            .eq(b"From ")
        {
            out.push(b'>');
        }
        out.extend_from_slice(line);
    }
    if !source.ends_with(b"\n") {
        out.push(b'\n');
    }
    out.push(b'\n');
}

/// Writes ASCII text into a byte buffer.
struct Ascii<'a>(&'a mut Vec<u8>);

impl fmt::Write for Ascii<'_> {
    fn write_str(&mut self, text: &str) -> fmt::Result {
        self.0.extend_from_slice(text.as_bytes());
        Ok(())
    }
}

/// A content line as stored, with its folded continuation lines, and the same line unfolded.
struct Logical<'a> {
    physical: Vec<&'a str>,
    unfolded: String,
}

/// The content lines of an iCalendar or vCard object (RFC 5545, section 3.1).
fn logical_lines(raw: &str) -> Vec<Logical<'_>> {
    let mut lines: Vec<Logical<'_>> = Vec::new();
    for line in raw.trim_start_matches('\u{feff}').lines() {
        if let (Some(continuation), Some(last)) = (line.strip_prefix([' ', '\t']), lines.last_mut())
        {
            last.physical.push(line);
            last.unfolded.push_str(continuation);
        } else if !line.trim().is_empty() {
            lines.push(Logical {
                physical: vec![line],
                unfolded: line.to_owned(),
            });
        }
    }
    lines
}

/// The property name of an unfolded content line, upper case, without its group.
fn property(line: &str) -> String {
    let end = line.find([':', ';']).unwrap_or(line.len());
    let name = &line[..end];
    name.rsplit('.').next().unwrap_or(name).to_ascii_uppercase()
}

/// The value of an unfolded content line: what follows the first colon outside quotes.
fn value(line: &str) -> &str {
    let mut quoted = false;
    for (index, c) in line.char_indices() {
        match c {
            '"' => quoted = !quoted,
            ':' if !quoted => return &line[index + 1..],
            _ => {}
        }
    }
    ""
}

/// The component a BEGIN or END line names, upper case.
fn component(line: &str, marker: &str) -> Option<String> {
    (property(line) == marker).then(|| value(line).trim().to_ascii_uppercase())
}

fn push_lines(out: &mut String, lines: &[Logical<'_>]) {
    for line in lines {
        for physical in &line.physical {
            out.push_str(physical);
            out.push_str("\r\n");
        }
    }
}

/// Escapes text for an iCalendar or vCard value (RFC 5545, section 3.3.11).
fn escape(text: &str) -> String {
    text.replace('\\', "\\\\")
        .replace(['\r', '\n'], " ")
        .replace(',', "\\,")
        .replace(';', "\\;")
}

/// The start of a calendar's file, named `name`.
pub(super) fn calendar_start(name: &str) -> String {
    format!(
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Postroom//Data export {}//EN\r\nCALSCALE:GREGORIAN\r\nX-WR-CALNAME:{}\r\n",
        env!("CARGO_PKG_VERSION"),
        escape(name)
    )
}

pub(super) const CALENDAR_END: &str = "END:VCALENDAR\r\n";

/// The components of one stored calendar object (events, tasks, journal entries and the time
/// zones they use), as they go into a calendar's file. `zones` holds the time zones the file
/// already has, which are left out. None when `raw` is no complete iCalendar object.
pub(super) fn calendar_components(raw: &str, zones: &mut HashSet<String>) -> Option<String> {
    let lines = logical_lines(raw);
    let mut out = String::with_capacity(raw.len() + 64);
    let mut depth = 0_usize;
    let mut start = 0;
    let mut closed = false;
    for (index, line) in lines.iter().enumerate() {
        if closed {
            return None;
        }
        if let Some(name) = component(&line.unfolded, "BEGIN") {
            if depth == 0 && name != "VCALENDAR" {
                return None;
            }
            if depth == 1 {
                start = index;
            }
            depth += 1;
        } else if let Some(name) = component(&line.unfolded, "END") {
            depth = depth.checked_sub(1)?;
            match depth {
                0 if name == "VCALENDAR" => closed = true,
                0 => return None,
                1 => {
                    let block = &lines[start..=index];
                    let zone = (component(&block[0].unfolded, "BEGIN").as_deref()
                        == Some("VTIMEZONE"))
                    .then(|| {
                        block
                            .iter()
                            .find(|line| property(&line.unfolded) == "TZID")
                            .map(|line| value(&line.unfolded).trim().to_owned())
                            .unwrap_or_default()
                    });
                    if zone.is_none_or(|zone| zones.insert(zone)) {
                        push_lines(&mut out, block);
                    }
                }
                _ => {}
            }
        } else if depth == 0 {
            return None;
        }
    }
    closed.then_some(out)
}

/// One stored vCard as it goes into an address book's file, with CRLF line ends. None when `raw`
/// is no complete vCard.
pub(super) fn vcard(raw: &str) -> Option<String> {
    let lines = logical_lines(raw);
    let (first, last) = (lines.first()?, lines.last()?);
    if component(&first.unfolded, "BEGIN")? != "VCARD"
        || component(&last.unfolded, "END")? != "VCARD"
    {
        return None;
    }
    let mut out = String::with_capacity(raw.len() + 16);
    push_lines(&mut out, &lines);
    Some(out)
}

/// What the archive holds, for the README.
#[derive(Default)]
pub(super) struct Report {
    pub accounts: Vec<AccountReport>,
    pub calendars: Vec<CollectionReport>,
    pub address_books: Vec<CollectionReport>,
}

pub(super) struct AccountReport {
    pub label: String,
    pub directory: String,
    pub folders: Vec<FolderReport>,
}

pub(super) struct FolderReport {
    pub name: String,
    pub entry: String,
    pub exported: u64,
    /// Messages left out: Postroom has not stored their body.
    pub missing: u64,
}

pub(super) struct CollectionReport {
    pub name: String,
    pub entry: String,
    pub exported: u64,
    /// Stored objects left out: they are not complete iCalendar or vCard objects.
    pub unreadable: u64,
}

fn count(n: u64, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

/// The README: what the archive holds, when the snapshot was taken, and what it leaves out.
pub(super) fn readme(report: &Report, snapshot: jiff::Timestamp) -> String {
    let mut text = String::new();
    let missing: u64 = report
        .accounts
        .iter()
        .flat_map(|account| &account.folders)
        .map(|folder| folder.missing)
        .sum();
    let unreadable: u64 = report
        .calendars
        .iter()
        .chain(&report.address_books)
        .map(|collection| collection.unreadable)
        .sum();
    let _ = write!(
        text,
        "Postroom data export\n\
         ====================\n\
         \n\
         Snapshot taken: {} UTC\n\
         Postroom version: {}\n\
         \n\
         This archive holds your mail, calendars and contacts as Postroom stored them at the\n\
         snapshot time, in standard formats that other programs open.\n\
         \n\
         - mail/<account>/<folder>.mbox: one file per mail folder, in mboxrd format. Each\n\
         \x20 message is its original source, attachments included. Mail programs can import it.\n\
         - calendars/<calendar>.ics: one iCalendar file per calendar.\n\
         - contacts/<address book>.vcf: one vCard file per address book.\n\
         \n\
         Keep this file safe: it is not encrypted.\n\
         \n",
        snapshot.strftime("%Y-%m-%d %H:%M:%S"),
        env!("CARGO_PKG_VERSION"),
    );
    text.push_str("Mail\n----\n\n");
    if report.accounts.is_empty() {
        text.push_str("No mail accounts.\n\n");
    }
    for account in &report.accounts {
        let _ = writeln!(text, "{} ({}/)", account.label, account.directory);
        if account.folders.is_empty() {
            text.push_str("  No folders.\n");
        }
        for folder in &account.folders {
            let _ = write!(
                text,
                "  {}: {}",
                folder.name,
                count(folder.exported, "message", "messages")
            );
            if folder.missing > 0 {
                let _ = write!(
                    text,
                    ", {} left out (no stored body)",
                    count(folder.missing, "message", "messages")
                );
            }
            let _ = writeln!(text, " -> {}", folder.entry);
        }
        text.push('\n');
    }
    for (title, collections, empty, one, many) in [
        (
            "Calendars\n---------\n\n",
            &report.calendars,
            "No calendars.\n",
            "item",
            "items",
        ),
        (
            "Contacts\n--------\n\n",
            &report.address_books,
            "No address books.\n",
            "contact",
            "contacts",
        ),
    ] {
        text.push_str(title);
        if collections.is_empty() {
            text.push_str(empty);
        }
        for collection in collections {
            let _ = write!(
                text,
                "  {}: {}",
                collection.name,
                count(collection.exported, one, many)
            );
            if collection.unreadable > 0 {
                let _ = write!(
                    text,
                    ", {} left out (not a complete object)",
                    count(collection.unreadable, one, many)
                );
            }
            let _ = writeln!(text, " -> {}", collection.entry);
        }
        text.push('\n');
    }
    text.push_str("Completeness\n------------\n\n");
    if missing == 0 && unreadable == 0 {
        text.push_str("Every stored message, calendar item and contact is in this archive.\n");
    } else {
        if missing > 0 {
            let _ = writeln!(
                text,
                "{} left out: Postroom has not downloaded their body from the mail server. The\n\
                 export does not fetch them. They are still on your mail server.",
                count(missing, "message was", "messages were")
            );
        }
        if unreadable > 0 {
            let _ = writeln!(
                text,
                "{} left out: they are not complete iCalendar or vCard objects.",
                count(
                    unreadable,
                    "calendar item or contact was",
                    "calendar items or contacts were"
                )
            );
        }
    }
    text.push_str(
        "\nNot included\n------------\n\n\
         - Passwords, tokens and keys: those of your connected accounts and AI provider, your\n\
         \x20 sessions, MCP tokens and OAuth grants.\n\
         - Postroom's own data about your mail: tags, AI suggestions, search indexes and\n\
         \x20 highlights, and drafts and Outbox messages that are not in a mail folder.\n\
         - Settings, background work and the activity history.\n\
         - Other users' data, and the server's own data.\n",
    );
    text
}
