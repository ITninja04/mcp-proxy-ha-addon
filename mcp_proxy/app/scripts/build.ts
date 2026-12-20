/**
 * Builds what the add-on image runs: one Node bundle for the server and one
 * browser bundle for the page. The server is bundled for Node, not Bun,
 * because the upstream image already carries Node for npx-launched MCP
 * servers, and shipping a second runtime would add about 90 MB for nothing.
 */

import { cpSync, mkdirSync, rmSync } from "node:fs";

const out = new URL("../dist/", import.meta.url).pathname;
rmSync(out, { recursive: true, force: true });
mkdirSync(`${out}web`, { recursive: true });

const server = await Bun.build({ entrypoints: ["src/server/main.ts"], target: "node", format: "esm", outdir: out, naming: "server.js" });
const web = await Bun.build({ entrypoints: ["src/web/app.ts"], target: "browser", format: "esm", outdir: `${out}web`, naming: "app.js", minify: true });

for(const result of [server, web]) {
  if(!result.success) {
    for(const message of result.logs) {
      console.error(message);
    }
    process.exit(1);
  }
}

cpSync("src/web/index.html", `${out}web/index.html`);
cpSync("src/web/styles.css", `${out}web/styles.css`);
console.log(`Built ${out}server.js and ${out}web/`);
