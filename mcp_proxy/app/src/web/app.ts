/**
 * The MCP Proxy settings page.
 *
 * Every edit goes into a draft copy of the config. Nothing reaches the proxy
 * until Save, and Save is checked by the real mcp-proxy binary before the file
 * is replaced, so the page never has to be the authority on what is valid. The
 * inline checks here only catch mistakes early.
 *
 * Inputs write straight into the draft and do not re-render the page, so the
 * cursor never jumps while typing. Only structural changes (adding a row,
 * switching transport, changing tabs) rebuild the view.
 */

import { h, icon, ICONS, replace } from "./dom.ts";
import {
  child,
  clone,
  durationError,
  effectiveTokens,
  endpointFor,
  importServers,
  isObject,
  randomToken,
  renameKey,
  serverNameError,
  setOrDelete,
  setTransport,
  transportOf,
  uniqueName,
  withoutEmptyOptions,
  type Json,
  type JsonObject,
  type Transport
} from "./model.ts";

interface ProxyStatus {

  state: "starting" | "running" | "stopped" | "crashed" | "config_error";
  startedAt?: string;
  restartCount: number;
  nextRestartAt?: string;
  configError?: string;
  readiness?: { status?: string; unhealthy?: string[]; serverCount?: number };
  routes: Record<string, { mounted: boolean; error?: string }>;
  startupFinished: boolean;
}

interface AuthorizeStatus {

  server: string;
  state: "starting" | "waiting_for_callback" | "completing" | "succeeded" | "failed" | "cancelled";
  authUrl?: string;
  redirectUri?: string;
  message?: string;
  output: string[];
}

interface StateResponse {

  config?: JsonObject;
  configText?: string;
  parseError?: string;
  revision: string;
  configPath: string;
  proxy: ProxyStatus;
  authorize?: AuthorizeStatus;
  proxyPort: number;
  hostPort?: number;
  proxyVersion: string;
  addonVersion: string;
  logLevel: string;
}

interface LogLine {

  seq: number;
  at: string;
  source: "proxy" | "ui" | "authorize";
  text: string;
}

type Tab = "servers" | "proxy" | "logs" | "json" | "diagnostics";

interface Banner {

  kind: "error" | "ok" | "info";
  text: string;
  detail?: string | undefined;
}

const state = {
  loaded: undefined as StateResponse | undefined,
  saved: {} as JsonObject,
  draft: {} as JsonObject,
  tab: "servers" as Tab,
  editing: undefined as string | undefined,
  importing: false,
  banner: undefined as Banner | undefined,
  saving: false,
  proxy: undefined as ProxyStatus | undefined,
  authorize: undefined as AuthorizeStatus | undefined,
  logs: [] as LogLine[],
  logSeq: 0,
  logFilter: "",
  logFollow: true,
  diagnostics: undefined as { title: string; output: string; running: boolean } | undefined
};

const root = document.getElementById("app") as HTMLElement;
const els = {
  header: h("header", { class: "topbar" }),
  tabs: h("nav", { class: "tabs", "aria-label": "Sections" }),
  banner: h("div", { class: "banner-slot" }),
  main: h("main", { class: "content" }),
  savebar: h("div", { class: "savebar-slot" })
};

// Section: API

async function api<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {

  const response = await fetch(path, {
    method: init?.method ?? "GET",
    headers: init?.body === undefined ? {} : { "content-type": "application/json" },
    body: init?.body === undefined ? null : JSON.stringify(init.body),
    cache: "no-store"
  });
  const body = await response.json().catch(() => ({})) as { error?: string; detail?: string };
  if(!response.ok) {
    const error = new Error(body.error ?? `Request failed with ${response.status}.`) as Error & { detail?: string | undefined };
    error.detail = body.detail;
    throw error;
  }
  return body as T;
}

// Section: helpers

function servers(): JsonObject {

  return child(state.draft, "mcpServers");
}

function proxySection(): JsonObject {

  return child(state.draft, "mcpProxy");
}

function isDirty(): boolean {

  return JSON.stringify(withoutEmptyOptions(state.draft)) !== JSON.stringify(withoutEmptyOptions(state.saved));
}

function changed(): void {

  renderSaveBar();
}

let bannerTimer: ReturnType<typeof setTimeout> | undefined;

function setBanner(banner: Banner | undefined): void {

  state.banner = banner;
  renderBanner();
  clearTimeout(bannerTimer);
  // Confirmations clear themselves; errors stay until dismissed, since they may need reading twice.
  if(banner?.kind === "ok") {
    bannerTimer = setTimeout(() => setBanner(undefined), 6000);
  }
}

function str(value: Json | undefined): string {

  return typeof value === "string" ? value : "";
}

async function copy(text: string, what: string): Promise<void> {

  try {
    await navigator.clipboard.writeText(text);
    setBanner({ kind: "ok", text: `Copied ${what}.` });
  } catch {
    // Ingress runs in an iframe, where some browsers block the clipboard API.
    window.prompt(`Copy ${what}:`, text);
  }
}

function clientHost(): string {

  const port = state.loaded?.hostPort ?? state.loaded?.proxyPort ?? 9090;
  return `http://${window.location.hostname}:${port}`;
}

// Section: form fields

interface FieldOptions {

  label: string;
  help?: string;
  placeholder?: string;
  mono?: boolean;
  secret?: boolean;
  check?: (value: string) => string | undefined;
  readonly?: boolean;
}

function field(options: FieldOptions, control: HTMLElement, error?: HTMLElement): HTMLElement {

  return h("label", { class: "field" },
    h("span", { class: "field-label" }, options.label),
    control,
    error,
    options.help === undefined ? null : h("span", { class: "field-help" }, options.help));
}

function secretToggle(input: HTMLInputElement): HTMLButtonElement {

  const button = h("button", { type: "button", class: "icon-button", title: "Show or hide" }, icon(ICONS.eye, "Show"));
  button.addEventListener("click", (event) => {

    event.preventDefault();
    const hidden = input.type === "password";
    input.type = hidden ? "text" : "password";
    button.replaceChildren(icon(hidden ? ICONS.eyeOff : ICONS.eye, hidden ? "Hide" : "Show"));
  });
  return button;
}

function textInput(options: FieldOptions, value: string, onValue: (value: string) => void): HTMLElement {

  const input = h("input", {
    type: options.secret === true ? "password" : "text",
    value,
    placeholder: options.placeholder,
    class: options.mono === true ? "mono" : undefined,
    spellcheck: "false",
    autocomplete: "off",
    readonly: options.readonly
  });
  const error = h("span", { class: "field-error", role: "alert" });
  const validate = (): void => {

    const message = options.check?.(input.value);
    error.textContent = message ?? "";
    input.classList.toggle("invalid", message !== undefined);
  };
  input.addEventListener("input", () => {

    onValue(input.value);
    validate();
    changed();
  });
  validate();
  const control = options.secret === true ? h("span", { class: "input-row" }, input, secretToggle(input)) : input;
  return field(options, control, error);
}

function textValue(target: JsonObject, key: string, options: FieldOptions): HTMLElement {

  return textInput(options, str(target[key]), (value) => setOrDelete(target, key, value));
}

function selectInput(options: FieldOptions, choices: Array<[string, string]>, value: string, onValue: (value: string) => void): HTMLElement {

  const select = h("select", null, choices.map(([key, label]) => h("option", { value: key, selected: key === value }, label)));
  select.addEventListener("change", () => {

    onValue(select.value);
    changed();
  });
  return field(options, select);
}

function toggle(label: string, help: string | undefined, checked: boolean, onValue: (value: boolean) => void): HTMLElement {

  const input = h("input", { type: "checkbox", checked, role: "switch" });
  input.addEventListener("change", () => {

    onValue(input.checked);
    changed();
  });
  return h("label", { class: "toggle" },
    input,
    h("span", { class: "toggle-text" },
      h("span", { class: "field-label" }, label),
      help === undefined ? null : h("span", { class: "field-help" }, help)));
}

/**
 * Per-server booleans can be left unset to follow the proxy-wide default, and
 * upstream treats "unset" and "false" differently, so they get three states.
 */
function inheritSelect(target: JsonObject, key: string, label: string, help: string, inherited: boolean): HTMLElement {

  const current = target[key];
  const value = current === true ? "on" : current === false ? "off" : "inherit";
  return selectInput({ label, help }, [
    ["inherit", `Proxy default (${inherited ? "on" : "off"})`],
    ["on", "On"],
    ["off", "Off"]
  ], value, (choice) => {

    if(choice === "inherit") {
      delete target[key];
    } else {
      target[key] = choice === "on";
    }
  });
}

function listEditor(options: FieldOptions & { addLabel: string; generate?: boolean }, get: () => string[], set: (values: string[]) => void): HTMLElement {

  const container = h("div", { class: "list-editor" });
  const draw = (): void => {

    const values = get();
    const rows = values.map((value, index) => {

      const input = h("input", {
        type: options.secret === true ? "password" : "text",
        value,
        class: options.mono === true ? "mono" : undefined,
        placeholder: options.placeholder,
        spellcheck: "false",
        autocomplete: "off",
        "aria-label": `${options.label} ${index + 1}`
      });
      input.addEventListener("input", () => {

        const next = get();
        next[index] = input.value;
        set(next);
        changed();
      });
      const remove = h("button", { type: "button", class: "icon-button", title: "Remove" }, icon(ICONS.close, "Remove"));
      remove.addEventListener("click", () => {

        const next = get();
        next.splice(index, 1);
        set(next);
        draw();
        changed();
      });
      return h("div", { class: "list-row" }, input, options.secret === true ? secretToggle(input) : null, remove);
    });
    const add = h("button", { type: "button", class: "text-button" }, icon(ICONS.plus), options.addLabel);
    add.addEventListener("click", () => {

      set([...get(), ""]);
      draw();
      changed();
      const inputs = container.querySelectorAll("input");
      inputs[inputs.length - 1]?.focus();
    });
    const generate = options.generate === true
      ? h("button", { type: "button", class: "text-button", onClick: () => {

        set([...get(), randomToken()]);
        draw();
        changed();
      } }, icon(ICONS.key), "Generate token")
      : null;
    replace(container, rows.length === 0 ? h("p", { class: "empty-row" }, "None") : rows, h("div", { class: "row-actions" }, add, generate));
  };
  draw();
  return h("div", { class: "field" },
    h("span", { class: "field-label" }, options.label),
    container,
    options.help === undefined ? null : h("span", { class: "field-help" }, options.help));
}

function stringList(target: JsonObject, key: string): () => string[] {

  return () => {

    const value = target[key];
    return Array.isArray(value) ? value.map((item) => String(item)) : [];
  };
}

function kvEditor(options: FieldOptions & { addLabel: string; keyPlaceholder: string }, target: JsonObject, key: string): HTMLElement {

  const container = h("div", { class: "list-editor" });
  const pairs = (): Array<[string, string]> => {

    const value = target[key];
    return isObject(value) ? Object.entries(value).map(([k, v]) => [k, String(v)]) : [];
  };
  // Rows are edited as an ordered list and written back whole, so typing a key that matches another row does not eat that row mid-edit.
  let rows = pairs();
  const write = (): void => {

    const result: JsonObject = {};
    for(const [k, v] of rows) {
      if(k !== "") {
        result[k] = v;
      }
    }
    setOrDelete(target, key, result);
    changed();
  };
  const draw = (): void => {

    const lines = rows.map((pair, index) => {

      const keyInput = h("input", { type: "text", value: pair[0], placeholder: options.keyPlaceholder, class: "mono key", spellcheck: "false", autocomplete: "off", "aria-label": "Name" });
      const valueInput = h("input", {
        type: options.secret === true ? "password" : "text",
        value: pair[1],
        placeholder: options.placeholder,
        class: "mono",
        spellcheck: "false",
        autocomplete: "off",
        "aria-label": "Value"
      });
      keyInput.addEventListener("input", () => {

        pair[0] = keyInput.value;
        write();
      });
      valueInput.addEventListener("input", () => {

        pair[1] = valueInput.value;
        write();
      });
      const remove = h("button", { type: "button", class: "icon-button", title: "Remove" }, icon(ICONS.close, "Remove"));
      remove.addEventListener("click", () => {

        rows.splice(index, 1);
        write();
        draw();
      });
      return h("div", { class: "list-row kv" }, keyInput, valueInput, options.secret === true ? secretToggle(valueInput) : null, remove);
    });
    const add = h("button", { type: "button", class: "text-button" }, icon(ICONS.plus), options.addLabel);
    add.addEventListener("click", () => {

      rows = [...rows, ["", ""]];
      draw();
      const inputs = container.querySelectorAll<HTMLInputElement>("input.key");
      inputs[inputs.length - 1]?.focus();
    });
    replace(container, lines.length === 0 ? h("p", { class: "empty-row" }, "None") : lines, h("div", { class: "row-actions" }, add));
  };
  draw();
  return h("div", { class: "field" },
    h("span", { class: "field-label" }, options.label),
    container,
    options.help === undefined ? null : h("span", { class: "field-help" }, options.help));
}

function filterEditor(options: JsonObject, key: string, label: string, what: string, inheritedNote: string | undefined): HTMLElement {

  const container = h("div", { class: "filter" });
  const draw = (): void => {

    const filter = isObject(options[key]) ? options[key] : undefined;
    const mode = filter === undefined ? "none" : str(filter.mode) === "allow" ? "allow" : "block";
    const select = selectInput({ label, ...(inheritedNote === undefined ? {} : { help: inheritedNote }) }, [
      ["none", inheritedNote === undefined ? `Expose every ${what}` : "Proxy default"],
      ["allow", `Only the ${what}s listed`],
      ["block", `Every ${what} except the ones listed`]
    ], mode, (choice) => {

      if(choice === "none") {
        delete options[key];
      } else {
        const next = isObject(options[key]) ? options[key] : {};
        next.mode = choice;
        if(!Array.isArray(next.list)) {
          next.list = [];
        }
        options[key] = next;
      }
      draw();
    });
    const list = filter === undefined
      ? null
      : listEditor({ label: `${what[0]?.toUpperCase() ?? ""}${what.slice(1)} names`, addLabel: `Add ${what}`, mono: true, placeholder: what === "resource" ? "repo://{owner}/{repo} or a name" : `${what}_name` },
        stringList(filter, "list"),
        (values) => {

          filter.list = values;
        });
    replace(container, select, list);
  };
  draw();
  return container;
}

// Section: chrome

function statusSummary(): { tone: string; text: string } {

  const proxy = state.proxy;
  if(proxy === undefined) {
    return { tone: "muted", text: "Unknown" };
  }
  if(proxy.state === "config_error") {
    return { tone: "bad", text: "Config error" };
  }
  if(proxy.state === "crashed") {
    const seconds = proxy.nextRestartAt === undefined ? 0 : Math.max(0, Math.round((Date.parse(proxy.nextRestartAt) - Date.now()) / 1000));
    return { tone: "bad", text: `Exited, retrying in ${seconds}s` };
  }
  if(proxy.state === "stopped") {
    return { tone: "muted", text: "Stopped" };
  }
  const readiness = proxy.readiness?.status;
  if(proxy.state === "starting" || readiness === "initializing" || readiness === undefined) {
    return { tone: "warn", text: "Starting" };
  }
  if(readiness === "ok") {
    return { tone: "good", text: "Running" };
  }
  if(readiness === "degraded") {
    return { tone: "warn", text: `Degraded: ${(proxy.readiness?.unhealthy ?? []).join(", ")}` };
  }
  if(readiness === "unavailable") {
    return { tone: "warn", text: "Running, no server connected" };
  }
  return { tone: "warn", text: readiness };
}

function renderHeader(): void {

  const summary = statusSummary();
  const restart = h("button", { type: "button", class: "button subtle", title: "Restart mcp-proxy with the saved config" }, icon(ICONS.restart), "Restart");
  restart.addEventListener("click", () => {

    restart.disabled = true;
    api<{ proxy: ProxyStatus }>("api/proxy/restart", { method: "POST", body: {} })
      .then((result) => {

        state.proxy = result.proxy;
        renderHeader();
      })
      .catch((error: Error) => setBanner({ kind: "error", text: error.message }));
  });
  replace(els.header,
    h("div", { class: "title" },
      h("h1", null, "MCP Proxy"),
      h("span", { class: "versions" }, `add-on ${state.loaded?.addonVersion ?? ""}, mcp-proxy ${state.loaded?.proxyVersion ?? ""}`)),
    h("div", { class: "header-actions" },
      h("span", { class: `pill ${summary.tone}`, role: "status" }, h("span", { class: "dot" }), summary.text),
      restart));
}

function renderTabs(): void {

  const tabs: Array<[Tab, string]> = [["servers", "Servers"], ["proxy", "Proxy"], ["json", "JSON"], ["logs", "Logs"], ["diagnostics", "Diagnostics"]];
  replace(els.tabs, tabs.map(([key, label]) => {

    const button = h("button", { type: "button", class: key === state.tab ? "tab active" : "tab", "aria-current": key === state.tab ? "page" : undefined }, label);
    button.addEventListener("click", () => {

      if(state.tab === "json" && key !== "json" && !applyJsonEditor()) {
        return;
      }
      state.tab = key;
      state.editing = undefined;
      state.importing = false;
      renderTabs();
      renderMain();
    });
    return button;
  }));
}

function renderBanner(): void {

  const banner = state.banner;
  if(banner === undefined) {
    replace(els.banner);
    return;
  }
  const dismiss = h("button", { type: "button", class: "icon-button", title: "Dismiss" }, icon(ICONS.close, "Dismiss"));
  dismiss.addEventListener("click", () => setBanner(undefined));
  replace(els.banner, h("div", { class: `banner ${banner.kind}`, role: banner.kind === "error" ? "alert" : "status" },
    h("div", { class: "banner-body" },
      h("p", null, banner.text),
      banner.detail === undefined || banner.detail === "" ? null : h("pre", null, banner.detail)),
    dismiss));
}

function renderSaveBar(): void {

  if(!isDirty()) {
    replace(els.savebar);
    return;
  }
  const discard = h("button", { type: "button", class: "button subtle" }, "Discard");
  discard.addEventListener("click", () => {

    state.draft = clone(state.saved);
    state.editing = state.editing !== undefined && state.editing in servers() ? state.editing : undefined;
    renderMain();
    renderSaveBar();
  });
  const save = h("button", { type: "button", class: "button primary", disabled: state.saving }, state.saving ? "Saving" : "Save and restart proxy");
  save.addEventListener("click", () => void saveConfig());
  replace(els.savebar, h("div", { class: "savebar" },
    h("span", null, "Unsaved changes. The proxy keeps running the saved config until you save."),
    h("div", { class: "savebar-actions" }, discard, save)));
}

async function saveConfig(): Promise<void> {

  if(state.tab === "json" && !applyJsonEditor()) {
    return;
  }
  state.saving = true;
  renderSaveBar();
  try {
    const result = await api<{ revision: string; notices: string[]; proxy: ProxyStatus }>("api/config", {
      method: "PUT",
      body: { config: withoutEmptyOptions(state.draft), revision: state.loaded?.revision ?? "" }
    });
    if(state.loaded !== undefined) {
      state.loaded.revision = result.revision;
    }
    // The server may have adjusted the config (mcpProxy.addr), so take its version as the saved one.
    const fresh = await api<StateResponse>("api/state");
    state.loaded = fresh;
    state.saved = clone(fresh.config ?? {});
    state.draft = clone(fresh.config ?? {});
    state.proxy = fresh.proxy;
    setBanner({ kind: "ok", text: result.notices.length === 0 ? "Saved. mcp-proxy is restarting with the new config." : `Saved. ${result.notices.join(" ")}` });
  } catch (error) {
    setBanner({ kind: "error", text: (error as Error).message, detail: (error as Error & { detail?: string }).detail });
  } finally {
    state.saving = false;
    renderHeader();
    renderMain();
    renderSaveBar();
  }
}

// Section: servers tab

function serverStatus(name: string, server: JsonObject): { tone: string; text: string } {

  const options = isObject(server.options) ? server.options : {};
  if(options.disabled === true) {
    return { tone: "muted", text: "Disabled" };
  }
  const proxy = state.proxy;
  if(proxy === undefined || proxy.state !== "running") {
    return { tone: "muted", text: "Proxy not running" };
  }
  if(!(name in (isObject(state.saved.mcpServers) ? state.saved.mcpServers : {}))) {
    return { tone: "muted", text: "Not saved yet" };
  }
  if((proxy.readiness?.unhealthy ?? []).includes(name)) {
    return { tone: "bad", text: "Not answering" };
  }
  const route = proxy.routes[name];
  if(route?.mounted === true) {
    return { tone: "good", text: "Connected" };
  }
  if(route?.mounted === false) {
    return { tone: "bad", text: "Failed to start" };
  }
  return proxy.startupFinished ? { tone: "warn", text: "Not connected yet" } : { tone: "warn", text: "Connecting" };
}

function summaryOf(server: JsonObject): string {

  if(transportOf(server) === "stdio") {
    const args = Array.isArray(server.args) ? server.args.map(String).join(" ") : "";
    return `${str(server.command)} ${args}`.trim();
  }
  return str(server.url);
}

const TRANSPORT_LABEL: Record<Transport, string> = { "stdio": "Command", "streamable-http": "HTTP", "sse": "SSE" };

/**
 * Says so when the Public URL points at a port other than the one the add-on
 * is published on, which is the usual reason every client gets connection
 * refused. Only possible when the Supervisor reported the host port.
 */
function portMismatch(): HTMLElement | null {

  const hostPort = state.loaded?.hostPort;
  const base = str(proxySection().baseURL);
  if(hostPort === undefined || base === "") {
    return null;
  }
  let port: string;
  try {
    const url = new URL(base);
    port = url.port === "" ? (url.protocol === "https:" ? "443" : "80") : url.port;
  } catch {
    return null;
  }
  // A reverse proxy in front (https, or a hostname on 80/443) legitimately uses another port.
  if(port === String(hostPort) || port === "443" || port === "80") {
    return null;
  }
  return h("div", { class: "banner info" }, h("div", { class: "banner-body" },
    h("p", null, `The Public URL uses port ${port}, but this add-on is published on port ${hostPort}. Clients using the URLs shown here will not connect. Fix it on the Proxy tab.`)));
}

function renderServerList(): HTMLElement {

  const entries = Object.entries(servers()).filter((entry): entry is [string, JsonObject] => isObject(entry[1]));
  const add = h("button", { type: "button", class: "button primary" }, icon(ICONS.plus), "Add server");
  add.addEventListener("click", () => {

    const name = uniqueName("new-server", Object.keys(servers()));
    servers()[name] = { command: "" };
    state.editing = name;
    renderMain();
    changed();
  });
  const importButton = h("button", { type: "button", class: "button subtle" }, icon(ICONS.import), "Import from a client config");
  importButton.addEventListener("click", () => {

    state.importing = true;
    renderMain();
  });

  const cards = entries.map(([name, server]) => {

    const status = serverStatus(name, server);
    const card = h("button", { type: "button", class: "server-card" },
      h("span", { class: "server-main" },
        h("span", { class: "server-name" }, name),
        h("span", { class: "server-summary mono" }, summaryOf(server) || "Not set up yet")),
      h("span", { class: "badge" }, TRANSPORT_LABEL[transportOf(server)]),
      h("span", { class: `pill small ${status.tone}` }, h("span", { class: "dot" }), status.text));
    card.addEventListener("click", () => {

      state.editing = name;
      renderMain();
    });
    return card;
  });

  return h("section", null,
    portMismatch(),
    h("div", { class: "section-head" },
      h("div", null,
        h("h2", null, "Servers"),
        h("p", { class: "muted" }, "Each server below is published by the proxy at its own URL. Clients connect to that URL with one of the proxy's bearer tokens.")),
      h("div", { class: "head-actions" }, importButton, add)),
    cards.length === 0
      ? h("div", { class: "empty" },
        icon(ICONS.server),
        h("p", null, "No servers yet."),
        h("p", { class: "muted" }, "Add one by hand, or import the mcpServers block from Claude Desktop, Claude Code or Cursor."))
      : h("div", { class: "server-list" }, cards));
}

function renderImport(): HTMLElement {

  const textarea = h("textarea", { class: "mono", rows: 14, spellcheck: "false", placeholder: "{\n  \"mcpServers\": {\n    \"fetch\": { \"command\": \"uvx\", \"args\": [\"mcp-server-fetch\"] }\n  }\n}" });
  const back = h("button", { type: "button", class: "text-button" }, icon(ICONS.back), "Back to servers");
  back.addEventListener("click", () => {

    state.importing = false;
    renderMain();
  });
  const go = h("button", { type: "button", class: "button primary" }, "Add these servers");
  go.addEventListener("click", () => {

    try {
      const result = importServers(state.draft, textarea.value);
      state.importing = false;
      const skipped = result.skipped.length === 0 ? "" : ` Skipped ${result.skipped.join(", ")}: no command or url.`;
      setBanner({ kind: result.added.length === 0 ? "error" : "info", text: `Added ${result.added.length} server(s): ${result.added.join(", ") || "none"}. Review them, then save.${skipped}` });
      renderMain();
      changed();
    } catch (error) {
      setBanner({ kind: "error", text: (error as Error).message });
    }
  });
  return h("section", { class: "card" },
    back,
    h("h2", null, "Import servers"),
    h("p", { class: "muted" }, "Paste a config from Claude Desktop (claude_desktop_config.json), Claude Code (.mcp.json) or Cursor (mcp.json). Commands, arguments, environment, URLs and headers are copied. A name that is already taken gets a number added."),
    textarea,
    h("div", { class: "form-actions" }, go));
}

function renderServerEditor(name: string): HTMLElement {

  const server = servers()[name];
  if(!isObject(server)) {
    state.editing = undefined;
    return renderServerList();
  }
  const transport = transportOf(server);
  const options = child(server, "options");
  const proxyOptions = isObject(proxySection().options) ? proxySection().options as JsonObject : {};

  const back = h("button", { type: "button", class: "text-button" }, icon(ICONS.back), "All servers");
  back.addEventListener("click", () => {

    state.editing = undefined;
    renderMain();
  });

  const remove = h("button", { type: "button", class: "button danger" }, icon(ICONS.delete), "Remove server");
  remove.addEventListener("click", () => {

    if(!window.confirm(`Remove "${name}"? It is removed from the proxy when you save.`)) {
      return;
    }
    delete servers()[name];
    state.editing = undefined;
    renderMain();
    changed();
  });

  // The name is committed on blur, not per keystroke, because it is the key of the server object.
  const nameInput = h("input", { type: "text", value: name, class: "mono", spellcheck: "false", autocomplete: "off" });
  const nameError = h("span", { class: "field-error", role: "alert" });
  const others = Object.keys(servers()).filter((other) => other !== name);
  nameInput.addEventListener("input", () => {

    const message = serverNameError(nameInput.value, others);
    nameError.textContent = message ?? "";
    nameInput.classList.toggle("invalid", message !== undefined);
  });
  nameInput.addEventListener("change", () => {

    const next = nameInput.value;
    if(next === name || serverNameError(next, others) !== undefined) {
      return;
    }
    renameKey(servers(), name, next);
    state.editing = next;
    renderMain();
    changed();
  });

  const transportSelect = selectInput({ label: "Type", help: "How the proxy reaches this server." }, [
    ["stdio", "Run a command (stdio)"],
    ["streamable-http", "Remote URL (streamable HTTP)"],
    ["sse", "Remote URL (SSE, older servers)"]
  ], transport, (choice) => {

    setTransport(server, choice as Transport);
    renderMain();
  });

  const connection: HTMLElement[] = [];
  if(transport === "stdio") {
    connection.push(
      textValue(server, "command", { label: "Command", placeholder: "npx", mono: true, help: "npx (Node) and uvx (Python) are installed in the add-on. Packages download on first start, so the first connect can take a minute." }),
      listEditor({ label: "Arguments", addLabel: "Add argument", mono: true, placeholder: "-y" }, stringList(server, "args"), (values) => setOrDelete(server, "args", values)),
      kvEditor({ label: "Environment", addLabel: "Add variable", keyPlaceholder: "API_KEY", placeholder: "value", secret: true, help: "Values are hidden here but stored in plain text in config.json. ${NAME} is replaced with the add-on's own environment variable of that name." }, server, "env")
    );
  } else {
    connection.push(
      textValue(server, "url", {
        label: "URL",
        placeholder: transport === "sse" ? "https://example.com/sse" : "https://example.com/mcp",
        mono: true,
        check: (value) => value === "" || /^https?:\/\/[^/]+/.test(value) ? undefined : "Use a full http:// or https:// URL."
      }),
      kvEditor({ label: "Headers", addLabel: "Add header", keyPlaceholder: "Authorization", placeholder: "Bearer <token>", secret: true, help: "Put credentials here rather than in the URL, so they stay out of access logs." }, server, "headers")
    );
  }
  connection.push(textValue(server, "timeout", { label: "Request timeout", placeholder: "60s", mono: true, check: durationError, help: "Longest a single request may take. Worth setting for commands: one stuck request otherwise blocks every caller of this server." }));

  const oauthSection = transport === "stdio" ? null : renderOAuth(name, server);

  const tokenInherited = !Array.isArray(options.authTokens);
  const tokens = effectiveTokens(state.draft, server);
  const endpoint = endpointFor(state.draft, name);
  const clientSnippet = JSON.stringify({ [name]: { type: "http", url: endpoint, ...(tokens[0] === undefined ? {} : { headers: { Authorization: `Bearer ${tokens[0]}` } }) } }, null, 2);

  const ownTokens = toggle("Use its own tokens", "Off: any of the proxy's default tokens works for this server.", !tokenInherited, (on) => {

    if(on) {
      options.authTokens = [];
    } else {
      delete options.authTokens;
    }
    renderMain();
  });

  const editorStatus = serverStatus(name, server);
  const route = state.proxy?.routes[name];
  const routeError = route?.mounted === false ? route.error ?? "No reason was logged." : undefined;

  return h("section", { class: "editor" },
    h("div", { class: "editor-head" }, back, remove),
    h("div", { class: "card" },
      h("div", { class: "card-title" },
        h("h2", null, name),
        h("span", { class: `pill small ${editorStatus.tone}` }, h("span", { class: "dot" }), editorStatus.text)),
      routeError === undefined
        ? null
        : h("div", { class: "banner error" }, h("div", { class: "banner-body" },
          h("p", null, "The proxy could not start this server. Its last error:"),
          h("pre", null, routeError),
          /authoriz/i.test(routeError) && transport !== "stdio"
            ? h("p", null, isObject(server.oauth) ? "It needs a sign-in: use Sign in under OAuth sign-in below." : "It may need a sign-in: turn on Requires OAuth sign-in below, save, then sign in.")
            : null)),
      h("div", { class: "endpoint" },
        h("span", { class: "field-label" }, "Clients connect to"),
        h("div", { class: "copy-row" },
          h("code", null, endpoint),
          h("button", { type: "button", class: "icon-button", title: "Copy URL", onClick: () => void copy(endpoint, "the URL") }, icon(ICONS.copy, "Copy URL")),
          h("button", { type: "button", class: "text-button", onClick: () => void copy(clientSnippet, "a client config entry") }, "Copy client config"))),
      field({ label: "Name", help: "Part of the URL. Letters, numbers, - and _ are safe." }, nameInput, nameError),
      toggle("Enabled", "A disabled server stays in the config but is not started.", options.disabled !== true, (on) => {

        if(on) {
          delete options.disabled;
        } else {
          options.disabled = true;
        }
      })),
    h("div", { class: "card" },
      h("h3", null, "Connection"),
      transportSelect,
      connection),
    oauthSection,
    h("div", { class: "card" },
      h("h3", null, "Access"),
      ownTokens,
      tokenInherited
        ? h("p", { class: "muted" }, tokens.length === 0 ? "The proxy has no default tokens, so this server is open to anyone who can reach the port." : `${tokens.length === 1 ? "The proxy's default token applies" : `${tokens.length} default tokens apply`}. Change them on the Proxy tab.`)
        : listEditor({ label: "Tokens for this server", addLabel: "Add token", secret: true, mono: true, generate: true, help: "Clients send one as Authorization: Bearer <token>. Leaving the list empty makes this server open." }, stringList(options, "authTokens"), (values) => {

          options.authTokens = values;
        })),
    h("div", { class: "card" },
      h("h3", null, "Filters"),
      h("p", { class: "muted" }, "Hide part of what this server offers. Tool names appear in the logs as \"Adding tool <name>\" when it connects."),
      filterEditor(options, "toolFilter", "Tools", "tool", isObject(proxyOptions.toolFilter) ? "Leave on Proxy default to use the filter set on the Proxy tab." : undefined),
      filterEditor(options, "promptFilter", "Prompts", "prompt", isObject(proxyOptions.promptFilter) ? "Leave on Proxy default to use the filter set on the Proxy tab." : undefined),
      filterEditor(options, "resourceFilter", "Resources", "resource", isObject(proxyOptions.resourceFilter) ? "Leave on Proxy default to use the filter set on the Proxy tab." : undefined)),
    h("details", { class: "card" },
      h("summary", null, h("h3", null, "Advanced")),
      inheritSelect(options, "autoReconnect", "Reconnect on its own", "Retry a server that is down at startup and rebuild a dropped connection, instead of waiting for a proxy restart.", proxyOptions.autoReconnect === true),
      inheritSelect(options, "logEnabled", "Log requests", "Log each request to this server.", proxyOptions.logEnabled === true),
      inheritSelect(options, "panicIfInvalid", "Stop the proxy if it fails", "On: a failure to start this server stops the whole proxy.", proxyOptions.panicIfInvalid === true),
      textValue(options, "pingInterval", { label: "Health check interval", placeholder: str(proxyOptions.pingInterval) || "30s", mono: true, check: durationError }),
      textValue(options, "reconnectInterval", { label: "Retry interval", placeholder: str(proxyOptions.reconnectInterval) || "15s", mono: true, check: durationError, help: "Gap between attempts while the server is unreachable at startup. Only used with Reconnect on its own." })));
}

function renderOAuth(name: string, server: JsonObject): HTMLElement {

  const enabled = isObject(server.oauth);
  const section = h("div", { class: "card" }, h("h3", null, "OAuth sign-in"));
  section.append(toggle("Requires OAuth sign-in", "For hosted servers that only accept a signed-in user (Notion, for example), not a fixed token.", enabled, (on) => {

    if(on) {
      server.oauth = {};
    } else {
      delete server.oauth;
    }
    renderMain();
  }));
  if(!enabled) {
    return section;
  }
  const oauth = server.oauth as JsonObject;
  section.append(
    textValue(oauth, "clientId", { label: "Client ID", mono: true, placeholder: "Leave empty to register automatically", help: "Most providers register the proxy on its own the first time you sign in." }),
    textValue(oauth, "clientSecret", { label: "Client secret", mono: true, secret: true }),
    listEditor({ label: "Scopes", addLabel: "Add scope", mono: true }, stringList(oauth, "scopes"), (values) => setOrDelete(oauth, "scopes", values)),
    h("details", null,
      h("summary", null, "More OAuth settings"),
      textValue(oauth, "redirectUri", { label: "Redirect URI", mono: true, placeholder: "http://localhost:8090/oauth/callback" }),
      textValue(oauth, "callbackListen", { label: "Callback listener", mono: true, placeholder: "127.0.0.1:8090" }),
      textValue(oauth, "authServerMetadataUrl", { label: "Authorization server metadata URL", mono: true }),
      toggle("Disable PKCE", undefined, oauth.pkceDisabled === true, (on) => setOrDelete(oauth, "pkceDisabled", on ? true : undefined)))
  );
  section.append(renderAuthorizeFlow(name));
  return section;
}

function renderAuthorizeFlow(name: string): HTMLElement {

  const box = h("div", { class: "authorize" });
  const savedServer = isObject(state.saved.mcpServers) ? state.saved.mcpServers[name] : undefined;
  const savedWithOAuth = isObject(savedServer) && isObject(savedServer.oauth);
  const session = state.authorize?.server === name ? state.authorize : undefined;
  const active = session !== undefined && ["starting", "waiting_for_callback", "completing"].includes(session.state);

  if(!savedWithOAuth || isDirty()) {
    box.append(h("p", { class: "muted" }, "Save first. Sign-in uses the saved settings."));
    return box;
  }

  if(!active) {
    const start = h("button", { type: "button", class: "button primary" }, icon(ICONS.key), "Sign in");
    start.addEventListener("click", () => {

      start.disabled = true;
      api<{ authorize: AuthorizeStatus }>("api/oauth/start", { method: "POST", body: { server: name } })
        .then((result) => {

          state.authorize = result.authorize;
          renderMain();
          void pollAuthorize();
        })
        .catch((error: Error) => {

          start.disabled = false;
          setBanner({ kind: "error", text: error.message });
        });
    });
    box.append(start);
  }

  if(session !== undefined) {
    if(session.state === "starting") {
      box.append(h("p", null, "Preparing the sign-in link."));
    }
    if(session.state === "waiting_for_callback" && session.authUrl !== undefined) {
      const pasted = h("input", { type: "text", class: "mono", placeholder: "http://localhost:8090/oauth/callback?code=", spellcheck: "false", autocomplete: "off" });
      const finish = h("button", { type: "button", class: "button primary" }, "Finish sign-in");
      finish.addEventListener("click", () => {

        finish.disabled = true;
        api<{ authorize: AuthorizeStatus }>("api/oauth/complete", { method: "POST", body: { server: name, url: pasted.value } })
          .then((result) => {

            state.authorize = result.authorize;
            renderMain();
          })
          .catch((error: Error) => {

            finish.disabled = false;
            setBanner({ kind: "error", text: error.message });
          });
      });
      const cancel = h("button", { type: "button", class: "button subtle" }, "Cancel");
      cancel.addEventListener("click", () => {

        void api<{ authorize: AuthorizeStatus }>("api/oauth/cancel", { method: "POST", body: {} }).then((result) => {

          state.authorize = result.authorize;
          renderMain();
        });
      });
      box.append(h("ol", { class: "steps" },
        h("li", null, h("a", { href: session.authUrl, target: "_blank", rel: "noopener noreferrer" }, "Open the sign-in page"), " and approve access."),
        h("li", null, "The provider then sends you to a ", h("code", null, session.redirectUri ?? "localhost"), " page that will not load. That is expected."),
        h("li", null, "Copy the whole address of that page and paste it here.")),
      field({ label: "Address of the page that did not load" }, pasted),
      h("div", { class: "form-actions" }, cancel, finish));
    }
    if(session.state === "completing") {
      box.append(h("p", null, "Exchanging the code for a token."));
    }
    if(session.message !== undefined) {
      box.append(h("p", { class: session.state === "succeeded" ? "ok-text" : session.state === "failed" ? "error-text" : "muted" }, session.message));
    }
    if(session.state === "failed" && session.output.length > 0) {
      box.append(h("pre", { class: "output" }, session.output.join("\n")));
    }
  }
  return box;
}

async function pollAuthorize(): Promise<void> {

  for(let i = 0; i < 600; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const status = await api<{ proxy: ProxyStatus; authorize?: AuthorizeStatus }>("api/status").catch(() => undefined);
    if(status === undefined) {
      continue;
    }
    const before = JSON.stringify(state.authorize);
    state.authorize = status.authorize;
    state.proxy = status.proxy;
    if(before !== JSON.stringify(state.authorize) && state.tab === "servers") {
      renderMain();
    }
    if(status.authorize === undefined || !["starting", "waiting_for_callback", "completing"].includes(status.authorize.state)) {
      return;
    }
  }
}

// Section: proxy tab

function renderProxyTab(): HTMLElement {

  const proxy = proxySection();
  const options = child(proxy, "options");
  const hostPort = state.loaded?.hostPort;
  const suggestion = clientHost();
  const useSuggestion = h("button", { type: "button", class: "text-button" }, `Use ${suggestion}`);
  useSuggestion.addEventListener("click", () => {

    proxy.baseURL = suggestion;
    renderMain();
    changed();
  });

  return h("section", null,
    portMismatch(),
    h("div", { class: "card" },
      h("h2", null, "Proxy"),
      textValue(proxy, "baseURL", {
        label: "Public URL",
        mono: true,
        placeholder: suggestion,
        check: (value) => /^https?:\/\/[^/]+/.test(value) ? undefined : "Required: the http:// or https:// address clients use to reach the proxy.",
        help: "The address clients use to reach this proxy. Server URLs are built from it. Use the reverse proxy's https address if you publish it through one."
      }),
      h("div", { class: "row-actions" }, useSuggestion),
      field({ label: "Listen address", help: `Fixed to the add-on's port ${state.loaded?.proxyPort ?? 9090}. ${hostPort === undefined ? "Change the outside port" : `It is published as port ${hostPort} on the host; change that`} in the add-on's Network settings.`, readonly: true },
        h("input", { type: "text", class: "mono", value: str(proxy.addr), readonly: true })),
      selectInput({ label: "Protocol for clients", help: "Streamable HTTP is the current MCP standard. SSE only for old clients; it changes every server URL to end in /sse." },
        [["streamable-http", "Streamable HTTP (/mcp)"], ["sse", "SSE (/sse)"]],
        str(proxy.type) === "sse" ? "sse" : "streamable-http",
        (value) => {

          proxy.type = value;
        }),
      textValue(proxy, "name", { label: "Name", help: "Shown to clients during the MCP handshake.", check: (value) => value === "" ? "Required." : undefined }),
      textValue(proxy, "version", { label: "Version", help: "Shown to clients during the MCP handshake.", check: (value) => value === "" ? "Required." : undefined }),
      textValue(proxy, "startupGracePeriod", { label: "Startup grace period", mono: true, placeholder: "30s", check: durationError, help: "How long the proxy waits for slow servers before it reports ready." })),
    h("div", { class: "card" },
      h("h3", null, "Access tokens"),
      listEditor({
        label: "Default tokens",
        addLabel: "Add token",
        secret: true,
        mono: true,
        generate: true,
        help: "Every server without its own tokens accepts any of these as Authorization: Bearer <token>. With no tokens, anyone who can reach the port can use every server."
      }, stringList(options, "authTokens"), (values) => setOrDelete(options, "authTokens", values))),
    h("div", { class: "card" },
      h("h3", null, "Defaults for every server"),
      h("p", { class: "muted" }, "A server's own setting wins over these."),
      toggle("Log requests", undefined, options.logEnabled === true, (on) => {

        options.logEnabled = on;
      }),
      toggle("Reconnect on its own", "Retry servers that are down at startup and rebuild dropped connections.", options.autoReconnect === true, (on) => setOrDelete(options, "autoReconnect", on ? true : undefined)),
      toggle("Stop the proxy if a server fails", undefined, options.panicIfInvalid === true, (on) => {

        options.panicIfInvalid = on;
      }),
      textValue(options, "pingInterval", { label: "Health check interval", placeholder: "30s", mono: true, check: durationError }),
      textValue(options, "reconnectInterval", { label: "Retry interval", placeholder: "15s", mono: true, check: durationError }),
      filterEditor(options, "toolFilter", "Tools", "tool", undefined),
      filterEditor(options, "promptFilter", "Prompts", "prompt", undefined),
      filterEditor(options, "resourceFilter", "Resources", "resource", undefined)));
}

// Section: JSON tab

let jsonEditor: HTMLTextAreaElement | undefined;

/** Copies the JSON editor's text into the draft. Returns false (and says why) when it does not parse. */
function applyJsonEditor(): boolean {

  if(jsonEditor === undefined || !jsonEditor.isConnected) {
    return true;
  }
  try {
    const parsed: unknown = JSON.parse(jsonEditor.value);
    if(!isObject(parsed)) {
      throw new Error("The config must be a JSON object.");
    }
    state.draft = parsed;
    return true;
  } catch (error) {
    setBanner({ kind: "error", text: `The JSON does not parse, so it was not applied: ${(error as Error).message}` });
    return false;
  }
}

function renderJsonTab(): HTMLElement {

  const text = state.loaded?.config === undefined && state.loaded?.configText !== undefined && !isDirty()
    ? state.loaded.configText
    : JSON.stringify(state.draft, null, 2);
  jsonEditor = h("textarea", { class: "mono json", spellcheck: "false", rows: 28 });
  jsonEditor.value = text;
  jsonEditor.addEventListener("input", () => {

    try {
      const parsed: unknown = JSON.parse(jsonEditor?.value ?? "");
      if(isObject(parsed)) {
        state.draft = parsed;
        jsonEditor?.classList.remove("invalid");
      }
    } catch {
      jsonEditor?.classList.add("invalid");
    }
    changed();
  });
  const validate = h("button", { type: "button", class: "button subtle" }, "Check with mcp-proxy");
  validate.addEventListener("click", () => {

    if(!applyJsonEditor()) {
      return;
    }
    api<{ ok: boolean; output: string }>("api/config/validate", { method: "POST", body: { config: state.draft } })
      .then((result) => setBanner({ kind: result.ok ? "ok" : "error", text: result.ok ? "mcp-proxy accepts this config." : "mcp-proxy rejects this config.", detail: result.output }))
      .catch((error: Error) => setBanner({ kind: "error", text: error.message }));
  });
  return h("section", { class: "card" },
    h("h2", null, "config.json"),
    h("p", { class: "muted" }, "The whole file, for anything the forms do not cover. It is stored at ", h("code", null, `/addon_configs/<this add-on>/${(state.loaded?.configPath ?? "config.json").split("/").pop() ?? "config.json"}`), " on the host. Edits here and in the forms are the same draft."),
    jsonEditor,
    h("div", { class: "form-actions" }, validate));
}

// Section: logs tab

let logTimer: ReturnType<typeof setInterval> | undefined;

async function pollLogs(): Promise<void> {

  const result = await api<{ lines: LogLine[] }>(`api/logs?after=${state.logSeq}`).catch(() => undefined);
  if(result === undefined || result.lines.length === 0) {
    return;
  }
  state.logs = [...state.logs, ...result.lines].slice(-2000);
  state.logSeq = result.lines[result.lines.length - 1]?.seq ?? state.logSeq;
  if(state.tab === "logs") {
    drawLogLines();
  }
}

let logView: HTMLElement | undefined;

function drawLogLines(): void {

  if(logView === undefined) {
    return;
  }
  const filter = state.logFilter.toLowerCase();
  const lines = state.logs.filter((line) => filter === "" || line.text.toLowerCase().includes(filter));
  replace(logView, lines.map((line) => h("div", { class: `log-line ${line.source}` },
    h("span", { class: "log-time" }, new Date(line.at).toLocaleTimeString()),
    h("span", { class: "log-source" }, line.source),
    h("span", { class: "log-text" }, line.text))));
  if(state.logFollow) {
    logView.scrollTop = logView.scrollHeight;
  }
}

function renderLogsTab(): HTMLElement {

  logView = h("div", { class: "log-view mono", role: "log" });
  const filter = h("input", { type: "search", placeholder: "Filter", value: state.logFilter });
  filter.addEventListener("input", () => {

    state.logFilter = filter.value;
    drawLogLines();
  });
  const follow = h("label", { class: "inline-check" }, h("input", { type: "checkbox", checked: state.logFollow, onChange: (event: Event) => {

    state.logFollow = (event.target as HTMLInputElement).checked;
  } }), "Follow");
  const copyAll = h("button", { type: "button", class: "button subtle", onClick: () => void copy(state.logs.map((line) => `${line.at} [${line.source}] ${line.text}`).join("\n"), "the log") }, icon(ICONS.copy), "Copy");
  const section = h("section", { class: "card logs" },
    h("div", { class: "section-head" },
      h("h2", null, "Logs"),
      h("div", { class: "head-actions" }, filter, follow, copyAll)),
    logView);
  queueMicrotask(drawLogLines);
  return section;
}

// Section: diagnostics tab

function renderDiagnosticsTab(): HTMLElement {

  const run = (title: string, path: string): void => {

    state.diagnostics = { title, output: "", running: true };
    renderMain();
    api<{ code: number | null; output: string; timedOut: boolean }>(path, { method: "POST", body: {} })
      .then((result) => {

        state.diagnostics = { title, output: result.timedOut ? `${result.output}\n\nStopped after 90 seconds.` : result.output || "(no output)", running: false };
      })
      .catch((error: Error) => {

        state.diagnostics = { title, output: error.message, running: false };
      })
      .finally(() => renderMain());
  };
  const proxy = state.proxy;
  return h("section", null,
    proxy?.state === "config_error"
      ? h("div", { class: "card error-card" }, h("h3", null, "The saved config is rejected"), h("pre", { class: "output" }, proxy.configError ?? ""))
      : null,
    h("div", { class: "card" },
      h("h2", null, "Diagnostics"),
      h("p", { class: "muted" }, "Both use the saved config."),
      h("div", { class: "diag-actions" },
        h("div", null,
          h("button", { type: "button", class: "button subtle", onClick: () => run("Sign-in status", "api/diagnostics/auth-status") }, "Sign-in status"),
          h("p", { class: "field-help" }, "Lists every server, its transport and whether its OAuth token is saved. Makes no network calls.")),
        h("div", null,
          h("button", { type: "button", class: "button subtle", onClick: () => run("Doctor", "api/diagnostics/doctor") }, "Run doctor"),
          h("p", { class: "field-help" }, "Also connects to each remote server to confirm its credentials work right now. May refresh an expired OAuth token.")))),
    state.diagnostics === undefined
      ? null
      : h("div", { class: "card" },
        h("h3", null, state.diagnostics.title),
        state.diagnostics.running ? h("p", { class: "muted" }, "Running") : h("pre", { class: "output" }, state.diagnostics.output)));
}

// Section: main

function renderMain(): void {

  if(state.tab === "logs") {
    if(logTimer === undefined) {
      logTimer = setInterval(() => void pollLogs(), 2000);
    }
  } else if(logTimer !== undefined) {
    clearInterval(logTimer);
    logTimer = undefined;
  }

  let view: HTMLElement;
  switch(state.tab) {
    case "servers":
      view = state.importing ? renderImport() : state.editing === undefined ? renderServerList() : renderServerEditor(state.editing);
      break;
    case "proxy":
      view = renderProxyTab();
      break;
    case "json":
      view = renderJsonTab();
      break;
    case "logs":
      view = renderLogsTab();
      void pollLogs();
      break;
    case "diagnostics":
      view = renderDiagnosticsTab();
      break;
  }
  replace(els.main, view);
}

async function refreshStatus(): Promise<void> {

  const status = await api<{ proxy: ProxyStatus; authorize?: AuthorizeStatus }>("api/status").catch(() => undefined);
  if(status === undefined) {
    return;
  }
  const before = JSON.stringify([state.proxy?.state, state.proxy?.readiness, state.proxy?.routes]);
  state.proxy = status.proxy;
  state.authorize = status.authorize;
  renderHeader();
  // Only the server list shows live status; re-rendering an open form would steal the cursor.
  if(state.tab === "servers" && state.editing === undefined && !state.importing && before !== JSON.stringify([state.proxy.state, state.proxy.readiness, state.proxy.routes])) {
    renderMain();
  }
}

async function boot(): Promise<void> {

  replace(root, els.header, els.tabs, els.banner, els.main, els.savebar);
  try {
    const loaded = await api<StateResponse>("api/state");
    state.loaded = loaded;
    state.proxy = loaded.proxy;
    state.authorize = loaded.authorize;
    state.saved = clone(loaded.config ?? {});
    state.draft = clone(loaded.config ?? {});
    if(loaded.config === undefined) {
      state.tab = "json";
      setBanner({ kind: "error", text: `config.json is not valid JSON (${loaded.parseError ?? "unknown error"}). Fix it below, then save.` });
    }
  } catch (error) {
    replace(root, h("div", { class: "card error-card" }, h("h2", null, "The settings page could not load"), h("p", null, (error as Error).message)));
    return;
  }
  renderHeader();
  renderTabs();
  renderBanner();
  renderMain();
  renderSaveBar();
  setInterval(() => void refreshStatus(), 4000);
  window.addEventListener("beforeunload", (event) => {

    if(isDirty()) {
      event.preventDefault();
    }
  });
}

void boot();
