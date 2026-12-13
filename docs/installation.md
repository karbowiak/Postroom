# Run a Postroom server

This procedure starts a Postroom server in a container and connects your first accounts. At the end, the web app and the apps can sign in to it.

## Prerequisites

- A host with Docker, for `linux/amd64` or `linux/arm64`.
- An HTTPS address for the server, such as `https://mail.example.com`, with a reverse proxy such as Caddy or nginx. To try Postroom on one computer, use `http://localhost:3210` instead.
- The IMAP and SMTP login of a mail account. Optionally, a CalDAV and CardDAV login for calendars and contacts.

## Procedure

1. Point the reverse proxy at port 3210 on the host.
2. Let the proxy pass WebSocket upgrades on `/live`.
3. Start the container with a volume for the data directory:

   ```sh
   docker run -d --name postroom --restart unless-stopped -p 3210:3210 \
     -v postroom-data:/data -e POSTROOM_PUBLIC_URL=https://mail.example.com \
     ghcr.io/karbowiak/postroom:latest
   ```

   If a proxy on the host sets the forwarded client address, add `-e POSTROOM_TRUST_PROXY=true`. For a proxy in another container or a cluster, add `-e POSTROOM_TRUSTED_PROXIES=` with its network instead, such as `172.17.0.0/16`.

4. Read the setup code in the server's log: `docker logs postroom`. The line starts with `setup`.
5. Open `POSTROOM_PUBLIC_URL` in a browser.
6. Register with the setup code. The first account becomes the administrator.
7. Open Settings → Accounts.
8. Add your mail account. Presets fill in iCloud, Fastmail, Gmail and Yahoo.
9. If you use calendars and contacts, add their account. Nextcloud has a preset.
10. Invite other users, or open sign-up, in Settings → Users.

Until someone registers, only a visitor with the setup code can become the administrator, so a server that is reachable before you register stays yours. To choose the code yourself, set `POSTROOM_SETUP_CODE`. To create the administrator without the web app, run `docker exec -it postroom postroom-server user:create-admin you@example.com`.

The image serves the API, the Model Context Protocol (MCP) endpoint and the web app on port 3210. The volume holds the databases, `master.key` and stored credentials. [Server configuration](configuration.md) lists every setting.

To run the server without Docker, build it with `cargo build --release` in `backend/`. Package the web app with `nsh package --target web ApiApp.tsx` in `frontend/`. Then run `postroom-server serve --all --web <output directory>`.

## Verification

1. Open `POSTROOM_PUBLIC_URL/health`. It answers `ok`.
2. Open the Inbox. Mail appears after the first sync.
3. Check the status bar at the bottom of the window. It says **Mail live**.

## Recovery

| Symptom | Action |
| --- | --- |
| Sign-in fails with a message about `POSTROOM_PUBLIC_URL` | Set `POSTROOM_PUBLIC_URL` to the exact address in the browser's address bar, and start a new container. |
| The Inbox stays empty | Check the account in Settings → Accounts for its sync error. Check the IMAP host, its TLS mode and the password. |
| Live updates stop behind the proxy | Let the proxy pass WebSocket upgrades on `/live`. |
| The container stops at start | Read the error in `docker logs postroom`. |

Removing the volume deletes all Postroom data. To start again with no data, run `docker rm -f postroom && docker volume rm postroom-data`, then step 3.
