//! Data migrations: work over existing data that a release needs done before Postroom serves, such
//! as filling a new index from data stored before it. Schema changes stay SQL migrations; these
//! steps run after them, when a process that serves or works starts (`serve`, `queue:work`) and on
//! `database:migrate`, once per mailbox each. A step reports how far it is, and the console shows
//! it every few seconds with an estimate of the time left, so a long first start says what it is
//! doing. A step that was interrupted runs again, so each must be safe to repeat.

use std::{
    future::Future,
    pin::Pin,
    time::{Duration, Instant},
};

use anyhow::{Context, Result};
use sqlx::SqlitePool;

use crate::{cli::Console, storage::Store};

/// How often a running step prints its progress.
const REPORT_EVERY: Duration = Duration::from_secs(2);

type StepFuture<'a> = Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>>;

/// One data migration over a mailbox.
struct Step {
    /// Its record in the mailbox's `data_migrations`. Never rename a step that shipped.
    name: &'static str,
    /// What the console says it does.
    label: &'static str,
    run: for<'a> fn(&'a SqlitePool, &'a mut Progress) -> StepFuture<'a>,
}

const STEPS: &[Step] = &[Step {
    name: "vector-index",
    label: "Building the search index",
    run: |db, progress| Box::pin(crate::search_ai::backfill_vector_index(db, progress)),
}];

/// How far a step is: units of work done out of a total, printed with the rate so far. Database
/// conversions (`crate::encryption`) report with it too.
pub struct Progress {
    console: Console,
    label: String,
    unit: &'static str,
    total: u64,
    done: u64,
    started: Instant,
    reported: Instant,
}

impl Progress {
    pub(crate) fn new(console: Console, label: String) -> Self {
        let now = Instant::now();
        Self {
            console,
            label,
            unit: "",
            total: 0,
            done: 0,
            started: now,
            reported: now,
        }
    }

    /// Names what is counted, such as ` MB`, after the total.
    pub(crate) fn unit(mut self, unit: &'static str) -> Self {
        self.unit = unit;
        self
    }

    /// Sets how much work the step has in all.
    pub fn total(&mut self, total: u64) {
        self.total = total;
    }

    /// Records `units` more done, and prints the progress when it is time.
    pub fn advance(&mut self, units: u64) {
        self.set(self.done + units);
    }

    /// Records how much is done in all, and prints the progress when it is time.
    pub(crate) fn set(&mut self, done: u64) {
        self.done = done;
        if self.reported.elapsed() >= REPORT_EVERY {
            self.reported = Instant::now();
            self.console.info("upgrade", self.line());
        }
    }

    fn line(&self) -> String {
        let total = self.total.max(self.done);
        let percent = (self.done * 100).checked_div(total).unwrap_or(100);
        let left = remaining(self.started.elapsed(), self.done, total)
            .map(|left| format!(" · about {} left", duration(left)))
            .unwrap_or_default();
        format!(
            "{} · {} of {}{} ({percent}%){left}",
            self.label,
            thousands(self.done),
            thousands(total),
            self.unit
        )
    }

    pub(crate) fn finish(&self) {
        self.console.success(
            "upgrade",
            format_args!(
                "{} · done in {}",
                self.label,
                duration(self.started.elapsed())
            ),
        );
    }
}

/// The time the rest takes at the rate so far, once there is a rate.
fn remaining(elapsed: Duration, done: u64, total: u64) -> Option<Duration> {
    (done > 0 && done < total).then(|| elapsed.mul_f64((total - done) as f64 / done as f64))
}

/// `45 s`, `1 min 9 s`, `12 min`, `1 h 20 min`.
fn duration(time: Duration) -> String {
    let seconds = time.as_secs();
    match seconds {
        0..60 => format!("{} s", seconds.max(1)),
        60..600 => format!("{} min {} s", seconds / 60, seconds % 60),
        600..3600 => format!("{} min", seconds.div_ceil(60)),
        _ => format!("{} h {} min", seconds / 3600, seconds % 3600 / 60),
    }
}

/// `56,656`.
fn thousands(value: u64) -> String {
    let digits = value.to_string();
    let mut out = String::new();
    for (i, digit) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(digit);
    }
    out
}

/// Runs the data migrations each mailbox still needs, before the caller serves or works.
pub async fn run(store: &Store, console: Console) -> Result<()> {
    let users: Vec<i64> =
        sqlx::query_scalar("SELECT id FROM users WHERE purge_requested_at IS NULL ORDER BY id")
            .fetch_all(&store.server)
            .await?;
    for user in users {
        let Some(mailbox) = store.existing_mailbox(user).await? else {
            continue;
        };
        for step in STEPS {
            let done: bool =
                sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM data_migrations WHERE name = ?)")
                    .bind(step.name)
                    .fetch_one(&mailbox.db)
                    .await?;
            if done {
                continue;
            }
            let mut progress = Progress::new(console, format!("{} · user {user}", step.label));
            (step.run)(&mailbox.db, &mut progress)
                .await
                .with_context(|| format!("data migration {} for user {user}", step.name))?;
            sqlx::query(
                "INSERT INTO data_migrations(name, completed_at) VALUES (?, unixepoch())
                 ON CONFLICT(name) DO NOTHING",
            )
            .bind(step.name)
            .execute(&mailbox.db)
            .await?;
            progress.finish();
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn progress_reads_as_a_person_would_say_it() {
        assert_eq!(thousands(0), "0");
        assert_eq!(thousands(999), "999");
        assert_eq!(thousands(56_656), "56,656");
        assert_eq!(thousands(1_234_567), "1,234,567");
        assert_eq!(duration(Duration::from_millis(300)), "1 s");
        assert_eq!(duration(Duration::from_secs(45)), "45 s");
        assert_eq!(duration(Duration::from_secs(69)), "1 min 9 s");
        assert_eq!(duration(Duration::from_secs(601)), "11 min");
        assert_eq!(duration(Duration::from_secs(4_800)), "1 h 20 min");
        // A quarter done in ten seconds leaves thirty.
        assert_eq!(
            remaining(Duration::from_secs(10), 250, 1_000),
            Some(Duration::from_secs(30))
        );
        assert_eq!(remaining(Duration::from_secs(10), 0, 1_000), None);
        assert_eq!(remaining(Duration::from_secs(10), 1_000, 1_000), None);
    }
}
