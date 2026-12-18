/**
 * The helper's status in the page header (all pages), and the explanation
 * when it can't be used. Pages call initHelper() once and onHelper() to show
 * what needs a helper (e.g. opening a path).
 */
import { updateCommand, type Platform } from "../stitch/command";
import { API_VERSION, apiProblem, describe, forget, Helper, HelperError, isNewer, takeAddress, type HelperProblem, type HelperVersion, type UpdateStatus } from "./helper";
import "./helper.css";

export interface Connected {
  helper: Helper;
  version: HelperVersion;
}

let current: Connected | null = null;
const listeners: ((c: Connected | null) => void)[] = [];
let started: Promise<Connected | null> | null = null;

/** Calls fn now and whenever the connection changes. */
export function onHelper(fn: (c: Connected | null) => void) {
  listeners.push(fn);
  fn(current);
}

export function connected(): Connected | null {
  return current;
}

function set(c: Connected | null) {
  current = c;
  for (const fn of listeners) fn(c);
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...children: (Node | string)[]) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...children);
  return e;
}

function helperPlatform(v: HelperVersion | null): Platform {
  const os = (v?.platform.os ?? "").toLowerCase();
  return os.startsWith("win") ? "windows" : os === "darwin" || os.startsWith("mac") ? "macos" : "linux";
}

function browserName(): "chrome" | "edge" | "firefox" | "safari" | "other" {
  const ua = navigator.userAgent;
  if (/Edg\//.test(ua)) return "edge";
  if (/Firefox\//.test(ua)) return "firefox";
  if (/Chrome\//.test(ua)) return "chrome";
  if (/Safari\//.test(ua)) return "safari";
  return "other";
}

/** What to do about a problem, as paragraphs (text or elements). */
export function explain(problem: HelperProblem, host: string, version: HelperVersion | null, message: string): (string | HTMLElement)[] {
  const port = host.split(":").pop();
  switch (problem) {
    case "unreachable": {
      const b = browserName();
      const how: Record<string, string> = {
        chrome:
          "Chrome: click the site-information icon at the left of the address bar, open Site settings, set “Local network access” to Allow, then reload this page.",
        edge: "Edge: click the icon at the left of the address bar, open Permissions for this site, set “Local network access” to Allow, then reload this page.",
        firefox:
          "Firefox: click the permissions icon at the left of the address bar and remove the block on local network access (or allow it when Firefox asks), then reload this page.",
        safari: "Safari is not supported for the helper; use Chrome, Edge or Firefox.",
        other: "Allow this site to reach apps on this device (local network access) in the browser's site settings, then reload this page.",
      };
      const list = el("ul");
      for (const k of ["chrome", "edge", "firefox"] as const) {
        const li = el("li", {}, how[k]);
        if (k === b) li.className = "this-browser";
        list.append(li);
      }
      return [
        `The page can't reach spimprep serve at ${host}. Two usual reasons:`,
        el(
          "p",
          {},
          el("b", {}, "Local network access is not allowed. "),
          "Browsers ask once before a website may talk to a program on your own computer. When asked, choose Allow. If it was blocked:",
        ),
        list,
        el("p", {}, el("b", {}, "The helper is not running "), `(or no longer on port ${port}): start `, el("code", {}, "spimprep serve"), " again and open the link it prints."),
      ];
    }
    case "token":
      return [
        "The helper was restarted, so the link this tab was opened with no longer works.",
        el("p", {}, "Open the new link that ", el("code", {}, "spimprep serve"), " printed (every start makes a new one)."),
      ];
    case "origin":
      return [
        `The helper doesn't accept requests from ${location.origin}.`,
        el("p", {}, "Start it with ", el("code", {}, `spimprep serve --allow-origin ${location.origin}`), ", or add the site to allow_origins in serve.yaml."),
      ];
    case "version": {
      if (version && version.api_version > API_VERSION)
        return [`spimprep ${version.spimprep_version} is newer than this page knows about. Reload the page (Ctrl+Shift+R) to get the current version of the site.`];
      const cmd = updateCommand({ platform: helperPlatform(version), mode: "latest", gpu: false, version: null });
      return [
        `spimprep ${version?.spimprep_version ?? ""} is too old for this page. Stop spimprep serve, update spimprep, and start it again:`,
        el("pre", {}, cmd),
        el("p", {}, "For a pinned or GPU install, see ", el("a", { href: "./install.html" }, "Install spimprep"), "."),
      ];
    }
    default:
      return [host === "?" ? `Helper link: ${message}.` : `The helper answered with an error: ${message}`];
  }
}

function render(state: { kind: "connecting" | "ok" | "error"; host: string; version?: HelperVersion; helper?: Helper; problem?: HelperProblem; message?: string }) {
  const header = document.querySelector("header");
  if (!header) return;
  let badge = document.getElementById("helper-status");
  if (!badge) {
    badge = el("span", { id: "helper-status", className: "helper-status" });
    header.insertBefore(badge, header.querySelector(".help"));
  }
  let panel = document.getElementById("helper-problem");
  const dot = el("span", { className: `dot ${state.kind}` });
  if (state.kind === "connecting") badge.replaceChildren(dot, `Helper: connecting to ${state.host}…`);
  else if (state.kind === "ok") {
    const v = state.version!;
    badge.replaceChildren(dot, `Helper: ${describe(v)}`);
    if (isNewer(v.latest_version, v.spimprep_version) && v.features.includes("update") && state.helper) {
      const up = el("button", { className: "link update-available", textContent: `${v.latest_version} available` });
      up.onclick = () => void showUpdate(state.helper!);
      badge.append(" ", up);
    } else if (isNewer(v.latest_version, v.spimprep_version)) badge.append(` (${v.latest_version} available)`);
    badge.title =
      `spimprep serve at ${state.host} on ${v.platform.os} ${v.platform.release}, Python ${v.platform.python}` +
      `\nfiles: ${v.roots ? "only under " + v.roots.join(", ") : "all the user can read"}` +
      `\nfeatures: ${v.features.join(", ")}`;
  } else badge.replaceChildren(dot, "Helper: not connected");
  if (state.kind !== "connecting") {
    const off = el("button", { className: "link", textContent: state.kind === "ok" ? "disconnect" : "forget" });
    off.onclick = () => {
      forget(sessionStorage);
      badge!.remove();
      document.getElementById("helper-problem")?.remove();
      set(null);
    };
    badge.append(" ", off);
  }
  if (state.kind === "error") {
    if (!panel) {
      panel = el("div", { id: "helper-problem", className: "helper-problem", role: "alert" });
      header.after(panel);
    }
    const retry = el("button", { className: "secondary", textContent: "Try again" });
    retry.onclick = () => void connect();
    panel.replaceChildren(
      ...explain(state.problem!, state.host, state.version ?? null, state.message ?? "").map((p) => (typeof p === "string" ? el("p", {}, p) : p)),
      retry,
    );
  } else panel?.remove();
}

async function connect(): Promise<Connected | null> {
  const { address, badLink } = takeAddress(location, sessionStorage, (u) => history.replaceState(history.state, "", u));
  if (!address) {
    if (badLink) render({ kind: "error", host: "?", problem: "other", message: "the link's helper address is not on this computer (127.0.0.1 or localhost), so it was ignored" });
    return null;
  }
  const helper = new Helper(address);
  render({ kind: "connecting", host: address.host });
  let version: HelperVersion | undefined;
  try {
    version = await helper.json<HelperVersion>("/api/version");
    const problem = apiProblem(version);
    if (problem) throw problem;
    const c = { helper, version };
    render({ kind: "ok", host: address.host, version, helper });
    set(c);
    return c;
  } catch (e) {
    const err = e instanceof HelperError ? e : new HelperError(String(e), "other");
    console.warn("helper:", err);
    render({ kind: "error", host: address.host, version, problem: err.problem, message: err.message });
    set(null);
    return null;
  }
}

// ---- updating spimprep through the helper ------------------------------------------

function updatePanel(): HTMLElement {
  let panel = document.getElementById("helper-update");
  if (!panel) {
    panel = el("div", { id: "helper-update", className: "helper-problem helper-update", role: "status" });
    (document.getElementById("helper-problem") ?? document.querySelector("header"))!.after(panel);
  }
  return panel;
}

/** GET /api/update, then an Update button (POST), then the update's progress. */
export async function showUpdate(helper: Helper) {
  const panel = updatePanel();
  const close = () => el("button", { className: "secondary", textContent: "Close", onclick: () => panel.remove() });
  panel.replaceChildren(el("p", {}, "Looking up the latest spimprep release…"));
  let st: UpdateStatus;
  let active = 0;
  try {
    [st, active] = await Promise.all([helper.update(), helper.runs().then((r) => r.filter((x) => x.state === "queued" || x.state === "running").length)]);
  } catch (e) {
    panel.replaceChildren(el("p", {}, `Could not ask the helper: ${(e as Error).message}`), close());
    return;
  }
  if (st.latest === null) {
    panel.replaceChildren(el("p", {}, "The helper could not reach PyPI to look up the latest release."), close());
    return;
  }
  if (!st.update_available) {
    panel.replaceChildren(el("p", {}, `spimprep ${st.installed} is up to date.`), close());
    return;
  }
  const parts: (HTMLElement | string)[] = [el("p", {}, el("b", {}, `spimprep ${st.latest} is available`), ` (the helper has ${st.installed}).`)];
  if (!st.command) {
    parts.push(el("p", {}, st.instructions ?? "This installation can't update itself."), close());
    panel.replaceChildren(...parts);
    return;
  }
  parts.push(el("p", {}, "The helper will run:"), el("pre", {}, st.command_line ?? st.command.join(" ")));
  parts.push(
    el(
      "p",
      {},
      st.replace_after_exit
        ? "It stops, and the update continues in a new window on its computer. When that has finished, start spimprep serve again and open the link it prints."
        : "When the update has finished the helper stops: start spimprep serve again and open the link it prints.",
    ),
  );
  const go = el("button", { textContent: `Update to ${st.latest}` });
  if (active) {
    go.disabled = true;
    parts.push(el("p", { className: "warn" }, `${active} run${active > 1 ? "s are" : " is"} queued or running: update when ${active > 1 ? "they have" : "it has"} finished.`));
  }
  go.onclick = () => void runUpdate(helper, panel);
  parts.push(el("div", { className: "buttons" }, go, " ", close()));
  panel.replaceChildren(...parts);
}

async function runUpdate(helper: Helper, panel: HTMLElement) {
  panel.replaceChildren(el("p", {}, "Starting the update…"));
  let started: { state: string; version: string };
  try {
    started = await helper.startUpdate();
  } catch (e) {
    panel.replaceChildren(el("p", {}, `The helper did not update: ${(e as Error).message}`), el("button", { className: "secondary", textContent: "Close", onclick: () => panel.remove() }));
    return;
  }
  const restart = (what: string) =>
    panel.replaceChildren(
      el("p", {}, el("b", {}, what)),
      el("p", {}, "Start ", el("code", {}, "spimprep serve"), " again on that computer and open the link it prints (the old link stops working)."),
    );
  if (started.state === "handed_off") return restart(`The update to ${started.version} continues in a new window on the helper's computer, and the helper has stopped.`);
  const log = el("pre", { className: "update-log" });
  panel.replaceChildren(el("p", {}, `Updating spimprep to ${started.version}…`), log);
  for (;;) {
    await new Promise((r) => setTimeout(r, 1000));
    let st: UpdateStatus;
    try {
      st = await helper.update();
    } catch {
      // the helper exits right after a successful update
      return restart(`spimprep was updated to ${started.version} and the helper has stopped.`);
    }
    const job = st.job;
    if (!job) continue;
    log.textContent = job.log;
    log.scrollTop = log.scrollHeight;
    if (job.state === "done") return restart(`spimprep was updated to ${job.version}; the helper is stopping.`);
    if (job.state === "failed") {
      panel.replaceChildren(
        el("p", {}, el("b", {}, `The update failed: ${job.error ?? ""}`), " The helper is still running with the old version."),
        log,
        el("button", { className: "secondary", textContent: "Close", onclick: () => panel.remove() }),
      );
      return;
    }
  }
}

/**
 * Reads a helper link from the address (once per page load), and connects to
 * the helper of this tab, if any. Without a helper nothing is shown.
 */
export function initHelper(): Promise<Connected | null> {
  started ??= connect();
  return started;
}
