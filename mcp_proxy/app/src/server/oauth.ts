/**
 * Lets a user complete mcp-proxy's one-time OAuth sign-in (-authorize) from
 * the browser, although the proxy runs in a container with no browser.
 *
 * Upstream's flow opens a browser on the proxy's machine and waits for the
 * provider to redirect that browser to a loopback callback
 * (http://localhost:8090/oauth/callback by default). Here the browser is on
 * the user's phone or laptop, so the redirect lands on their own localhost
 * and fails to load. The address bar still holds the full callback URL with
 * the code and state, so the user pastes it into the UI and this module
 * replays it against the listener inside the container. Upstream's
 * alternative (a public https redirectUri behind a reverse proxy) needs
 * infrastructure most Home Assistant installs do not have.
 *
 * The sign-in URL is read from the authorize run's own log line
 * ("Opening browser for authorization", upstream oauth.go, v1.8.0), because
 * the binary offers no other way to hand it out.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { lineSplitter, type LogBuffer } from "./logs.ts";
import { proxyEnv } from "./run.ts";
import type { Settings } from "./settings.ts";

export type AuthorizeState = "starting" | "waiting_for_callback" | "completing" | "succeeded" | "failed" | "cancelled";

export interface AuthorizeStatus {

  server: string;
  state: AuthorizeState;
  authUrl: string | undefined;
  redirectUri: string | undefined;
  message: string | undefined;
  output: string[];
}

/** Upstream gives up on its own after a while; this bounds a forgotten run. */
const SESSION_TIMEOUT_MS = 10 * 60_000;

/**
 * Reads one key from a log/slog text line. Values with spaces, quotes or "="
 * (every URL with a query) are written with strconv.Quote, which JSON.parse
 * reads for the characters a URL can hold.
 */
export function slogField(line: string, key: string): string | undefined {

  const match = new RegExp(`(?:^|\\s)${key}=("(?:[^"\\\\]|\\\\.)*"|\\S+)`).exec(line);
  const raw = match?.[1];
  if(raw === undefined) {
    return undefined;
  }
  if(raw.startsWith("\"")) {
    try {
      return JSON.parse(raw) as string;
    } catch {
      return raw.slice(1, -1);
    }
  }
  return raw;
}

/**
 * Turns whatever the user pasted into the request to replay on the loopback
 * listener. Only the path and query are taken from it: the host is always the
 * listener's own, so a pasted URL cannot point this server at anything else.
 */
export function callbackTarget(pasted: string, listen: string): URL {

  let parsed: URL;
  try {
    parsed = new URL(pasted.trim());
  } catch {
    throw new Error("That is not a URL. Copy the whole address from the browser tab that failed to load after you approved access, starting with http.");
  }
  if(!parsed.searchParams.has("code") && !parsed.searchParams.has("error")) {
    throw new Error("The pasted URL has no code (or error) in it. Copy the address of the page the provider sent you to after you approved, not the sign-in page.");
  }
  const target = new URL(`http://${listen}`);
  target.pathname = parsed.pathname;
  target.search = parsed.search;
  return target;
}

class AuthorizeSession {

  readonly server: string;
  state: AuthorizeState = "starting";
  authUrl: string | undefined;
  redirectUri: string | undefined;
  listen: string | undefined;
  message: string | undefined;
  readonly output: string[] = [];
  readonly child: ChildProcess;
  readonly finished: Promise<number | null>;

  constructor(server: string, child: ChildProcess) {

    this.server = server;
    this.child = child;
    this.finished = new Promise((resolve) => child.on("close", (code) => resolve(code)));
  }

  status(): AuthorizeStatus {

    return {
      server: this.server,
      state: this.state,
      authUrl: this.authUrl,
      redirectUri: this.redirectUri,
      message: this.message,
      output: this.output.slice(-40)
    };
  }
}

export class AuthorizeManager {

  readonly #settings: Settings;
  readonly #logs: LogBuffer;
  readonly #configPath: string;
  readonly #onSuccess: (server: string) => Promise<void>;
  #session: AuthorizeSession | undefined;

  constructor(settings: Settings, configPath: string, logs: LogBuffer, onSuccess: (server: string) => Promise<void>) {

    this.#settings = settings;
    this.#configPath = configPath;
    this.#logs = logs;
    this.#onSuccess = onSuccess;
  }

  status(): AuthorizeStatus | undefined {

    return this.#session?.status();
  }

  start(server: string): AuthorizeStatus {

    const current = this.#session;
    if(current !== undefined && (current.state === "starting" || current.state === "waiting_for_callback" || current.state === "completing")) {
      // Only one listener can own the callback port.
      throw new Error(`A sign-in for "${current.server}" is still in progress. Finish or cancel it first.`);
    }

    const args = ["-config", this.#configPath, "-authorize", server];
    const child = spawn(this.#settings.proxyBin, args, { env: proxyEnv(this.#settings.dataDir), stdio: ["ignore", "pipe", "pipe"] });
    const session = new AuthorizeSession(server, child);
    this.#session = session;
    this.#logs.push("authorize", `Started sign-in for ${server}`);

    const onLine = (line: string): void => {

      session.output.push(line);
      this.#logs.push("authorize", line);
      if(line.includes("Opening browser for authorization")) {
        session.authUrl = slogField(line, "url");
      }
      if(line.includes("Waiting for authorization callback")) {
        session.redirectUri = slogField(line, "redirect_uri");
        session.listen = slogField(line, "listen");
        session.state = "waiting_for_callback";
      }
    };
    const out = lineSplitter(onLine);
    const err = lineSplitter(onLine);
    child.stdout?.on("data", (chunk: Buffer) => out.write(chunk));
    child.stderr?.on("data", (chunk: Buffer) => err.write(chunk));
    child.on("error", (error) => {

      session.state = "failed";
      session.message = `Could not run the sign-in: ${error.message}`;
    });

    const timeout = setTimeout(() => {

      if(session.child.exitCode === null) {
        session.message = "The sign-in was not finished within 10 minutes and was stopped. Start it again when ready.";
        session.child.kill("SIGTERM");
      }
    }, SESSION_TIMEOUT_MS);

    void session.finished.then(async (code) => {

      clearTimeout(timeout);
      out.end();
      err.end();
      if(session.state === "cancelled") {
        return;
      }
      if(code === 0) {
        session.state = "succeeded";
        session.message = "Signed in. The token is saved, and the proxy is restarting so the server's route is mounted.";
        await this.#onSuccess(server);
      } else {
        session.state = "failed";
        session.message ??= "The sign-in failed. The output below has the reason.";
      }
    });

    return session.status();
  }

  async complete(server: string, pastedUrl: string): Promise<AuthorizeStatus> {

    const session = this.#session;
    if(session === undefined || session.server !== server) {
      throw new Error(`No sign-in is running for "${server}". Start it first.`);
    }
    if(session.state !== "waiting_for_callback" || session.listen === undefined) {
      throw new Error(`The sign-in for "${server}" is not waiting for a callback (it is ${session.state}).`);
    }
    const target = callbackTarget(pastedUrl, session.listen);
    session.state = "completing";
    try {
      const response = await fetch(target, { signal: AbortSignal.timeout(15_000), redirect: "manual" });
      const body = (await response.text()).slice(0, 500);
      session.output.push(`Callback answered ${response.status}: ${body}`);
    } catch (error) {
      session.state = "waiting_for_callback";
      throw new Error(`The sign-in listener did not answer: ${(error as Error).message}`);
    }
    // The authorize run exchanges the code and exits; its exit decides success.
    await Promise.race([session.finished, new Promise((resolve) => setTimeout(resolve, 30_000))]);
    return session.status();
  }

  cancel(): void {

    const session = this.#session;
    if(session === undefined || session.child.exitCode !== null) {
      return;
    }
    session.state = "cancelled";
    session.message = "Cancelled.";
    session.child.kill("SIGTERM");
  }
}
