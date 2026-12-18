/**
 * Runs of the local helper, as the runs panel shows them: a run's record
 * (GET /api/runs/{id}) kept up to date by its events stream. No DOM here, so it
 * is tested in node. Mirrors spimprep_core/serve/runs.py (Progress).
 */
import type { QueueState, RunEvent, RunState, RunView } from "./helper";

/** Share of a whole run per step (spimprep_core/serve/runs.py STEP_WEIGHTS). */
export const STEP_WEIGHTS: Record<string, number> = { import: 0.41, flatfield: 0.12, register: 0.17, fuse: 0.27, qc: 0.03 };

export const ACTIVE: RunState[] = ["queued", "running"];
export const isActive = (r: { state: RunState }) => ACTIVE.includes(r.state);

const MAX_LOG = 400;

export interface RunModel {
  view: RunView;
  /** last event seq applied (resume the stream after it) */
  seq: number;
  /** steps started and not ended, innermost last */
  open: string[];
  /** done/total per step (1 when ended) */
  stepFraction: Record<string, number>;
  /** the latest progress event's text, e.g. "fuse: 120 / 512 blocks" */
  progress: string | null;
  /** log lines ("INFO message"), at most MAX_LOG */
  log: string[];
}

export function newModel(view: RunView): RunModel {
  const stepFraction: Record<string, number> = {};
  for (const s of Object.keys(view.steps ?? {})) stepFraction[s] = 1;
  if (view.step && view.step_fraction !== null) stepFraction[view.step] = view.step_fraction;
  return { view: { ...view }, seq: 0, open: view.step ? [view.step] : [], stepFraction, progress: null, log: [] };
}

/** A newer record from GET /api/runs replaces the view; events seen since are kept. */
export function mergeView(m: RunModel, view: RunView): RunModel {
  // the stream is ahead of the record (or saw the run end before the record did)
  if (view.last_seq < m.seq || (view.last_seq === m.seq && isActive(view) && !isActive(m.view))) return m;
  const next = newModel(view);
  return { ...next, seq: m.seq, log: m.log, progress: isActive(view) ? m.progress : null };
}

function fraction(m: RunModel): number {
  const total = Object.values(STEP_WEIGHTS).reduce((a, b) => a + b, 0);
  let done = 0;
  for (const [s, w] of Object.entries(STEP_WEIGHTS)) done += w * Math.min(1, m.stepFraction[s] ?? 0);
  return Math.round((1000 * done) / total) / 1000;
}

/** Applies one event (in place) and returns the model. */
export function applyEvent(m: RunModel, e: RunEvent): RunModel {
  if (typeof e.seq === "number") {
    if (e.seq <= m.seq) return m;
    m.seq = e.seq;
  }
  const v = m.view;
  switch (e.type) {
    case "state": {
      v.state = e.state as RunState;
      if (e.state === "running" && !v.started) v.started = e.t;
      if (!isActive(v)) {
        v.finished = v.finished ?? e.t;
        m.open = [];
        m.progress = null;
      }
      if (e.error) v.error = String(e.error);
      if (v.state === "done") v.fraction = 1;
      break;
    }
    case "step": {
      const name = String(e.step);
      if (e.status === "start") {
        m.open.push(name);
        m.stepFraction[name] = 0;
      } else {
        m.open = m.open.filter((s) => s !== name);
        if (e.status === "end") m.stepFraction[name] = 1;
        v.steps = { ...v.steps, [name]: { seconds: e.seconds as number } };
        if (e.status === "failed" && e.error) v.error = String(e.error);
      }
      m.progress = null;
      break;
    }
    case "progress": {
      const total = Number(e.total) || 0;
      const done = Number(e.done) || 0;
      if (total > 0) m.stepFraction[String(e.step)] = Math.min(1, done / total);
      m.progress = `${e.step}${e.stage ? ` (${e.stage})` : ""}: ${done} / ${total}${e.unit ? ` ${e.unit}` : ""}`;
      break;
    }
    case "log":
      m.log.push(`${e.level ?? ""} ${e.message ?? ""}`.trim());
      if (m.log.length > MAX_LOG) m.log.splice(0, m.log.length - MAX_LOG);
      break;
    case "qc": {
      const { seq: _s, t: _t, type: _ty, ...qc } = e;
      v.qc = qc as unknown as RunView["qc"];
      break;
    }
    case "note":
      v.notes = [...(v.notes ?? []), { t: e.t, message: String(e.message ?? "") }];
      break;
  }
  v.step = isActive(v) ? (m.open[m.open.length - 1] ?? null) : null;
  v.step_fraction = v.step ? (m.stepFraction[v.step] ?? null) : null;
  if (v.state !== "done") v.fraction = fraction(m);
  return m;
}

export function formatSeconds(s: number | null | undefined): string {
  if (s === null || s === undefined || !Number.isFinite(s)) return "";
  if (s < 60) return `${Math.round(s)} s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

/** One line about a run's state, e.g. "running · fuse 41% · 12 min". */
export function describeRun(m: RunModel, now: number = Date.now()): string {
  const v = m.view;
  const since = (t: string | null) => (t ? (now - Date.parse(t)) / 1000 : null);
  switch (v.state) {
    case "queued":
      return v.position ? `queued (${v.position} ahead)` : "queued (next)";
    case "running": {
      const parts = ["running"];
      if (v.step) parts.push(`${v.step}${v.step_fraction !== null ? ` ${Math.round(v.step_fraction * 100)}%` : ""}`);
      const s = since(v.started);
      if (s !== null) parts.push(formatSeconds(s));
      return parts.join(" · ");
    }
    case "done": {
      const s = v.started && v.finished ? (Date.parse(v.finished) - Date.parse(v.started)) / 1000 : null;
      return `done${s !== null ? ` in ${formatSeconds(s)}` : ""}`;
    }
    default:
      return v.state;
  }
}

/** "QC: pass" / "QC: 2 flags (registration_residuals, gains)". */
export function describeQc(qc: RunView["qc"]): string | null {
  if (!qc) return null;
  if (qc.status === "pass") return "QC: pass";
  const n = qc.n_flags ?? qc.flags?.length ?? 0;
  const flags = qc.flags?.length ? ` (${qc.flags.join(", ")})` : "";
  return `QC: ${n} flag${n === 1 ? "" : "s"}${flags}`;
}

/**
 * The queue line of the runs panel and its button: "start" (paused with runs
 * waiting), "pause" (started, runs left to start) or none.
 */
export function describeQueue(q: QueueState): { text: string; action: "start" | "pause" | null } {
  const waiting = `${q.queued} run${q.queued === 1 ? "" : "s"} waiting`;
  if (q.mode === "auto") return { text: q.queued ? `Runs start as soon as they are queued (${waiting}).` : "Runs start as soon as they are queued.", action: null };
  if (q.paused) {
    if (q.running) return { text: `Queue paused: the running run finishes, ${waiting}.`, action: q.queued ? "start" : null };
    return q.queued ? { text: `Queue paused: ${waiting}. Start it when you have added all runs.`, action: "start" } : { text: "Queue empty. Add runs, then start the queue.", action: null };
  }
  return { text: q.queued ? `Queue running: ${waiting} after the current one.` : "Queue running: the last run.", action: "pause" };
}
