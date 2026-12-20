# MCP Proxy for Home Assistant

A Home Assistant add-on that runs [mcp-proxy](https://github.com/tbxark/mcp-proxy)
with a settings page for its config.

[![Add repository to Home Assistant](https://my.home-assistant.io/badges/supervisor_add_addon_repository.svg)](https://my.home-assistant.io/redirect/supervisor_add_addon_repository/?repository_url=https%3A%2F%2Fgithub.com%2Fitninja04%2Fmcp-proxy-ha-addon)

## Install

1. In Home Assistant, open **Settings > Add-ons > Add-on store**, then
   **Repositories** from the top right menu, and add
   `https://github.com/itninja04/mcp-proxy-ha-addon`.
2. Install **MCP Proxy**, start it, and choose **Open Web UI**.

Usage is in [mcp_proxy/DOCS.md](mcp_proxy/DOCS.md), which is also the
add-on's Documentation tab.

## How it is built

- `mcp_proxy/Dockerfile` builds on upstream's own image
  (`ghcr.io/tbxark/mcp-proxy`, pinned), which carries the mcp-proxy binary,
  Node and uv. Home Assistant builds the image on install.
- `mcp_proxy/app` is a small TypeScript server, bundled with Bun and run by
  the image's Node. It runs mcp-proxy as a child process, restarts it when the
  config is saved, and serves the settings page over Home Assistant ingress.
- Saves are validated by the mcp-proxy binary (`-check-config`) before they
  replace `config.json`.

## Development

```sh
cd mcp_proxy/app
bun install
bun run typecheck
bun test
bun run build
```

To run the add-on image outside Home Assistant:

```sh
cd mcp_proxy
docker build -t mcp-proxy-addon .
mkdir -p /tmp/mcp/config /tmp/mcp/data
docker run --rm -e MCP_UI_ALLOW_ANY_PEER=1 -p 8099:8099 -p 9090:9090 \
  -v /tmp/mcp/config:/config -v /tmp/mcp/data:/data mcp-proxy-addon
```

`MCP_UI_ALLOW_ANY_PEER=1` lets a browser other than Home Assistant's ingress
reach the settings page. Never set it in Home Assistant.

To move to a newer mcp-proxy, change `MCP_PROXY_VERSION` in the Dockerfile,
bump `version` in `config.yaml`, and add a changelog entry.

## License

MIT. mcp-proxy is MIT licensed by its authors.
