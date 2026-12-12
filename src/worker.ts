/// <reference lib="webworker" />
/**
 * Reads image files off the main thread, and computes the projections, so the
 * page stays responsive. Sends progress while reading.
 *
 * Sources:
 * - an Imaris .ims File, mounted with WORKERFS so HDF5 reads only the chunks it needs
 * - an .ozx (zipped OME-Zarr) File, read with byte ranges
 * - an OME-Zarr folder, whose files the main thread reads on request (folder
 *   handles from drag and drop cannot be passed to a worker in every browser)
 */
import h5wasm from "h5wasm";
import ZipFileStore from "@zarrita/storage/zip";
import type { AsyncReadable } from "@zarrita/storage";
import { Helper, type HelperAddress } from "./helper/helper";
import { ImsReader } from "./readers/ims";
import { OmeZarrReader } from "./readers/omezarr";
import { NiftiReader } from "./readers/nifti";
import { overviewToLevel0, type Box, type ImageReader, type ReadPlan, type Volume } from "./readers/types";
import { arrayMips, autoWindow, type Mips } from "./views";
import { analyseChannel, chooseSites, readZoom, type ChannelAnalysis, type ChannelMetrics, type Site, type Zoom } from "./analysis/channel";
import { logCorrelation } from "./analysis/metrics";
import { measurePsf, measureSides, psfCost, psfPoints, sidePoints, type PsfResult, type SidesResult } from "./analysis/run";
import type { Shape } from "./analysis/mask";
import { registerAffine, type Dof, type Grid, type M4, type RegResult } from "./registration/affine";
import { loadNifti } from "./registration/nifti";
import {
  blockStats,
  dogScale,
  readDogPatch,
  readStatBlocks,
  statBlockCentres,
  type DogOptions,
  type DogPatch,
  type DogPatchState,
  type DogScale,
  type DogStats,
  type KUnits,
} from "./analysis/segtune";

export type { RegResult };

/** templates loaded for registration, by URL */
const templates = new Map<string, Grid>();
async function templateGrid(url: string): Promise<Grid> {
  let g = templates.get(url);
  if (!g) {
    const n = await loadNifti(url);
    g = { dims: n.dims, data: n.data, vox2world: n.affine };
    templates.set(url, g);
  }
  return g;
}

export type Source =
  | { kind: "file"; file: File }
  | { kind: "folder"; name: string }
  /** a path on the computer of a local spimprep helper, read through its /files */
  | { kind: "helper"; address: HelperAddress; path: string; name: string };

export type Request =
  | { id: number; type: "open"; source: Source }
  | { id: number; type: "read"; plan: ReadPlan; channel: number }
  | { id: number; type: "correlations" }
  | { id: number; type: "sites"; channel: number; bright: number; dim: number }
  | { id: number; type: "zoom"; level0: Shape; channel: number }
  | { id: number; type: "psf-plan"; channel: number; points: number; sides: 1 | 2 | null }
  | { id: number; type: "psf"; channel: number; points: number; sides: 1 | 2 | null }
  | { id: number; type: "box"; box: Box; channel: number }
  | { id: number; type: "register"; grid: Grid; template: { anat: string; mask: string; head?: boolean }; init?: M4; dof?: Dof }
  | { id: number; type: "dog-patch"; level0: Shape; channel: number; options: DogOptions }
  | { id: number; type: "dog-scale"; s: number; kUnits: KUnits; blocks: number }
  | { id: number; type: "dog-blocks"; channel: number; blocks: number }
  | { id: number; type: "sha256" }
  | { id: number; type: "cancel" };

export interface PsfPlan {
  /** level-0 voxels of the points, and the side of each (null without sides) */
  level0: Shape[];
  side: ("low" | "high" | null)[];
  /** with sides: the array axis and where the halves meet, level-0 voxels */
  split: { axis: 1 | 2; level0: number } | null;
  bytes: number;
}

/** Messages from the worker, besides replies to requests. */
export type Notice =
  | { type: "progress"; id: number; fraction: number; step?: string }
  | { type: "fetch"; key: string; fetchId: number };

/** Reply of the main thread to a fetch notice. */
export type FetchReply = { type: "fetched"; fetchId: number; bytes: ArrayBuffer | null };

export interface ReadResult {
  volume: Volume;
  mips: Mips;
  window: [number, number];
  mipWindows: [[number, number], [number, number], [number, number]];
  metrics: ChannelMetrics;
  ms: number;
}

export type { ChannelMetrics, DogPatch, DogScale, PsfResult, SidesResult, Site, Zoom };

let reader: (ImageReader & { close(): void }) | null = null;
let plan: ReadPlan | null = null;
let analyses: ChannelAnalysis[] = [];
let cancelled = false;
let mountCount = 0;

// ---- DoG tuning: the patch, and the blocks for k units (read once, stats per s) ----
let dogPatch: { state: DogPatchState; channel: number } | null = null;
let dogBlocks: { key: string; blocks: DogPatchState[] } | null = null;
const dogStats = new Map<string, DogStats>();
const blocksKey = (channel: number, o: DogOptions, n: number) =>
  JSON.stringify([channel, o.level, o.ratio, Math.max(...o.s), o.normalize, n]);

// ---- folder store: files read by the main thread ----------------------------

let nextFetch = 0;
const fetches = new Map<number, (bytes: ArrayBuffer | null) => void>();

const folderStore: AsyncReadable = {
  async get(key: string): Promise<Uint8Array | undefined> {
    const fetchId = nextFetch++;
    const bytes = await new Promise<ArrayBuffer | null>((resolve) => {
      fetches.set(fetchId, resolve);
      self.postMessage({ type: "fetch", key: key.replace(/^\/+/, ""), fetchId } satisfies Notice);
    });
    return bytes ? new Uint8Array(bytes) : undefined;
  },
};

// ---- zip ---------------------------------------------------------------------

/** Paths relative to the image root, also when the zip holds a folder named after the image. */
function rootEntries<T>(entries: Record<string, T>): Record<string, T> {
  const markers = ["zarr.json", ".zattrs", ".zgroup"];
  if (markers.some((m) => m in entries)) return entries;
  const root = Object.keys(entries)
    .filter((k) => markers.some((m) => k.endsWith("/" + m)))
    .sort((a, b) => a.length - b.length)[0];
  if (!root) return entries;
  const prefix = root.slice(0, root.lastIndexOf("/") + 1);
  return Object.fromEntries(
    Object.entries(entries)
      .filter(([k]) => k.startsWith(prefix))
      .map(([k, v]) => [k.slice(prefix.length), v]),
  );
}

// ---- requests ----------------------------------------------------------------

/** the file open, for its checksum */
let openFile: File | null = null;

async function open(source: Source) {
  openFile = source.kind === "file" ? source.file : null;
  reader?.close();
  reader = null;
  analyses = [];
  dogPatch = null;
  dogBlocks = null;
  dogStats.clear();
  if (source.kind === "folder") {
    reader = await OmeZarrReader.open(folderStore, source.name);
    return reader.info;
  }
  if (source.kind === "helper") {
    reader = await openFromHelper(source.address, source.path, source.name);
    return reader.info;
  }
  const { file } = source;
  const name = file.name.toLowerCase();
  if (name.endsWith(".ims")) {
    const { FS } = await h5wasm.ready;
    const dir = `/work${mountCount++}`;
    FS!.mkdir(dir);
    FS!.mount((FS as any).filesystems.WORKERFS, { files: [file] }, dir);
    reader = new ImsReader(new h5wasm.File(`${dir}/${file.name}`, "r"), file.name);
  } else if (name.endsWith(".ozx") || name.endsWith(".zip")) {
    reader = await OmeZarrReader.open(ZipFileStore.fromBlob(file, { transformEntries: rootEntries }), file.name);
  } else if (name.endsWith(".nii") || name.endsWith(".nii.gz")) {
    reader = await NiftiReader.fromFile(file);
  } else {
    throw new Error(`Cannot read ${file.name}: drop an Imaris .ims file, an OME-Zarr folder, an .ozx file or a NIfTI (.nii, .nii.gz)`);
  }
  return reader.info;
}

/** An image on the helper's computer: OME-Zarr folder, .ozx or NIfTI (not .ims: HDF5 needs a File). */
async function openFromHelper(address: HelperAddress, path: string, name: string): Promise<ImageReader & { close(): void }> {
  const helper = new Helper(address);
  const low = path.toLowerCase().replace(/[\\/]+$/, "");
  if (low.endsWith(".ims")) throw new Error("Imaris files can't be opened through the helper yet: drop the .ims file instead");
  if (low.endsWith(".ozx") || low.endsWith(".zip"))
    return OmeZarrReader.open(ZipFileStore.fromUrl(helper.fileUrl(path), { overrides: { headers: helper.headers }, transformEntries: rootEntries }), name);
  if (low.endsWith(".nii") || low.endsWith(".nii.gz")) {
    const buf = await helper.whole(path);
    if (!buf) throw new Error(`no such file: ${path}`);
    return NiftiReader.fromFile(new File([buf], name));
  }
  return OmeZarrReader.open(helper.store(path), name);
}

async function read(id: number, readPlan: ReadPlan, channel: number): Promise<ReadResult> {
  if (!reader) throw new Error("No image open");
  plan = readPlan;
  const t0 = performance.now();
  const volume = await reader.read(readPlan, channel, (fraction) =>
    self.postMessage({ type: "progress", id, fraction } satisfies Notice),
  );
  const mips = arrayMips(volume);
  const analysis = analyseChannel(volume, readPlan);
  // a small image is analysed at full size, sharing its data with the result,
  // whose buffer goes to the page: keep a copy here
  if (analysis.volume.data === volume.data) analysis.volume = { ...analysis.volume, data: volume.data.slice() };
  analyses[channel] = analysis;
  return {
    volume,
    mips,
    metrics: analysis.metrics,
    window: autoWindow(volume.data),
    mipWindows: mips.map((m) => autoWindow(m)) as ReadResult["mipWindows"],
    ms: performance.now() - t0,
  };
}

self.onmessage = async (e: MessageEvent<Request | FetchReply>) => {
  const msg = e.data;
  if (msg.type === "fetched") {
    fetches.get(msg.fetchId)?.(msg.bytes);
    fetches.delete(msg.fetchId);
    return;
  }
  if (msg.type === "cancel") {
    cancelled = true;
    return;
  }
  try {
    const reply = (result: unknown, transfer: Transferable[] = []) => self.postMessage({ id: msg.id, result }, { transfer });
    const need = () => {
      if (!reader || !plan) throw new Error("No image open");
      return reader;
    };
    if (msg.type === "open") {
      reply({ info: await open(msg.source) });
    } else if (msg.type === "read") {
      const result = await read(msg.id, msg.plan, msg.channel);
      reply(result, [result.volume.data.buffer, ...result.mips.map((m) => m.buffer)] as ArrayBuffer[]);
    } else if (msg.type === "correlations") {
      // between channels, in the tissue of the first
      const n = analyses.length;
      const m = Array.from({ length: n }, (_, i) =>
        Array.from({ length: n }, (_, j) =>
          i === j ? 1 : logCorrelation(analyses[i].volume.data, analyses[j].volume.data, analyses[0].mask),
        ),
      );
      reply(m);
    } else if (msg.type === "sha256") {
      // of the file as stored (as sha256sum gives), e.g. to record the template a protocol was made on
      if (!openFile) throw new Error("No single file open");
      const h = await crypto.subtle.digest("SHA-256", await openFile.arrayBuffer());
      reply([...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join(""));
    } else if (msg.type === "box") {
      // a block at one level, for the landmark page (needs no overview)
      if (!reader) throw new Error("No image open");
      const vol = await reader.readBox(msg.box, msg.channel);
      reply(vol, [vol.data.buffer as ArrayBuffer]);
    } else if (msg.type === "register") {
      const progress = (fraction: number, step: string) => self.postMessage({ type: "progress", id: msg.id, fraction, step } satisfies Notice);
      progress(0, "Loading the template");
      const tpl = await templateGrid(msg.template.anat);
      const mask = await templateGrid(msg.template.mask);
      const log: string[] = [];
      const res = registerAffine(tpl, mask, msg.grid, { init: msg.init, dof: msg.dof, head: msg.template.head, log: (m) => log.push(m), progress });
      reply({ ...res, log });
    } else if (msg.type === "sites") {
      reply(chooseSites(analyses[msg.channel], need(), msg.bright, msg.dim));
    } else if (msg.type === "zoom") {
      const zoom = await readZoom(need(), msg.level0, msg.channel);
      reply(zoom, [zoom.volume.data.buffer as ArrayBuffer]);
    } else if (msg.type === "psf-plan") {
      const a = analyses[msg.channel];
      const r = need();
      const l0 = (p: Shape) => overviewToLevel0(r.info, a.plan, p);
      let plan: PsfPlan;
      if (msg.sides) {
        const pts = sidePoints(a.mask, a.plan, msg.sides, msg.points);
        const at: Shape = [0, 0, 0];
        at[msg.sides] = pts.split;
        plan = {
          level0: [...pts.low, ...pts.high].map(l0),
          side: [...pts.low.map(() => "low" as const), ...pts.high.map(() => "high" as const)],
          split: { axis: msg.sides, level0: l0(at)[msg.sides] },
          bytes: psfCost(r, a.plan, [...pts.low, ...pts.high]),
        };
      } else {
        const points = psfPoints(a.mask, a.plan, msg.points);
        plan = { level0: points.map(l0), side: points.map(() => null), split: null, bytes: psfCost(r, a.plan, points) };
      }
      reply(plan);
    } else if (msg.type === "dog-patch") {
      const a = analyses[msg.channel];
      const state = await readDogPatch(need(), { plan: a.plan, mask: a.mask }, msg.level0, msg.channel, msg.options);
      dogPatch = { state, channel: msg.channel };
      // a copy for the page; the worker keeps its own for the scales
      const view: DogPatch = { ...state.view, image: state.view.image.slice(), tissue: state.view.tissue.slice() };
      reply(view, [view.image.buffer, view.tissue.buffer] as ArrayBuffer[]);
    } else if (msg.type === "dog-blocks") {
      // where the blocks for k units are (for the views), without reading them
      const a = analyses[msg.channel];
      reply(statBlockCentres(need(), { plan: a.plan, mask: a.mask }, msg.blocks));
    } else if (msg.type === "dog-scale") {
      if (!dogPatch) throw new Error("No patch read");
      const { state, channel } = dogPatch;
      const o = state.options;
      cancelled = false;
      const progress = (fraction: number) => self.postMessage({ type: "progress", id: msg.id, fraction } satisfies Notice);
      let stats: DogStats | null = null;
      if (msg.kUnits === "brain") {
        const key = blocksKey(channel, o, msg.blocks);
        const statKey = `${key}|${msg.s}`;
        stats = dogStats.get(statKey) ?? null;
        if (!stats) {
          if (dogBlocks?.key !== key) {
            const a = analyses[channel];
            dogBlocks = null;
            const blocks = await readStatBlocks(need(), { plan: a.plan, mask: a.mask }, channel, o, msg.blocks, (f) => progress(0.4 * f));
            dogBlocks = { key, blocks };
          }
          if (cancelled) throw new Error("Cancelled");
          stats = blockStats(dogBlocks.blocks, msg.s, o.ratio, (f) => progress(0.4 + 0.3 * f));
          dogStats.set(statKey, stats);
        }
      }
      if (cancelled) throw new Error("Cancelled");
      const scale = dogScale(state, msg.s, stats);
      progress(1);
      reply(scale, [scale.dog.buffer, ...(scale.pool ? [scale.pool.buffer] : [])] as ArrayBuffer[]);
    } else if (msg.type === "psf") {
      const a = analyses[msg.channel];
      cancelled = false;
      const progress = (fraction: number) => self.postMessage({ type: "progress", id: msg.id, fraction } satisfies Notice);
      if (msg.sides) {
        reply(await measureSides(need(), a.plan, a.mask, msg.sides, msg.points, msg.channel, progress, () => cancelled));
      } else {
        const points = psfPoints(a.mask, a.plan, msg.points);
        reply(await measurePsf(need(), a.plan, points, msg.channel, progress, () => cancelled));
      }
    }
  } catch (err) {
    self.postMessage({ id: msg.id, error: String((err as Error)?.message ?? err) });
  }
};
