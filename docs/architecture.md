# Architecture

This reference describes the parts of Postroom and how they work together. Read it before you change the server, the queue or the data flow.

## Contract

### Parts

```mermaid
flowchart LR
  Browser[Browser] -->|HTTPS and WebSocket| App
  Client[MCP client] -->|Streamable HTTP| App
  subgraph Server[One Bun process]
    App[Nuxt and Nitro app]
    Workers[Queue workers and IMAP listeners]
  end
  App --> DB[(PostgreSQL with pgvector)]
  Workers --> DB
  Workers --> Mail[IMAP and SMTP servers]
  Workers --> Dav[CalDAV and CardDAV servers]
  Workers --> Models[Model endpoints]
  Workers --> Push[Browser push services]
```

- Postroom is one Nuxt application. Nitro serves pages, the API, the MCP endpoint and the live WebSocket.
- The runtime is Bun. The production build is a Nitro `node-server` bundle in `.output/`.
- PostgreSQL holds all state. The only other state is the encryption key.
- Queue workers and IMAP listeners run in the same process as the web server.
- Pages read the local index. A page load does not contact a mail or groupware server.

### Source layout

| Path                        | Content                                                                      |
| --------------------------- | ---------------------------------------------------------------------------- |
| `app/pages/`                | Three pages: the workspace, sign-in and OAuth consent                        |
| `app/components/`           | Views and dialogs for mail, calendar, contacts, files, settings and activity |
| `app/composables/`          | Workspace state, editing, hotkeys, notifications, session renewal            |
| `app/stores/`               | Pinia stores for the workspace and appearance                                |
| `app/assets/`               | Global CSS, see [cascade layers](#stylesheets-and-cascade-layers)            |
| `shared/`                   | Types and pure functions that the browser and the server both use            |
| `server/api/`               | HTTP API routes, one file for each route and method                          |
| `server/lib/`               | Domain logic: mail, DAV, search, AI, queue, sign-in, encryption              |
| `server/mcp/tools/`         | One file for each MCP tool                                                   |
| `mcp-views/`                | Read-only MCP Apps views bundled as Nitro server assets                      |
| `src-tauri/`                | Desktop app, server setup, system tray and native notifications              |
| `server/routes/`            | OAuth endpoints and metadata                                                 |
| `server/middleware/`        | Security headers, origin check and session check                             |
| `server/plugins/`           | Startup: migrations first, then workers                                      |
| `server/tasks/`             | Scheduled tasks: the scheduler and hourly maintenance                        |
| `server/database/postgres/` | Numbered migrations                                                          |
| `scripts/`                  | Checks, database commands, screenshots and verification scripts              |
| `tests/`                    | Vitest suites for the server and the interface                               |

### Stylesheets and cascade layers

The page loads its CSS in an order that changes: production inlines component styles before `main.css`, and in development Vite replaces each server stylesheet with its own copy at the end of the head. So the rules must not depend on load order.

| Source                                               | Layer                                                    | Wins over                                       |
| ---------------------------------------------------- | -------------------------------------------------------- | ----------------------------------------------- |
| Tailwind and Nuxt UI                                 | `properties`, `theme`, `base`, `components`, `utilities` | Browser defaults                                |
| `app/assets/postroom.css`, `@layer postroom` blocks  | `postroom`                                               | Tailwind and Nuxt UI, including utility classes |
| `responsive.css`, `mail.css`, other component styles | No layer                                                 | All layers                                      |

- `nuxt.config.ts` declares the layer order in the first `<style>` of the head. Do not remove it: without it, the first layered rule that the browser meets sets the order.
- Add a new layer to that declaration.
- Two rules without a layer that match the same element with the same specificity depend on load order. Give one of them a higher specificity, or move it into a layer.

### Request flow

1. The security middleware adds headers and checks the origin and the session.
2. The session sets the user for the request.
3. Each database query runs in a transaction with the identity of that user.
4. Row-level security in PostgreSQL filters each table to that user.
5. The page renders on the server from PostgreSQL. The browser uses the same data again.

Background work has no request. A worker sets the user with `withAccount(userId, work)`.

### Startup

Startup runs in this order:

1. Apply pending database migrations.
2. Re-encrypt user data keys that use a retired master key.
3. Start the live WebSocket hub.
4. Start IMAP listeners, push delivery and queue workers.
5. Queue the work that is due.

Steps 4 and 5 run only with `POSTROOM_BACKGROUND_TASKS=true`. Step 5 runs only with `SYNC_ON_START=true`.

### Background work

Background work has two levels.

- A **job** is one run of a task for one user. Jobs are rows in `queue.jobs`.
- A **work item** is one small unit that a job processes in batches. Work items are rows in `app.work_items`.

The scheduled task `queue:schedule` runs each minute. It queues each job that is due, and it runs no work. Queue workers run the jobs.

| Job                  | Name in Activity     | Runs when                                                                         | Does                                                                    |
| -------------------- | -------------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `mail:sync`          | Mail reconciliation  | Each 5 minutes, at sign-in, and on **Sync now**                                   | Reconciles all folders of all mail accounts                             |
| `mail:folders`       | Folder updates       | An IMAP listener reports a change                                                 | Syncs the changed folder                                                |
| `dav:sync`           | Calendars & contacts | A groupware service reaches its sync interval                                     | Syncs calendars and address books                                       |
| `embeddings:process` | Semantic indexing    | Embedding work items wait                                                         | Creates vectors until the queue is empty                                |
| `ai:classify`        | AI tagging           | New Inbox arrivals or the minute scheduler                                        | Makes three model requests at most                                      |
| `mail:cards`         | Inbox highlights     | New Inbox copies or when recent Inbox copies need catch-up                        | Checks up to 25 copies and makes up to two chat requests                |
| `mail:keywords`      | Tag mirroring        | Tag changes wait                                                                  | Writes tag keywords to the mail server                                  |
| `mail:outbox`        | Outbox               | A queued message reaches its send time                                            | Sends mail and files the Sent copy                                      |
| `mail:inline`        | Inline image check   | Older mail has image attachments with no inline mark, one run each minute at most | Reads the BODYSTRUCTURE of 500 messages at most and marks inline images |

Queue rules:

- Workers claim jobs with `FOR UPDATE SKIP LOCKED` and wake on a PostgreSQL notification.
- One job type runs one time for each user at a moment. A second request waits and runs after.
- One user has two running jobs at most. A large import cannot block other users.
- A running job holds a lease and renews it. If the process stops, the lease expires and the job runs again.
- A failed job runs again after a delay that doubles, from 15 seconds to 1 hour at most.

| Work item  | Shown in Activity as | Attempts | Purpose                                   |
| ---------- | -------------------- | -------- | ----------------------------------------- |
| `embed`    | Semantic index       | 5        | One vector for one part of a message      |
| `classify` | AI tagging           | 3        | Tag suggestions for one message           |
| `card`     | Inbox highlights     | 3        | Highlight facts for one message copy      |
| `mirror`   | Tag mirroring        | 5        | One tag keyword change on the mail server |
| `notify`   | Push notifications   | 5        | One notification for one device           |

The scheduled task `maintenance` runs each hour. It removes expired sessions, OAuth codes, invites and reset links. It also recovers expired jobs and removes old history.

The inbox highlight job checks the newest 100 eligible Inbox copies from the last 30 days. It refreshes missing or stale results. Sync queues new Inbox copies directly. Both paths use the local index and saved calendar facts. The grouped Inbox and MCP read the saved results.

### Live updates

- The browser opens one WebSocket at `/live`. The server checks the session and the exact origin.
- A database change sends a PostgreSQL notification. The server sends an event to the browser connections of that user.
- The browser then loads the changed data again. It does not poll while the connection works.
- A hidden tab keeps its connection and delays its data requests.
- When a desktop notification is ready, the live WebSocket asks that device to claim it, even while the workspace is hidden. The desktop app also checks every 12 seconds for missed events.
- Revoking a session closes its connection.

See [PostgreSQL](database.md#live-updates).

### Interface

- The interface uses Nuxt UI 4 and Tailwind CSS 4. Mobile navigation uses the workspace navigation component.
- Settings pages share section and row components. Each panel owns its form and refreshes its account-scoped queries after a save.
- Pinia holds workspace state. Pinia Colada holds query data, with keys that start with the user ID.
- Pages render in their final layout on the server. Visible content does not wait for the browser.
- The address is the state: each mailbox, message, event, contact and settings page has an address.
- The interface adapts to phones, tablets and foldable screens with container queries.
- The interface scale zooms the workspace shell. A phone adds a density step: the shell draws 8% smaller. Touch targets (`--touch-target`) and safe-area insets (`--safe-top` and the other sides) divide by the zoom, so they keep 44 px and the real inset.

## Defaults

| Item                              | Default                          |
| --------------------------------- | -------------------------------- |
| Jobs in parallel for each process | 4 (`POSTROOM_QUEUE_CONCURRENCY`) |
| Running jobs for each user        | 2                                |
| Attempts for a job                | 3                                |
| Job lease                         | 5 minutes, 10 for sync jobs      |
| History of completed jobs         | 7 days                           |
| History of failed jobs            | 30 days                          |
| Mail reconciliation               | Each 5 minutes                   |
| Groupware sync                    | Each 5 minutes                   |

## Failure modes

| Symptom                                        | Cause and action                                                                           |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------ |
| A job shows **Retrying** in **Activity**       | The run failed. Postroom runs it again after the delay.                                    |
| A job shows **Failed**                         | All attempts failed. Correct the cause. The scheduler queues the job again when it is due. |
| `The worker stopped before finishing`          | The process stopped during a job. No action is necessary.                                  |
| Failed items in **Queued work**                | Work items used all attempts. Select **Retry**.                                            |
| No background work runs                        | `POSTROOM_BACKGROUND_TASKS` is `false`, or the process has no workers.                     |
| The footer shows **Mail updates reconnecting** | An IMAP listener lost its connection. Reconciliation still runs each 5 minutes.            |

## Source

- Job definitions: [`server/lib/background-jobs.ts`](../server/lib/background-jobs.ts)
- Queue: [`server/lib/job-queue.ts`](../server/lib/job-queue.ts)
- Work items: [`server/lib/work-items.ts`](../server/lib/work-items.ts)
- Startup: [`server/plugins/`](../server/plugins)
- Scheduled tasks: [`server/tasks/`](../server/tasks) and [`nuxt.config.ts`](../nuxt.config.ts)
- User identity for queries: [`server/lib/account-context.ts`](../server/lib/account-context.ts)
- IMAP listeners: [`server/lib/live-mail.ts`](../server/lib/live-mail.ts)
- Live WebSocket: [`server/lib/live-socket.ts`](../server/lib/live-socket.ts)
