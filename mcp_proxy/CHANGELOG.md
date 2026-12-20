# Changelog

## 1.0.1

- The starter config uses the host port the add-on is published on, not
  always 9090.
- The settings page warns when the Public URL's port is not the published
  port.

## 1.0.0

- First release, built on mcp-proxy v1.8.0.
- Settings page: servers (command, streamable HTTP, SSE), headers,
  environment, tokens, tool, prompt and resource filters, reconnect options,
  proxy settings, raw JSON editing, logs and diagnostics.
- Import servers from Claude Desktop, Claude Code and Cursor configs.
- OAuth sign-in for hosted servers from the settings page.
- Every save is checked by mcp-proxy before it is written.
