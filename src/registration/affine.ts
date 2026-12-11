/**
 * Affine registration of a template to a subject image, small enough to run in
 * a browser worker in seconds. Only meant to put landmark views near the right
 * place (100-200 um is plenty), so it favours robustness over accuracy.
 *
 * Both images are "grids": a 3D array (i fastest) and a voxel -> world (RAS mm)
 * matrix. For the subject the matrix comes from the orientation string and the
 * voxel size, origin at level-0 voxel 0, so the result converts exactly to
 * full-resolution voxel indices.
 *
 * The transform maps template world -> subject world:
 *   x_s = R(rot) Sh S (x_t - c_t) + c_t + t
 * with the template brain centroid c_t, log-scales S and shears Sh.
 *
 * Stages: (1) smoothed brain masks, sum of squared differences, up to 9 parameters
 * (contrast-free); (2, 3) mutual information of intensities, up to 12 parameters,
 * at about 200 and 100 um. Optimiser: pattern search with step halving.
 *
 * Degrees of freedom: 6 (rigid: translation, rotation), 9 (+ a scale per axis)
 * or 12 (+ shears). Fewer are more robust when the image and template differ in
 * shape (part of the brain missing, a different contrast).
 *
 * A template with a head (in-skull MRI templates, such as MouseIn)
 * is started two ways, from its brain mask and from its whole foreground (Otsu,
 * as for the subject), keeping the start with the better mutual information;
 * its first stages are rigid, and mutual information is sampled over the brain
 * and about 0.5 mm around it, so an in-skull image is not squeezed onto an
 * extracted brain.
 */

export type Dof = 6 | 9 | 12;

/** head templates: extra starts this far anterior and posterior (mm) */
const AP_START_MM = 1.5;

export type M4 = number[]; // row-major 4x4

export interface Grid {
  dims: [number, number, number];
  data: Float32Array;
  vox2world: M4;
}

export const mul = (a: M4, b: M4): M4 => {
  const o = new Array(16).fill(0);
  for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) for (let k = 0; k < 4; k++) o[4 * r + c] += a[4 * r + k] * b[4 * k + c];
  return o;
};

export function inv(m: M4): M4 {
  // general 4x4 inverse (Gauss-Jordan)
  const a = m.slice();
  const b = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  for (let c = 0; c < 4; c++) {
    let p = c;
    for (let r = c + 1; r < 4; r++) if (Math.abs(a[4 * r + c]) > Math.abs(a[4 * p + c])) p = r;
    for (let k = 0; k < 4; k++) {
      [a[4 * c + k], a[4 * p + k]] = [a[4 * p + k], a[4 * c + k]];
      [b[4 * c + k], b[4 * p + k]] = [b[4 * p + k], b[4 * c + k]];
    }
    const d = a[4 * c + c];
    if (Math.abs(d) < 1e-12) throw new Error("singular matrix");
    for (let k = 0; k < 4; k++) {
      a[4 * c + k] /= d;
      b[4 * c + k] /= d;
    }
    for (let r = 0; r < 4; r++) {
      if (r === c) continue;
      const f = a[4 * r + c];
      for (let k = 0; k < 4; k++) {
        a[4 * r + k] -= f * a[4 * c + k];
        b[4 * r + k] -= f * b[4 * c + k];
      }
    }
  }
  return b;
}

export const apply = (m: M4, p: number[]): [number, number, number] => [
  m[0] * p[0] + m[1] * p[1] + m[2] * p[2] + m[3],
  m[4] * p[0] + m[5] * p[1] + m[6] * p[2] + m[7],
  m[8] * p[0] + m[9] * p[1] + m[10] * p[2] + m[11],
];

/** Linear part applied to a vector. */
export const applyVec = (m: M4, v: number[]): [number, number, number] => [
  m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
  m[4] * v[0] + m[5] * v[1] + m[6] * v[2],
  m[8] * v[0] + m[9] * v[1] + m[10] * v[2],
];

// ---- grids ---------------------------------------------------------------------

/** Trilinear sample at a continuous voxel index; NaN outside. */
export function sample(g: Grid, x: number, y: number, z: number): number {
  const [nx, ny, nz] = g.dims;
  if (x < 0 || y < 0 || z < 0 || x > nx - 1 || y > ny - 1 || z > nz - 1) return NaN;
  const xi = Math.min(Math.floor(x), nx - 2 < 0 ? 0 : nx - 2);
  const yi = Math.min(Math.floor(y), ny - 2 < 0 ? 0 : ny - 2);
  const zi = Math.min(Math.floor(z), nz - 2 < 0 ? 0 : nz - 2);
  const fx = nx > 1 ? x - xi : 0;
  const fy = ny > 1 ? y - yi : 0;
  const fz = nz > 1 ? z - zi : 0;
  const sx = nx > 1 ? 1 : 0;
  const sy = ny > 1 ? nx : 0;
  const sz = nz > 1 ? nx * ny : 0;
  const i = xi + nx * (yi + ny * zi);
  const d = g.data;
  const c00 = d[i] * (1 - fx) + d[i + sx] * fx;
  const c10 = d[i + sy] * (1 - fx) + d[i + sy + sx] * fx;
  const c01 = d[i + sz] * (1 - fx) + d[i + sz + sx] * fx;
  const c11 = d[i + sz + sy] * (1 - fx) + d[i + sz + sy + sx] * fx;
  return (c00 * (1 - fy) + c10 * fy) * (1 - fz) + (c01 * (1 - fy) + c11 * fy) * fz;
}

/** Voxel size (mm) along each grid axis. */
export const voxelMm = (g: Grid): [number, number, number] =>
  [0, 1, 2].map((c) => Math.hypot(g.vox2world[c], g.vox2world[4 + c], g.vox2world[8 + c])) as [number, number, number];

/** Separable Gaussian blur (sigma in mm); the kernel is renormalised where it is cut by the edge. */
export function blur(g: Grid, sigmaMm: number): Grid {
  const vs = voxelMm(g);
  let data = g.data.slice();
  const [nx, ny, nz] = g.dims;
  const strides = [1, nx, nx * ny];
  for (let ax = 0; ax < 3; ax++) {
    const s = sigmaMm / vs[ax];
    if (s < 0.3) continue;
    const r = Math.ceil(3 * s);
    const k = Float64Array.from({ length: 2 * r + 1 }, (_, i) => Math.exp(-((i - r) ** 2) / (2 * s * s)));
    const n = g.dims[ax];
    const st = strides[ax];
    const out = new Float32Array(data.length);
    const wsum = new Float64Array(n); // kernel weight inside the image, per position
    for (let pos = 0; pos < n; pos++)
      for (let j = Math.max(-r, -pos); j <= Math.min(r, n - 1 - pos); j++) wsum[pos] += k[j + r];
    if (ax === 0) {
      // x: each z slice transposed (y fastest), then whole y columns at a time;
      // the same sums per voxel as one line at a time, in less time
      const acc = new Float64Array(ny);
      const tmp = new Float64Array(nx * ny);
      for (let z = 0; z < nz; z++) {
        const base = z * nx * ny;
        for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) tmp[x * ny + y] = data[base + y * nx + x];
        for (let pos = 0; pos < n; pos++) {
          acc.fill(0);
          for (let j = Math.max(-r, -pos); j <= Math.min(r, n - 1 - pos); j++) {
            const kk = k[j + r];
            const o = (pos + j) * ny;
            for (let y = 0; y < ny; y++) acc[y] += kk * tmp[o + y];
          }
          const wp = wsum[pos];
          for (let y = 0; y < ny; y++) out[base + y * nx + pos] = acc[y] / wp;
        }
      }
    } else {
      // y or z: whole x rows at a time (contiguous), the same sums per voxel
      const acc = new Float64Array(nx);
      const [outer, os] = ax === 1 ? [nz, nx * ny] : [ny, nx];
      for (let b = 0; b < outer; b++)
        for (let pos = 0; pos < n; pos++) {
          acc.fill(0);
          for (let j = Math.max(-r, -pos); j <= Math.min(r, n - 1 - pos); j++) {
            const kk = k[j + r];
            const o = b * os + (pos + j) * st;
            for (let x = 0; x < nx; x++) acc[x] += kk * data[o + x];
          }
          const o = b * os + pos * st;
          const wp = wsum[pos];
          for (let x = 0; x < nx; x++) out[o + x] = acc[x] / wp;
        }
    }
    data = out;
  }
  return { ...g, data };
}

/** Block-average downsampling by integer factors. */
export function downsample(g: Grid, f: [number, number, number]): Grid {
  const [nx, ny, nz] = g.dims;
  const dims = [Math.floor(nx / f[0]), Math.floor(ny / f[1]), Math.floor(nz / f[2])].map((v) => Math.max(1, v)) as [number, number, number];
  const data = new Float32Array(dims[0] * dims[1] * dims[2]);
  for (let z = 0; z < dims[2]; z++)
    for (let y = 0; y < dims[1]; y++)
      for (let x = 0; x < dims[0]; x++) {
        let s = 0;
        let c = 0;
        for (let k = 0; k < f[2]; k++)
          for (let j = 0; j < f[1]; j++)
            for (let i = 0; i < f[0]; i++) {
              const xx = x * f[0] + i;
              const yy = y * f[1] + j;
              const zz = z * f[2] + k;
              if (xx < nx && yy < ny && zz < nz) {
                s += g.data[xx + nx * (yy + ny * zz)];
                c++;
              }
            }
        data[x + dims[0] * (y + dims[1] * z)] = s / c;
      }
  // new voxel (i) centre = old voxels i f .. i f + f - 1 -> old index i f + (f - 1) / 2
  const sc = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  for (let a = 0; a < 3; a++) {
    sc[5 * a] = f[a];
    sc[4 * a + 3] = (f[a] - 1) / 2;
  }
  return { dims, data, vox2world: mul(g.vox2world, sc) };
}

/** Downsample to about `mm` voxels. */
export function toResolution(g: Grid, mm: number): Grid {
  const vs = voxelMm(g);
  const f = vs.map((v) => Math.max(1, Math.round(mm / v))) as [number, number, number];
  return f.every((v) => v === 1) ? g : downsample(g, f);
}

/** Otsu threshold of the values above the lowest percent (background excluded from the histogram tail). */
export function otsu(data: Float32Array): number {
  const v = sortedFinite(data);
  const lo = v[Math.floor(0.005 * (v.length - 1))];
  const hi = v[Math.floor(0.995 * (v.length - 1))];
  const nb = 128;
  const h = new Float64Array(nb);
  for (const x of v) h[Math.min(nb - 1, Math.max(0, Math.floor(((x - lo) / (hi - lo + 1e-9)) * nb)))]++;
  const tot = v.length;
  let sumAll = 0;
  for (let i = 0; i < nb; i++) sumAll += i * h[i];
  let wB = 0;
  let sumB = 0;
  let best = 0;
  let bestT = 0;
  for (let i = 0; i < nb; i++) {
    wB += h[i];
    if (!wB) continue;
    const wF = tot - wB;
    if (!wF) break;
    sumB += i * h[i];
    const mB = sumB / wB;
    const mF = (sumAll - sumB) / wF;
    const between = wB * wF * (mB - mF) ** 2;
    if (between > best) {
      best = between;
      bestT = i;
    }
  }
  return lo + ((bestT + 1) / nb) * (hi - lo);
}

/**
 * Binary mask (0/1). With a threshold: values above it. Without: tissue vs
 * background by Otsu on log intensity. Fluorescence is heavy-tailed (bright
 * nuclei, vessels), and Otsu on raw values splits those off instead of the
 * tissue from the dark background.
 */
export function maskOf(g: Grid, threshold?: number): Grid {
  const data = new Float32Array(g.data.length);
  if (threshold !== undefined) {
    for (let i = 0; i < data.length; i++) data[i] = g.data[i] > threshold ? 1 : 0;
    return { ...g, data };
  }
  let mn = Infinity;
  for (const v of g.data) if (v < mn) mn = v;
  const lg = g.data.map((v) => Math.log(1 + Math.max(0, v - mn)));
  const t = otsu(lg);
  for (let i = 0; i < data.length; i++) data[i] = lg[i] > t ? 1 : 0;
  return { ...g, data };
}

function moments(g: Grid): { c: [number, number, number]; sd: [number, number, number]; n: number } {
  const [nx, ny, nz] = g.dims;
  let n = 0;
  const s = [0, 0, 0];
  const s2 = [0, 0, 0];
  for (let z = 0; z < nz; z++)
    for (let y = 0; y < ny; y++)
      for (let x = 0; x < nx; x++) {
        const w = g.data[x + nx * (y + ny * z)];
        if (w <= 0.5) continue;
        const p = apply(g.vox2world, [x, y, z]);
        n++;
        for (let a = 0; a < 3; a++) {
          s[a] += p[a];
          s2[a] += p[a] * p[a];
        }
      }
  const c = s.map((v) => v / n) as [number, number, number];
  const sd = s2.map((v, a) => Math.sqrt(Math.max(1e-9, v / n - c[a] ** 2))) as [number, number, number];
  return { c, sd, n };
}

/**
 * Crude bias correction: divide by the local mean inside the mask (sigma in mm),
 * 0 outside. Light-sheet images have strong large-scale intensity gradients
 * (SPIMquant applies N4 before registering for the same reason).
 */
export function flatten(g: Grid, mask: Grid, sigmaMm = 1.0): Grid {
  const m = mask.data;
  const num = blur({ ...g, data: g.data.map((v, i) => v * m[i]) }, sigmaMm).data;
  const den = blur({ ...g, data: Float32Array.from(m) }, sigmaMm).data;
  const data = new Float32Array(g.data.length);
  for (let i = 0; i < data.length; i++) data[i] = m[i] > 0.5 && num[i] > 0 ? g.data[i] / (num[i] / den[i]) : 0;
  return { ...g, data };
}

// ---- parameters ---------------------------------------------------------------------

/** [tx, ty, tz, rx, ry, rz (rad), lsx, lsy, lsz (log scale), shxy, shxz, shyz] */
export type Params = number[];

export function matrixOf(p: Params, center: number[]): M4 {
  const [tx, ty, tz, rx, ry, rz, lx, ly, lz, hxy, hxz, hyz] = p;
  const cx = Math.cos(rx), sx = Math.sin(rx), cy = Math.cos(ry), sy = Math.sin(ry), cz = Math.cos(rz), sz = Math.sin(rz);
  const Rx = [1, 0, 0, 0, cx, -sx, 0, sx, cx];
  const Ry = [cy, 0, sy, 0, 1, 0, -sy, 0, cy];
  const Rz = [cz, -sz, 0, sz, cz, 0, 0, 0, 1];
  const m3 = (a: number[], b: number[]) => {
    const o = new Array(9).fill(0);
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) for (let k = 0; k < 3; k++) o[3 * r + c] += a[3 * r + k] * b[3 * k + c];
    return o;
  };
  const S = [Math.exp(lx), 0, 0, 0, Math.exp(ly), 0, 0, 0, Math.exp(lz)];
  const Sh = [1, hxy, hxz, 0, 1, hyz, 0, 0, 1];
  const L = m3(m3(m3(Rz, Ry), Rx), m3(Sh, S));
  const t = [0, 1, 2].map((r) => center[r] + [tx, ty, tz][r] - (L[3 * r] * center[0] + L[3 * r + 1] * center[1] + L[3 * r + 2] * center[2]));
  return [L[0], L[1], L[2], t[0], L[3], L[4], L[5], t[1], L[6], L[7], L[8], t[2], 0, 0, 0, 1];
}

// ---- metrics --------------------------------------------------------------------------

interface Samples {
  /** template world points (x, y, z interleaved) */
  pts: Float32Array;
  /** template values at the points */
  val: Float32Array;
}

function samplePoints(tpl: Grid, mask: Grid | null, n: number, seed = 1): Samples {
  const [nx, ny, nz] = tpl.dims;
  const idx: number[] = [];
  for (let i = 0; i < tpl.data.length; i++) if (!mask || mask.data[i] > 0.5) idx.push(i);
  let s = seed;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  const m = Math.min(n, idx.length);
  for (let i = 0; i < m; i++) {
    const j = i + Math.floor(rnd() * (idx.length - i));
    [idx[i], idx[j]] = [idx[j], idx[i]];
  }
  const pts = new Float32Array(3 * m);
  const val = new Float32Array(m);
  for (let k = 0; k < m; k++) {
    const i = idx[k];
    const x = i % nx;
    const y = Math.floor(i / nx) % ny;
    const z = Math.floor(i / (nx * ny));
    const w = apply(tpl.vox2world, [x, y, z]);
    pts.set(w, 3 * k);
    val[k] = tpl.data[i];
  }
  void nz;
  return { pts, val };
}

/**
 * Trimmed mean squared difference (outside the subject counts as 0): the worst
 * `trim` fraction of samples is ignored, so tissue one image has and the other
 * lacks (a longer medulla, a torn olfactory bulb) does not pull the fit.
 */
function ssd(sub: Grid, w2v: M4, T: M4, s: Samples, trim = 0): number {
  const M = mul(w2v, T);
  const n = s.val.length;
  const e = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    const q = apply(M, [s.pts[3 * k], s.pts[3 * k + 1], s.pts[3 * k + 2]]);
    const v = sample(sub, q[0], q[1], q[2]);
    const d = (Number.isFinite(v) ? v : 0) - s.val[k];
    e[k] = d * d;
  }
  e.sort();
  const m = Math.max(1, Math.round(n * (1 - trim)));
  let t = 0;
  for (let k = 0; k < m; k++) t += e[k];
  return t / m;
}

/** Negative mutual information (nearest-bin joint histogram; outside the subject = lowest bin). */
function negMI(sub: Grid, w2v: M4, T: M4, s: Samples, subRange: [number, number], tplRange: [number, number], bins = 32): number {
  const M = mul(w2v, T);
  const h = new Float64Array(bins * bins);
  const n = s.val.length;
  const bs = (v: number, r: [number, number]) => Math.min(bins - 1, Math.max(0, Math.floor(((v - r[0]) / (r[1] - r[0])) * bins)));
  for (let k = 0; k < n; k++) {
    const q = apply(M, [s.pts[3 * k], s.pts[3 * k + 1], s.pts[3 * k + 2]]);
    const v = sample(sub, q[0], q[1], q[2]);
    h[bs(s.val[k], tplRange) * bins + bs(Number.isFinite(v) ? v : subRange[0], subRange)]++;
  }
  const pa = new Float64Array(bins);
  const pb = new Float64Array(bins);
  for (let i = 0; i < bins; i++) for (let j = 0; j < bins; j++) {
    pa[i] += h[i * bins + j];
    pb[j] += h[i * bins + j];
  }
  let mi = 0;
  for (let i = 0; i < bins; i++) for (let j = 0; j < bins; j++) {
    const p = h[i * bins + j];
    if (p > 0) mi += (p / n) * Math.log((p * n) / (pa[i] * pb[j]));
  }
  return -mi;
}

/** The finite values, sorted (a typed sort: numeric, and far faster than a comparator). */
function sortedFinite(data: Float32Array): Float32Array {
  let nf = 0;
  for (let i = 0; i < data.length; i++) if (Number.isFinite(data[i])) nf++;
  const v = new Float32Array(nf);
  for (let i = 0, j = 0; i < data.length; i++) if (Number.isFinite(data[i])) v[j++] = data[i];
  return v.sort();
}

function range(data: Float32Array, lo = 0.5, hi = 99.5): [number, number] {
  const v = sortedFinite(data);
  const q = (p: number) => v[Math.floor((p / 100) * (v.length - 1))];
  const a = q(lo);
  const b = q(hi);
  return b > a ? [a, b] : [a, a + 1];
}

// ---- optimiser ------------------------------------------------------------------------

function patternSearch(
  f: (p: Params) => number, p0: Params, steps: number[], minSteps: number[], active: boolean[],
  onEval?: (evals: number) => void, maxEval = 4000,
): { p: Params; f: number; evals: number } {
  let p = p0.slice();
  let fp = f(p);
  let evals = 1;
  const st = steps.slice();
  while (evals < maxEval) {
    let improved = false;
    for (let i = 0; i < p.length; i++) {
      if (!active[i] || st[i] < minSteps[i]) continue;
      for (const dir of [1, -1]) {
        const q = p.slice();
        q[i] += dir * st[i];
        const fq = f(q);
        evals++;
        onEval?.(evals);
        if (fq < fp) {
          p = q;
          fp = fq;
          improved = true;
          break;
        }
      }
    }
    if (!improved) {
      let any = false;
      for (let i = 0; i < st.length; i++) {
        if (!active[i]) continue;
        st[i] /= 2;
        if (st[i] >= minSteps[i]) any = true;
      }
      if (!any) break;
    }
  }
  return { p, f: fp, evals };
}

// ---- registration -----------------------------------------------------------------------

export interface RegResult {
  /** template world (mm) -> subject world (mm) */
  T: M4;
  params: Params;
  center: number[];
  stages: { name: string; cost: number; evals: number; ms: number }[];
  /** fraction of template brain samples that fall inside the subject brain mask */
  overlap: number;
}

export interface RegOptions {
  log?: (msg: string) => void;
  /** refine from this transform (template -> subject world): skips the start and the mask stage */
  init?: M4;
  /** degrees of freedom (default 12) */
  dof?: Dof;
  /** the template image includes the head (not just the brain): match foregrounds */
  head?: boolean;
  /** progress: fraction done (0-1, estimated from typical stage times) and what runs now */
  progress?: (fraction: number, step: string) => void;
  /** only these starts (diagnostics) */
  starts?: ("brain" | "head")[];
}

// typical time of each step, in units of about 0.6 s (a 2.2 M voxel MRI at 100 um:
// preparing 1.1 + 6.5 s, outline fit 0.5-0.7 s, a search at 200 um 0.5-0.8 s, at 100 um 0.4-0.5 s)
const W_MASKS = 1, W_MI200 = 1, W_COMPARE = 0.05, W_MI100 = 0.8;
/** evaluations at which a search counts as half done (they stop at 100-400) */
const HALF_EVALS = 120;

/**
 * Progress over planned steps of given weights: `next` starts the next step,
 * `evals` reports a search's evaluations within it (an estimate that slows as it
 * goes, as searches stop when they stop improving), `done` ends.
 */
function stepper(weights: number[], report?: (fraction: number, step: string) => void) {
  const total = weights.reduce((a, b) => a + b, 0);
  let i = -1;
  let before = 0;
  let label = "";
  let last = 0;
  const send = (f: number) => {
    const now = performance.now();
    if (now - last < 100 && f < 1) return; // at most ten a second
    last = now;
    report?.(Math.min(1, f), label);
  };
  return {
    next(step: string) {
      if (i >= 0) before += weights[i] ?? 0;
      i++;
      label = step;
      last = 0;
      send(before / total);
    },
    /** a fraction of the current step */
    part: (f: number) => send((before + (weights[i] ?? 0) * f) / total),
    evals: (k: number) => send((before + (weights[i] ?? 0) * (k / (k + HALF_EVALS))) / total),
    done: () => send(1),
  };
}

/**
 * @param tpl template intensity grid, @param tplMask its brain mask, @param sub subject grid
 * (any resolution; downsampled here).
 */
export function registerAffine(tpl: Grid, tplMask: Grid, sub: Grid, opt: RegOptions = {}): RegResult {
  const log = opt.log ?? (() => {});
  const stages: RegResult["stages"] = [];
  const t0 = performance.now();
  // progress: the steps ahead, weighted by their typical share of the time
  const startNames = (opt.head ? ["brain", "head"] : ["brain"]).filter((n) => !opt.starts || opt.starts.includes(n as "brain" | "head"));
  const nMi200 = opt.head ? 3 : 1;
  // preparing scales with the image's voxels at 100 um; a search with the samples (fixed)
  const mvox = voxelMm(sub).reduce((n, v, a) => n * Math.max(1, Math.floor(sub.dims[a] / Math.max(1, Math.round(0.1 / v)))), 1) / 1e6;
  const W_PREP200 = 0.3 + 0.4 * mvox, W_PREP100 = 0.3 + 4 * mvox;
  const plan: number[] = opt.init
    ? [W_PREP200, W_PREP100, W_MI200, W_MI100]
    : [W_PREP200, W_PREP100, ...startNames.flatMap(() => [W_MASKS, ...Array(nMi200).fill(W_MI200)]),
      ...(startNames.length * nMi200 > 1 ? [W_COMPARE] : []), W_MI100];
  const progress = stepper(plan, opt.progress);
  progress.next("Preparing the image (200 µm)");
  // subject pyramid
  const sub400 = blur(toResolution(sub, 0.2), 0.2);
  const subMask = maskOf(sub400);
  const subMaskSm = blur(subMask, 0.3);
  const tpl200 = toResolution(tpl, 0.2);
  const tplMask200 = toResolution(tplMask, 0.2);
  const dof = opt.dof ?? 12;
  const nAct = (stageMax: number) => Array.from({ length: 12 }, (_, i) => i < Math.min(dof, stageMax));
  const ms = moments(subMask);
  const steps = [0.4, 0.4, 0.4, 0.06, 0.06, 0.06, 0.05, 0.05, 0.05, 0.03, 0.03, 0.03];
  const minS = [0.01, 0.01, 0.01, 0.002, 0.002, 0.002, 0.002, 0.002, 0.002, 0.002, 0.002, 0.002];

  // mutual information stages. Samples inside the template brain (the background
  // boundary is the masks' job); head templates: the brain and about 0.5 mm around it
  // (skull, CSF), which is in every in-skull image whatever its field of view.
  const miStage = (res: number, n: number) => {
    const raw = blur(toResolution(sub, res), res);
    progress.part(0.1);
    const s = flatten(raw, maskOf(raw));
    progress.part(0.85);
    const tg = res >= 0.2 ? blur(tpl200, 0.1) : tpl;
    const tm = maskOf(res >= 0.2 ? tplMask200 : tplMask, 0.5);
    const smp = samplePoints(tg, opt.head ? maskOf(blur(tm, 0.3), 0.15) : tm, n, 11);
    progress.part(0.93);
    const sr = range(s.data);
    const tr = range(smp.val);
    const w2v = inv(s.vox2world);
    return (T: M4) => negMI(s, w2v, T, smp, sr, tr);
  };
  const mi200 = miStage(0.2, 15000);
  progress.next("Preparing the image (100 µm)");
  const mi100 = miStage(0.1, 25000);

  // The search is over D(p), composed with a fixed T0: T = D(p) T0. Without an
  // initial transform, T0 = identity and p starts from the moments; with one,
  // p starts at 0 and D turns about where T0 puts the template centre.
  const T0: M4 = opt.init ?? [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  interface Cand { name: string; center: number[]; p: Params; f: number }
  const fullOf = (center: number[]) => (q: Params) => mul(matrixOf(q, center), T0);
  let ta = performance.now();
  let best: Cand;
  if (opt.init) {
    const center = apply(T0, moments(maskOf(tplMask200, 0.5)).c);
    progress.next("Refining at 200 µm");
    const r = patternSearch((q) => mi200(fullOf(center)(q)), new Array(12).fill(0), steps.map((v) => v * 0.25), minS, nAct(12), progress.evals);
    best = { name: "refine", center, p: r.p, f: r.f };
    stages.push({ name: "MI 200 um", cost: r.f, evals: r.evals, ms: performance.now() - ta });
    log(`MI 200 um: MI ${(-r.f).toFixed(4)} after ${r.evals} evaluations`);
  } else {
    // starts: the template brain matched to the image's foreground; head templates
    // also their whole foreground (Otsu, as for the image). Which fits depends on the
    // field of view and how bright the head is (surface coils), so both are tried and
    // the one with the better mutual information kept.
    let fgs: [string, Grid][] = [["brain", maskOf(tplMask200, 0.5)]];
    if (opt.head) fgs.push(["head", maskOf(blur(tpl200, 0.2))]);
    if (opt.starts) fgs = fgs.filter(([n]) => opt.starts!.includes(n as "brain" | "head"));
    const w2v400 = inv(subMaskSm.vox2world);
    const cands: Cand[] = [];
    for (const [name, fg] of fgs) {
      ta = performance.now();
      const mt = moments(fg);
      const full = fullOf(mt.c);
      // start: centroids matched; with scales, the spreads too
      // (head templates: rigid first, the foregrounds differ in extent with the field of view)
      const ls = (a: number) => (dof >= 9 && !opt.head ? Math.log(ms.sd[a] / mt.sd[a]) : 0);
      const p0: Params = [ms.c[0] - mt.c[0], ms.c[1] - mt.c[1], ms.c[2] - mt.c[2], 0, 0, 0, ls(0), ls(1), ls(2), 0, 0, 0];
      log(`start ${name} (${dof} dof): translation ${p0.slice(0, 3).map((v) => v.toFixed(2)).join(", ")} mm, scale ${p0.slice(6, 9).map((v) => Math.exp(v).toFixed(2)).join(", ")}`);
      // stage 1: masks
      const sMask = samplePoints(blur(fg, 0.3), null, 12000, 7);
      progress.next(`Fitting the outline (${name} start)`);
      const r1 = patternSearch((q) => ssd(subMaskSm, w2v400, full(q), sMask), p0, steps, minS, nAct(opt.head ? 6 : 9), progress.evals);
      stages.push({ name: `masks (${name})`, cost: r1.f, evals: r1.evals, ms: performance.now() - ta });
      log(`masks (${name}): cost ${r1.f.toFixed(4)} after ${r1.evals} evaluations`);
      // stage 2: mutual information at 200 um. Head templates: also from 1.5 mm
      // anterior and posterior, as the head's extent along A-P (snout, neck) varies
      // most with the field of view and can hold the masks' fit off by that much.
      for (const dy of opt.head ? [0, -AP_START_MM, AP_START_MM] : [0]) {
        ta = performance.now();
        const p1 = r1.p.slice();
        p1[1] += dy;
        const label = dy ? `${name}, A-P ${dy > 0 ? "+" : ""}${dy} mm` : name;
        progress.next(`Matching at 200 µm (${label} start)`);
        let r2 = patternSearch((q) => mi200(full(q)), p1, steps.map((v) => v * 0.5), minS, nAct(opt.head ? 6 : 12), progress.evals);
        if (opt.head && dof > 6) {
          const e = r2.evals;
          r2 = patternSearch((q) => mi200(full(q)), r2.p, steps.map((v) => v * 0.25), minS, nAct(12), (k) => progress.evals(e + k));
          r2.evals += e;
        }
        stages.push({ name: `MI 200 um (${label})`, cost: r2.f, evals: r2.evals, ms: performance.now() - ta });
        log(`MI 200 um (${label}): MI ${(-r2.f).toFixed(4)} after ${r2.evals} evaluations`);
        cands.push({ name: label, center: mt.c, p: r2.p, f: r2.f });
      }
    }
    // the starts are compared at 100 um: the 200 um optima of wrong starts can score
    // about as well there
    if (cands.length > 1) {
      progress.next("Comparing the starts at 100 µm");
      for (const c of cands) c.f = mi100(fullOf(c.center)(c.p));
    }
    best = cands.reduce((a, c) => (c.f < a.f ? c : a));
    if (cands.length > 1) log(`kept the ${best.name} start (MI 100 um ${cands.map((c) => (-c.f).toFixed(4)).join(", ")})`);
  }
  // stage 3: mutual information at 100 um
  ta = performance.now();
  const full = fullOf(best.center);
  progress.next(opt.init ? "Refining at 100 µm" : "Matching at 100 µm");
  const r3 = patternSearch((q) => mi100(full(q)), best.p, steps.map((v) => v * 0.25 * (opt.init ? 0.5 : 1)), minS, nAct(12), progress.evals);
  const p = r3.p;
  const center = best.center;
  stages.push({ name: "MI 100 um", cost: r3.f, evals: r3.evals, ms: performance.now() - ta });
  log(`MI 100 um: MI ${(-r3.f).toFixed(4)} after ${r3.evals} evaluations`);
  const T = full(p);
  // overlap of the template brain with the subject mask
  const sm2 = samplePoints(tplMask200, tplMask200, 5000, 3);
  const M = mul(inv(subMask.vox2world), T);
  let inside = 0;
  for (let k = 0; k < sm2.val.length; k++) {
    const q = apply(M, [sm2.pts[3 * k], sm2.pts[3 * k + 1], sm2.pts[3 * k + 2]]);
    const v = sample(subMask, q[0], q[1], q[2]);
    if (v > 0.5) inside++;
  }
  const overlap = inside / sm2.val.length;
  progress.done();
  log(`done in ${((performance.now() - t0) / 1000).toFixed(1)} s; template brain inside subject brain: ${(100 * overlap).toFixed(0)} %`);
  return { T, params: p, center, stages, overlap };
}

/** The stage costs of a given transform (for diagnostics). */
export function stageCosts(tpl: Grid, tplMask: Grid, sub: Grid, T: M4): Record<string, number> {
  const sub400 = blur(toResolution(sub, 0.2), 0.2);
  const subMaskSm = blur(maskOf(sub400), 0.3);
  const tpl200 = toResolution(tpl, 0.2);
  const tplMask200 = toResolution(tplMask, 0.2);
  const tplMaskSm = blur(maskOf(tplMask200, 0.5), 0.3);
  const out: Record<string, number> = {};
  out.masks = ssd(subMaskSm, inv(subMaskSm.vox2world), T, samplePoints(tplMaskSm, null, 12000, 7));
  for (const [name, res, n] of [["MI 200 um", 0.2, 15000], ["MI 100 um", 0.1, 25000]] as const) {
    const raw = blur(toResolution(sub, res), res);
    const s = flatten(raw, maskOf(raw));
    const tg = res >= 0.2 ? blur(tpl200, 0.1) : tpl;
    const tm = res >= 0.2 ? tplMask200 : tplMask;
    const smp = samplePoints(tg, maskOf(tm, 0.5), n, 11);
    out[name] = negMI(s, inv(s.vox2world), T, smp, range(s.data), range(smp.val));
  }
  return out;
}

/** Least-squares affine from >= 4 point pairs (template world -> subject world). */
export function affineFromPairs(tplPts: number[][], subPts: number[][]): M4 {
  const n = tplPts.length;
  if (n < 4) throw new Error("need at least 4 point pairs");
  // solve [x y z 1] A = [x' y' z'] by normal equations
  const AtA = new Array(16).fill(0);
  const AtB = new Array(12).fill(0);
  for (let k = 0; k < n; k++) {
    const a = [...tplPts[k], 1];
    for (let i = 0; i < 4; i++) {
      for (let j = 0; j < 4; j++) AtA[4 * i + j] += a[i] * a[j];
      for (let c = 0; c < 3; c++) AtB[3 * i + c] += a[i] * subPts[k][c];
    }
  }
  const Ai = inv(AtA);
  const X = new Array(12).fill(0);
  for (let i = 0; i < 4; i++) for (let c = 0; c < 3; c++) for (let k = 0; k < 4; k++) X[3 * i + c] += Ai[4 * i + k] * AtB[3 * k + c];
  return [X[0], X[3], X[6], X[9], X[1], X[4], X[7], X[10], X[2], X[5], X[8], X[11], 0, 0, 0, 1];
}
