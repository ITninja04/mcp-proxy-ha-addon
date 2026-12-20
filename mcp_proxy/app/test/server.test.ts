import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigStore, defaultConfig, pinAddr, revisionOf } from "../src/server/config.ts";
import { peerAllowed } from "../src/server/http.ts";
import { callbackTarget, slogField } from "../src/server/oauth.ts";
import type { Settings } from "../src/server/settings.ts";

describe("slog parsing", () => {

  test("reads quoted and bare values from upstream's text log lines", () => {

    // Shape copied from a real -authorize run's output format (log/slog TextHandler).
    const line = "time=2026-12-20T02:16:29.320Z level=INFO msg=\"Opening browser for authorization\" server=notion url=\"https://mcp.notion.com/authorize?client_id=abc&state=x%20y\"";
    expect(slogField(line, "url")).toBe("https://mcp.notion.com/authorize?client_id=abc&state=x%20y");
    expect(slogField(line, "server")).toBe("notion");
    expect(slogField("level=INFO msg=Connected client=everything", "client")).toBe("everything");
    expect(slogField(line, "missing")).toBeUndefined();
  });
});

describe("OAuth callback replay", () => {

  test("keeps the pasted path and query but always targets the local listener", () => {

    const target = callbackTarget("http://localhost:8090/oauth/callback?code=abc&state=xyz", "localhost:8090");
    expect(target.toString()).toBe("http://localhost:8090/oauth/callback?code=abc&state=xyz");
    const hostile = callbackTarget("https://evil.example/oauth/callback?code=abc", "127.0.0.1:8090");
    expect(hostile.host).toBe("127.0.0.1:8090");
  });

  test("refuses a paste that is not the post-approval page", () => {

    expect(() => callbackTarget("https://mcp.notion.com/authorize?client_id=1", "localhost:8090")).toThrow(/no code/);
    expect(() => callbackTarget("not a url", "localhost:8090")).toThrow(/not a URL/);
  });
});

test("only the Supervisor's ingress address may use the page", () => {

  expect(peerAllowed("172.30.32.2", false)).toBe(true);
  expect(peerAllowed("::ffff:172.30.32.2", false)).toBe(true);
  expect(peerAllowed("172.30.33.5", false)).toBe(false);
  expect(peerAllowed(undefined, false)).toBe(false);
  expect(peerAllowed("10.0.0.1", true)).toBe(true);
});

test("addr is pinned to the published port", () => {

  const config = defaultConfig(9090);
  (config.mcpProxy as Record<string, unknown>).addr = ":1234";
  expect(pinAddr(config, 9090)).toContain("\":1234\"");
  expect((config.mcpProxy as Record<string, unknown>).addr).toBe(":9090");
  expect(pinAddr(config, 9090)).toBeUndefined();
});

describe("ConfigStore.save", () => {

  let dir: string;
  let settings: Settings;

  /** Stands in for the mcp-proxy binary: accepts a config unless it contains the word REJECT. */
  function fakeBinary(): string {

    const path = join(dir, "fake-proxy");
    writeFileSync(path, "#!/bin/sh\nif grep -q REJECT \"$2\"; then echo 'mcpServers[\"x\"]: rejected' >&2; exit 1; fi\necho 'Config OK'\n");
    chmodSync(path, 0o755);
    return path;
  }

  beforeEach(() => {

    dir = mkdtempSync(join(tmpdir(), "mcp-ui-"));
    settings = {
      configPath: join(dir, "config.json"),
      dataDir: dir,
      proxyBin: fakeBinary(),
      proxyPort: 9090,
      uiPort: 8099,
      webRoot: dir,
      logLevel: "info",
      allowAnyPeer: false
    };
  });

  afterEach(() => {

    rmSync(dir, { recursive: true, force: true });
  });

  test("first start writes a config with a random token, and never overwrites an existing one", () => {

    const store = new ConfigStore(settings);
    expect(store.ensure()).toBe(true);
    const first = readFileSync(settings.configPath, "utf8");
    const tokens = (JSON.parse(first) as { mcpProxy: { options: { authTokens: string[] } } }).mcpProxy.options.authTokens;
    expect(tokens).toHaveLength(1);
    expect(tokens[0]?.length).toBeGreaterThan(20);
    expect(store.ensure()).toBe(false);
    expect(readFileSync(settings.configPath, "utf8")).toBe(first);
  });

  test("a rejected config leaves the file on disk byte for byte as it was", async () => {

    const store = new ConfigStore(settings);
    store.ensure();
    const before = readFileSync(settings.configPath, "utf8");
    const config = JSON.parse(before) as Record<string, unknown>;
    config.mcpServers = { x: { command: "REJECT" } };
    const result = await store.save(config, revisionOf(before));
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.detail).toContain("rejected");
    expect(readFileSync(settings.configPath, "utf8")).toBe(before);
    expect(existsSync(`${settings.configPath}.candidate`)).toBe(false);
  });

  test("an accepted config replaces the file and keeps the previous one as .bak", async () => {

    const store = new ConfigStore(settings);
    store.ensure();
    const before = readFileSync(settings.configPath, "utf8");
    const config = JSON.parse(before) as Record<string, unknown>;
    config.mcpServers = { fetch: { command: "uvx", args: ["mcp-server-fetch"] } };
    const result = await store.save(config, revisionOf(before));
    expect(result.ok).toBe(true);
    const written = JSON.parse(readFileSync(settings.configPath, "utf8")) as Record<string, unknown>;
    expect(written.mcpServers).toEqual({ fetch: { command: "uvx", args: ["mcp-server-fetch"] } });
    expect(readFileSync(`${settings.configPath}.bak`, "utf8")).toBe(before);
  });

  test("a save against a file that changed on disk is refused instead of overwriting the other edit", async () => {

    const store = new ConfigStore(settings);
    store.ensure();
    const before = readFileSync(settings.configPath, "utf8");
    const edited = before.replace("MCP Proxy", "Edited elsewhere");
    writeFileSync(settings.configPath, edited);
    const result = await store.save(JSON.parse(before) as Record<string, unknown>, revisionOf(before));
    expect(result.ok === false && result.status).toBe(409);
    expect(readFileSync(settings.configPath, "utf8")).toBe(edited);
  });
});

test("the starter config points clients at the host port when it differs from the container port", () => {

  const config = defaultConfig(9090, 9091) as { mcpProxy: { baseURL: string; addr: string } };
  expect(config.mcpProxy.baseURL).toBe("http://homeassistant.local:9091");
  expect(config.mcpProxy.addr).toBe(":9090");
});
