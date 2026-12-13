//! A ZIP archive written front to back, for a destination that cannot seek (the export's encrypted
//! file). Each entry is deflated, and a data descriptor after its data gives its checksum and
//! sizes, which the central directory repeats. ZIP64 records appear only where a size, an offset or
//! the number of entries needs them (APPNOTE 6.3, sections 4.3.9 and 4.5.3).

use std::io::{self, Write};

use crc32fast::Hasher;
use flate2::{Compression, write::DeflateEncoder};

const LOCAL_HEADER: u32 = 0x0403_4b50;
const DATA_DESCRIPTOR: u32 = 0x0807_4b50;
const CENTRAL_HEADER: u32 = 0x0201_4b50;
const ZIP64_END: u32 = 0x0606_4b50;
const ZIP64_LOCATOR: u32 = 0x0706_4b50;
const END: u32 = 0x0605_4b50;
const ZIP64_EXTRA: u16 = 0x0001;
/// Sizes follow the data (bit 3), and names are UTF-8 (bit 11).
const FLAGS: u16 = 0x0808;
const DEFLATE: u16 = 8;
const VERSION: u16 = 20;
const VERSION_ZIP64: u16 = 45;
/// Made on Unix, so the external attributes carry a file mode.
const MADE_ON_UNIX: u16 = 3 << 8;
/// A regular file that its owner can write and everyone can read: `-rw-r--r--`.
const FILE_MODE: u32 = 0o100_644 << 16;

/// The destination, and the bytes written to it so far, which place each header.
struct Counting<W> {
    inner: W,
    written: u64,
}

impl<W: Write> Write for Counting<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let written = self.inner.write(buf)?;
        self.written += written as u64;
        Ok(written)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

/// An entry the central directory lists.
struct Entry {
    name: Vec<u8>,
    offset: u64,
    crc: u32,
    compressed: u64,
    size: u64,
}

/// The entry being written: its deflater owns the destination until the entry ends.
struct Open<W: Write> {
    encoder: DeflateEncoder<Counting<W>>,
    name: Vec<u8>,
    offset: u64,
    data_start: u64,
    crc: Hasher,
    size: u64,
}

pub(super) struct ZipWriter<W: Write> {
    /// The destination between entries.
    idle: Option<Counting<W>>,
    open: Option<Open<W>>,
    entries: Vec<Entry>,
    time: u16,
    date: u16,
    /// The largest value a 32-bit field takes before ZIP64 holds it instead (lower in tests).
    limit: u64,
}

impl<W: Write> ZipWriter<W> {
    /// A new archive whose entries carry `modified`, a UTC time, as their time.
    pub(super) fn new(inner: W, modified: jiff::civil::DateTime) -> Self {
        let (time, date) = dos_time(modified);
        Self {
            idle: Some(Counting { inner, written: 0 }),
            open: None,
            entries: Vec::new(),
            time,
            date,
            limit: u64::from(u32::MAX),
        }
    }

    #[cfg(test)]
    pub(super) fn with_limit(mut self, limit: u64) -> Self {
        self.limit = limit;
        self
    }

    /// Ends the open entry and starts one at `name`, a relative path with `/` between its parts.
    pub(super) fn start(&mut self, name: &str) -> io::Result<()> {
        self.finish_entry()?;
        let mut out = self.idle.take().ok_or_else(closed)?;
        let offset = out.written;
        let name = name.as_bytes().to_vec();
        let length = u16::try_from(name.len())
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "entry name too long"))?;
        let mut header = Vec::with_capacity(30 + name.len());
        header.extend(LOCAL_HEADER.to_le_bytes());
        header.extend(VERSION.to_le_bytes());
        header.extend(FLAGS.to_le_bytes());
        header.extend(DEFLATE.to_le_bytes());
        header.extend(self.time.to_le_bytes());
        header.extend(self.date.to_le_bytes());
        // The checksum and the sizes follow the data, in the data descriptor.
        header.extend([0; 12]);
        header.extend(length.to_le_bytes());
        header.extend(0_u16.to_le_bytes());
        header.extend(&name);
        out.write_all(&header)?;
        let data_start = out.written;
        self.open = Some(Open {
            encoder: DeflateEncoder::new(out, Compression::fast()),
            name,
            offset,
            data_start,
            crc: Hasher::new(),
            size: 0,
        });
        Ok(())
    }

    /// Adds `data` to the open entry.
    pub(super) fn write(&mut self, data: &[u8]) -> io::Result<()> {
        let open = self.open.as_mut().ok_or_else(closed)?;
        open.crc.update(data);
        open.size += data.len() as u64;
        open.encoder.write_all(data)
    }

    fn finish_entry(&mut self) -> io::Result<()> {
        let Some(open) = self.open.take() else {
            return Ok(());
        };
        let mut out = open.encoder.finish()?;
        let compressed = out.written - open.data_start;
        let crc = open.crc.finalize();
        let mut descriptor = Vec::with_capacity(24);
        descriptor.extend(DATA_DESCRIPTOR.to_le_bytes());
        descriptor.extend(crc.to_le_bytes());
        if compressed >= self.limit || open.size >= self.limit {
            descriptor.extend(compressed.to_le_bytes());
            descriptor.extend(open.size.to_le_bytes());
        } else {
            descriptor.extend((compressed as u32).to_le_bytes());
            descriptor.extend((open.size as u32).to_le_bytes());
        }
        out.write_all(&descriptor)?;
        self.entries.push(Entry {
            name: open.name,
            offset: open.offset,
            crc,
            compressed,
            size: open.size,
        });
        self.idle = Some(out);
        Ok(())
    }

    /// Ends the open entry and writes the central directory. Returns the destination and the
    /// archive's length.
    pub(super) fn finish(mut self) -> io::Result<(W, u64)> {
        self.finish_entry()?;
        let mut out = self.idle.take().ok_or_else(closed)?;
        let limit = self.limit;
        let large = |value: u64| value >= limit;
        let directory_start = out.written;
        for entry in &self.entries {
            let zip64 = large(entry.compressed) || large(entry.size) || large(entry.offset);
            // With ZIP64, each of these fields says "see the extra field", which holds all three.
            let field = |value: u64| if zip64 { u32::MAX } else { value as u32 };
            let version = if zip64 { VERSION_ZIP64 } else { VERSION };
            let mut header = Vec::with_capacity(46 + entry.name.len() + 28);
            header.extend(CENTRAL_HEADER.to_le_bytes());
            header.extend((MADE_ON_UNIX | version).to_le_bytes());
            header.extend(version.to_le_bytes());
            header.extend(FLAGS.to_le_bytes());
            header.extend(DEFLATE.to_le_bytes());
            header.extend(self.time.to_le_bytes());
            header.extend(self.date.to_le_bytes());
            header.extend(entry.crc.to_le_bytes());
            header.extend(field(entry.compressed).to_le_bytes());
            header.extend(field(entry.size).to_le_bytes());
            header.extend((entry.name.len() as u16).to_le_bytes());
            header.extend(if zip64 { 28_u16 } else { 0 }.to_le_bytes());
            // No comment, disk 0, no internal attributes.
            header.extend([0; 6]);
            header.extend(FILE_MODE.to_le_bytes());
            header.extend(field(entry.offset).to_le_bytes());
            header.extend(&entry.name);
            if zip64 {
                header.extend(ZIP64_EXTRA.to_le_bytes());
                header.extend(24_u16.to_le_bytes());
                header.extend(entry.size.to_le_bytes());
                header.extend(entry.compressed.to_le_bytes());
                header.extend(entry.offset.to_le_bytes());
            }
            out.write_all(&header)?;
        }
        let directory_end = out.written;
        let directory_size = directory_end - directory_start;
        let count = self.entries.len() as u64;
        let zip64 = count >= 0xFFFF || large(directory_size) || large(directory_start);
        let mut end = Vec::with_capacity(98);
        if zip64 {
            end.extend(ZIP64_END.to_le_bytes());
            end.extend(44_u64.to_le_bytes());
            end.extend((MADE_ON_UNIX | VERSION_ZIP64).to_le_bytes());
            end.extend(VERSION_ZIP64.to_le_bytes());
            // This disk and the directory's disk.
            end.extend([0; 8]);
            end.extend(count.to_le_bytes());
            end.extend(count.to_le_bytes());
            end.extend(directory_size.to_le_bytes());
            end.extend(directory_start.to_le_bytes());
            end.extend(ZIP64_LOCATOR.to_le_bytes());
            end.extend(0_u32.to_le_bytes());
            end.extend(directory_end.to_le_bytes());
            end.extend(1_u32.to_le_bytes());
        }
        let count16 = if zip64 { u16::MAX } else { count as u16 };
        let field = |value: u64| if zip64 { u32::MAX } else { value as u32 };
        end.extend(END.to_le_bytes());
        end.extend([0; 4]);
        end.extend(count16.to_le_bytes());
        end.extend(count16.to_le_bytes());
        end.extend(field(directory_size).to_le_bytes());
        end.extend(field(directory_start).to_le_bytes());
        end.extend(0_u16.to_le_bytes());
        out.write_all(&end)?;
        out.flush()?;
        Ok((out.inner, out.written))
    }
}

fn closed() -> io::Error {
    io::Error::other("the archive has no open entry")
}

/// MS-DOS time and date fields: two-second steps, years from 1980 to 2107.
fn dos_time(at: jiff::civil::DateTime) -> (u16, u16) {
    let year = at.year().clamp(1980, 2107) as u16;
    let time =
        ((at.hour() as u16) << 11) | ((at.minute() as u16) << 5) | ((at.second() as u16) / 2);
    let date = ((year - 1980) << 9) | ((at.month() as u16) << 5) | (at.day() as u16);
    (time, date)
}
