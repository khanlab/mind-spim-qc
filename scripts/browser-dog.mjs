// Headless check of the segmentation tuning panel: run DoG on a zoom's place, move k, screenshot.
//   node scripts/browser-dog.mjs http://localhost:4173 <image> out.png [place index=0] [s list=2,4] [brain|patch]
import { statSync } from "node:fs";
import { chromium } from "playwright-core";
const [url, path, out, placeArg = "0", sList = "2,4", units = "brain"] = process.argv.slice(2);
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
page.on("pageerror", (e) => console.log("pageerror:", e.message));
page.on("console", (m) => m.type() === "error" && console.log("console error:", m.text()));
await page.goto(url);
let t = Date.now();
await page.setInputFiles(statSync(path).isDirectory() ? "#folder-input" : "#file-input", path);
await page.waitForSelector("#app:not([hidden])", { timeout: 600000 });
await page.waitForSelector("#busy", { state: "hidden" });
console.log(`loaded ${(Date.now() - t) / 1000}s`);
const panel = "#dog-panel";
await page.waitForFunction(() => (document.querySelectorAll("#dog-panel select")[1]?.options.length ?? 0) >= 4, null, { timeout: 600000 });
const selects = await page.$$(`${panel} select`);
console.log("places:", await selects[1].evaluate((s) => [...s.options].map((o) => o.textContent).join(" | ")));
await selects[1].selectOption(placeArg);
await page.fill(`${panel} input.medium`, sList);
await page.$eval(`${panel} input.medium`, (e) => e.dispatchEvent(new Event("change")));
await selects[3].selectOption(units);
t = Date.now();
await page.click(`${panel} .zoom-controls button`);
const n = sList.split(",").length;
await page.waitForFunction((n) => document.querySelectorAll("#dog-panel .dog-table tbody tr").length >= n, n, { timeout: 900000 });
console.log(`ran ${n} s in ${(Date.now() - t) / 1000}s`);
console.log(await page.$eval(`${panel} > div:last-child > p.hint`, (e) => e.textContent).catch(() => ""));
console.log((await page.$eval(`${panel} .dog-table`, (e) => e.innerText)).replace(/\t/g, " ").replace(/\n/g, " | "));
const counts = `${panel} .dog-viewer .zoom-controls span.hint`;
await page.waitForFunction((sel) => !document.querySelector(sel)?.textContent?.includes("…"), counts, { timeout: 60000 });
console.log("counts:", await page.$eval(counts, (e) => e.textContent), "|", await page.$eval(`${panel} code`, (e) => e.textContent));
// move k
await page.$eval(`${panel} .dog-viewer input[type=range]`, (e) => {
  e.value = "10";
  e.dispatchEvent(new Event("input"));
});
await page.waitForFunction((sel) => !document.querySelector(sel)?.textContent?.includes("…"), counts, { timeout: 60000 });
console.log("k=10:", await page.$eval(counts, (e) => e.textContent), "|", await page.$eval(`${panel} code`, (e) => e.textContent));
await page.$eval(panel, (e) => e.scrollIntoView());
const clip = await page.$eval(panel, (e) => {
  const r = e.getBoundingClientRect();
  return { x: r.x, y: r.y + window.scrollY - 40, width: r.width, height: r.height + 40 };
});
await page.screenshot({ path: out, clip, fullPage: true });
// the views, with the patch and the k-unit blocks marked
await page.$eval("#views", (e) => e.scrollIntoView());
await page.screenshot({ path: out.replace(".png", "_views.png") });
await browser.close();
