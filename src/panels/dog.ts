/**
 * Segmentation tuning (experimental): SPIMquant's DoG blob segmentation
 * (seg_method dog+s{s}r{r}k{k}) on one full-resolution patch, for a set of s,
 * with k on a slider: a quick stand-in for the tune_dog report, which needs the
 * whole brain bias-corrected first. Here the image is not corrected.
 */
import type { DogOptions, DogPatch, DogScale, KUnits } from "../analysis/segtune";
import { DEFAULT_DOG_OPTIONS } from "../analysis/segtune";
import { DOG_DEFAULTS, countComponents, methodString } from "../analysis/dog";
import type { Shape } from "../analysis/mask";
import { autoWindow } from "../views";
import { el, fmt, scaleBar, type AppContext, type Marker } from "./context";

export interface Place {
  label: string;
  level0: Shape;
}

const VIEW_PX = 360;
const MONTAGE_PX = 150;
const MASK_COLOR: [number, number, number] = [255, 60, 200];
const POOL_COLOR: [number, number, number] = [80, 170, 255];

export class DogPanel {
  private channel = 0;
  private place: Place | null = null;
  private opts: DogOptions = { ...DEFAULT_DOG_OPTIONS };
  private kUnits: KUnits = "brain";
  private nBlocks = 8;
  private patch: DogPatch | null = null;
  private scales = new Map<number, DogScale>();
  private blockCentres: Shape[] = [];
  private selS: number | null = null;
  private k = 6;
  /** slab centre through z, 0..1 */
  private z = 0.5;
  private outline = false;
  private window: [number, number] = [0, 1];
  private running = false;
  private countTimer = 0;
  private runId = 0;

  constructor(private ctx: AppContext, private root: HTMLElement, private places: () => Place[]) {
    this.build();
  }

  markers(): Marker[] {
    const out: Marker[] = [];
    if (this.patch) out.push({ level0: this.patch.level0, label: "D", kind: "dog" });
    if (this.kUnits === "brain") this.blockCentres.forEach((c, i) => out.push({ level0: c, label: `k${i + 1}`, kind: "dog-block" }));
    return out;
  }

  // ---- controls -----------------------------------------------------------------------

  private siteSel!: HTMLSelectElement;
  private placesKey = "";
  private button!: HTMLButtonElement;
  private progress!: HTMLProgressElement;
  private status!: HTMLElement;
  private out!: HTMLElement;

  private build() {
    const names = this.ctx.channelNames();
    const chSel = el("select");
    names.forEach((n, c) => chSel.append(el("option", { value: String(c), textContent: n })));
    chSel.onchange = () => ((this.channel = Number(chSel.value)), this.invalidate());

    this.siteSel = el("select");
    this.siteSel.onchange = () => {
      this.place = this.places()[Number(this.siteSel.value)] ?? null;
      this.invalidate();
    };

    const levelSel = el("select");
    this.ctx.info.levels.forEach((l, i) =>
      levelSel.append(el("option", { value: String(i), textContent: `${i} (${l.voxelSize.map((v) => fmt(v, 2)).reverse().join(" × ")} µm)` })),
    );
    levelSel.onchange = () => ((this.opts.level = Number(levelSel.value)), this.invalidate());
    levelSel.title = "SPIMquant --segmentation_level (default 0)";

    const sInput = el("input", { value: this.opts.s.join(", "), className: "medium" });
    sInput.title = "inner sigmas, µm (SPIMquant dog_tune_s_um)";
    sInput.onchange = () => {
      const s = parseList(sInput.value).filter((v) => v > 0);
      if (s.length) this.opts.s = [...new Set(s)].sort((a, b) => a - b);
      sInput.value = this.opts.s.join(", ");
      this.invalidate();
    };
    const rInput = el("input", { type: "number", min: "1.1", step: "0.5", value: String(this.opts.ratio), className: "narrow" });
    rInput.title = "outer / inner sigma (SPIMquant dog_tune_ratio)";
    rInput.onchange = () => {
      const r = Number(rInput.value);
      if (r > 1) this.opts.ratio = r;
      rInput.value = String(this.opts.ratio);
      this.invalidate();
    };

    const unitsSel = el("select");
    unitsSel.append(
      el("option", { value: "brain", textContent: "blocks through the tissue", selected: true }),
      el("option", { value: "patch", textContent: "this patch" }),
    );
    unitsSel.title =
      "k is in robust sd of the DoG. SPIMquant samples blocks through the brain (dogthresh: 64); 'this patch' is quicker, but too strict where the patch is dense with objects";
    const blocksInput = el("input", { type: "number", min: "2", max: "32", value: String(this.nBlocks), className: "narrow" });
    blocksInput.onchange = () => {
      this.nBlocks = Math.min(32, Math.max(2, Math.round(Number(blocksInput.value)) || 8));
      blocksInput.value = String(this.nBlocks);
      this.invalidate();
    };
    const blocksLabel = el("label", {}, "Blocks ", blocksInput);
    unitsSel.onchange = () => {
      this.kUnits = unitsSel.value as KUnits;
      blocksLabel.hidden = this.kUnits !== "brain";
      this.invalidate();
    };

    const pools = el("input", { type: "checkbox", checked: this.opts.pools });
    pools.onchange = () => ((this.opts.pools = pools.checked), this.invalidate());
    const norm = el("input", { type: "checkbox", checked: this.opts.normalize });
    norm.onchange = () => ((this.opts.normalize = norm.checked), this.invalidate());

    this.button = el("button", { textContent: "Run" });
    this.button.onclick = () => (this.running ? this.cancel() : this.run());
    this.progress = el("progress", { max: 1, value: 0, hidden: true });
    this.status = el("span", { className: "hint" });
    this.out = el("div");
    this.root.replaceChildren(
      el(
        "p",
        { className: "hint" },
        "SPIMquant's DoG segmentation (--seg_method dog+s…r…k…) on one full-resolution patch of the raw image, for each s, with k on a slider: " +
          "a quick look before running tune_dog, which bias-corrects the whole brain first. Without that correction, k units and pools are taken from this image as it is, " +
          "so k found here is a starting point: compare a dim and a bright place.",
      ),
      el(
        "div",
        { className: "zoom-controls" },
        el("label", {}, "Channel ", chSel),
        el("label", {}, "Place ", this.siteSel),
        el("label", {}, "Level ", levelSel),
        el("label", {}, "s (µm) ", sInput),
        el("label", {}, "r ", rInput),
      ),
      el(
        "div",
        { className: "zoom-controls" },
        el("label", {}, "k units from ", unitsSel),
        blocksLabel,
        el("label", { title: "drop large bright components (stain pooling), as dogthresh does; threshold 4 × the tissue median of the patch" }, pools, " exclude pools"),
        el(
          "label",
          { title: "divide the patch and each k-unit block by its own tissue median: a rough stand-in for the bias field correction" },
          norm,
          " normalise each block by its median",
        ),
        this.button,
        this.progress,
        this.status,
      ),
      this.out,
    );
    this.refreshPlaces();
    void this.updateBlocks();
  }

  /** The zooms changed. */
  placesChanged() {
    if (!this.running) this.refreshPlaces();
  }

  /** The places to choose from: the zooms. The options are rebuilt only when the list changed,
   * never while the dropdown is open: rebuilding them on mousedown reset the choice to the first. */
  private refreshPlaces() {
    const list = this.places();
    const current = this.place;
    const key = JSON.stringify(list.map((p) => [p.label, p.level0]));
    if (key !== this.placesKey) {
      this.placesKey = key;
      this.siteSel.replaceChildren(...list.map((p, i) => el("option", { value: String(i), textContent: p.label })));
    }
    let i = current ? list.findIndex((p) => p.level0.every((v, a) => v === current.level0[a])) : -1;
    if (i < 0 && list.length) i = 0;
    this.place = i >= 0 ? list[i] : null;
    if (i >= 0) this.siteSel.value = String(i);
    this.status.textContent = list.length ? "" : "Add a zoom (click a view) to choose a place.";
  }

  setChannel(c: number) {
    this.channel = c;
    (this.root.querySelector("select") as HTMLSelectElement).value = String(c);
  }

  /** Options changed: results no longer match them. */
  private invalidate() {
    if (this.running) this.cancel();
    this.patch = null;
    this.scales.clear();
    this.out.replaceChildren();
    void this.updateBlocks();
    this.ctx.redrawViews();
  }

  private async updateBlocks() {
    try {
      this.blockCentres = this.kUnits === "brain" ? await this.ctx.call<Shape[]>({ type: "dog-blocks", channel: this.channel, blocks: this.nBlocks }) : [];
    } catch (e) {
      this.blockCentres = [];
      this.status.textContent = `Could not place the normalisation blocks: ${(e as Error).message}`;
    }
    this.ctx.redrawViews();
  }

  private cancel() {
    this.runId++;
    // nothing to report if there was nothing left to cancel
    this.ctx.call({ type: "cancel" }).catch(() => {});
    this.done();
    this.status.textContent = "Cancelled.";
  }

  private done() {
    this.running = false;
    this.button.textContent = "Run";
    this.progress.hidden = true;
  }

  private async run() {
    this.refreshPlaces();
    if (!this.place) return;
    const id = ++this.runId;
    this.running = true;
    this.button.textContent = "Cancel";
    this.progress.hidden = false;
    this.progress.value = 0;
    this.scales.clear();
    this.out.replaceChildren();
    const opts: DogOptions = { ...this.opts, s: [...this.opts.s] };
    const n = opts.s.length;
    try {
      this.status.textContent = "Reading the patch…";
      this.patch = await this.ctx.call<DogPatch>({ type: "dog-patch", level0: this.place.level0, channel: this.channel, options: opts });
      if (id !== this.runId) return;
      this.window = autoWindow(tissueValues(this.patch));
      this.ctx.redrawViews();
      for (const [i, s] of opts.s.entries()) {
        this.status.textContent = `s = ${s} µm (${i + 1} of ${n})${this.kUnits === "brain" && i === 0 ? ", with the blocks for k units" : ""}…`;
        const scale = await this.ctx.call<DogScale>({ type: "dog-scale", s, kUnits: this.kUnits, blocks: this.nBlocks }, (f) => (this.progress.value = (i + f) / n));
        if (id !== this.runId) return;
        this.scales.set(s, scale);
        if (this.selS === null || !opts.s.includes(this.selS)) this.selS = s;
        this.render();
      }
      this.status.textContent = "";
    } catch (e) {
      if (id === this.runId) this.status.textContent = String((e as Error).message);
    } finally {
      if (id === this.runId) this.done();
    }
  }

  // ---- results -----------------------------------------------------------------------

  private render() {
    const p = this.patch;
    if (!p) return;
    const scales = [...this.scales.values()];
    const umSize = p.shape.map((n, a) => n * p.voxelSize[a]);
    const kUnitText =
      this.kUnits === "brain" && scales[0]?.brainStats
        ? `k units from ${scales[0].brainStats.blocks} blocks through the tissue`
        : "k units from this patch";
    const info = el(
      "p",
      { className: "hint" },
      `Patch ${umSize.map((v) => fmt(v, 0)).reverse().join(" × ")} µm (x × y × z) at level ${p.box.level}, ` +
        `voxel ${p.voxelSize.map((v) => fmt(v, 2)).reverse().join(" × ")} µm${p.factors.some((f) => f > 1) ? ` (averaged ${[...p.factors].reverse().join(" × ")}, as SPIMquant reads it)` : ""}; ` +
        `tissue ${fmt(p.tissueFraction * 100, 0)}%, median ${fmt(p.tissueMedian, 1)}; ${kUnitText}; read in ${fmt(p.readMs / 1000, 1)} s` +
        (p.levelNote ? `; ${p.levelNote}` : ""),
    );
    const viewer = el("div", { className: "dog-viewer" });
    const montage = el("div");
    this.out.replaceChildren(info, this.table(scales), viewer, montage);
    this.viewer = viewer;
    this.montage = montage;
    this.renderViewer();
    this.renderMontage();
  }

  private viewer: HTMLElement | null = null;
  private montage: HTMLElement | null = null;

  private table(scales: DogScale[]) {
    const ks = this.opts.k;
    const head = el(
      "tr",
      {},
      el("th", { textContent: "s (µm)" }),
      el("th", { textContent: "median", title: "median of the DoG (k units)" }),
      el("th", { textContent: "sd", title: "robust sd of the DoG: 1.4826 MAD (k units)" }),
      el("th", { textContent: "patch sd", title: "robust sd of the DoG in this patch alone: much larger than sd where the patch is dense with objects" }),
      ...ks.map((k) => el("th", { textContent: `k ${k}` })),
    );
    const rows = scales.map((sc) =>
      el(
        "tr",
        {},
        el("td", { textContent: String(sc.s) }),
        el("td", { textContent: fmt(sc.median, 2) }),
        el("td", { textContent: fmt(sc.sd, 2) }),
        el("td", { textContent: fmt(sc.patchStats.sd, 2) }),
        ...sc.objectsPerMm3.map((v, i) => {
          const td = el("td", { textContent: fmt(v, 0), title: `${fmt(sc.volumeFraction[i] * 100, 2)}% of the tissue; click to view` });
          if (sc.s === this.selS && ks[i] === this.k) td.className = "selected";
          td.style.cursor = "pointer";
          td.onclick = () => this.select(sc.s, ks[i]);
          return td;
        }),
      ),
    );
    return el(
      "div",
      {},
      el("div", { className: "plane-label" }, "Objects per mm³ of tissue (6-connected components of the mask, pools excluded); hover for the volume fraction"),
      el("table", { className: "metrics dog-table" }, el("thead", {}, head), el("tbody", {}, ...rows)),
    );
  }

  private select(s: number, k: number) {
    this.selS = s;
    this.k = k;
    this.render();
  }

  private renderViewer() {
    const p = this.patch;
    const sc = this.selS !== null ? this.scales.get(this.selS) : undefined;
    if (!p || !sc || !this.viewer) return;
    const [nz, ny, nx] = p.shape;
    const [vz, vy, vx] = p.voxelSize;
    const sButtons = el(
      "span",
      { className: "dog-s" },
      ...[...this.scales.keys()].map((s) => {
        const b = el("button", { textContent: `s ${s}`, className: s === this.selS ? "" : "secondary" });
        b.onclick = () => ((this.selS = s), this.render());
        return b;
      }),
    );
    const kSlider = el("input", { type: "range", min: "1", max: "20", step: "0.5", value: String(this.k) });
    const kValue = el("input", { type: "number", min: "0", step: "0.5", value: String(this.k), className: "narrow" });
    const method = el("code", { textContent: methodString(sc.s, sc.ratio, this.k) });
    const copy = el("button", { className: "secondary", textContent: "Copy" });
    copy.onclick = () => navigator.clipboard?.writeText(method.textContent ?? "");
    const counts = el("span", { className: "hint" });
    const zSlider = el("input", { type: "range", min: "0", max: "1", step: String(1 / Math.max(1, nz - 1)), value: String(this.z) });
    const outline = el("input", { type: "checkbox", checked: this.outline });
    const cXY = el("canvas");
    const cXZ = el("canvas");
    const scale = VIEW_PX / (nx * vx);

    const draw = () => {
      const thr = sc.median + this.k * sc.sd;
      const zi = Math.min(nz - 1, Math.round(this.z * (nz - 1)));
      method.textContent = methodString(sc.s, sc.ratio, this.k);
      const xy = slabXY(p, sc, zi, thr);
      drawWithMasks(cXY, xy.img, nx, ny, this.window, nx * vx * scale, ny * vy * scale, [
        { mask: xy.pool, color: POOL_COLOR, alpha: 0.25, outline: false },
        { mask: xy.mask, color: MASK_COLOR, alpha: this.outline ? 1 : 0.55, outline: this.outline },
      ]);
      scaleBar(cXY.getContext("2d")!, 1 / scale);
      const xz = sliceXZ(p, sc, Math.floor(ny / 2), thr);
      const ctxXZ = drawWithMasks(cXZ, xz.img, nx, nz, this.window, nx * vx * scale, nz * vz * scale, [
        { mask: xz.pool, color: POOL_COLOR, alpha: 0.25, outline: false },
        { mask: xz.mask, color: MASK_COLOR, alpha: this.outline ? 1 : 0.55, outline: this.outline },
      ]);
      // where the x-y slab is
      ctxXZ.strokeStyle = "rgba(90,160,255,.8)";
      const y = (zi + 0.5) * vz * scale;
      ctxXZ.beginPath();
      ctxXZ.moveTo(0, y);
      ctxXZ.lineTo(cXZ.width, y);
      ctxXZ.stroke();
      // the counts need the whole patch: after the slider rests
      clearTimeout(this.countTimer);
      counts.textContent = "…";
      this.countTimer = window.setTimeout(() => (counts.textContent = this.countText(p, sc, thr)), 120);
    };
    const setK = (k: number) => {
      this.k = Math.max(0, k);
      kSlider.value = kValue.value = String(this.k);
      draw();
    };
    kSlider.oninput = () => setK(Number(kSlider.value));
    kValue.onchange = () => setK(Number(kValue.value));
    zSlider.oninput = () => ((this.z = Number(zSlider.value)), draw());
    outline.onchange = () => ((this.outline = outline.checked), draw());
    // the table highlight follows k when the slider is released
    kSlider.onchange = () => this.render();

    this.viewer.replaceChildren(
      el("div", { className: "zoom-controls" }, sButtons, el("label", {}, "k ", kSlider, " ", kValue), method, copy, counts),
      el(
        "div",
        { className: "dog-planes" },
        el(
          "div",
          {},
          el("div", { className: "plane-label" }, "x-y, 3 planes through z (as the tune report's montage)"),
          cXY,
          el("label", { className: "hint" }, "z ", zSlider),
        ),
        el("div", {}, el("div", { className: "plane-label" }, "x-z, middle slice"), cXZ),
      ),
      el(
        "div",
        { className: "zoom-controls hint" },
        el("label", {}, outline, " outline"),
        el("span", {}, swatch(MASK_COLOR), " mask"),
        el("span", {}, swatch(POOL_COLOR), " pool, excluded"),
      ),
    );
    draw();
  }

  private countText(p: DogPatch, sc: DogScale, thr: number) {
    const mask = new Uint8Array(sc.dog.length);
    let pos = 0;
    let valid = 0;
    for (let i = 0; i < mask.length; i++) {
      if (!p.tissue[i] || (sc.pool && sc.pool[i])) continue;
      valid++;
      if (sc.dog[i] > thr) (mask[i] = 1), pos++;
    }
    const mm3 = (valid * p.voxelSize[0] * p.voxelSize[1] * p.voxelSize[2]) / 1e9;
    const n = countComponents(mask, p.shape);
    return `${n} objects, ${fmt(mm3 ? n / mm3 : 0, 0)} per mm³, ${fmt(valid ? (100 * pos) / valid : 0, 2)}% of the tissue`;
  }

  /** s × k grid of x-y slabs, as in the tune report. */
  private renderMontage() {
    const p = this.patch;
    if (!p || !this.montage) return;
    const [nz, ny, nx] = p.shape;
    const [, vy, vx] = p.voxelSize;
    const zi = Math.min(nz - 1, Math.round(this.z * (nz - 1)));
    const ks = DOG_DEFAULTS.montageK;
    const scale = MONTAGE_PX / (nx * vx);
    const grid = el("div", { className: "dog-montage" });
    grid.style.gridTemplateColumns = `auto repeat(${ks.length}, auto)`;
    grid.append(el("span"), ...ks.map((k) => el("span", { className: "plane-label", textContent: `k ${k}` })));
    for (const sc of this.scales.values()) {
      grid.append(el("span", { className: "plane-label", textContent: `s ${sc.s}` }));
      for (const k of ks) {
        const c = el("canvas", { title: methodString(sc.s, sc.ratio, k) });
        const xy = slabXY(p, sc, zi, sc.median + k * sc.sd);
        drawWithMasks(c, xy.img, nx, ny, this.window, nx * vx * scale, ny * vy * scale, [
          { mask: xy.pool, color: POOL_COLOR, alpha: 0.25, outline: false },
          { mask: xy.mask, color: MASK_COLOR, alpha: 1, outline: true },
        ]);
        c.style.cursor = "pointer";
        c.onclick = () => this.select(sc.s, k);
        grid.append(c);
      }
    }
    this.montage.replaceChildren(el("div", { className: "plane-label" }, "Mask outlines for s and k (click to view)"), grid);
  }

  /** For the QC file. */
  summary() {
    const p = this.patch;
    if (!p || !this.scales.size) return null;
    const sc = this.selS !== null ? this.scales.get(this.selS) : undefined;
    return {
      channel: this.ctx.channelNames()[this.channel],
      level0: p.level0,
      level: p.box.level,
      voxelSize: p.voxelSize,
      kUnits: this.kUnits,
      blocks: this.kUnits === "brain" ? this.nBlocks : null,
      pools: this.opts.pools,
      normalize: this.opts.normalize,
      chosen: sc ? methodString(sc.s, sc.ratio, this.k) : null,
      k: this.opts.k,
      scales: [...this.scales.values()].map((s) => ({
        s: s.s,
        ratio: s.ratio,
        median: s.median,
        sd: s.sd,
        patchSd: s.patchStats.sd,
        objectsPerMm3: s.objectsPerMm3,
        volumeFraction: s.volumeFraction,
      })),
    };
  }
}

// ---- planes ------------------------------------------------------------------------------

function swatch(color: [number, number, number]) {
  const s = el("span", { className: "swatch" });
  s.style.background = `rgb(${color.join(",")})`;
  return s;
}

function parseList(text: string): number[] {
  return text
    .split(/[\s,;]+/)
    .map(Number)
    .filter((v) => Number.isFinite(v));
}

function tissueValues(p: DogPatch): number[] {
  const out: number[] = [];
  const step = Math.max(1, Math.floor(p.image.length / 2e5));
  for (let i = 0; i < p.image.length; i += step) if (p.tissue[i]) out.push(p.image[i]);
  return out.length ? out : [0, 1];
}

/** Maximum through 3 planes around z of the image, and of the mask and pool. */
function slabXY(p: DogPatch, sc: DogScale, zi: number, thr: number) {
  const [nz, ny, nx] = p.shape;
  const n = ny * nx;
  const img = new Float32Array(n).fill(-Infinity);
  const mask = new Uint8Array(n);
  const pool = new Uint8Array(n);
  for (let z = Math.max(0, zi - 1); z <= Math.min(nz - 1, zi + 1); z++)
    for (let i = 0, o = z * n; i < n; i++, o++) {
      if (p.image[o] > img[i]) img[i] = p.image[o];
      const inPool = sc.pool ? sc.pool[o] : 0;
      if (inPool) pool[i] = 1;
      else if (p.tissue[o] && sc.dog[o] > thr) mask[i] = 1;
    }
  return { img, mask, pool };
}

function sliceXZ(p: DogPatch, sc: DogScale, y: number, thr: number) {
  const [nz, ny, nx] = p.shape;
  const img = new Float32Array(nz * nx);
  const mask = new Uint8Array(nz * nx);
  const pool = new Uint8Array(nz * nx);
  for (let z = 0; z < nz; z++)
    for (let x = 0; x < nx; x++) {
      const o = (z * ny + y) * nx + x;
      const i = z * nx + x;
      img[i] = p.image[o];
      if (sc.pool && sc.pool[o]) pool[i] = 1;
      else if (p.tissue[o] && sc.dog[o] > thr) mask[i] = 1;
    }
  return { img, mask, pool };
}

interface Layer {
  mask: Uint8Array;
  color: [number, number, number];
  alpha: number;
  outline: boolean;
}

/** A grey image with coloured masks over it, drawn at css size cw x ch (pixels kept sharp). */
function drawWithMasks(canvas: HTMLCanvasElement, values: Float32Array, w: number, h: number, window: [number, number], cw: number, ch: number, layers: Layer[]) {
  const rgba = new Uint8ClampedArray(w * h * 4);
  const [lo, hi] = window;
  const s = 255 / Math.max(1e-9, hi - lo);
  for (let i = 0; i < w * h; i++) {
    const g = Math.min(255, Math.max(0, (values[i] - lo) * s));
    rgba[4 * i] = rgba[4 * i + 1] = rgba[4 * i + 2] = g;
    rgba[4 * i + 3] = 255;
  }
  for (const { mask, color, alpha, outline } of layers)
    for (let y = 0, i = 0; y < h; y++)
      for (let x = 0; x < w; x++, i++) {
        if (!mask[i]) continue;
        if (outline && x > 0 && x < w - 1 && y > 0 && y < h - 1 && mask[i - 1] && mask[i + 1] && mask[i - w] && mask[i + w]) continue;
        for (let c = 0; c < 3; c++) rgba[4 * i + c] = (1 - alpha) * rgba[4 * i + c] + alpha * color[c];
      }
  const off = new OffscreenCanvas(w, h);
  off.getContext("2d")!.putImageData(new ImageData(rgba, w, h), 0, 0);
  canvas.width = Math.max(1, Math.round(cw));
  canvas.height = Math.max(1, Math.round(ch));
  const ctx = canvas.getContext("2d")!;
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(off, 0, 0, canvas.width, canvas.height);
  return ctx;
}
