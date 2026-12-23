// Several helpers at once, in headless Chromium, against two small fakes of
// `spimprep serve` (run by CI on every PR; the real one: scripts/helper-e2e.mjs).
//
//   npm run build && npx vite preview --port 4173 --strictPort &
//   node scripts/make-fixtures.mjs /tmp/fixtures
//   node scripts/helpers-smoke.mjs http://localhost:4173 /tmp/fixtures OUT_DIR
//
// Checks: both connect and are remembered; their runs are in one list; a run, a
// queue button and Open result go to the right helper, also after switching; a
// helper that stopped is grey, and comes back; forgetting one. Screenshots go to
// OUT_DIR. Exit code 1 when a check fails.
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";

const [base, fixtures, out] = process.argv.slice(2);
if (!out) {
  console.error("usage: node scripts/helpers-smoke.mjs BASE_URL FIXTURES_DIR OUT_DIR");
  process.exit(2);
}
mkdirSync(out, { recursive: true });
const { chromium } = await import("playwright-core").catch(() => import("playwright"));
const ZARR = resolve(fixtures, "synthetic.ome.zarr");
const TILES = ["s_Blaze[00 x 00]_C00.ome.tif", "s_Blaze[01 x 00]_C00.ome.tif"];

/** A z-stack of `pages` planes, each IFD before its plane, with the Blaze OME-XML. */
function tile(w = 32, h = 24, pages = 6) {
  const positions = TILES.map((n, i) => `${n};;(${i * 28},0)`).join("|");
  const xml = Buffer.from(
    `<?xml version="1.0"?><OME><Image><Pixels SizeX="${w}" SizeY="${h}" SizeZ="${pages}" SizeC="1" SizeT="1" PixelType="uint16" PhysicalSizeX="1" PhysicalSizeY="1" PhysicalSizeZ="1"/></Image><TileConfiguration>${positions}</TileConfiguration></OME>\0`,
  );
  const nTags = 9;
  const ifd = 2 + nTags * 12 + 4;
  const plane = w * h * 2;
  const b = Buffer.alloc(8 + pages * (ifd + plane) + xml.length);
  const descAt = 8 + pages * (ifd + plane);
  xml.copy(b, descAt);
  b.write("II", 0);
  b.writeUInt16LE(42, 2);
  b.writeUInt32LE(8, 4);
  for (let k = 0; k < pages; k++) {
    const at = 8 + k * (ifd + plane);
    const data = at + ifd;
    b.writeUInt16LE(nTags, at);
    const tags = [
      [256, 3, 1, w],
      [257, 3, 1, h],
      [258, 3, 1, 16],
      [259, 3, 1, 1],
      [270, 2, k ? 1 : xml.length, k ? 0 : descAt],
      [273, 4, 1, data],
      [277, 3, 1, 1],
      [278, 3, 1, h],
      [279, 4, 1, plane],
    ];
    tags.forEach(([tag, type, count, value], i) => {
      const o = at + 2 + i * 12;
      b.writeUInt16LE(tag, o);
      b.writeUInt16LE(type, o + 2);
      b.writeUInt32LE(count, o + 4);
      b.writeUInt32LE(value, o + 8);
    });
    b.writeUInt32LE(k + 1 < pages ? at + ifd + plane : 0, at + 2 + nTags * 12);
    for (let i = 0; i < w * h; i++) b.writeUInt16LE(100 + k * 10 + i, data + 2 * i);
  }
  return b;
}
const TILE = tile();

/** A computer with /data/NAME (a Blaze acquisition) and one finished run whose result is the fixture. */
class FakeHelper {
  constructor(name, cpus, created) {
    Object.assign(this, { name, cpus, token: `token-${name}`, port: 0, log: [], submitted: [], paused: true });
    this.dir = `/data/${name}`;
    this.runs = [this.run({ id: `done-${name}`, state: "done", fraction: 1, created, output: ZARR, outputs: { ome_zarr: ZARR } })];
  }
  run(o) {
    return {
      id: "", state: "queued", input: this.dir, output: "", outputs: {}, formats: null, channels: null, work: `${this.dir}_work`, created: "", started: null, finished: null,
      step: null, fraction: 0, step_fraction: null, steps: {}, qc: null, error: null, exit_code: null, notes: [], last_seq: 0, command: ["spimprep", "run"], spimprep_version: "0.5.0", ...o,
    };
  }
  get host() {
    return `127.0.0.1:${this.port}`;
  }
  get queue() {
    return { mode: "manual", paused: this.paused, queued: this.runs.filter((r) => r.state === "queued").length, running: 0 };
  }
  link(page) {
    return `${base}/${page}#helper=${this.host}&token=${this.token}`;
  }
  async start() {
    this.server = createServer((req, res) => void this.answer(req, res));
    await new Promise((r) => this.server.listen(this.port, "127.0.0.1", r));
    this.port = this.server.address().port;
  }
  async stop() {
    this.server.closeAllConnections();
    await new Promise((r) => this.server.close(r));
  }
  async answer(req, res) {
    const url = new URL(req.url, "http://x");
    const cors = {
      "Access-Control-Allow-Origin": req.headers.origin ?? "null",
      "Access-Control-Allow-Headers": "Authorization, Content-Type, Range",
      "Access-Control-Allow-Methods": "GET, HEAD, POST",
      "Access-Control-Allow-Private-Network": "true",
      "Access-Control-Expose-Headers": "Content-Range, Content-Length",
    };
    const json = (status, body) => {
      res.writeHead(status, { ...cors, "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method === "OPTIONS") return res.writeHead(204, cors).end();
    this.log.push(`${req.method} ${url.pathname}`);
    if (req.headers.authorization !== `Bearer ${this.token}`) return json(401, { error: "missing or wrong token", code: "bad_token" });
    let body = "";
    for await (const c of req) body += c;
    if (url.pathname === "/api/version")
      return json(200, {
        api_version: 1, spimprep_version: "0.5.0", latest_version: null, features: ["check", "files", "runs", "queue", "imaris"], platform: { os: "Linux", release: "6", machine: "x86_64", python: "3.12" },
        cpus: this.cpus, memory_bytes: 64 * 2 ** 30, gpus: [], roots: null, max_runs: 1, work_root: `/scratch/${this.name}`, clean_work: true, queue: this.queue,
      });
    if (url.pathname === "/api/fs/roots") return json(200, { roots: [{ path: "/data", label: "Data" }], recent: [] });
    if (url.pathname === "/api/fs") {
      const path = url.searchParams.get("path");
      if (path === "/data") return json(200, { path, parent: "/", blaze: false, free_bytes: null, entries: [{ name: this.name, kind: "dir", blaze: true }] });
      if (path === this.dir) return json(200, { path, parent: "/data", blaze: true, free_bytes: null, entries: TILES.map((name) => ({ name, kind: "file", size: TILE.length })) });
      return json(404, { error: `no such folder: ${path}`, code: "not_found" });
    }
    if (url.pathname === "/api/check") {
      const ok = JSON.parse(body).input === this.dir;
      return json(200, { ok, acquisition: null, problems: ok ? [] : [{ level: "error", text: "not on this computer" }] });
    }
    if (url.pathname === "/api/queue") {
      this.paused = JSON.parse(body).paused;
      return json(200, this.queue);
    }
    if (url.pathname === "/api/runs" && req.method === "POST") {
      const r = JSON.parse(body);
      this.submitted.push(r);
      const run = this.run({ id: `new-${this.name}`, created: new Date().toISOString(), input: r.input, output: r.output, position: 0 });
      this.runs.unshift(run);
      return json(201, run);
    }
    if (url.pathname === "/api/runs") return json(200, { runs: this.runs, queue: this.queue });
    if (url.pathname.endsWith("/events")) return res.writeHead(200, cors).end();
    const run = this.runs.find((r) => url.pathname === `/api/runs/${r.id}`);
    if (run) return json(200, run);
    if (url.pathname.startsWith("/files/")) {
      const path = "/" + decodeURIComponent(url.pathname.slice(7));
      let data = null;
      if (TILES.some((t) => path === `${this.dir}/${t}`)) data = TILE;
      else if (path.startsWith(ZARR) && statSync(path, { throwIfNoEntry: false })?.isFile()) data = readFileSync(path);
      if (!data) return json(404, { error: `no such file: ${path}`, code: "not_found" });
      const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "");
      if (!m) return res.writeHead(200, { ...cors, "Content-Length": data.length }).end(req.method === "HEAD" ? undefined : data);
      const part = data.subarray(Number(m[1]), Number(m[2]) + 1);
      return res.writeHead(206, { ...cors, "Content-Length": part.length, "Content-Range": `bytes ${m[1]}-${Number(m[1]) + part.length - 1}/${data.length}` }).end(part);
    }
    json(404, { error: "no such endpoint", code: "not_found" });
  }
}

let failed = 0;
const ok = (cond, msg) => {
  console.log(`${cond ? "ok  " : "FAIL"} ${msg}`);
  if (!cond) failed++;
};

const a = new FakeHelper("alpha", 12, "2026-01-01T10:00:00Z");
const b = new FakeHelper("beta", 128, "2026-01-02T10:00:00Z");
await Promise.all([a.start(), b.start()]);
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 1 });
await context.grantPermissions(["local-network-access"]).catch(() => {});
const errors = [];
context.on("weberror", (e) => errors.push(e.error().message));
const page = await context.newPage();
const pill = (h, p = page) => p.locator(`#helper-status .helper[data-host="${h.host}"]`);
const using = (h, p = page) => p.waitForSelector(`#helper-status .helper.current[data-host="${h.host}"]`, { timeout: 15000 });
const folder = (h, p = page) => p.locator("#fs-list li.blaze", { hasText: h.name }).waitFor({ timeout: 15000 });
const shot = (name, p = page) => p.screenshot({ path: join(out, `helpers-${name}.png`), fullPage: true });

try {
  // 1. one helper: as before
  await page.goto(a.link("stitch.html"));
  await folder(a);
  ok(/^Helper: spimprep 0\.5\.0 · 12 cores/.test(await page.textContent("#helper-status")), `one helper: ${await page.textContent("#helper-status")}`);
  ok((await page.locator(".run-host").count()) === 0, "one helper: runs don't name it");

  // 2. the second one's link in the same tab
  await page.evaluate((h) => void (location.hash = h), new URL(b.link("stitch.html")).hash);
  await using(b);
  await folder(b);
  ok(!page.url().includes("token"), "second link: token taken out of the address bar");
  ok((await page.locator("#helper-status .ok.helper").count()) === 2, `both connected: ${await page.textContent("#helper-status")}`);
  ok((await page.textContent("#fs-title")).includes(b.host), `its folders: ${await page.textContent("#fs-title")}`);
  await page.waitForSelector(`.run[data-id="done-beta"]`);
  const ids = await page.$$eval("#runs .run", (rs) => rs.map((r) => `${r.dataset.id} ${r.querySelector(".run-host")?.textContent}`));
  ok(ids.join() === `done-beta on ${b.host},done-alpha on ${a.host}`, `one list, newest first: ${ids.join(", ")}`);
  await shot("both");

  // 3. an acquisition stays with its helper when the page switches to another one
  await page.locator("#fs-list li.blaze button", { hasText: "Open" }).click();
  await page.waitForSelector("#app:not([hidden])", { timeout: 15000 });
  await pill(a).locator(".use").click();
  await using(a);
  ok((await page.textContent("#run-start")).endsWith(b.host), `the button names its helper: ${await page.textContent("#run-start")}`);
  ok((await page.inputValue("#run-work-root")) === "/scratch/beta", "with that helper's work root");
  await page.waitForFunction(() => /accepts this folder/.test(document.getElementById("checks").textContent));
  await page.click("#run-start");
  await page.waitForSelector(`.run[data-id="new-beta"][data-host="${b.host}"]`);
  ok(b.submitted.length === 1 && b.submitted[0].input === b.dir && !a.submitted.length, "the run went to the helper that has the acquisition");
  await page.waitForFunction((h) => [...document.querySelectorAll(".queue-bar")].some((x) => x.textContent.includes(h) && x.textContent.includes("1 run waiting")), b.host);
  await page.locator(".queue-bar", { hasText: b.host }).locator("button").click();
  await page.waitForFunction((h) => [...document.querySelectorAll(".queue-bar")].some((x) => x.textContent.includes(h) && x.dataset.state === "running"), b.host);
  ok(!b.paused && a.paused, "Start queue: only that helper's");
  await shot("stitch");

  // 4. back, and forward: the address says which helper
  await page.click("#another");
  await folder(a);
  await page.goForward();
  await page.waitForSelector("#app:not([hidden])", { timeout: 15000 });
  await using(b);
  ok((await page.textContent("#run-input")) === b.dir, "Forward opens it on its helper again");

  // 5. Open result: read through the helper that has the run
  await pill(a).locator(".use").click();
  await using(a);
  const before = [a.log.length, b.log.length];
  const [viewer] = await Promise.all([context.waitForEvent("page"), page.locator('.run[data-id="done-beta"] .open-result').click()]);
  await viewer.waitForSelector("#drop[hidden]", { state: "attached", timeout: 60000 });
  await using(b, viewer);
  const files = (h, n) => h.log.slice(n).filter((l) => l.includes("/files/")).length;
  ok(files(a, before[0]) === 0 && files(b, before[1]) > 0, `Open result: ${files(b, before[1])} reads from its helper, none from the other`);
  ok(!/open=|on=/.test(viewer.url()), "the viewer took the path out of the address");
  ok((await page.locator(`.helper.current[data-host="${a.host}"]`).count()) === 1, "the other tab keeps its own helper");
  await viewer.close();

  // 6. a helper that stops: its runs stay; remembered but away it is grey, without an alarm
  await b.stop();
  await pill(b).and(page.locator(".error")).waitFor({ timeout: 15000 });
  ok(/not connected/.test(await page.textContent('.run[data-id="done-beta"] .run-host')), "stopped: its runs stay listed");
  const late = await context.newPage();
  await late.goto(`${base}/stitch.html`);
  await using(a, late);
  await pill(b, late).and(late.locator(".off")).waitFor({ timeout: 15000 });
  ok((await late.locator("#helper-problem").count()) === 0, "a new tab: grey, no error panel");
  await folder(a, late);
  await pill(b, late).locator(".why").click();
  ok(/not running/.test(await late.textContent("#helper-problem")), "why? explains");
  await shot("away", late);
  await late.goto(`${base}/index.html#${new URLSearchParams({ open: ZARR, on: b.host })}`);
  await late.waitForFunction(() => /is not connected/.test(document.getElementById("status").textContent), null, { timeout: 15000 });
  ok(await late.isVisible("#drop"), `a path of a helper that is away isn't opened elsewhere: ${await late.textContent("#status")}`);

  // 7. it comes back
  await b.start();
  await pill(b).and(page.locator(".ok")).waitFor({ timeout: 70000 });
  ok(true, "back again without a new link");

  // 8. restarted: its new link replaces the old one; an old link explains itself
  b.token = "token-new";
  await late.goto(b.link("stitch.html"));
  await using(b, late);
  ok((await late.locator("#helper-status .helper").count()) === 2, "restarted: the new link replaces the old one");
  await late.goto("about:blank");
  await late.goto(`${base}/stitch.html#helper=${b.host}&token=old`);
  await late.waitForSelector("#helper-problem", { timeout: 15000 });
  ok(/restarted/.test(await late.textContent("#helper-problem")), "an old link: says it was restarted");
  await using(a, late);
  ok(true, "and the other helper is used meanwhile");

  // 9. forget one, in all tabs
  await pill(b, late).locator(".forget").click();
  await page.waitForFunction(() => document.querySelectorAll("#helper-status .helper").length === 1, null, { timeout: 15000 });
  ok((await page.locator('.run[data-id="done-beta"]').count()) === 0, "forgotten in the other tab too, with its runs");
  ok(/^Helper: spimprep/.test(await page.textContent("#helper-status")), "one helper: the header as before");
  await pill(a, late).locator(".forget").click();
  await late.waitForSelector("#start-nohelper:not([hidden])");
  ok((await late.locator("#helper-status").count()) === 0 && !(await late.isVisible("#runs")), "none left: how to start one");

  // 10. a link to another computer
  await late.goto(`${base}/stitch.html#helper=evil.example:80&token=x`);
  await late.waitForSelector("#helper-problem");
  ok(/not on this computer/.test(await late.textContent("#helper-problem")), "a link to another computer is ignored");
} catch (e) {
  ok(false, e.message);
  for (const [i, p] of context.pages().entries()) await shot(`error-${i}`, p).catch(() => {});
}
ok(errors.length === 0, `no page errors${errors.length ? `: ${errors.join("; ")}` : ""}`);
await browser.close();
await Promise.all([a.stop(), b.stop()].map((p) => p.catch(() => {})));
console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
