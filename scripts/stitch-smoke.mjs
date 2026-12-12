// Raw-tiles page in headless Chromium: open a Blaze folder, read the montage, click a tile,
// read its side view, and take screenshots. Also screenshots the install page.
//   node scripts/stitch-smoke.mjs http://localhost:4173 <blaze folder> out.png
import { chromium } from "playwright-core";
const [url, dir, out] = process.argv.slice(2);
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1500, height: 1000 }, deviceScaleFactor: 1 });
page.on("pageerror", (e) => console.log("pageerror:", e.message));
page.on("console", (m) => m.type() === "error" && console.log("console:", m.text()));
await page.goto(`${url}/stitch.html`);
const t0 = Date.now();
await page.setInputFiles("#folder-input", dir);
await page.waitForSelector("#app:not([hidden])", { timeout: 120000 });
console.log(`opened in ${(Date.now() - t0) / 1000}s`);
console.log("checks:\n " + (await page.$$eval("#checks li", (l) => l.map((x) => `${x.className}: ${x.textContent}`).join("\n "))));
await page.waitForFunction(() => /^Read \d+ tiles/.test(document.getElementById("read-status").textContent), null, { timeout: 1800000 });
console.log("montage:", await page.textContent("#read-status"));
await page.fill("#run-input", "D:\\data\\a_ctrlF1");
await page.selectOption("#run-shell", "windows");
console.log("command:", await page.textContent("#run-command"));
console.log("disk:", await page.textContent("#run-disk"));
await page.screenshot({ path: out, fullPage: true });
await page.selectOption("#mode", "parity");
await page.selectOption("#tile-metric", "mean");
await page.screenshot({ path: out.replace(".png", "_parity.png"), fullPage: true });
await page.selectOption("#mode", "average");
await page.selectOption("#tile-metric", "none");
// click the middle of the montage
const box = await page.$eval("#overlay", (c) => { const r = c.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; });
await page.mouse.click(box[0] + box[2] * 0.5, box[1] + box[3] * 0.45);
await page.waitForSelector("#tile:not([hidden])");
await page.waitForFunction(() => document.getElementById("plane").width > 0);
console.log("tile:", await page.textContent("#tile-title"));
const t1 = Date.now();
await page.click("#side-read");
await page.waitForFunction(() => !document.getElementById("side").hidden, null, { timeout: 1800000 });
console.log(`side view in ${(Date.now() - t1) / 1000}s:`, await page.textContent("#read-status"));
await page.screenshot({ path: out.replace(".png", "_tile.png"), fullPage: true });
await page.goto(`${url}/install.html`);
await page.waitForFunction(() => !/Checking/.test(document.getElementById("release").textContent), null, { timeout: 20000 });
console.log("install:", await page.textContent("#release"), "|", await page.textContent("#cmd-install"));
await page.screenshot({ path: out.replace(".png", "_install.png"), fullPage: true });
await browser.close();
