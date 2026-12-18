/**
 * The helper's runs: queue, state, step and progress (from each run's events
 * stream, resumed with `since` after a dropped connection), log, cancel, QC and
 * its report, and opening the result in the viewer.
 */
import { HelperError, type Helper, type QueueState, type RunView } from "../helper/helper";
import { applyEvent, describeQc, describeQueue, describeRun, isActive, mergeView, newModel, type RunModel } from "../helper/runs";

const POLL_MS = 5000;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...children: (Node | string)[]) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...children);
  return e;
}

function baseName(p: string) {
  return p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? p;
}

export interface RunsPanel {
  add(view: RunView): void;
  /** the helper's queue as last read (null: a helper without a queue) */
  queue(): QueueState | null;
  stop(): void;
  /** queued or running runs */
  active(): number;
}

/** `queued`: the helper has a queue that starts paused (feature "queue"). */
export function runsPanel(box: HTMLElement, helper: Helper, queued = false): RunsPanel {
  const models = new Map<string, RunModel>();
  const rows = new Map<string, HTMLElement>();
  const following = new Set<string>();
  const openLogs = new Set<string>();
  let stopped = false;
  const abort = new AbortController();
  const list = el("div", { className: "run-list" });
  const head = el("h3", {}, "Runs on the helper");
  const empty = el("p", { className: "hint" }, queued ? "No runs yet. Open an acquisition and add it to the queue." : "No runs yet. Open an acquisition and press Stitch.");
  const queueText = el("span", { className: "queue-text" });
  const queueButton = el("button", { className: "queue-button" });
  const queueBar = el("div", { className: "queue-bar" }, queueText, queueButton);
  queueBar.hidden = true;
  box.replaceChildren(head, queueBar, empty, list);
  box.hidden = false;
  let queueState: QueueState | null = null;

  function showQueue(q: QueueState | null) {
    queueState = q;
    queueBar.hidden = !q;
    if (!q) return;
    const d = describeQueue(q);
    queueText.textContent = d.text;
    queueBar.dataset.state = !q.queued && !q.running ? "empty" : q.paused ? "paused" : "running";
    queueButton.hidden = !d.action;
    queueButton.textContent = d.action === "start" ? `Start queue (${q.queued})` : "Pause queue";
    queueButton.className = d.action === "pause" ? "secondary queue-button" : "queue-button";
    queueButton.title = d.action === "pause" ? "The running run finishes; no new run starts until you start the queue again." : "Runs the queued runs one after another.";
    queueButton.disabled = false;
    queueButton.onclick = async () => {
      queueButton.disabled = true;
      try {
        showQueue(await helper.setQueue(d.action === "pause"));
        await refresh();
      } catch (e) {
        alert(`Could not ${d.action} the queue: ${(e as Error).message}`);
        queueButton.disabled = false;
      }
    };
  }

  /** Follows a run's events until it ends; reconnects with the last seq. */
  async function follow(id: string) {
    if (following.has(id)) return;
    following.add(id);
    let delay = 1000;
    try {
      while (!stopped) {
        const m = models.get(id);
        if (!m) return;
        try {
          await helper.events(
            id,
            m.seq,
            (e) => {
              applyEvent(m, e);
              scheduleRender(id);
            },
            abort.signal,
          );
          delay = 1000;
        } catch (e) {
          if (stopped) return;
          console.warn("events:", e);
          await sleep(delay);
          delay = Math.min(delay * 2, 30000);
          continue;
        }
        if (!isActive(m.view)) return;
        // the stream ended while the run is active (helper restarting?): ask again
        await sleep(delay);
        try {
          const v = await helper.run(id);
          Object.assign(m, mergeView(m, v));
          render(id);
          if (!isActive(v)) return;
        } catch {
          /* try the stream again */
        }
      }
    } finally {
      following.delete(id);
    }
  }

  const pending = new Set<string>();
  function scheduleRender(id: string) {
    if (pending.has(id)) return;
    pending.add(id);
    requestAnimationFrame(() => {
      pending.delete(id);
      render(id);
    });
  }

  function upsert(v: RunView) {
    const old = models.get(v.id);
    // in place: a running follow() keeps applying events to this object
    if (old) Object.assign(old, mergeView(old, v));
    else models.set(v.id, newModel(v));
    render(v.id);
    if (isActive(v)) void follow(v.id);
  }

  function render(id: string) {
    const m = models.get(id);
    if (!m) return;
    const v = m.view;
    let row = rows.get(id);
    if (!row) {
      row = el("div", { className: "run" });
      row.dataset.id = id;
      rows.set(id, row);
      list.prepend(row);
    }
    empty.hidden = true;
    row.className = `run ${v.state}`;
    row.dataset.state = v.state;
    const title = el("div", { className: "run-title" }, el("b", {}, baseName(v.output)), el("span", { className: "run-state" }, describeRun(m)));
    title.title = `${v.input}\n→ ${Object.values(v.outputs).join(", ")}\nwork: ${v.work}\n${v.command.join(" ")}`;
    const parts: (Node | string)[] = [title];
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
      const cancel = el("button", { className: "secondary", textContent: v.state === "queued" ? "Remove" : "Cancel" });
      cancel.onclick = async () => {
        if (v.state === "running" && !confirm(`Cancel the run writing ${baseName(v.output)}? Its work folder is kept.`)) return;
        cancel.disabled = true;
        try {
          upsert(await helper.cancelRun(id));
        } catch (e) {
          alert(`Could not cancel: ${(e as Error).message}`);
          cancel.disabled = false;
        }
      };
      actions.append(cancel);
    }
    if (v.qc?.report || (v.state === "done" && v.steps?.qc)) {
      const b = el("button", { className: "secondary qc-report", textContent: "QC report" });
      b.onclick = () => void showReport(helper, id, baseName(v.output));
      actions.append(b);
    }
    if (v.state === "done" && v.outputs.ome_zarr) {
      const b = el("button", { className: "open-result", textContent: "Open result" });
      b.onclick = () => {
        const url = `./index.html#open=${encodeURIComponent(v.outputs.ome_zarr)}`;
        // a new tab opened by the page gets a copy of this tab's helper connection
        if (!window.open(url, "_blank")) location.href = url;
      };
      actions.append(b);
    }
    const log = el("details", { className: "run-log" }, el("summary", {}, "Log"), el("pre", {}, m.log.join("\n") || (isActive(v) ? "…" : "(no log lines read yet)")));
    log.open = openLogs.has(id);
    log.ontoggle = () => {
      if (log.open) {
        openLogs.add(id);
        if (!isActive(v) && !m.log.length) void loadLog(id);
      } else openLogs.delete(id);
    };
    actions.append(log);
    parts.push(actions);
    row.replaceChildren(...parts);
    const pre = log.querySelector("pre")!;
    pre.scrollTop = pre.scrollHeight;
  }

  /** A finished run's log: its events from the start (the stream ends at once). */
  async function loadLog(id: string) {
    const m = models.get(id);
    if (!m) return;
    const fresh = newModel(m.view);
    try {
      await helper.events(id, 0, (e) => applyEvent(fresh, e), abort.signal);
      m.log = fresh.log;
      render(id);
    } catch (e) {
      console.warn(e);
    }
  }

  async function refresh() {
    const { runs, queue } = await helper.runsAndQueue();
    // oldest first, so the newest ends up on top
    for (const v of runs.slice().reverse()) upsert(v);
    showQueue(queue);
  }

  async function poll() {
    while (!stopped) {
      try {
        await refresh();
      } catch (e) {
        if (!(e instanceof HelperError) || e.problem !== "unreachable") console.warn("runs:", e);
      }
      await sleep(POLL_MS);
    }
  }
  void poll();

  return {
    add: (v) => {
      upsert(v);
      void refresh().catch(() => undefined);
    },
    queue: () => queueState,
    stop() {
      stopped = true;
      abort.abort();
      box.hidden = true;
    },
    active: () => [...models.values()].filter((m) => isActive(m.view)).length,
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
