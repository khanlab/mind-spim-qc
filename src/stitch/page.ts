/**
 * Raw Blaze tiles: checks, acquisition summary, tile montage, full-resolution
 * views, and stitching through the spimprep helper (folders opened through it;
 * dropped folders are view only). `#open=PATH&on=HELPER` is the open acquisition, so
 * the browser's back button returns to the folder list.
 */

import { folderFromEntry, folderFromFileList, folderFromHandle, type Folder } from "../folders";
import { helperFolder, HelperError, type CheckProblem, type CheckResult, type SourceFolder } from "../helper/helper";
import { connected, helperAt, helperNow, helpers, initHelper, onHelper, openAddress, openHash, type Connected } from "../helper/status";
import { folderBrowser } from "./browser";
import { runsPanel, type RunsPanel } from "./runs-panel";
import { fileKey, parseOme, placeTiles, scanBlazeFolder, type BlazeFiles, type OmeInfo, type TilePlacement } from "./blaze";
import { checkAcquisition, diskEstimate, formatBytes } from "./checks";
import { channelNames, cleanPath, defaultOutput, parseSets, runFormats, workFolder, type OutputFormat } from "./command";
import { decodeMeasurementInfo, formatDuration, parseMeasurementInfo, summarize, type Measurement } from "./measurement";
import { autoWindow, compose, downsample, planeStats, renderMontage, type Montage, type PlaneStats } from "./montage";
import { fileSource, hasLayout, minimumSize, readHeader, readIfd, readPlane, readRows, stackLayout, type ByteSource, type StackLayout } from "./tiff";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

// ---- state ---------------------------------------------------------------------

interface TileResult {
  image: { data: Float32Array; height: number; width: number };
  stats: PlaneStats;
}

interface Dataset {
  folder: SourceFolder;
  /** the helper it was opened through: it is checked and stitched there, whichever one the page uses now */
  on: Connected | null;
  files: BlazeFiles;
  ome: OmeInfo;
  layout: StackLayout;
  size0: number;
  sources: Map<string, ByteSource>;
  tiles: TilePlacement[];
  height: number;
  width: number;
  measurement: Measurement | null;
  depths: number[];
  factor: number;
}

let ds: Dataset | null = null;
/** results per `${channel}|${depth}` then per tile key `${tx},${ty}` */
const results = new Map<string, Map<string, TileResult | Error>>();
/** layouts of files whose size differs from the first one (checked, usually the same) */
const ownLayouts = new Map<string, Promise<StackLayout>>();
let generation = 0;
let montage: Montage | null = null;
let windowSet: [number, number] | null = null;
let selected: { tile: TilePlacement; row: number } | null = null;

const channel = () => $<HTMLSelectElement>("channel").value;
const depthIndex = () => Number($<HTMLSelectElement>("depth").value);
const resultKey = () => `${channel()}|${depthIndex()}`;

function status(text: string, error = false) {
  $("status").textContent = text;
  $("status").classList.toggle("error", error);
}

// ---- opening a folder --------------------------------------------------------------

/** A dropped or chosen folder, read through File objects. */
function droppedFolder(folder: Folder): SourceFolder {
  return {
    name: folder.name,
    path: null,
    list: () => folder.list(),
    source: async (name) => {
      const f = await folder.read(name);
      return f ? fileSource(f) : null;
    },
  };
}

async function open(folder: SourceFolder, on: Connected | null = null) {
  const gen = ++generation;
  results.clear();
  ownLayouts.clear();
  selected = null;
  windowSet = null;
  $("tile").hidden = true;
  status("Listing files…");
  try {
    const names = await folder.list();
    const files = scanBlazeFolder(names);
    const sources = new Map<string, ByteSource>();
    const all = [...files.files.values()];
    let done = 0;
    await pool(all, 16, async (name) => {
      const f = await folder.source(name);
      if (f) sources.set(name, f);
      if (++done % 50 === 0 && gen === generation) status(`Listing files… ${done} / ${all.length}`);
    }, () => gen === generation);
    if (gen !== generation) return; // closed or another folder opened meanwhile
    let measurement: Measurement | null = null;
    if (files.measurementInfo) {
      const mf = await folder.source(files.measurementInfo);
      if (mf) measurement = summarize(parseMeasurementInfo(decodeMeasurementInfo(await mf.read(0, mf.size))));
    }
    const first = all.map((n) => sources.get(n)).find(Boolean);
    if (!first) {
      showChecks(checkAcquisition({ files, ome: null, measurement, sizes: new Map(), minimumSize: null, unplaced: [] }));
      status(files.perPlane ? "This folder has one file per plane, which is not supported." : "No Blaze tile files (…_Blaze[NN x NN]_CNN.ome.tif) in this folder.", true);
      return;
    }
    status("Reading the OME metadata…");
    const src0 = first;
    const h0 = await readHeader(src0);
    const ome = parseOme((await readIfd(src0, h0, h0.firstIfd, true)).description ?? "");
    const layout = await stackLayout(src0, ome.sizeZ);
    if (gen !== generation) return;
    const { tiles, height, width, unplaced } = placeTiles(files, ome);
    const longest = Math.max(height, width);
    const factor = Math.max(1, Math.ceil(longest / 1600));
    const depths = [0.1, 0.3, 0.5, 0.7, 0.9].map((q) => Math.min(layout.pages - 1, Math.round(q * (layout.pages - 1))));
    ds = { folder, on, files, ome, layout, size0: first.size, sources, tiles, height, width, measurement, depths, factor };

    const sizes = new Map([...sources].map(([n, f]) => [n, f.size]));
    showChecks(checkAcquisition({ files, ome, measurement, sizes, minimumSize: minimumSize(layout), unplaced }));
    showInfo(sizes);
    showAcquisition();
    setupControls();
    setupRun();
    $("drop").hidden = true;
    $("app").hidden = false;
    $("runs-slot").append($("runs"));
    document.title = `SPIM QC · ${folder.name}`;
    window.scrollTo(0, 0);
    status("");
    void readCurrent();
  } catch (e) {
    if (gen !== generation) return;
    console.error(e);
    status(`Could not read this folder: ${(e as Error).message}`, true);
  }
}

/** Back to the folder list (and the runs). */
function closeDataset() {
  generation++;
  ds = null;
  results.clear();
  ownLayouts.clear();
  selected = null;
  planeCache = null;
  side = null;
  $("app").hidden = true;
  $("drop").hidden = false;
  $("drop").insertBefore($("runs"), $("drop").querySelector(".view-only"));
  $("run-msg").textContent = "";
  $("run-problems").replaceChildren();
  $("run-another").hidden = true;
  document.title = "SPIM QC · raw tiles";
  status("");
}

async function pool<T>(items: T[], n: number, fn: (t: T) => Promise<void>, alive: () => boolean = () => true) {
  let i = 0;
  const run = async () => {
    while (i < items.length && alive()) await fn(items[i++]);
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, run));
}

// ---- side panel ----------------------------------------------------------------------

function dl(el: HTMLElement, rows: [string, string | null | undefined][]) {
  el.replaceChildren();
  for (const [k, v] of rows) {
    if (v === null || v === undefined || v === "") continue;
    const dt = document.createElement("dt");
    dt.textContent = k;
    const dd = document.createElement("dd");
    dd.textContent = v;
    el.append(dt, dd);
  }
}

function showChecks(checks: ReturnType<typeof checkAcquisition>) {
  const ul = $("checks");
  ul.replaceChildren(
    ...checks.map((c) => {
      const li = document.createElement("li");
      li.className = c.level;
      li.textContent = c.text;
      return li;
    }),
  );
}

let rawBytes = 0;

function showInfo(sizes: Map<string, number>) {
  const d = ds!;
  rawBytes = [...sizes.values()].reduce((a, b) => a + b, 0);
  $("ds-name").textContent = d.folder.name;
  const um = (px: number, s: number) => `${((px * s) / 1000).toFixed(1)} mm`;
  dl($("ds-info"), [
    ["Acquisition", d.files.prefix],
    ["Tiles", `${d.files.tilesX.length} × ${d.files.tilesY.length} (${d.tiles.length})`],
    ["Channels", d.files.channels.map((c) => `C${c}`).join(", ")],
    ["Tile size", `${d.ome.sizeX} × ${d.ome.sizeY} px × ${d.layout.pages} planes`],
    ["Voxel", `${d.ome.physical.x} × ${d.ome.physical.y} × ${d.ome.physical.z} µm`],
    ["Mosaic", `${um(d.width, d.ome.physical.x)} × ${um(d.height, d.ome.physical.y)} × ${((d.layout.pages * Math.abs(d.ome.physical.z)) / 1000).toFixed(1)} mm`],
    ["Size", formatBytes(rawBytes)],
    ["Created", d.ome.creationDate?.replace("T", " ")],
  ]);
}

function showAcquisition() {
  const m = ds!.measurement;
  if (!m) {
    dl($("acq"), [["", "no measurementInfo.txt"]]);
    return;
  }
  const lasers = m.channels.map((c, i) => `C0${i}: ex ${c.excitation} / em ${c.emission} nm, power ${c.power}%`).join("\n");
  dl($("acq"), [
    ["Mode", [m.measurementMode, m.acquisitionMode].filter(Boolean).join(", ")],
    ["Duration", m.acquisitionSeconds !== null ? formatDuration(m.acquisitionSeconds) : null],
    ["Objective", [m.objective, m.objectiveNA !== null ? `NA ${m.objectiveNA}` : null, m.magnification !== null ? `${m.magnification}× (zoom ${m.zoom}×)` : null].filter(Boolean).join(", ")],
    ["Immersion", m.immersion],
    ["Light sheet", [m.sheet.sides, m.sheet.na !== null ? `NA ${m.sheet.na}` : null, m.sheet.thicknessUm !== null ? `${m.sheet.thicknessUm} µm` : null, m.sheet.widthPercent !== null ? `width ${m.sheet.widthPercent}%` : null, m.sheet.processing].filter(Boolean).join(", ")],
    ["Dynamic focus", m.dynamicFocus],
    ["Exposure", m.exposureMs !== null ? `${m.exposureMs} ms` : null],
    ["Lasers", lasers],
    ["z", m.z.steps !== null ? `${m.z.steps} steps of ${m.z.stepUm} µm (${m.z.start} → ${m.z.end} µm)` : null],
    ["Overlap", m.overlapPx.x !== null ? `${m.overlapPx.x} × ${m.overlapPx.y} px` + (m.overlapPercent.x !== null ? ` (${m.overlapPercent.x}% × ${m.overlapPercent.y}%)` : "") : null],
    ["Camera ROI", m.cameraRoi],
    ["Software", m.software],
  ]);
  $("acq").querySelectorAll("dd").forEach((d) => (d.style.whiteSpace = "pre-line"));
}

// ---- montage ---------------------------------------------------------------------------

function setupControls() {
  const d = ds!;
  const m = d.measurement;
  $<HTMLSelectElement>("channel").replaceChildren(
    ...d.files.channels.map((c, i) => {
      const ch = m?.channels[i];
      return new Option(ch ? `C${c} (${ch.excitation} nm)` : `C${c}`, c);
    }),
  );
  $<HTMLSelectElement>("depth").replaceChildren(...d.depths.map((z, i) => new Option(`${z} of ${d.layout.pages}`, String(i), i === 2, i === 2)));
  const mosaic = $<HTMLCanvasElement>("mosaic");
  const overlay = $<HTMLCanvasElement>("overlay");
  mosaic.width = overlay.width = Math.ceil(d.width / d.factor);
  mosaic.height = overlay.height = Math.ceil(d.height / d.factor);
  // outlines hide the image when there are many narrow tiles
  $<HTMLInputElement>("outlines").checked = d.tiles.length <= 64;
  fitMosaic();
}

/** Scales the mosaic to the space available: small mosaics up, large ones down. */
function fitMosaic() {
  const mosaic = $<HTMLCanvasElement>("mosaic");
  const box = mosaic.closest<HTMLElement>(".mosaic")!;
  const available = box.clientWidth - 32;
  const scale = Math.min(available / mosaic.width, (0.78 * window.innerHeight) / mosaic.height);
  mosaic.style.width = `${Math.floor(mosaic.width * scale)}px`;
  mosaic.style.height = `${Math.floor(mosaic.height * scale)}px`;
}

const tileKey = (t: TilePlacement) => `${t.tx},${t.ty}`;
const tileName = (t: TilePlacement) => `[${t.tx} x ${t.ty}]`;

function layoutFor(name: string): Promise<StackLayout> {
  const d = ds!;
  const f = d.sources.get(name)!;
  if (f.size === d.size0) return Promise.resolve(d.layout);
  if (!ownLayouts.has(name)) {
    const src = f;
    ownLayouts.set(name, hasLayout(src, d.layout).then((same) => (same ? d.layout : stackLayout(src, d.ome.sizeZ))));
  }
  return ownLayouts.get(name)!;
}

/** Reads the shown channel and plane of every tile not read yet. */
async function readCurrent() {
  const d = ds!;
  const gen = ++generation;
  const key = resultKey();
  const c = channel();
  const z = d.depths[depthIndex()];
  if (!results.has(key)) results.set(key, new Map());
  const got = results.get(key)!;
  const todo = d.tiles.filter((t) => !got.has(tileKey(t)));
  draw();
  if (!todo.length) return;
  const t0 = performance.now();
  let bytes = 0;
  let n = 0;
  let pending = false;
  const report = () => {
    const s = (performance.now() - t0) / 1000;
    const rate = bytes / Math.max(s, 1e-3);
    const left = todo.length - n;
    $("read-status").textContent = left
      ? `Reading plane ${z} of ${todo.length} tiles: ${n} done, ${formatBytes(rate)}/s, about ${Math.ceil((left * (bytes / Math.max(n, 1))) / rate)} s left`
      : `Read ${n} tiles in ${s.toFixed(1)} s (${formatBytes(rate)}/s).`;
  };
  await pool(
    todo,
    6,
    async (t) => {
      const name = d.files.files.get(fileKey(t.tx, t.ty, c));
      try {
        if (!name || !d.sources.has(name)) throw new Error("file missing");
        const src = d.sources.get(name)!;
        const layout = await layoutFor(name);
        if (z >= layout.pages) throw new Error(`only ${layout.pages} planes`);
        const plane = await readPlane(src, layout, z);
        bytes += plane.byteLength;
        got.set(tileKey(t), { image: downsample(plane, layout.height, layout.width, d.factor), stats: planeStats(plane) });
      } catch (e) {
        got.set(tileKey(t), e as Error);
      }
      n++;
      if (gen === generation) {
        report();
        if (!pending) {
          pending = true;
          setTimeout(() => {
            pending = false;
            if (gen === generation) draw();
          }, 250);
        }
      }
    },
    () => gen === generation,
  );
  if (gen === generation) {
    report();
    draw();
    const errors = [...got.values()].filter((r) => r instanceof Error) as Error[];
    if (errors.length) $("read-status").textContent += ` ${errors.length} tile(s) could not be read: ${errors[0].message}`;
  }
}

function tileParity(t: TilePlacement): boolean {
  const d = ds!;
  return (d.files.tilesX.indexOf(t.tx) + d.files.tilesY.indexOf(t.ty)) % 2 === 1;
}

function draw() {
  const d = ds!;
  const got = results.get(resultKey()) ?? new Map();
  montage = compose(
    d.tiles.map((t) => {
      const r = got.get(tileKey(t));
      return { row: t.row, col: t.col, odd: tileParity(t), image: r && !(r instanceof Error) ? r.image : null };
    }),
    d.height,
    d.width,
    d.factor,
  );
  if (!windowSet && got.size) {
    const w = autoWindow(montage);
    $<HTMLInputElement>("win-lo").value = String(Math.round(w[0]));
    $<HTMLInputElement>("win-hi").value = String(Math.round(w[1]));
    if (got.size >= d.tiles.length) windowSet = w;
  }
  const w: [number, number] = [Number($<HTMLInputElement>("win-lo").value), Number($<HTMLInputElement>("win-hi").value)];
  const mode = $<HTMLSelectElement>("mode").value as "average" | "parity";
  $<HTMLCanvasElement>("mosaic").getContext("2d")!.putImageData(renderMontage(montage, w, mode), 0, 0);
  drawOverlay();
}

function metricOf(r: TileResult | Error | undefined, metric: string): number | null {
  if (!r || r instanceof Error) return null;
  return metric === "mean" ? r.stats.mean : metric === "p999" ? r.stats.p999 : metric === "saturated" ? r.stats.saturated : null;
}

/** Perceptually ordered colours (viridis endpoints and midpoints). */
function colormap(t: number): string {
  const stops = [
    [68, 1, 84],
    [59, 82, 139],
    [33, 145, 140],
    [94, 201, 98],
    [253, 231, 37],
  ];
  const x = Math.max(0, Math.min(1, t)) * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(x));
  const f = x - i;
  const c = stops[i].map((v, k) => Math.round(v + f * (stops[i + 1][k] - v)));
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}

function drawOverlay() {
  const d = ds!;
  const canvas = $<HTMLCanvasElement>("overlay");
  const g = canvas.getContext("2d")!;
  g.clearRect(0, 0, canvas.width, canvas.height);
  const got = results.get(resultKey()) ?? new Map();
  const metric = $<HTMLSelectElement>("tile-metric").value;
  const f = d.factor;
  const rect = (t: TilePlacement) => [t.col / f, t.row / f, d.ome.sizeX / f, d.ome.sizeY / f] as const;
  if (metric !== "none") {
    const values = d.tiles.map((t) => metricOf(got.get(tileKey(t)), metric));
    const known = values.filter((v): v is number => v !== null);
    const lo = Math.min(...known);
    const hi = Math.max(...known);
    g.globalAlpha = 0.55;
    d.tiles.forEach((t, i) => {
      const v = values[i];
      if (v === null) return;
      g.fillStyle = colormap(hi > lo ? (v - lo) / (hi - lo) : 0.5);
      g.fillRect(...rect(t));
    });
    g.globalAlpha = 1;
    $("legend").textContent = known.length ? `Tile ${metric === "p999" ? "99.9th percentile" : metric}: ${fmtMetric(metric, lo)} (purple) to ${fmtMetric(metric, hi)} (yellow).` : "";
  } else $("legend").textContent = "";
  // tiles that failed
  g.strokeStyle = "#ff6b6b";
  g.lineWidth = 2;
  for (const t of d.tiles) if (got.get(tileKey(t)) instanceof Error) {
    const [x, y, w, h] = rect(t);
    g.beginPath();
    g.moveTo(x, y);
    g.lineTo(x + w, y + h);
    g.moveTo(x + w, y);
    g.lineTo(x, y + h);
    g.stroke();
  }
  if ($<HTMLInputElement>("outlines").checked) {
    g.strokeStyle = "rgba(90,160,255,.45)";
    g.lineWidth = 1;
    for (const t of d.tiles) g.strokeRect(...rect(t));
  }
  if (selected) {
    g.strokeStyle = "#f0b429";
    g.lineWidth = 2;
    g.strokeRect(...rect(selected.tile));
    g.beginPath();
    const y = (selected.tile.row + selected.row) / f;
    g.moveTo(selected.tile.col / f, y);
    g.lineTo((selected.tile.col + d.ome.sizeX) / f, y);
    g.stroke();
  }
}

function fmtMetric(metric: string, v: number): string {
  return metric === "saturated" ? `${(v * 100).toFixed(3)}%` : String(Math.round(v));
}

/** Tile under a point of the montage (in full-resolution mosaic pixels); the last placed wins. */
function tileAt(row: number, col: number): TilePlacement | null {
  const d = ds!;
  for (let i = d.tiles.length - 1; i >= 0; i--) {
    const t = d.tiles[i];
    if (row >= t.row && row < t.row + d.ome.sizeY && col >= t.col && col < t.col + d.ome.sizeX) return t;
  }
  return null;
}

function eventPos(e: MouseEvent): { row: number; col: number } {
  const canvas = $<HTMLCanvasElement>("overlay");
  const r = canvas.getBoundingClientRect();
  const sx = canvas.width / r.width;
  const sy = canvas.height / r.height;
  return { row: (e.clientY - r.top) * sy * ds!.factor, col: (e.clientX - r.left) * sx * ds!.factor };
}

function setupMouse() {
  const overlay = $<HTMLCanvasElement>("overlay");
  const tip = $("tooltip");
  overlay.addEventListener("mousemove", (e) => {
    if (!ds) return;
    const p = eventPos(e);
    const t = tileAt(p.row, p.col);
    if (!t) return void (tip.hidden = true);
    const r = results.get(resultKey())?.get(tileKey(t));
    const stats = r && !(r instanceof Error) ? `mean ${Math.round(r.stats.mean)}, 99.9% ${r.stats.p999}, max ${r.stats.max}, saturated ${(r.stats.saturated * 100).toFixed(3)}%` : r instanceof Error ? r.message : "not read yet";
    tip.textContent = `${tileName(t)} · ${stats}`;
    tip.hidden = false;
    const box = overlay.parentElement!.getBoundingClientRect();
    tip.style.left = `${e.clientX - box.left + 14}px`;
    tip.style.top = `${e.clientY - box.top + 14}px`;
  });
  overlay.addEventListener("mouseleave", () => (tip.hidden = true));
  overlay.addEventListener("click", (e) => {
    if (!ds) return;
    const p = eventPos(e);
    const t = tileAt(p.row, p.col);
    if (!t) return;
    selected = { tile: t, row: Math.max(0, Math.min(ds.ome.sizeY - 1, Math.round(p.row - t.row))) };
    drawOverlay();
    void showTile();
  });
}

// ---- one tile ------------------------------------------------------------------------

function currentWindow(): [number, number] {
  return [Number($<HTMLInputElement>("win-lo").value), Number($<HTMLInputElement>("win-hi").value)];
}

function grey(data: ArrayLike<number>, w: number, h: number, win: [number, number]): ImageData {
  const img = new ImageData(w, h);
  const s = 255 / (win[1] - win[0]);
  for (let i = 0; i < w * h; i++) {
    const v = Math.max(0, Math.min(255, (data[i] - win[0]) * s));
    img.data[i * 4] = img.data[i * 4 + 1] = img.data[i * 4 + 2] = v;
    img.data[i * 4 + 3] = 255;
  }
  return img;
}

let planeCache: { key: string; data: Uint16Array; w: number; h: number } | null = null;

async function showTile() {
  const d = ds!;
  const sel = selected!;
  const c = channel();
  const z = d.depths[depthIndex()];
  $("tile").hidden = false;
  $("tile-title").textContent = `Tile ${tileName(sel.tile)} · C${c} · plane ${z}`;
  // statistics at every plane read so far
  const rows = d.depths
    .map((zz, i) => [zz, results.get(`${c}|${i}`)?.get(tileKey(sel.tile))] as const)
    .filter(([, r]) => r && !(r instanceof Error)) as [number, TileResult][];
  $("tile-stats").innerHTML =
    `<table class="stats"><tr><th>plane</th><th>mean</th><th>99.9%</th><th>max</th><th>saturated</th></tr>` +
    rows.map(([zz, r]) => `<tr><td>${zz}</td><td>${Math.round(r.stats.mean)}</td><td>${r.stats.p999}</td><td>${r.stats.max}</td><td>${(r.stats.saturated * 100).toFixed(3)}%</td></tr>`).join("") +
    `</table>`;
  const name = d.files.files.get(fileKey(sel.tile.tx, sel.tile.ty, c));
  if (!name) return;
  const key = `${name}|${z}`;
  if (planeCache?.key !== key) {
    const layout = await layoutFor(name);
    const data = await readPlane(d.sources.get(name)!, layout, z);
    planeCache = { key, data, w: layout.width, h: layout.height };
  }
  drawPlane();
  $("side").hidden = true;
  $("profile").replaceChildren();
}

function drawPlane() {
  if (!planeCache || !selected) return;
  const canvas = $<HTMLCanvasElement>("plane");
  canvas.width = planeCache.w;
  canvas.height = planeCache.h;
  const g = canvas.getContext("2d")!;
  g.putImageData(grey(planeCache.data, planeCache.w, planeCache.h, currentWindow()), 0, 0);
  g.strokeStyle = "rgba(240,180,41,.8)";
  g.beginPath();
  g.moveTo(0, selected.row + 0.5);
  g.lineTo(planeCache.w, selected.row + 0.5);
  g.stroke();
  const zoom = Number($<HTMLSelectElement>("plane-zoom").value);
  canvas.style.width = `${planeCache.w * zoom}px`;
  canvas.style.height = `${planeCache.h * zoom}px`;
  const box = canvas.parentElement!;
  box.scrollTop = selected.row * zoom - box.clientHeight / 2;
}

let side: { key: string; image: Float32Array; profile: Float32Array; nz: number; w: number; step: number } | null = null;

async function readSide() {
  const d = ds!;
  const sel = selected!;
  const c = channel();
  const name = d.files.files.get(fileKey(sel.tile.tx, sel.tile.ty, c));
  if (!name) return;
  const layout = await layoutFor(name);
  const src: ByteSource = d.sources.get(name)!;
  const band = Math.min(16, layout.height);
  const row0 = Math.max(0, Math.min(layout.height - band, sel.row - band / 2));
  const step = Math.max(1, Math.ceil(layout.pages / 512));
  const zs = Array.from({ length: Math.ceil(layout.pages / step) }, (_, i) => i * step);
  const w = layout.width;
  const image = new Float32Array(zs.length * w);
  const profile = new Float32Array(zs.length);
  const key = `${name}|${row0}`;
  let n = 0;
  const t0 = performance.now();
  const gen = generation;
  const button = $<HTMLButtonElement>("side-read");
  button.disabled = true;
  await pool(
    zs.map((z, i) => [z, i] as const),
    8,
    async ([z, i]) => {
      const rows = await readRows(src, layout, z, row0, band);
      let sum = 0;
      for (let x = 0; x < w; x++) {
        let m = 0;
        for (let r = 0; r < band; r++) {
          const v = rows[r * w + x];
          sum += v;
          if (v > m) m = v;
        }
        image[i * w + x] = m;
      }
      profile[i] = sum / (band * w);
      if (++n % 32 === 0) button.textContent = `Reading ${n} / ${zs.length}…`;
    },
    () => gen === generation,
  );
  button.disabled = false;
  button.textContent = "Read side view";
  if (gen !== generation) return;
  side = { key, image, profile, nz: zs.length, w, step };
  $("read-status").textContent = `Side view: ${zs.length} planes in ${((performance.now() - t0) / 1000).toFixed(1)} s.`;
  drawSide();
}

function drawSide() {
  if (!side || !ds) return;
  const { image, nz, w, step, profile } = side;
  // transpose to z → (columns), x ↓ (rows)
  const t = new Float32Array(nz * w);
  for (let i = 0; i < nz; i++) for (let x = 0; x < w; x++) t[x * nz + i] = image[i * w + x];
  const canvas = $<HTMLCanvasElement>("side");
  canvas.hidden = false;
  canvas.width = nz;
  canvas.height = w;
  canvas.getContext("2d")!.putImageData(grey(t, nz, w, currentWindow()), 0, 0);
  // physical aspect: a column is step × z-spacing, a row is the x pixel size
  const aspect = (step * Math.abs(ds.ome.physical.z)) / ds.ome.physical.x;
  const width = Math.min(900, nz * aspect);
  canvas.style.width = `${width}px`;
  // true proportions, but at least 120 px high (narrow tiles would give a thin strip)
  canvas.style.height = `${Math.max(120, (width / (nz * aspect)) * w)}px`;
  // z profile
  const svg = $("profile") as unknown as SVGSVGElement;
  svg.setAttribute("width", String(width));
  const max = Math.max(...profile, 1);
  const pts = Array.from(profile, (v, i) => `${((i / Math.max(1, nz - 1)) * width).toFixed(1)},${(85 - (v / max) * 80).toFixed(1)}`).join(" ");
  const zMark = (ds.depths[depthIndex()] / Math.max(1, ds.layout.pages - 1)) * width;
  svg.innerHTML =
    `<polyline points="${pts}" fill="none" stroke="#5aa0ff" stroke-width="1.5"/>` +
    `<line x1="${zMark}" x2="${zMark}" y1="0" y2="90" stroke="#f0b429" stroke-dasharray="3 3"/>` +
    `<text x="${width - 4}" y="88" text-anchor="end" fill="#9aa0a8" font-size="11">max ${Math.round(max)}</text>`;
}

// ---- spimprep command -------------------------------------------------------------------

const store = {
  get: (k: string) => localStorage.getItem(`spimqc.stitch.${k}`),
  set: (k: string, v: string) => localStorage.setItem(`spimqc.stitch.${k}`, v),
};

function setupRun() {
  const d = ds!;
  const stains = $("run-stains");
  stains.replaceChildren(
    ...d.files.channels.map((c, i) => {
      const ch = d.measurement?.channels[i];
      const label = document.createElement("label");
      label.textContent = `Stain in C${c}${ch ? ` (ex ${ch.excitation} nm)` : ""} `;
      const input = document.createElement("input");
      input.type = "text";
      input.dataset.stain = c;
      input.placeholder = "e.g. YOPRO";
      label.append(input);
      return label;
    }),
  );
  $("run-input").textContent = d.folder.path ?? "";
  $<HTMLSelectElement>("run-format").value = store.get("format") ?? "imaris";
  $<HTMLInputElement>("run-output").value = "";
  $<HTMLInputElement>("run-output").dataset.auto = "1";
  applyHelperDefaults();
  $("run-msg").textContent = "";
  $("run-problems").replaceChildren();
  $("run-another").hidden = true;
  helperDisk = "";
  checked = "";
  showStitch();
  updateRun();
}

/** Where the work root is remembered: a path of one helper's computer. */
const workRootKey = () => `workRoot.${ds?.on?.host ?? ""}`;

/** Work root and cleanup: what the user chose last in this browser, else the helper's defaults. */
function applyHelperDefaults() {
  const v = ds?.on?.version;
  // (before several helpers it was remembered for all: only right for the only one)
  const remembered = store.get(workRootKey()) ?? (helpers.list.length === 1 ? store.get("workRoot") : null);
  $<HTMLInputElement>("run-work-root").value = remembered ?? v?.work_root ?? "";
  const clean = store.get("cleanWork");
  $<HTMLInputElement>("run-clean").checked = clean !== null ? clean === "1" : (v?.clean_work ?? true);
  const stage = store.get("stageIms");
  $<HTMLInputElement>("run-stage").checked = stage === null || stage === "1";
  // helpers without h5py can't write .ims
  const fmt = $<HTMLSelectElement>("run-format");
  const noIms = !!v && !v.features.includes("imaris");
  for (const o of fmt.options) o.disabled = noIms && o.value !== "ome_zarr";
  if (noIms) fmt.value = "ome_zarr";
}

/**
 * The stitch form only for folders opened through the helper (their path is
 * known); otherwise how to get there.
 */
function showStitch() {
  if (!ds) return;
  const c = connected();
  const can = !!ds.on && !!ds.folder.path;
  $("stitch-form").hidden = !can;
  const off = $("stitch-off");
  off.hidden = can;
  showTarget();
  if (can) return;
  const install = '<a href="./install.html">Install spimprep</a>';
  off.innerHTML = c
    ? `<p>This folder was dropped onto the page, so the page can only show it: browsers don't tell pages where a dropped folder is.</p>
       <p>To stitch it, open it from the folder list of the helper: <button type="button" class="secondary" data-another>Open another acquisition</button></p>`
    : `<p>Stitching runs on the computer with the data, through <code>spimprep serve</code>.</p>
       <ol><li>${install} (once).</li><li>Start <code>spimprep serve</code> in a terminal there.</li><li>Open the link it prints, then open this folder from its folder list.</li></ol>`;
}

/** The queue button, and with several helpers which one it is for. */
function showTarget() {
  const on = ds?.on;
  if (!on) return;
  const text = on.version.features.includes("queue") ? "Add to queue" : "Stitch on the helper's computer";
  $("run-start").textContent = helpers.list.length > 1 ? `${text} on ${on.host}` : text;
  $("run-start").title = `POST /api/runs to spimprep serve at ${on.host}`;
}

/** "Free: …" from the helper's check, shown after the estimate. */
let helperDisk = "";
/** the request of the last helper check (not repeated for the same one) */
let checked = "";
let checkTimer: ReturnType<typeof setTimeout> | undefined;

function runRequest() {
  const input = ds?.folder.path ?? "";
  const output = cleanPath($<HTMLInputElement>("run-output").value);
  const format = $<HTMLSelectElement>("run-format").value as OutputFormat;
  const stains = [...document.querySelectorAll<HTMLInputElement>("#run-stains input")].map((i) => i.value);
  const sets = parseSets($<HTMLTextAreaElement>("run-set").value);
  const root = cleanPath($<HTMLInputElement>("run-work-root").value);
  const work = root ? workFolder(output, root) : "";
  // .ims written on the (local) work disk first, then copied: unless set by hand
  if (root && format !== "ome_zarr" && $<HTMLInputElement>("run-stage").checked && !("imaris.staging_dir" in sets.values)) sets.values["imaris.staging_dir"] = "work";
  return { input, output, work, clean: $<HTMLInputElement>("run-clean").checked, formats: runFormats(format), channels: channelNames(stains), sets };
}

/** spimprep's own check of the folder (POST /api/check), next to the page's checks. */
function scheduleHelperCheck() {
  clearTimeout(checkTimer);
  checkTimer = setTimeout(() => void helperCheck(), 600);
}

async function helperCheck() {
  const on = ds?.on;
  const req = runRequest();
  if (!on || !req.input) return;
  const helper = helperNow(on.host) ?? on.helper;
  const body = { input: req.input, output: req.output || undefined, work: req.work || undefined, formats: req.formats, channels: req.channels ?? undefined };
  const key = JSON.stringify([on.host, body]);
  if (key === checked) return;
  checked = key;
  let result: CheckResult;
  try {
    result = await helper.check(body);
  } catch (e) {
    if (key !== checked) return;
    checked = "";
    showHelperChecks([{ level: "error", text: `spimprep check: ${(e as Error).message}` }]);
    return;
  }
  if (key !== checked) return; // a newer check started
  const items: CheckProblem[] = [];
  const a = result.acquisition;
  if (result.ok && a) items.push({ level: "info", text: `spimprep reads ${a.n_tiles ?? a.tiles.reduce((x, y) => x * y, 1)} tiles × ${a.channels.length} channels, ${a.shape_zyx.join(" × ")} voxels per tile` });
  items.push(...result.problems);
  showHelperChecks(items, result.ok);
  const disk = result.disk;
  const size = (n: number | null) => (n === null ? "?" : formatBytes(n));
  helperDisk = disk
    ? ` Free on the helper's computer: ${size(disk.free_bytes)} where the output goes` +
      (disk.work_free_bytes !== null && (disk.work_free_bytes !== disk.free_bytes || req.work) ? `, ${size(disk.work_free_bytes)} where the work folder goes` : "") +
      ` (spimprep estimates ${size(disk.work_bytes)} for the work folder and ${size(disk.output_bytes)} for the output).`
    : "";
  updateRun(false);
}

function showHelperChecks(items: CheckProblem[], ok = true) {
  const ul = $("checks");
  ul.querySelectorAll("li.helper").forEach((li) => li.remove());
  if (ok && !items.some((p) => p.level === "error")) items.unshift({ level: "ok" as CheckProblem["level"], text: "spimprep accepts this folder" });
  for (const p of items) {
    const li = document.createElement("li");
    li.className = `helper ${p.level === "warning" ? "warn" : p.level}`;
    li.textContent = p.text;
    ul.append(li);
  }
}

let runs: RunsPanel | null = null;

async function startRun() {
  const on = ds?.on;
  if (!on) return;
  // its newest link: it may have been restarted since the folder was opened
  const helper = helperNow(on.host) ?? on.helper;
  const req = runRequest();
  const button = $<HTMLButtonElement>("run-start");
  const msg = $("run-msg");
  const problems = $("run-problems");
  problems.replaceChildren();
  if (req.sets.errors.length) return void (msg.textContent = req.sets.errors[0]);
  if (!req.input || !req.output) return void (msg.textContent = "Fill in the output path first.");
  button.disabled = true;
  msg.textContent = "Adding…";
  try {
    const run = await helper.submitRun({ input: req.input, output: req.output, work: req.work || undefined, clean_work: req.clean, formats: req.formats, channels: req.channels, set: req.sets.values });
    runs?.add(on.host, run);
    const manual = on.version.queue?.mode === "manual";
    msg.textContent = manual
      ? `Added to the queue (${(run.position ?? 0) + 1} waiting). Add more acquisitions, then press Start queue under Runs.`
      : run.state === "queued" && run.position
        ? `Queued (${run.position} ahead).`
        : "Started: see Runs below.";
    $("run-another").hidden = false;
    checked = ""; // the output now belongs to a run
  } catch (e) {
    msg.textContent = `Not started: ${(e as Error).message}`;
    for (const p of (e as { problems?: CheckProblem[] }).problems ?? []) {
      const li = document.createElement("li");
      li.className = p.level === "warning" ? "warn" : p.level;
      li.textContent = p.text;
      problems.append(li);
    }
  } finally {
    button.disabled = false;
  }
}

function updateRun(check = true) {
  if (!ds) return;
  const format = $<HTMLSelectElement>("run-format").value as OutputFormat;
  const out = $<HTMLInputElement>("run-output");
  if (out.dataset.auto) out.value = defaultOutput(ds.folder.path ?? ds.folder.name, format);
  const sets = parseSets($<HTMLTextAreaElement>("run-set").value);
  $("run-set-error").textContent = sets.errors.join("; ");
  const root = cleanPath($<HTMLInputElement>("run-work-root").value);
  const work = workFolder(out.value, root);
  $("run-work").textContent = work ? `Work folder: ${work}` : "";
  $("run-stage-label").hidden = !root || format === "ome_zarr";
  const est = diskEstimate(rawBytes, format);
  const clean = $<HTMLInputElement>("run-clean").checked;
  $("run-disk").textContent = `Free space needed: about ${formatBytes(est.work)} for the work folder (${clean ? "most of it deleted at the end" : "deletable afterwards"}) and ${formatBytes(est.output)} for the output, estimated from the raw size (${formatBytes(rawBytes)}).${helperDisk} Leave out the stain names to use C00, C01, …`;
  if (check && ds.on) scheduleHelperCheck();
}

// ---- wiring ------------------------------------------------------------------------------

function wire() {
  document.addEventListener("dragover", (e) => {
    e.preventDefault();
    $("drop").classList.add("over");
  });
  document.addEventListener("dragleave", (e) => {
    if (!e.relatedTarget) $("drop").classList.remove("over");
  });
  document.addEventListener("drop", (e) => {
    e.preventDefault();
    $("drop").classList.remove("over");
    const entry = e.dataTransfer?.items[0]?.webkitGetAsEntry?.();
    if (entry?.isDirectory) openDropped(folderFromEntry(entry as FileSystemDirectoryEntry));
    else status("Drop the acquisition folder itself, not the files in it.", true);
  });
  $("folder-button").onclick = async () => {
    const picker = (window as any).showDirectoryPicker as ((o?: object) => Promise<FileSystemDirectoryHandle>) | undefined;
    if (!picker) return $("folder-input").click();
    try {
      openDropped(folderFromHandle(await picker({ mode: "read" })));
    } catch {
      /* cancelled */
    }
  };
  $<HTMLInputElement>("folder-input").onchange = (e) => {
    const files = (e.target as HTMLInputElement).files;
    if (files?.length) openDropped(folderFromFileList(files));
  };
  $("channel").onchange = () => {
    windowSet = null;
    void readCurrent().then(() => selected && showTile());
  };
  $("depth").onchange = () => void readCurrent().then(() => selected && showTile());
  $("mode").onchange = () => draw();
  $("tile-metric").onchange = () => drawOverlay();
  $("outlines").onchange = () => drawOverlay();
  const redraw = () => {
    draw();
    drawPlane();
    drawSide();
  };
  $("win-lo").onchange = redraw;
  $("win-hi").onchange = redraw;
  $("win-auto").onclick = () => {
    if (!montage) return;
    const w = autoWindow(montage);
    $<HTMLInputElement>("win-lo").value = String(Math.round(w[0]));
    $<HTMLInputElement>("win-hi").value = String(Math.round(w[1]));
    redraw();
  };
  $("plane-zoom").onchange = () => drawPlane();
  $("side-read").onclick = () => void readSide();
  // remembered in this browser for the next acquisitions
  $("run-format").addEventListener("input", () => {
    store.set("format", $<HTMLSelectElement>("run-format").value);
    updateRun();
  });
  $("run-work-root").addEventListener("input", () => {
    store.set(workRootKey(), $<HTMLInputElement>("run-work-root").value.trim());
    updateRun();
  });
  $("run-clean").addEventListener("input", () => {
    store.set("cleanWork", $<HTMLInputElement>("run-clean").checked ? "1" : "0");
    updateRun();
  });
  $("run-stage").addEventListener("input", () => store.set("stageIms", $<HTMLInputElement>("run-stage").checked ? "1" : "0"));
  $("run-output").addEventListener("input", () => {
    delete $<HTMLInputElement>("run-output").dataset.auto;
    updateRun();
  });
  $("run-stains").addEventListener("input", () => updateRun());
  $("run-set").addEventListener("input", () => updateRun());
  $("another").onclick = () => another();
  $("run-another").onclick = () => another();
  $("stitch-off").addEventListener("click", (e) => {
    if ((e.target as HTMLElement).closest("[data-another]")) another();
  });
  setupMouse();
  window.addEventListener("resize", () => ds && fitMosaic());
  wireHelper();
}

// ---- history: #open=PATH&on=HELPER is the open acquisition, so Back returns to the folder list ----

async function openThroughHelper(path: string, on: string | null) {
  if (!path) return;
  closeDataset();
  status("Listing files…");
  const gen = generation;
  try {
    const c = await helperAt(on);
    if (gen !== generation) return;
    if (!c) return status(on ? `Could not open ${path}: the helper at ${on} is not connected.` : "", !!on);
    const folder = await helperFolder(c.helper, path);
    if (gen === generation) await open(folder, c);
  } catch (err) {
    if (gen === generation) status(`Could not open ${path}: ${err instanceof HelperError ? err.message : (err as Error).message}`, true);
  }
}

/** Opens a helper folder as a new history entry. */
function navigateTo(path: string) {
  const c = connected();
  if (!c || !path) return;
  const now = openAddress();
  if (now.path !== path || now.on !== c.host) history.pushState({ spimqc: "open" }, "", openHash(path, c.host));
  void openThroughHelper(path, c.host);
}

function openDropped(folder: Folder) {
  history.pushState({ spimqc: "dropped" }, "", "#tiles");
  void open(droppedFolder(folder));
}

/** "Open another acquisition": back to the folder list (as the Back button). */
function another() {
  if ((history.state as { spimqc?: string } | null)?.spimqc) history.back();
  else {
    history.pushState(null, "", location.pathname + location.search);
    closeDataset();
  }
}

function onHistory() {
  const { path, on } = openAddress();
  if (path) {
    if (ds?.folder.path !== path || (on && ds.on?.host !== on)) void openThroughHelper(path, on);
    return;
  }
  // no folder in the address (a dropped one can't be opened again)
  if (location.hash === "#tiles") history.replaceState(null, "", location.pathname + location.search);
  closeDataset();
}

/**
 * With a helper: browse its folders or open one by path, spimprep's own check,
 * the queue button and the runs panel. Without: how to start one.
 */
function wireHelper() {
  const browser = folderBrowser((p) => navigateTo(p));
  // with several helpers, say which one
  const showWhere = () => {
    const c = connected();
    $("fs-title").textContent = c && helpers.list.length > 1 ? `Folders on ${c.host}` : "Folders on the helper's computer";
    showTarget();
  };
  onHelper((c) => {
    $("start-helper").hidden = !c;
    $("start-nohelper").hidden = !!c;
    // an open acquisition stays with its own helper
    if (ds) showStitch();
    if (!c) return browser.hide();
    void browser.show(c.helper);
    showWhere();
  });
  helpers.subscribe(showWhere);
  runs = runsPanel($("runs"), helpers);
  $("run-start").onclick = () => void startRun();
  $<HTMLFormElement>("open-path").onsubmit = async (e) => {
    e.preventDefault();
    await initHelper();
    navigateTo($<HTMLInputElement>("open-path-input").value.trim().replace(/^"(.*)"$/, "$1"));
  };
  window.addEventListener("popstate", onHistory);
  void initHelper().then((c) => {
    const { path, on } = openAddress();
    if (path && !ds && (c || on)) void openThroughHelper(path, on);
    else if (!path && location.hash === "#tiles") history.replaceState(null, "", location.pathname + location.search);
  });
}

wire();
