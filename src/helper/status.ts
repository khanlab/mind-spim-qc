/**
 * The helpers' status in the page header (all pages), and the explanation when
 * one can't be used. Several helpers (this computer, a cluster through a tunnel)
 * can be connected at once: kept in this browser, added by opening their links.
 * Pages call initHelper() once, and onHelper() to show what needs a helper (e.g.
 * opening a path) for the one this tab uses.
 */
import { formatGiB, Helpers } from "browserlink";
import { el, explain } from "browserlink/ui";
import { updateCommand, type Platform } from "../stitch/command";
import { Current, type Connected, type Entry } from "./current";
import { describe, Helper, isNewer, type HelperVersion, type RunView, type UpdateStatus } from "./helper";
import "./helper.css";

export type { Connected } from "./current";

/** All helpers. Runs are only asked for on the page that shows them. */
export const helpers = new Helpers<HelperVersion, RunView>({
  // khanlab.ca pages share localStorage: this key is this site's
  storageKey: "spimqc.helpers",
  accept: (v) => !!v.spimprep_version,
  create: (address) => new Helper(address),
  pollMs: 5000,
  runs: document.getElementById("runs") !== null,
});

/** `#open=PATH&on=HOST`: the path to open, and the helper that has it. */
export function openAddress(): { path: string | null; on: string | null } {
  const params = new URLSearchParams(location.hash.replace(/^#/, ""));
  return { path: params.get("open"), on: params.get("on") };
}

/** The fragment that opens a path of a helper. */
export function openHash(path: string, host: string): string {
  return `#${new URLSearchParams({ open: path, on: host })}`;
}

const current = new Current(helpers, sessionStorage, openAddress().on);
const listeners: ((c: Connected | null) => void)[] = [];
/** helpers that answered since the page loaded */
const answered = new WeakSet<Entry>();
/** the helper whose problem the user asked about */
let asked: Entry | null = null;
let started: Promise<Connected | null> | null = null;

/** Calls fn now and whenever this tab uses another helper. */
export function onHelper(fn: (c: Connected | null) => void) {
  listeners.push(fn);
  fn(current.value);
}

/** The helper this tab uses. */
export function connected(): Connected | null {
  return current.value;
}

function changed(settled = false) {
  for (const e of helpers.list) if (e.status === "ok") answered.add(e);
  const other = current.update(settled);
  render();
  if (other) for (const fn of listeners) fn(current.value);
}

function choose(host: string) {
  const other = current.choose(host);
  render();
  if (other) for (const fn of listeners) fn(current.value);
}

/** Longest wait for a slow helper before another one is used. */
const PATIENCE_MS = 3000;

/**
 * Connects to the helper of a link in the address and the ones of before.
 * Resolves with the one this tab uses, or null. Without a helper nothing is shown.
 */
export function initHelper(): Promise<Connected | null> {
  started ??= new Promise((resolve) => {
    const settle = () => {
      if (current.value || !helpers.list.some((e) => e.status === "connecting")) resolve(current.value);
    };
    helpers.subscribe(() => {
      changed();
      settle();
    });
    void helpers.start();
    changed();
    settle();
    setTimeout(() => {
      changed(true);
      settle();
    }, PATIENCE_MS);
  });
  return started;
}

/**
 * The helper at `host` (from openAddress), which this tab then uses; without
 * `host`, or for one not in this browser's list, the helper this tab uses. null
 * when it isn't connected: a path must not be opened on another computer.
 */
export async function helperAt(host: string | null): Promise<Connected | null> {
  await initHelper();
  const e = host ? helpers.get(host) : null;
  if (!e) return current.value;
  if (e.status === "connecting") {
    await new Promise<void>((resolve) => {
      const off = helpers.subscribe(() => {
        if (e.status === "connecting" && helpers.list.includes(e)) return;
        off();
        resolve();
      });
    });
  }
  if (e.status !== "ok") return null;
  if (current.value?.host !== e.host) choose(e.host);
  return current.value;
}

/** A helper by its address, with its newest token (restarted meanwhile), or null when it was forgotten. */
export function helperNow(host: string): Helper | null {
  return (helpers.get(host)?.helper as Helper | undefined) ?? null;
}

// ---- the header ----------------------------------------------------------------------

function helperPlatform(v: HelperVersion | null): Platform {
  const os = (v?.platform.os ?? "").toLowerCase();
  return os.startsWith("win") ? "windows" : os === "darwin" || os.startsWith("mac") ? "macos" : "linux";
}

function details(e: Entry): string {
  const v = e.version;
  if (!v) return e.error?.message ?? e.host;
  return (
    `spimprep ${v.spimprep_version} serve at ${e.host} on ${v.platform.os} ${v.platform.release}, Python ${v.platform.python}` +
    `\nfiles: ${v.roots ? "only under " + v.roots.join(", ") : "all the user can read"}` +
    `\nfeatures: ${v.features.join(", ")}`
  );
}

/** ok, connecting, error, or off: one remembered from before that isn't there now */
function look(e: Entry): "ok" | "connecting" | "error" | "off" {
  if (e.status !== "error") return e.status;
  return e.fromLink || answered.has(e) ? "error" : "off";
}

function button(text: string, title: string, onclick: () => void, className = "link") {
  return el("button", { type: "button", className, textContent: text, title, onclick });
}

/** One helper in the header; `alone`: the only one, so no need to tell it apart. */
function pill(e: Entry, alone: boolean): HTMLElement {
  const kind = look(e);
  const box = el("span", { className: `helper ${kind}`, title: details(e) }, el("span", { className: `dot ${kind}` }));
  box.dataset.host = e.host;
  const v = e.version;
  if (alone) box.append(kind === "ok" ? `Helper: ${describe(v!)}` : kind === "connecting" ? `Helper: connecting to ${e.host}…` : "Helper: not connected");
  else if (kind === "ok") {
    const mine = current.value?.host === e.host;
    box.classList.toggle("current", mine);
    const b = button([e.host, `${v!.cpus} cores`, v!.memory_bytes ? formatGiB(v!.memory_bytes) : ""].filter(Boolean).join(" · "), mine ? "this page uses this helper" : "use this helper", () => choose(e.host), "link use");
    b.setAttribute("aria-pressed", String(mine));
    box.append(b);
  } else box.append(`${e.host} ${kind === "connecting" ? "connecting…" : "not connected"}`);
  if (kind === "ok" && isNewer(v!.latest_version, v!.spimprep_version)) {
    if (v!.features.includes("update")) box.append(" ", button(`${v!.latest_version} available`, `update spimprep at ${e.host}`, () => void showUpdate(e.helper as Helper), "link update-available"));
    else box.append(` (${v!.latest_version} available)`);
  }
  if (e.status === "error") {
    const why = () => {
      asked = asked === e ? null : e;
      render();
    };
    box.append(" ", button("why?", `why ${e.host} can't be used`, why, "link why"));
  }
  if (e.status !== "connecting") {
    const text = !alone ? "×" : e.status === "ok" ? "disconnect" : "forget";
    const forget = button(text, `forget the helper at ${e.host}; its runs go on`, () => helpers.remove(e.host), "link forget");
    forget.setAttribute("aria-label", `${alone ? text : "forget"} ${e.host}`);
    box.append(" ", forget);
  }
  return box;
}

/** What is drawn now: a poll that changes nothing must not take the focus. */
let drawn = "";

function render() {
  const header = document.querySelector("header");
  if (!header) return;
  const list = helpers.list;
  if (asked && (asked.status !== "error" || !list.includes(asked))) asked = null;
  // unasked: a link that was just opened doesn't work, or the helper in use wants something
  const failed = list.filter((e) => e.fromLink && e.status === "error" && (!answered.has(e) || e.error?.problem !== "unreachable"));
  const problem = asked ?? failed.at(-1) ?? null;
  const state = JSON.stringify([
    list.map((e) => [e.host, look(e), e.status, details(e), e.version?.latest_version]),
    current.value?.host,
    problem && [problem.host, problem.error?.problem, problem.error?.message, asked === problem],
    helpers.badLink,
  ]);
  if (state === drawn) return;
  drawn = state;

  let badge = document.getElementById("helper-status");
  if (!list.length && !helpers.badLink) badge?.remove();
  else {
    if (!badge) {
      badge = el("span", { id: "helper-status", className: "helper-status" });
      header.insertBefore(badge, header.querySelector(".help"));
    }
    badge.classList.toggle("several", list.length > 1);
    if (list.length) badge.replaceChildren(...(list.length > 1 ? ["Helpers: "] : []), ...list.map((e) => pill(e, list.length === 1)));
    else badge.replaceChildren(el("span", { className: "dot error" }), "Helper: not connected");
  }

  let panel = document.getElementById("helper-problem");
  if (!problem && !helpers.badLink) return panel?.remove();
  if (!panel) {
    panel = el("div", { id: "helper-problem", className: "helper-problem", role: "alert" });
    header.after(panel);
  }
  if (!problem) {
    panel.replaceChildren(el("p", {}, "Helper link: the link's helper address is not on this computer (127.0.0.1 or localhost), so it was ignored."));
    return;
  }
  const { host, version } = problem;
  const update = () => [
    el("pre", {}, updateCommand({ platform: helperPlatform(version), mode: "latest", gpu: false, version: null })),
    el("p", {}, "For a pinned or GPU install, see ", el("a", { href: "./install.html" }, "Install spimprep"), "."),
  ];
  const retry = el("button", { type: "button", className: "secondary", textContent: "Try again", onclick: () => void helpers.refresh(host) });
  panel.replaceChildren(...explain(problem.error!, host, version, { command: "spimprep serve", label: version ? `spimprep ${version.spimprep_version}` : undefined, update }), retry);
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
