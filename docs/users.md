# Users and sign-in

This reference describes Postroom users, the ways to sign in, and what an administrator can do. It applies to browsers and the desktop and Android apps. For MCP credentials, see [MCP tools and permissions](mcp.md).

## Contract

### Users and roles

- A **user** is one person with a Postroom sign-in. Each user has separate mail, calendars, contacts, tags and settings.
- A user has one role: **Administrator** or **Member**.
- On a new installation, the first user becomes an administrator.
- Each later user needs an invite link, unless an administrator turns on **Open sign-up**.
- No environment variable creates a user.

### Sign-in methods

| Method            | Where to set it                            | Rules                                                               |
| ----------------- | ------------------------------------------ | ------------------------------------------------------------------- |
| Password          | **Settings → Security → Password**         | 10 to 256 characters. Stored as an argon2id hash.                   |
| Authenticator app | **Settings → Security → Two-step sign-in** | Time-based one-time password (TOTP): 6 digits, 30 seconds.          |
| Recovery code     | Shown when you turn on two-step sign-in    | 10 codes. Each code works one time.                                 |
| Passkey           | **Settings → Security → Passkeys**         | Replaces the password and the two-step code. No limit on the count. |

- Use a Postroom password to sign in. Add mailbox credentials in **Settings → Accounts** after sign-in.
- A password change needs the current password. It signs out all other devices.
- Two-step sign-in asks for a code after the password. A recovery code works in the same field.
- Turning on two-step sign-in signs out all other devices.
- A sign-in code challenge lasts 5 minutes and allows 5 attempts.
- To turn off two-step sign-in, enter your password or a current code.
- A passkey signs you in without an email address. Select **Sign in with a passkey**.
- Postroom has no self-service password reset. An administrator creates a reset link.

### Sessions

| Property             | Value                                                 |
| -------------------- | ----------------------------------------------------- |
| Session lifetime     | 365 days from sign-in or the most recent renewal      |
| Renewal and rotation | On use, at most once per 24 hours                     |
| Token overlap        | The previous token works for 60 seconds after renewal |
| Cookie               | `HttpOnly`, `SameSite=Lax`, and `Secure` on HTTPS     |

- Postroom keeps you signed in on browsers and the desktop and Android apps.
- Current sessions with rotating tokens get the 365-day lifetime at their next renewal. Older sessions without token rotation keep their original expiry.
- **Settings → Security → Signed-in browsers** shows the device, last activity and expiry for each session.
- **Sign out** on a row ends that session. **Sign out everywhere else** ends all other sessions.
- Sign-out removes the push subscription of that browser.
- Sign-out does not revoke MCP credentials.

### Invites and sign-up

Administrators create invites in **Settings → Users → Invites**.

- An invite is a link. Postroom shows it one time and does not send email.
- An invite works one time. It is valid for 1, 7 or 30 days.
- An invite sets the role of the new user.
- An optional email address locks the invite to that address.
- **Revoke** cancels an invite that nobody used.
- **Open sign-up** lets anyone who can reach the server create a Member user.

### Administration

**Settings → Users**, **Audit log** and **System** are visible to administrators only.

| An administrator can                                | An administrator cannot                                  |
| --------------------------------------------------- | -------------------------------------------------------- |
| Change the role of a user                           | Read the mail, calendars or contacts of a different user |
| Disable or enable a user                            | Disable or delete their own user                         |
| Delete a user and all data Postroom stored for it   | Remove the last active administrator                     |
| Create a password reset link                        | See a password, token or provider credential             |
| Create and revoke invites, and change sign-up       |                                                          |
| See user counts and estimated storage for each user |                                                          |

- A reset link works one time, for 24 hours. The administrator sends it to the user.
- A used reset link sets a new password and signs the user out everywhere. Passkeys stay.
- An administrator can also turn off two-step sign-in in the reset link.
- A reset link gives its holder full access to that user. The audit log records each link.
- Disabling a user ends its sessions and revokes its MCP credentials and push subscriptions.
- Deleting a user does not change anything on mail or groupware servers.

### Audit log

**Settings → Audit log** shows these events, newest first:

- Role change, disable, enable and delete of a user.
- Creation of a password reset link, and its use.
- Creation and revocation of an invite.
- A change of the sign-up setting.
- A change of a sign-in email.

The audit log does not record sign-ins, password changes, or changes to two-step sign-in and passkeys.

### Settings pages

| Group                     | Page                | Path                    | Administrators only |
| ------------------------- | ------------------- | ----------------------- | ------------------- |
| You                       | Profile             | `/settings/profile`     | No                  |
| You                       | Appearance          | `/settings/appearance`  | No                  |
| You                       | Security            | `/settings/security`    | No                  |
| Mail, calendar & contacts | Accounts            | `/settings/accounts`    | No                  |
| Mail, calendar & contacts | Mail                | `/settings/mail`        | No                  |
| Mail, calendar & contacts | Calendar & contacts | `/settings/calendar`    | No                  |
| Mail, calendar & contacts | Tags & bundles      | `/settings/tags`        | No                  |
| AI & assistants           | AI provider         | `/settings/ai-provider` | No                  |
| AI & assistants           | AI tagging          | `/settings/ai`          | No                  |
| AI & assistants           | Semantic search     | `/settings/search`      | No                  |
| AI & assistants           | MCP access          | `/settings/mcp`         | No                  |
| Administration            | Users               | `/settings/users`       | Yes                 |
| Administration            | Audit log           | `/settings/audit`       | Yes                 |
| Administration            | System              | `/settings/system`      | Yes                 |
|                           | About               | `/settings/about`       | No                  |

Older paths redirect to the page that holds the content:

| Older path                                     | Opens               |
| ---------------------------------------------- | ------------------- |
| `/settings/sessions`                           | Security            |
| `/settings/notifications`, `/settings/privacy` | Mail                |
| `/settings/groupware`, `/settings/contacts`    | Calendar & contacts |
| `/settings/connections`                        | Accounts            |
| `/settings/tokens`                             | MCP access          |
| `/settings/account`                            | Profile             |
| `/settings/general`                            | System              |
| `/settings/admin`                              | Users               |

### Saving

Simple preferences save when you change them: a switch, a choice or a list at once, a text field after a pause or when you leave it. The group title shows **Saving…**, then **Saved**. If a save fails, the control returns to the saved value and the title shows the error and **Retry**. A field with an invalid value shows the error next to it and does not save.

These keep an explicit button: the sign-in email, the password, two-step sign-in, passkeys, sessions, account and server forms, the AI provider, the AI tagging model, semantic search, tags, the personal token, users and invites.

## Defaults

| Setting                      | Default     |
| ---------------------------- | ----------- |
| Sign-up                      | Invite only |
| Invite validity              | 7 days      |
| Invite role                  | Member      |
| Password reset link validity | 24 hours    |
| Two-step sign-in             | Off         |

## Failure modes

| Message                                                   | Cause                                                          |
| --------------------------------------------------------- | -------------------------------------------------------------- |
| `Too many attempts. Try again later.`                     | More than 10 sign-in requests from one address in 15 minutes.  |
| `This account is disabled. Ask an administrator.`         | An administrator disabled the user.                            |
| `This invite link is no longer valid. Ask for a new one.` | The invite was used, revoked or expired.                       |
| `This invite is for a different email address.`           | The invite is locked to a different address.                   |
| `Sign-up is by invitation only.`                          | Open sign-up is off and the request has no invite.             |
| `This sign-in expired. Enter your password again.`        | The two-step challenge passed its 5-minute or 5-attempt limit. |
| `Keep at least one active administrator.`                 | The change removes the last active administrator.              |

Rate limits count each request from one network address. Behind a reverse proxy, set `TRUST_PROXY=true`. If you do not, all users share one limit.

## Source

- Users, invites and roles: [`server/lib/users.ts`](../server/lib/users.ts)
- Sessions: [`server/lib/browser-sessions.ts`](../server/lib/browser-sessions.ts)
- Two-step sign-in: [`server/lib/totp.ts`](../server/lib/totp.ts)
- Passkeys: [`server/lib/passkeys.ts`](../server/lib/passkeys.ts)
- Password reset links: [`server/lib/password-resets.ts`](../server/lib/password-resets.ts)
- Audit events: [`server/lib/audit.ts`](../server/lib/audit.ts)
- Settings pages: [`app/utils/settings-sections.ts`](../app/utils/settings-sections.ts)
- End-to-end check: [`scripts/verify-first-run.ts`](../scripts/verify-first-run.ts)
