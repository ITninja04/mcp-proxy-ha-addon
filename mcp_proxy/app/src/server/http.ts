/**
 * The HTTP side of the settings page: a small JSON API and the static files,
 * served to Home Assistant ingress.
 *
 * Ingress puts the page under /api/hassio_ingress/<token>/, so the page uses
 * relative URLs only and this server never needs to know the prefix.
 *
 * Two guards matter here, because the config holds every downstream token:
 * only the Supervisor's ingress address may connect (HA has already signed the
 * user in by then), and every write must be a JSON request, which a form or
 * image on another site cannot send without a CORS preflight that this server
 * never answers.
 */

import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, normalize } from "node:path";
import type { ConfigStore, JsonObject } from "./config.ts";
import type { LogBuffer } from "./logs.ts";
import type { AuthorizeManager } from "./oauth.ts";
import { runProxyOnce } from "./run.ts";
import type { Settings } from "./settings.ts";
import type { ProxySupervisor } from "./supervisor.ts";

/** Home Assistant's Supervisor proxies every ingress request from this address. */
export const INGRESS_PEER = "172.30.32.2";
const MAX_BODY_BYTES = 1024 * 1024;

export interface AppContext {

  settings: Settings;
  store: ConfigStore;
  supervisor: ProxySupervisor;
  logs: LogBuffer;
  authorize: AuthorizeManager;
  proxyVersion: string;
  addonVersion: string;
  hostPort: () => Promise<number | undefined>;
}

class HttpError extends Error {

  readonly status: number;
  readonly detail: string | undefined;

  constructor(status: number, message: string, detail?: string) {

    super(message);
    this.status = status;
    this.detail = detail;
  }
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png"
};

export function peerAllowed(remote: string | undefined, allowAny: boolean): boolean {

  if(allowAny) {
    return true;
  }
  // Node reports IPv4 peers on a dual stack socket as ::ffff:a.b.c.d.
  return remote === INGRESS_PEER || remote === `::ffff:${INGRESS_PEER}`;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {

  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff"
  });
  res.end(text);
}

async function readJson(req: IncomingMessage): Promise<unknown> {

  const type = req.headers["content-type"] ?? "";
  if(!type.toLowerCase().startsWith("application/json")) {
    throw new HttpError(415, "Writes must be sent as application/json.");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if(size > MAX_BODY_BYTES) {
      throw new HttpError(413, "Request body is over 1 MiB.");
    }
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (error) {
    throw new HttpError(400, `Body is not valid JSON: ${(error as Error).message}`);
  }
}

function asObject(value: unknown, what: string): JsonObject {

  if(value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, `${what} must be a JSON object.`);
  }
  return value as JsonObject;
}

async function serveStatic(res: ServerResponse, webRoot: string, urlPath: string): Promise<void> {

  const relative = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
  const resolved = normalize(join(webRoot, relative));
  if(!resolved.startsWith(normalize(webRoot))) {
    throw new HttpError(404, "Not found.");
  }
  let body: Buffer;
  try {
    body = await readFile(resolved);
  } catch {
    throw new HttpError(404, "Not found.");
  }
  res.writeHead(200, {
    "content-type": CONTENT_TYPES[extname(resolved)] ?? "application/octet-stream",
    // The bundle is replaced on every add-on update; a cached app.js against a newer API breaks the page.
    "cache-control": "no-cache",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "content-security-policy": "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'self'"
  });
  res.end(body);
}

async function route(ctx: AppContext, req: IncomingMessage, res: ServerResponse): Promise<void> {

  const url = new URL(req.url ?? "/", "http://ui.invalid");
  const path = url.pathname;
  const method = req.method ?? "GET";

  if(!path.startsWith("/api/")) {
    if(method !== "GET" && method !== "HEAD") {
      throw new HttpError(405, "Method not allowed.");
    }
    await serveStatic(res, ctx.settings.webRoot, path);
    return;
  }

  if(method === "GET" && path === "/api/state") {
    const snapshot = ctx.store.read();
    sendJson(res, 200, {
      config: snapshot.config,
      configText: snapshot.config === undefined ? snapshot.text : undefined,
      parseError: snapshot.parseError,
      revision: snapshot.revision,
      configPath: ctx.store.path,
      proxy: ctx.supervisor.status(),
      authorize: ctx.authorize.status(),
      proxyPort: ctx.settings.proxyPort,
      hostPort: await ctx.hostPort(),
      proxyVersion: ctx.proxyVersion,
      addonVersion: ctx.addonVersion,
      logLevel: ctx.settings.logLevel
    });
    return;
  }

  if(method === "GET" && path === "/api/status") {
    sendJson(res, 200, { proxy: ctx.supervisor.status(), authorize: ctx.authorize.status() });
    return;
  }

  if(method === "POST" && path === "/api/config/validate") {
    const body = asObject(await readJson(req), "body");
    const config = asObject(body.config, "config");
    const result = await ctx.store.check(config);
    sendJson(res, 200, { ok: result.code === 0, output: result.output });
    return;
  }

  if(method === "PUT" && path === "/api/config") {
    const body = asObject(await readJson(req), "body");
    const config = asObject(body.config, "config");
    const baseRevision = typeof body.revision === "string" ? body.revision : "";
    const result = await ctx.store.save(config, baseRevision);
    if(!result.ok) {
      throw new HttpError(result.status, result.error, result.detail);
    }
    ctx.logs.push("ui", "Saved config.json from the settings page.");
    await ctx.supervisor.restart("config saved");
    sendJson(res, 200, { revision: result.revision, notices: result.notices, proxy: ctx.supervisor.status() });
    return;
  }

  if(method === "POST" && path === "/api/proxy/restart") {
    await readJson(req);
    await ctx.supervisor.restart("requested from the settings page");
    sendJson(res, 200, { proxy: ctx.supervisor.status() });
    return;
  }

  if(method === "GET" && path === "/api/logs") {
    const after = Number(url.searchParams.get("after") ?? "0");
    sendJson(res, 200, { lines: ctx.logs.since(Number.isFinite(after) ? after : 0), lastSeq: ctx.logs.lastSeq });
    return;
  }

  if(method === "POST" && (path === "/api/diagnostics/doctor" || path === "/api/diagnostics/auth-status")) {
    await readJson(req);
    const flag = path.endsWith("doctor") ? "-doctor" : "-auth-status";
    const result = await runProxyOnce(ctx.settings.proxyBin, ["-config", ctx.store.path, flag], ctx.settings.dataDir, 90_000);
    sendJson(res, 200, { code: result.code, output: result.output, timedOut: result.timedOut });
    return;
  }

  const oauthMatch = /^\/api\/oauth\/(start|complete|cancel)$/.exec(path);
  if(method === "POST" && oauthMatch !== null) {
    const body = asObject(await readJson(req), "body");
    const action = oauthMatch[1];
    if(action === "cancel") {
      ctx.authorize.cancel();
      sendJson(res, 200, { authorize: ctx.authorize.status() });
      return;
    }
    const server = typeof body.server === "string" ? body.server : "";
    if(server === "") {
      throw new HttpError(400, "server is required.");
    }
    try {
      const status = action === "start"
        ? ctx.authorize.start(server)
        : await ctx.authorize.complete(server, typeof body.url === "string" ? body.url : "");
      sendJson(res, 200, { authorize: status });
    } catch (error) {
      throw new HttpError(409, (error as Error).message);
    }
    return;
  }

  throw new HttpError(404, `No API route for ${method} ${path}.`);
}

export function createUiServer(ctx: AppContext): Server {

  return createServer((req, res) => {

    if(!peerAllowed(req.socket.remoteAddress, ctx.settings.allowAnyPeer)) {
      res.writeHead(403, { "content-type": "text/plain" });
      res.end("Open this page from Home Assistant (the add-on's Open Web UI button).");
      return;
    }
    route(ctx, req, res).catch((error: unknown) => {

      const status = error instanceof HttpError ? error.status : 500;
      const detail = error instanceof HttpError ? error.detail : undefined;
      if(status === 500) {
        ctx.logs.push("ui", `Request ${req.method ?? ""} ${req.url ?? ""} failed: ${(error as Error).stack ?? String(error)}`);
      }
      if(!res.headersSent) {
        sendJson(res, status, { error: (error as Error).message, detail });
      } else {
        res.end();
      }
    });
  });
}
