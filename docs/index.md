# Postroom documentation

This index lists each Postroom document and shows the main views of the product. Postroom is a self-hosted workspace for mail, calendars and contacts, with a Model Context Protocol (MCP) interface for AI clients.

New to Postroom? Start with [Run Postroom locally](install.md), then [Connect your accounts](accounts.md).

## Tour

All screenshots use fictional data. See [Synthetic demo and screenshots](demo.md).

### Mail

One inbox for all your mail accounts, with a reader, tags and bundles. Details: [Mail](mail.md).

![Inbox with a unified sidebar, the message list and an open message](screenshots/mail-dark.png)

### Calendar

Day, week and month views across all your calendar accounts. Details: [Calendar and contacts](groupware.md).

![Month view with calendars from two accounts](screenshots/calendar-light.png)

### Contacts

Each contact with all its fields, from all your address books. Details: [Calendar and contacts](groupware.md#contacts).

![Contact page with phone numbers, addresses and dates](screenshots/contacts-light.png)

### Search

One search for mail, contacts and events, by keyword or by meaning. Details: [Search and AI](search-and-ai.md).

![Search dialog with mail and event results](screenshots/search-light.png)

### Accounts

Mail, calendar and contacts providers on one page. Details: [Connect your accounts](accounts.md).

![Accounts page with mail and groupware accounts](screenshots/accounts-light.png)

### MCP

An authenticated endpoint that lets an AI client work with your data. Details: [Connect an MCP client](mcp-connect.md).

![MCP page with the endpoint and the tool list](screenshots/mcp-dark.png)

### Activity

Each sync run and each background job, as it happens. Details: [Architecture](architecture.md#background-work).

![Activity page with index status, recent runs and background jobs](screenshots/activity-dark.png)

### Phone

The same workspace on a small screen.

<img src="screenshots/phone-mail-dark.png" alt="Inbox on a phone" width="300">

## Set up

| Document                                  | Type      | Use it to                                              |
| ----------------------------------------- | --------- | ------------------------------------------------------ |
| [Run Postroom locally](install.md)        | Procedure | Start a development server from a checkout             |
| [Deploy with Docker Compose](deploy.md)   | Procedure | Run the production image with PostgreSQL               |
| [Install Postroom on Android](android.md) | Procedure | Install the APK and set up Inbox notifications         |
| [Install Postroom on desktop](desktop.md) | Procedure | Install the desktop app and receive tray notifications |
| [Connect your accounts](accounts.md)      | Procedure | Add mail, calendar and contacts providers              |
| [Connect an MCP client](mcp-connect.md)   | Procedure | Give an AI client access with a token or OAuth         |
| [Back up and restore](backup.md)          | Procedure | Save and restore the database and the encryption key   |

## Use

| Document                              | Type      | Describes                                            |
| ------------------------------------- | --------- | ---------------------------------------------------- |
| [Mail](mail.md)                       | Reference | Sync, folders, actions, sending, tags, notifications |
| [Calendar and contacts](groupware.md) | Reference | Service types, sync, moves, defaults                 |
| [Search and AI](search-and-ai.md)     | Reference | Search modes, model providers, AI tagging, cost      |
| [MCP tools and permissions](mcp.md)   | Reference | The endpoint, the scopes and all 63 tools            |
| [Users and sign-in](users.md)         | Reference | Roles, sign-in methods, sessions, invites, audit log |

## Operate

| Document                          | Type      | Describes                                                |
| --------------------------------- | --------- | -------------------------------------------------------- |
| [Configuration](configuration.md) | Reference | Each environment variable and its default                |
| [Security](security.md)           | Reference | Encryption, user isolation, network limits, known limits |
| [PostgreSQL](database.md)         | Reference | Layout, isolation, migrations, live updates              |
| [Architecture](architecture.md)   | Reference | Parts, request flow, background jobs, source layout      |

## Develop

| Document                                  | Type      | Describes                                              |
| ----------------------------------------- | --------- | ------------------------------------------------------ |
| [Development](development.md)             | Reference | Commands, quality gates, tests, verification scripts   |
| [CI and container releases](ci.md)        | Reference | The workflow, image tags, releases, dependency updates |
| [Changelog](../CHANGELOG.md)              | Reference | User-visible changes by version                        |
| [App changelog](../CHANGELOG-apps.md)     | Reference | Android and desktop changes by version                 |
| [Synthetic demo and screenshots](demo.md) | Procedure | Capture the interface with fictional data              |
| [Interface design rules](design.md)       | Reference | How the interface looks, groups, moves and responds    |
| [Documentation style](STYLE.md)           | Reference | The writing rules for these documents                  |
| [Agent guide](../AGENTS.md)               | Reference | Rules and facts for coding agents in this repository   |

## Terms

| Term         | Meaning                                                                  |
| ------------ | ------------------------------------------------------------------------ |
| User         | One person with a Postroom sign-in. The code calls a user an `account`.  |
| Account      | One provider login of a user. One card in **Settings → Accounts**.       |
| Service      | One connection in an account: mail, Nextcloud, calendars or contacts.    |
| Mail account | A mail service, with its IMAP and SMTP settings.                         |
| Tag          | A mark on a message. The MCP tools call it a label.                      |
| Bundle       | The messages of one day that share a winning tag, as one card inbox row. |
| Job          | One background run for one user, such as a mail sync.                    |
| Work item    | One small unit of background work, such as one vector.                   |
| Scope        | One permission of an MCP credential, such as `mail.read`.                |
