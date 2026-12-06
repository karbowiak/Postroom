# Connect an MCP client

This procedure gives a Model Context Protocol (MCP) client access to your Postroom data. The result is a client that can call Postroom tools with the permissions that you select.

Use a personal token for a client on your own computer. Use OAuth for a remote client, such as ChatGPT.

![MCP page with the endpoint, the connection details and the tool list](screenshots/mcp-dark.png)

## Prerequisites

- A Postroom user with at least one connected account.
- An MCP client that supports Streamable HTTP.
- For OAuth, make Postroom reachable from the client provider at an HTTPS address. Set `PUBLIC_URL` to that exact origin.
- On the Postroom **MCP** page, check that **MCP access** is on.

## Procedure

### Connect a local client with a personal token

1. Open the **MCP** page in Postroom and find the card **Local clients**, or open **Settings → MCP access → Personal token**.
2. Select only the write permissions that the client needs.
3. Select **Create / replace token**.
4. Select **Copy token**. Postroom shows the token one time.
5. Add the endpoint and the token to the secret configuration of your client.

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

### Connect ChatGPT

1. In ChatGPT on the web, open **Plugins**, select **+**, then **Add custom MCP server**. Your workspace must allow custom MCP servers.
2. Name it **Postroom** and paste the endpoint from Postroom's **MCP** page. It ends in `/mcp`.
3. Choose **OAuth** with dynamic client registration. Leave the client ID and secret blank.
4. Review the connection prompt, select **Create as a plugin**, then install it and sign in to Postroom when prompted.
5. Select the permissions to grant and choose **Allow selected access**. In a conversation, type `@` and select Postroom.

In the legacy **Apps** screen, select **Create**, fill in the endpoint and OAuth settings, then select **Scan Tools**. Complete consent and select **Create**.

See [Add a custom MCP server in ChatGPT](https://developers.openai.com/api/docs/guides/custom-mcp-server) and [ChatGPT workspace permissions](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt).

### Connect Claude on the web or in Claude Desktop

1. Open **Customize → Connectors → + Add → Add custom connector**. In a managed workspace, the owner adds it from **Organization settings → Connectors**.
2. Paste the endpoint from Postroom's **MCP** page. It ends in `/mcp`.
3. Choose **OAuth**, then **Automatic registration (DCR)** or **Register automatically**.
4. Add the connector and sign in to Postroom. Select the permissions to grant and choose **Allow selected access**.
5. In a conversation, use **+ → Connectors** to enable Postroom.

Use the remote connector flow in both Claude clients. See [Add a Claude custom connector](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp).

Postroom registers public OAuth clients and requires S256 PKCE. It accepts the documented ChatGPT callbacks, the exact Claude callback at `https://claude.ai/api/mcp/auth_callback`, and HTTP loopback callbacks.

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
- **Postroom says MCP access is off.** Turn it on at the top of the **MCP** page. Your existing tokens can resume within their original lifetimes.
- **A tool reports a missing permission.** Create a token with that permission, or connect with OAuth again.
- **The token is exposed.** Select **Replace token** immediately. The old token stops when the new one exists.
- **ChatGPT cannot connect.** ChatGPT needs an HTTPS address. Set `PUBLIC_URL`, then restart Postroom.
- **Registration reports `invalid_redirect_uri`.** Check that the client uses a supported callback. For a local client with a different callback, use a personal token.
- **You must remove an OAuth grant.** Revoke it in the client. An administrator can also disable the user, which revokes all credentials.

## Token lifetimes

| Credential          | Lifetime                                 |
| ------------------- | ---------------------------------------- |
| Personal token      | Until you replace it                     |
| OAuth access token  | 1 hour                                   |
| OAuth refresh token | 30 days. Each refresh issues a new pair. |
| Authorization code  | 120 seconds, one use                     |

For the tools and the permission rules, see [MCP tools and permissions](mcp.md).
