//! A message's conversation: the messages that answer one another through their Message-ID,
//! In-Reply-To and References headers, the user's sent mail included. Sync names each message's
//! conversation by the Message-ID of its root (`messages.conversation`), so one indexed lookup
//! finds the whole chain.

use aide::axum::{ApiRouter, routing::get_with};
use axum::{
    Json,
    extract::{Path, State},
};
use schemars::JsonSchema;
use serde::Serialize;
use sqlx::{FromRow, SqliteConnection};

use crate::{
    api::{Actor, ApiError, Server},
    mail_api::MessagePath,
};

/// The most messages a conversation lists: the newest are kept.
const LIMIT: i64 = 200;
/// How many stored roots a new message's conversation is followed through.
const DEPTH: usize = 32;

pub(crate) fn routes() -> ApiRouter<Server> {
    ApiRouter::new().api_route(
        "/api/messages/{id}/conversation",
        get_with(conversation, |op| {
            op.summary("List the conversation of a message.")
                .description(
                    "Returns the messages that answer one another through their Message-ID, \
                     In-Reply-To and References headers, oldest first, with the signed-in user's \
                     sent mail. Each message comes with the copy to open: its Inbox copy, else its \
                     newest copy. Drafts, junk, deleted mail and Trash stay out. A message without \
                     a Message-ID lists only itself. At most 200 messages, the newest. Returns 404 \
                     for an unknown message.",
                )
        }),
    )
}

/// The root a message names before its conversation is resolved: the first References entry
/// (the oldest message of the chain), else the message it answers, else the message itself.
pub(crate) fn root(
    references: Option<&str>,
    in_reply_to: Option<&str>,
    message_id: Option<&str>,
) -> Option<String> {
    [references, in_reply_to, message_id]
        .into_iter()
        .flatten()
        .map(str::trim)
        .find(|id| !id.is_empty())
        .map(|id| id.chars().take(1024).collect())
}

/// Stores the conversation of the new message `id`. A root that is itself a stored message whose
/// conversation began earlier moves up to that conversation. Messages that named this message as
/// their root before it arrived join its conversation.
pub(crate) async fn assign(
    conn: &mut SqliteConnection,
    id: i64,
    message_id: Option<&str>,
    root: Option<String>,
) -> sqlx::Result<()> {
    let Some(mut root) = root else {
        return Ok(());
    };
    for _ in 0..DEPTH {
        let earlier: Option<String> = sqlx::query_scalar(
            "SELECT conversation FROM messages
             WHERE message_id=? AND conversation IS NOT NULL AND conversation<>? LIMIT 1",
        )
        .bind(&root)
        .bind(&root)
        .fetch_optional(&mut *conn)
        .await?;
        match earlier {
            Some(earlier) => root = earlier,
            None => break,
        }
    }
    sqlx::query("UPDATE messages SET conversation=? WHERE id=?")
        .bind(&root)
        .bind(id)
        .execute(&mut *conn)
        .await?;
    if let Some(own) = message_id.filter(|own| *own != root) {
        sqlx::query("UPDATE messages SET conversation=? WHERE conversation=?")
            .bind(&root)
            .bind(own)
            .execute(&mut *conn)
            .await?;
    }
    Ok(())
}

/// One message of a conversation, with the copy a reader opens.
#[derive(Serialize, FromRow, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct ConversationMessage {
    /// Logical message ID.
    id: i64,
    /// The copy to open: the message's Inbox copy, else its newest copy.
    placement_id: i64,
    /// Mail account that holds that copy.
    account_id: i64,
    /// Wire path of that copy's folder.
    folder: String,
    /// Role of that copy's folder, such as `inbox`, `sent` or `archive`. Null for a plain folder.
    role: Option<String>,
    /// Subject header, or an empty string.
    subject: String,
    /// Display name from the From header, or an empty string.
    from_name: String,
    /// Address from the From header, or an empty string.
    from_address: String,
    /// Send time in RFC 3339 UTC. Null when the message has no usable date.
    date: Option<String>,
    /// Short preview of the plain text.
    snippet: String,
    /// The copy to open has not been read.
    unread: bool,
    /// This is the message the request named.
    current: bool,
}

/// A message's conversation, oldest first.
#[derive(Serialize, JsonSchema)]
struct Conversation {
    /// The messages, oldest first. The requested message is among them unless it has no current copy.
    messages: Vec<ConversationMessage>,
}

async fn conversation(
    Actor(user): Actor,
    State(server): State<Server>,
    Path(path): Path<MessagePath>,
) -> Result<Json<Conversation>, ApiError> {
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let mut conn = mailbox.db.acquire().await.map_err(ApiError::internal)?;
    let known: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM messages WHERE id=?)")
        .bind(path.id)
        .fetch_one(&mut *conn)
        .await
        .map_err(ApiError::internal)?;
    if !known {
        return Err(ApiError::not_found("Message not found."));
    }
    let messages = sqlx::query_as(
        "WITH chain AS (
            SELECT ?1 AS id
            UNION SELECT c.id FROM messages m JOIN messages c ON c.conversation=m.conversation
            WHERE m.id=?1 AND m.conversation IS NOT NULL
         ), copies AS (
            SELECT p.message_id,p.id,f.account_id,f.path,coalesce(f.role_override,f.role) AS role,
                   NOT p.seen AS unread,p.sent_at,
                   row_number() OVER (PARTITION BY p.message_id
                       ORDER BY coalesce(f.role_override,f.role)='inbox' DESC,p.id DESC) AS pick
            FROM chain JOIN placements p ON p.message_id=chain.id
            JOIN folders f ON f.id=p.folder_id AND f.uid_validity=p.uid_validity AND f.selectable=1
            WHERE p.draft=0 AND p.deleted=0 AND p.junk=0
              AND coalesce(f.role_override,f.role,'') NOT IN ('junk','trash')
         ), listed AS (
            SELECT m.id,c.id AS placement_id,c.account_id,c.path AS folder,c.role,m.subject,
                   m.from_name,m.from_address,coalesce(c.sent_at,m.sent_at) AS at,m.snippet,c.unread,
                   m.id=?1 AS current,
                   -- One entry per Message-ID: the same mail can be stored more than once.
                   row_number() OVER (PARTITION BY coalesce(m.message_id,'id:'||m.id)
                       ORDER BY m.id=?1 DESC,coalesce(c.role,'')='inbox' DESC,c.id DESC) AS one
            FROM copies c JOIN messages m ON m.id=c.message_id WHERE c.pick=1
         ), newest AS (
            SELECT * FROM listed WHERE one=1 ORDER BY at DESC,id DESC LIMIT ?2
         )
         SELECT id,placement_id,account_id,folder,role,subject,from_name,from_address,
                strftime('%Y-%m-%dT%H:%M:%SZ',at,'unixepoch') AS date,snippet,unread,current
         FROM newest ORDER BY at,id",
    )
    .bind(path.id)
    .bind(LIMIT)
    .fetch_all(&mut *conn)
    .await
    .map_err(ApiError::internal)?;
    Ok(Json(Conversation { messages }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::Store;

    #[test]
    fn the_root_is_the_oldest_reference_then_the_parent_then_the_message() {
        assert_eq!(
            root(Some("a@x"), Some("b@x"), Some("c@x")).as_deref(),
            Some("a@x")
        );
        assert_eq!(root(None, Some("b@x"), Some("c@x")).as_deref(), Some("b@x"));
        assert_eq!(root(Some(" "), None, Some("c@x")).as_deref(), Some("c@x"));
        assert_eq!(root(None, None, None), None);
    }

    #[tokio::test]
    async fn conversations_join_out_of_order_and_list_the_copies_to_open() -> anyhow::Result<()> {
        let directory = tempfile::tempdir()?;
        let store = Store::open(directory.path().to_path_buf()).await?;
        store.provision("alex").await?;
        let queue = riverqueue::Client::builder(store.server.clone()).build()?;
        let mailbox = store.mailbox(1).await?;
        sqlx::raw_sql(
            "INSERT INTO accounts(id,type,label) VALUES (1,'mail','Fixture');
             INSERT INTO folders(id,account_id,path,name,role,uid_validity) VALUES
               (1,1,'INBOX','Inbox','inbox',7),(2,1,'Sent','Sent','sent',7),
               (3,1,'Archive','Archive','archive',7),(4,1,'Junk','Junk','junk',7);
             INSERT INTO messages(id,identity,message_id,in_reply_to,subject,from_address,size,body_cached,sent_at) VALUES
               (1,'one','root@example.test',NULL,'Leak','alex@example.test',1,1,100),
               (2,'two','reply@example.test','root@example.test','Re: Leak','sam@example.test',1,1,200),
               (3,'three','again@example.test','reply@example.test','Re: Leak','alex@example.test',1,1,300),
               (4,'four','other@example.test',NULL,'Other','sam@example.test',1,1,150),
               (5,'five','spam@example.test','root@example.test','Re: Leak','spam@example.test',1,1,250),
               (6,'six','reply@example.test','root@example.test','Re: Leak','sam@example.test',1,1,200);
             INSERT INTO placements(id,message_id,folder_id,uid_validity,uid,sent_at) VALUES
               (10,1,2,7,1,100),(20,2,3,7,2,200),(21,2,1,7,3,200),(30,3,2,7,4,300),
               (40,4,1,7,5,150),(50,5,4,7,6,250),(60,6,3,7,7,200);",
        )
        .execute(&mailbox.db)
        .await?;
        // The reply arrives first and names the root it answers, which is not stored yet.
        let mut conn = mailbox.db.acquire().await?;
        for (id, message_id, refs, parent) in [
            (2, "reply@example.test", None, Some("root@example.test")),
            (3, "again@example.test", None, Some("reply@example.test")),
            (5, "spam@example.test", None, Some("root@example.test")),
            // The reply again, stored twice (different source bytes, same Message-ID).
            (6, "reply@example.test", None, Some("root@example.test")),
            (4, "other@example.test", None, None),
            (1, "root@example.test", None, None),
        ] {
            assign(
                &mut conn,
                id,
                Some(message_id),
                root(refs, parent, Some(message_id)),
            )
            .await?;
        }
        let rows: Vec<(i64, String)> =
            sqlx::query_as("SELECT id,conversation FROM messages ORDER BY id")
                .fetch_all(&mut *conn)
                .await?;
        assert!(rows.iter().all(|(id, root)| root
            == if *id == 4 {
                "other@example.test"
            } else {
                "root@example.test"
            }));
        drop(conn);
        let state = Server { store, queue };
        let Json(found) = conversation(Actor(1), State(state.clone()), Path(MessagePath { id: 2 }))
            .await
            .map_err(|error| anyhow::anyhow!("{} {}", error.0, error.1))?;
        // Oldest first, the sent mail included, junk left out, the Inbox copy preferred, and the
        // reply's second stored copy folded into the one requested.
        let listed: Vec<(i64, i64, Option<&str>, bool)> = found
            .messages
            .iter()
            .map(|m| (m.id, m.placement_id, m.role.as_deref(), m.current))
            .collect();
        assert_eq!(
            listed,
            [
                (1, 10, Some("sent"), false),
                (2, 21, Some("inbox"), true),
                (3, 30, Some("sent"), false)
            ]
        );
        assert!(
            conversation(Actor(1), State(state), Path(MessagePath { id: 99 }))
                .await
                .is_err()
        );
        Ok(())
    }
}
