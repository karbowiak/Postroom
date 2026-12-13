# Export your data

This procedure downloads your mail, calendars and contacts from Postroom as one ZIP archive. The archive holds standard files that other programs open: mail as mbox, calendars as iCalendar and contacts as vCard.

The server builds the archive in the background. Until you download it, the server keeps it encrypted with a key of its own. The archive you download is not encrypted, so keep it safe.

## Prerequisites

- Your Postroom password, and your authenticator app if two-step sign-in is on. Postroom asks you to confirm it's you.
- Disk space for the archive on your computer. It is about the size of the mail that Postroom stores for you.
- In the desktop and Android apps, an archive of at most 8 MB. Download a larger archive in a browser.

## Procedure

1. Open Settings → Profile.
2. Under **Export your data**, press **Export your data**.
3. If Postroom asks you to confirm it's you, enter your password.
4. Wait for **Your export is ready**. The progress line shows how far the server is.
5. Press **Download**.
6. Open the downloaded file, `postroom-export-<date>.zip`.

You can leave the page while the server builds the archive. You can download the archive again until it expires, 7 days after it is ready. You can have one export at a time.

The archive holds these files:

| File | Contents |
| --- | --- |
| `mail/<account>/<folder>.mbox` | One file per mail folder, in mboxrd format. Each message is its original source, with its attachments. |
| `calendars/<calendar>.ics` | One iCalendar file per calendar. |
| `contacts/<address book>.vcf` | One vCard file per address book. |
| `README.txt` | The time of the snapshot, the Postroom version, the number of messages in each folder, and what the archive leaves out. |

Mail programs such as Thunderbird, with its ImportExportTools NG add-on, and Apple Mail import mbox files. Calendar and contact programs import `.ics` and `.vcf` files.

The archive leaves out:

- Messages whose body Postroom has not downloaded from the mail server. `README.txt` counts them for each folder. They stay on your mail server.
- Passwords, tokens and keys: those of your accounts and your AI provider, your sessions, MCP tokens and OAuth grants.
- Postroom's tags, AI suggestions, search indexes, settings and background work.
- Drafts and Outbox messages that are not in a mail folder.
- The data of other users, and the server's own data.

## Verification

1. Open `README.txt` in the archive.
2. Compare the number of messages for each folder with your mail program.
3. Read the **Completeness** section. It names what the archive leaves out.

## Recovery

| Symptom | Action |
| --- | --- |
| **The export failed**, with a reason | Press **Export again**. If the server ran out of disk space, ask your administrator to free space first. |
| **Download it in a browser** | Open Postroom at the server's address in a browser, and download the export there. The desktop and Android apps save files of at most 8 MB. |
| **Your export expired** | Press **Export again**. The server deleted the expired archive. |
| The archive must leave the server now | Press **Delete**. The server deletes the archive and its key at once. |
| An export is building that you do not want | Press **Cancel**. The server stops and deletes what it wrote. |
