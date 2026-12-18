/**
 * Step 3 of the page: landmark annotation. A protocol (from spimquant-fiducials)
 * unlocks it; the image is the one open on the page, its orientation the one
 * confirmed in step 1 and, for template protocols, its placement the alignment
 * accepted in step 2. Blocks of the image are read at the level the field of
 * view needs and resampled on the views' planes here.
 */
import { app, on, setStep } from "../app";
import { call } from "../client";
import { isValid } from "../orientation";
import type { Box, Volume } from "../readers/types";
import { VIEWS, VIEW_LABELS, type ViewName } from "../views";
import {
  add, blurNaN, boxForBounds, boxVoxels, chooseBlock, samplingBounds, dot, l0ToPhys, levelVoxel, normalize, orthoPlane, physToL0, physToPixel,
  pixelToPhys, rasAxis, sampleInto, scale, sub, tiles, voxel0, windowOf,
  type Block, type Interp, type Plane, type Roi, type Sampling, type V3,
} from "./geometry";
import { apply, inv, type M4 } from "../registration/affine";
import { gunzip } from "../registration/nifti";
import { parseHeader } from "../readers/nifti";
import { idx0ToWorld, tplVecToPhys, type Alignment } from "./frames";
import { describeView, finalize, makeDraft, physVecToTpl, protocolFileName, roundMm, sha256Hex, type Draft, type DraftLandmark } from "./edit";
import { isMarkupsName, looksLikeMarkups, markupsToPlacements, markupsToProtocol, parseMarkups, refFactor, refWorldToIdx0 } from "./slicer";
import { DEFAULT_TEMPLATE } from "./alignment";
import {
  derivativePrefix, emptyPlacement, fcsvText, instantiate, isDone, markupsJson, parseProtocol, sessionTsv, sidecar, storageKey, worldPoints,
  type Landmark, type Placement, type Protocol, type Session, type Status, type ViewDef,
} from "./protocol";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const BLOCK_BUDGET = 64e6;
/** flat views read thicker, tilted boxes; allow more so they stay at full detail */
const OBLIQUE_BUDGET = 110e6;
/** starting field of view per group (um), before the rater changes it */
const DEFAULT_FOV: Record<string, number> = { point3d: 1600, barrel: 1200, hippo: 1200, border: 1600, probe: 1600 };

// ---- state ----------------------------------------------------------------------

/** the protocol as loaded */
let loaded: Protocol | null = null;
let loadedName = "";
/** its text and checksum (the parent of a revision made by editing) */
let loadedText = "";
let loadedSha = "";
/** editing the protocol (on the template image) rather than placing landmarks */
let editing = false;
let draft: Draft | null = null;
let templateSha: string | undefined;
let tplWindow: [number, number] | null = null;
/** the protocol in use, with positions in this image */
let proto: Protocol | null = null;
let alignment: Alignment | null = null;
let sourceName = "";
let info: typeof app.info = null;
let session: Session | null = null;
let running = false;
let current = 0;
/** landmark indices shown in the list (group filter) */
let shown: number[] = [];

interface ViewState {
  cursor: V3; // physical um
  center: V3; // centre of the field, physical um
  fov: number;
  depth: number; // oblique: offset of the plane along the normal
  tiltU: number; // oblique: degrees, about the screen-vertical axis
  tiltV: number; // oblique: degrees, about the screen-horizontal axis
  activeClick: number;
}
let vs: ViewState | null = null;
let reading: Promise<void> | null = null;
let wantRead = false;
let lastSampling: Map<HTMLCanvasElement, Sampling> = new Map();
/** the unsmoothed samples last drawn on each canvas (for the layer-4 suggestion) */
let lastImage: Map<HTMLCanvasElement, Float32Array> = new Map();
let timerStart = 0;
let ticking = false;

const lm = () => proto!.landmarks[current];
const placement = (): Placement => {
  const id = lm().id;
  session!.placements[id] ??= emptyPlacement();
  return session!.placements[id];
};

function status(text: string, error = false) {
  $("annotate-status").textContent = text;
  $("annotate-status").classList.toggle("error", error);
}

/** An async event handler whose errors show in the status line instead of being lost. */
function guarded<E>(what: string, fn: (e: E) => Promise<unknown>): (e: E) => void {
  return (e) => {
    fn(e).catch((err: unknown) => {
      console.error(what, err);
      status(`${what} failed: ${err instanceof Error ? err.message : String(err)}`, true);
    });
  };
}

// ---- protocol and start panel ---------------------------------------------------------

$("protocol-input").addEventListener("change", (e) => {
  const fs = [...((e.target as HTMLInputElement).files ?? [])];
  (e.target as HTMLInputElement).value = "";
  if (fs.length) void loadProtocolFiles(fs);
});

export const loadProtocolFile = (f: File) => loadProtocolFiles([f]);

/**
 * Loads a landmark protocol, or makes one from 3D Slicer markups placed on the
 * template (one or many .mrk.json / .fcsv files): unlocks step 3 and goes there.
 */
export async function loadProtocolFiles(fs: File[]) {
  let extra = "";
  try {
    const texts = await Promise.all(fs.map((f) => f.text()));
    if (fs.length > 1 || isMarkupsName(fs[0].name) || looksLikeMarkups(texts[0])) {
      const pts = fs.flatMap((f, i) => parseMarkups(texts[i], f.name));
      const id = fs.length === 1 ? fs[0].name.replace(/\.(mrk\.json|json|fcsv)$/i, "").replace(/[^A-Za-z0-9-]/g, "") || "slicer" : "slicer";
      const { protocol, skipped, renamed } = markupsToProtocol(pts, { id, template: DEFAULT_TEMPLATE });
      if (!protocol.landmarks.length) throw new Error("no defined points in the markups");
      loadedText = JSON.stringify(protocol);
      loaded = parseProtocol(loadedText);
      loadedName = fs.length === 1 ? fs[0].name : `${fs.length} Slicer files`;
      extra = ", from Slicer: no thumbnails yet" + (skipped.length ? `; skipped ${skipped.join(", ")}` : "") +
        (renamed.length ? `; names normalised: ${renamed.slice(0, 6).join(", ")}${renamed.length > 6 ? ", …" : ""}` : "");
    } else {
      loaded = parseProtocol(texts[0]);
      loadedText = texts[0];
      loadedName = fs[0].name;
    }
    loadedSha = await sha256Hex(loadedText);
  } catch (err) {
    alert(`Not a landmark protocol: ${(err as Error).message}`);
    return;
  }
  if (running) stopAnnotation();
  $("protocol-label").textContent = `${loadedName} (${loaded.landmarks.length} landmarks${loaded.revision ? `, revision ${loaded.revision}` : ""}${extra})`;
  (document.querySelector('#stepbar [data-step="annotate"]') as HTMLElement).hidden = false;
  if (app.info) setStep("annotate");
}

/** The start panel: what the protocol needs from steps 1 and 2. */
function showStart() {
  if (!loaded) return;
  $("annotate-start").hidden = running;
  $("annotate-app").hidden = !running;
  if (running) return;
  const tplSpace = loaded.space === "template";
  $("annotate-protocol").textContent = `${loadedName}: ${loaded.landmarks.length} landmarks` +
    (tplSpace ? ` on template ${loaded.template ?? "ABAv3"}` : ` for ${loaded.image.name}`);
  $("annotate-orientation").textContent = tplSpace
    ? `${app.orientation}${app.orientationConfirmed ? " (confirmed in step 1)" : " — not confirmed yet: check it in step 1"}`
    : `${loaded.image.orientation} (from the protocol)`;
  const al = tplSpace ? app.alignments[loaded.template ?? "ABAv3"] : null;
  $("annotate-alignment").textContent = !tplSpace ? "not needed: the protocol has positions in this image"
    : al ? `accepted ${al.created.slice(0, 10)} (${al.method}${al.nudges.length ? ` + ${al.nudges.length} nudges` : ""}, channel ${al.channel ?? 0})`
    : "none yet: align the template in step 2";
  const problems: string[] = [];
  if (!app.info) problems.push("open an image first");
  if (tplSpace && !al) problems.push("align the template in step 2");
  const editable = canEdit(al);
  $("edit-mode-label").hidden = !tplSpace;
  $<HTMLInputElement>("edit-mode").disabled = !editable;
  if (!editable) $<HTMLInputElement>("edit-mode").checked = false;
  $("edit-mode-hint").textContent = !tplSpace ? "" : editable
    ? "This image is the template (alignment from its header): positions and thumbnails come from it exactly. Your initials are recorded as the author."
    : `To edit, open the template itself (e.g. tpl-${loaded.template ?? "ABAv3"}_anat.nii.gz from a SPIMquant run) and choose "Image is the template" in step 2.`;
  if (!tplSpace && loaded.image.name && app.name !== loaded.image.name) problems.push(`note: the protocol was made for ${loaded.image.name}`);
  status(problems.join("; "), problems.some((p) => !p.startsWith("note")));
  updateStart();
}

function updateStart() {
  const tplSpace = loaded?.space === "template";
  const ok = !!loaded && !!app.info && $<HTMLInputElement>("rater").value.trim().length > 0 &&
    (!tplSpace || !!app.alignments[loaded.template ?? "ABAv3"]);
  $<HTMLButtonElement>("start").disabled = !ok;
  $("start").textContent = $<HTMLInputElement>("edit-mode").checked ? "Start editing" : "Start";
}
$("edit-mode").addEventListener("change", updateStart);

/** Editing needs positions exactly in the template: the image is the template, aligned by its header. */
const canEdit = (al: Alignment | null | undefined) => !!al && al.method === "header" && !al.nudges.length;
$("rater").addEventListener("input", updateStart);
$("start").addEventListener("click", start);

on("step", () => {
  if (app.step === "annotate") showStart();
});
on("orientation", () => {
  if (app.step === "annotate") showStart();
});
on("image", () => {
  if (running) stopAnnotation();
  if (app.step === "annotate") showStart();
});
on("alignment", () => {
  // a new alignment moves the landmarks of a running template protocol
  if (!running || !loaded || loaded.space !== "template" || !info) return;
  const al = app.alignments[loaded.template ?? "ABAv3"];
  if (!al) return;
  save();
  alignment = al;
  proto = placeTemplate(loaded, al, proto!.image.channel);
  session!.alignment = al;
  save();
  openLandmark(current);
});

function stopAnnotation() {
  if (session) save();
  running = false;
  editing = false;
  draft = null;
  setEditing();
  proto = null;
  session = null;
  vs = null;
  tilesRead = [];
  showStart();
}

function start() {
  if (!loaded || !app.info) return;
  info = app.info;
  sourceName = app.name;
  const rater = $<HTMLInputElement>("rater").value.trim();
  const ses = $<HTMLInputElement>("session").value.trim() || "1";
  const warnings: string[] = [];
  if (loaded.space === "template") {
    const al = app.alignments[loaded.template ?? "ABAv3"];
    if (!al) return showStart();
    alignment = al;
    proto = placeTemplate(loaded, al, al.channel ?? 0);
  } else {
    alignment = null;
    proto = loaded;
    if (!isValid(proto.image.orientation)) warnings.push(`orientation "${proto.image.orientation}" is not valid; views use RAS`);
  }
  if (proto.image.channel >= info.channels.length) {
    status(`The protocol uses channel ${proto.image.channel}, the image has ${info.channels.length}.`, true);
    return;
  }
  const v0 = voxel0(info);
  const pv = proto.image.voxel_size0_um_xyz;
  if (pv && pv.some((v, i) => Math.abs(v - v0[i]) > 0.01 * v))
    warnings.push(`voxel size ${v0.map((v) => v.toFixed(3)).join("×")} µm differs from the protocol's ${pv.join("×")} µm`);
  editing = loaded.space === "template" && $<HTMLInputElement>("edit-mode").checked && canEdit(alignment);
  let saved: string | null = null;
  if (editing) {
    const kept = localStorage.getItem(draftKey());
    draft = kept && confirm("Resume the unsaved edits of this protocol kept in this browser? (Cancel starts from the loaded file.)")
      ? (JSON.parse(kept) as Draft)
      : makeDraft(loaded);
    proto = placeTemplate(draft!, alignment!, proto.image.channel);
    session = { protocol: proto.protocol, image: sourceName, rater, session: "edit", started: new Date().toISOString(), placements: {} };
    $<HTMLInputElement>("ed-id").value = loaded.protocol;
    $<HTMLTextAreaElement>("ed-note").value = "";
    templateSha = undefined;
    tplWindow = null;
  } else {
    const key = storageKey(proto, rater, ses);
    saved = localStorage.getItem(key);
    session = saved
      ? (JSON.parse(saved) as Session)
      : { protocol: proto.protocol, image: sourceName, rater, session: ses, started: new Date().toISOString(), placements: {} };
  }
  if (alignment) session.alignment = alignment;
  running = true;
  showStart();
  $("realign").hidden = loaded.space !== "template";
  $("lm-file-name").textContent = sourceName;
  setEditing();
  $("session-info").textContent = editing
    ? `Editing ${loaded.protocol} (revision ${loaded.revision ?? 1}) as ${rater}, on ${sourceName}. Space moves the landmark to the cursor.`
    : 
    `Rater ${rater}, session ${ses}. Channel ${proto.image.channel}${proto.image.channel_name && !/^Channel \d+$/.test(proto.image.channel_name) ? ` (${proto.image.channel_name})` : ""}, orientation ${proto.image.orientation}.` +
    (warnings.length ? ` Warning: ${warnings.join("; ")}.` : "") +
    (saved ? " Resumed from this browser." : "");
  refreshGroups();
  const firstTodo = proto.landmarks.findIndex((l) => !isDone(l, session!.placements[l.id]));
  openLandmark(firstTodo >= 0 ? firstTodo : 0);
  if (!ticking) {
    setInterval(tick, 1000);
    ticking = true;
  }
}

function refreshGroups() {
  const sel = $<HTMLSelectElement>("group-filter");
  const was = sel.value;
  const groups = [...new Set(proto!.landmarks.map((l) => l.group))];
  sel.replaceChildren(
    new Option("all landmarks", ""),
    ...groups.map((g) => new Option(`${g} (${proto!.landmarks.filter((l) => l.group === g).length})`, g)),
  );
  sel.value = groups.includes(was) ? was : "";
  $("ed-groups").replaceChildren(...groups.map((g) => new Option(g, g)));
  applyFilter();
}

function placeTemplate(tp: Protocol, al: Alignment, channel: number): Protocol {
  return instantiate(tp, (mm) => apply(al.tpl2idx0, mm), (v) => tplVecToPhys(al, v), {
    name: sourceName, orientation: al.orientation, channel,
    channel_name: info!.channels[channel]?.name, voxel_size0_um_xyz: voxel0(info!),
  });
}

$("realign").addEventListener("click", () => {
  save();
  setStep("align");
});

// ---- persistence ------------------------------------------------------------------

function save() {
  if (!proto || !session) return;
  if (editing) {
    try {
      localStorage.setItem(draftKey(), JSON.stringify(draft));
    } catch {
      $("lm-status").textContent = "Edits too large to keep in this browser: save the revision to keep them.";
    }
    renderList();
    updateChanges();
    return;
  }
  localStorage.setItem(storageKey(proto, session.rater, session.session), JSON.stringify(session));
  renderList();
}

const draftKey = () => `protocol-draft:${loaded!.protocol}:${loaded!.revision ?? 1}:${loadedSha.slice(0, 12)}`;

function tick() {
  if (!session || !running || editing || app.step !== "annotate" || document.visibilityState !== "visible" || !timerStart) return;
  const p = placement();
  p.seconds += 1;
  if (p.seconds % 10 === 0) save();
}

function download(name: string, text: string, type: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

const prefix = () => derivativePrefix(sourceName, session!.rater, session!.session);
const orientationNow = () => (isValid(proto!.image.orientation) ? proto!.image.orientation : "RAS");
$("export-tsv").addEventListener("click", () => {
  if (!proto || !session || !info) return;
  download(`${prefix()}_landmarks.tsv`, sessionTsv(proto, session, voxel0(info)), "text/tab-separated-values");
  setTimeout(() => download(`${prefix()}_landmarks.json`, sidecar(proto!, session!, voxel0(info!), orientationNow()), "application/json"), 300);
});
$("export-slicer").addEventListener("click", () => {
  if (!proto || !session || !info) return;
  const M = idx0ToWorld(orientationNow(), voxel0(info));
  const pts = worldPoints(proto, session, (p0) => apply(M, p0));
  download(`${prefix()}_landmarks.fcsv`, fcsvText(pts), "text/plain");
  setTimeout(() => download(`${prefix()}_landmarks.mrk.json`, markupsJson(pts), "application/json"), 300);
});
$("export-json").addEventListener("click", () => {
  if (!proto || !session || !info) return;
  const out = { ...session, protocol_image: proto.image, voxel_size0_um_xyz: voxel0(info), saved: new Date().toISOString() };
  download(`${prefix()}_session.json`, JSON.stringify(out, null, 1), "application/json");
});
$("import-json").addEventListener("change", guarded("Importing the session", async (e: Event) => {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (!f || !session) return;
  const s = JSON.parse(await f.text()) as Session;
  if (!s.placements) return;
  if (!confirm(`Replace the placements of this session with the ${Object.keys(s.placements).length} in ${f.name}?`)) return;
  session.placements = s.placements;
  save();
  openLandmark(current);
}));

// ---- list ---------------------------------------------------------------------------

const MARK: Record<Status, string> = { todo: "·", placed: "✓", absent: "∅", damaged: "!", skipped: "–" };

function applyFilter() {
  const g = $<HTMLSelectElement>("group-filter").value;
  shown = proto!.landmarks.map((_, i) => i).filter((i) => !g || proto!.landmarks[i].group === g);
  renderList();
}
$("group-filter").addEventListener("change", () => {
  applyFilter();
  if (shown.length && !shown.includes(current)) openLandmark(shown[0]);
});

function renderList() {
  if (!proto || !session) return;
  const ol = $("list");
  const edited = editing ? editedIndices() : new Set<number>();
  ol.replaceChildren(
    ...shown.map((i) => {
      const l = proto!.landmarks[i];
      const p = session!.placements[l.id];
      const st: Status = p?.status ?? "todo";
      const partial = st === "placed" && !isDone(l, p);
      const li = document.createElement("li");
      li.className = `${editing ? "todo" : st}${i === current ? " current" : ""}${editing && edited.has(i) ? " edited" : ""}`;
      li.innerHTML = `<span class="mark">${editing ? "·" : partial ? "◐" : MARK[st]}</span><span><span class="gid"></span> </span>`;
      (li.querySelector(".gid") as HTMLElement).textContent = l.id;
      li.lastElementChild!.append(l.name);
      li.addEventListener("click", () => openLandmark(i));
      return li;
    }),
  );
  ol.querySelector(".current")?.scrollIntoView({ block: "nearest" });
  const done = proto.landmarks.filter((l) => isDone(l, session!.placements[l.id])).length;
  $("progress").textContent = editing ? `${proto.landmarks.length} landmarks, ${edited.size} changed` : `${done} of ${proto.landmarks.length} done`;
}

// ---- landmark ------------------------------------------------------------------------

function openLandmark(i: number) {
  if (!proto || !info) return;
  if (session && timerStart) save();
  current = i;
  timerStart = Date.now();
  const l = lm();
  const p = placement();
  const start = l0ToPhys(info, l.position0);
  const last = p.clicks.find((c) => c.position0)?.position0;
  const cursor = last ? l0ToPhys(info, last) : start;
  const def = l.view;
  const fov = p.fov_um ?? DEFAULT_FOV[l.group] ?? (l.view.kind === "ortho" ? 1600 : 1200);
  vs = {
    cursor,
    center: def.kind === "plane" ? start : cursor,
    fov,
    depth: p.depth_um ?? def.depth_um ?? 0,
    tiltU: p.tilt_deg?.[0] ?? 0,
    tiltV: p.tilt_deg?.[1] ?? 0,
    activeClick: Math.max(0, l.clicks.findIndex((c) => !p.clicks.some((k) => k.label === c))),
  };
  if (def.kind === "plane") vs.cursor = projectOnPlane(cursor, start, def.normal!);
  $("lm-title").textContent = `${l.id} · ${l.name}`;
  $("lm-group").textContent = l.group;
  $("lm-def").textContent = l.definition;
  const img = $<HTMLImageElement>("lm-ref");
  $("lm-ref-fig").hidden = !l.reference_png;
  if (l.reference_png) img.src = l.reference_png;
  $<HTMLSelectElement>("fov").value = String(fov);
  $<HTMLInputElement>("slab").value = String(def.slab_um ?? (def.kind === "ortho" ? 0 : 8));
  $<HTMLInputElement>("smooth").value = String(def.smooth_um ?? 0);
  const depth = $<HTMLInputElement>("depth");
  $("depth-label").hidden = def.kind === "ortho";
  $("depth-name").textContent = def.kind === "plane" ? "Plane offset" : "Depth";
  $("tilt-label").hidden = def.kind !== "oblique";
  $<HTMLInputElement>("tilt-u").value = String(vs.tiltU);
  $<HTMLInputElement>("tilt-v").value = String(vs.tiltV);
  $("tilt-value").textContent = `${vs.tiltU}°, ${vs.tiltV}°`;
  $("depth-value").textContent = `${vs.depth} µm`;
  if (def.kind !== "ortho") {
    const [a, b] = def.depth_range_um ?? (def.kind === "plane" ? [-400, 400] : [-300, 300]);
    depth.min = String(a);
    depth.max = String(b);
    depth.value = String(vs.depth);
  }
  $<HTMLTextAreaElement>("lm-note").value = p.note;
  if (editing) fillEditor();
  buildViews();
  renderClicks();
  renderList();
  tilesRead = [];
  void refresh();
}

/** In-plane axes and normal of the landmark's plane, with the rater's tilt (oblique views). */
function axes(): { u: V3; v: V3; n: V3 } {
  const def = lm().view;
  let { u, v, normal: n } = def as Required<typeof def>;
  if (def.kind === "oblique" && vs && (vs.tiltU || vs.tiltV)) {
    const tu = Math.tan((vs.tiltU * Math.PI) / 180);
    const tv = Math.tan((vs.tiltV * Math.PI) / 180);
    n = normalize(add(add(n, scale(u, tu)), scale(v, tv)));
    u = normalize(sub(u, scale(n, dot(u, n))));
    v = normalize(sub(sub(v, scale(n, dot(v, n))), scale(u, dot(v, u))));
  }
  return { u, v, n };
}

function projectOnPlane(q: V3, c: V3, n: V3): V3 {
  const nn = normalize(n);
  return sub(q, scale(nn, dot(sub(q, c), nn)));
}

function renderClicks() {
  const l = lm();
  const p = placement();
  const box = $("lm-clicks");
  const parts: (HTMLElement | string)[] = [];
  if (l.clicks.length > 1) parts.push("Clicks:");
  l.clicks.forEach((label, k) => {
    const made = p.clicks.find((c) => c.label === label);
    const b = document.createElement("button");
    b.textContent = `${k + 1}. ${label}${made ? (made.position0 ? " ✓" : " absent") : ""}`;
    b.className = `${k === vs!.activeClick ? "active " : ""}${made ? (made.position0 ? "done" : "none") : "secondary"}`;
    b.addEventListener("click", () => {
      vs!.activeClick = k;
      if (made?.position0) vs!.cursor = l0ToPhys(info!, made.position0);
      renderClicks();
      draw();
    });
    if (l.clicks.length > 1) parts.push(b);
  });
  if (l.clicks.includes("L4") && ["pia", "WM"].every((c) => p.clicks.some((k) => k.label === c && k.position0))) {
    const sug = document.createElement("button");
    sug.className = "secondary";
    sug.id = "suggest-l4";
    sug.textContent = "Suggest L4";
    sug.title = "Move the cursor to the peak of nuclear density between the pia and white-matter clicks; place it with Space if it is right";
    sug.addEventListener("click", suggestL4);
    parts.push(sug);
  }
  if (l.clicks.length > 1) {
    const none = document.createElement("button");
    none.className = "secondary";
    none.textContent = `${l.clicks[vs!.activeClick]} absent here`;
    none.addEventListener("click", () => setClick(null));
    parts.push(none);
  }
  const st = p.status === "placed" && !isDone(l, p) ? "in progress" : p.status;
  $("lm-state").textContent = `${st}${p.seconds ? ` · ${p.seconds} s` : ""}`;
  box.replaceChildren(...parts);
}

/**
 * Layer 4 is the densest band of nuclei in granular cortex: the peak of the
 * smoothed intensity profile between the pia and white-matter clicks, averaged
 * over a 40 um wide strip, searched between 20 % and 65 % of the depth.
 */
function suggestL4() {
  const p = placement();
  const pia = p.clicks.find((c) => c.label === "pia")?.position0;
  const wm = p.clicks.find((c) => c.label === "WM")?.position0;
  const v = views[0];
  const s = lastSampling.get(v.canvas);
  const img = lastImage.get(v.canvas);
  if (!pia || !wm || !s || !img) return;
  const a = physToPixel(s, l0ToPhys(info!, pia));
  const b = physToPixel(s, l0ToPhys(info!, wm));
  const len = Math.hypot(b.col - a.col, b.row - a.row);
  const umPerPx = s.widthUm / s.px;
  const n = Math.max(10, Math.round(len));
  const half = Math.max(1, Math.round(20 / umPerPx));
  const dx = (b.col - a.col) / len;
  const dy = (b.row - a.row) / len;
  const prof = new Float32Array(n + 1).fill(NaN);
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    let sum = 0;
    let cnt = 0;
    for (let k = -half; k <= half; k++) {
      const c = Math.round(a.col + t * (b.col - a.col) - k * dy);
      const r = Math.round(a.row + t * (b.row - a.row) + k * dx);
      if (c < 0 || r < 0 || c >= s.px || r >= s.px) continue;
      const val = img[r * s.px + c];
      if (Number.isFinite(val)) {
        sum += val;
        cnt++;
      }
    }
    if (cnt) prof[i] = sum / cnt;
  }
  const sm = blurNaN(prof, n + 1, 1, Math.max(1, 15 / umPerPx / (len / n)));
  let best = -1;
  for (let i = Math.round(0.2 * n); i <= Math.round(0.65 * n); i++) if (Number.isFinite(sm[i]) && (best < 0 || sm[i] > sm[best])) best = i;
  const i0 = Math.round(0.2 * n);
  const i1 = Math.round(0.65 * n);
  // a real band rises above both ends of the search window (5 % of the range)
  const lo = Math.min(sm[i0], sm[i1]);
  const range = Math.max(...Array.from(sm).filter(Number.isFinite)) - Math.min(...Array.from(sm).filter(Number.isFinite));
  if (best < 0 || best === i0 || best === i1 || sm[best] - Math.max(sm[i0], sm[i1]) < 0.05 * range || !(sm[best] > lo)) {
    $("lm-status").textContent = "No clear layer 4 peak between the pia and white matter (agranular cortex?): place it by eye, or mark it absent.";
    return;
  }
  const t = best / n;
  vs!.cursor = pixelToPhys(s, a.col + t * (b.col - a.col), a.row + t * (b.row - a.row));
  $("lm-status").textContent = `Suggested layer 4 at ${(100 * t).toFixed(0)} % of the depth (pia 0 %, white matter 100 %). Check it, then place with Space.`;
  draw();
}

function setClick(pos0: V3 | null) {
  if (editing) {
    if (pos0) void moveLandmark(pos0);
    return;
  }
  const l = lm();
  const p = placement();
  const label = l.clicks[vs!.activeClick];
  p.clicks = p.clicks.filter((c) => c.label !== label);
  p.clicks.push({ label, position0: pos0 });
  p.clicks.sort((a, b) => l.clicks.indexOf(a.label) - l.clicks.indexOf(b.label));
  p.status = "placed";
  p.updated = new Date().toISOString();
  p.fov_um = vs!.fov;
  if (l.view.kind !== "ortho") p.depth_um = vs!.depth;
  if (l.view.kind === "oblique") {
    p.tilt_deg = [vs!.tiltU, vs!.tiltV];
  }
  const next = l.clicks.findIndex((c) => !p.clicks.some((k) => k.label === c));
  if (next >= 0) vs!.activeClick = next;
  save();
  renderClicks();
  draw();
}

function flag(status: Status) {
  const p = placement();
  p.status = status;
  if (status !== "placed") p.clicks = [];
  p.updated = new Date().toISOString();
  save();
  renderClicks();
  draw();
}

$("place").addEventListener("click", () => setClick(physToL0(info!, vs!.cursor).map((v) => Math.round(v * 100) / 100) as V3));
$("absent").addEventListener("click", () => flag("absent"));
$("damaged").addEventListener("click", () => flag("damaged"));
$("skip").addEventListener("click", () => flag("skipped"));
$("clear").addEventListener("click", () => {
  const p = placement();
  p.clicks = [];
  p.status = "todo";
  vs!.activeClick = 0;
  save();
  renderClicks();
  draw();
});
$("lm-note").addEventListener("input", () => {
  placement().note = $<HTMLTextAreaElement>("lm-note").value;
  save();
});
const step = (d: number) => {
  const k = shown.indexOf(current);
  const j = shown[Math.min(shown.length - 1, Math.max(0, (k < 0 ? 0 : k) + d))];
  if (j !== undefined && j !== current) openLandmark(j);
};
$("next").addEventListener("click", () => step(1));
$("prev").addEventListener("click", () => step(-1));
$("recenter").addEventListener("click", recenter);
$("reset-view").addEventListener("click", resetView);
/** Back to the landmark's start: position, default field, no depth or tilt. Placements are kept. */
function resetView() {
  if (!vs || !info) return;
  const l = lm();
  const start = l0ToPhys(info, l.position0);
  vs.cursor = start;
  vs.center = start;
  vs.fov = DEFAULT_FOV[l.group] ?? (l.view.kind === "ortho" ? 1600 : 1200);
  vs.depth = l.view.depth_um ?? 0;
  vs.tiltU = 0;
  vs.tiltV = 0;
  $<HTMLSelectElement>("fov").value = String(vs.fov);
  $<HTMLInputElement>("depth").value = String(vs.depth);
  $("depth-value").textContent = `${vs.depth} µm`;
  $<HTMLInputElement>("tilt-u").value = "0";
  $<HTMLInputElement>("tilt-v").value = "0";
  $("tilt-value").textContent = "0°, 0°";
  $<HTMLInputElement>("slab").value = String(l.view.slab_um ?? (l.view.kind === "ortho" ? 0 : 8));
  $<HTMLInputElement>("smooth").value = String(l.view.smooth_um ?? 0);
  void refresh();
}
function recenter() {
  if (!vs) return;
  vs.center = vs.cursor;
  void refresh();
}

for (const id of ["slab", "smooth", "contrast"]) $(id).addEventListener("input", () => void refresh());
// interpolation is a display preference (not part of the protocol): kept in this browser
const interpSel = $<HTMLSelectElement>("interp");
interpSel.value = localStorage.getItem("lm-interp") === "linear" ? "linear" : "sinc";
interpSel.addEventListener("change", () => {
  localStorage.setItem("lm-interp", interpSel.value);
  draw();
});
$("fov").addEventListener("change", () => {
  vs!.fov = Number($<HTMLSelectElement>("fov").value);
  void refresh();
});
for (const id of ["tilt-u", "tilt-v"])
  $(id).addEventListener("input", () => {
    vs!.tiltU = Number($<HTMLInputElement>("tilt-u").value);
    vs!.tiltV = Number($<HTMLInputElement>("tilt-v").value);
    $("tilt-value").textContent = `${vs!.tiltU}°, ${vs!.tiltV}°`;
    void refresh();
  });
$("depth").addEventListener("input", () => {
  vs!.depth = Number($<HTMLInputElement>("depth").value);
  const def = lm().view;
  if (def.kind === "plane") vs!.cursor = projectOnPlane(vs!.cursor, add(l0ToPhys(info!, lm().position0), scale(def.normal!, vs!.depth)), def.normal!);
  $("depth-value").textContent = `${vs!.depth} µm`;
  void refresh();
});
$("show-init").addEventListener("change", () => draw());

document.addEventListener("keydown", (e) => {
  if (!vs || !running || app.step !== "annotate") return;
  const t = e.target as HTMLElement;
  if (t.tagName === "TEXTAREA" || (t.tagName === "INPUT" && (t as HTMLInputElement).type !== "checkbox" && (t as HTMLInputElement).type !== "range")) return;
  const k = e.key.toLowerCase();
  if (k === " " || k === "enter") $("place").click();
  else if (k === "a" && !editing) $("absent").click();
  else if (k === "d" && !editing) $("damaged").click();
  else if (k === "c") recenter();
  else if (k === "r") resetView();
  else if (k === "n") step(1);
  else if (k === "p") step(-1);
  else if (k === "+" || k === "=" || k === "-") {
    const sel = $<HTMLSelectElement>("fov");
    sel.selectedIndex = Math.min(sel.options.length - 1, Math.max(0, sel.selectedIndex + (k === "-" ? 1 : -1)));
    sel.dispatchEvent(new Event("change"));
  } else return;
  e.preventDefault();
});

// ---- views ----------------------------------------------------------------------------

interface ViewSpec {
  name: string;
  canvas: HTMLCanvasElement;
  px: number;
  /** plane of this view for the current state */
  plane(): Plane;
  /** cross-section of an oblique view: clicking sets the depth */
  isSection?: boolean;
}
let views: ViewSpec[] = [];

function letterOf(w: V3): string {
  const o = proto!.image.orientation;
  const ok = isValid(o);
  let best = 0;
  let k = 0;
  for (let a = 0; a < 3; a++) {
    const d = ok ? dot(w, rasAxis(o, a)) : w[a];
    if (Math.abs(d) > Math.abs(best)) {
      best = d;
      k = a;
    }
  }
  return ["LR", "PA", "IS"][k][best > 0 ? 1 : 0];
}

function viewElement(title: string, px: number): { root: HTMLElement; canvas: HTMLCanvasElement; edges: HTMLElement[] } {
  const root = document.createElement("div");
  root.className = "lm-view";
  const t = document.createElement("span");
  t.className = "title";
  t.textContent = title;
  const top = document.createElement("span");
  const left = document.createElement("span");
  const right = document.createElement("span");
  const bottom = document.createElement("span");
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = px;
  canvas.style.width = canvas.style.height = `${px}px`;
  root.append(t, document.createElement("span"), top, document.createElement("span"), left, canvas, right, document.createElement("span"), bottom);
  return { root, canvas, edges: [left, right, top, bottom] };
}

function buildViews() {
  const l = lm();
  const def = l.view;
  const host = $("lm-views");
  host.replaceChildren();
  views = [];
  const o = isValid(proto!.image.orientation) ? proto!.image.orientation : "RAS";
  const big = Math.max(380, Math.min(720, Math.floor((window.innerWidth - 420) * 0.62)));
  const add = (spec: ViewSpec, edges: HTMLElement[], el: HTMLElement) => {
    host.append(el);
    views.push(spec);
    const p = spec.plane();
    const [le, ri, to, bo] = edges;
    if (spec.name in VIEW_LABELS) [le.textContent, ri.textContent, to.textContent, bo.textContent] = VIEW_LABELS[spec.name as ViewName];
    else {
      le.textContent = letterOf(scale(p.u, -1));
      ri.textContent = letterOf(p.u);
      to.textContent = spec.isSection ? "n" : letterOf(p.v);
      bo.textContent = spec.isSection ? "" : letterOf(scale(p.v, -1));
    }
    hookCanvas(spec);
  };
  if (def.kind === "ortho") {
    const px = Math.max(300, Math.min(460, Math.floor((window.innerWidth - 420) / 3) - 50));
    for (const name of VIEWS) {
      const e = viewElement(name, px);
      add({ name, canvas: e.canvas, px, plane: () => {
        const pl = orthoPlane(o, name, vs!.center);
        // through the cursor, centred on the field centre
        return { ...pl, center: add3(vs!.center, scale(pl.n, dot(sub(vs!.cursor, vs!.center), pl.n))) };
      } }, e.edges, e.root);
    }
  } else {
    const title = def.kind === "oblique" ? "flat view (depth slider moves it along the normal)" : "locked plane";
    const e = viewElement(title, big);
    add({ name: "main", canvas: e.canvas, px: big, plane: () => {
      const { u, v, n } = axes();
      const c = add3(projectOnPlane(vs!.center, l0ToPhys(info!, l.position0), n), scale(n, vs!.depth));
      return { center: c, u, v, n };
    } }, e.edges, e.root);
    if (def.kind === "oblique") {
      const sp = Math.round(big * 0.5);
      const s = viewElement("cross-section (click to set depth)", sp);
      add({ name: "section", canvas: s.canvas, px: sp, isSection: true, plane: () => {
        const { u, v, n } = axes();
        const c = projectOnPlane(vs!.center, l0ToPhys(info!, l.position0), n);
        return { center: c, u, v: n, n: scale(v, -1) };
      } }, s.edges, s.root);
    }
  }
}
const add3 = add;

function hookCanvas(spec: ViewSpec) {
  const c = spec.canvas;
  const at = (e: MouseEvent) => {
    const r = c.getBoundingClientRect();
    return [((e.clientX - r.left) * spec.px) / r.width - 0.5, ((e.clientY - r.top) * spec.px) / r.height - 0.5] as const;
  };
  c.addEventListener("click", (e) => {
    const s = lastSampling.get(c);
    if (!s || !vs) return;
    const [col, row] = at(e);
    const q = pixelToPhys(s, col, row);
    if (spec.isSection) {
      const def = lm().view;
      const { n } = axes();
      const c0 = projectOnPlane(vs.center, l0ToPhys(info!, lm().position0), n);
      const d = dot(sub(q, c0), n);
      const [a, b] = def.depth_range_um ?? [-300, 300];
      vs.depth = Math.round(Math.min(b, Math.max(a, d)));
      $<HTMLInputElement>("depth").value = String(vs.depth);
      $("depth-value").textContent = `${vs.depth} µm`;
      void refresh();
      return;
    }
    vs.cursor = q;
    draw();
  });
  c.addEventListener("dblclick", (e) => {
    const s = lastSampling.get(c);
    if (!s || !vs || spec.isSection) return;
    const [col, row] = at(e);
    vs.cursor = pixelToPhys(s, col, row);
    recenter();
  });
  c.addEventListener("wheel", (e) => {
    if (!vs || !info) return;
    const def = lm().view;
    e.preventDefault();
    const dir = e.deltaY > 0 ? -1 : 1;
    const fast = e.shiftKey ? 5 : 1;
    if (def.kind === "oblique") {
      const d = Number($<HTMLInputElement>("depth").value) + dir * 4 * fast;
      const [a, b] = def.depth_range_um ?? [-300, 300];
      vs.depth = Math.min(b, Math.max(a, d));
      $<HTMLInputElement>("depth").value = String(vs.depth);
      $("depth-value").textContent = `${vs.depth} µm`;
      void refresh();
      return;
    }
    if (def.kind === "plane") return; // locked
    const pl = spec.plane();
    const lv = levelVoxel(info, levelOf());
    const stepUm = Math.abs(pl.n[0]) * lv[0] + Math.abs(pl.n[1]) * lv[1] + Math.abs(pl.n[2]) * lv[2];
    vs.cursor = add(vs.cursor, scale(pl.n, dir * stepUm * fast));
    void refresh();
  }, { passive: false });
}

// ---- reading and drawing -----------------------------------------------------------------

function samplings(): Sampling[] {
  const slab = Math.max(0, Number($<HTMLInputElement>("slab").value) || 0);
  const interp = interpSel.value as Interp;
  return views.map((v) => ({ plane: v.plane(), widthUm: vs!.fov, px: v.px, slabUm: v.isSection ? 0 : slab, interp }));
}

function covers(b: Block | null, want: Box): boolean {
  if (!b || b.box.level !== want.level) return false;
  for (let a = 0; a < 3; a++) if (want.start[a] < b.box.start[a] || want.stop[a] > b.box.stop[a]) return false;
  return true;
}

/** A block read for part of a view (tiles of a flat or locked plane), or for all views (ortho). */
interface Tile {
  block: Block;
  view: number | null;
  roi?: Roi;
}
let tilesRead: Tile[] = [];

/** What to read: boxes with a margin (so small moves need no new read), and the tight boxes the views need now. */
interface PlanItem {
  read: Box;
  tight: Box;
  view: number | null;
  roi?: Roi;
}

const levelOf = () => tilesRead[0]?.block.box.level ?? 0;

function planRead(): PlanItem[] | null {
  const def = lm().view;
  const ss = samplings();
  const o = isValid(proto!.image.orientation) ? proto!.image.orientation : "RAS";
  const z0 = levelVoxel(info!, 0)[2];
  if (def.kind === "ortho") {
    // the whole field cube around the centre, so moving the cursor needs no read
    const cube = (f: number) => VIEWS.map((n) => ({ plane: orthoPlane(o, n, vs!.center), widthUm: vs!.fov * f, px: ss[0].px, slabUm: vs!.fov * f }));
    const read = chooseBlock(info!, cube(1.1), BLOCK_BUDGET);
    if (!read) return null;
    const b = samplingsBounds(cube(1.0));
    const tight = boxForBounds(info!, read.level, b.lo, b.hi, 0);
    return tight ? [{ read, tight, view: null }] : null;
  }
  // flat and locked planes: tiles, each a small box around its part of the plane
  // flat views: a thick margin so depth steps rarely need a new read (chunks are
  // decoded whole anyway); fewer, larger tiles keep the number of reads down
  const extra = def.kind === "oblique" ? 160 : 4 * z0;
  const n = Math.max(1, Math.ceil(vs!.fov / (def.kind === "oblique" ? 600 : 400)));
  const parts = ss.flatMap((s, view) => tiles(s, n).map((t) => ({ ...t, view })));
  const pxUm = vs!.fov / ss[0].px;
  let need = 0;
  for (let l = 0; l < info!.levels.length; l++) if (Math.min(...levelVoxel(info!, l).slice(0, 2)) <= pxUm * 1.01) need = l;
  const budget = def.kind === "oblique" ? OBLIQUE_BUDGET : BLOCK_BUDGET;
  for (let l = need; l < info!.levels.length; l++) {
    const items: PlanItem[] = [];
    let total = 0;
    for (const t of parts) {
      const g = samplingBounds({ ...t.sub, widthUm: t.sub.widthUm * 1.05, slabUm: t.sub.slabUm + extra });
      const r = boxForBounds(info!, l, g.lo, g.hi);
      const k = samplingBounds({ ...t.sub, slabUm: t.sub.slabUm + 2 * z0 });
      const tight = boxForBounds(info!, l, k.lo, k.hi, 0);
      if (!r || !tight) continue;
      total += boxVoxels(r);
      items.push({ read: r, tight, view: t.view, roi: t.roi });
    }
    if (total <= budget || l === info!.levels.length - 1) return items;
  }
  return null;
}

function samplingsBounds(ss: Sampling[]) {
  const lo: V3 = [Infinity, Infinity, Infinity];
  const hi: V3 = [-Infinity, -Infinity, -Infinity];
  for (const s of ss) {
    const b = samplingBounds(s);
    for (let k = 0; k < 3; k++) {
      lo[k] = Math.min(lo[k], b.lo[k]);
      hi[k] = Math.max(hi[k], b.hi[k]);
    }
  }
  return { lo, hi };
}

const covered = (it: PlanItem) => tilesRead.some((t) => covers(t.block, it.tight));

/** Reads new blocks when the views leave the current ones, then draws. */
async function refresh() {
  if (!vs || !info || !proto) return;
  const plan = planRead();
  if (!plan) return;
  if (!plan.every(covered)) {
    wantRead = true;
    if (!reading) reading = readLoop();
    await reading;
  }
  draw();
}

async function readLoop() {
  while (wantRead) {
    wantRead = false;
    const plan = planRead();
    if (!plan) break;
    const missing = plan.filter((it) => !covered(it));
    if (!missing.length) break;
    // keep the blocks still needed; read the rest, drawing as tiles arrive
    tilesRead = tilesRead.filter((t) => plan.some((it) => covers(t.block, it.tight)));
    const level = missing[0].read.level;
    const lv = levelVoxel(info!, level);
    const voxels = missing.reduce((n, it) => n + boxVoxels(it.read), 0);
    const what = `level ${level} (${lv.map((v) => v.toFixed(2)).join(" × ")} µm voxels), ${(voxels / 1e6).toFixed(1)} M voxels in ${missing.length} block${missing.length > 1 ? "s" : ""}`;
    const t0 = performance.now();
    try {
      for (const [i, it] of missing.entries()) {
        if (wantRead) break; // the view moved on: plan again
        $("lm-status").textContent = `reading ${what} (${i + 1}/${missing.length})…`;
        const vol = await call<Volume>({ type: "box", box: it.read, channel: proto!.image.channel });
        tilesRead.push({ block: { box: it.read, data: vol.data }, view: it.view, roi: it.roi });
        draw();
      }
      $("lm-status").textContent = `${what}, read in ${((performance.now() - t0) / 1000).toFixed(1)} s`;
    } catch (e) {
      $("lm-status").textContent = `Read failed: ${(e as Error).message}`;
    }
    draw();
  }
  reading = null;
}

function draw() {
  if (!vs || !info || !tilesRead.length) return;
  const smoothUm = Math.max(0, Number($<HTMLInputElement>("smooth").value) || 0);
  const hiPct = Number($<HTMLInputElement>("contrast").value);
  const ss = samplings();
  lastSampling = new Map();
  views.forEach((v, i) => {
    const s = ss[i];
    lastSampling.set(v.canvas, s);
    let img: Float32Array = new Float32Array(s.px * s.px).fill(NaN);
    for (const t of tilesRead) if (t.view === i && t.roi) sampleInto(info!, t.block, s, img, t.roi);
    for (const t of tilesRead) sampleInto(info!, t.block, s, img);
    lastImage.set(v.canvas, img);
    if (smoothUm > 0) img = blurNaN(img, s.px, s.px, smoothUm / (s.widthUm / s.px));
    const [lo, hi] = windowOf(img, 0.5, hiPct);
    const ctx = v.canvas.getContext("2d")!;
    const rgba = new Uint8ClampedArray(s.px * s.px * 4);
    const k = 255 / (hi - lo);
    for (let j = 0; j < img.length; j++) {
      const g = Number.isFinite(img[j]) ? Math.min(255, Math.max(0, (img[j] - lo) * k)) : 0;
      rgba[4 * j] = rgba[4 * j + 1] = rgba[4 * j + 2] = g;
      rgba[4 * j + 3] = 255;
    }
    ctx.putImageData(new ImageData(rgba, s.px, s.px), 0, 0);
    overlay(ctx, v, s);
  });
}

function overlay(ctx: CanvasRenderingContext2D, v: ViewSpec, s: Sampling) {
  const l = lm();
  const p = placement();
  const tol = Math.max(s.slabUm / 2, 1.5 * Math.max(...levelVoxel(info!, levelOf())));
  const mark = (q: V3, color: string, label: string, r = 6) => {
    const { col, row, depth } = physToPixel(s, q);
    if (v.isSection) {
      // show every mark on the section at its in-plane position
    } else if (Math.abs(depth) > tol * 6) return;
    const near = v.isSection || Math.abs(depth) <= tol;
    ctx.globalAlpha = near ? 1 : 0.45;
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(col + 0.5, row + 0.5, r, 0, 2 * Math.PI);
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.font = "12px system-ui";
    ctx.fillText(label, col + r + 3, row - r);
    ctx.globalAlpha = 1;
  };
  if (editing) {
    // the landmark's position in the protocol
    mark(l0ToPhys(info!, l.position0), "#ff5050", l.id, 7);
  } else {
    // placed clicks
    for (const c of p.clicks) if (c.position0) mark(l0ToPhys(info!, c.position0), "#ff5050", c.label === "point" ? "" : c.label);
    if ($<HTMLInputElement>("show-init").checked) mark(l0ToPhys(info!, l.position0), "#5aa0ff", "start", 9);
  }
  // cursor
  const cur = physToPixel(s, vs!.cursor);
  ctx.strokeStyle = "#4cd964";
  ctx.lineWidth = 1;
  ctx.beginPath();
  const g = 10;
  ctx.moveTo(cur.col + 0.5 - 2 * g, cur.row + 0.5);
  ctx.lineTo(cur.col + 0.5 - g / 2, cur.row + 0.5);
  ctx.moveTo(cur.col + 0.5 + g / 2, cur.row + 0.5);
  ctx.lineTo(cur.col + 0.5 + 2 * g, cur.row + 0.5);
  ctx.moveTo(cur.col + 0.5, cur.row + 0.5 - 2 * g);
  ctx.lineTo(cur.col + 0.5, cur.row + 0.5 - g / 2);
  ctx.moveTo(cur.col + 0.5, cur.row + 0.5 + g / 2);
  ctx.lineTo(cur.col + 0.5, cur.row + 0.5 + 2 * g);
  ctx.stroke();
  if (v.isSection) {
    // current depth and slab of the flat view
    const { n } = axes();
    const c0 = projectOnPlane(vs!.center, l0ToPhys(info!, l.position0), n);
    const y = physToPixel(s, add(c0, scale(n, vs!.depth))).row + 0.5;
    const slabPx = (Number($<HTMLInputElement>("slab").value) || 0) * (s.px / s.widthUm);
    ctx.fillStyle = "rgba(90,160,255,0.18)";
    ctx.fillRect(0, y - slabPx / 2, s.px, slabPx);
    ctx.strokeStyle = "#5aa0ff";
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(s.px, y);
    ctx.stroke();
  }
  if (l.group === "probe" && !v.isSection) {
    // vertical guide through the probe centre
    const c = physToPixel(s, vs!.center);
    ctx.setLineDash([4, 6]);
    ctx.strokeStyle = "rgba(255,255,255,0.35)";
    ctx.beginPath();
    ctx.moveTo(c.col + 0.5, 0);
    ctx.lineTo(c.col + 0.5, s.px);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  // scale bar
  const bar = s.widthUm > 2500 ? 500 : s.widthUm > 1000 ? 200 : 100;
  const w = (bar * s.px) / s.widthUm;
  ctx.fillStyle = "#fff";
  ctx.fillRect(10, s.px - 14, w, 3);
  ctx.font = "11px system-ui";
  ctx.fillText(`${bar} µm`, 10, s.px - 18);
}


// ---- editing a template protocol -----------------------------------------------------------

function setEditing() {
  document.body.classList.toggle("editing", editing);
  $("edit-side").hidden = !editing;
  $("lm-edit").hidden = !editing;
  $("placements-hint").hidden = editing;
  $("place").textContent = editing ? "Move here" : "Place here";
  $("place").title = editing ? "Space: move the landmark to the cursor" : "Space";
  if (editing) updateChanges();
}

const dl = () => draft!.landmarks[current];
const parentById = () => new Map(loaded!.landmarks.map((l) => [l.id, l]));

/** Landmarks that differ from the parent (positions, fields or view), or are new. */
function editedIndices(): Set<number> {
  const out = new Set<number>();
  if (!draft || !loaded) return out;
  const byId = parentById();
  const key = (l: Landmark) => JSON.stringify({ ...l, reference_png: undefined, position0: undefined, _from: undefined, aliases: undefined });
  draft.landmarks.forEach((l, i) => {
    const p = l._from ? byId.get(l._from) : undefined;
    if (!p || key(p) !== key(l)) out.add(i);
  });
  return out;
}

function updateChanges() {
  if (!draft || !loaded) return;
  const { edits } = finalize(loaded, loadedSha, draft, { id: loaded.protocol, author: "" });
  $("ed-changes").textContent = edits.length
    ? `Changes from ${loaded.protocol} revision ${loaded.revision ?? 1}:\n` + edits.map((e) => `· ${e}`).join("\n")
    : `No changes from ${loaded.protocol} revision ${loaded.revision ?? 1} yet.`;
}

/** Positions and views in this image again, after the draft changed. */
function rebuild() {
  proto = placeTemplate(draft!, alignment!, proto!.image.channel);
  refreshGroups();
}

const PRESETS: Record<string, { u: V3; v: V3; normal: V3 }> = {
  // right and up of the page's views, in template RAS; normal u x v
  coronal: { u: [1, 0, 0], v: [0, 0, 1], normal: [0, -1, 0] },
  sagittal: { u: [0, 1, 0], v: [0, 0, 1], normal: [1, 0, 0] },
  axial: { u: [1, 0, 0], v: [0, 1, 0], normal: [0, 0, 1] },
};
const close3 = (a?: number[], b?: number[]) => !!a && !!b && a.every((x, i) => Math.abs(x - b[i]) < 1e-3);

function viewValue(v: ViewDef): string {
  if (v.kind === "ortho") return "ortho";
  for (const [name, p] of Object.entries(PRESETS)) if (close3(v.u, p.u) && close3(v.v, p.v)) return `${v.kind}:${name}`;
  return "keep";
}

function fillEditor() {
  const l = dl();
  $<HTMLInputElement>("ed-lm-id").value = l.id;
  $<HTMLInputElement>("ed-lm-name").value = l.name;
  $<HTMLInputElement>("ed-lm-group").value = l.group;
  $<HTMLSelectElement>("ed-lm-hemi").value = l.hemi ?? "";
  $<HTMLInputElement>("ed-lm-clicks").value = l.clicks.join(", ");
  $<HTMLTextAreaElement>("ed-lm-def").value = l.definition;
  const sel = $<HTMLSelectElement>("ed-lm-view");
  const opts: [string, string][] = [["ortho", "3 views (free 3D)"]];
  for (const k of ["plane", "oblique"] as const)
    for (const n of Object.keys(PRESETS)) opts.push([`${k}:${n}`, `${k === "plane" ? "locked plane" : "flat view"}: ${n}`]);
  const cur = viewValue(l.view);
  if (cur === "keep") opts.push(["keep", describeView(l.view)]);
  if (l.view.kind === "oblique") {
    opts.push(["plane:shown", "locked plane: as shown now (with tilt and depth)"]);
    opts.push(["oblique:shown", "flat view: as shown now (with tilt)"]);
  }
  sel.replaceChildren(...opts.map(([v, t]) => new Option(t, v)));
  sel.value = cur;
  $<HTMLButtonElement>("ed-delete").disabled = draft!.landmarks.length < 2;
}

function edited(reopen = false) {
  const keepView = vs;
  rebuild();
  save();
  if (reopen) openLandmark(current);
  else {
    vs = keepView;
    $("lm-title").textContent = `${lm().id} · ${lm().name}`;
    $("lm-group").textContent = lm().group;
    $("lm-def").textContent = lm().definition;
    draw();
  }
}

const ID_OK = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
$("ed-lm-id").addEventListener("change", () => {
  const inp = $<HTMLInputElement>("ed-lm-id");
  const id = inp.value.trim();
  if (id === dl().id) return;
  if (!ID_OK.test(id) || draft!.landmarks.some((l) => l.id === id)) {
    alert(!ID_OK.test(id) ? "Ids are letters, digits, '_', '-' or '.', starting with a letter or digit." : `There is already a landmark ${id}.`);
    inp.value = dl().id;
    return;
  }
  dl().id = id;
  edited();
});
const field = (id: string, set: (l: DraftLandmark, v: string) => void, ev = "input") =>
  $(id).addEventListener(ev, () => {
    if (!editing || !draft) return;
    set(dl(), ($(id) as HTMLInputElement).value);
    edited();
  });
field("ed-lm-name", (l, v) => (l.name = v));
field("ed-lm-group", (l, v) => (l.group = v.trim() || "point3d"), "change");
field("ed-lm-hemi", (l, v) => (v ? (l.hemi = v) : delete l.hemi), "change");
field("ed-lm-def", (l, v) => (l.definition = v));
$("ed-lm-clicks").addEventListener("change", () => {
  const c = $<HTMLInputElement>("ed-lm-clicks").value.split(",").map((s) => s.trim()).filter(Boolean);
  dl().clicks = c.length ? [...new Set(c)] : ["point"];
  edited(true);
});
$("ed-lm-view").addEventListener("change", () => {
  const val = $<HTMLSelectElement>("ed-lm-view").value;
  const l = dl();
  const old = l.view;
  if (val === "keep") return;
  if (val === "ortho") l.view = { kind: "ortho" };
  else {
    const [kind, name] = val.split(":") as ["plane" | "oblique", string];
    let vec: { u: V3; v: V3; normal: V3 };
    let at: V3 | null = null;
    if (name === "shown") {
      // the plane on the screen now: tilt included, through the cursor
      const a = axes();
      vec = { u: physVecToTpl(alignment!, a.u), v: physVecToTpl(alignment!, a.v), normal: physVecToTpl(alignment!, a.n) };
      vec = { u: roundV(vec.u), v: roundV(vec.v), normal: roundV(vec.normal) };
      at = vs!.cursor;
    } else vec = PRESETS[name];
    l.view = {
      kind, ...vec,
      ...(kind === "plane" ? { locked: true } : {}),
      slab_um: old.slab_um ?? 8,
      ...(old.smooth_um ? { smooth_um: old.smooth_um } : {}),
      ...(old.depth_range_um ? { depth_range_um: old.depth_range_um } : {}),
    };
    if (at) l.template_mm = tplOfIdx0(physToL0(info!, at));
  }
  edited(true);
});
const roundV = (v: V3): V3 => v.map((x) => Math.round(x * 1e4) / 1e4) as V3;
const tplOfIdx0 = (p0: V3): V3 => roundMm(apply(inv(alignment!.tpl2idx0 as M4), p0));

async function moveLandmark(pos0: V3) {
  dl().template_mm = tplOfIdx0(pos0);
  edited();
  await redrawThumb(current);
}

$("ed-delete").addEventListener("click", () => {
  if (!draft || draft.landmarks.length < 2 || !confirm(`Remove ${dl().id} from the protocol?`)) return;
  draft.landmarks.splice(current, 1);
  current = Math.min(current, draft.landmarks.length - 1);
  edited(true);
});
const moveInList = (d: number) => {
  const j = current + d;
  if (!draft || j < 0 || j >= draft.landmarks.length) return;
  const ls = draft.landmarks;
  [ls[current], ls[j]] = [ls[j], ls[current]];
  current = j;
  edited(true);
};
$("ed-up").addEventListener("click", () => moveInList(-1));
$("ed-down").addEventListener("click", () => moveInList(1));
$("ed-add").addEventListener("click", guarded("Adding the landmark", async () => {
  if (!draft || !vs) return;
  let n = draft.landmarks.length + 1;
  while (draft.landmarks.some((l) => l.id === `L${n}`)) n++;
  const base = dl();
  const l: DraftLandmark = {
    id: `L${n}`, name: "new landmark", group: base.group, definition: "",
    template_mm: tplOfIdx0(physToL0(info!, vs.cursor)), position0: [0, 0, 0], view: { kind: "ortho" }, clicks: ["point"],
  };
  draft.landmarks.splice(current + 1, 0, l);
  current += 1;
  $<HTMLSelectElement>("group-filter").value = "";
  edited(true);
  await redrawThumb(current);
  $<HTMLInputElement>("ed-lm-id").select();
}));

/** Display window of the whole template (1-99.5 % of the voxels inside), as the Python thumbnails. */
async function templateWindow(): Promise<[number, number]> {
  if (tplWindow) return tplWindow;
  const level = info!.levels.length - 1;
  const [nz, ny, nx] = info!.levels[level].shape;
  const vol = await call<Volume>({ type: "box", box: { level, start: [0, 0, 0], stop: [nz, ny, nx] }, channel: proto!.image.channel });
  const d = Float32Array.from(vol.data, (v) => (v > 0 ? v : NaN));
  tplWindow = windowOf(d, 1, 99.5);
  return tplWindow;
}

const THUMB_PX = 110;
const THUMB_UM = 2000;

/** Coronal, sagittal and axial 2 mm crops of the template around a landmark, as the protocols' reference_png. */
async function thumbnail(i: number): Promise<string> {
  const l = proto!.landmarks[i];
  const o = orientationNow();
  const c = l0ToPhys(info!, l.position0);
  const [lo, hi] = await templateWindow();
  const ss: Sampling[] = VIEWS.map((n) => ({ plane: orthoPlane(o, n, c), widthUm: THUMB_UM, px: THUMB_PX, slabUm: 0 }));
  const box = chooseBlock(info!, ss, 16e6);
  if (!box) throw new Error("landmark outside the image");
  const vol = await call<Volume>({ type: "box", box, channel: proto!.image.channel });
  const block: Block = { box, data: vol.data };
  const cv = document.createElement("canvas");
  cv.width = 3 * THUMB_PX;
  cv.height = THUMB_PX;
  const ctx = cv.getContext("2d")!;
  ss.forEach((s, k) => {
    const img = new Float32Array(THUMB_PX * THUMB_PX).fill(NaN);
    sampleInto(info!, block, s, img);
    const rgba = new Uint8ClampedArray(THUMB_PX * THUMB_PX * 4);
    for (let j = 0; j < img.length; j++) {
      const g = Number.isFinite(img[j]) ? Math.min(255, Math.max(0, ((img[j] - lo) * 255) / (hi - lo))) : 0;
      rgba[4 * j] = rgba[4 * j + 1] = rgba[4 * j + 2] = g;
      rgba[4 * j + 3] = 255;
    }
    ctx.putImageData(new ImageData(rgba, THUMB_PX, THUMB_PX), k * THUMB_PX, 0);
    const x0 = k * THUMB_PX;
    const h = THUMB_PX / 2;
    ctx.strokeStyle = "lime";
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(x0 + h - 5, h);
    ctx.lineTo(x0 + h + 5, h);
    ctx.moveTo(x0 + h, h - 5);
    ctx.lineTo(x0 + h, h + 5);
    ctx.stroke();
    ctx.font = "bold 8px system-ui";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = "#5aa0ff";
    const [le, ri, to, bo] = VIEW_LABELS[VIEWS[k]];
    ctx.fillText(le, x0 + 4, h);
    ctx.fillText(ri, x0 + THUMB_PX - 4, h);
    ctx.fillText(to, x0 + h, 5);
    ctx.fillText(bo, x0 + h, THUMB_PX - 5);
    ctx.fillStyle = "yellow";
    ctx.textAlign = "left";
    ctx.font = "8px system-ui";
    ctx.fillText(["cor", "sag", "ax"][k], x0 + 2, 6);
  });
  return cv.toDataURL("image/png");
}

async function redrawThumb(i: number) {
  try {
    const png = await thumbnail(i);
    draft!.landmarks[i].reference_png = png;
    proto!.landmarks[i].reference_png = png;
    if (i === current) {
      $("lm-ref-fig").hidden = false;
      $<HTMLImageElement>("lm-ref").src = png;
    }
    save();
  } catch (e) {
    $("lm-status").textContent = `Thumbnail of ${proto!.landmarks[i].id} failed: ${(e as Error).message}`;
  }
}
$("ed-thumb").addEventListener("click", () => void redrawThumb(current));
$("ed-thumbs").addEventListener("click", guarded("Drawing the thumbnails", async () => {
  if (!draft) return;
  for (let i = 0; i < draft.landmarks.length; i++) {
    $("lm-status").textContent = `Drawing thumbnails: ${i + 1} of ${draft.landmarks.length}…`;
    await redrawThumb(i);
  }
  $("lm-status").textContent = `Drew ${draft.landmarks.length} thumbnails from ${sourceName}.`;
}));

$("ed-save").addEventListener("click", guarded("Saving the protocol", async () => {
  if (!draft || !loaded || !session) return;
  const id = $<HTMLInputElement>("ed-id").value.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id)) return alert("The protocol id is letters, digits, '_', '-' or '.'.");
  const missing = draft.landmarks.filter((l) => !l.reference_png).length;
  if (missing && !confirm(`${missing} landmarks have no thumbnail (Redraw all thumbnails draws them). Save anyway?`)) return;
  if (!templateSha) {
    $("lm-status").textContent = `Checksum of ${sourceName}…`;
    templateSha = await call<string>({ type: "sha256" }).catch(() => undefined);
  }
  const note = $<HTMLTextAreaElement>("ed-note").value.trim();
  const { protocol, edits } = finalize(loaded, loadedSha, draft, {
    id, author: session.rater, note: note || undefined, templateImage: sourceName, templateSha256: templateSha,
  });
  if (!edits.length && id === loaded.protocol && !confirm("No changes from the loaded protocol. Save a new revision anyway?")) return;
  const text = JSON.stringify(protocol);
  const name = protocolFileName(protocol);
  download(name, text, "application/json");
  // the template points for 3D Slicer, as the Python importer writes them
  const pts = protocol.landmarks.map((l) => ({ label: l.id, ras: l.template_mm as [number, number, number] }));
  setTimeout(() => download(name.replace(/\.json$/, ".mrk.json"), markupsJson(pts), "application/json"), 300);
  setTimeout(() => download(name.replace(/\.json$/, ".fcsv"), fcsvText(pts), "text/plain"), 600);
  // further edits start from the revision just saved
  localStorage.removeItem(draftKey());
  loaded = parseProtocol(text);
  loadedText = text;
  loadedSha = await sha256Hex(text);
  loadedName = name;
  draft = makeDraft(loaded);
  rebuild();
  $("protocol-label").textContent = `${loadedName} (${loaded.landmarks.length} landmarks, revision ${loaded.revision})`;
  $<HTMLTextAreaElement>("ed-note").value = "";
  save();
  openLandmark(Math.min(current, proto!.landmarks.length - 1));
  $("lm-status").textContent = `Saved ${name}, revision ${protocol.revision} (${edits.length} change${edits.length === 1 ? "" : "s"}), with .mrk.json and .fcsv of the template points.`;
}));

// ---- placements from 3D Slicer -----------------------------------------------------------

$("import-slicer").addEventListener("change", guarded("Importing the placements", async (e: Event) => {
  const input = e.target as HTMLInputElement;
  const fs = [...(input.files ?? [])];
  input.value = "";
  if (!fs.length || !session || !proto || !info || editing) return;
  try {
    const ref = fs.find((f) => /\.nii(\.gz)?$/i.test(f.name));
    const mk = fs.filter((f) => f !== ref);
    if (!mk.length) throw new Error("choose the markups files (.mrk.json or .fcsv) too");
    let toIdx0: (ras: V3) => V3;
    let how: string;
    if (ref) {
      const h = parseHeader(await gunzip(await ref.arrayBuffer()));
      const [n0z, n0y, n0x] = info.levels[0].shape;
      const f = refFactor([n0x, n0y, n0z], [h.dims[0], h.dims[1], h.dims[2]]);
      toIdx0 = (ras) => refWorldToIdx0(h.affine as M4, f, ras);
      how = `through ${ref.name} (level-0 voxels binned ${f.join(" × ")})`;
    } else if (info.affine) {
      toIdx0 = (ras) => apply(inv(info!.affine as M4), ras);
      how = `in the world frame of ${sourceName}`;
    } else {
      throw new Error("choose the NIfTI the markups were placed on (e.g. SPIMquant's level-5 image) together with the markups files");
    }
    const pts = (await Promise.all(mk.map(async (f) => parseMarkups(await f.text(), f.name)))).flat();
    const r = markupsToPlacements(pts, proto, toIdx0);
    const ids = Object.keys(r.placements);
    if (!ids.length) throw new Error(`no point matched a landmark of ${proto.protocol} (names: ${r.unmatched.slice(0, 8).join(", ")})`);
    const shape = info.levels[0].shape;
    const outside = ids.filter((id) => r.placements[id].clicks.some((c) => c.position0 && c.position0.some((v, a) => v < -0.5 || v > shape[2 - a] - 0.5)));
    const replace = ids.filter((id) => (session!.placements[id]?.status ?? "todo") !== "todo");
    if (replace.length && !confirm(`Replace the placements of ${replace.length} landmarks with the imported ones?`)) return;
    Object.assign(session.placements, r.placements);
    save();
    openLandmark(current);
    $("session-info").textContent +=
      ` Imported ${r.matched} points (${ids.length} landmarks) ${how}.` +
      (r.unmatched.length ? ` Not in the protocol: ${r.unmatched.join(", ")}.` : "") +
      (outside.length ? ` Outside the image (wrong reference?): ${outside.join(", ")}.` : "");
  } catch (err) {
    alert(`Import failed: ${(err as Error).message}`);
  }
}));

window.addEventListener("beforeunload", () => save());
