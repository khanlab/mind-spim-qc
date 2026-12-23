// End to end with a real `spimprep serve` in headless Chromium: connect from the
// helper link, find the acquisition with the folder browser, spimprep's check,
// add it to the queue (work root), back to the folder list and Back, start the
// queue, follow the run (state, step, progress, log), QC and its report, the
// runs panel after a reload, #open=PATH, Open result in the viewer, the update
// panel, and cancelling a second run.
//
//   node scripts/helper-e2e.mjs LINK DATA_DIR BLAZE_NAME OUT_DIR [SETS_FILE] [STAINS]
//
// LINK: the link spimprep serve printed (its site_url must point at a build of
// this site, e.g. `spimprep serve --site-url http://localhost:4173/stitch.html
// --allow-origin http://localhost:4173`). DATA_DIR holds the Blaze folder
// BLAZE_NAME; outputs are written next to it. SETS_FILE: `key=value` lines for
// Advanced settings (small settings for test data). STAINS: comma-separated.
// Screenshots go to OUT_DIR. Exit code 1 when a check fails.
// spimprep_core/tests/e2e/site_e2e.py (khanlab/SPIMprep) runs all of this.
import { readFileSync } from "node:fs";

const [link, dataDir, blazeName, out, setsFile, stainsArg] = process.argv.slice(2);
if (!out) {
  console.error("usage: node scripts/helper-e2e.mjs LINK DATA_DIR BLAZE_NAME OUT_DIR [SETS_FILE] [STAINS]");
  process.exit(2);
}
// playwright-core here; the full playwright package when NODE_PATH points at one
const { chromium } = await import("playwright-core").catch(() => import("playwright"));
const RUN_TIMEOUT = Number(process.env.E2E_RUN_TIMEOUT_S ?? 900) * 1000;
const site = new URL(link);
const base = site.origin + site.pathname.replace(/[^/]*$/, "");
const sep = dataDir.includes("\\") ? "\\" : "/";
const outputPath = (name) => dataDir.replace(/[\\/]+$/, "") + sep + name;

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
const context = await browser.newContext({ viewport: { width: 1500, height: 1000 }, deviceScaleFactor: 1 });
// what the user allows once on the public site (harmless for localhost)
await context.grantPermissions(["local-network-access"]).catch((e) => console.log("     grantPermissions:", e.message));
const page = await context.newPage();
const errors = [];
page.on("pageerror", (e) => {
  errors.push(e.message);
  console.log("pageerror:", e.message);
});
page.on("console", (m) => m.type() === "error" && console.log("console error:", m.text()));
page.on("dialog", (d) => d.accept()); // the cancel confirmation
let failed = 0;
const ok = (cond, msg) => {
  console.log(`${cond ? "ok  " : "FAIL"} ${msg}`);
  if (!cond) failed++;
};
const shot = (name, p = page) => p.screenshot({ path: `${out}/${name}.png`, fullPage: true });
const runRow = (id) => page.locator(`.run[data-id="${id}"]`);

try {
  // 1. connect from the link
  await page.goto(link);
  await page.waitForFunction(() => /Helper: (spimprep|not)/.test(document.getElementById("helper-status")?.textContent ?? ""), null, { timeout: 30000 });
  const status = await page.textContent("#helper-status");
  ok(/^Helper: spimprep /.test(status), `connected: ${status}`);
  ok(!page.url().includes("token"), "token taken out of the address bar");

  // 2. folder browser: go to the data folder, the acquisition is marked
  await page.waitForSelector("#fs-browser:not([hidden])", { timeout: 20000 });
  // the first listing (home, or the last folder)
  await page.waitForFunction(() => /\d+ folders?,/.test(document.getElementById("fs-info").textContent), null, { timeout: 30000 });
  await page.fill("#fs-path", dataDir);
  await page.click("#fs-form button[type=submit]");
  const entry = page.locator("#fs-list li.blaze", { hasText: blazeName });
  await entry.waitFor({ timeout: 20000 });
  ok(true, `folder browser marks ${blazeName} as a Blaze acquisition`);
  await shot("e2e_1_browser");
  await entry.locator("button", { hasText: "Open" }).click();

  // 3. raw tiles through /files, and spimprep's own check
  await page.waitForSelector("#app:not([hidden])", { timeout: 120000 });
  await page.waitForFunction(() => /^Read \d+ tiles/.test(document.getElementById("read-status").textContent), null, { timeout: 120000 });
  ok(true, `montage: ${await page.textContent("#read-status")}`);
  const input = await page.textContent("#run-input");
  ok(input.endsWith(blazeName), `the run's input is the real path: ${input}`);
  await page.waitForSelector("#checks li.helper", { timeout: 60000 });
  const helperChecks = await page.$$eval("#checks li.helper", (lis) => lis.map((l) => `${l.className}: ${l.textContent}`));
  ok(helperChecks.some((c) => /spimprep accepts this folder/.test(c)), `spimprep check: ${helperChecks.join(" | ")}`);
  await page.waitForFunction(() => /Free on the helper's computer/.test(document.getElementById("run-disk").textContent), null, { timeout: 30000 });
  ok(true, "free disk space from the helper next to the estimate");

  // 4. stitch
  const stains = (stainsArg ?? "").split(",").filter(Boolean);
  const stainInputs = page.locator("#run-stains input");
  for (let i = 0; i < stains.length && i < (await stainInputs.count()); i++) await stainInputs.nth(i).fill(stains[i]);
  ok((await page.inputValue("#run-format")) === "imaris", "Imaris is the default output");
  await page.selectOption("#run-format", "ome_zarr"); // the viewer opens OME-Zarr
  await page.fill("#run-output", outputPath("e2e.ome.zarr"));
  const workRoot = outputPath("e2e_workroot");
  await page.fill("#run-work-root", workRoot);
  const workText = await page.textContent("#run-work");
  ok(workText.includes(workRoot) && /e2e_work$/.test(workText), `work folder under the work root: ${workText}`);
  ok(await page.isChecked("#run-clean"), "intermediate files deleted by default");
  if (setsFile) {
    await page.click("#run-advanced summary");
    await page.fill("#run-set", readFileSync(setsFile, "utf8"));
  }
  ok(await page.isVisible("#run-start"), `queue button: ${await page.textContent("#run-start")}`);
  const before = await page.$$eval("#runs .run", (rs) => rs.map((r) => r.dataset.id));
  await page.click("#run-start");
  await page.waitForFunction((b) => [...document.querySelectorAll("#runs .run")].some((r) => !b.includes(r.dataset.id)), before, { timeout: 20000 });
  const id = await page.$$eval("#runs .run", (rs, b) => rs.map((r) => r.dataset.id).find((x) => !b.includes(x)), before);
  ok(!!id, `run ${id} added: ${await page.textContent("#run-msg")}`);
  const runTitle = await runRow(id).locator(".run-title").getAttribute("title");
  ok(runTitle.includes(`work: ${workRoot}`) && runTitle.includes("--clean-work"), "the run uses the work root and cleans up");
  await page.waitForTimeout(1000);
  ok((await runRow(id).getAttribute("data-state")) === "queued", "the run waits in the queue");
  await page.waitForSelector("#runs .queue-button:not([hidden])", { timeout: 10000 });
  ok(/Start queue/.test(await page.textContent("#runs .queue-button")), `queue: ${await page.textContent("#runs .queue-text")}`);
  await shot("e2e_1b_queued");

  // 4b. back to the folder list, then the browser's Back button
  ok(page.url().includes("#open="), `address has the acquisition: ${decodeURIComponent(new URL(page.url()).hash)}`);
  await page.click("#run-another");
  await page.waitForSelector("#drop:not([hidden])", { timeout: 10000 });
  ok((await page.isHidden("#app")) && !page.url().includes("#open="), "Open another acquisition: back at the folder list");
  ok(await page.isVisible(`#drop #runs .run[data-id="${id}"]`), "the runs are listed under the folder list");
  await page.goForward();
  await page.waitForSelector("#app:not([hidden])", { timeout: 120000 });
  ok((await page.textContent("#run-input")).endsWith(blazeName), "Forward opens the acquisition again");
  await page.goBack();
  await page.waitForSelector("#drop:not([hidden])", { timeout: 10000 });
  ok(true, "Back returns to the folder list");

  // 4c. start the queue
  await page.click("#runs .queue-button");
  await page.waitForFunction((rid) => document.querySelector(`.run[data-id="${rid}"]`)?.dataset.state !== "queued", id, { timeout: 30000 });
  ok(true, `queue started: ${await page.textContent("#runs .queue-text")}`);

  // 5. follow it: states, steps and progress as the events arrive
  const seen = { states: new Set(), steps: new Set(), progress: 0, fills: new Set() };
  const t0 = Date.now();
  let shotRunning = false;
  for (;;) {
    const s = await runRow(id).evaluate((r) => ({
      state: r.dataset.state,
      text: r.querySelector(".run-state")?.textContent ?? "",
      progress: r.querySelector(".run-progress")?.textContent ?? "",
      fill: r.querySelector(".bar .fill")?.style.width ?? "",
    }));
    seen.states.add(s.state);
    const step = /running · ([a-z]+)/.exec(s.text)?.[1];
    if (step) seen.steps.add(step);
    if (s.progress) seen.progress++;
    if (s.fill) seen.fills.add(s.fill);
    if (s.state === "running" && step === "fuse" && !shotRunning) {
      shotRunning = true;
      await shot("e2e_2_running");
    }
    if (!["queued", "running"].includes(s.state)) break;
    if (Date.now() - t0 > RUN_TIMEOUT) throw new Error(`run still ${s.state} after ${RUN_TIMEOUT / 1000} s`);
    await page.waitForTimeout(200);
  }
  const final = await runRow(id).getAttribute("data-state");
  ok(final === "done", `run ${final} in ${((Date.now() - t0) / 1000).toFixed(0)} s; states ${[...seen.states].join(" → ")}`);
  if (final !== "done") console.log(await runRow(id).textContent());
  await page.waitForTimeout(500);
  ok((await runRow(id).locator("button", { hasText: "Cancel" }).count()) === 0, "no Cancel button on the finished run");
  ok(["import", "flatfield", "register", "fuse"].filter((s) => seen.steps.has(s)).length >= 3, `steps seen while running: ${[...seen.steps].join(", ")}`);
  ok(seen.progress > 0 && seen.fills.size > 2, `progress updates seen: ${seen.progress} lines, ${seen.fills.size} bar widths`);
  await runRow(id).locator(".run-log summary").click();
  const log = await runRow(id).locator(".run-log pre").textContent();
  ok(/INFO/.test(log), `log: ${log.split("\n").length} lines`);

  // 6. QC and its report
  const qc = await runRow(id).locator(".run-qc").textContent();
  ok(/^QC: (pass|\d+ flags?)/.test(qc), qc);
  await runRow(id).locator(".qc-report").click();
  await page.waitForSelector("#report-dialog iframe", { timeout: 30000 });
  const frame = page.frameLocator("#report-dialog iframe");
  const reportText = await frame.locator("body").textContent({ timeout: 30000 });
  ok(/qc|quality/i.test(reportText ?? ""), `QC report shown (${(reportText ?? "").length} characters)`);
  const src = await page.getAttribute("#report-dialog iframe", "src");
  ok(src.startsWith("blob:") && !src.includes("token"), "report from a blob URL");
  await shot("e2e_3_report");
  await page.click("#report-dialog .report-head button");
  await shot("e2e_4_done");

  // 7. the runs panel after a reload (connected from this browser's storage)
  await page.goto(base + "stitch.html");
  await page.waitForSelector(`#runs .run[data-id="${id}"][data-state="done"]`, { timeout: 30000 });
  ok(true, "runs panel lists the finished run after a reload");
  ok((await page.textContent("#runs .queue-text")).startsWith("Queue empty"), `the queue paused again: ${await page.textContent("#runs .queue-text")}`);
  ok(!(await import("node:fs")).existsSync(`${workRoot}${sep}e2e_work${sep}raw.zarr`), "intermediate zarrs deleted");

  // 8. Open result: the OME-Zarr in the viewer, through /files
  const [viewer] = await Promise.all([context.waitForEvent("page"), runRow(id).locator(".open-result").click()]);
  viewer.on("pageerror", (e) => {
    errors.push(`viewer: ${e.message}`);
    console.log("viewer pageerror:", e.stack ?? e.message);
  });
  await viewer.waitForLoadState();
  await viewer.waitForSelector("#drop[hidden]", { state: "attached", timeout: 120000 }).catch(() => {});
  ok(await viewer.isHidden("#drop"), `Open result: the viewer opened ${outputPath("e2e.ome.zarr")}`);
  ok(!viewer.url().includes("open="), "viewer took the path out of the address");
  await viewer.waitForTimeout(1500);
  await shot("e2e_5_viewer", viewer);
  await viewer.close();

  // 9. update panel: the helper answers GET /api/update
  const versionText = await page.textContent("#helper-status");
  if (await page.isVisible("#helper-status .update-available")) {
    await page.click("#helper-status .update-available");
    await page.waitForFunction(() => !/Looking up/.test(document.getElementById("helper-update")?.textContent ?? "Looking up"), null, { timeout: 30000 });
    ok(true, `update panel: ${(await page.textContent("#helper-update")).slice(0, 100)}`);
  } else ok(/Helper: spimprep/.test(versionText), "no newer spimprep: no update button");

  // 10. cancel a second run; the acquisition opened from #open=PATH
  await page.goto(`${base}stitch.html#${new URLSearchParams({ open: outputPath(blazeName) })}`);
  await page.waitForSelector("#app:not([hidden])", { timeout: 120000 });
  ok(true, "#open=PATH opens the acquisition");
  await page.waitForFunction(() => /^Read \d+ tiles/.test(document.getElementById("read-status").textContent), null, { timeout: 120000 });
  for (let i = 0; i < stains.length && i < (await stainInputs.count()); i++) await stainInputs.nth(i).fill(stains[i]);
  await page.selectOption("#run-format", "ome_zarr");
  await page.fill("#run-output", outputPath("e2e_cancel.ome.zarr"));
  if (setsFile) {
    if (!(await page.isVisible("#run-set"))) await page.click("#run-advanced summary");
    await page.fill("#run-set", readFileSync(setsFile, "utf8"));
  }
  // the first run's output exists: a second Stitch to it would be refused
  await page.click("#run-start");
  await page.waitForFunction((first) => [...document.querySelectorAll("#runs .run")].some((r) => r.dataset.id !== first), id, { timeout: 20000 });
  const id2 = await page.$$eval("#runs .run", (rs, first) => rs.map((r) => r.dataset.id).find((x) => x !== first), id);
  await page.waitForSelector("#runs .queue-button:not([hidden])", { timeout: 10000 });
  await page.click("#runs .queue-button");
  await page.waitForSelector(`.run[data-id="${id2}"][data-state="running"]`, { timeout: 60000 });
  await runRow(id2).locator("button", { hasText: "Cancel" }).click();
  await page.waitForSelector(`.run[data-id="${id2}"][data-state="cancelled"]`, { timeout: 120000 });
  ok(true, `run ${id2} cancelled`);
  await shot("e2e_6_cancelled");

  // 11. a refused run: the output exists
  await page.fill("#run-output", outputPath("e2e.ome.zarr"));
  await page.click("#run-start");
  await page.waitForFunction(() => /Not started/.test(document.getElementById("run-msg").textContent), null, { timeout: 20000 });
  ok(/exists/.test(await page.textContent("#run-msg")), `refused: ${await page.textContent("#run-msg")}`);
} catch (e) {
  failed++;
  console.log("FAIL", e.message);
  await shot("e2e_error").catch(() => {});
}
ok(errors.length === 0, `no page errors${errors.length ? `: ${errors.join("; ")}` : ""}`);
await browser.close();
console.log(failed ? `${failed} check(s) failed` : "all checks passed");
process.exit(failed ? 1 : 0);
