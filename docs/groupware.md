# Calendar and contacts

This reference describes how Postroom synchronizes and changes calendars and address books. To connect a provider, see [Connect your accounts](accounts.md).

![Month view with two calendar accounts and the list of coming events](screenshots/calendar-light.png)

## Contract

### Service types

| Service   | Protocol                                  | Supplies                                          |
| --------- | ----------------------------------------- | ------------------------------------------------- |
| Nextcloud | CalDAV and CardDAV with one login         | Calendars and contacts, plus Nextcloud extensions |
| Calendars | Calendaring Extensions to WebDAV (CalDAV) | Calendars                                         |
| Contacts  | vCard Extensions to WebDAV (CardDAV)      | Address books                                     |

- The service type cannot change after you connect it.
- **Calendar** appears in the navigation when a service supplies calendars.
- **Contacts** appears in the navigation when a service supplies address books.
- A user with mail only sees neither view.

### Synchronization

- Postroom copies each calendar object and each contact to PostgreSQL. Views read this copy.
- Each groupware service syncs on its own interval, or on the default interval.
- Synchronization runs in the background when no browser is open.
- The refresh button on a service row starts a sync immediately.
- Postroom removes a local object only after the server confirms that the object is gone.
- If you change the server or the username of a service, Postroom replaces its local calendars and contacts.

Sync interval choices are 1, 5, 15 or 30 minutes, 1 hour, 6 hours, 1 day, or **Manual refresh only**.

### Calendar

- The views are **Day**, **Week** and **Month**.
- You can create, edit, duplicate and delete events on a calendar that permits writes.
- Postroom expands repeating events, with their exceptions and cancelled dates.
- Postroom keeps the time zone definitions of an event. It also keeps all-day dates and floating times.
- The end of an event is exclusive.
- `/calendar/<id>` opens one event.

To move an event to a different calendar, use one of these methods:

- Drag the event to a calendar in the sidebar.
- Open the context menu of the event, then select **Move to**.
- Change the calendar in the event dialog.

A move of a repeating event moves the full series.

### Contacts

![Contact page with phone numbers, addresses and dates](screenshots/contacts-light.png)

- The list shows all address books, or one address book.
- A contact page shows each field of the vCard that Postroom can parse.
- You can create, edit and delete contacts in an address book that permits writes.
- Postroom keeps vCard properties that the editor does not show.
- A contact photo is stored in the vCard. Postroom does not download a photo from a remote URL.
- `/contacts/<id>` opens one contact.

To move a contact, drag it to an address book, use **Move to**, or change **Address book** in the contact dialog.

### Moves between accounts

A move in one account uses a server-side move. A move to a different account works in this way:

1. Postroom creates the item in the destination.
2. Postroom reads the item back from the destination server.
3. Postroom deletes the original.

This move has no undo. The delete in step 3 is permanent on most servers.

### Default calendar and address book

**Settings → Accounts → Defaults & synchronization** stores a default calendar, a default address book and a default sync interval.

- A new item in the web interface starts in the book or writable calendar you are browsing. When several collections are visible, the dialog uses the default, then the first available destination.
- An MCP tool that creates an item without a destination uses the default.
- If no default is set, the MCP client must give a destination.
- An edit never moves an item to the default.
- Postroom stores each default by collection URL. A new index keeps the default.

### Nextcloud extensions

These features need a Nextcloud service and server support:

- The calendar trash, with restore.
- Calendar and address book sharing.
- Calendar publishing.
- Access control changes.

These features are available through [MCP tools](mcp.md) only. The web interface has no page for them.

## Defaults

| Setting                    | Default          |
| -------------------------- | ---------------- |
| Default sync interval      | Each 5 minutes   |
| Sync interval of a service | Default interval |
| Default calendar           | None             |
| Default address book       | None             |
| Calendar view              | Month            |

## Failure modes

| Message or symptom                                                                            | Cause and action                                                                |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `DAV discovery redirected to a different host.`                                               | The provider redirects discovery. Enter its direct DAV URL.                     |
| `Public groupware servers require HTTPS.`                                                     | The server URL uses HTTP. Use HTTPS.                                            |
| `The copy exists in the destination, but the original could not be removed. Delete it there.` | A move between accounts copied the item but could not delete the original.      |
| A run shows **Partial** in **Activity**                                                       | One calendar or address book failed. The others completed. Read the run detail. |
| A calendar is not in the **Move to** list                                                     | The calendar is read-only. Shared and generated calendars are often read-only.  |
| An edit fails after a change in a different client                                            | The item changed on the server. Open it again, then repeat the edit.            |

## Known limits

- Postroom shows tasks and journals through MCP tools only.
- A calendar query covers 366 days at most.

## Source

- Service types and intervals: [`shared/groupware.ts`](../shared/groupware.ts)
- Accounts and sync timing: [`server/lib/groupware-accounts.ts`](../server/lib/groupware-accounts.ts)
- DAV requests and moves: [`server/lib/dav-transport.ts`](../server/lib/dav-transport.ts) and [`server/lib/dav-transfer.ts`](../server/lib/dav-transfer.ts)
- Calendar writes: [`server/lib/calendar-write.ts`](../server/lib/calendar-write.ts)
- Repeating events: [`server/lib/calendar-expansion.ts`](../server/lib/calendar-expansion.ts)
- Contact writes: [`server/lib/contacts-write.ts`](../server/lib/contacts-write.ts)
- Defaults: [`server/lib/groupware-preferences.ts`](../server/lib/groupware-preferences.ts)
