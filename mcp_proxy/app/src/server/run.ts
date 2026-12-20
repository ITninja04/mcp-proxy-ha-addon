/**
 * Runs the mcp-proxy binary for one-shot jobs (-check-config, -doctor,
 * -auth-status) and returns what it printed.
 *
 * These run next to the live daemon, so they must never bind its port. The
 * three flags above all exit before the HTTP server starts (upstream main.go,
 * v1.8.0), which is why they are the only ones offered through this path.
 */

import { spawn } from "node:child_process";

export interface RunResult {

  code: number | null;
  output: string;
  timedOut: boolean;
}

export function proxyEnv(dataDir: string): NodeJS.ProcessEnv {

  // OAuth tokens go to <user config dir>/mcp-proxy/oauth. Pointing
  // XDG_CONFIG_HOME at /data keeps them in the add-on's persistent, backed up
  // storage instead of /root/.config, which is lost on every update.
  return { ...process.env, XDG_CONFIG_HOME: dataDir };
}

export function runProxyOnce(bin: string, args: string[], dataDir: string, timeoutMs: number): Promise<RunResult> {

  return new Promise((resolve) => {

    const child = spawn(bin, args, { env: proxyEnv(dataDir), stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let timedOut = false;
    const timer = setTimeout(() => {

      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {

      output += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {

      output += chunk.toString();
    });
    child.on("error", (error) => {

      clearTimeout(timer);
      resolve({ code: null, output: `Could not run ${bin}: ${error.message}`, timedOut });
    });
    child.on("close", (code) => {

      clearTimeout(timer);
      resolve({ code, output: output.trimEnd(), timedOut });
    });
  });
}
