# Postroom

## Platform

Web application and remote MCP server.

## Stack

User-selected Nuxt/Nitro and Nuxt UI, running on Bun. Local SQLite FTS5 and sqlite-vec. Nitro scheduled tasks for sync and persistent custom queues. Embeddings and mail classification use configurable locally hosted Ollama models through chat or System One decision APIs. AI settings and local tags live in SQLite.

## Users and purpose

Separate user access to their own IMAP/SMTP accounts and CalDAV/CardDAV calendars/contacts, primarily through ChatGPT MCP. Groupware can use generic DAV providers or Nextcloud. The web interface supports searching, reading, writing, tagging, grouping, and observing sync progress.

## Confirmed constraints

- Web login includes a server field and verifies each user's credentials against their chosen IMAP server. Account identity includes the server, port, security and exact login; all cached data, queues, settings and MCP access are isolated by account.
- Mail, SMTP and groupware credentials are encrypted in SQLite for background jobs. Mail settings contain connections and independently configurable SMTP; Groupware settings offer Nextcloud or independent generic CalDAV/CardDAV connections. No user passwords belong in .env.
- Generic providers support standard calendar/contact operations. Nextcloud mode additionally enables sharing, publishing and calendar trash/restore, subject to actual server support and privileges. Server-side guards enforce this for MCP as well as the UI.
- Groupware settings store per-user default calendar/address book and synchronization interval in SQLite. Editors and MCP creates honor defaults; explicit destinations override them. Scheduled sync is due-aware, while manual refresh bypasses the timer.
- Index every mail folder; indexing continues in the background and resumes after interruption.
- Run locally on port 3010 and leave the server running.
- Mail, calendar and contacts support scoped remote writes through the UI and MCP. Read/write MCP scopes and annotations are separate; clients control per-action approval.
- Full-width top navigation: Mail/Calendar/Contacts on the left; MCP/Activity/Settings/theme on the right.
- Each page has a contextual toolbar. A narrow global bottom bar reports source, sync, embedding and MCP status.
- Only Mail has a folder sidebar. No hero or descriptive marketing block; no right status column.
- Support dark and light modes. User approved the dark charcoal/emerald mockup, then refined its navigation.
- Mail opens Inbox by default with three panes: expandable folders, compact message list and reader. Bundles are in the page toolbar; All/Unread/Starred/Attachments filters support scanning.
- Mail follows the Apple Mail reference: neutral pane surfaces, clear sender/subject/two-line previews, compact dates, cached unread counts, expandable reader headers, and keyboard message navigation.
- Secure authenticated WebSockets push account-specific invalidations; IMAP IDLE watches Inbox and viewed folders, with five-minute reconciliation. Groupware DAV follows each user's interval (five minutes by default).
- Clean mail/folder/calendar/contact paths support deep links and browser Back/Forward. Pinia and Colada manage account-scoped client state.
- Search lives in the top navigation. Ctrl+K or Cmd+K opens a spotlight overlay with a blurred background and keyboard navigation.
- Mail supports manual tags mirrored as IMAP keywords, virtual bundles and reviewable AI suggestions. Manual corrections override AI. Unrelated IMAP keywords remain visible separately.
- AI model, endpoint, engine, pause state, text limit and automatic tag threshold are configurable in Settings and persisted in SQLite. Archive classification is explicitly queued in batches.
- Deployment target is a container in Kubernetes on the NAS, using its Intel Arc A380 when a compatible Ollama Vulkan backend is verified. Keep models replaceable; Mac-specific weight formats cannot be assumed on the server.

## Open decisions

Public HTTPS hostname/deployment is not selected. Third-party attachment content extraction is outside this delivery.
