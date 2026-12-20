/**
 * Where the add-on keeps things, and the one place that reads the environment.
 *
 * Inside Home Assistant these never change: the add-on's own config folder is
 * mounted at /config, persistent state at /data, and the proxy listens on the
 * container port the add-on publishes. They are env overridable only so the
 * same server runs outside the container for development and tests.
 */

import { readFileSync } from "node:fs";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface Settings {

  /** The mcp-proxy config file the UI edits. Lives in the add-on config folder so Samba and File editor users can see it. */
  configPath: string;
  /** Persistent, backed up by Home Assistant. OAuth tokens land here (XDG_CONFIG_HOME points at it). */
  dataDir: string;
  /** The upstream binary. The upstream image installs it as /main. */
  proxyBin: string;
  /** Port the proxy listens on inside the container. config.yaml maps it to the host. */
  proxyPort: number;
  /** Port Home Assistant ingress talks to. Must match ingress_port in config.yaml. */
  uiPort: number;
  /** Folder with index.html, app.js and styles.css. */
  webRoot: string;
  logLevel: LogLevel;
  /**
   * Ingress is only ever reached from the Supervisor at 172.30.32.2. Anything
   * else on the hassio network (other add-ons) must not get an unauthenticated
   * editor for a file full of tokens, so other peers are refused unless this
   * is set for local development.
   */
  allowAnyPeer: boolean;
}

const LOG_LEVELS: readonly LogLevel[] = ["debug", "info", "warn", "error"];

function readOptionsLogLevel(path: string): LogLevel | undefined {

  try {
    const options = JSON.parse(readFileSync(path, "utf8")) as { log_level?: unknown };
    const level = options.log_level;
    if(typeof level === "string" && (LOG_LEVELS as readonly string[]).includes(level)) {
      return level as LogLevel;
    }
  } catch {
    // No options.json outside Home Assistant. The default below applies.
  }
  return undefined;
}

function envNumber(name: string, fallback: number): number {

  const raw = process.env[name];
  if(raw === undefined || raw === "") {
    return fallback;
  }
  const value = Number(raw);
  if(!Number.isInteger(value) || value <= 0 || value > 65535) {
    throw new Error(`${name}=${raw} is not a port number. Unset it to use ${fallback}.`);
  }
  return value;
}

export function loadSettings(): Settings {

  const dataDir = process.env.MCP_UI_DATA_DIR ?? "/data";
  const envLevel = process.env.MCP_UI_LOG_LEVEL;
  const logLevel = envLevel !== undefined && (LOG_LEVELS as readonly string[]).includes(envLevel)
    ? envLevel as LogLevel
    : readOptionsLogLevel(`${dataDir}/options.json`) ?? "info";

  return {
    configPath: process.env.MCP_UI_CONFIG_PATH ?? "/config/config.json",
    dataDir,
    proxyBin: process.env.MCP_UI_PROXY_BIN ?? "/main",
    proxyPort: envNumber("MCP_UI_PROXY_PORT", 9090),
    uiPort: envNumber("MCP_UI_PORT", 8099),
    webRoot: process.env.MCP_UI_WEB_ROOT ?? new URL("./web/", import.meta.url).pathname,
    logLevel,
    allowAnyPeer: process.env.MCP_UI_ALLOW_ANY_PEER === "1"
  };
}
