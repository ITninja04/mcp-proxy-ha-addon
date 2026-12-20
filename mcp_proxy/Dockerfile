# Build args used in a FROM line must be declared before the first FROM.
ARG MCP_PROXY_VERSION=v1.8.0

# The settings page and the process supervisor are TypeScript, bundled by Bun
# here and run by the Node that the upstream image already ships for
# npx-launched MCP servers.
FROM oven/bun:1.4.2-slim AS ui
WORKDIR /src
COPY app/package.json app/bun.lock ./
RUN bun install --frozen-lockfile
COPY app/ ./
RUN bun run build

# Upstream's own image, pinned: it carries the mcp-proxy binary at /main plus
# node, npx, uv and uvx, which is what stdio MCP servers are launched with.
# Building from it (rather than compiling mcp-proxy onto a Home Assistant base
# image) keeps the runtime identical to what upstream tests and ships.
FROM ghcr.io/tbxark/mcp-proxy:${MCP_PROXY_VERSION}
ARG MCP_PROXY_VERSION

ARG BUILD_VERSION=dev
ENV ADDON_VERSION=${BUILD_VERSION} \
    MCP_PROXY_VERSION=${MCP_PROXY_VERSION} \
    NODE_ENV=production \
    XDG_CONFIG_HOME=/data

COPY --from=ui /src/dist /opt/mcp-proxy-ui

ENTRYPOINT ["node", "/opt/mcp-proxy-ui/server.js"]
CMD []

LABEL io.hass.type="app" \
      io.hass.version="${BUILD_VERSION}" \
      org.opencontainers.image.source="https://github.com/itninja04/mcp-proxy-ha-addon"
