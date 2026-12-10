// Template alignment via MRI templates, in headless Chromium: opens an image,
// aligns it directly to ABAv3 and then via each configuration given, saves each
// alignment and, with placed landmarks, prints the start error of the ABAv3
// protocol's points.
//   node scripts/via-smoke.mjs BASE_URL image.nii.gz outdir [protocol.json landmarks.tsv] [via/dof ...]
//   e.g. ... MouseIn/12 MouseIn/6 DSURQE/9
import { mkdirSync, readFileSync } from "node:fs";
import { chromium } from "playwright-core";
const [base, image, outdir, ...rest] = process.argv.slice(2);
const scored = rest.length >= 2 && rest[0].endsWith(".json");
const [protoPath, tsvPath] = scored ? rest : [];
const configs = (scored ? rest.slice(2) : rest).map((c) => c.split("/"));
mkdirSync(outdir, { recursive: true });

let points = null;
if (scored) {
  const proto = JSON.parse(readFileSync(protoPath, "utf8"));
  const tpl = new Map(proto.landmarks.map((l) => [l.id, l.template_mm]));
  const rows = readFileSync(tsvPath, "utf8").trim().split("\n").map((l) => l.split("\t"));
  const h = rows[0];
  const col = (r, k) => r[h.indexOf(k)];
  points = rows.slice(1).filter((r) => col(r, "status") === "placed" && tpl.has(col(r, "landmark")))
    .map((r) => ({ tpl: tpl.get(col(r, "landmark")), idx0: ["x0", "y0", "z0"].map((k) => Number(col(r, k))) }));
}
const apply = (m, p) => [0, 1, 2].map((r) => m[4 * r] * p[0] + m[4 * r + 1] * p[1] + m[4 * r + 2] * p[2] + m[4 * r + 3]);
const score = (al) => {
  if (!points) return "";
  const e = points.map((p) => Math.hypot(...apply(al.tpl2idx0, p.tpl).map((v, k) => (v - p.idx0[k]) * al.voxel0_um_xyz[k]))).sort((a, b) => a - b);
  return ` | start error median ${e[Math.floor(e.length / 2)].toFixed(0)} um, 90% ${e[Math.floor(0.9 * (e.length - 1))].toFixed(0)} um (${e.length} points)`;
};

const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});
const page = await browser.newPage({ viewport: { width: 1700, height: 1100 }, deviceScaleFactor: 1, acceptDownloads: true });
page.on("pageerror", (e) => console.log("pageerror:", e.message));
page.on("console", (m) => m.type() === "error" && console.log("console:", m.text()));
const t0 = Date.now();
const secs = () => `${((Date.now() - t0) / 1000).toFixed(1)} s`;

await page.goto(base + "/index.html");
await page.evaluate(() => localStorage.clear());
await page.setInputFiles("#file-input", image);
await page.waitForSelector("#stepbar:not([hidden])", { timeout: 900000 });
console.log(`[${secs()}] orientation ${await page.inputValue("#orientation")}`);
if (!(await page.isChecked("#confirmed"))) await page.check("#confirmed");
await page.click("#next-step");

const status = () => page.textContent("#align-status");
const done = async (before) => {
  await page.waitForFunction((b) => {
    const t = document.getElementById("align-status").textContent ?? "";
    return t !== b && /Done in|failed/i.test(t);
  }, before, { timeout: 600000 });
};
const save = async (name) => {
  const [dl] = await Promise.all([page.waitForEvent("download"), page.click("#align-save")]);
  const p = `${outdir}/${name}_xfm.json`;
  await dl.saveAs(p);
  return JSON.parse(readFileSync(p, "utf8"));
};
const report = async (name) => {
  await page.screenshot({ path: `${outdir}/${name}.png` });
  const al = await save(name);
  console.log(`[${secs()}] ${name}: ${(await status()).replace(/\. Check.*/, "")} | via ${al.via ?? "-"}, dof ${al.dof}${score(al)}`);
};

await done("");
await report("ABAv3_12");
for (const [via, dof] of configs) {
  let before = await status();
  if ((await page.inputValue("#align-dof")) !== dof) {
    await page.selectOption("#align-dof", dof);
    await done(before);
    before = await status();
  }
  if ((await page.inputValue("#align-via")) !== via) {
    await page.selectOption("#align-via", via);
    await done(before);
  }
  await report(`${via}_${dof}`);
}
// accept, and the choice is kept for the next image
await page.click("#align-accept");
console.log(`[${secs()}] accepted; kept choice ${await page.evaluate(() => localStorage.getItem("spimqc.align.choice"))}`);
await browser.close();
