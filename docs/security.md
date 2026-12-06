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

- Each `/api/` request needs a session, except the sign-in steps.
- Each state-changing `/api/` request needs an `Origin` header equal to `PUBLIC_URL`.
- `PUBLIC_URL` must be an HTTPS origin. HTTP is permitted on loopback hosts only.
- Each response has `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY` and `Referrer-Policy: same-origin`.
- API, OAuth and MCP responses have `Cache-Control: no-store`.
- Pages tell search engines not to index them.

### Rate limits

Postroom counts each request from one network address in a 15-minute window.

| Action                           | Limit             |
| -------------------------------- | ----------------- |
| Password or mailbox sign-in      | 10                |
| Two-step code                    | 20                |
| Sign-up                          | 10                |
| Passkey sign-in                  | 30                |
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

### HTML mail

- Postroom shows HTML mail in a sandboxed frame with no access to the app.
- The server removes scripts and unsafe markup before the browser receives the message.
- A content security policy permits only one fixed Postroom script. That script handles keyboard shortcuts and text contrast.
- If a message navigates its own frame, Postroom removes the frame and shows the text version.
- Remote images, styles and fonts stay blocked until you select **Allow once** or **Always allow**. After that, the frame loads them over HTTPS only.
- **Always allow** applies to one exact sender address, and only to mail from a verified sender. See [Sender verification](#sender-verification).
- Remove a grant in **Settings → Privacy**, or with **Block sender**.
- After you allow remote content, the remote host can see your IP address.
- The tooltip of a link shows its real destination. For an internationalized domain name, it shows the Unicode form and the punycode form.
- A formatted message can be 12 MB at most. Postroom shows a larger one as text.
- Inline images can have 20 million pixels at most.

### Sender verification

Anyone can write any address in the From header. A saved grant therefore loads remote content only when the receiving mail server verified the sender.

- On each open, Postroom checks the topmost `Authentication-Results` headers of up to 40 recent incoming Inbox messages from that mail account.
- At least 75% of messages and 75% of sender domains must name the same server ID, with at least five supporting domains. Each domain's newest message supplies its vote.
- Postroom uses the open message's topmost report only when its server ID matches.
- A DMARC (Domain-based Message Authentication, Reporting and Conformance) pass verifies the sender.
- A DKIM (DomainKeys Identified Mail) pass verifies the sender when the signing domain is aligned with the From domain.
- Two domains are aligned when they are equal, or when one is a subdomain of the other.
- This rule approximates DMARC organizational-domain alignment without a public suffix list. Two sibling subdomains, such as `mail.example.com` and `news.example.com`, do not align.
- An SPF (Sender Policy Framework) pass alone does not verify the sender. SPF checks the envelope sender, not the From address.
- For an unverified sender, remote content stays blocked. The consent banner tells you why, and **Allow once** stays available.
- The inspector shows the same verdict, as the report of the receiving server.

### AI providers

- A model endpoint must be in an operator allowlist. See [Configuration](configuration.md#ai-endpoints).
- A remote endpoint must use HTTPS.
- Postroom sends message text to the models that you select. It does not send attachments.
- Semantic search sends the text of each indexed message to the embedding model.
- AI tagging does not process junk mail.
- With local Ollama, Postroom rejects cloud and remote models.

### MCP access

- An MCP client needs its own credential. A browser session does not work for MCP.
- Each credential has a list of scopes. The server checks the scope on each tool call.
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

- Postroom does not set `Content-Security-Policy` or `Strict-Transport-Security` on app pages. Set these headers in your reverse proxy.
- An administrator can create a password reset link for any user. The link gives its holder that user's access.
- Passkeys do not require user verification. A security key without a PIN is one factor.
- The interface cannot list or revoke OAuth grants. A user can replace the personal token. Disabling a user revokes all of its credentials.
- A password change keeps MCP credentials and push subscriptions active.
- Running more than one app replica is not verified. IMAP listeners and workers need review first.
- Once Postroom learns a server ID, it relies on the receiving server to remove incoming reports that claim that ID.

## Source

- Encryption: [`server/lib/secret-box.ts`](../server/lib/secret-box.ts) and [`server/lib/secret-upgrade.ts`](../server/lib/secret-upgrade.ts)
- Request checks: [`server/middleware/security.ts`](../server/middleware/security.ts) and [`server/lib/auth.ts`](../server/lib/auth.ts)
- Outbound servers: [`server/lib/outbound-servers.ts`](../server/lib/outbound-servers.ts)
- HTML mail: [`server/lib/mail-render/`](../server/lib/mail-render)
- AI endpoints: [`server/lib/ai-provider.ts`](../server/lib/ai-provider.ts)
- Row-level security: [`server/database/postgres/`](../server/database/postgres)
