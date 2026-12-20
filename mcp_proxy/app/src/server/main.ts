/**
 * Entry point of the add-on container: starts mcp-proxy, keeps it running,
 * and serves the settings page to Home Assistant ingress.
 */

import { ConfigStore } from "./config.ts";
import { createUiServer } from "./http.ts";
import { LogBuffer } from "./logs.ts";
import { AuthorizeManager } from "./oauth.ts";
import { runProxyOnce } from "./run.ts";
import { loadSettings } from "./settings.ts";
import { ProxySupervisor } from "./supervisor.ts";

const settings = loadSettings();
const logs = new LogBuffer();
const store = new ConfigStore(settings);

const supervisor = new ProxySupervisor(settings, store, logs);
const authorize = new AuthorizeManager(settings, store.path, logs, async (server) => {

  await supervisor.restart(`signed in to ${server}`);
});

const versionRun = await runProxyOnce(settings.proxyBin, ["-version"], settings.dataDir, 5_000);
// The binary prints a commit hash, so the release tag the image was built from is passed in by the Dockerfile.
const proxyBuild = versionRun.code === 0 ? versionRun.output : "unknown";
const proxyVersion = process.env.MCP_PROXY_VERSION === undefined ? proxyBuild : `${process.env.MCP_PROXY_VERSION} (${proxyBuild.split("@")[0] ?? proxyBuild})`;

/**
 * The host side of the proxy port is whatever the user set in the add-on's
 * Network settings, which only the Supervisor knows. Asked lazily and cached,
 * because it only changes when the add-on restarts anyway.
 */
let hostPortCache: { value: number | undefined; at: number } | undefined;
async function hostPort(): Promise<number | undefined> {

  const token = process.env.SUPERVISOR_TOKEN;
  if(token === undefined || token === "") {
    return undefined;
  }
  if(hostPortCache !== undefined && Date.now() - hostPortCache.at < 60_000) {
    return hostPortCache.value;
  }
  let value: number | undefined;
  try {
    const response = await fetch("http://supervisor/addons/self/info", {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(3_000)
    });
    const body = await response.json() as { data?: { network?: Record<string, number | null> } };
    const mapped = body.data?.network?.[`${settings.proxyPort}/tcp`];
    value = typeof mapped === "number" ? mapped : undefined;
  } catch {
    // The page falls back to the container port and says so.
  }
  hostPortCache = { value, at: Date.now() };
  return value;
}

// The host port is not always the container port (9090 is often taken on the host), so the starter baseURL asks the Supervisor first.
if(store.ensure(await hostPort())) {
  logs.push("ui", `No config found, wrote a starter config with a generated auth token to ${store.path}.`);
}

const server = createUiServer({
  settings,
  store,
  supervisor,
  logs,
  authorize,
  proxyVersion,
  addonVersion: process.env.ADDON_VERSION ?? "dev",
  hostPort
});

server.listen(settings.uiPort, () => {

  logs.push("ui", `Settings page listening on port ${settings.uiPort}; mcp-proxy ${proxyVersion}; log level ${settings.logLevel}.`);
});

await supervisor.start();

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {

  if(shuttingDown) {
    return;
  }
  shuttingDown = true;
  logs.push("ui", `Received ${signal}, stopping mcp-proxy.`);
  authorize.cancel();
  await supervisor.stop();
  server.close();
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
