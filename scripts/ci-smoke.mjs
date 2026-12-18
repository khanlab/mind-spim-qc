// Smoke test of the built site in headless Chromium, run by CI on every PR.
// Needs no lab data: the images come from scripts/make-fixtures.mjs and the
// bundled template.
//
//   npm run build && npx vite preview --port 4173 --strictPort &
//   node scripts/make-fixtures.mjs /tmp/fixtures
//   node scripts/ci-smoke.mjs http://localhost:4173 /tmp/fixtures OUT_DIR
//
// Checks: every page loads with no page errors or console errors; each image
// (Imaris, OME-Zarr folder, NIfTI) opens, the views draw something, the
// orientation is as expected, a turn updates it, and the QC JSON saves.
// Screenshots go to OUT_DIR. Exit code 1 when a check fails.
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const [base, fixtures, out] = process.argv.slice(2);
if (!out) {
  console.error("usage: node scripts/ci-smoke.mjs BASE_URL FIXTURES_DIR OUT_DIR");
  process.exit(2);
}
mkdirSync(out, { recursive: true });
// playwright-core here; the full playwright package when NODE_PATH points at one
const { chromium } = await import("playwright-core").catch(() => import("playwright"));

let failed = 0;
const ok = (cond, msg) => {
  console.log(`${cond ? "ok  " : "FAIL"} ${msg}`);
  if (!cond) failed++;
};

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1500, height: 1000 }, deviceScaleFactor: 1, acceptDownloads: true });

/** A fresh page that records page errors and console errors. */
async function open(path) {
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => m.type() === "error" && errors.push(`console: ${m.text()}`));
  page.on("dialog", (d) => void d.dismiss());
  await page.goto(`${base}/${path}`);
  return { page, errors };
}

const noErrors = (errors, what) => {
  ok(errors.length === 0, `${what}: no errors${errors.length ? "\n       " + errors.join("\n       ") : ""}`);
};

// 1. every page loads
for (const [path, selector] of [
  ["index.html", "#drop"],
  ["stitch.html", "h1"],
  ["install.html", "h1"],
  ["landmarks.html", "#drop"], // redirects to index.html
]) {
  try {
    const { page, errors } = await open(path);
    await page.waitForLoadState("networkidle");
    ok((await page.$(selector)) !== null, `${path}: loads (${selector})`);
    await page.screenshot({ path: join(out, `page-${path.replace(".html", "")}.png`) });
    noErrors(errors, path);
    await page.close();
  } catch (e) {
    ok(false, `${path}: ${e.message}`);
  }
}

// 2. open each kind of image on the QC page
const images = [
  { name: "Imaris", path: join(fixtures, "synthetic.ims"), input: "#file-input", channels: 2 },
  { name: "OME-Zarr folder", path: join(fixtures, "synthetic.ome.zarr"), input: "#folder-input", channels: 2, orientation: "RAI" },
  { name: "NIfTI template", path: "public/templates/ABAv3/tpl-ABAv3_res-100um_anat.nii.gz", input: "#file-input", channels: 1 },
];
for (const img of images) {
  const tag = img.name.toLowerCase().replace(/\W+/g, "-");
  const { page, errors } = await open("index.html");
  try {
    const t0 = Date.now();
    await page.setInputFiles(img.input, img.path);
    await page.waitForSelector("#app:not([hidden])", { timeout: 60000 });
    await page.waitForSelector("#busy", { state: "hidden", timeout: 60000 });
    ok(true, `${img.name}: opened in ${((Date.now() - t0) / 1000).toFixed(1)} s`);

    const nChannels = await page.$$eval("#channels input, #channels select option", (e) => e.length);
    ok(nChannels >= img.channels, `${img.name}: ${img.channels} channel(s) listed (found ${nChannels} controls)`);

    // the views draw the image: some canvas pixels differ from the first one
    await page.waitForFunction(() => document.querySelectorAll("#views canvas").length >= 3, null, { timeout: 30000 });
    const drawn = await page.$$eval("#views canvas", (cs) =>
      cs.map((c) => {
        const d = c.getContext("2d")?.getImageData(0, 0, c.width, c.height).data;
        if (!d) return false;
        for (let i = 4; i < d.length; i += 4) if (d[i] !== d[0] || d[i + 1] !== d[1] || d[i + 2] !== d[2]) return true;
        return false;
      }),
    );
    ok(drawn.length >= 3 && drawn.every(Boolean), `${img.name}: ${drawn.length} views drawn (${drawn.join(", ")})`);

    const orientation = await page.inputValue("#orientation");
    ok(/^[RLAPSI]{3}$/.test(orientation), `${img.name}: orientation ${orientation}`);
    if (img.orientation) ok(orientation === img.orientation, `${img.name}: orientation from the file is ${img.orientation}`);
    await page.screenshot({ path: join(out, `open-${tag}.png`), fullPage: true });

    // a turn changes the orientation and keeps the layout
    const boxes = () => page.$$eval("#views canvas", (els) => els.map((e) => { const r = e.getBoundingClientRect(); return [r.x, r.y, r.width, r.height].join(","); }).join("|"));
    const before = await boxes();
    await page.click('[data-rot="S,1"]');
    const turned = await page.inputValue("#orientation");
    ok(turned !== orientation && /^[RLAPSI]{3}$/.test(turned), `${img.name}: turn about S gives ${turned}`);
    ok(before === (await boxes()), `${img.name}: layout unchanged after a turn`);

    // save the QC JSON
    await page.check("#confirmed");
    await page.check('input[name="rating"][value="pass"]');
    const [download] = await Promise.all([page.waitForEvent("download", { timeout: 15000 }), page.click("#export")]);
    const qc = JSON.parse(readFileSync(await download.path(), "utf8"));
    const text = JSON.stringify(qc);
    ok(text.includes(turned) && text.includes("pass"), `${img.name}: QC JSON saved (${download.suggestedFilename()}) with the orientation and rating`);
  } catch (e) {
    ok(false, `${img.name}: ${e.message.split("\n")[0]}`);
    await page.screenshot({ path: join(out, `fail-${tag}.png`), fullPage: true }).catch(() => {});
    console.log("       status:", await page.textContent("#status").catch(() => "?"));
  }
  noErrors(errors, img.name);
  await page.close();
}

await browser.close();
console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
