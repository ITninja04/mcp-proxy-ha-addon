/**
 * Keeps one mcp-proxy daemon running and restarts it when the config changes.
 *
 * mcp-proxy only reads its config at startup and only mounts a server's route
 * when that server connects at startup, so every saved change needs a
 * restart. Docker's restart policy cannot do that on demand, and running the
 * UI as the child of the proxy would take the UI down with it, so this process
 * owns the proxy instead.
 *
 * A proxy that exits on its own is started again with a growing delay (2s up
 * to 60s). A config the binary rejects is not retried at all: it would fail
 * the same way every time, so the state says why and waits for a fix.
 */

import { spawn, type ChildProcess } from "node:child_process";
import type { ConfigStore } from "./config.ts";
import { lineSplitter, type LogBuffer } from "./logs.ts";
import { slogField } from "./oauth.ts";
import { proxyEnv } from "./run.ts";
import type { Settings } from "./settings.ts";

export interface RouteState {

  mounted: boolean;
  error: string | undefined;
}

export type ProxyState = "starting" | "running" | "stopped" | "crashed" | "config_error";

export interface ProxyStatus {

  state: ProxyState;
  pid: number | undefined;
  startedAt: string | undefined;
  lastExit: { code: number | null; signal: string | null; at: string } | undefined;
  restartCount: number;
  nextRestartAt: string | undefined;
  configError: string | undefined;
  /** The proxy's own /_readyz body, or undefined when it did not answer. */
  readiness: unknown;
  /** Per server, what its startup reported. See #onProxyLine. */
  routes: Record<string, RouteState>;
  startupFinished: boolean;
}

const MIN_BACKOFF_MS = 2_000;
const MAX_BACKOFF_MS = 60_000;
/** A run this long counts as healthy, so the next crash starts the backoff over. */
const STABLE_RUN_MS = 60_000;
const STOP_GRACE_MS = 10_000;
const READY_POLL_MS = 5_000;

export class ProxySupervisor {

  readonly #settings: Settings;
  readonly #store: ConfigStore;
  readonly #logs: LogBuffer;
  #child: ChildProcess | undefined;
  #state: ProxyState = "stopped";
  #startedAt: number | undefined;
  #lastExit: ProxyStatus["lastExit"];
  #restartCount = 0;
  #backoffMs = MIN_BACKOFF_MS;
  #restartTimer: ReturnType<typeof setTimeout> | undefined;
  #nextRestartAt: number | undefined;
  #configError: string | undefined;
  #readiness: unknown;
  #routes: Record<string, RouteState> = {};
  #allInitialized = false;
  #pollTimer: ReturnType<typeof setInterval> | undefined;
  #stopping: Promise<void> | undefined;

  constructor(settings: Settings, store: ConfigStore, logs: LogBuffer) {

    this.#settings = settings;
    this.#store = store;
    this.#logs = logs;
  }

  status(): ProxyStatus {

    return {
      state: this.#state,
      pid: this.#child?.pid,
      startedAt: this.#startedAt === undefined ? undefined : new Date(this.#startedAt).toISOString(),
      lastExit: this.#lastExit,
      restartCount: this.#restartCount,
      nextRestartAt: this.#nextRestartAt === undefined ? undefined : new Date(this.#nextRestartAt).toISOString(),
      configError: this.#configError,
      readiness: this.#readiness,
      routes: this.#routes,
      startupFinished: this.#allInitialized
    };
  }

  async start(): Promise<void> {

    this.#clearRestartTimer();
    if(this.#child !== undefined) {
      return;
    }

    const snapshot = this.#store.read();
    if(snapshot.config === undefined) {
      this.#enterConfigError(`config.json is not valid JSON: ${snapshot.parseError ?? "unknown error"}`);
      return;
    }
    const checked = await this.#store.check(snapshot.config);
    if(checked.code !== 0) {
      this.#enterConfigError(checked.output === "" ? "mcp-proxy rejected config.json." : checked.output);
      return;
    }

    this.#configError = undefined;
    this.#state = "starting";
    this.#readiness = undefined;
    const args = ["-config", this.#store.path, "-log-level", this.#settings.logLevel];
    this.#logs.push("ui", `Starting mcp-proxy ${args.join(" ")}`);
    const child = spawn(this.#settings.proxyBin, args, { env: proxyEnv(this.#settings.dataDir), stdio: ["ignore", "pipe", "pipe"] });
    this.#child = child;
    this.#startedAt = Date.now();

    this.#routes = {};
    this.#allInitialized = false;
    const onLine = (line: string): void => {

      this.#logs.push("proxy", line);
      this.#onProxyLine(line);
    };
    const out = lineSplitter(onLine);
    const err = lineSplitter(onLine);
    child.stdout?.on("data", (chunk: Buffer) => out.write(chunk));
    child.stderr?.on("data", (chunk: Buffer) => err.write(chunk));
    child.on("error", (error) => {

      this.#logs.push("ui", `Could not start ${this.#settings.proxyBin}: ${error.message}`);
    });
    child.on("close", (code, signal) => {

      out.end();
      err.end();
      this.#onExit(child, code, signal);
    });
    this.#startPolling();
  }

  async stop(): Promise<void> {

    this.#clearRestartTimer();
    const child = this.#child;
    if(child === undefined) {
      if(this.#state !== "config_error") {
        this.#state = "stopped";
      }
      return;
    }
    if(this.#stopping !== undefined) {
      return this.#stopping;
    }
    this.#stopping = new Promise<void>((resolve) => {

      const killTimer = setTimeout(() => {

        this.#logs.push("ui", `mcp-proxy did not exit within ${STOP_GRACE_MS / 1000}s of SIGTERM, sending SIGKILL.`);
        child.kill("SIGKILL");
      }, STOP_GRACE_MS);
      child.once("close", () => {

        clearTimeout(killTimer);
        resolve();
      });
      child.kill("SIGTERM");
    });
    try {
      await this.#stopping;
    } finally {
      this.#stopping = undefined;
    }
  }

  async restart(reason: string): Promise<void> {

    this.#logs.push("ui", `Restarting mcp-proxy: ${reason}`);
    await this.stop();
    this.#backoffMs = MIN_BACKOFF_MS;
    await this.start();
  }

  #onExit(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {

    if(this.#child !== child) {
      return;
    }
    this.#child = undefined;
    this.#stopPolling();
    this.#readiness = undefined;
    this.#routes = {};
    this.#lastExit = { code, signal, at: new Date().toISOString() };
    const ranFor = this.#startedAt === undefined ? 0 : Date.now() - this.#startedAt;
    this.#startedAt = undefined;

    if(this.#stopping !== undefined) {
      this.#state = "stopped";
      this.#logs.push("ui", `mcp-proxy stopped (code ${String(code)}, signal ${String(signal)}).`);
      return;
    }

    if(ranFor >= STABLE_RUN_MS) {
      this.#backoffMs = MIN_BACKOFF_MS;
    }
    const delay = this.#backoffMs;
    this.#backoffMs = Math.min(this.#backoffMs * 2, MAX_BACKOFF_MS);
    this.#state = "crashed";
    this.#restartCount += 1;
    this.#nextRestartAt = Date.now() + delay;
    this.#logs.push("ui", `mcp-proxy exited unexpectedly (code ${String(code)}, signal ${String(signal)}). Starting it again in ${delay / 1000}s.`);
    this.#restartTimer = setTimeout(() => {

      this.#restartTimer = undefined;
      this.#nextRestartAt = undefined;
      void this.start();
    }, delay);
  }

  /**
   * Tracks which servers got a route, from the proxy's own startup lines
   * (upstream http.go, v1.8.0): "Handling requests" when a route is mounted,
   * "Failed to start client" when a server gave up. /_readyz cannot answer
   * this: it reports "ok" while a server that never connected has no route
   * (seen with mcp-server-fetch on 2026-12-19, and documented in upstream
   * docs/USAGE.md). Probing each route instead would put a request line in
   * the log every few seconds for every server.
   */
  #onProxyLine(line: string): void {

    const client = slogField(line, "client");
    if(line.includes("msg=\"Handling requests\"") && client !== undefined) {
      this.#routes[client] = { mounted: true, error: undefined };
    } else if(line.includes("msg=\"Failed to start client\"") && client !== undefined) {
      this.#routes[client] = { mounted: false, error: slogField(line, "err") };
    } else if(line.includes("msg=\"All clients initialized\"")) {
      this.#allInitialized = true;
    }
  }

  /** True once the proxy finished its startup pass, so a server with no route by then is not coming without a restart (unless it reconnects on its own). */
  get startupFinished(): boolean {

    return this.#allInitialized;
  }

  #enterConfigError(message: string): void {

    this.#state = "config_error";
    this.#configError = message;
    this.#logs.push("ui", `mcp-proxy was not started because its config is invalid: ${message}`);
  }

  #clearRestartTimer(): void {

    if(this.#restartTimer !== undefined) {
      clearTimeout(this.#restartTimer);
      this.#restartTimer = undefined;
      this.#nextRestartAt = undefined;
    }
  }

  #startPolling(): void {

    this.#stopPolling();
    const poll = async (): Promise<void> => {

      try {
        const response = await fetch(`http://127.0.0.1:${this.#settings.proxyPort}/_readyz`, { signal: AbortSignal.timeout(3_000) });
        this.#readiness = await response.json();
        if(this.#state === "starting") {
          this.#state = "running";
        }
      } catch {
        // Not listening yet, or busy. The next poll tries again; the state stays as it is.
        this.#readiness = undefined;
      }
    };
    this.#pollTimer = setInterval(() => void poll(), READY_POLL_MS);
    setTimeout(() => void poll(), 1_000);
  }

  #stopPolling(): void {

    if(this.#pollTimer !== undefined) {
      clearInterval(this.#pollTimer);
      this.#pollTimer = undefined;
    }
  }
}
