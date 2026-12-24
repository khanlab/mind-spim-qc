/**
 * The runs of all helpers, newest first: queue, state, step and progress (from
 * each run's events stream), log, cancel, QC and its report, and opening the
 * result in the viewer. Every action goes to the helper that has the run.
 */
import { baseName, followRun, type Helpers } from "browserlink";
import { el } from "browserlink/ui";
import type { Entry } from "../helper/current";
import { type Helper, type HelperVersion, type QueueState, type RunView } from "../helper/helper";
import { applyEvent, describeQc, describeQueue, describeRun, isActive, mergeView, newModel, type RunModel } from "../helper/runs";
import { openHash } from "../helper/status";

export interface RunsPanel {
  /** a run just submitted to the helper at `host` */
  add(host: string, view: RunView): void;
}

interface Row {
  host: string;
  /** the entry its events are read through (another one after a restart) */
  entry: Entry;
  model: RunModel;
  el: HTMLElement;
  following: AbortController | null;
  logOpen: boolean;
}

const key = (host: string, id: string) => `${host}|${id}`;
const has = (e: Entry, feature: string) => !!e.version?.features.includes(feature);

export function runsPanel(box: HTMLElement, helpers: Helpers<HelperVersion, RunView>): RunsPanel {
  const rows = new Map<string, Row>();
  /** helpers that have runs, as last seen (they stay listed while one is away) */
  const known = new Map<string, { entry: Entry; queue: QueueState | null; bar: HTMLElement }>();
  const bars = el("div", { className: "queue-bars" });
  const empty = el("p", { className: "hint" });
  const list = el("div", { className: "run-list" });
  box.replaceChildren(el("h3", {}, "Runs on the helper"), bars, empty, list);
  const several = () => helpers.list.length > 1;

  // ---- queues --------------------------------------------------------------------------

  function showQueue(host: string) {
    const k = known.get(host)!;
    const q = k.queue;
    k.bar.hidden = !q;
    const away = k.entry.status !== "ok";
    const state = JSON.stringify([q, several(), away]);
    if (!q || k.bar.dataset.drawn === state) return;
    k.bar.dataset.drawn = state;
    const d = describeQueue(q);
    const b = el("button", { type: "button", className: d.action === "pause" ? "secondary queue-button" : "queue-button" });
    b.hidden = !d.action;
    b.disabled = away;
    b.textContent = d.action === "start" ? `Start queue (${q.queued})` : "Pause queue";
    b.title = d.action === "pause" ? "The running run finishes; no new run starts until you start the queue again." : "Runs the queued runs one after another.";
    b.onclick = async () => {
      b.disabled = true;
      try {
        k.queue = await k.entry.helper.setQueue(d.action === "pause");
        showQueue(host);
        await helpers.refresh(host);
      } catch (e) {
        alert(`Could not ${d.action} the queue: ${(e as Error).message}`);
        b.disabled = false;
      }
    };
    k.bar.dataset.state = !q.queued && !q.running ? "empty" : q.paused ? "paused" : "running";
    k.bar.replaceChildren(el("span", { className: "queue-text" }, ...(several() ? [el("b", {}, host), away ? " (not connected): " : ": "] : []), d.text), b);
  }

  // ---- runs ----------------------------------------------------------------------------

  /** Follows a run's events until it ends; resumes after a dropped connection. */
  async function follow(row: Row) {
    if (row.following) return;
    const abort = new AbortController();
    row.following = abort;
    await followRun(row.entry.helper, row.model, () => scheduleRender(row), { signal: abort.signal });
    // (the next poll follows it again if it is still active)
    if (row.following === abort) row.following = null;
  }

  const pending = new Set<Row>();
  function scheduleRender(row: Row) {
    if (pending.has(row)) return;
    pending.add(row);
    requestAnimationFrame(() => {
      pending.delete(row);
      render(row);
    });
  }

  function upsert(entry: Entry, v: RunView) {
    const k = key(entry.host, v.id);
    let row = rows.get(k);
    if (!row) {
      row = { host: entry.host, entry, model: newModel(v), el: el("div", { className: "run" }), following: null, logOpen: false };
      row.el.dataset.id = v.id;
      row.el.dataset.host = entry.host;
      rows.set(k, row);
    } else {
      if (row.entry !== entry) {
        row.following?.abort();
        row.following = null;
        row.entry = entry;
      }
      // in place: follow() keeps applying events to this object
      Object.assign(row.model, mergeView(row.model, v));
    }
    render(row);
    if (isActive(row.model.view)) void follow(row);
  }

  function drop(k: string, row: Row) {
    row.following?.abort();
    row.el.remove();
    rows.delete(k);
  }

  /** Newest first; an element that is in place is not touched. */
  function sort() {
    const sorted = [...rows.values()].sort((a, b) => b.model.view.created.localeCompare(a.model.view.created));
    sorted.forEach((row, i) => {
      if (list.children[i] !== row.el) list.insertBefore(row.el, list.children[i] ?? null);
    });
  }

  function render(row: Row) {
    const m = row.model;
    const v = m.view;
    const helper = row.entry.helper as Helper;
    const away = row.entry.status !== "ok";
    row.el.className = `run ${v.state}`;
    row.el.dataset.state = v.state;
    const title = el("div", { className: "run-title" }, el("b", {}, baseName(v.output)), el("span", { className: "run-state" }, describeRun(m)));
    title.title = `${v.input}\n→ ${Object.values(v.outputs).join(", ")}\nwork: ${v.work}\n${v.command.join(" ")}`;
    const parts: (Node | string)[] = [title];
    if (several() || away) parts.push(el("div", { className: "hint run-host" }, `on ${row.host}${away ? " (not connected)" : ""}`));
    if (isActive(v) || v.state === "done") {
      const bar = el("div", { className: "bar" }, el("div", { className: "fill" }));
      (bar.firstChild as HTMLElement).style.width = `${Math.round(100 * (v.fraction ?? 0))}%`;
      bar.title = `${Math.round(100 * (v.fraction ?? 0))}% of the run (rough)`;
      parts.push(bar);
    }
    if (m.progress && v.state === "running") parts.push(el("div", { className: "hint run-progress" }, m.progress));
    for (const n of v.notes ?? []) parts.push(el("div", { className: "hint note" }, n.message));
    if (v.error && !isActive(v)) parts.push(el("pre", { className: "run-error" }, v.error));
    const qc = describeQc(v.qc);
    const actions = el("div", { className: "run-actions" });
    if (qc) parts.push(el("div", { className: `run-qc ${v.qc!.status}` }, qc));
    if (isActive(v)) {
      const cancel = el("button", { type: "button", className: "secondary", textContent: v.state === "queued" ? "Remove" : "Cancel", disabled: away });
      cancel.onclick = async () => {
        if (v.state === "running" && !confirm(`Cancel the run writing ${baseName(v.output)}? Its work folder is kept.`)) return;
        cancel.disabled = true;
        try {
          upsert(row.entry, await helper.cancelRun(v.id));
        } catch (e) {
          alert(`Could not cancel: ${(e as Error).message}`);
          cancel.disabled = false;
        }
      };
      actions.append(cancel);
    }
    if (v.qc?.report || (v.state === "done" && v.steps?.qc)) {
      const b = el("button", { type: "button", className: "secondary qc-report", textContent: "QC report", disabled: away });
      b.onclick = () => void showReport(helper, v.id, baseName(v.output));
      actions.append(b);
    }
    if (v.state === "done" && v.outputs.ome_zarr) {
      const b = el("button", { type: "button", className: "open-result", textContent: "Open result", disabled: away });
      b.onclick = () => {
        const url = `./index.html${openHash(v.outputs.ome_zarr, row.host)}`;
        if (!window.open(url, "_blank")) location.href = url;
      };
      actions.append(b);
    }
    const log = el("details", { className: "run-log" }, el("summary", {}, "Log"), el("pre", {}, m.log.join("\n") || (isActive(v) ? "…" : "(no log lines read yet)")));
    log.open = row.logOpen;
    log.ontoggle = () => {
      row.logOpen = log.open;
      if (log.open && !isActive(v) && !m.log.length) void loadLog(row);
    };
    actions.append(log);
    parts.push(actions);
    row.el.replaceChildren(...parts);
    const pre = log.querySelector("pre")!;
    pre.scrollTop = pre.scrollHeight;
  }

  /** A finished run's log: its events from the start (the stream ends at once). */
  async function loadLog(row: Row) {
    const fresh = newModel(row.model.view);
    try {
      await row.entry.helper.events(row.model.view.id, 0, (e) => void applyEvent(fresh, e));
      row.model.log = fresh.log;
      render(row);
    } catch (e) {
      console.warn(e);
    }
  }

  // ---- what the helpers say ----------------------------------------------------------------

  /** what `sync` last drew per helper, so that a poll without news redraws nothing */
  const seen = new WeakMap<Entry, string>();

  function sync() {
    for (const [host, k] of known) {
      if (helpers.get(host)) continue;
      k.bar.remove();
      known.delete(host);
    }
    for (const [k, row] of rows) if (!helpers.get(row.host)) drop(k, row);
    for (const entry of helpers.list) {
      const { host } = entry;
      let k = known.get(host);
      if (entry.status === "ok" && has(entry, "runs")) {
        if (!k) {
          k = { entry, queue: null, bar: el("div", { className: "queue-bar" }) };
          known.set(host, k);
          bars.append(k.bar);
        } else if (k.entry !== entry) {
          // a new link for this address: maybe another computer behind the same port
          for (const [rk, row] of rows) if (row.host === host && !entry.runs.some((r) => r.id === row.model.view.id)) drop(rk, row);
        }
        k.entry = entry;
        k.queue = entry.queue;
      }
      if (!k) continue;
      showQueue(host);
      const state = JSON.stringify([entry.status, several(), entry.runs]);
      if (seen.get(entry) === state) continue;
      seen.set(entry, state);
      if (entry.status === "ok") for (const v of entry.runs) upsert(entry, v);
      // away: the runs stay, as last seen
      else for (const row of rows.values()) if (row.host === host) render(row);
    }
    sort();
    // a stream that ended early (the helper was away) is taken up again
    for (const row of rows.values()) if (row.entry.status === "ok" && isActive(row.model.view)) void follow(row);
    empty.hidden = rows.size > 0;
    empty.textContent = [...known.values()].some((k) => k.queue) ? "No runs yet. Open an acquisition and add it to the queue." : "No runs yet. Open an acquisition and press Stitch.";
    box.querySelector("h3")!.textContent = several() ? "Runs on the helpers" : "Runs on the helper";
    box.hidden = !known.size;
  }
  helpers.subscribe(sync);
  sync();

  return {
    add(host, view) {
      const entry = helpers.get(host);
      if (!entry) return;
      upsert(entry, view);
      sort();
      empty.hidden = true;
      void helpers.refresh(host);
    },
  };
}

/** The QC report in a dialog, from a blob URL (no token in any URL). */
async function showReport(helper: Helper, id: string, name: string) {
  let dlg = document.getElementById("report-dialog") as HTMLDialogElement | null;
  if (!dlg) {
    dlg = el("dialog", { id: "report-dialog", className: "report-dialog" });
    document.body.append(dlg);
  }
  const close = el("button", { className: "secondary", textContent: "Close" });
  close.onclick = () => dlg!.close();
  dlg.replaceChildren(el("div", { className: "report-head" }, el("b", {}, `QC report: ${name}`), close), el("p", {}, "Loading…"));
  dlg.showModal();
  try {
    const blob = await helper.runReport(id);
    const url = URL.createObjectURL(blob);
    const frame = el("iframe", { src: url, title: `QC report ${name}` });
    // the report is spimprep's own HTML; no scripts or same-origin access needed
    frame.setAttribute("sandbox", "allow-popups");
    const tab = el("a", { href: url, target: "_blank", textContent: "open in a new tab" });
    dlg.replaceChildren(el("div", { className: "report-head" }, el("b", {}, `QC report: ${name}`), tab, close), frame);
    dlg.addEventListener("close", () => setTimeout(() => URL.revokeObjectURL(url), 60000), { once: true });
  } catch (e) {
    dlg.lastElementChild!.textContent = `Could not load the report: ${(e as Error).message}`;
  }
}
