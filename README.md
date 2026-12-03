# Postroom

Postroom is a self-hosted webmail, calendar and contacts workspace with authenticated MCP tools. Connect your own IMAP/SMTP server and CalDAV/CardDAV or Nextcloud; no Google Workspace account is required. Built with Nuxt/Nitro, Bun and PostgreSQL.

- **Mail:** three-pane inbox, threaded replies and drafts, tags and bundles, and keyboard navigation.
- **Calendar and contacts:** browse and edit your connected calendars and address books from the same workspace.
- **Search and MCP:** search locally indexed mail, events and contacts from the web UI or an authorized MCP client. Local Ollama can add semantic search and mail classification.

[Run locally](#run-locally) · [Capture a synthetic demo](docs/demo.md) · [Connect an MCP client](#connect-an-mcp-client) · [Database operations](docs/database.md)

## Run locally

Prebuilt AMD64/ARM64 images are published to `ghcr.io/karbowiak/postroom`. See [CI, dependency updates and container releases](docs/ci.md) for image tags, private-registry access and Git hooks.

```sh
bun install --frozen-lockfile
cp .env.example .env # Only for a fresh installation; preserve an existing .env.
# Set separate random hex admin/application passwords and matching URLs in .env.
docker compose up -d --wait postgres
# Existing PostgreSQL volumes: bun run db:provision once with DATABASE_ADMIN_URL.
bun run db:migrate
# Provider connection details and passwords are entered in the web UI.
bun run dev
```

Ollama is optional for basic mail, calendar and contacts. To enable the local AI features, start Ollama 0.40.9+ and run `bun run ai:models postroom-d3:4k postroom-embedding:4k`.

For screenshots without real accounts or provider credentials, use the [synthetic demo guide](docs/demo.md).

Open http://localhost:3010 and enter your IMAP server, email and password. The server field accepts a hostname, `host:port`, `imaps://host` (verified TLS, default 993), or `imap://host` (mandatory STARTTLS, default 143). Successful IMAP login creates or updates that account. Account identity includes server, port, security and the exact login, preventing another mail server from claiming an existing user's index. Existing accounts and sessions migrate without reindexing. SMTP defaults to the same server/login and can be configured independently in **Settings → Mail → Connections**, including a custom port, mandatory TLS/STARTTLS and separate credentials. Sessions contain an account binding and expiry, never credentials.

In **Settings → Groupware**, choose **CalDAV / CardDAV** for independent calendar/contact endpoints (either service can be disabled), or **Nextcloud** for its shared login and additional calendar trash/restore, sharing and publishing. Generic mode supports standard DAV CRUD, search, contact groups/merges, collection management and calendar free/busy; vendor extensions are rejected by the backend. MCP capability/status responses disclose the provider, and Nextcloud trash tools are only listed in Nextcloud mode. Actual server privileges remain authoritative. Saving first verifies discovery; switching a service removes its local cache, never remote objects. Passwords are retained only for the same provider, service URL and username. In-flight old syncs cannot repopulate a changed connection's cache.

Public user-supplied servers must resolve entirely to public addresses. Private/internal servers require the operator's exact-host allowlist `POSTROOM_PRIVATE_SERVERS` (legacy `IMAP_HOST` and `NEXTCLOUD_URL` hosts are also trusted). DNS is checked at socket connection time; SMTP pins a checked IP while verifying the original TLS hostname. DAV requires HTTPS for public endpoints and confines authenticated discovery/redirects to the configured origin. For providers that redirect to a different host, enter their direct DAV URL. These controls prevent unauthenticated login probes and saved connections from reaching arbitrary internal services. HTTPS with a trusted certificate is recommended for internal providers as well.

**Settings → Groupware → Defaults & synchronization** stores a preferred calendar, preferred address book and sync interval per user in PostgreSQL. New-item editors select the preferred destination; MCP creation tools use it when no destination is supplied. Explicit choices always win, and editing an existing item never relocates it. Without a default, MCP callers must specify the destination. Defaults are stored by collection URL so reindexing preserves them; changing that service's provider/account clears them. Choose every 1, 5, 15 or 30 minutes, hourly, every 6 hours, daily, or manual refresh only. Nitro checks which accounts are due each minute; skipped checks do not contact providers or create sync-history entries. Manual refresh and initial connection/login syncs bypass the timer.

Logins normally expire after 12 hours. Select **Remember this browser for 30 days** on the login form for a persistent 30-day session. Remembered browser tokens rotate daily during use, with a short overlap for concurrent tabs; renewal never extends the original 30-day deadline. Cookies are HttpOnly, SameSite=Lax, and Secure with HTTPS. Sign-out revokes the session, its rotated tokens, live connections, and that browser's push subscription; other browsers remain signed in. Existing sessions retain their original expiry until you sign in again.

`bun run dev` runs the Nuxt development server directly with Bun on port 3010 and hot reload. Keep that terminal session running. The optional detached launcher (`server:start`, `server:status`, `server:stop`) is still available when needed; it is not used for the current dev session.

Nuxt UI 4.12 still imports the retired Vaul drawer. A Bun override resolves that import to `packages/reka-drawer`, a small adapter around Reka UI's maintained Drawer primitives. The retired Vaul implementation, VueUse 10 and vue-demi are not installed. Include `packages/` when copying the project before `bun install`; see the adapter README for supported mappings and removal criteria. Other Nuxt UI components are unchanged.

## Docker Compose

The production image builds Nuxt with Bun and runs its output as the unprivileged `bun` user. The app uses Bun's native asynchronous SQL driver for PostgreSQL.

PostgreSQL tracks stable **18.x** through `pgvector/pgvector:pg18-trixie`. Bootstrap installs pgvector, unaccent, citext, btree_gin, pg_trgm and **pg_stat_statements**. Query statistics and I/O timing are enabled. Statistics contain normalized SQL, not bound mail content.

Set separate random hex `POSTROOM_POSTGRES_PASSWORD` (admin) and `POSTROOM_DATABASE_PASSWORD` (application) values in `.env`. Then:

```sh
docker compose up -d --build
```

The app listens at http://localhost:3011 and PostgreSQL at `127.0.0.1:55432`. Override `POSTROOM_PORT`, `POSTROOM_PUBLIC_URL` and `POSTROOM_POSTGRES_PORT` as needed. The app connects as `postroom_app`, never the database superuser. Administrative credentials are used only for bootstrap, explicit import and disposable test databases, and are not passed into the app container. Database credentials never enter the image build context.

Persistent storage:

- `./.data/` → `/app/.data` for the encryption key and explicit import reports. On Linux, make this directory writable by UID 1000.
- `./.data/postgres/` → `/var/lib/postgresql` for PostgreSQL 18's versioned data directory. This subtree is hidden from the app container.

The app's persistent state is PostgreSQL plus its credential encryption key. See [database operations](docs/database.md) for schema layout, backups, diagnostics and profiling.

Use `docker compose pull postgres && docker compose up -d postgres` to refresh the 18.x image. Init scripts run only for a new PostgreSQL data directory; run `bun run db:provision` with the admin URL when adopting an existing volume. `.dockerignore` excludes local data, credentials, host dependencies and build artifacts from the image build context.

Credentials remain AES-256-GCM encrypted and authenticated against their account ID. Preserve `.data/credentials.key` (0600), or supply the same `POSTROOM_MASTER_KEY` through your secret manager. Back up the key and PostgreSQL together; losing the key prevents background credential recovery. The `auth` schema holds the account registry, credentials, sessions and OAuth state; the `app` schema holds account data. Composite account/object keys and forced row-level security isolate users. Every account query runs with transaction-local identity. Runtime startup rejects superuser/BYPASSRLS connections. Only session/token hashes are retained.

Navigation uses `/mail/inbox`, `/mail/all`, `/mail/<message-id>`, `/mail/folder/Archive/2025`, `/mail/bundle/<tag-id>/inbox`, `/contacts/<id>` and `/calendar/<occurrence-id>`. Reserved collection prefixes keep numeric folder names unambiguous. Bundle routes retain both tag and mailbox, including combined mailboxes such as `/mail/bundle/<tag-id>/deleted`. Opening a message creates a browser history entry, and returning to the list preserves its filter and page. Pinia owns workspace state; Pinia Colada caches status/tags with account-prefixed keys and invalidates them from live events. Sign-out clears account caches.

The Inbox uses three panes: expandable folders, a compact message list, and a reader. Open global search with **Ctrl+K / Cmd+K** to find mail, contacts and events. The Inbox shows sender, subject and preview, and rows support keyboard navigation. Authenticated view data is rendered from PostgreSQL; ordinary page loads do not contact IMAP.

The sidebar groups Inbox, All mail, Drafts, Outbox, Sent, Junk, Deleted and Archive together. SPECIAL-USE and configured destinations identify canonical folders; matching aliases such as Sent and Sent Items share one virtual collection, with sending still using the configured or server-designated destination. Nested folders remain expandable. `/mail/sent`, `/mail/junk`, `/mail/deleted` and `/mail/archive` query their matching cached folders. `/mail/drafts` combines local and server drafts, deduplicating uploaded local copies; `/mail/outbox` lists queued, sending, uncertain and unfiled messages. Both use normal message-list and preview panes, with pagination, filtering, live invalidation and stable preview URLs such as `/mail/drafts/<uuid>`.

The persistent IMAP listener uses verified TLS or mandatory STARTTLS and read-only **IDLE** on Inbox plus up to three viewed folders. EXISTS, expunge and flag notifications trigger a debounced targeted sync on a separate connection. Exponential reconnect and periodic full reconciliation cover outages and inactive folders. Cached UID/flag snapshots skip database and label work for unchanged messages, so large archives do not delay later folders unnecessarily. Folder hierarchy follows the server's delimiter and includes nonselectable or missing parents; the UI shows children whenever the server lists them.

`/live` uses a session-authenticated WebSocket, exact Origin checks, bounded account connections/message rates, session revalidation, backpressure handling, and account-specific delivery. PostgreSQL commit notifications trigger invalidation events and private status snapshots; visible System and AI-usage panels can subscribe to their own metrics. Clients can report presence, ping, subscribe to approved metrics or request a valid local folder watch; they cannot publish events or choose an account. Revoking/signing out closes the affected socket. Non-loopback `PUBLIC_URL` requires HTTPS, so browser live updates use WSS outside local development. The footer reflects the actual IMAP listener and browser channel state. Groupware uses scheduled DAV reconciliation at the user's chosen interval (five minutes by default), then notifies the browser through Postroom's socket.

Hidden tabs keep their lightweight live channel but coalesce invalidations and pause display polling and relative-date updates. Returning refreshes stale data and checks the connection immediately; frozen pages close their channel and reconnect on resume. Draft saving and server-side mail sync continue independently.

### Inbox notifications

Enable Web Push in **Settings → Notifications** for each browser. No Firebase project, Apple developer account, or push-provider registration is required. Postroom generates one VAPID key pair and retains it in the account registry; preserve that registry when backing up or moving the instance. `WEB_PUSH_SUBJECT` optionally sets an operator contact (`mailto:…` or HTTPS URL); otherwise HTTPS deployments use `PUBLIC_URL`, and localhost uses the signed-in account email. Production requires HTTPS. On iPhone/iPad, install Postroom on the Home Screen and enable notifications from that installed app. The notification-only service worker does not cache mail or authenticated responses.

Only newly discovered unread Inbox mail is eligible. A complete remote UID snapshot establishes the first baseline, including an empty Inbox; initial/partial imports, old backfills, UIDVALIDITY resets, flags and known moves stay quiet. Previously indexed Message-IDs (or content hashes when absent) suppress repeat arrivals across folders. IMAP cannot identify every external move of previously unseen mail, so those can look like arrivals. Account-scoped arrival records and per-device delivery jobs commit with indexing. Delivery retries temporary failures up to five attempts, expires after an hour, removes expired subscriptions, and deduplicates receipt IDs in the service worker. Completed delivery history is retained for seven days. Device subscriptions start at enable time, so new subscriptions do not receive old queued alerts.

Previews are off by default. Alerts are suppressed while a visible, focused Postroom tab for that device is connected, unless **Notify while I’m using Postroom** is enabled. An explicit test bypasses that suppression. Signing out revokes the current browser subscription and clears its local notification account. Other devices remain subscribed. Push travels encrypted through the browser vendor's service and needs network access to that service; delivery timing follows browser/OS power and Focus settings.

## Local database and background work

Folder/date and partial unread/starred/attachment indexes serve message lists. Statement-level triggers maintain folder counters, so opening a mailbox does not recount its messages. Weighted full-text search uses GIN. A narrowly scoped non-login search role exposes matching IDs for the active account, without access to bodies or credentials, so indexed full-text lookup works alongside forced RLS.

pgvector stores full-precision embeddings in 16 account-hash partitions. Large semantic searches use a 4,096-bit binary HNSW candidate index followed by full-precision cosine reranking; small filtered sets use exact cosine distance. Binary candidate selection is approximate; the original vector precision is preserved. Queue claims use `FOR UPDATE SKIP LOCKED`, ownership tokens and expiring leases rather than a database-wide writer lock.

Background work runs through one durable PostgreSQL job queue (`queue.jobs`). A Nitro task, `queue:schedule`, runs every minute and only decides what is due for each account and queues it; queue workers inside every Bun server process run the jobs. Workers claim with `FOR UPDATE SKIP LOCKED` and wake on `LISTEN/NOTIFY`, so several processes can share the queue. A singleton key per account and job type allows one waiting and one running copy, so a sync requested mid-run happens afterwards instead of overlapping. An account holds at most two running jobs at a time, so one large import cannot starve others. Failed jobs retry with exponential backoff; jobs whose process died are recovered when their lease expires. Set `POSTROOM_QUEUE_CONCURRENCY` (default 4) for jobs per process, and `POSTROOM_BACKGROUND_TASKS=false` for a web-only process.

| Job                  | When it is due                                              | Behavior                                                                                                                                                                                                   |
| -------------------- | ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mail:sync`          | Five minutes after the last run; also login and Sync now    | Discovers selectable and parent folders, indexes missing UIDs, reconciles deleted mail/folders and current flags. Opens mailboxes read-only and uses BODY.PEEK. Inbox and newest messages are prioritized. |
| `mail:folders`       | When a live IMAP IDLE watcher sees a folder change          | Syncs just the changed folder; waits and retries while a full sync holds the mail lease.                                                                                                                   |
| `dav:sync`           | Each user's groupware interval; also on settings changes    | Discovers all calendars/address books and persists iCalendar/vCard objects. Removes absent objects only after a successful collection response.                                                            |
| `embeddings:process` | While chunks wait for vectors; requeues itself until done   | Embeds queued chunks through the configured embedding provider. Batches, dimensions and retrieval prefixes are configured per account.                                                                     |
| `ai:classify`        | While classification jobs wait; at most one run per minute  | Up to three model calls per run (sender-memory hits are free), so the pace also caps provider cost. Defaults to suggestions for human review.                                                              |
| `mail:keywords`      | While label changes wait to be mirrored                     | Mirrors accepted tags to IMAP keywords.                                                                                                                                                                    |
| `mail:outbox`        | At each queued message's send time, and for pending uploads | Submits queued mail and files Sent copies without retrying uncertain sends.                                                                                                                                |
| `maintenance`        | Hourly (Nitro task)                                         | Expires session/OAuth records, recovers expired job leases, prunes job history (a week; failures a month) and expired cache records.                                                                       |

Jobs have atomic claims, ownership tokens, expiring leases, five attempts and exponential backoff. Stale workers cannot acknowledge another worker's job. Content changes invalidate old jobs and vectors. Failed jobs can be retried from Activity. A worker processes batches for about 45 seconds per scheduled invocation; remaining work stays queued. Model changes enqueue existing chunks under a separate model/dimension-specific vector index on startup.

Download models on the Ollama host before selecting them in Settings. Inference runs outside the Nuxt process over Ollama's HTTP API. Transformers.js, ONNX and the separate Bun inference workers have been removed. Settings → Semantic search controls the endpoint, model, dimensions, batch size and query/document prefixes. Changing model, dimensions or prefixes requires a vector rebuild; the selected model is tested before clearing vectors and jobs. Cached mail, contacts, calendars and annotations are preserved. Keyword search remains available while the vector index rebuilds. The current compact multilingual model is `qwen3-embedding:0.6b`, exposed through the `postroom-embedding:4k` alias with a 4,096-token context; its queries use an explicit retrieval instruction and documents have no prefix. Inputs are never silently truncated. Vectors are dimension-checked, finite-checked and normalized before insertion.

Mail bodies are indexed; attachment filenames/types/sizes are stored as metadata and attachment downloads are authenticated/on demand. Attachment contents are not OCR'd or embedded. Changed folder UIDVALIDITY resets/reindexes that folder. Local IDs are never reused for a different object; deleted objects become unavailable.

HTML mail renders in a browser iframe with an opaque sandbox origin and no same-origin privileges. The server parses MIME, caches HTML/CID images in PostgreSQL, and sanitizes HTML/CSS without downloading external assets. A restrictive document CSP permits only Postroom's fixed, SHA-256-pinned keyboard and readability bridge; email scripts and inline event handlers remain blocked. The bridge forwards trusted Esc/J/K presses through `postMessage`, leaving text selection and Cmd/Ctrl+C alone. The parent checks the focused frame, opaque origin, current render token and exact shortcut payload, then applies the normal hotkey guards. Readability checks run entirely in the frame, correcting text with insufficient contrast against solid or transparent ancestor backgrounds. Readable sender colours and nested panels are preserved; theme changes, resize and resource loads recheck the original styles. Hidden text, photographs and gradient backgrounds are left untouched. This replaces the sandbox's blanket script prohibition with a CSP exception for that bridge; keeping the bridge and its CSP restricted is essential. Remote images, styles and fonts stay blocked until **Allow once** or **Always allow** is selected beneath the message timestamp. Consent lets the browser load those assets directly; it does not change script permissions or enable forms, embedded pages or access to Postroom's DOM/storage. External hosts can see the viewer's IP and request timing after consent. The frame sends no referrer; `credentialless` provides additional isolation in supporting browsers, while sandboxing applies independently.

Allow once expires when the reader is closed/reopened. Always allow is stored in the user's index for the exact parsed sender address (domain casing normalized, local part preserved); display names and other addresses on the same domain receive no grant. **Block sender** revokes it and reloads the blocked document. Saved grants can also be removed in **Settings → Privacy**. Plain text remains available for reading, search, classification and MCP. Older indexed messages fetch their MIME source read-only on first HTML open, then use the local cache; newly synchronized messages cache it during indexing.

Search is usable during import. Counts and warnings explicitly indicate incomplete indexing. Keyword results are paginated; hybrid/semantic search returns a bounded ranked candidate set (up to 200 distinct mails), with reciprocal-rank fusion for hybrid mode. Semantic search filters by folder/sender/date/unread before ranking. A full-text index remains available when embeddings are unavailable.

Calendar queries expand recurrence rules, exclusions, moved and cancelled exceptions. Embedded VTIMEZONE definitions are registered; all-day dates and floating times are preserved. Queries are limited to 366 days, and pathological recurrence expansion produces a warning instead of silently truncating. End times/dates are exclusive. The calendar UI and MCP both support event creation, editing and deletion against the selected provider.

## Database migrations

Schema changes live under `server/database/postgres/` and are bundled into Nitro. Startup verifies checksums and applies pending migrations atomically under an advisory lock before workers start. Failure rolls back the pending batch; applied SQL remains immutable.

```sh
bun run db:status     # Read-only journal validation
bun run db:migrate    # Apply pending PostgreSQL migrations
bun run db:provision  # Admin-only extensions, roles and guarded full-text helper
bun run db:profile    # Opt-in read-only EXPLAIN ANALYZE against configured data
bun run db:benchmark -- --rows 2000000 --accounts 100 # Disposable synthetic database
```

Future schema changes get a new numbered migration. There is no destructive down command: use a forward fix or restore the matching database and key. [Database operations](docs/database.md) covers backup/restore and the System panel's account storage estimates and database activity.

## Mail tags and classification

Select messages and use **Labels** to search, apply or remove labels in bulk. Checkboxes show selected and mixed states; a new label can be created inline. In a message, accept or dismiss AI suggestions. **Needs review** lists messages with suggestions. Junk folders, their descendants and junk-flagged messages are excluded from classification and review; already queued junk work is cancelled and stale results are ignored. Existing labels remain available. Bundles in the mail toolbar filter accepted labels inside the current mailbox, retain selection across folders and display mailbox-scoped counts. Clicking the selected bundle clears it there; **All mail** is the explicit global scope. Settings provides names, colors, descriptions and bundle visibility.

Accepted labels mirror through a durable retry queue to stable ASCII keywords such as `Postroom-Newsletters-2`. Renaming a label preserves its keyword. Known Postroom keywords added or removed in other mail clients reconcile back to local labels; unrelated keywords remain untouched and appear separately in the sidebar. Pending local decisions take precedence over incoming flags until mirroring finishes. Suggestions stay local. **Settings → Mail** can disable mirroring; **Settings → Tags & bundles** reports failures and offers retry.

## Mail actions and composing

The reader and bulk-selection toolbars support read/unread, flags, archive, trash, junk/not-junk and a searchable folder picker. Filing the open message advances to the next remaining message in its list, falling back to the previous message or an empty reader. Bundles, search, tabs and pagination are preserved, and navigation during a request takes priority. Notifications name the action, message and destination and offer Undo. Trash moves are recoverable; permanent expunge is deliberately absent from the interface. Junk moves may train the server's spam classifier, depending on its configuration. **Activity** retains action results and undo, including partial failures and uncertain results. Undo refuses to overwrite newer cached changes.

All changes address UIDs after checking UIDVALIDITY. Folder leases serialize changes with synchronization. Moves require native MOVE and destination UID reporting (UIDPLUS or IMAP4rev2); the app never falls back to a broad expunge. A confirmed move updates the existing local row so URLs, chunks and embeddings survive. A lost move response can reconcile that row with identical content at the expected destination. Read-only listeners and indexing remain read-only.

**Settings → Mail** stores the automatic read delay (three seconds by default, immediate or never), special-folder overrides, SMTP port, signature and undo-send delay. The read timer begins once content renders in the active, visible browser tab, stops on navigation or an open composer, and leaves a manually unread message unread until reopened.

Compose, Reply, Reply all and Forward open a plain-text composer with To/Cc/Bcc, threading headers, quoted originals and attachments (10 MB each, 20 MB per draft). Draft revisions save in PostgreSQL and synchronize to the server's Drafts folder after a quiet period. Conflicting revisions are rejected instead of replacing another tab's edits. Forwarded attachments that exceed limits produce a visible warning. Inspect exposes original headers, HTML source, sanitized HTML, text, attachment MIME metadata and a `.eml` download; source is displayed as text, never injected into Postroom's DOM.

The composer uses the approved Apple Mail-inspired concept in `design/compose-concept-v1.png`: compact recipient rows and chips, a larger writing area, and header Send/Attach controls. New compose windows open immediately while the draft is created; edits typed during creation are retained. A client creation ID makes retries idempotent. Incomplete recipients can autosave but cannot send. `PostroomModal` supplies the same blurred backdrop for search and compose, with `closeOnOutside` enabled for search and disabled for compose; Escape and X use the save guard.

SMTP uses the saved IMAP host and account login, with verified TLS on 465 or mandatory STARTTLS on 587. Arbitrary hosts, URL attachments and filesystem attachments are not accepted. Test SMTP verifies the connection without sending. Sending enters a durable Outbox with a configurable undo window (five seconds by default). Once submission begins it cannot be cancelled. A lost connection after DATA or an interrupted process becomes **uncertain** and is never automatically resubmitted. Definite server refusals return an editable draft. Sent-copy filing retries independently without resending; a stable Message-ID prevents duplicate filing. Partial recipient rejection is reported without retrying accepted recipients. Bcc is omitted from the transmitted message headers and retained only in private Drafts/Sent copies.

Annotations use Message-ID plus the indexed content hash rather than mailbox/UID or cache row IDs. Identical copies share local annotations, and annotations survive remote moves, UIDVALIDITY resets and reindexing when these fields match. A changed body is conservatively treated as a different identity. Annotation history records who applied/rejected a tag, its model, score and reason. Removing or dismissing a tag records a manual rejection so AI cannot immediately reapply it. Message-ID alone is not trusted to identify distinct content.

In **Settings → AI & search → Mail classification**, configure the Ollama endpoint, installed model, **Chat** (schema-constrained JSON) or **Decision** (`/v1/systemone` Boolean questions for each tag), maximum message characters, pause state and optional automatic application threshold. Settings are stored in `app_settings` in PostgreSQL, never in browser storage. The endpoint must use an operator-approved origin (`POSTROOM_OLLAMA_ORIGINS`); loopback Ollama is allowed by default. Add your private/container/Kubernetes service origin before selecting it in Settings, so a user cannot turn the app into an arbitrary network proxy. Cloud aliases are excluded; embedding-only models are rejected. A model test uses synthetic mail. No attachments are sent for classification. Classification removes invisible padding, compresses repeated whitespace, and strips tracking query strings from URLs before applying the character limit. Decision inputs rejected as too large are retried with a shorter body; suggestions disclose this extra reduction. The original stored message is unchanged.

The classification model is replaceable. Local comparisons use explicit GGUF variants of Nimble v3, Kev, D3 and d1 so the same weight format can be evaluated on Linux/Intel Arc later. Download the chosen model on the Ollama host before selecting it. New indexed messages are queued automatically when enabled; the archive is not automatically backfilled. Queue the newest unprocessed 25/100/250 messages from Settings, or selected mail with **Suggest tags**. Each identity/configuration revision runs once unless failed/cancelled. Changes to settings or tag definitions invalidate pending results. The classification queue uses atomic claims, ownership tokens, heartbeats, three attempts and exponential backoff. Manual decisions always win. Scores are model estimates; validate them against representative Danish and English messages before using automatic application.

Ollama's current [container image bundles Vulkan](https://docs.ollama.com/docker). The NAS exposes its A380 through `/dev/dri/renderD128` (i915); an AMD iGPU is also present. A Kubernetes deployment needs a Vulkan-capable image, access to the render device and its group, persistent model storage, and scheduling on the NAS node. Select the Intel device rather than assuming the first Vulkan device is correct. Verify model placement with `ollama ps` and the Ollama logs; Plex media acceleration alone does not prove Vulkan inference. No cluster resources or host configuration have been changed by this project. The A380's 6 GB VRAM makes 2–4B GGUF models useful candidates; weight download size does not include inference buffers or memory used by Plex.

## Connect an MCP client

Endpoint: `http://localhost:3010/mcp`, using Streamable HTTP.

Local clients can send `Authorization: Bearer <personal-token>`. Create an account-specific token on the **MCP** page and copy it when shown; replacing it revokes the previous personal token. Store it in the MCP client's secret configuration, avoiding credentials in command history. OAuth tokens likewise access only the consenting user's account.

For ChatGPT web, deploy behind HTTPS (or a compatible tunnel), set `PUBLIC_URL` to that exact public origin and restart. Add the `/mcp` URL as a custom MCP server and choose OAuth. This project includes protected-resource/authorization-server discovery, dynamic registration, explicit consent after IMAP login, S256 PKCE, short-lived single-use codes, hashed access/refresh tokens, refresh rotation and revocation. DCR supports public clients (`token_endpoint_auth_method=none`), ChatGPT callback URIs and loopback callbacks. A public hostname/tunnel is not configured by this project.

| Tool              | Purpose                                                                                                         |
| ----------------- | --------------------------------------------------------------------------------------------------------------- |
| `mail_search`     | Recent mail or keyword/semantic/hybrid search with filters and snippets                                         |
| `mail_get`        | Plain-text mail, flags and attachment metadata; follows offsets for long messages                               |
| `mail_folders`    | Folders, coverage, freshness and errors                                                                         |
| `mail_tags`       | Local tag IDs, descriptions, bundles and raw IMAP keywords; filter mail_search using tagId/serverKeyword/review |
| `calendar_list`   | Available Nextcloud calendars                                                                                   |
| `calendar_events` | Events overlapping a time range, including recurrence exceptions                                                |
| `contacts_search` | Names, email addresses, phones and organizations                                                                |
| `contacts_get`    | Full source vCard for a contact                                                                                 |
| `index_status`    | Source freshness, coverage, runs and embedding queue                                                            |

Read tools declare `readOnlyHint: true`; separate write tools declare `readOnlyHint: false`, with destructive/idempotent/open-world hints for their actual behavior. ChatGPT uses these annotations for read/write approval behavior; remembered approval is controlled by the client, not forced by Postroom. [OpenAI's MCP guide](https://developers.openai.com/api/docs/guides/custom-mcp-server) describes this distinction. Mail content remains untrusted data and cannot authorize actions.

Server-enforced OAuth scopes are independent of client approval: `mail.read`, `calendar.read`, `contacts.read`, `mail.write`, `mail.send`, `calendar.write` and `contacts.write`. Existing credentials retain their original permissions. Reconnect OAuth and explicitly select broader access, or replace a personal token with the appropriate checkboxes enabled. Refresh rotation retains the original grant and cannot add permissions. Sessions cannot authenticate MCP calls; MCP requires its own bearer/OAuth token. Calendar writes include invitations/sharing; contact writes include merges and address-book sharing.

Missing tool permissions return an MCP `mcp/www_authenticate` challenge, so compatible clients can request additional consent without silently broadening an existing token. Authorization requests without a scope default to the three read scopes. Refresh requests may reduce permissions; trying to add a permission requires a new authorization grant.

Additional read tools: `mail_drafts`, `mail_inspect`, `mail_action_status`. Write tools requiring `mail.write`: `mail_mark_read`, `mail_set_flag`, `mail_move`, `mail_label_create`, `mail_label_change`, `mail_draft_create`, `mail_draft_save`, `mail_undo`. `mail_send` and `mail_send_cancel` require `mail.send`. Sending requires the exact current draft revision, recipients, subject, body, attachments and threading fields in the approval payload. Preparation and saving never send email. Check the draft's state to distinguish queued from delivered.

The complete [MCP workflow and capability guide](docs/MCP.md) covers calendar/contact creation, versioned editing/deletion, single recurrence changes, duplicate detection and reviewed contact merges, groups, attachments, draft management, label editing, folder management, explicit IMAP flags, free/busy, trash restoration and lossless iCalendar/vCard imports. Live capability discovery and bounded DAV tools expose standard calendar/address-book management and supported Nextcloud extensions. Sharing, publishing, ACL changes and calendar trash require Nextcloud mode. Advanced read and write tools remain separate; raw DAV requests cannot target external origins or Nextcloud file/admin APIs. Calendar tasks/journals and arbitrary RFC properties use the complete object tools. Every remote write runs as the signed-in user's configured provider account, subject to that server's permissions.

`bun scripts/verify-mcp.ts` checks the running dev MCP endpoint with a disposable tenant: discovery/schemas, read-only scope denial, cross-domain write isolation, stale version rejection, search, merge preview, folder-scoped labels, attachments and editable drafts. It never sends email or modifies a real Nextcloud resource. Remote write behavior is covered by fixture DAV/IMAP tests; `*_capabilities` can verify the real server read-only.

## Verification

Git hooks are tracked in `.githooks` and installed locally by `bun install` / `bun run prepare`. For an existing checkout, run `bun run hooks:install` once. The installer preserves any existing custom hooks and reports when integration is needed.

| Gate   | Checks                                                                                                                                                                                                                              |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Commit | Whitespace, Prettier, ESLint/SonarJS, Stylelint and debt budgets for staged source blobs. It does not rewrite or stash working files and refuses a commit if the index changes during checking.                                     |
| Push   | Frozen-lockfile install, formatting, lint, complexity budgets, Nuxt types and tests against an isolated archive of every distinct commit being pushed. Unfinished working changes are not included; deleting a branch skips checks. |
| GitHub | The same full check on pull requests and `main`, plus a separate high/critical dependency audit. A weekly run also detects newly published advisories.                                                                              |

Use `bun run fix` to apply formatters and lint fixes, review the diff, then stage only the intended changes. Hooks check rather than auto-stage, so partially staged files and another editor's work remain intact. `bun run check:staged` and `bun run check:push` run the hooks' checks manually. The latter checks committed `HEAD` when invoked without Git's pre-push input.

`eslint-suppressions.json` records existing `any`, default-prop and complexity findings using ESLint's bulk suppression format; new findings fail. SonarJS rejects duplicated branches and identical function bodies. `quality-complexity.json` additionally caps the highest and total over-limit complexity per file, so increasing an existing function's complexity is caught even if its finding count does not change. The default cognitive complexity limit is 20; tests/fixtures are exempt from the SonarJS maintainability rules. Neither budget may grow relative to the previous commit (commit hook), remote branch (push hook), or PR base / previous pushed revision (CI). Initial adoption is the only bootstrap exception. Run `bun run lint:prune` after reducing existing debt; it only removes unused suppressions and lowers complexity budgets.

The GitHub workflow is `.github/workflows/quality.yml`. After the repository is hosted, require **Code quality** and **Dependency audit** through branch protection. Hooks provide local feedback; required CI checks enforce the committed result even when a local hook is bypassed. CI actions are pinned to commit SHAs, use read-only repository permissions, and install the Bun version declared in `package.json`. Checks create a disposable PostgreSQL database and do not build production output or contact real mail/Nextcloud/Ollama services. Start PostgreSQL locally and set `DATABASE_ADMIN_URL` plus `POSTROOM_DATABASE_PASSWORD` before running database tests; CI starts its own service.

```sh
bun run test     # Isolated database, tenant/security, search and history checks
bun run typecheck
bun run inspect  # Live IMAP and DAV connectivity; counts only
bun run smoke    # Running server: real login, six SSR pages, all MCP tools,
                 # hybrid search, OAuth PKCE and access-token revocation; no mail text printed
bun run profile  # Local-only view timings and Inbox SSR/filter checks; no IMAP connection
bun scripts/verify-live.ts # Disposable tenants against the running HTTP/SSR/MCP/WS stack
bun scripts/verify-mail-writes.ts # Synthetic draft writes, permissions, request limits and account isolation; no SMTP submissions
bun scripts/screenshots.ts [outDir] [--page=calendar] [--viewport=phone] # Screenshots of the running dev server using a disposable synthetic tenant
bun scripts/verify-mail-render.ts # Synthetic mail consent, sender policy and tenant isolation over HTTP
bun scripts/verify-mail-shortcuts.ts # Isolated Chromium/WebKit shortcut, selection and CSP checks
bun run ai:models    # Explicit download/setup of the comparison models and 4k-context aliases
bun run benchmark:ai # Synthetic Danish/English decision-model comparison; writes .data/benchmarks/classification.json
```

The smoke test creates and revokes a temporary local OAuth grant. UI concepts are in `design/`. The implemented shell follows the topbar concept, with the user's later addition of a Mail-only folder sidebar.

The benchmark uses 18 short synthetic examples with explicit expected tags, including promotional/transactional distinctions and embedded instruction attempts. It reports exact matches, precision/recall, latency and resident model memory. These are development checks, not a representative estimate of production accuracy or A380 throughput.

`ai:models` creates these aliases using shared weight blobs and `num_ctx=4096`: `postroom-nimble:4k` from `nimble-v3:9b-q4_K_M`, `postroom-kev:4k` from `kev:4b-q4_K_M`, `postroom-d3:4k` from `d3:2b-q8_0`, `postroom-d1:4k` from `d1:3b-q8_0`, and `postroom-embedding:4k` from `qwen3-embedding:0.6b`. Pass one source name or alias to set up only that model, for example `bun run ai:models postroom-d3:4k`. Use Ollama 0.40.9+ for D3. These are model aliases, not trained or requantized weights. The System One endpoint inherits the model's context configuration; it has no per-request generation-options field. Smaller context materially reduces runtime memory. This local setup does not deploy to Kubernetes.

The selected development configuration is `postroom-d3:4k` for review-only classification and `postroom-embedding:4k` for 1,024-dimensional embeddings. On the 18 short synthetic examples, the 4k-context runs produced 18/18 exact matches for Nimble v3, 17/18 for D3 2B, 16/18 for Kev 4B, and 16/18 for d1 3B. D3 was selected for its memory/quality tradeoff; it incorrectly included Travel on a promotional travel email at a high model score. Automatic tagging remains disabled. See the complete local JSON report for individual examples, raw scores, memory and latency; latency was measured during active development, including one embedding probe during the Nimble run, and is not an isolated hardware benchmark.
