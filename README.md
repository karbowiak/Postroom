# Postroom

Postroom is a self-hosted workspace for mail, calendars and contacts, with a Model Context Protocol (MCP) endpoint for AI assistants. The Rust server in `backend/` serves the API, MCP and the web app. The Native Shell apps in `frontend/` run in a browser and on macOS, Windows, Linux and Android.

## Run the server

Run the container image with a volume for the data directory. Set `POSTROOM_PUBLIC_URL` to the address that browsers and apps use.

```sh
docker run -d --name postroom -p 3210:3210 -v postroom-data:/data \
  -e POSTROOM_PUBLIC_URL=http://localhost:3210 ghcr.io/karbowiak/postroom:latest
```

Open the public URL and register. The first account becomes the administrator. Then connect a mailbox in Settings → Accounts.

Behind a reverse proxy, set `POSTROOM_PUBLIC_URL` to the external HTTPS origin. [Deployment and updates](docs/deployment.md)

## Install the apps

Download the apps from the [releases](https://github.com/karbowiak/Postroom/releases). Sign in with the server's public URL, your email and your password.

| Platform | Files |
| --- | --- |
| Android | `.apk` |
| macOS | `.dmg` or `.zip` (Apple silicon and Intel) |
| Windows | `-setup.exe` or `.zip` |
| Linux | `.deb`, `.rpm`, `.AppImage`, `.flatpak` or `.tar.gz` |

## Develop

With Rust, Cargo and Make installed, run the server from the project root. The default data directory is `backend/data/`.

```sh
make cli
make serve
```

`make cli` lists the commands. `make serve` starts HTTP, the queue worker and the scheduler. Browse and try the API in Scalar at `http://127.0.0.1:3210/docs`.

With [Native Shell](https://nsh.dev) installed, run the app from `frontend/`. `App.tsx` runs on sample data. `ApiApp.tsx` connects to a server.

```sh
nsh run --target macos
nsh run ApiApp.tsx --target macos
```

## Documentation

- Server entry points, configuration, database layout and checks. [Backend development](docs/development.md) · [Backend acceptance coverage](backend/tests/RUST-COVERAGE.md)
- Container, releases and app updates. [Deployment and updates](docs/deployment.md)
- Frontend layout, state pattern and checked Native Shell capabilities. [Frontend notes](frontend/NOTES.md)
- House style for contributors. [Documentation style](docs/STYLE.md)
