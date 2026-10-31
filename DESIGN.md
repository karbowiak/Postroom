# Postroom interface

The full-width navigation follows `design/mockup-topbar.png`. The owner chose the Calendar view's look as the basis for everything: a muted canvas with soft, rounded cards floating on it, faint shadows, and colour reserved for meaning (selection, unread, today, people, tags, calendars).

## Design system

Tokens live at the top of `app/assets/main.css`, in three layers. **Surfaces**: Postroom's own neutrals carry a faint tint of the accent; a colour scheme replaces them. **Accent**: `--accent` is the scheme's own accent, or a chosen colour whose hue is kept while lightness and chroma are clamped per mode (`[data-accent="source"]`), so any colour reads on any scheme. **Derived**: selection (`--active`, `--selected`, `--selected-ring`), `--unread`, `--accent-fill`, `--on-accent`, `--grad`, `--grad-soft`, `--glow` and the aurora are mixed from `--accent` with `color-mix()` and relative oklch colours. Never hard-code an accent or palette colour: use these tokens, or the scheme palette `--c-red|orange|yellow|green|cyan|blue|purple|pink` with a fallback (tags, folder tones and status dots do this; tag text clamps lightness for contrast). Shape and size come from `--radius-card`, `--radius-row`, `--radius-control`, `--pane-gap`, `--row-pad`, `--reading-size` and `--reading-font`.

Shared primitives, also in `main.css`:

- **Shell**: 56px glass top navigation (a three-column grid that keeps the search box at the true centre), a 44px page toolbar (Mail only, for selection and bundles), and a 30px glass status bar. The status bar reports source, sync, embedding and MCP state; sync is live, so there is no manual sync button there. Phones hide the status bar.
- **`side-nav`**: a flat 236px sidebar on the canvas with a `side-nav-heading`, `side-nav-section` labels and `side-nav-item` rows (`side-nav-name`, `side-nav-count`; icon colour from `tone-*`). Active items use the selected fill and ring.
- **`pane-view` › `pane-layout` › `pane`**: the card skeleton shared by Mail, Calendar, Contacts and Settings. A `pane` has a `pane-header` (`pane-title`, `pane-subline`), a sticky `pane-toolbar`, a `pane-scroll` body, a `pane-footer` and a `pane-empty` state.
- **`segmented`**, **`list-row`** (hover/active), **`avatar`** (hue-hashed per person via `personHue()`), **`search-filter-chip`**, **`card`** / **`card-title`** and **`dashboard`** grids, and **`setting-group`** / **`setting-row`** / **`setting-facts`** for settings.

Hierarchy comes from cards, spacing and type weight rather than borders. Lucide supplies icons. All controls have visible keyboard focus. Error, loading, empty and incomplete-index states are part of the interface.

## Appearance and colour schemes

Each account stores appearance preferences in SQLite (`ui.appearance`). `shared/appearance.ts` defines the options, `shared/schemes.ts` the colour schemes, and `server/lib/appearance.ts` validates them and upgrades older saves.

**Colour schemes** are published palettes reduced to seeds: canvas, surface, overlay, ink, muted, accent and an eight-hue palette. Twelve families: Postroom, Midnight (OLED black), Catppuccin, Tokyo Night, Nord, Rosé Pine, Gruvbox, Dracula, Solarized, Everforest, Kanagawa and GitHub. Every family except Midnight has dark and light variants. The account keeps one dark and one light scheme (`schemeDark`, `schemeLight`), which can come from different families; Nuxt color mode decides which is showing. `schemeStylesheet()` turns both into one `<style>` block (`html.dark` / `html:not(.dark)`). It sets Postroom's surface tokens, Nuxt UI's text, background, border and semantic tokens (`--ui-*`, `--ui-success|warning|error|info`), `--scheme-accent` and the `--c-*` palette. Nuxt UI's variables live in `@layer theme`, so these unlayered overrides win; `--ui-primary` always follows `--accent`.

**Other preferences**, applied on `<html>` during server rendering so the first paint is already themed:

- Accent: match the scheme, one of twelve presets, or a custom hex.
- Background glow strength (`--glow-strength`).
- Interface size (`--ui-zoom` on the shell).
- Typeface (Public Sans, Inter, Geist, Atkinson Hyperlegible Next, IBM Plex Sans, Manrope, Nunito or the system font) and reading font (the interface font, Literata, Source Serif 4, Newsreader, Atkinson Hyperlegible Next or JetBrains Mono), plus reading size. The stacks come from `shared/appearance.ts` and are set as `--font-sans` and `--reading-font`. All are variable Fontsource packages, and browsers only download the faces in use. The settings cards render in their own typeface.
- Density, corners, depth (elevated, or flat with no shadows or frosting) and reduced motion. These are `data-*` attributes handled at the end of `main.css`.

The settings page shows a live mini-preview card per scheme family in the current mode. Changes apply instantly and save through a latest-wins queue (`app/utils/latest-queue.ts`): rapid edits coalesce, one request runs at a time, and only the newest value follows. Unsaved edits live in `useAppearanceStore` and always win on screen, so refetches triggered by earlier saves cannot roll them back; the confirmed save cancels in-flight refetches and hands back to server data. Other tabs follow through the live `settings` event.

## Mail

Folders in the side navigation, then a 340–420px message list card (320px on narrower screens) and a flexible reader card. Inbox is first and selected by default, followed by All mail, Drafts, Outbox, Sent, Junk, Deleted and Archive. All use the same row width, disclosure gutter and hover surface. Standard folders follow SPECIAL-USE and saved destinations; recognized aliases such as Sent and Sent Items share one collection. Their children remain expandable; other folders stay below this group. Counts show unread incoming mail and total drafts/outgoing/sent/archive items. Drafts and Outbox use the same message-list rows and preview pane, with recipient, subject, snippet, date and submission status. Drafts combine local records with server drafts and hide uploaded copies of the same local draft. Local drafts reopen in the composer; Outbox offers Undo send while queued and keeps uncertain delivery visible. The list header shows collection counts and relevant filters. The page toolbar holds select-all, selection actions, bundle pills and Compose.

Message rows show sender, subject and a two-line preview, with a right-aligned date (time today, Yesterday, a weekday for recent mail, or a short date) and a smaller second date line. Local tags sit immediately left of the date; three or more form a slightly overlapping stack. Suggested tags keep their dashed treatment and sparkle. An accent unread dot and weight mark unread mail; bulk checkboxes appear on hover, keyboard focus, or while selecting. Arrow keys and Home/End open messages while keeping focus in the list.

Bundle pills, list tags and reader tags share translucent tints of each tag's colour, so a category reads the same everywhere without dominating the reading surface. Bundles filter the selected mailbox; selection persists across folders and standard collections, while pill counts follow that mailbox. The sidebar keeps the mailbox highlighted and the list title includes both mailbox and bundle. Clicking the active bundle clears it in the current mailbox. Filtered routes encode both scope and tag (for example `/mail/bundle/3/inbox` and `/mail/bundle/3/deleted`), including browser history and deep links. All mail is the explicit global scope. Needs Review and automatic classification exclude Junk folders, their descendants, and messages carrying junk flags; existing manual labels remain available there.

The reader has a compact labelled toolbar: reply, reply all, forward, archive, trash, junk, folder picker, labels, More, previous/next and close. More holds read/unread, flag, AI label suggestions and Inspect. Filing the open message advances to the next remaining message in that list, falling back to the previous message or an empty reader. This preserves mailbox, bundle, search and tab filters, handles page boundaries, and respects navigation while the request is pending. Bulk selection shares the same action controls. Labels use searchable checkboxes with mixed states and inline creation. The composer follows the approved `design/compose-concept-v1.png`: a spacious, flat sheet with a compact header (title, save status, Attach, Send, X), aligned inline To/Cc/Bcc/Subject/From rows, removable recipient chips and an uninterrupted plain-text writing surface. Attachments and errors sit below the body; Discard and save status sit in the narrow footer. It opens before the creation request completes, preserves edits typed while waiting and avoids a duplicate draft fetch. Unfinished recipient addresses can autosave but must be completed before sending. Inspect is a separate source-text modal; no HTML is injected into the parent page. Action results offer Undo and remain in Activity.

Below the reader toolbar, the header has the sender's avatar, name, subject, expandable recipients, accepted tags and server keywords beside the timestamp, and external-content controls. Plain text uses the reading size and a readable measure; preheader padding is cleaned and long link labels shortened, with the full destination in their title. Formatted HTML stays inside an opaque sandboxed iframe whose canvas matches the card colour in each scheme; nothing remote loads before consent (Allow once, Always allow, Block sender), and email scripts and parent access stay disabled. CSP permits only Postroom's hash-pinned keyboard and readability bridge. Esc/J/K works with the frame focused without reclaiming focus or disturbing selection and copying. Readability checks compare text against composited solid ancestor backgrounds, correcting low-contrast colours while preserving readable sender colours and nested cards. They rerun on theme changes, resize and stylesheet/resource loads, restore original styles between passes, and leave hidden preheaders and image/gradient backgrounds untouched. Show text version keeps the plain fallback available. Long plain-text bodies arrive in chunks and the reader fetches the rest automatically (bounded), so there is no load-more button. Automatic read state accrues only after content renders in the visible, focused tab; manual unread lasts until the message is reopened.

Below 1000px folders move into a select; below 760px the list and reader become separate panes with a Back control.

## Calendar and Contacts

Calendar (`CalendarView.vue`): the side navigation lists calendars as colour toggles with their event count this month. The month card is a Monday-first grid with week numbers, previous/Today/next (Alt+←/→) and New event. Chips follow Apple Calendar: a coloured bar, the title, and the start time on the right. Each calendar's colour is hashed from its name. The right column stacks the selected day's agenda (Today by default) above Coming up, the next 14 days grouped by day. Clicking an event opens a small card beside it (`CalendarEventCard.vue`, after Teams): time and duration, location with a map link, calendar, a notes preview, Edit and Delete. Expand, or double-click a chip, for the full editor (`CalendarEventDialog.vue`): title, start and end, all-day, location, calendar and notes, with a details panel. Double-clicking a day, or its + button, creates an event there. Repeating events are edited as a series, so their dates are locked in the editor; deleting one asks whether to remove this occurrence (an EXDATE) or the whole series. Writes go through `server/lib/dav-write.ts`, which uses If-Match/If-None-Match so a change made elsewhere returns a 409 instead of being overwritten. It updates the local cache immediately and announces a Nextcloud sync so other views refresh. `?start=YYYY-MM-DD` opens that day, `?q=` filters, and `/calendar/:id` opens the editor. On phones the grid collapses to coloured dots.

Contacts (`ContactsView.vue`): the side navigation lists All contacts and each address book. The list card is A–Z grouped with sticky letters, a letter rail and an instant filter. The contact card (`/contacts/:id`) has a hue band, a large avatar, Email/Call/Find mail actions and copyable fields.

Both fetch through Pinia Colada under the `[accountId]` key; live events invalidate only the queries they affect (`useLiveUpdates`).

## Connect, Activity and Settings

Connect (`ConnectView.vue`) and Activity (`ActivityView.vue`) are card dashboards. Connect leads with the endpoint, a copy action and readiness, followed by ChatGPT setup steps, connection details, tools grouped by area, and the personal token. Activity shows stat tiles (mail index, semantic index, Nextcloud, items needing review), a timeline of recent runs, the embedding and AI-tagging queues as proportional bars, and a Sync now action for forcing a full pass.

Settings (`SettingsView.vue`) uses the side navigation for Appearance, Connections, Privacy, AI tagging, Semantic search, Tags & bundles and System, with the active section in `?section=`. Each section is one card with an icon header; forms sit in setting groups. Connection forms never display saved passwords.

## Search

The navigation holds the search trigger with a platform-appropriate Ctrl+K/Cmd+K hint. It opens a spotlight (`ArchiveSearch.vue`). Search and Compose use `PostroomModal.vue`, which shares the same 8px blurred backdrop and Reka/Nuxt UI focus behavior. `closeOnOutside` is enabled for Spotlight and disabled for Compose. Escape and X still pass through the composer's save guard.

- A large, borderless query field. The panel frames it, so there is no focus ring inside.
- Category pills (All, Mail, Contacts, Calendar) with result counts; Tab and Shift+Tab cycle them.
- A Keyword/Semantic/Hybrid toggle whenever mail is in scope; Hybrid is the default.
- Before typing: a Quick actions grid of icon tiles (Inbox, All mail, Needs review, Today, Contacts, Activity, Appearance, Connect MCP), then recent searches (stored per browser) beside the next events in the coming two weeks.
- On phones the panel is a near-full-width sheet: categories scroll on their own row, the mode toggle sits below, and keyboard hints are hidden.
- Results grouped with sticky headers and a View all per group. Mail and people show hue avatars; events show a date tile in their calendar colour. Matching words are highlighted from text segments, never `v-html`.
- Arrow keys select, Enter opens, Escape closes. Queries are debounced, stale responses are discarded, and an empty keyword search offers to search by meaning instead. Calendar search covers the past and next six months.

## Code style

`bun run check` runs Prettier, ESLint (`@nuxt/eslint`, unused imports removed automatically), Stylelint (standard + Vue + recess property order), the type checker and the tests. `bun run lint:fix` and `bun run format` apply fixes. `.editorconfig` pins two-space indentation and LF endings.
