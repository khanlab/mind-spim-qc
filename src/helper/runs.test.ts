/** Runs through the helper: NDJSON, the events stream, the run model, run requests, versions. */
import { describe, expect, it } from "vitest";
import { channelNames, parseSets, runCommand, runFormats } from "../stitch/command";
import { joinChild } from "../stitch/browser";
import { Helper, HelperError, isNewer, ndjsonLines, type QueueState, type RunEvent, type RunView } from "./helper";
import { applyEvent, describeQc, describeQueue, describeRun, mergeView, newModel } from "./runs";

const view = (over: Partial<RunView> = {}): RunView => ({
  id: "r-1",
  state: "queued",
  input: "/d/in",
  output: "/d/out.ome.zarr",
  outputs: { ome_zarr: "/d/out.ome.zarr" },
  formats: null,
  channels: ["A", "B"],
  work: "/d/out_work",
  created: "2026-12-11T10:00:00+00:00",
  started: null,
  finished: null,
  step: null,
  fraction: 0,
  step_fraction: null,
  steps: {},
  qc: null,
  error: null,
  exit_code: null,
  notes: [],
  last_seq: 0,
  command: ["spimprep", "run", "/d/in", "/d/out.ome.zarr"],
  spimprep_version: "0.2.0",
  ...over,
});

let seq = 0;
const ev = (type: string, fields: Record<string, unknown> = {}): RunEvent => ({ seq: ++seq, t: "2026-12-11T10:01:00+00:00", type, ...fields });

describe("ndjsonLines", () => {
  it("splits complete lines and keeps the rest", () => {
    const { items, rest } = ndjsonLines('{"a":1}\n\n{"b":2}\n{"c":');
    expect(items).toEqual([{ a: 1 }, { b: 2 }]);
    expect(rest).toBe('{"c":');
    expect(ndjsonLines(rest + "3}\n").items).toEqual([{ c: 3 }]);
  });
  it("skips broken lines", () => {
    expect(ndjsonLines("nope\n{}\n").items).toEqual([{}]);
  });
});

describe("run model", () => {
  it("follows a run from queued to done", () => {
    seq = 0;
    const m = newModel(view());
    applyEvent(m, ev("state", { state: "queued" }));
    applyEvent(m, ev("state", { state: "running" }));
    expect(m.view.state).toBe("running");
    applyEvent(m, ev("step", { step: "import", status: "start" }));
    applyEvent(m, ev("progress", { step: "import", done: 3, total: 4, unit: "tile slabs" }));
    expect(m.view.step).toBe("import");
    expect(m.view.step_fraction).toBe(0.75);
    expect(m.progress).toBe("import: 3 / 4 tile slabs");
    expect(m.view.fraction).toBeCloseTo(0.41 * 0.75, 2);
    applyEvent(m, ev("log", { level: "INFO", message: "hello" }));
    applyEvent(m, ev("step", { step: "import", status: "end", seconds: 12 }));
    expect(m.view.steps.import.seconds).toBe(12);
    expect(m.progress).toBeNull();
    applyEvent(m, ev("step", { step: "fuse", status: "start" }));
    applyEvent(m, ev("progress", { step: "fuse", stage: "level 0", done: 1, total: 2, unit: "blocks" }));
    expect(m.progress).toBe("fuse (level 0): 1 / 2 blocks");
    expect(describeRun(m, Date.parse("2026-12-11T10:03:00+00:00"))).toBe("running · fuse 50% · 2 min");
    applyEvent(m, ev("qc", { status: "flag", n_flags: 1, flags: ["gains"] }));
    expect(describeQc(m.view.qc)).toBe("QC: 1 flag (gains)");
    applyEvent(m, ev("state", { state: "done" }));
    expect(m.view.state).toBe("done");
    expect(m.view.step).toBeNull();
    expect(m.view.fraction).toBe(1);
    expect(m.log).toEqual(["INFO hello"]);
    expect(m.seq).toBe(seq);
  });

  it("ignores events it has seen (a resumed stream)", () => {
    const m = newModel(view({ state: "running" }));
    applyEvent(m, { seq: 5, t: "", type: "log", level: "INFO", message: "a" });
    applyEvent(m, { seq: 5, t: "", type: "log", level: "INFO", message: "a" });
    applyEvent(m, { seq: 4, t: "", type: "log", level: "INFO", message: "old" });
    expect(m.log).toEqual(["INFO a"]);
  });

  it("failed runs, notes, cancelled", () => {
    const m = newModel(view({ state: "running" }));
    applyEvent(m, ev("note", { message: "queued again after the helper restarted" }));
    applyEvent(m, ev("step", { step: "import", status: "start" }));
    applyEvent(m, ev("step", { step: "import", status: "failed", error: "boom" }));
    applyEvent(m, ev("state", { state: "failed", error: "import: boom" }));
    expect(m.view.notes.map((n) => n.message)).toEqual(["queued again after the helper restarted"]);
    expect(m.view.error).toBe("import: boom");
    expect(describeRun(m)).toBe("failed");
    expect(describeQc({ status: "pass", n_flags: 0 })).toBe("QC: pass");
  });

  it("a newer record replaces the view, keeping the log", () => {
    const m = newModel(view({ state: "running" }));
    applyEvent(m, { seq: 3, t: "", type: "log", level: "INFO", message: "x" });
    const merged = mergeView(m, view({ state: "done", last_seq: 9, steps: { import: { seconds: 1 } } }));
    expect(merged.view.state).toBe("done");
    expect(merged.log).toEqual(["INFO x"]);
    expect(merged.stepFraction.import).toBe(1);
    // an older record than the stream is ignored
    expect(mergeView(m, view({ state: "queued", last_seq: 1 }))).toBe(m);
  });

  it("queue position", () => {
    expect(describeRun(newModel(view({ position: 0 })))).toBe("queued (next)");
    expect(describeRun(newModel(view({ position: 2 })))).toBe("queued (2 ahead)");
  });
});

function streamResponse(chunks: string[], status = 200): Response {
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const ch of chunks) c.enqueue(new TextEncoder().encode(ch));
      c.close();
    },
  });
  return new Response(body, { status, headers: { "Content-Type": "application/x-ndjson" } });
}

describe("Helper runs API", () => {
  it("streams events across chunk boundaries and resumes after since", async () => {
    const urls: string[] = [];
    const h = new Helper({ host: "127.0.0.1:8765", token: "t" }, (async (url: string, init: RequestInit) => {
      urls.push(url);
      expect((init.headers as Record<string, string>).Authorization).toBe("Bearer t");
      return streamResponse(['{"seq":3,"type":"log","t":"","message":"a"}\n{"seq":4,"ty', 'pe":"state","t":"","state":"done"}\n']);
    }) as typeof fetch);
    const got: RunEvent[] = [];
    const last = await h.events("r-1", 2, (e) => got.push(e));
    expect(urls[0]).toBe("http://127.0.0.1:8765/api/runs/r-1/events?since=2");
    expect(got.map((e) => e.seq)).toEqual([3, 4]);
    expect(last).toBe(4);
    // events at or before since are dropped
    const again: RunEvent[] = [];
    expect(await h.events("r-1", 3, (e) => again.push(e))).toBe(4);
    expect(again.map((e) => e.seq)).toEqual([4]);
  });

  it("a refused run carries the code, field and check problems", async () => {
    const h = new Helper({ host: "127.0.0.1:8765", token: "t" }, (async () =>
      new Response(JSON.stringify({ error: "3 tile files missing", code: "check_failed", field: "input", problems: [{ level: "error", text: "3 tile files missing" }] }), {
        status: 422,
      })) as typeof fetch);
    try {
      await h.submitRun({ input: "/d/in", output: "/d/out.ome.zarr" });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(HelperError);
      const err = e as HelperError & { problems?: unknown[] };
      expect([err.status, err.code, err.field]).toEqual([422, "check_failed", "input"]);
      expect(err.problems).toHaveLength(1);
    }
  });

  it("update refusals", async () => {
    const h = new Helper({ host: "127.0.0.1:8765", token: "t" }, (async () =>
      new Response(JSON.stringify({ error: "1 run is queued or running", code: "runs_active", active_runs: 1 }), { status: 409 })) as typeof fetch);
    await expect(h.startUpdate()).rejects.toMatchObject({ code: "runs_active", status: 409 });
  });
});

describe("run requests", () => {
  it("parses key=value lines", () => {
    const r = parseSets('fusion.backend=cupy\n# comment\n\nworkers=4\nregistration.registration_binning={"z":1}\nbad line\n=x');
    expect(r.values).toEqual({ "fusion.backend": "cupy", workers: 4, "registration.registration_binning": { z: 1 } });
    expect(r.pairs[0]).toEqual(["fusion.backend", "cupy"]);
    expect(r.errors).toEqual(["not key=value: bad line", "not key=value: =x"]);
  });
  it("adds --set to the command", () => {
    const cmd = runCommand({ input: "/d/in", output: "/d/o.ome.zarr", format: "ome_zarr", stains: [], platform: "linux", sets: [["workers", "4"], ["a.b", '{"z":1}']] });
    expect(cmd).toBe(`spimprep run /d/in /d/o.ome.zarr --set workers=4 --set 'a.b={"z":1}'`);
  });
  it("channels and formats", () => {
    expect(channelNames(["a", " b "])).toEqual(["a", "b"]);
    expect(channelNames(["a", ""])).toBeNull();
    expect(runFormats("both")).toEqual(["ome_zarr", "imaris"]);
  });
  it("joins child folders", () => {
    expect(joinChild("/data", "b")).toBe("/data/b");
    expect(joinChild("/", "b")).toBe("/b");
    expect(joinChild("D:\\", "b")).toBe("D:\\b");
    expect(joinChild("D:\\data", "b")).toBe("D:\\data\\b");
  });
});

describe("isNewer", () => {
  it("compares release versions", () => {
    expect(isNewer("0.2.0", "0.1.0")).toBe(true);
    expect(isNewer("0.1.0", "0.1")).toBe(false);
    expect(isNewer("0.10.0", "0.9.1")).toBe(true);
    expect(isNewer("0.2.0rc1", "0.2.0")).toBe(false);
    expect(isNewer("0.2.0", "0.2.0rc1")).toBe(true);
    expect(isNewer(null, "0.1.0")).toBe(false);
  });
});

describe("mergeView after the stream saw the end", () => {
  it("keeps done when the record still says running", () => {
    const m = newModel(view({ state: "running" }));
    applyEvent(m, { seq: 7, t: "", type: "state", state: "done" });
    expect(mergeView(m, view({ state: "running", last_seq: 7 }))).toBe(m);
    expect(mergeView(m, view({ state: "done", last_seq: 7 })).view.state).toBe("done");
  });
});

describe("describeQueue", () => {
  const q = (o: Partial<QueueState>): QueueState => ({ mode: "manual", paused: true, queued: 0, running: 0, ...o });
  it("offers Start when paused with runs waiting", () => {
    expect(describeQueue(q({ queued: 2 }))).toEqual({ text: "Queue paused: 2 runs waiting. Start it when you have added all runs.", action: "start" });
    expect(describeQueue(q({})).action).toBeNull();
    expect(describeQueue(q({ running: 1, queued: 1 })).action).toBe("start");
  });
  it("offers Pause while running", () => {
    expect(describeQueue(q({ paused: false, running: 1, queued: 1 }))).toEqual({ text: "Queue running: 1 run waiting after the current one.", action: "pause" });
  });
  it("has no button in auto mode", () => {
    expect(describeQueue(q({ mode: "auto", paused: false, queued: 1 })).action).toBeNull();
  });
});
