// The site with a real `spimprep serve` in headless Chromium: connect from the
// helper link, header status, open a Blaze folder and an OME-Zarr by path, and
// the messages for a stale token and a stopped helper.
//   node scripts/helper-smoke.mjs http://localhost:4173 127.0.0.1:8765 TOKEN <blaze folder> <image.ome.zarr> <out dir>
// The site must be on the helper's allowlist (vite preview on localhost:4173 is).
// After the run the script asks the caller to stop the helper (it waits for
// "stopped" on stdin) to check the unreachable message.
import { chromium } from "playwright-core";
import { createInterface } from "node:readline";

const [url, host, token, blaze, zarr, out] = process.argv.slice(2);
const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1500, height: 1000 }, deviceScaleFactor: 1 });
// what the user grants once on the public site (not needed for localhost, harmless)
await context.grantPermissions(["local-network-access"]).catch((e) => console.log("grantPermissions:", e.message));
const page = await context.newPage();
page.on("pageerror", (e) => console.log("pageerror:", e.message));
page.on("console", (m) => ["error", "warning"].includes(m.type()) && console.log(`console ${m.type()}:`, m.text()));
const ok = (cond, msg) => {
  console.log(`${cond ? "ok  " : "FAIL"} ${msg}`);
  if (!cond) process.exitCode = 1;
};

// 1. connect from the link printed by spimprep serve
await page.goto(`${url}/stitch.html#helper=${host}&token=${token}`);
await page.waitForFunction(() => /Helper: (spimprep|not)/.test(document.getElementById("helper-status")?.textContent ?? ""), null, { timeout: 20000 });
const status = await page.textContent("#helper-status");
ok(/^Helper: spimprep /.test(status), `header: ${status}`);
ok(!page.url().includes("token"), `token removed from the address: ${page.url()}`);
ok(await page.isVisible("#open-path"), "open-by-path form shown");

// 2. a Blaze folder by its path
let t0 = Date.now();
await page.fill("#open-path-input", blaze);
await page.click("#open-path button");
await page.waitForSelector("#app:not([hidden])", { timeout: 120000 });
console.log(`     opened ${blaze} in ${(Date.now() - t0) / 1000}s`);
await page.waitForFunction(() => /^Read \d+ tiles/.test(document.getElementById("read-status").textContent), null, { timeout: 600000 });
ok(true, `montage: ${await page.textContent("#read-status")}`);
const runInput = await page.inputValue("#run-input");
ok(runInput.endsWith(blaze.split("/").pop()), `command input is the helper's path: ${runInput}`);
console.log("     command:", await page.textContent("#run-command"));
const box = await page.$eval("#overlay", (c) => {
  const r = c.getBoundingClientRect();
  return [r.x, r.y, r.width, r.height];
});
await page.mouse.click(box[0] + box[2] * 0.3, box[1] + box[3] * 0.3);
await page.waitForFunction(() => document.getElementById("plane").width > 0, null, { timeout: 60000 });
t0 = Date.now();
await page.click("#side-read");
await page.waitForFunction(() => !document.getElementById("side").hidden, null, { timeout: 600000 });
ok(true, `tile ${await page.textContent("#tile-title")}, side view in ${(Date.now() - t0) / 1000}s`);
await page.screenshot({ path: `${out}/helper_stitch.png`, fullPage: true });

// 3. another page of the same tab: connected from localStorage; an OME-Zarr by path
await page.goto(`${url}/index.html`);
await page.waitForFunction(() => /Helper: spimprep/.test(document.getElementById("helper-status")?.textContent ?? ""), null, { timeout: 20000 });
ok(true, "index.html connected without a link (localStorage)");
t0 = Date.now();
await page.fill("#open-path-input", zarr);
await page.click("#open-path button");
await page.waitForSelector("#drop[hidden]", { state: "attached", timeout: 300000 }).catch(async () => console.log("     status:", await page.textContent("#status")));
ok(await page.isHidden("#drop"), `opened ${zarr} in ${(Date.now() - t0) / 1000}s`);
await page.screenshot({ path: `${out}/helper_viewer.png` });
await page.goto(`${url}/install.html`);
await page.waitForFunction(() => /Helper: spimprep/.test(document.getElementById("helper-status")?.textContent ?? ""), null, { timeout: 20000 });
ok(true, "install.html shows the helper too");

// 4. a stale token (the helper was restarted)
const p2 = await context.newPage();
await p2.goto(`${url}/stitch.html#helper=${host}&token=wrong`);
await p2.waitForSelector("#helper-problem", { timeout: 20000 });
const t = await p2.textContent("#helper-problem");
ok(/restarted/.test(t), `stale token: ${t.slice(0, 90)}…`);
await p2.screenshot({ path: `${out}/helper_token.png` });

// 5. the helper stopped
console.log("STOP-HELPER");
const rl = createInterface({ input: process.stdin });
for await (const line of rl) if (line.trim() === "stopped") break;
rl.close();
await page.goto(`${url}/stitch.html`);
await page.click("#helper-status .why");
await page.waitForSelector("#helper-problem", { timeout: 20000 });
const u = await page.textContent("#helper-problem");
ok(/Local network access/.test(u) && /not running/.test(u), `unreachable: ${u.slice(0, 90)}…`);
await page.screenshot({ path: `${out}/helper_unreachable.png`, fullPage: true });
await browser.close();
process.exit();
