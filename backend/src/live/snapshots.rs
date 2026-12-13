use schemars::JsonSchema;
use std::{future::Future, io, time::Duration};

use serde::Serialize;
use sqlx::SqlitePool;
use tokio::{sync::Semaphore, time::timeout};

use crate::{
    api::Server,
    operations::{LiveSystemSnapshot, UserStatus, workspace_status},
    search_ai::classifier::{UsageSummary, usage_summary},
};

use super::wire::{LiveServerMessage, LiveSubscriptionTopic};

pub(super) const MAX_SNAPSHOT_MESSAGE_BYTES: usize = 64 * 1024;
pub(super) const PANEL_REFRESH_INTERVAL: Duration = Duration::from_secs(30);
const SNAPSHOT_TIMEOUT: Duration = Duration::from_millis(500);
static SNAPSHOT_SLOTS: Semaphore = Semaphore::const_new(4);

#[derive(Clone, Copy, Default)]
pub(super) struct Panels {
    system: bool,
    usage: bool,
}

impl Panels {
    pub fn from_topics(topics: &[LiveSubscriptionTopic]) -> Self {
        let mut panels = Self::default();
        for topic in topics {
            match topic {
                LiveSubscriptionTopic::System => panels.system = true,
                LiveSubscriptionTopic::AiUsage => panels.usage = true,
            }
        }
        panels
    }

    pub fn any(self) -> bool {
        self.system || self.usage
    }

    pub fn requested(self, sample_due: bool, usage_event: bool) -> Self {
        Self {
            system: self.system && sample_due,
            usage: self.usage && (sample_due || usage_event),
        }
    }
}

/// Optional current data sent with `resync` and `events` messages to a visible client.
#[derive(Default, Serialize, JsonSchema)]
pub(super) struct LiveSnapshots {
    /// The signed-in tenant's current workspace status, in the GET /api/status shape.
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<UserStatus>,
    /// Safe runtime and SQLite facts for the system panel.
    #[serde(skip_serializing_if = "Option::is_none")]
    system: Option<LiveSystemSnapshot>,
    /// Tenant AI measurements in the GET /api/ai/usage shape.
    #[serde(skip_serializing_if = "Option::is_none")]
    usage: Option<Vec<UsageSummary>>,
}

impl LiveSnapshots {
    pub fn any(&self) -> bool {
        self.status.is_some() || self.system.is_some() || self.usage.is_some()
    }
}

async fn read<T, E>(requested: bool, query: impl Future<Output = Result<T, E>>) -> Option<T> {
    if requested {
        timeout(SNAPSHOT_TIMEOUT, query).await.ok()?.ok()
    } else {
        None
    }
}

pub(super) async fn collect(
    server: &Server,
    user: i64,
    db: &SqlitePool,
    frame: &LiveServerMessage,
    status: bool,
    panels: Panels,
) -> LiveSnapshots {
    if !status && !panels.any() {
        return LiveSnapshots::default();
    }
    let Some(mut budget) = remaining_size(frame, MAX_SNAPSHOT_MESSAGE_BYTES) else {
        return LiveSnapshots::default();
    };
    let Ok(_slot) = SNAPSHOT_SLOTS.try_acquire() else {
        return LiveSnapshots::default();
    };
    let (status, system, usage) = tokio::join!(
        read(status, workspace_status(server, user)),
        read(
            panels.system,
            LiveSystemSnapshot::read(&server.store.server)
        ),
        read(panels.usage, usage_summary(db)),
    );
    LiveSnapshots {
        status: fit(&mut budget, "status", status),
        system: fit(&mut budget, "system", system),
        usage: fit(&mut budget, "usage", usage),
    }
}

// Measure encoded JSON without allocating an oversized frame. The flattened
// property contributes a comma, two quotes and a colon in addition to its value.
fn fit<T: Serialize>(budget: &mut usize, field: &str, value: Option<T>) -> Option<T> {
    let value = value?;
    let available = budget.checked_sub(field.len() + 4)?;
    *budget = remaining_size(&value, available)?;
    Some(value)
}

fn remaining_size(value: &impl Serialize, bytes: usize) -> Option<usize> {
    struct Budget(usize);

    impl io::Write for Budget {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            self.0 = self
                .0
                .checked_sub(buf.len())
                .ok_or(io::ErrorKind::WriteZero)?;
            Ok(buf.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    let mut budget = Budget(bytes);
    serde_json::to_writer(&mut budget, value).ok()?;
    Some(budget.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_budget_leaves_room_for_smaller_fields_after_an_oversized_one() {
        let mut budget = 32;
        let huge = "é".repeat(32);
        assert!(fit(&mut budget, "status", Some(huge)).is_none());
        assert_eq!(budget, 32);
        let unicode = "é\u{1}";
        assert_eq!(fit(&mut budget, "system", Some(unicode)), Some(unicode));
        assert_eq!(
            budget,
            32 - b",\"system\":\"".len() - "é".len() - b"\\u0001\"".len()
        );
    }
}
