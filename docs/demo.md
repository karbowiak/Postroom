# Synthetic demo and screenshots

Use the existing screenshot harness to show the real Postroom UI without an IMAP account, Nextcloud, a DAV server or any model provider. It seeds a disposable user and fictional mail, calendars and contacts in an isolated PostgreSQL database, then opens the normal authenticated app routes. No public demo endpoint or authentication bypass is needed.

## Start a disposable local instance

Use a separate checkout (or Git worktree) and a fresh PostgreSQL 18 instance with pgvector. Do not point the harness at a production or personal database. For the standard Docker setup, follow the database and Bun steps in [Run locally](../README.md#run-locally) from that separate checkout. The Compose database defaults to port `55432`; if it conflicts with another instance, choose another `POSTROOM_POSTGRES_PORT` and update both database URLs to match.

Use these settings in the demo checkout's `.env`, in addition to the fresh database URLs and passwords:

```dotenv
PUBLIC_URL=http://127.0.0.1:3010
POSTROOM_BACKGROUND_TASKS=false
SYNC_ON_START=false
```

Keep the server on loopback. Leave `IMAP_HOST` and `NEXTCLOUD_URL` unset and do not set `POSTROOM_SHOTS_AI_KEY_FILE`. No Ollama setup or provider credentials are needed. Start the regular dev entry point and keep it running:

```sh
bun run dev
```

If the environment cannot run the development server (for example, because it disallows Unix sockets), use `bun run build` followed by `bun run start` with the same loopback and database settings. The demo harness also works against that production build.

## Capture the real UI

Set `PLAYWRIGHT_CHROMIUM` to the path to a local Chromium executable, or run `bunx playwright-core install chromium` first. From another terminal in the same checkout:

```sh
bun run screenshots ./screenshots-demo --base=http://127.0.0.1:3010 \
  --page=mail,calendar,contacts --viewport=desktop --scheme=light
```

Use `--scheme=dark` for dark mode or `--viewport=phone` for compact layouts. The output filenames identify viewport, page and scheme. The harness cleans up the fixture session and tenant on exit; stop the dev server and dispose of the separate database when finished.

The script can capture a page even after a failed interaction, so check the log for `failed` and `pageerror` and inspect each PNG before sharing it. Use Mail, Calendar and Contacts together to show the product; they are not screenshots of a live inbox or a production account.

## Example captures

These images show a disposable workspace populated with fictional fixtures: [Mail](demo-screenshots/mail.png) and [Calendar](demo-screenshots/calendar.png).
