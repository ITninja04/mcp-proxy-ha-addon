# MCP Proxy

This add-on runs [mcp-proxy](https://github.com/tbxark/mcp-proxy), which
collects many MCP servers behind one address. Each server you add gets its own
URL on the proxy, and your MCP clients (Claude Desktop, Claude Code, Cursor,
and others) connect to those URLs with a bearer token.

Everything is set up on the add-on's settings page. Open it with
**Open Web UI** on the add-on page, or from **MCP Proxy** in the sidebar.

## First start

The first start writes a config with no servers and one random access token.
Before adding servers, open the **Proxy** tab and set **Public URL** to the
address your clients use to reach Home Assistant on the proxy port, for
example `http://192.168.1.20:9090`. The button under the field fills in the
address you opened the page with. Save.

## Adding a server

On the **Servers** tab, choose **Add server**, or **Import from a client
config** and paste the `mcpServers` block from Claude Desktop
(`claude_desktop_config.json`), Claude Code (`.mcp.json`) or Cursor
(`mcp.json`).

A server is one of:

- **Run a command**: the add-on starts it, for example `npx -y
  @modelcontextprotocol/server-everything` or `uvx some-mcp-server`. Node
  (`npx`) and Python (`uvx`) are included. The package is downloaded the first
  time the server starts, so the first connect can take a minute.
- **Remote URL**: a hosted MCP server, over streamable HTTP or the older SSE.
  Put credentials in **Headers**, for example `Authorization: Bearer <token>`.

**Save and restart proxy** checks the whole config with mcp-proxy itself
before writing it. If mcp-proxy rejects it, nothing is saved, the running
proxy keeps going, and the page shows mcp-proxy's reason.

Each server's page shows the URL clients connect to and a **Copy client
config** button with a ready entry for the client's own config file.

## Connecting a client

A client needs the server's URL and one of the tokens, sent as
`Authorization: Bearer <token>`. In Claude Code:

```sh
claude mcp add --transport http home-github http://192.168.1.20:9090/github/mcp \
  --header "Authorization: Bearer <token>"
```

Tokens are on the **Proxy** tab (they apply to every server), or on a
server's own page if it should have different ones. With no tokens at all,
anyone who can reach the port can use every server.

## Servers that need an OAuth sign-in

Some hosted servers (Notion, for example) only accept a signed-in user. Turn
on **Requires OAuth sign-in** for that server, save, and choose **Sign in**:

1. Open the sign-in page and approve access.
2. The provider then sends your browser to a `http://localhost:8090/oauth/callback` page
   that does not load. That is expected: the sign-in listener runs inside the
   add-on, not on your computer.
3. Copy the whole address of that page into the box on the settings page and
   choose **Finish sign-in**.

The token is saved in the add-on's data, refreshed by mcp-proxy as it
expires, and kept across updates and in backups. The proxy restarts once to
pick up the new server.

## Server status

The list shows, for each server, what happened when the proxy last started:

- **Connected**: its URL is live.
- **Failed to start**: the server's page shows the error mcp-proxy logged.
- **Connecting** / **Not connected yet**: it has not come up. A server that
  is down when the proxy starts stays down until the proxy restarts, unless
  **Reconnect on its own** is on for it (Advanced, or the Proxy tab for all).
- **Not answering**: it connected, then stopped answering health checks.

## Add-on options

- **Log level**: how much mcp-proxy logs (`debug`, `info`, `warn`, `error`).
  Restart the add-on after changing it.

The proxy port (9090 inside the add-on) can be moved to another host port in
the add-on's **Network** settings. If Home Assistant says port 9090 is
already in use when the add-on starts, pick another port there and update
the Public URL on the **Proxy** tab to match. The proxy always listens on 9090 inside
the add-on, so `mcpProxy.addr` is set back to `:9090` on save.

## Files

- `config.json` is in the add-on's config folder, `/addon_configs/<id>_mcp_proxy/`
  on the host (reachable with the Samba or File editor add-ons). It is the
  standard mcp-proxy format, and the **JSON** tab edits it directly.
- The previous version is kept next to it as `config.json.bak` after every
  save.
- If the file is edited elsewhere while the settings page is open, saving
  from the page is refused until it is reloaded, so neither edit is lost.

## Limits

- Tokens, environment values and headers are hidden on the page but stored
  in plain text in `config.json`, and included in Home Assistant backups.
- mcp-proxy replaces `$NAME` and `${NAME}` in the config with environment
  variables. A secret containing `$` needs it written as `$$`.
- Changes take effect by restarting the proxy, which drops open client
  sessions for a few seconds. Clients reconnect on their next request.
- Some MCP servers that only speak an older protocol version are refused by
  mcp-proxy with `unsupported protocol version`. That comes from mcp-proxy,
  and the server's page shows it.
- The settings page only opens through Home Assistant. It is not published on
  a port of its own.
