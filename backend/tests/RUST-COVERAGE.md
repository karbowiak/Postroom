# Rust backend acceptance coverage

`backend_acceptance` runs these scenarios against the Cargo-built server, worker and CLI. The unit tests under `src/` run with them in `cargo test --locked`.

| Rust module | Scenarios |
| --- | --- |
| [work](rust/work.rs) | Eligibility, obsolete jobs, tenant fences, classification receipts and retrying through a worker. |
| [ai](rust/ai.rs) | Dated usage windows, totals, boundaries, tenancy and live compatibility. |
| [preferences](rust/preferences.rs) | Defaults, validation, compatibility, persistence and isolated preferences. |
| [attachments](rust/attachments.rs) | Raster decoding, thumbnail limits, file dispositions, cache headers and tenant boundaries. |
| [auth](rust/auth.rs) | Bootstrap CLI, sign-up and invites, passwords, sessions, rotation races, rate limits, two-step sign-in, recovery and resumable purge. |
| [auth_security](rust/auth_security.rs), [passkey unit tests](../src/auth/passkeys/tests.rs) | Idle and absolute session limits, renewal without extension, the recent proof of identity for sensitive changes by password, code and passkey, and the length and common-password rule for new passwords. |
| [backup](rust/backup.rs) | CLI WAL backup, manifest and digests, clean/live destination checks, provider credentials and restored HTTP, queue and cron behavior. |
| [backup_online](rust/backup_online.rs), [fake S3](rust/fake_s3.rs), [backup unit tests](../src/backup/online.rs) | Scheduled and requested backups of a serving server, plain and SQLCipher databases, tar and age archives, the manifest, Back up now's proof and audit entry, restores refused for a wrong identity, a truncated archive, a link or `..` entry and a wrong master key, retention after success only, and S3 multipart uploads, aborts and credential redaction. |
| [connected](rust/connected.rs), [preset fixture](rust/preset_fixture.rs), [preset unit tests](../src/connected_accounts/presets/tests.rs) | Published catalogue, protocol verification order, rejected setup, atomic storage, eligible refresh and recovery. |
| [connected](rust/connected.rs) | Legacy migration, grouping and ungrouping, stored credentials, cache stability and tenant scope. |
| [dav](rust/dav.rs) | Cached contact pages, cursors, filters and account boundaries. |
| [dav_writes](rust/dav_writes.rs) | Saved occurrence ABI, provider normalization, timed, all-day and floating values, moves, warnings and unverified writes. |
| [dav_writes](rust/dav_writes.rs) | Legacy projections, bounded notes, embedded photos, version hashes, updates, collection ownership and default selection. |
| [dav_settings](rust/dav_settings.rs) | Linked service edits, credential rotation, queue recovery, overlapping generations, replacement, cancellation and tenant scope. |
| [dav_settings](rust/dav_settings.rs) | Standalone edits, credential reuse, redirect limits, queue recovery, stale provider and process races, replacement and ownership. |
| [dav](rust/dav.rs), [dav_settings](rust/dav_settings.rs), [dav_writes](rust/dav_writes.rs) | Discovery, conditional cache reconciliation, event/contact writes, recurrence, photo APIs, Nextcloud, preferences, cron and geocoding. |
| [highlights](rust/highlights.rs) | Provider model selection, request shapes, credentials, response validation, eligibility and stale provider results. |
| [highlights](rust/highlights.rs) | Message grounding, minimization, redaction, quotas, usage and stale responses. |
| [highlights](rust/highlights.rs) | Work states, bounded history, retry, concurrency and ownership. Inbox-only queueing, backlog clean-up and catching up mail moved into the Inbox. |
| [imap_http](rust/imap_http.rs) | Setup, refusal and trust, STARTTLS, MIME and search, cache lifecycle, activity, arrivals and classifier sender memory. |
| [imap_http](rust/imap_http.rs) | Sync run telemetry, old entries, grouped outcomes and user scope. |
| [live](rust/live.rs) | WebSocket upgrades, origin and auth, session revocation, lease and presence lifecycle, coalescing, cursors and snapshots. |
| [smtp](rust/smtp.rs) | Atomic IMAP and SMTP setup, provider verification, redaction and ownership. |
| [mail_mutations](rust/mail_mutations.rs) | Flags and moves, stopped HTTP process, conditional undo, day triage, retry and tenant scope. |
| [cli](rust/cli.rs) | TLS onboarding, provider and input errors, queueing, sync, idle and redaction. |
| [redaction](rust/redaction.rs) | Log redaction of planted provider errors, passwords, message bodies and addresses at the default and debug levels: a refused IMAP login during sync, a refused SMTP message, failed AI embedding and HTTP requests. Request IDs in responses and log lines, and job IDs and kinds in worker lines. |
| [mail_mutations](rust/mail_mutations.rs) | Verified create/rename/delete, hierarchy and wire names, role handling, conflicts, durable operation results and limits. |
| [highlights](rust/highlights.rs) | MIME extraction, display cards, images, bundle ordering and invalidation, worker restart and batch recovery. |
| [preferences](rust/preferences.rs) | Saved Inbox view, defaults, validation, persistence and tenant scoping. |
| [outbox](rust/outbox.rs) | Draft/Outbox pages, matching, state filters, deduplication and provider mirror identity. |
| [preferences](rust/preferences.rs) | Mail reading defaults, allowed settings, update errors and persistence. |
| [cli](rust/cli.rs) | Exact durable job tracking, prior state, success, failure and timeout behavior. |
| [transfers](rust/transfers.rs) | Cross-account copies and moves, MIME verification, undo, provider refusal, account generation changes, crash recovery and review. |
| [mcp_dav_reads](rust/mcp_dav_reads.rs) | Scoped contract, typed REPORT, date/time conversion, bounds, parsed free-busy and provider outcomes. |
| [mcp_calendar_trash](rust/mcp_calendar_trash.rs) | Linked Nextcloud discovery, bounded trash pages, conditional restore, collisions, lost acknowledgement and queue/cron recovery. |
| [mcp_contacts](rust/mcp_contacts.rs) | Group counts, duplicate pagination, merge previews, lossless fields, tenant/version fences and 10,000-contact scan limit. |
| [mcp_contacts](rust/mcp_contacts.rs) | Group changes, stale and weak versions, merge reviews, target confirmation, cross-provider deletion and partial or unconfirmed writes. |
| [mcp_dav_reads](rust/mcp_dav_reads.rs) | Remote OPTIONS and PROPFIND, typed properties, installed operations, scope and transport bounds. |
| [mcp_dav_access](rust/mcp_dav_access.rs) | Share policies, public links, conditional review, concurrent replay, provider uncertainty and refresh recovery. |
| [mcp_dav_collection](rust/mcp_dav_collection.rs) | Typed creation and update, bounded XML, property status, collision, partial confirmation and refresh recovery. |
| [mcp_dav_writes](rust/mcp_dav_writes.rs) | Typed iCalendar/vCard imports, conditional versions, preserved recurrence and alarms, normalized verification, stale/collision/rejection and uncertain remote writes. |
| [mcp_dav_reads](rust/mcp_dav_reads.rs) | Typed discovery, property probes, bounded inventory and export and rejection of cross-origin or oversized replies. |
| [mcp_dav_reviewed](rust/mcp_dav_reviewed.rs) | Reviewed collection deletions, verified trash and permanent deletion, versioned lock acquisition/release, lease-scoped writes and refresh. |
| [mcp_dav_transfer](rust/mcp_dav_transfer.rs) | Same-service and cross-service transfers, exact wire conditions, provider normalization, source races and uncertain deletion. |
| [mcp_mail](rust/mcp_mail.rs) | Scope and provenance, IMAP mutations, provider read-back, cache state and conflict outcomes. |
| [mail_delivery](rust/mail_delivery.rs) | Bounded IMAP inspector, draft creation and synchronization, recovery of an unconfirmed APPEND. |
| [mcp_mail](rust/mcp_mail.rs) | Mail organization, tags, folder selection, scope, conditional provider writes and replay safety. |
| [mcp](rust/mcp.rs) | JSON-RPC transports, personal tokens, cached mail, security and errors. |
| [oauth](rust/oauth.rs), [mcp_mail](rust/mcp_mail.rs), [dav](rust/dav.rs) | OAuth discovery, registration, consent, PKCE, refresh and revocation, tool schemas, scope and users, draft and mail writes, cached groupware and conditional DAV writes. |
| [openapi](rust/openapi.rs) | Published operation inventory and IDs, resolved schemas and parameters, responses, auth and operation-specific requirements. |
| [mail_delivery](rust/mail_delivery.rs) | Provider draft mirroring, SMTP submission, Sent filing and uncertain acknowledgement recovery. |
| [outbox](rust/outbox.rs) | Draft lifecycle, concurrent edits, scheduling, idempotency, durable job states, throttling and ownership. |
| [ai](rust/ai.rs) | Keyword, semantic and hybrid retrieval, embedding and classifier fixtures, limits, usage and manual decisions. |
| [highlights](rust/highlights.rs) | Shipment extraction, cached details and suppression for sensitive tags. |
| [smtp](rust/smtp.rs) | Verified SMTP endpoints, password reuse, concurrent changes and safe update semantics. |
| [tags](rust/tags.rs) | Ordered tags, counts, filters, keyword mappings and user scope. |
| [work](rust/work.rs) | All work kinds, safe projections, timing, terminal states, pagination and ownership. |

## Shared support and fixtures

Process, HTTP, identity, database and live helpers live in [support](rust/support.rs). [Provider](rust/provider.rs), [IMAP fixtures](rust/imap_fixture.rs), [scripted IMAP](rust/scripted_imap.rs), [DAV fixtures](rust/dav_remote.rs), [writable DAV](rust/dav_writable.rs), [Nextcloud](rust/nextcloud_peer.rs) and [MCP helpers](rust/mcp.rs) supply the shared protocol setup. Compiled server and worker processes use disposable directories. Providers and HTTP listeners use loopback and OS-assigned ports. Test data uses only synthetic addresses, content and credentials.

The TLS certificate, key and CA PEM files in [fixtures](fixtures/) serve the loopback providers. The two JSON fixtures hold independent expected OpenAPI operations and the mail highlight scenario data. Legacy queue states and WAL are set up with bound Rust SQL and real database connections. The suite also exercises the original Rust unit tests.
