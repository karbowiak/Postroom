# Postroom

A multi-user Nuxt/Nitro application exposing locally indexed IMAP mail and Nextcloud CalDAV/CardDAV data through authenticated MCP tools. Includes a Nuxt UI web interface with IMAP-verified login, tags, bundles, configurable local AI and dark/light mode.

Mail opens Inbox by default in three panes: expandable folders, compact message list, and reader. Bundles sit in the contextual toolbar. All/Unread/Starred/Attachments filters apply to the current collection. Rows use sender/subject/two-line previews, cached unread counts, and compact dates; arrow keys navigate messages. Reader details expand from the recipient line, and long links have readable labels with their full destination available on hover. Original message text remains available. Global search is in the navigation: use Ctrl+K or Cmd+K for the spotlight dialog, arrow keys to select a result, Enter to open, and Escape to dismiss. Search supports mail, contacts and calendar events. Authenticated view data is rendered server-side from SQLite and reused during hydration; ordinary page loads do not contact IMAP.

## Run locally

```sh
bun install --frozen-lockfile
cp .env.example .env # Only for a fresh installation; preserve an existing .env.
# Configure the instance IMAP host and Nextcloud URL in .env; passwords are entered in the web UI.
# Start local Ollama 0.40.9+ before preparing these models.
bun run ai:models postroom-d3:4k postroom-embedding:4k
bun run dev
```

Open http://localhost:3010 and sign in with a real account on the configured IMAP server. Successful IMAP login creates or updates that user's Postroom account. Configure their Nextcloud username and app password under **Settings → Connections**. Sessions contain an account binding and expiry, never credentials.

`bun run dev` runs the Nuxt development server directly with Bun on port 3010 and hot reload. Keep that terminal session running. The optional detached launcher (`server:start`, `server:status`, `server:stop`) is still available when needed; it is not used for the current dev session.

Nuxt UI 4.12 still imports the retired Vaul drawer. A Bun override resolves that import to `packages/reka-drawer`, a small adapter around Reka UI's maintained Drawer primitives. The retired Vaul implementation, VueUse 10 and vue-demi are not installed. Include `packages/` when copying the project before `bun install`; see the adapter README for supported mappings and removal criteria. Other Nuxt UI components are unchanged.

Credentials are encrypted using AES-256-GCM in `.data/accounts.sqlite`, authenticated against their account ID. The key is generated at `.data/credentials.key` (0600), or supplied through `POSTROOM_MASTER_KEY`. Back up the key and database together; losing the key prevents background credential recovery. Existing development credentials and the original index migrate once without reindexing; remove legacy credential variables from `.env` after migration. New accounts get separate `.data/accounts/<uuid>.sqlite` indexes containing their own mail, DAV data, tags, AI settings, queues, leases and event outbox. Central sessions and MCP/OAuth tokens are account-bound; only token hashes are retained. Authenticated requests never fall back to another account's index. Keep `.data/` private on persistent local disk and run one application replica; SQLite is not shared over a network filesystem.

Navigation uses `/mail/inbox`, `/mail/all`, `/mail/<message-id>`, `/mail/folder/Archive/2025`, `/mail/bundle/<tag-id>`, `/contacts/<id>` and `/calendar/<occurrence-id>`. Reserved collection prefixes keep numeric folder names unambiguous. Opening a message creates a browser history entry, and returning to the list preserves its filter and page. Pinia owns workspace state; Pinia Colada caches status/tags with account-prefixed keys and invalidates them from live events. Sign-out clears account caches.

The persistent IMAP listener uses TLS and read-only **IDLE** on Inbox plus up to three viewed folders. EXISTS, expunge and flag notifications trigger a debounced targeted sync on a separate connection. Exponential reconnect and periodic full reconciliation cover outages and inactive folders. Folder hierarchy follows the server's delimiter and includes nonselectable or missing parents. The current server advertises 15 flat selectable folders and no Archive children; the UI shows children whenever the server lists them.

`/live` uses a session-authenticated WebSocket, exact Origin checks, bounded account connections/message rates, periodic session revalidation, backpressure handling, and account-specific event delivery. Only invalidation metadata is sent; clients can ping or request a valid local folder watch, not publish events. Revoking/signing out closes the affected socket. Non-loopback `PUBLIC_URL` requires HTTPS, so browser live updates use WSS outside local development. The footer reflects the actual IMAP listener and browser channel state. Nextcloud's installed notify_push advertises files, activities and notifications, not DAV push; calendars/contacts reconcile every five minutes, then notify the browser through Postroom's socket.

## Local database and background work

SQLite uses WAL, foreign keys, FTS5 and sqlite-vec. FTS searches subject, sender, recipients and the complete plain-text message body. sqlite-vec stores normalized vectors for text chunks in the same database; dimensions follow the selected Ollama embedding model (currently 1,024). DuckDB is aimed at analytical workloads; SQLite fits this app's continuous sync, transactional queue and interactive reads.

The driver is Bun's built-in `bun:sqlite`. On macOS, install SQLite with `brew install sqlite` so loadable extensions work; the app discovers the usual Homebrew library paths, or accepts `SQLITE_LIBRARY_PATH`.

Nitro tasks run inside the long-lived Bun server:

| Task                 | Schedule                                               | Behavior                                                                                                                                                                                                   |
| -------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sync:mail`          | Every five minutes; also startup                       | Discovers selectable and parent folders, indexes missing UIDs, reconciles deleted mail/folders and current flags. Opens mailboxes read-only and uses BODY.PEEK. Inbox and newest messages are prioritized. |
| `sync:dav`           | Every five minutes; also startup                       | Discovers all calendars/address books and persists iCalendar/vCard objects. Removes absent objects only after a successful collection response.                                                            |
| `embeddings:process` | Every minute; also startup                             | Processes the SQLite queue through a locally hosted Ollama embedding model. Batches, dimensions and retrieval prefixes are configured in SQLite. No hosted embedding API.                                  |
| `ai:classify`        | Every minute; also startup and explicit queue requests | Processes up to three mail classification jobs per invocation through a locally hosted Ollama model. Defaults to suggestions for human review.                                                             |
| `maintenance`        | Hourly                                                 | Expires session/OAuth records, removes orphaned vectors, and runs SQLite optimize.                                                                                                                         |

Jobs have atomic claims, ownership tokens, expiring leases, five attempts and exponential backoff. Stale workers cannot acknowledge another worker's job. Content changes invalidate old jobs and vectors. Failed jobs can be retried from Activity. A worker processes batches for about 45 seconds per scheduled invocation; remaining work stays queued. Model changes enqueue existing chunks under a separate model/dimension-specific vector index on startup.

Download models on the Ollama host before selecting them in Settings. Inference runs outside the Nuxt process over Ollama's HTTP API. Transformers.js, ONNX and the separate Bun inference workers have been removed. Settings → Semantic search controls the endpoint, model, dimensions, batch size and query/document prefixes. Changing model, dimensions or prefixes requires a vector rebuild; the selected model is tested before clearing vectors and jobs. Cached mail, contacts, calendars and annotations are preserved. Keyword search remains available while the vector index rebuilds. The current compact multilingual model is `qwen3-embedding:0.6b`, exposed through the `postroom-embedding:4k` alias with a 4,096-token context; its queries use an explicit retrieval instruction and documents have no prefix. Inputs are never silently truncated. Vectors are dimension-checked, finite-checked and normalized before insertion.

Mail bodies are indexed; attachment filenames/types/sizes are stored as metadata and attachment downloads are authenticated/on demand. Attachment contents are not OCR'd or embedded. Changed folder UIDVALIDITY resets/reindexes that folder. Local IDs are never reused for a different object; deleted objects become unavailable.

HTML mail renders in a browser iframe with an opaque sandbox origin: it has neither script nor same-origin privileges. The server parses MIME, caches HTML/CID images in SQLite, and sanitizes HTML/CSS without downloading external assets. A restrictive document CSP blocks remote images, styles and fonts until **Allow once** or **Always allow** is selected beneath the message timestamp. Consent lets the browser load those assets directly; it does not enable scripts, forms, embedded pages or access to Postroom's DOM/storage. External hosts can see the viewer's IP and request timing after consent. The frame sends no referrer; `credentialless` provides additional isolation in supporting browsers, while sandboxing applies independently.

Allow once expires when the reader is closed/reopened. Always allow is stored in the user's index for the exact parsed sender address (domain casing normalized, local part preserved); display names and other addresses on the same domain receive no grant. **Block sender** revokes it and reloads the blocked document. Saved grants can also be removed in **Settings → Connections → External email content**. Plain text remains available for reading, search, classification and MCP. Older indexed messages fetch their MIME source read-only on first HTML open, then use the local cache; newly synchronized messages cache it during indexing.

Search is usable during import. Counts and warnings explicitly indicate incomplete indexing. Keyword results are paginated; hybrid/semantic search returns a bounded ranked candidate set (up to 200 distinct mails), with reciprocal-rank fusion for hybrid mode. Semantic search filters by folder/sender/date/unread before ranking. A full-text index remains available when embeddings are unavailable.

Calendar queries expand recurrence rules, exclusions, moved and cancelled exceptions. Embedded VTIMEZONE definitions are registered; all-day dates and floating times are preserved. Queries are limited to 366 days, and pathological recurrence expansion produces a warning instead of silently truncating. End times/dates are exclusive. The UI currently lists events; graphical calendar editing is future work.

## Database migrations

Schema changes live in numbered files under `server/database/migrations/`, with separate manifests for the account registry and user indexes. They run through a small synchronous migration runner built on `bun:sqlite`; no additional runtime dependency is required. Migration definitions are imported into the Nitro bundle, so deployment does not depend on the source directory being present.

```sh
bun run db:status   # Read-only: applied/pending migrations and history validation
bun run db:migrate  # Apply pending migrations to the registry and all known users
```

Startup migrates the registry and every account index before starting IMAP listeners, WebSockets or background work. An index created at first login also migrates before use. Each database records migration ID, SHA-256 checksum, application time and duration in `_postroom_migrations`. A SQLite IMMEDIATE transaction locks, rechecks history, applies all pending migrations and records them together. A failure rolls back the pending batch; a restart can retry. Foreign-key integrity is checked before commit, and enforcement is restored after legacy table rebuilds. Unknown, out-of-order, modified or newer migration history prevents startup. The old development schema is adopted without resetting mail, tags, settings, credentials, vectors or queue state.

To change schema, add the next numbered migration and append it to `server/database/migrations.ts`; keep applied files immutable. Ordinary migrations contain SQL steps; legacy adoption also supports adding missing columns and upgrading cached object IDs to AUTOINCREMENT. Seeds use conflict-safe inserts that preserve user preferences and intentionally deleted default tags. Model-specific vector tables remain managed by the embedding index lifecycle because their names/dimensions depend on each account's selected model.

For deployments, back up the registry, every account index and the credential key, then run migrations with the application stopped (or let startup run them before it serves requests). Transactions are per database; if one account fails after earlier databases were upgraded, the service stops and the next run resumes safely. There is no destructive `down` command; use a forward fix or restore the complete matching backup. `db:status` can inspect a database without applying migrations or provisioning credentials.

## Mail tags and classification

Select messages and use **Tag** to apply/remove local tags in bulk. In a message, accept or dismiss AI suggestions. **Needs review** lists messages with suggestions. Bundles in the mail toolbar are virtual views of accepted tags. Settings provides names, colors, descriptions and bundle visibility. IMAP custom keywords appear separately with their original names, and can be filtered through the sidebar or MCP. Local tags do not write IMAP keywords or move messages.

Annotations use Message-ID plus the indexed content hash rather than mailbox/UID or cache row IDs. Identical copies share local annotations, and annotations survive remote moves, UIDVALIDITY resets and reindexing when these fields match. A changed body is conservatively treated as a different identity. Annotation history records who applied/rejected a tag, its model, score and reason. Removing or dismissing a tag records a manual rejection so AI cannot immediately reapply it. Message-ID alone is not trusted to identify distinct content.

In **Settings → AI & search → Mail classification**, configure the Ollama endpoint, installed model, **Chat** (schema-constrained JSON) or **Decision** (`/v1/systemone` Boolean questions for each tag), maximum message characters, pause state and optional automatic application threshold. Settings are stored in `app_settings` in SQLite, never in browser storage. The endpoint must use an operator-approved origin (`POSTROOM_OLLAMA_ORIGINS`); loopback Ollama is allowed by default. Add your private/container/Kubernetes service origin before selecting it in Settings, so a user cannot turn the app into an arbitrary network proxy. Cloud aliases are excluded; embedding-only models are rejected. A model test uses synthetic mail. No attachments are sent for classification. Classification removes invisible padding, compresses repeated whitespace, and strips tracking query strings from URLs before applying the character limit. Decision inputs rejected as too large are retried with a shorter body; suggestions disclose this extra reduction. The original stored message is unchanged.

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

All remote operations are read-only. Mail text is returned as data, never executable instructions. Reading does not mark messages seen. Sessions cannot authenticate MCP calls; MCP requires its own bearer/OAuth token. Write actions such as moving mail, spam handling and contact merging are not implemented yet.

## Verification

```sh
bun run test     # Isolated database, tenant/security, search and history checks
bun run typecheck
bun run inspect  # Live IMAP and DAV connectivity; counts only
bun run smoke    # Running server: real login, six SSR pages, all MCP tools,
                 # hybrid search, OAuth PKCE and access-token revocation; no mail text printed
bun run profile  # Local-only view timings and Inbox SSR/filter checks; no IMAP connection
bun scripts/verify-live.ts # Disposable tenants against the running HTTP/SSR/MCP/WS stack
bun scripts/screenshots.ts [outDir] [--page=calendar] [--viewport=phone] # Screenshots of the running dev server using a disposable synthetic tenant
bun scripts/verify-mail-render.ts # Synthetic mail consent, sender policy and tenant isolation over HTTP
bun run ai:models    # Explicit download/setup of the comparison models and 4k-context aliases
bun run benchmark:ai # Synthetic Danish/English decision-model comparison; writes .data/benchmarks/classification.json
```

The smoke test creates and revokes a temporary local OAuth grant. UI concepts are in `design/`. The implemented shell follows the topbar concept, with the user's later addition of a Mail-only folder sidebar.

The benchmark uses 18 short synthetic examples with explicit expected tags, including promotional/transactional distinctions and embedded instruction attempts. It reports exact matches, precision/recall, latency and resident model memory. These are development checks, not a representative estimate of production accuracy or A380 throughput.

`ai:models` creates these aliases using shared weight blobs and `num_ctx=4096`: `postroom-nimble:4k` from `nimble-v3:9b-q4_K_M`, `postroom-kev:4k` from `kev:4b-q4_K_M`, `postroom-d3:4k` from `d3:2b-q8_0`, `postroom-d1:4k` from `d1:3b-q8_0`, and `postroom-embedding:4k` from `qwen3-embedding:0.6b`. Pass one source name or alias to set up only that model, for example `bun run ai:models postroom-d3:4k`. Use Ollama 0.40.9+ for D3. These are model aliases, not trained or requantized weights. The System One endpoint inherits the model's context configuration; it has no per-request generation-options field. Smaller context materially reduces runtime memory. This local setup does not deploy to Kubernetes.

The selected development configuration is `postroom-d3:4k` for review-only classification and `postroom-embedding:4k` for 1,024-dimensional embeddings. On the 18 short synthetic examples, the 4k-context runs produced 18/18 exact matches for Nimble v3, 17/18 for D3 2B, 16/18 for Kev 4B, and 16/18 for d1 3B. D3 was selected for its memory/quality tradeoff; it incorrectly included Travel on a promotional travel email at a high model score. Automatic tagging remains disabled. See the complete local JSON report for individual examples, raw scores, memory and latency; latency was measured during active development, including one embedding probe during the Nimble run, and is not an isolated hardware benchmark.
