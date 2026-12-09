/**
 * Trying DoG segmentation parameters on one full-resolution patch, as SPIMquant's
 * tune_dog report does on its sample of blocks, but on the raw image, with no
 * bias field correction. Runs in the worker (or in Node).
 *
 * k units are, as in dogthresh, the median and robust sd of the DoG sampled in
 * blocks spread through the tissue ("brain"), or of the patch alone ("patch";
 * too high where the patch is dense with objects, as the objects then make most
 * of the spread). The pool threshold is relative to the tissue median of the
 * patch, since without the bias field correction a bright region would
 * otherwise be a pool.
 *
 * Steps, so the page can show each s as it is done: readDogPatch reads the patch
 * with a margin; readStatBlocks reads the blocks for k units once; dogScale
 * segments the patch for one s.
 */
import { boxAround, boxCost, level0ToOverview, overviewToLevel0, type Box, type ImageReader, type ReadPlan } from "../readers/types";
import { erode, spreadCenters, type Shape } from "./mask";
import {
  DOG_DEFAULTS,
  blockMean,
  countComponents,
  dogResponse,
  nearIsotropicFactors,
  poolMaskFull,
  poolMaskLowres,
  robustStats,
  sampleWhere,
  sigmaVox,
} from "./dog";
import { ZOOM_BYTES } from "./channel";

export interface DogOptions {
  /** pyramid level the image is segmented at (SPIMquant --segmentation_level) */
  level: number;
  /** inner sigmas, um (the largest sets the margin read) */
  s: number[];
  /** outer / inner sigma */
  ratio: number;
  /** thresholds to tabulate, robust sd */
  k: number[];
  /** exclude pools as dogthresh does */
  pools: boolean;
  /** pool threshold, x tissue median */
  poolFactor: number;
  /** patch size, um, z, y, x */
  coreUm: Shape;
  /**
   * divide each block (patch or k-unit block, with its margin) by its tissue
   * median: a crude stand-in for the bias field correction (off by default)
   */
  normalize: boolean;
}

export const DEFAULT_DOG_OPTIONS: DogOptions = {
  level: 0,
  s: DOG_DEFAULTS.s,
  ratio: DOG_DEFAULTS.ratio,
  k: DOG_DEFAULTS.k,
  pools: true,
  poolFactor: DOG_DEFAULTS.poolFactor,
  coreUm: [160, 250, 250],
  normalize: false,
};

/**
 * Margin read around the patch, in sigmas of the outer Gaussian. dogthresh
 * overlaps blocks by 4 sigmas; beyond 3 the kernel holds 0.3% of its weight, and
 * the normalised blur renormalises what is cut off, so the patch differs by less.
 */
export const MARGIN_SIGMAS = 3;
/** DoG values sampled for the median and MAD (dogthresh samples 200 k per block). */
const STAT_SAMPLES = 500_000;

/** The overview's tissue mask for a channel (from the worker's analysis). */
export interface OverviewTissue {
  plan: ReadPlan;
  mask: Uint8Array;
}

/** What the page shows of a patch, before any s. */
export interface DogPatch {
  /** box read, at `box.level` */
  box: Box;
  /** averaging of the level (zarrnii downsample_near_isotropic), z, y, x */
  factors: Shape;
  /** voxel of the segmented grid, um, z, y, x */
  voxelSize: Shape;
  /** patch, grid voxels, z, y, x */
  shape: Shape;
  /** margin read on each side, grid voxels */
  margin: Shape;
  /** level-0 voxel asked for */
  level0: Shape;
  /** image of the patch, 0 outside tissue */
  image: Float32Array;
  /** tissue of the patch (overview tissue mask, and > 0) */
  tissue: Uint8Array;
  tissueFraction: number;
  /** median intensity of the tissue read (patch and margin), and the pool threshold */
  tissueMedian: number;
  poolThresh: number | null;
  /** a coarser level was used than asked for, because of chunk sizes */
  levelNote: string | null;
  readMs: number;
}

/** The patch with its margin, kept by the worker between scales. */
export interface DogPatchState {
  view: DogPatch;
  options: DogOptions;
  /** whole grid read (patch and margin) */
  gridShape: Shape;
  img: Float32Array;
  tissue: Uint8Array;
  /** low-resolution pools upsampled to the grid, or null if none */
  poolUp: Uint8Array | null;
  /** start of the patch in the grid */
  start: Shape;
}

export type KUnits = "brain" | "patch";

/** Median and robust sd of the DoG, for k units. */
export interface DogStats {
  median: number;
  sd: number;
  /** values sampled, and blocks they came from */
  samples: number;
  blocks: number;
}

export interface DogScale {
  s: number;
  ratio: number;
  /** the k units used: threshold = median + k sd */
  median: number;
  sd: number;
  kUnits: KUnits;
  /** k units from the patch alone, for comparison */
  patchStats: DogStats;
  /** k units from the blocks through the tissue, if asked for */
  brainStats: DogStats | null;
  /** DoG response of the patch, z, y, x */
  dog: Float32Array;
  /** pool exclusion in the patch, or null if none */
  pool: Uint8Array | null;
  /** tissue outside pools, mm3 */
  validMm3: number;
  /** per k of the options */
  k: number[];
  objectsPerMm3: number[];
  volumeFraction: number[];
  ms: number;
}

/** Grid voxel, margin and patch size for a level and options (no reading). */
export function dogGeometry(reader: ImageReader, opts: DogOptions, level: number) {
  const vs = reader.info.levels[level].voxelSize;
  const factors = nearIsotropicFactors(vs);
  const voxelSize = vs.map((v, a) => v * factors[a]) as Shape;
  const sMax = Math.max(...opts.s);
  const margin = sigmaVox(sMax * opts.ratio, voxelSize).map((s) => Math.ceil(MARGIN_SIGMAS * s)) as Shape;
  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.round(v)));
  const core = opts.coreUm.map((u, a) => clamp(u / voxelSize[a], 16, a === 0 ? 96 : 256)) as Shape;
  return { factors, voxelSize, margin, core };
}

/** The box to read at the finest level from `opts.level` whose chunks fit the zoom budget. */
export function dogBox(reader: ImageReader, level0: Shape, opts: DogOptions) {
  const info = reader.info;
  for (let level = Math.min(opts.level, info.levels.length - 1); level < info.levels.length; level++) {
    const g = dogGeometry(reader, opts, level);
    const size = g.core.map((c, a) => (c + 2 * g.margin[a]) * g.factors[a]) as Shape;
    const box = boxAround(info, level, level0, size);
    if (boxCost(reader, box) <= ZOOM_BYTES || level === info.levels.length - 1) return { box, ...g };
  }
  throw new Error("no level to read");
}

export async function readDogPatch(reader: ImageReader, tissueInfo: OverviewTissue, level0: Shape, channel: number, opts: DogOptions): Promise<DogPatchState> {
  const info = reader.info;
  const t0 = performance.now();
  const { box, factors, voxelSize, core } = dogBox(reader, level0, opts);
  const levelNote = box.level !== opts.level ? `read at level ${box.level}: the chunks of level ${opts.level} are too large` : null;
  const raw = await reader.readBox(box, channel);
  const readMs = performance.now() - t0;

  // the segmented grid: the level averaged near-isotropic, as zarrnii reads it,
  // without a partial block at the end of an averaged axis
  const grid = blockMean(Float32Array.from(raw.data), raw.shape, factors);
  const shape = raw.shape.map((n, a) => Math.max(1, Math.floor(n / factors[a]))) as Shape;
  const img = crop(grid.data, grid.shape, [0, 0, 0], shape);

  // tissue: the overview's mask (SPIMquant zeroes the corrected image outside the brain mask)
  const lv = info.levels[box.level].shape;
  const n0 = info.levels[0].shape;
  const ov = tissueInfo.plan.shape;
  const lookup = shape.map((n, a) =>
    Int32Array.from({ length: n }, (_, g) => {
      const atLevel = box.start[a] + (g + 0.5) * factors[a] - 0.5;
      const p: Shape = [0, 0, 0];
      p[a] = ((atLevel + 0.5) * n0[a]) / lv[a] - 0.5;
      const o = Math.round(level0ToOverview(info, tissueInfo.plan, p)[a]);
      return Math.min(ov[a] - 1, Math.max(0, o));
    }),
  );
  const tissue = new Uint8Array(img.length);
  for (let z = 0, i = 0; z < shape[0]; z++)
    for (let y = 0; y < shape[1]; y++) {
      const row = (lookup[0][z] * ov[1] + lookup[1][y]) * ov[2];
      for (let x = 0; x < shape[2]; x++, i++) tissue[i] = tissueInfo.mask[row + lookup[2][x]] && img[i] > 0 ? 1 : 0;
    }
  for (let i = 0; i < img.length; i++) if (!tissue[i]) img[i] = 0;

  // the patch: centred in the grid, with what is left on each side as margin
  const coreShape = core.map((c, a) => Math.min(c, shape[a])) as Shape;
  const start = shape.map((n, a) => Math.floor((n - coreShape[a]) / 2)) as Shape;
  const coreTissue = crop(tissue, shape, start, coreShape);
  const tissueCount = coreTissue.reduce((a, b) => a + b, 0);

  // pools: bright components on a coarser grid (dogthresh reads a level 2 coarser).
  // dogthresh compares with the tissue median of the whole bias-corrected brain; on
  // the raw image that would make a bright region a pool, so the median here is of
  // the tissue read for the patch (a local normalisation, at the scale of the patch).
  const tissueMedian = medianWhere(img, tissue);
  if (opts.normalize && tissueMedian > 0) for (let i = 0; i < img.length; i++) img[i] /= tissueMedian;
  const poolThresh = opts.pools ? opts.poolFactor * (opts.normalize && tissueMedian > 0 ? 1 : tissueMedian) : null;
  let poolUp: Uint8Array | null = null;
  if (poolThresh !== null) {
    const coarse = info.levels[Math.min(box.level + 2, info.levels.length - 1)].voxelSize;
    const lowFactor = coarse.map((v, a) => Math.max(1, Math.round(v / voxelSize[a]))) as Shape;
    if (lowFactor.every((f) => f === 1)) lowFactor.fill(4);
    const low = blockMean(img, shape, lowFactor);
    const lowVs = voxelSize.map((v, a) => v * lowFactor[a]) as Shape;
    const pool = poolMaskLowres(low.data, low.shape, lowVs, poolThresh, DOG_DEFAULTS.poolMinVolumeUm3, DOG_DEFAULTS.poolLowresDilateUm);
    if (pool.some((v) => v)) {
      poolUp = new Uint8Array(img.length);
      for (let z = 0, i = 0; z < shape[0]; z++)
        for (let y = 0; y < shape[1]; y++) {
          const row = (Math.floor(z / lowFactor[0]) * low.shape[1] + Math.floor(y / lowFactor[1])) * low.shape[2];
          for (let x = 0; x < shape[2]; x++, i++) poolUp[i] = pool[row + Math.floor(x / lowFactor[2])];
        }
    }
  }

  return {
    view: {
      box,
      factors,
      voxelSize,
      shape: coreShape,
      margin: start,
      level0,
      image: crop(img, shape, start, coreShape),
      tissue: coreTissue,
      tissueFraction: tissueCount / coreTissue.length,
      tissueMedian,
      poolThresh,
      levelNote,
      readMs,
    },
    options: opts,
    gridShape: shape,
    img,
    tissue,
    poolUp,
    start,
  };
}

/**
 * DoG of the patch for one s (at the options' ratio), and object counts per k,
 * with k units from `brainStats` if given, else from the patch.
 */
export function dogScale(p: DogPatchState, s: number, brainStats: DogStats | null = null, k: number[] = p.options.k): DogScale {
  const t = performance.now();
  const { voxelSize, shape: coreShape } = p.view;
  const ratio = p.options.ratio;
  const voxMm3 = (voxelSize[0] * voxelSize[1] * voxelSize[2]) / 1e9;
  const { dog: dogCore, g1, m, subStart, subShape } = blockDog(p, s, ratio);
  let pool: Uint8Array | null = null;
  if (p.poolUp && p.view.poolThresh !== null) {
    const full = poolMaskFull(crop(p.poolUp, p.gridShape, subStart, subShape), g1, subShape, voxelSize, p.view.poolThresh, DOG_DEFAULTS.poolDilateUm);
    pool = crop(full, subShape, m, coreShape);
    if (!pool.some((v) => v)) pool = null;
  }
  const tissue = p.view.tissue;
  // k units from the tissue of the patch (pools included, as dogthresh samples them)
  const sample = sampleWhere(dogCore, tissue, STAT_SAMPLES);
  const patchStats: DogStats = { ...robustStats(sample), samples: sample.length, blocks: 1 };
  const { median, sd } = brainStats ?? patchStats;
  const valid = validMask(tissue, pool);
  const validCount = valid.reduce((a, b) => a + b, 0);
  const objectsPerMm3: number[] = [];
  const volumeFraction: number[] = [];
  for (const kk of k) {
    const mask = thresholdMask(dogCore, valid, median + kk * sd);
    const pos = mask.reduce((a, b) => a + b, 0);
    objectsPerMm3.push(validCount ? countComponents(mask, coreShape) / (validCount * voxMm3) : 0);
    volumeFraction.push(validCount ? pos / validCount : 0);
  }
  return {
    s,
    ratio,
    median,
    sd,
    kUnits: brainStats ? "brain" : "patch",
    patchStats,
    brainStats,
    dog: dogCore,
    pool,
    validMm3: validCount * voxMm3, k, objectsPerMm3,
    volumeFraction,
    ms: performance.now() - t,
  };
}

/** Blocks for k units: this size (um, z, y, x), as many as asked, spread through the tissue. */
export const STAT_BLOCK_UM: Shape = [80, 100, 100];
export const DEFAULT_STAT_BLOCKS = 8;
/** DoG values sampled per block (dogthresh: 200 k from each of 64 blocks of 192^3). */
const STAT_SAMPLES_PER_BLOCK = 100_000;

/** Level-0 centres of the blocks for k units: spread through the tissue, away from its surface. */
export function statBlockCentres(reader: ImageReader, tissueInfo: OverviewTissue, n: number): Shape[] {
  const { plan, mask } = tissueInfo;
  let inner = erode(mask, plan.shape, 2);
  if (!inner.some((v) => v)) inner = mask;
  return spreadCenters(inner, plan.shape, n, plan.voxelSize).map((c) => overviewToLevel0(reader.info, plan, c));
}

/** The blocks for k units (no pools: dogthresh samples pools too). */
export async function readStatBlocks(
  reader: ImageReader,
  tissueInfo: OverviewTissue,
  channel: number,
  opts: DogOptions,
  n: number,
  progress: (fraction: number) => void = () => {},
): Promise<DogPatchState[]> {
  const blocks: DogPatchState[] = [];
  const centres = statBlockCentres(reader, tissueInfo, n);
  for (const [i, c] of centres.entries()) {
    blocks.push(await readDogPatch(reader, tissueInfo, c, channel, { ...opts, coreUm: STAT_BLOCK_UM, pools: false }));
    progress((i + 1) / centres.length);
  }
  return blocks;
}

/** Median and robust sd of the DoG for one s, sampled from the tissue of the blocks (dogthresh.sample_dog_stats). */
export function blockStats(blocks: DogPatchState[], s: number, ratio: number, progress: (fraction: number) => void = () => {}): DogStats {
  const parts: Float32Array[] = [];
  for (const [i, b] of blocks.entries()) {
    const { dog } = blockDog(b, s, ratio);
    parts.push(sampleWhere(dog, b.view.tissue, STAT_SAMPLES_PER_BLOCK));
    progress((i + 1) / blocks.length);
  }
  const all = new Float32Array(parts.reduce((a, p) => a + p.length, 0));
  parts.reduce((o, p) => (all.set(p, o), o + p.length), 0);
  return { ...robustStats(all), samples: all.length, blocks: parts.filter((p) => p.length).length };
}

/** DoG of a patch's core for one s, with g1 and the sub-block geometry. */
function blockDog(p: DogPatchState, s: number, ratio: number) {
  const { voxelSize, shape: coreShape } = p.view;
  // a margin of MARGIN_SIGMAS outer sigmas for this s is enough; less work for small s
  const m = sigmaVox(s * ratio, voxelSize).map((v, a) => Math.min(p.start[a], Math.ceil(MARGIN_SIGMAS * v))) as Shape;
  const subStart = p.start.map((v, a) => v - m[a]) as Shape;
  const subShape = coreShape.map((c, a) => c + 2 * m[a]) as Shape;
  const subTissue = crop(p.tissue, p.gridShape, subStart, subShape);
  const r = dogResponse(crop(p.img, p.gridShape, subStart, subShape), subTissue, subShape, sigmaVox(s, voxelSize), sigmaVox(s * ratio, voxelSize));
  return { dog: crop(r.dog, subShape, m, coreShape), g1: r.g1, m, subStart, subShape };
}

/** Both steps, for scripts. */
export async function runDog(
  reader: ImageReader,
  tissueInfo: OverviewTissue,
  level0: Shape,
  channel: number,
  opts: DogOptions,
  kUnits: KUnits = "brain",
  nBlocks = DEFAULT_STAT_BLOCKS,
) {
  const patch = await readDogPatch(reader, tissueInfo, level0, channel, opts);
  const blocks = kUnits === "brain" ? await readStatBlocks(reader, tissueInfo, channel, opts, nBlocks) : [];
  const scales = opts.s.map((s) => dogScale(patch, s, blocks.length ? blockStats(blocks, s, opts.ratio) : null));
  return { patch: patch.view, options: opts, blocks: blocks.map((b) => b.view.level0), scales };
}

/** Tissue outside pools (0/1). */
export function validMask(tissue: Uint8Array, pool: Uint8Array | null): Uint8Array {
  return Uint8Array.from(tissue, (v, i) => (v && !(pool && pool[i]) ? 1 : 0));
}

/** Voxels where the DoG is above `threshold` and `valid` is set (0/1). */
export function thresholdMask(dog: Float32Array, valid: Uint8Array, threshold: number): Uint8Array {
  const out = new Uint8Array(dog.length);
  for (let i = 0; i < dog.length; i++) out[i] = valid[i] && dog[i] > threshold ? 1 : 0;
  return out;
}

/** Median of the values where `mask` is set (a sample of up to 1 M). */
function medianWhere(values: Float32Array, mask: Uint8Array): number {
  const v = sampleWhere(values, mask, 1e6).sort();
  return v.length ? v[Math.floor(v.length / 2)] : 0;
}

/** A sub-block of a volume. */
export function crop<T extends Float32Array | Uint8Array>(data: T, shape: Shape, start: Shape, size: Shape): T {
  const out = new (data.constructor as new (n: number) => T)(size[0] * size[1] * size[2]);
  const [, ny, nx] = shape;
  for (let z = 0, o = 0; z < size[0]; z++)
    for (let y = 0; y < size[1]; y++, o += size[2]) {
      const i = ((start[0] + z) * ny + start[1] + y) * nx + start[2];
      out.set(data.subarray(i, i + size[2]), o);
    }
  return out;
}
