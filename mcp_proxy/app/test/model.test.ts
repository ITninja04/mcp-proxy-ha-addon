import { describe, expect, test } from "bun:test";
import {
  durationError,
  endpointFor,
  importServers,
  renameKey,
  serverNameError,
  setTransport,
  transportOf,
  withoutEmptyOptions,
  type JsonObject
} from "../src/web/model.ts";

describe("transport", () => {

  test("follows upstream inference: transportType, then command, then url", () => {

    expect(transportOf({ command: "npx" })).toBe("stdio");
    expect(transportOf({ url: "https://x" })).toBe("streamable-http");
    expect(transportOf({ url: "https://x", transportType: "sse" })).toBe("sse");
  });

  test("switching to a URL drops command fields, because upstream rejects a server with both", () => {

    const server: JsonObject = { command: "npx", args: ["-y"], env: { A: "1" } };
    setTransport(server, "streamable-http");
    expect(server).toEqual({ transportType: "streamable-http", url: "" });
    setTransport(server, "stdio");
    expect(server).toEqual({ command: "" });
  });
});

describe("server names", () => {

  test("rejects what upstream validateServerName rejects", () => {

    for(const bad of ["", "a b", "a{b}", "/a", "a/", "a//b", "a/../b", "a\\b"]) {
      expect(serverNameError(bad, [])).toBeDefined();
    }
    expect(serverNameError("github", [])).toBeUndefined();
    expect(serverNameError("fetch/secret-token", [])).toBeUndefined();
    expect(serverNameError("dup", ["dup"])).toBeDefined();
  });
});

test("durations must be Go duration strings, since a bare number is rejected upstream", () => {

  expect(durationError("30s")).toBeUndefined();
  expect(durationError("1m30s")).toBeUndefined();
  expect(durationError("30")).toBeDefined();
  expect(durationError("")).toBeUndefined();
});

test("endpoint follows baseURL and the proxy type", () => {

  const config: JsonObject = { mcpProxy: { baseURL: "http://ha.local:9090/" }, mcpServers: {} };
  expect(endpointFor(config, "github")).toBe("http://ha.local:9090/github/mcp");
  (config.mcpProxy as JsonObject).type = "sse";
  expect(endpointFor(config, "github")).toBe("http://ha.local:9090/github/sse");
});

test("import reads a Claude Desktop config into proxy server entries", () => {

  const config: JsonObject = { mcpServers: { fetch: { command: "old" } } };
  const result = importServers(config, JSON.stringify({
    mcpServers: {
      fetch: { command: "uvx", args: ["mcp-server-fetch"], env: { X: "1" }, disabled: true },
      notion: { type: "http", url: "https://mcp.notion.com/mcp" },
      legacy: { type: "sse", url: "https://example.com/sse", headers: { Authorization: "Bearer t" } },
      nothing: { foo: 1 }
    }
  }));
  expect(result).toEqual({ added: ["fetch-2", "notion", "legacy"], skipped: ["nothing"] });
  expect(config.mcpServers).toEqual({
    "fetch": { command: "old" },
    "fetch-2": { command: "uvx", args: ["mcp-server-fetch"], env: { X: "1" } },
    "notion": { url: "https://mcp.notion.com/mcp", transportType: "streamable-http" },
    "legacy": { url: "https://example.com/sse", transportType: "sse", headers: { Authorization: "Bearer t" } }
  });
});

test("rename keeps the order of the other servers", () => {

  const servers: JsonObject = { a: 1, b: 2, c: 3 };
  renameKey(servers, "b", "x");
  expect(Object.keys(servers)).toEqual(["a", "x", "c"]);
});

test("an options block the editor created but never filled is not an unsaved change", () => {

  const saved: JsonObject = { mcpProxy: { options: { logEnabled: true } }, mcpServers: { a: { command: "x" } } };
  const draft: JsonObject = { mcpProxy: { options: { logEnabled: true } }, mcpServers: { a: { command: "x", options: {} } } };
  expect(JSON.stringify(withoutEmptyOptions(draft))).toBe(JSON.stringify(withoutEmptyOptions(saved)));
  // oauth {} is meaningful (sign in with every default), so it is kept.
  const withOAuth: JsonObject = { mcpServers: { a: { url: "https://x", oauth: {} } } };
  expect(withoutEmptyOptions(withOAuth)).toEqual(withOAuth);
});
