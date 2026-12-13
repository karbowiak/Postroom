use anyhow::Result;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sqlx::{QueryBuilder, Sqlite, Transaction, types::Json as SqlJson};

use crate::{auth, search_ai::classifier, storage::Store};

use super::{ApiError, BundleCount, bad_filters};

/// Folder role: `sent`, `junk`, `trash`, `archive`, `drafts` or `outbox`.
#[derive(Clone, Copy, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Collection {
    Sent,
    Junk,
    Trash,
    Archive,
    Drafts,
    Outbox,
}

impl Collection {
    /// The stored folder role (imap::reconcile::assign_roles) behind the collection.
    fn role(self) -> &'static str {
        match self {
            Self::Sent => "sent",
            Self::Junk => "junk",
            Self::Trash => "trash",
            Self::Archive => "archive",
            Self::Drafts => "drafts",
            Self::Outbox => "outbox",
        }
    }
}

#[derive(Default, Serialize)]
pub(super) struct Scope {
    pub mail_account_id: Option<i64>,
    pub folder: Option<String>,
    pub collection: Option<Collection>,
    pub unread: Option<bool>,
    pub flagged: Option<bool>,
    pub has_attachments: Option<bool>,
    pub tag_id: Option<i64>,
}

pub(super) use crate::mail_api::COPIES as MESSAGES;
/// Copies and folders without their messages: `Scope::restrict` reaches a message through
/// `p.message_id`, so finding and counting cards reads no message rows.
pub(super) use crate::mail_api::LISTED;

// A draft may have a confirmed server copy under a different Message-ID.
pub(super) const EXCLUDE_MIRRORS: &str = " AND NOT EXISTS (
    SELECT 1 FROM drafts d WHERE d.account_id=f.account_id AND (
        (d.mirror_phase='confirmed' AND (d.mirror_folder_id,d.mirror_uid_validity,d.mirror_uid)
                                         =(p.folder_id,p.uid_validity,p.uid))
        OR trim(d.message_id,'<>')=m.message_id
    ))";

impl Scope {
    pub fn validate(&self, folder_limit: usize) -> Result<(), ApiError> {
        if self.mail_account_id.is_some_and(|id| id <= 0)
            || self.tag_id.is_some_and(|id| id <= 0)
            || self.folder.as_ref().is_some_and(|folder| {
                folder.is_empty()
                    || folder.chars().count() > folder_limit
                    || folder.chars().any(char::is_control)
            })
            || (self.folder.is_some() && self.collection.is_some())
        {
            return Err(bad_filters());
        }
        Ok(())
    }

    pub fn restrict(&self, sql: &mut QueryBuilder<Sqlite>, held: &[i64]) {
        sql.push(" WHERE f.selectable=1");
        if !held.is_empty() {
            sql.push(" AND p.id NOT IN (SELECT value FROM json_each(")
                .push_bind(SqlJson(held))
                .push("))");
        }
        if let Some(id) = self.mail_account_id {
            sql.push(" AND f.account_id=").push_bind(id);
        }
        if let Some(folder) = &self.folder {
            if folder.eq_ignore_ascii_case("INBOX") {
                sql.push(" AND f.path='INBOX' COLLATE NOCASE");
            } else {
                sql.push(" AND f.path=").push_bind(folder);
            }
        }
        if let Some(collection) = self.collection {
            sql.push(" AND f.role=").push_bind(collection.role());
        }
        for (column, value) in [
            ("p.seen", self.unread.map(|unread| !unread)),
            ("p.flagged", self.flagged),
        ] {
            if let Some(value) = value {
                sql.push(" AND ").push(column).push("=").push_bind(value);
            }
        }
        if let Some(value) = self.has_attachments {
            sql.push(if value { " AND " } else { " AND NOT " })
                .push(crate::mail_api::WITH_ATTACHMENTS);
        }
        if let Some(tag) = self.tag_id {
            sql.push(
                " AND EXISTS(SELECT 1 FROM message_tags a
                WHERE a.message_id=p.message_id AND a.state='accepted' AND a.tag_id=",
            )
            .push_bind(tag)
            .push(")");
        }
    }
}

pub(crate) struct ReadSnapshot {
    pub db: Transaction<'static, Sqlite>,
    /// Placement IDs temporarily hidden from Inbox and status counts.
    pub held: Vec<i64>,
}

impl ReadSnapshot {
    pub async fn open(store: &Store, user: i64) -> Result<Self> {
        let mailbox = store.mailbox(user).await?;
        let mut db = mailbox.db.begin().await?;
        // The classifier holds messages. Only their eligible Inbox placements should
        // disappear from the sidebar and the grouped view while that work runs.
        let messages = classifier::held_arrivals(
            &mut db,
            &store.server,
            user,
            auth::now(),
            classifier::HoldScope::Inbox,
        )
        .await?;
        let held = if messages.is_empty() {
            Vec::new()
        } else {
            sqlx::query_scalar(
                "SELECT p.id FROM placements p JOIN folders f ON f.id=p.folder_id AND f.uid_validity=p.uid_validity
                 WHERE p.message_id IN (SELECT value FROM json_each(?))
                   AND coalesce(f.role_override,f.role,lower(f.path))='inbox' AND f.selectable=1
                   AND NOT (p.deleted OR p.draft OR p.junk)"
            ).bind(SqlJson(messages)).fetch_all(&mut *db).await?
        };
        Ok(Self { db, held })
    }

    pub async fn finish(self) -> Result<(), sqlx::Error> {
        self.db.commit().await
    }

    pub(super) async fn counts(&mut self, scope: &Scope) -> Result<Vec<BundleCount>, sqlx::Error> {
        let queue = matches!(
            scope.collection,
            Some(Collection::Drafts | Collection::Outbox)
        );
        let mut sql = QueryBuilder::new("SELECT t.id,count(*) AS count");
        // The queues compare Message-IDs (EXCLUDE_MIRRORS), so only they read the messages.
        sql.push(if queue { MESSAGES } else { LISTED }).push(
            " JOIN message_tags a ON a.message_id=p.message_id AND a.state='accepted'
            JOIN tags t ON t.id=a.tag_id",
        );

        scope.restrict(&mut sql, &self.held);
        if queue {
            sql.push(EXCLUDE_MIRRORS);
        }
        sql.push(" GROUP BY t.id ORDER BY t.position,t.id");
        sql.build_query_as().fetch_all(&mut *self.db).await
    }
}
