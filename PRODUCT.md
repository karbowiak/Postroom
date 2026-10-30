# Postroom

## Platform

Web application and remote MCP server.

## Stack

User-selected Nuxt/Nitro and Nuxt UI, running on Bun. Local SQLite FTS5 and sqlite-vec. Nitro scheduled tasks for sync and persistent custom queues. Embeddings and mail classification use configurable locally hosted Ollama models through chat or System One decision APIs. AI settings and local tags live in SQLite.

## Users and purpose

Separate user access to accounts on the configured mail server and Nextcloud calendars/contacts, primarily through ChatGPT MCP. The web interface supports searching, reading, tagging, grouping, and observing sync progress.

## Confirmed constraints

- Web login verifies each user's credentials against the configured IMAP server; all cached data, queues, settings and MCP access are isolated by account.
- Mail and Nextcloud credentials are encrypted in SQLite for background jobs. Nextcloud app passwords are configured in Settings, not .env.
- Index every mail folder; indexing continues in the background and resumes after interruption.
- Run locally on port 3010 and leave the server running.
- First delivery is read-only against IMAP and Nextcloud. Move/spam/edit/merge/delete are examples of future contextual actions.
- Full-width top navigation: Mail/Calendar/Contacts on the left; MCP/Activity/Settings/theme on the right.
- Each page has a contextual toolbar. A narrow global bottom bar reports source, sync, embedding and MCP status.
- Only Mail has a folder sidebar. No hero or descriptive marketing block; no right status column.
- Support dark and light modes. User approved the dark charcoal/emerald mockup, then refined its navigation.
- Mail opens Inbox by default with three panes: expandable folders, compact message list and reader. Bundles are in the page toolbar; All/Unread/Starred/Attachments filters support scanning.
- Mail follows the Apple Mail reference: neutral pane surfaces, clear sender/subject/two-line previews, compact dates, cached unread counts, expandable reader headers, and keyboard message navigation.
- Secure authenticated WebSockets push account-specific invalidations; IMAP IDLE watches Inbox and viewed folders, with five-minute reconciliation. Nextcloud DAV polls every five minutes.
- Clean mail/folder/calendar/contact paths support deep links and browser Back/Forward. Pinia and Colada manage account-scoped client state.
- Search lives in the top navigation. Ctrl+K or Cmd+K opens a spotlight overlay with a blurred background and keyboard navigation.
- Mail supports manual local tags, virtual bundles and reviewable AI suggestions. Manual corrections override AI. IMAP keywords remain visible separately; remote mail is still read-only.
- AI model, endpoint, engine, pause state, text limit and automatic tag threshold are configurable in Settings and persisted in SQLite. Archive classification is explicitly queued in batches.
- Deployment target is a container in Kubernetes on the NAS, using its Intel Arc A380 when a compatible Ollama Vulkan backend is verified. Keep models replaceable; Mac-specific weight formats cannot be assumed on the server.

## Open decisions

Public HTTPS hostname/deployment is not selected. Third-party attachment content extraction, and remote mutations are outside this delivery.
