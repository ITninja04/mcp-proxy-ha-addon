/**
 * The rules the settings page applies to the mcp-proxy config, kept free of
 * the DOM so they can be tested.
 *
 * The page edits the config as plain JSON in place, rather than mapping it
 * into a typed model and back: a model would drop every key it does not know,
 * and upstream adds options often (v1.8.0 added three filter kinds). Keys the
 * page has no field for survive a save untouched.
 */

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

export type Transport = "stdio" | "streamable-http" | "sse";

export function isObject(value: unknown): value is JsonObject {

  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function clone<T>(value: T): T {

  return JSON.parse(JSON.stringify(value)) as T;
}

/** Same inference as upstream parseMCPClientConfigV2: transportType wins, then command, then url. */
export function transportOf(server: JsonObject): Transport {

  const declared = server.transportType;
  if(declared === "stdio" || declared === "sse" || declared === "streamable-http") {
    return declared;
  }
  if(typeof server.command === "string" && server.command !== "") {
    return "stdio";
  }
  return "streamable-http";
}

/**
 * Switches a server's transport and drops the fields the new one cannot use.
 * Upstream rejects a server with both command and url, so leaving the old
 * fields in place would make the next save fail.
 */
export function setTransport(server: JsonObject, transport: Transport): void {

  if(transport === "stdio") {
    delete server.url;
    delete server.headers;
    delete server.oauth;
    delete server.transportType;
    if(typeof server.command !== "string") {
      server.command = "";
    }
    return;
  }
  delete server.command;
  delete server.args;
  delete server.env;
  server.transportType = transport;
  if(typeof server.url !== "string") {
    server.url = "";
  }
}

/** Mirrors upstream validateServerName (config.go, v1.8.0), so a bad name is caught while typing. */
export function serverNameError(name: string, others: readonly string[]): string | undefined {

  if(name === "") {
    return "A name is required. It becomes part of the URL clients connect to.";
  }
  if(/[\\{}]/.test(name)) {
    return "The name cannot contain \\, { or }.";
  }
  if(/\s/.test(name)) {
    return "The name cannot contain spaces. Use - or _ instead.";
  }
  if(/[\u0000-\u001f\u007f]/.test(name)) {
    return "The name cannot contain control characters.";
  }
  if(name.startsWith("/") || name.endsWith("/")) {
    return "The name cannot start or end with /.";
  }
  if(name.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) {
    return "The name cannot have empty, . or .. path segments.";
  }
  if(others.includes(name)) {
    return "Another server already uses this name.";
  }
  return undefined;
}

/** Go's time.ParseDuration format, which is the only one upstream accepts ("30s", "1m30s", "500ms"). */
export function durationError(value: string): string | undefined {

  if(value === "") {
    return undefined;
  }
  if(!/^(\d+(\.\d+)?(ns|us|\u00b5s|ms|s|m|h))+$/.test(value)) {
    return "Use a duration like 30s, 2m or 1m30s. A bare number is rejected by mcp-proxy.";
  }
  return undefined;
}

export function proxyType(config: JsonObject): "streamable-http" | "sse" {

  const proxy = config.mcpProxy;
  return isObject(proxy) && proxy.type === "sse" ? "sse" : "streamable-http";
}

/** The URL a client uses for one server: <baseURL>/<name>/mcp, or /sse when the proxy serves SSE. */
export function endpointFor(config: JsonObject, name: string): string {

  const proxy = isObject(config.mcpProxy) ? config.mcpProxy : {};
  const base = typeof proxy.baseURL === "string" ? proxy.baseURL.replace(/\/+$/, "") : "";
  return `${base}/${name}/${proxyType(config) === "sse" ? "sse" : "mcp"}`;
}

/**
 * The bearer tokens that guard one server: its own list, or the proxy-wide
 * default when it has none (upstream load(), config.go).
 */
export function effectiveTokens(config: JsonObject, server: JsonObject): string[] {

  const own = isObject(server.options) ? server.options.authTokens : undefined;
  if(Array.isArray(own)) {
    return own.filter((token): token is string => typeof token === "string");
  }
  const proxy = isObject(config.mcpProxy) ? config.mcpProxy : {};
  const inherited = isObject(proxy.options) ? proxy.options.authTokens : undefined;
  return Array.isArray(inherited) ? inherited.filter((token): token is string => typeof token === "string") : [];
}

export function uniqueName(wanted: string, taken: readonly string[]): string {

  const base = wanted.trim().replace(/\s+/g, "-").replace(/[\\{}]/g, "") || "server";
  if(!taken.includes(base)) {
    return base;
  }
  let index = 2;
  while(taken.includes(`${base}-${index}`)) {
    index += 1;
  }
  return `${base}-${index}`;
}

export interface ImportResult {

  added: string[];
  skipped: string[];
}

/**
 * Reads a Claude Desktop, Claude Code or Cursor style config
 * ({ "mcpServers": { name: { command, args, env } | { type, url, headers } } })
 * or a bare map of servers, and adds every entry to the config. Only the keys
 * mcp-proxy understands are carried over; "type": "http" in those files is
 * what mcp-proxy calls streamable-http.
 */
export function importServers(config: JsonObject, text: string): ImportResult {

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`That is not valid JSON: ${(error as Error).message}`);
  }
  if(!isObject(parsed)) {
    throw new Error("Paste a JSON object, either a whole client config with \"mcpServers\" or just the servers.");
  }
  const source = isObject(parsed.mcpServers) ? parsed.mcpServers : parsed;
  if(!isObject(config.mcpServers)) {
    config.mcpServers = {};
  }
  const servers = config.mcpServers as JsonObject;
  const result: ImportResult = { added: [], skipped: [] };

  for(const [rawName, rawEntry] of Object.entries(source)) {
    if(!isObject(rawEntry)) {
      result.skipped.push(rawName);
      continue;
    }
    const entry: JsonObject = {};
    if(typeof rawEntry.command === "string" && rawEntry.command !== "") {
      entry.command = rawEntry.command;
      if(Array.isArray(rawEntry.args)) {
        entry.args = rawEntry.args.filter((arg) => typeof arg === "string");
      }
      if(isObject(rawEntry.env)) {
        entry.env = rawEntry.env;
      }
    } else if(typeof rawEntry.url === "string" && rawEntry.url !== "") {
      entry.url = rawEntry.url;
      const declared = rawEntry.transportType ?? rawEntry.type;
      entry.transportType = declared === "sse" ? "sse" : "streamable-http";
      if(isObject(rawEntry.headers)) {
        entry.headers = rawEntry.headers;
      }
    } else {
      result.skipped.push(rawName);
      continue;
    }
    for(const key of ["timeout", "oauth", "options"] as const) {
      const value = rawEntry[key];
      if(value !== undefined) {
        entry[key] = value;
      }
    }
    const name = uniqueName(rawName, Object.keys(servers));
    servers[name] = entry;
    result.added.push(name);
  }
  return result;
}

/** Renames a key in place, keeping the order of the others so the file diff stays small. */
export function renameKey(target: JsonObject, from: string, to: string): void {

  if(from === to || !(from in target)) {
    return;
  }
  const entries = Object.entries(target);
  for(const key of Object.keys(target)) {
    delete target[key];
  }
  for(const [key, value] of entries) {
    target[key === from ? to : key] = value;
  }
}

/** Deletes a key when its value is empty, so the saved file does not fill with "" and {}. */
export function setOrDelete(target: JsonObject, key: string, value: Json | undefined): void {

  const empty = value === undefined || value === ""
    || (Array.isArray(value) && value.length === 0)
    || (isObject(value) && Object.keys(value).length === 0);
  if(empty) {
    delete target[key];
  } else {
    target[key] = value;
  }
}

/** Returns obj[key] as an object, creating it when missing. */
export function child(target: JsonObject, key: string): JsonObject {

  const existing = target[key];
  if(isObject(existing)) {
    return existing;
  }
  const created: JsonObject = {};
  target[key] = created;
  return created;
}

/** Drops an options or oauth block that has become empty. */
export function pruneEmpty(target: JsonObject, key: string): void {

  const value = target[key];
  if(isObject(value) && Object.keys(value).length === 0) {
    delete target[key];
  }
}

export function randomToken(): string {

  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  let binary = "";
  for(const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * A copy of the config without empty "options" blocks. The editor creates an
 * options object as soon as a server is opened, so that fields can write into
 * it; an empty one means nothing and must not count as an unsaved change.
 */
export function withoutEmptyOptions(config: JsonObject): JsonObject {

  const copy = clone(config);
  const proxy = copy.mcpProxy;
  if(isObject(proxy)) {
    pruneEmpty(proxy, "options");
  }
  const servers = copy.mcpServers;
  if(isObject(servers)) {
    for(const server of Object.values(servers)) {
      if(isObject(server)) {
        pruneEmpty(server, "options");
      }
    }
  }
  return copy;
}
