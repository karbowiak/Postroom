# Mail

This reference describes how Postroom synchronizes, shows, changes and sends mail. To connect a mail account, see [Connect your accounts](accounts.md).

![Inbox with the unified sidebar, the message list and an open message](screenshots/mail-light.png)

## Contract

### Local index

- Postroom keeps a local copy of your mail in PostgreSQL. Page loads read this copy and do not contact the mail server.
- Postroom indexes message text. It stores attachment names, types and sizes only.
- Postroom marks an image attachment as inline when the HTML part shows it by its Content-ID, such as a signature logo. Sync marks new mail. The **Inline image check** job marks older mail from the IMAP BODYSTRUCTURE, without a download. There, an image with a Content-ID in a `multipart/related` part counts as inline.
- Junk mail gets no semantic index. See [Search and AI](search-and-ai.md#semantic-search).
- Postroom downloads an attachment from the mail server when you open it. The entire source message must be 50 MiB or smaller.
- A local message ID is never used again for a different message.

### Mail accounts

- Each mail account has its own IMAP login, SMTP settings and special folders.
- The **default** mail account is the first one in **Settings → Accounts**. Select **Make default** to change it.
- New mail uses the default mail account. The **From** field in the composer can select a different one.
- A reply or a forward uses the mail account that holds the original message.
- Tags, bundles, sender rules and mail preferences are shared across all mail accounts of one user.

Changing the IMAP host, port or username requires a newly entered password. Postroom keeps the account card and starts a fresh index for that mail service.
It clears the old folder choices and checks the new server for live updates.

- Wait for active sends and pending Sent filing to finish before changing the login.
- Queued messages return to Drafts. Review and send them again when ready.
- Draft content and attachments stay local until you edit the draft again.
- Messages with uncertain delivery stay in the Outbox. Postroom does not send them again.

If a mail account has no SMTP settings, Postroom sends through the IMAP host with the IMAP login, on port 465 with TLS.

### Sidebar and addresses

With one mail account, the sidebar shows the standard mailboxes and a folder tree. With more than one, it shows unified mailboxes first, then one section for each account.

| Mailbox  | Address         | Content                                         |
| -------- | --------------- | ----------------------------------------------- |
| Inbox    | `/mail/inbox`   | The Inbox of each mail account                  |
| All mail | `/mail/all`     | Each indexed message                            |
| Drafts   | `/mail/drafts`  | Local drafts and server drafts                  |
| Outbox   | `/mail/outbox`  | Queued, sending, uncertain and unfiled messages |
| Sent     | `/mail/sent`    | The sent folders of each mail account           |
| Junk     | `/mail/junk`    | The junk folders of each mail account           |
| Deleted  | `/mail/deleted` | The trash folders of each mail account          |
| Archive  | `/mail/archive` | The archive folders of each mail account        |

Other addresses:

- `/mail/review` lists the messages with tag suggestions that wait for your decision.
- `/mail/<message-id>` opens one message.
- `/mail/folder/<path>` opens one folder.
- `/mail/account/<id>/inbox` opens a mailbox of one mail account. The same form works for `all`, `sent`, `junk`, `deleted`, `archive` and `folder/<path>`.
- `/mail/bundle/<tag-id>/inbox` shows every Inbox message with the accepted tag.

### Special folders

Postroom finds the Drafts, Sent, Junk, Trash and Archive folders of each mail account in this order:

1. The folder that you select in **Special folders**, in the **Edit** form of the mail service.
2. The folder that the server marks with a special-use flag.
3. A root folder with a common name, such as `Spam` or `Sent Items`.

The sidebar includes all matching folders. An action uses one destination in the order above.
If a selected folder no longer exists, choose another in **Special folders**.

### Synchronization

- A listener uses IMAP IDLE on the Inbox of each mail account. It also follows up to three folders that you have open.
- A change on the server queues a sync of that folder.
- A server without IDLE uses scheduled reconciliation. Changing its connection settings checks for IDLE again.
- A full reconciliation of all folders runs each five minutes. It also runs at sign-in and when you select **Sync now**.
- Synchronization opens folders read-only and does not mark messages as read.
- New messages load newest first, with the Inbox before other folders.
- If a folder gets a new UIDVALIDITY value, Postroom loads that folder again.
- Synchronization continues when no browser is open.

The footer shows the listener state, the indexed message count and the semantic index state. **Activity** shows each run and each background job.

![Activity page with index status, recent runs and background jobs](screenshots/activity-dark.png)

### Reading

- The message list has the filters **All**, **Unread**, **Starred** and **Attachments**.
- The paperclip, the **Attachments** filter and the **With attachments** selection count files only. A message whose only attachment is an inline image, such as a signature logo, has no paperclip.
- Postroom marks an open message as read after a delay. The timer runs only in the active, visible browser tab.
- A message that you mark as unread stays unread until you open it again.
- HTML mail shows in a sandboxed frame with remote content blocked. See [Security](security.md#html-mail).
- **Allow once** loads remote content for the open message. **Always allow** saves a grant for the exact sender address.
- A saved grant applies to a recent Inbox delivery with a domain authenticated by your receiving server. The grant follows the message into Archive.
- The blocked content notice shows why a grant cannot load content. Choose **Allow once** for that message.
- In **Settings → Accounts**, choose **Edit** beside a mailbox. Under **Receiving server**, review the server ID and its evidence. Turn on **Check recent filed mail** to get a suggested ID from the local folder history. See [Sender verification](security.md#sender-verification).
- **Show text version** shows the plain text of a message.
- Links in a message open in your browser. An email address link opens a draft in Postroom.
- The inspector shows headers, the HTML source, the MIME structure and an `.eml` download.
- Select **Authentication details** in the reader notice, or **Authentication** in the inspector, for SPF, DKIM and DMARC results.
- The reader shows the From and Reply-To addresses when they differ.
- Select a PDF or image attachment to preview it in a dialog. **Open in new tab** uses the system browser on Android and desktop. Sign in to Postroom in that browser to view the attachment.
- Other attachments download. The preview supports PNG, JPEG, GIF, WebP and AVIF images. SVG files always download.
- Inline images show in the message body and get no attachment button.

### OpenPGP signatures

- Select **Check OpenPGP signature** in the reader or in the inspector’s **Authentication** tab. Postroom reads the original from your mail server.
- The result lists the MIME parts that the signature covers. A signature can cover one attachment while the message text remains unsigned.
- When Postroom has the signing key, it compares the key’s linked addresses with the message’s From address.
- Import an armored public key in **Settings → Mail → OpenPGP public keys**. Choose the receiving mail account and enter the address to link.
- To import a key from mail, select **Review attached key** under an unknown signature. For a separate key attachment, open **Attachments** in the inspector.
- Compare the displayed fingerprint with the signer through a channel you already trust. You can edit linked addresses and remove keys in settings.

See [OpenPGP verification](security.md#openpgp-verification).

### Inbox highlights

The Cards view shows one highlight per message when Postroom finds enough evidence. A collapsed bundle can show the highlight of its newest message.

- Orders can show the merchant, first item and total. Shipments can show the carrier, delivery state and expected date.
- Bills can show the issuer, amount and due date. Events and reservations can show the name, date and place.
- Travel cards can show the route and times. A file card shows indexed attachments and their count.
- A card can show up to three photos from attachments captured during Inbox sync. Select a photo to preview its attachment.
- An event or reservation can show a static map for a place already in the location cache. Select the map to open the event editor.
- **Show maps for event locations** controls the map picture. The card keeps the location text either way.
- Postroom reads sender markup from cached HTML, calendar facts captured during sync, and attachment metadata.
- Older mail may lack cached HTML or calendar parts. The card job uses the local index and skips missing sources.
- A highlight reports what the message claims. A shipment can link to a reviewed carrier page when the parcel number matches and the receiving server's report authenticates the From domain.
- Postroom keeps passcodes and private action links in the reader.

With AI tagging enabled, Postroom can also extract highlights from message text. The Chat tagging model and the separate extraction model both support highlights. See [Search and AI](search-and-ai.md#ai-highlights).

### Files

**Files** lists the attachments of your mail across all mail accounts. Select **Files** in the mail sidebar, below the standard mailboxes. Its address is `/mail/files`; the old address `/files` redirects there and keeps its filters. It uses the attachment names, types and sizes from the local index. It downloads a file only when you preview or download it.

- Each row shows the file name, the message subject, the sender or first recipient, the folder, the date and the size.
- Select the subject to open the message.
- Filter by type: PDFs, images, documents, spreadsheets, archives and other files.
- Filter by folder: Inbox, Sent, Archive, other folders or Deleted. Filter by direction: received or sent. Mail in a Sent folder counts as sent.
- Filter by mail account, by a name or address in From, To or Cc, and by a range of days. Days are UTC days.
- Search by file name or by keyword in the message subject, sender, recipients or body. A message match shows each file that passes the filters.
- Sort by date, name or size. See [keyword search](search-and-ai.md#search) for how message text matches.
- The filters are part of the address, for example `/mail/files?kind=pdf&sort=largest`.

Files never lists the attachments of mail in a Junk folder or with a junk flag. A message that moves out of Junk shows its files again. Files also hides inline images, and mail in Drafts and the Outbox. It shows mail in a Trash folder only with the **Deleted** filter.

### Actions

Actions are read, unread, star, archive, trash, junk, not junk, move and tag. They work on the open message or on a selection.

- After you archive, delete or junk the open message, Postroom opens the message above it in the list. After the top message, the reader closes.
- A notification names the action and offers **Undo**. **Activity** keeps the action history.
- Undo does not overwrite a newer change.
- Postroom has no permanent delete. Trash is a move that you can reverse.
- A move needs the IMAP `MOVE` extension, and `UIDPLUS` or IMAP4rev2. Postroom never uses a broad expunge.
- A move keeps the local message, its address, its tags and its search data.

A move to a different mail account works in this way:

1. Postroom copies the message to the destination folder.
2. Postroom waits for the destination server to confirm the copy.
3. Postroom moves the original to the Trash of the source account.

The original stays in that Trash, so no step deletes mail. **Undo** moves the original back and removes the copy.

### Composing and sending

- The composer writes plain text. It supports To, Cc, Bcc, attachments, replies, reply all and forwards.
- An attachment can be 10 MB. All attachments of one draft can total 20 MB.
- Postroom saves each draft revision locally, then copies it to the Drafts folder of the server.
- If two tabs edit one draft, Postroom rejects the older revision.
- **Send** puts the message in the Outbox for the undo-send delay. You can cancel during this delay.
- After submission starts, you cannot cancel.
- SMTP uses verified TLS on port 465, or required STARTTLS on port 587.
- Postroom files a copy in the Sent folder. A filing failure does not send the message again.
- Bcc recipients are not in the headers of the transmitted message.

### Tags and bundles

A **tag** marks messages. A **bundle** groups messages with the same winning tag and date in the card inbox. The MCP tools call a tag a label.

- Manage tag names, colors, descriptions, priority and grouping in **Settings → Tags & bundles**.
- **Settings → Tags & bundles** lists the tags in priority order, highest first. Drag a row by its handle, or use **Move up** and **Move down**. Each move saves at once.
- **Group in inbox** turns a tag's bundle on or off. A message with no grouped tag shows as its own row.
- If a different window changed the order first, the list reloads and shows a notice. Make the move again.
- Apply or remove tags with the tag button on a message or a selection.
- On a phone, an open message shows its tags as compact chips. Tap them to open the tag sheet: accept or dismiss suggestions, remove tags and add others.
- The message list header has **Filter by tag**, **Needs review** with its count, and the **Cards** and **Classic** switch. The switch shows in the Inbox only. On a narrow list it is one button that switches to the other view.
- **Compose** is the round button in the bottom-right corner of the reader, and of the Drafts and Outbox preview. **Files** has a **Compose** button in its header. On a phone it is the round button in the bottom-right corner of the message list.
- The bar under the top navigation appears when you select messages, with the actions for the selection.
- On a phone the top bar has the menu, the mailbox name, **Mail**, **Calendar**, **Contacts** and search. The list header is one row: the tag filter, **Needs review**, the view button, the message filter (**All**, **Unread**, **Starred** or **Attachments**), **Refresh** and **Select**. Both bars slide away when you scroll down the list and come back when you scroll up. They stay while messages are selected.
- While messages are selected, new mail does not enter the list. A **Show N new messages** button appears above the list instead. The new mail shows when you select it or clear the selection.
- Cards group mail by day in the Europe/Copenhagen time zone. The classic list shows individual messages.
- Drafts, Outbox, the other folders, search results and **Needs review** always use the classic list.
- A message goes in the enabled bundle with the highest priority among its accepted tags. If priorities match, the smaller tag ID wins.
- A winning tag with one message on a day, in the current filter, shows that message as an ordinary row with its tags. It still counts in the day and in **Mark all done**.
- Each bundle appears at the position of its newest matching message. It includes a total, an unread count and a star when any member has a star.
- A busy day can continue on a later page. The repeated day header keeps the counts for the full day.
- Select a bundle header to expand its messages in place. Expansion keeps the messages' read state.
- The bundle menu has **View all with this tag**, which opens the tag filter, and **Archive N…**, which opens the same review as **Mark all done** for the bundle only. In the Android app, a left swipe on the bundle header opens that review too. A swipe never moves a bundle by itself.
- A tag filter shows individual messages with that accepted tag. It includes messages whose winning bundle uses another tag.
- **Mark all done** previews an Inbox day or bundle for Archive. The preview gives counts for eligible mail, starred exclusions and missing Archive folders.
- Confirm to archive the reviewed copies in batches of up to 100. Each mail account uses its own Archive folder.
- New arrivals stay in the Inbox. The action skips messages that changed since review and reports failed or uncertain moves.
- The review dialog shows progress, then the archived, changed, failed and unconfirmed counts. If a run stops, **Continue** archives the rest of the same review.
- **Undo** in the notification applies to confirmed moves. It checks for newer changes before it moves a message back.
- Postroom identifies a message by its Message-ID and content. Tags stay with a message after a move or a new sync.
- With **Mirror tags as IMAP keywords** on, Postroom writes each accepted tag to the server as a keyword, such as `Postroom-Newsletters-2`.
- Turning on mirroring queues the tags you already accepted.
- A tag keeps its keyword when you rename it.
- If a different mail client adds or removes such a keyword, Postroom updates the tag.
- Tag suggestions from AI stay local until you accept them. See [Search and AI](search-and-ai.md#ai-tagging).

### Notifications

Turn on notifications for each browser in **Settings → Notifications**. The Android and desktop apps turn them on by themselves when you open them, unless you turned them off on that device. The settings show the route in use. See [Android](android.md) and [desktop](desktop.md) for native setup.

The **Devices** group in the same settings lists each device that gets your notifications: browsers, Android phones and desktop apps. Each row shows the route, the last alert and the last delivery error. Select **Send test** to test one device. Select **Remove** to stop notifications on a lost or unused device. A removed device gets no alerts until you enable notifications on it again. Test the desktop app from the desktop app itself. To stop notifications on the device in your hand, select **Disable notifications**.

- Web Push uses keys that Postroom creates. Desktop alerts use the signed-in workspace in the tray.
- Only new, unread Inbox mail causes a notification. A first import, an old message or a move does not.
- Postroom indexes new Inbox mail and gives AI tagging and eligible arrival highlights up to 30 seconds to finish. Then it shows the message in lists and counts and sends eligible notifications.
- With no AI tagging work, the message appears as soon as Postroom indexes it. Search and direct message links can show mail during the wait.
- A notification has no sender or preview text unless you turn on **Show sender and message preview**.
- Postroom skips a notification while you use Postroom in a focused tab on that device.
- On an iPhone or iPad, install Postroom on the Home Screen first.
- A production server needs HTTPS for notifications.

### Keyboard shortcuts

| Keys                     | Action                                    |
| ------------------------ | ----------------------------------------- |
| `Ctrl+K`, `Cmd+K` or `/` | Search                                    |
| `j` or `Shift+Down`      | Next message                              |
| `k` or `Shift+Up`        | Previous message                          |
| `Down`, `Up` in the list | Open the next or previous visible message |
| `Escape`                 | Close the open message                    |
| `Delete` or `Backspace`  | Move to Trash                             |
| `!`                      | Move to Junk                              |
| `g` then `i`             | Go to Inbox                               |
| `g` then `a`             | Go to All mail                            |
| `g` then `c`             | Go to Calendar                            |
| `g` then `p`             | Go to Contacts                            |
| `g` then `s`             | Go to Settings                            |
| `?`                      | Show keyboard shortcuts                   |

## Defaults

| Setting                      | Default         | Where                           |
| ---------------------------- | --------------- | ------------------------------- |
| Mark a message as read       | After 3 seconds | **Settings → Mail → Reading**   |
| Mirror tags as IMAP keywords | On              | **Settings → Mail → Reading**   |
| Undo send window             | 5 seconds       | **Settings → Mail → Composing** |
| Signature                    | Empty           | **Settings → Mail → Composing** |
| SMTP port                    | 465, TLS        | **Edit** form of a mail service |
| Full reconciliation          | Each 5 minutes  | Fixed                           |
| Notifications                | Off             | **Settings → Notifications**    |

The Inbox opens in Cards when AI tagging is on and in Classic when it is off. Your saved view choice takes precedence.

## Failure modes

| Symptom                                                                  | Cause and action                                                                                                                                                                              |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An archive, trash or junk action fails                                   | Postroom cannot find that special folder. Select it in **Special folders**.                                                                                                                   |
| `This account has no Trash folder to keep the original in.`              | A move to a different account needs a Trash folder in the source account.                                                                                                                     |
| An action shows `Server result needs reconciliation`                     | The server reply was lost. The next sync shows the real state. Do not repeat the action before it.                                                                                            |
| A sent message shows **uncertain**                                       | The connection failed after the data was sent. Postroom does not send again. Check the Sent folder of the provider.                                                                           |
| A message returns to Drafts after **Send**                               | The server refused the message. Correct the draft, then send again.                                                                                                                           |
| The footer shows **Mail updates reconnecting**                           | The listener lost its connection. The five-minute reconciliation still runs.                                                                                                                  |
| New mail arrives late                                                    | The server has no IDLE support. Postroom finds new mail at each reconciliation.                                                                                                               |
| A tag does not appear in a different mail client                         | Mirroring is off or failed. See **Settings → Tags & bundles** and **Activity**.                                                                                                               |
| `This message is too large to show formatted. Showing the text version.` | The formatted document would be larger than 12 MB. A message that repeats an embedded image many times can cause this. Read the text version, or download the `.eml` file from the inspector. |

## Source

- Synchronization: [`server/lib/mail.ts`](../server/lib/mail.ts) and [`server/lib/live-mail.ts`](../server/lib/live-mail.ts)
- Actions and undo: [`server/lib/mail-actions.ts`](../server/lib/mail-actions.ts)
- Moves between accounts: [`server/lib/mail-transfer.ts`](../server/lib/mail-transfer.ts)
- Drafts: [`server/lib/mail-compose.ts`](../server/lib/mail-compose.ts)
- Outbox and SMTP: [`server/lib/mail-outbox.ts`](../server/lib/mail-outbox.ts) and [`server/lib/mail-smtp.ts`](../server/lib/mail-smtp.ts)
- Special folders: [`shared/mail-folders.ts`](../shared/mail-folders.ts) and [`server/lib/mail-preferences.ts`](../server/lib/mail-preferences.ts)
- Tags and keyword mirroring: [`server/lib/tags.ts`](../server/lib/tags.ts) and [`server/lib/mail-keywords.ts`](../server/lib/mail-keywords.ts)
- Notifications: [`server/lib/mail-arrivals.ts`](../server/lib/mail-arrivals.ts) and [`server/lib/notifications.ts`](../server/lib/notifications.ts)
- Files and previews: [`server/lib/mail-files.ts`](../server/lib/mail-files.ts), [`server/lib/attachment-preview.ts`](../server/lib/attachment-preview.ts) and [`shared/mail-files.ts`](../shared/mail-files.ts)
- Addresses: [`app/utils/workspace-routes.ts`](../app/utils/workspace-routes.ts)
- Shortcuts: [`app/composables/useHotkeys.ts`](../app/composables/useHotkeys.ts)
