/**
 * Reads and writes the mcp-proxy config file without ever leaving a broken one
 * behind.
 *
 * A save that the proxy would reject must not reach config.json: the daemon
 * would fail on its next start and every MCP client using it would go dark.
 * So every save is written to a candidate file next to the real one, checked
 * by the real binary with -check-config, and only then renamed over it. A
 * schema re-implemented here would drift from upstream; the binary cannot.
 *
 * The file can also change under the UI (File editor, Samba, a restore), so
 * reads return a revision and a save against a stale revision is refused
 * instead of silently overwriting the other edit.
 */

import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { runProxyOnce, type RunResult } from "./run.ts";
import type { Settings } from "./settings.ts";

export type JsonObject = Record<string, unknown>;

export interface ConfigSnapshot {

  revision: string;
  text: string;
  /** Undefined when the file is not valid JSON; parseError says why. */
  config: JsonObject | undefined;
  parseError: string | undefined;
}

export type SaveResult =
  | { ok: true; revision: string; notices: string[] }
  | { ok: false; status: 400 | 409; error: string; detail?: string };

export function revisionOf(text: string): string {

  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/**
 * The first config a new install gets. It starts with no servers and one
 * random bearer token: the proxy port is published on the LAN, and an open
 * proxy in front of tools that can act on the house is the wrong default.
 */
export function defaultConfig(proxyPort: number, hostPort = proxyPort): JsonObject {

  return {
    mcpProxy: {
      baseURL: `http://homeassistant.local:${hostPort}`,
      addr: `:${proxyPort}`,
      name: "MCP Proxy",
      version: "1.0.0",
      type: "streamable-http",
      options: {
        panicIfInvalid: false,
        logEnabled: true,
        authTokens: [randomBytes(24).toString("base64url")]
      }
    },
    mcpServers: {}
  };
}

export function serialize(config: JsonObject): string {

  return `${JSON.stringify(config, null, 2)}\n`;
}

/**
 * The container only publishes one port, so mcpProxy.addr has to listen on
 * it. Any other value would start a proxy nobody can reach. The host side of
 * the port is changed in the add-on's Network settings, not here.
 */
export function pinAddr(config: JsonObject, proxyPort: number): string | undefined {

  const expected = `:${proxyPort}`;
  const proxy = config.mcpProxy;
  if(proxy === null || typeof proxy !== "object" || Array.isArray(proxy)) {
    return undefined;
  }
  const section = proxy as JsonObject;
  if(section.addr === expected) {
    return undefined;
  }
  const previous = section.addr;
  section.addr = expected;
  return `mcpProxy.addr was ${JSON.stringify(previous)} and was set to "${expected}", the port this add-on publishes. Change the host port in the add-on's Network settings instead.`;
}

export class ConfigStore {

  readonly #settings: Settings;

  constructor(settings: Settings) {

    this.#settings = settings;
  }

  get path(): string {

    return this.#settings.configPath;
  }

  /** Writes the default config on first start. Never touches an existing file. */
  ensure(hostPort?: number): boolean {

    if(existsSync(this.path)) {
      return false;
    }
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, serialize(defaultConfig(this.#settings.proxyPort, hostPort)), { mode: 0o600 });
    return true;
  }

  read(): ConfigSnapshot {

    const text = readFileSync(this.path, "utf8");
    try {
      const parsed: unknown = JSON.parse(text);
      if(parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { revision: revisionOf(text), text, config: undefined, parseError: "The file is valid JSON but not an object." };
      }
      return { revision: revisionOf(text), text, config: parsed as JsonObject, parseError: undefined };
    } catch (error) {
      return { revision: revisionOf(text), text, config: undefined, parseError: (error as Error).message };
    }
  }

  /** Runs the real binary's validation on a config without saving it. */
  async check(config: JsonObject): Promise<RunResult> {

    const candidate = `${this.path}.candidate`;
    writeFileSync(candidate, serialize(config), { mode: 0o600 });
    try {
      return await runProxyOnce(this.#settings.proxyBin, ["-config", candidate, "-check-config"], this.#settings.dataDir, 20_000);
    } finally {
      rmSync(candidate, { force: true });
    }
  }

  async save(config: JsonObject, baseRevision: string): Promise<SaveResult> {

    const current = this.read();
    if(current.revision !== baseRevision) {
      return {
        ok: false,
        status: 409,
        error: "config.json changed on disk since this page loaded (another editor, or a restore). Reload to see the current file, then make the change again."
      };
    }

    const notices: string[] = [];
    const pinned = pinAddr(config, this.#settings.proxyPort);
    if(pinned !== undefined) {
      notices.push(pinned);
    }

    const text = serialize(config);
    const candidate = `${this.path}.candidate`;
    writeFileSync(candidate, text, { mode: 0o600 });
    const checked = await runProxyOnce(this.#settings.proxyBin, ["-config", candidate, "-check-config"], this.#settings.dataDir, 20_000);
    if(checked.code !== 0) {
      rmSync(candidate, { force: true });
      return {
        ok: false,
        status: 400,
        error: "mcp-proxy rejected this config, so nothing was saved and the running proxy was left alone.",
        detail: checked.timedOut ? "The check did not finish within 20 seconds." : checked.output
      };
    }

    // Keep the previous file one step back so a bad but valid edit can be undone from the shell.
    if(current.text !== "") {
      writeFileSync(`${this.path}.bak`, current.text, { mode: 0o600 });
    }
    renameSync(candidate, this.path);
    return { ok: true, revision: revisionOf(text), notices };
  }
}
