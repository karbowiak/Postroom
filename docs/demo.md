# Synthetic demo and screenshots

This procedure captures the real Postroom interface with fictional data. The result is a set of PNG files that contain no real mail, calendar or contact data.

The screenshot script creates a disposable user with synthetic mail, calendars and contacts. It signs in, captures each page, then deletes that user. It needs no mail server, no groupware server and no model provider.

## Prerequisites

- A separate checkout or Git worktree with its own PostgreSQL database. See [Run Postroom locally](install.md).
- A local Chromium. Set `PLAYWRIGHT_CHROMIUM` to its path, or run `bunx playwright-core install chromium`.

Do not use a database that holds real data. The disposable user is an administrator, so the **Users** and **System** pages show all users of that database.

## Procedure

1. In `.env` of the demo checkout, set `PUBLIC_URL=http://127.0.0.1:3010`.
2. In the same file, set `POSTROOM_BACKGROUND_TASKS=false`.
3. In the same file, set `SYNC_ON_START=false`.
4. Start the development server. Keep it open.

   ```sh
   bun run dev
   ```

5. In a second terminal, capture the pages.

   ```sh
   bun run screenshots ./screenshots-demo --base=http://127.0.0.1:3010 \
     --page=mail,calendar,contacts --viewport=desktop --scheme=light
   ```

6. For dark mode, run the command again with `--scheme=dark`.
7. Stop the development server.
8. Remove the demo database.

If the environment cannot run the development server, use `bun run build`, then `bun run start`. The script works with a production build too.

## Options

| Option              | Values                                                                              | Default                 |
| ------------------- | ----------------------------------------------------------------------------------- | ----------------------- |
| First argument      | Output directory                                                                    | `screenshots`           |
| `--base=`           | Address of the running server                                                       | `http://localhost:3010` |
| `--page=`           | Page names, separated by commas                                                     | All pages               |
| `--viewport=`       | `wide`, `desktop`, `laptop`, `tablet`, `foldable`, `phone`, `landscape` or `narrow` | All viewports           |
| `--scheme=`         | `light` or `dark`                                                                   | Both                    |
| `--mail-accounts=2` | Adds a second mail account to the synthetic data                                    | One mail account        |
| `--mail-accounts=0` | Keeps the user new: no mailbox and no synthetic data                                | One mail account        |
| `--check-csp`       | Report browser content security policy violations as capture failures               | Off                     |
| `--shifts`          | Also saves the server-rendered page and logs layout shifts                          | Off                     |

The file name of each capture has the viewport, the page and the scheme, for example `desktop-mail-dark.png`. The [scenario list](../scripts/lib/screenshot-shots.ts) defines the page names and viewport restrictions.

With `--shifts`, each `-ssr.png` shows the first page before any interaction. JavaScript is off. A dark system preference can produce a light server-rendered capture. The hydrated PNG uses the requested scheme.

## Verification

- The log ends with `cleaned up` and the ID of the disposable user.
- The command exits with code 0. A failed step or browser page error makes it exit with code 1 after cleanup.
- A step that needs another viewport is logged as `not applicable`, with the reason.
- Each PNG shows fictional names, such as Ada Lovelace and Grace Hopper.
- No PNG shows a real name, address or message.

The script saves a diagnostic PNG after a failed step and prints a failure summary. Open each file before you share it.

## Recovery

- **The script reports `No Chromium found`.** Set `PLAYWRIGHT_CHROMIUM`, or install Chromium with the command in Prerequisites.
- **The script stops before `cleaned up`.** A disposable user can remain. Its email starts with `postroom-shots-`. Delete it in **Settings → Users**.
- **A capture shows a sync error in the footer.** Background work ran against the synthetic accounts. Set `POSTROOM_BACKGROUND_TASKS=false`, then capture again.

## Example captures

These captures show one synthetic workspace in both color schemes. All mail, events and contacts are fictional.

| View     | Light                                          | Dark                                          |
| -------- | ---------------------------------------------- | --------------------------------------------- |
| Mail     | [Inbox and reader](screenshots/mail-light.png) | [Inbox and reader](screenshots/mail-dark.png) |
| Calendar | [Month view](screenshots/calendar-light.png)   | [Month view](screenshots/calendar-dark.png)   |
| Contacts | [Contact page](screenshots/contacts-light.png) | [Contact page](screenshots/contacts-dark.png) |

The files in [`docs/screenshots/`](screenshots) come from this command, with `--mail-accounts=2`.
