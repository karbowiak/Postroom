# Security

This reference describes how Postroom protects credentials, separates users, and limits network access. It also lists the limits an operator must know.

## Contract

### Stored credentials

Postroom stores the passwords for mail, groupware and AI providers in encrypted form.

- The algorithm is AES-256-GCM.
- A **master key** stays outside the database. It comes from `POSTROOM_MASTER_KEY`, or from the file `.data/credentials.key`.
- Each user has a random **data key**. The master key encrypts it.
- The data key of a user encrypts the secrets of that user.
- Each secret is bound to its user and its purpose. A secret copied to a different row does not open.
- A database dump alone does not expose a provider password.

Postroom stores sign-in passwords as argon2id hashes. It stores session tokens, MCP tokens, invite links and reset links as SHA-256 hashes only.

### Encryption key rotation

1. Generate a new key with `openssl rand -hex 32`.
2. Set `POSTROOM_RETIRED_MASTER_KEYS` to the old key, in hex.
3. Set `POSTROOM_MASTER_KEY` to the new key.
4. Restart Postroom. Startup encrypts each data key again with the new key.
5. [Back up](backup.md) the database together with the new key.

If the old key is in `.data/credentials.key`, read it with `xxd -p -c 64 .data/credentials.key`.

### Separation of users

- PostgreSQL row-level security isolates each table that holds user data.
- The app connects with a role that cannot bypass row-level security. Startup stops if the role can.
- Each query runs with the identity of one user, set for that transaction only.
- Administrator pages show counts and storage estimates. They never return the content of a different user.

See [PostgreSQL](database.md#data-and-user-isolation).

### Web requests

- Private API requests need a session. The mail frame uses a one-time ticket. Sign-in, icon and policy report routes allow requests without a session.
- Each API request that changes user data needs an `Origin` header equal to `PUBLIC_URL`.
- `PUBLIC_URL` must be an HTTPS origin. HTTP is permitted on loopback hosts only.
- Postroom sets `X-Content-Type-Options: nosniff` and isolates windows with `Cross-Origin-Opener-Policy: same-origin`. API responses also have `Cross-Origin-Resource-Policy: same-origin`.
- Responses deny framing and limit referrers to the app origin. Only the mail document permits same-origin framing. It sends no referrer.
- The permissions policy allows passkey registration, passkey sign-in and clipboard writes from the app. It disables camera, microphone and location access.
- With an HTTPS `PUBLIC_URL`, Postroom sends `Strict-Transport-Security: max-age=31536000` for the app hostname.
- Signed-in pages have `Cache-Control: private, no-store`. API, OAuth and MCP responses use `no-store`, except for resources with their own cache policy.
- App pages send a `Content-Security-Policy-Report-Only` header. Each response gives Nuxt scripts a new random nonce. The policy permits frames only from the app origin and from `https://www.openstreetmap.org`, for [event location maps](groupware.md#event-location-maps).
- `POST /api/csp-report` logs only the directive and resource category. It discards URLs, script samples and message text.
- Pages tell search engines not to index them.

### Sessions

- The session cookie uses `HttpOnly`, `SameSite=Lax` and `Secure` on HTTPS.
- Sign-in and renewal set a 365-day expiry. The server renews active sessions and rotates their tokens at most once per 24 hours.
- Sign-out revokes the session. A password change or enabling two-step sign-in revokes all other sessions. Disabling a user revokes every session for that user.

See [Users and sign-in](users.md#sessions).

### Desktop app

- The Tauri app verifies the selected server’s manifest without following redirects. Workspace navigation stays on the exact scheme, hostname and port that the user chose.
- The bundled setup page uses a content security policy that permits local scripts, styles, images, and Tauri IPC. It can read and save the selected server address.
- The server controls the workspace page’s content security policy. A runtime Tauri capability permits four commands on the selected server origin and workspace window only.
- These commands check notification permission, show notifications, open web links in the system browser, and update the unread count. Each command also rechecks the workspace origin in Rust.
- The same capability permits the core window commands for the integrated title bar: drag, double-click maximize, minimize, maximize or restore, close, and read the maximized state. On macOS it also permits reading the full-screen state, and on Linux resizing from the window edges. These commands act only on the workspace window itself.
- Notification clicks accept same-origin mail and calendar paths. The selected server has no Tauri permissions for file access, process execution or changing the server address.
- Desktop alert claims require the account’s signed-in session and device ID. One request claims each alert for that installation. An interrupted response after the claim can lose the alert.
- The desktop updater uses a separate bundled confirmation window. User confirmation starts the install. Tauri verifies the update signature and its signed version against the bundled public key.

### Rate limits

Postroom counts each request from one network address in a 15-minute window.

| Action                           | Limit             |
| -------------------------------- | ----------------- |
| Password sign-in                 | 10                |
| Two-step code                    | 20                |
| Sign-up                          | 10                |
| Passkey sign-in                  | 30                |
| Content security policy reports  | 60 in one minute  |
| Password reset and invite lookup | 30 each           |
| Password, email or token change  | 10 each           |
| OAuth client registration        | 30 in one hour    |
| OAuth token requests             | 100 in one minute |

Successful requests count toward the limit. There is no lockout of a single user.

### Outbound servers

Users enter server addresses for mail, calendars and contacts. Postroom restricts where those connections can go.

- A public server needs no configuration.
- A private or internal server must be in the operator allowlist `POSTROOM_PRIVATE_SERVERS`.
- Postroom rejects `localhost`, names that end in `.local`, `.internal`, `.lan` or `.home`, and private IP addresses.
- Postroom checks each resolved address when the socket connects. A changed DNS answer cannot redirect the connection.
- IMAP, SMTP and DAV require a verified certificate and TLS 1.2 or later.
- A public DAV server must use HTTPS. DAV requests do not follow a redirect to a different host.
- The place lookup for event maps goes to the fixed host `nominatim.openstreetmap.org`. It sends the location text only and does not follow a redirect. The **Show maps for event locations** setting turns it off.

### HTML mail

- Postroom shows HTML mail in a sandboxed frame with no access to the app.
- The server removes scripts and unsafe markup before the browser receives the message.
- The reader loads the approved document from `GET /api/mail/<id>/frame` with a one-time ticket. It expires after 60 seconds and belongs to the current user, session and message. Only the server process that issued it can redeem it.
- The response header enforces the sandbox even when someone opens the document in its own tab.
- A content security policy permits only one fixed Postroom script. That script handles keyboard shortcuts, text contrast, and link activation.
- Only a trusted click can ask the workspace to open a link. The workspace checks the frame window, its opaque origin, the current render token, and the URL scheme.
- If a message navigates its own frame, Postroom removes the frame and shows the text version.
- Remote images, styles and fonts stay blocked until you select **Allow once** or **Always allow**. After that, the frame loads them over HTTPS only.
- **Always allow** applies to one exact sender address on recent deliveries with a domain authenticated by your receiving server. See [Sender verification](#sender-verification).
- Remove a grant in **Settings → Mail → External content**, or with **Block sender**.
- After you allow remote content, the remote host can see your IP address.
- The tooltip of a link shows its real destination. For an internationalized domain name, it shows the Unicode form and the punycode form.
- A formatted message can be 12 MB at most. Postroom shows a larger one as text.
- Inline images can have 20 million pixels at most.

### Inbox card images

- Postroom makes thumbnails from non-inline attachment bytes available during ordinary Inbox sync. The generated images omit original metadata.
- The list and the thumbnail route use the local database. They preserve read flags and make zero requests to message senders or mail servers.
- Map pictures use places already in your event geocode cache. Inbox cards send zero location lookups to the geocoder.
- To fill gaps in the tile cache for a visible card, the server sends tile coordinates, its user agent and the Postroom instance origin to `tile.openstreetmap.org`.
- Postroom caches the tiles and the map. The browser requests the picture from Postroom. See the [OpenStreetMap tile policy](https://operations.osmfoundation.org/policies/tiles/).

### Attachments

- `GET /api/mail/<id>/attachments/<index>` sends an attachment as `application/octet-stream` with `Content-Disposition: attachment`.
- With `?preview=1`, the route sends `Content-Disposition: inline` only for a PDF or a PNG, JPEG, GIF, WebP or AVIF image. Postroom checks the first bytes of the file, not the type that the sender declared. Other files get `415`.
- A PDF preview permits framing by the app origin only, with `frame-ancestors 'self'` and `X-Frame-Options: SAMEORIGIN`. The frame has no sandbox, because browsers do not run their PDF viewer in a sandbox.
- An image preview has `Content-Security-Policy: default-src 'none'; sandbox; frame-ancestors 'none'`.
- All attachment responses keep `X-Content-Type-Options: nosniff`.

### Sender verification

Anyone can write any address in the From header. A saved grant requires a recent Inbox delivery with a domain authenticated by your receiving server.

- Postroom records the server ID from the topmost `Authentication-Results` field for each new Inbox delivery it observes. It keeps an observation when you file the message.
- The mail account's sample includes up to 40 distinct messages observed in the last 30 days, with up to eight per From domain.
- At least 75% of messages and 75% of From domains must name the same server ID, with at least five supporting domains. Each domain's newest message supplies its vote. Messages without a report count toward the total.
- Postroom rechecks the ID when it records a new observation or the saved check expires. The check lasts one day at most.
- In the mailbox's **Receiving server** settings, you can check recent Archive and other folders for a suggested ID. Folder history can include imports or copies and serves as a suggestion.
- Confirm a server ID if your receiving server adds it at the receiving boundary and removes incoming reports that claim that ID. A confirmation expires after 30 days.
- New conflicting reports can suspend automatic grants. A mailbox server or login change clears the reporter and its observations.
- A DMARC (Domain-based Message Authentication, Reporting and Conformance) pass for the From domain can qualify the message. A DKIM (DomainKeys Identified Mail) pass can qualify when the signing domain exactly matches the From domain.
- SPF (Sender Policy Framework) checks the SMTP sender. Its result alone cannot qualify the message for a saved grant.
- Select **Authentication details** to inspect the topmost report and see why a grant stayed blocked. **Allow once** remains available for an individual message.

### OpenPGP verification

- Postroom checks detached PGP/MIME signatures over the original MIME entity. It uses a read-only IMAP fetch and preserves read flags.
- A successful check shows that the holder of the private key signed the listed parts. The outer From and Subject fields are outside that signature.
- A linked address is a binding you chose for the receiving mail account. Compare the full fingerprint independently to establish who controls the key.
- Postroom stores public keys and mailbox bindings under the receiving mail account, with row-level security for each Postroom user.
- Opening mail makes no OpenPGP discovery requests. Verification uses imported keys and can offer an attached key for you to review.
- An OpenPGP signature grants no remote-content permission and no authority to run AI or MCP actions.
- Verification accepts originals up to 8 MiB, with up to 128 MIME parts and eight signature packets. Each mail account can hold 64 public keys.
- This feature supports received PGP/MIME signatures. Private keys, decryption, inline signatures and S/MIME are outside its scope.

### AI providers

- A model endpoint must be in an operator allowlist. See [Configuration](configuration.md#ai-endpoints).
- A remote endpoint must use HTTPS.
- Postroom sends message text to the models that you select. It does not send attachments.
- Semantic search sends the text of each indexed message to the embedding model.
- AI tagging does not process junk mail. Junk mail gets no search chunks and no vectors.
- With local Ollama, Postroom rejects cloud and remote models.

### MCP access

- An MCP client needs its own credential. A browser session does not work for MCP.
- Each credential has a list of scopes. The server checks the scope on each tool call.
- Users can revoke an OAuth grant or their personal token in **Settings → MCP access**. Revoking a grant ends access for both OAuth tokens.
- The Audit log records OAuth grant and personal token revocations. Disabling a user revokes all of the user's credentials.
- Mail, calendar and contact content is untrusted data. It cannot authorize an action.

See [MCP tools and permissions](mcp.md).

## Defaults

| Item                        | Default                                         |
| --------------------------- | ----------------------------------------------- |
| Master key                  | Generated in `.data/credentials.key`, mode 0600 |
| Private server allowlist    | Empty                                           |
| Remote content in HTML mail | Blocked                                         |
| Notification previews       | Off                                             |
| Sign-up                     | Invite only                                     |
| `TRUST_PROXY`               | `false`                                         |

## Failure modes

- **The master key is lost.** Provider passwords and two-step secrets are unreadable. Password and passkey sign-in still work. Users must enter provider passwords again.
- **The key file is missing at startup.** Postroom creates a new key. Old data stays unreadable until you restore the old key.
- **`TRUST_PROXY` is `false` behind a proxy.** All users share one rate limit.
- **`TRUST_PROXY` is `true` without a trusted proxy.** A client can send a false `X-Forwarded-For` header to avoid rate limits.
- **An allowlist entry has a port.** Use a hostname or IP address only. A port in an entry makes each server check fail.

## Known limits

- The app policy reports violations during rollout. Browsers enforce the separate mail document policy.
- An administrator can create a password reset link for any user. The link gives its holder that user's access.
- Passkeys do not require user verification. A security key without a PIN is one factor.
- A password change keeps MCP credentials and push subscriptions active.
- Running more than one app replica is not verified. IMAP listeners and workers need review first.
- Postroom relies on the receiving server to remove incoming reports that claim its ID. IMAP alone cannot establish whether another mail client uploaded a message directly into the Inbox.

## Source

- Encryption: [`server/lib/secret-box.ts`](../server/lib/secret-box.ts)
- Page policy: [`server/plugins/csp.ts`](../server/plugins/csp.ts)
- Request checks: [`server/middleware/security.ts`](../server/middleware/security.ts) and [`server/lib/auth.ts`](../server/lib/auth.ts)
- Outbound servers: [`server/lib/outbound-servers.ts`](../server/lib/outbound-servers.ts)
- HTML mail: [`server/lib/mail-render/`](../server/lib/mail-render)
- AI endpoints: [`server/lib/ai-provider.ts`](../server/lib/ai-provider.ts)
- Row-level security: [`server/database/postgres/`](../server/database/postgres)
