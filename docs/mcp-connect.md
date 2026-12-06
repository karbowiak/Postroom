# Connect an MCP client

This procedure gives a Model Context Protocol (MCP) client access to your Postroom data. The result is a client that can call Postroom tools with the permissions that you select.

Use a personal token for a client on your own computer. Use OAuth for a remote client, such as ChatGPT.

![MCP page with the endpoint, the connection details and the tool list](screenshots/mcp-dark.png)

## Prerequisites

- A Postroom user with at least one connected account.
- An MCP client that supports Streamable HTTP.
- For OAuth: Postroom on an HTTPS address, with `PUBLIC_URL` set to that exact origin.

## Procedure

### Connect a local client with a personal token

1. Open the **MCP** page in Postroom.
2. Find the card **Local clients**.
3. Select only the write permissions that the client needs.
4. Select **Create / replace token**.
5. Select **Copy token**. Postroom shows the token one time.
6. Add the endpoint and the token to the secret configuration of your client.

Many clients use an `mcpServers` file. For those clients, the entry looks like this:

```json
{
  "mcpServers": {
    "postroom": {
      "type": "http",
      "url": "http://localhost:3010/mcp",
      "headers": { "Authorization": "Bearer <personal-token>" }
    }
  }
}
```

A personal token always has the three read scopes. Each user has one personal token, and a new token revokes the earlier one.

### Connect a remote client with OAuth

1. Copy the endpoint from the **MCP** page. It ends in `/mcp`.
2. In the client, add a custom MCP server with that endpoint.
3. Select OAuth as the authentication method.
4. Sign in to Postroom when the client opens the consent page.
5. Select the permissions to grant. The read permissions are selected at the start.
6. Select **Allow selected access**.

Postroom supports dynamic client registration for public clients with Proof Key for Code Exchange (PKCE). It accepts redirect addresses of ChatGPT and of loopback hosts only.

## Verification

- The client lists the Postroom tools.
- A call to `index_status` returns the state of your mail and groupware index.
- A request with no token returns status 401:

  ```sh
  curl -s -o /dev/null -w '%{http_code}\n' http://localhost:3010/mcp
  ```

- A write tool that you did not permit returns a request for more access.

## Recovery

- **The client reports status 401.** The token is wrong or replaced. Create a new token.
- **A tool reports a missing permission.** Create a token with that permission, or connect with OAuth again.
- **The token is exposed.** Select **Replace token** immediately. The old token stops when the new one exists.
- **ChatGPT cannot connect.** ChatGPT needs an HTTPS address. Set `PUBLIC_URL`, then restart Postroom.
- **Registration fails with `Only ChatGPT and loopback redirect URIs are allowed`.** The client uses a different redirect address. Use a personal token.
- **You must remove an OAuth grant.** Revoke it in the client. An administrator can also disable the user, which revokes all credentials.

## Token lifetimes

| Credential          | Lifetime                                 |
| ------------------- | ---------------------------------------- |
| Personal token      | Until you replace it                     |
| OAuth access token  | 1 hour                                   |
| OAuth refresh token | 30 days. Each refresh issues a new pair. |
| Authorization code  | 120 seconds, one use                     |

For the tools and the permission rules, see [MCP tools and permissions](mcp.md).
