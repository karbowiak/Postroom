//! Builds an export's archive. The user's mail, calendars and contacts are read in one read
//! transaction per area, a row at a time, and handed over a short channel to a blocking thread
//! that deflates them into the ZIP archive and encrypts it into the export's file. At most a few
//! messages are in memory at once.

use std::{
    collections::HashSet,
    io::BufWriter,
    time::{Duration, Instant},
};

use anyhow::{Context, anyhow, bail};
use futures_util::TryStreamExt;
use sqlx::{FromRow, SqlitePool};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use super::{
    ExportPhase,
    archive::ZipWriter,
    content::{self, AccountReport, CollectionReport, FolderReport, Names, Report},
    sealed::Sealer,
};
use crate::live;

/// How often the export's progress is saved for the app.
const REPORT_EVERY: Duration = Duration::from_secs(1);
/// Data waits for the writer in pieces of about this size.
const PIECE: usize = 256 * 1024;

/// Why a build ended early.
pub(super) enum Stop {
    /// The export was cancelled or deleted: its row is gone.
    Cancelled,
    /// The job was asked to stop: the worker shuts down, River cancelled it, or it ran too long.
    Interrupted,
    Failed(anyhow::Error),
}

impl From<anyhow::Error> for Stop {
    fn from(error: anyhow::Error) -> Self {
        Self::Failed(error)
    }
}

impl From<sqlx::Error> for Stop {
    fn from(error: sqlx::Error) -> Self {
        Self::Failed(error.into())
    }
}

impl From<std::io::Error> for Stop {
    fn from(error: std::io::Error) -> Self {
        Self::Failed(error.into())
    }
}

/// What the producer hands the writer.
enum Piece {
    Start(String),
    Data(Vec<u8>),
    Finish,
}

pub(super) struct Build<'a> {
    pub db: &'a SqlitePool,
    pub export: &'a str,
    pub stop: &'a CancellationToken,
}

/// Writes the archive of `build` into `file`, encrypted with `key`. Returns the archive's length.
pub(super) async fn archive(
    build: Build<'_>,
    file: std::fs::File,
    key: [u8; 32],
    snapshot: jiff::Timestamp,
) -> Result<u64, Stop> {
    let (sender, receiver) = mpsc::channel(4);
    let modified = snapshot
        .to_zoned_datetime(jiff::tz::TimeZone::UTC)
        .datetime();
    let writer = tokio::task::spawn_blocking(move || write(receiver, file, &key, modified));
    let mut out = Out {
        sender,
        buffer: Vec::with_capacity(PIECE),
    };
    let produced = produce(&build, &mut out, snapshot).await;
    let produced = match produced {
        Ok(()) => out.finish().await,
        stopped => stopped,
    };
    drop(out);
    let written = writer
        .await
        .map_err(|error| anyhow!("the export writer stopped: {error}"))?;
    match (produced, written) {
        (Ok(()), Ok(length)) => Ok(length),
        // The writer failed first, and the producer found the channel closed.
        (Err(Stop::Failed(_)), Err(error)) => Err(Stop::Failed(error)),
        (Err(stop), _) => Err(stop),
        (Ok(()), Err(error)) => Err(Stop::Failed(error)),
    }
}

/// The blocking side: ZIP, then encryption, then the file.
fn write(
    mut receiver: mpsc::Receiver<Piece>,
    file: std::fs::File,
    key: &[u8; 32],
    modified: jiff::civil::DateTime,
) -> anyhow::Result<u64> {
    let sealer = Sealer::new(BufWriter::with_capacity(PIECE, file), key)?;
    let mut zip = ZipWriter::new(sealer, modified);
    loop {
        match receiver.blocking_recv() {
            Some(Piece::Start(name)) => zip.start(&name)?,
            Some(Piece::Data(data)) => zip.write(&data)?,
            Some(Piece::Finish) => break,
            None => bail!("the export stopped before it finished"),
        }
    }
    let (sealer, length) = zip.finish()?;
    let file = sealer
        .finish()?
        .into_inner()
        .map_err(|error| error.into_error())?;
    file.sync_all().context("save the export")?;
    Ok(length)
}

/// The producer's end of the channel, which gathers small writes into pieces.
struct Out {
    sender: mpsc::Sender<Piece>,
    buffer: Vec<u8>,
}

impl Out {
    async fn send(&mut self, piece: Piece) -> Result<(), Stop> {
        self.sender
            .send(piece)
            .await
            .map_err(|_| Stop::Failed(anyhow!("the export writer stopped")))
    }

    async fn flush(&mut self) -> Result<(), Stop> {
        if !self.buffer.is_empty() {
            let data = std::mem::replace(&mut self.buffer, Vec::with_capacity(PIECE));
            self.send(Piece::Data(data)).await?;
        }
        Ok(())
    }

    async fn start(&mut self, name: String) -> Result<(), Stop> {
        self.flush().await?;
        self.send(Piece::Start(name)).await
    }

    async fn data(&mut self, data: &[u8]) -> Result<(), Stop> {
        self.buffer.extend_from_slice(data);
        if self.buffer.len() >= PIECE {
            self.flush().await?;
        }
        Ok(())
    }

    async fn finish(&mut self) -> Result<(), Stop> {
        self.flush().await?;
        self.send(Piece::Finish).await
    }
}

/// The export's progress, saved on its row for the app about once a second. Saving finds a
/// cancelled export: its row is gone.
struct Progress<'a> {
    build: &'a Build<'a>,
    phase: ExportPhase,
    done: i64,
    total: i64,
    reported: Instant,
}

impl Progress<'_> {
    async fn report(&mut self) -> Result<(), Stop> {
        let updated = sqlx::query(
            "UPDATE exports SET phase=?,progress_done=?,progress_total=? WHERE id=? AND state='building'",
        )
        .bind(self.phase)
        .bind(self.done.min(self.total))
        .bind(self.total)
        .bind(self.build.export)
        .execute(self.build.db)
        .await?
        .rows_affected();
        if updated == 0 {
            return Err(Stop::Cancelled);
        }
        live::publish(self.build.db, live::Topic::Activity).await?;
        self.reported = Instant::now();
        Ok(())
    }

    async fn phase(&mut self, phase: ExportPhase) -> Result<(), Stop> {
        self.phase = phase;
        self.report().await
    }

    async fn step(&mut self) -> Result<(), Stop> {
        if self.build.stop.is_cancelled() {
            return Err(Stop::Interrupted);
        }
        self.done += 1;
        if self.reported.elapsed() >= REPORT_EVERY {
            self.report().await?;
        }
        Ok(())
    }
}

async fn produce(build: &Build<'_>, out: &mut Out, snapshot: jiff::Timestamp) -> Result<(), Stop> {
    let total: i64 = sqlx::query_scalar(
        "SELECT (SELECT count(*) FROM placements p
                 JOIN folders f ON f.id=p.folder_id AND f.uid_validity=p.uid_validity
                 JOIN accounts a ON a.id=f.account_id AND a.type='mail' WHERE f.selectable=1)
              + (SELECT count(*) FROM items)",
    )
    .fetch_one(build.db)
    .await?;
    let mut progress = Progress {
        build,
        phase: ExportPhase::Mail,
        done: 0,
        total,
        reported: Instant::now(),
    };
    progress.report().await?;
    let mut names = Names::default();
    let report = Report {
        accounts: mail(build, out, &mut progress, &mut names).await?,
        calendars: collections(build, out, &mut progress, &mut names, Kind::Calendar).await?,
        address_books: collections(build, out, &mut progress, &mut names, Kind::AddressBook)
            .await?,
    };
    progress.phase(ExportPhase::Finishing).await?;
    out.start("README.txt".into()).await?;
    out.data(content::readme(&report, snapshot).as_bytes())
        .await
}

#[derive(FromRow)]
struct Folder {
    id: i64,
    account_id: i64,
    name: String,
    delimiter: Option<String>,
    uid_validity: i64,
}

/// Every folder of every mail account, one mbox file each.
async fn mail(
    build: &Build<'_>,
    out: &mut Out,
    progress: &mut Progress<'_>,
    names: &mut Names,
) -> Result<Vec<AccountReport>, Stop> {
    progress.phase(ExportPhase::Mail).await?;
    // One snapshot of the mail: what a sync changes meanwhile is not in the archive.
    let mut snapshot = build.db.begin().await?;
    let accounts: Vec<(i64, String)> =
        sqlx::query_as("SELECT id,label FROM accounts WHERE type='mail' ORDER BY id")
            .fetch_all(&mut *snapshot)
            .await?;
    let folders: Vec<Folder> = sqlx::query_as(
        "SELECT f.id,f.account_id,f.name,f.delimiter,f.uid_validity FROM folders f
         WHERE f.selectable=1 AND f.uid_validity IS NOT NULL ORDER BY f.account_id,f.path",
    )
    .fetch_all(&mut *snapshot)
    .await?;
    let mut reports = Vec::with_capacity(accounts.len());
    for (account, label) in accounts {
        let directory = names.unique("mail", &content::safe_part(&label, "Mail"), "");
        let mut report = AccountReport {
            label,
            directory: directory.clone(),
            folders: Vec::new(),
        };
        for folder in folders.iter().filter(|folder| folder.account_id == account) {
            let path = content::folder_path(&folder.name, folder.delimiter.as_deref());
            let entry = names.unique(&directory, &path, "mbox");
            out.start(entry.clone()).await?;
            let (mut exported, mut missing) = (0, 0);
            let mut rows = sqlx::query_as::<_, (String, i64, Option<Vec<u8>>)>(
                "SELECT m.from_address,coalesce(m.sent_at,m.arrived_at),s.raw
                 FROM placements p JOIN messages m ON m.id=p.message_id
                 LEFT JOIN message_sources s ON s.message_id=m.id
                 WHERE p.folder_id=? AND p.uid_validity=? ORDER BY p.uid",
            )
            .bind(folder.id)
            .bind(folder.uid_validity)
            .fetch(&mut *snapshot);
            let mut message = Vec::new();
            while let Some((sender, at, source)) = rows.try_next().await? {
                match source {
                    Some(source) => {
                        message.clear();
                        content::mbox_message(&sender, at, &source, &mut message);
                        out.data(&message).await?;
                        exported += 1;
                    }
                    None => missing += 1,
                }
                progress.step().await?;
            }
            report.folders.push(FolderReport {
                name: folder.name.clone(),
                entry,
                exported,
                missing,
            });
        }
        reports.push(report);
    }
    snapshot.rollback().await?;
    Ok(reports)
}

#[derive(Clone, Copy)]
enum Kind {
    Calendar,
    AddressBook,
}

/// Every calendar or every address book, one file each.
async fn collections(
    build: &Build<'_>,
    out: &mut Out,
    progress: &mut Progress<'_>,
    names: &mut Names,
    kind: Kind,
) -> Result<Vec<CollectionReport>, Stop> {
    let (phase, stored, directory, fallback, extension) = match kind {
        Kind::Calendar => (
            ExportPhase::Calendars,
            "calendar",
            "calendars",
            "Calendar",
            "ics",
        ),
        Kind::AddressBook => (
            ExportPhase::Contacts,
            "address_book",
            "contacts",
            "Contacts",
            "vcf",
        ),
    };
    progress.phase(phase).await?;
    let mut snapshot = build.db.begin().await?;
    let collections: Vec<(i64, String)> =
        sqlx::query_as("SELECT id,name FROM collections WHERE kind=? ORDER BY account_id,name,id")
            .bind(stored)
            .fetch_all(&mut *snapshot)
            .await?;
    let mut reports = Vec::with_capacity(collections.len());
    for (id, name) in collections {
        let entry = names.unique(directory, &content::safe_part(&name, fallback), extension);
        out.start(entry.clone()).await?;
        if let Kind::Calendar = kind {
            out.data(content::calendar_start(&name).as_bytes()).await?;
        }
        let (mut exported, mut unreadable) = (0, 0);
        let mut zones = HashSet::new();
        let mut items = sqlx::query_scalar::<_, String>(
            "SELECT raw FROM items WHERE collection_id=? ORDER BY id",
        )
        .bind(id)
        .fetch(&mut *snapshot);
        while let Some(raw) = items.try_next().await? {
            let text = match kind {
                Kind::Calendar => content::calendar_components(&raw, &mut zones),
                Kind::AddressBook => content::vcard(&raw),
            };
            match text {
                Some(text) => {
                    out.data(text.as_bytes()).await?;
                    exported += 1;
                }
                None => unreadable += 1,
            }
            progress.step().await?;
        }
        if let Kind::Calendar = kind {
            out.data(content::CALENDAR_END.as_bytes()).await?;
        }
        reports.push(CollectionReport {
            name,
            entry,
            exported,
            unreadable,
        });
    }
    snapshot.rollback().await?;
    Ok(reports)
}
