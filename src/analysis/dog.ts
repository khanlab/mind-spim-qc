/**
 * Difference-of-Gaussians (DoG) blob segmentation of a block, as SPIMquant's
 * dogthresh.py does it (seg_method `dog+s{s}r{r}k{k}`), for trying parameters on
 * one patch:
 *
 * - DoG response `G(s) - G(r s)` with mask-normalised blurs `G(I M) / G(M)`,
 *   M = tissue, zero outside the block (as map_overlap pads at the image edge);
 * - threshold `median + k * 1.4826 * MAD` of the DoG in tissue (here of the
 *   patch, where dogthresh samples 64 blocks across the brain);
 * - pools (large bright components) excluded, as dogthresh does.
 *
 * Gaussian blurs are 4th-order recursive (Deriche) filters with zero boundaries:
 * within 0.06% of scipy's gaussian_filter (truncate 4) for sigma >= 0.7 voxel, at
 * a cost that does not grow with sigma. Smaller sigmas use a direct kernel.
 * Volumes are z, y, x, row-major.
 */
import type { Shape } from "./mask";

/** dogthresh._TRUNCATE: kernel extent, and the margin a block needs, in sigmas. */
export const TRUNCATE = 4;
/** dogthresh._MIN_WEIGHT */
const MIN_WEIGHT = 1e-3;
/** MAD to standard deviation, for normal data. */
export const MAD_TO_SIGMA = 1.4826;

/** SPIMquant config defaults (dog_pool_*, dog_tune_*). */
export const DOG_DEFAULTS = {
  ratio: 4,
  s: [2, 3, 4, 5, 6],
  k: [3, 4, 5, 6, 7, 8, 10, 12],
  montageK: [4, 6, 8, 10],
  poolFactor: 4,
  poolMinVolumeUm3: 1e6,
  poolLowresDilateUm: 30,
  poolDilateUm: 7,
};

/** Per-axis sigma in voxels for a sigma in micrometres (dogthresh.sigma_vox). */
export function sigmaVox(sigmaUm: number, voxelSize: Shape): Shape {
  return voxelSize.map((v) => sigmaUm / v) as Shape;
}

/** `dog+s{s}r{r}k{k}`, with p as the decimal separator (dog_tune_report.method_string). */
export function methodString(s: number, r: number, k: number): string {
  const f = (v: number) => String(Number(v.toPrecision(6))).replace(".", "p");
  return `dog+s${f(s)}r${f(r)}k${f(k)}`;
}

/** Parses `dog+s{s}r{r}k{k}` (dogthresh.parse_dog_method), or null. */
export function parseMethod(m: string): { s: number; r: number; k: number } | null {
  const num = "(\\d+(?:p\\d+)?)";
  const match = new RegExp(`^dog\\+s${num}r${num}k${num}$`).exec(m.trim());
  if (!match) return null;
  const [s, r, k] = match.slice(1).map((g) => Number(g.replace("p", ".")));
  return s > 0 && r > 1 ? { s, r, k } : null;
}

// ---- Gaussian blur -------------------------------------------------------------

interface Recursive {
  /** causal numerator, anticausal numerator, denominator (d[0] = 1) */
  n: Float64Array;
  m: Float64Array;
  d: Float64Array;
}

/**
 * Coefficients of a 4th-order recursive Gaussian. The impulse response is
 * Deriche's sum of damped cosines and sines (the constants of ITK's
 * RecursiveGaussianImageFilter); the causal part gives h(n), n >= 0, the
 * anticausal part h(n), n < 0, and both are scaled so the kernel sums to 1.
 */
function recursiveCoefficients(sigma: number): Recursive {
  const [a0, a1, b0, b1, c0, c1, w0, w1] = [1.68, 3.735, 1.783, 1.723, -0.6803, -0.2598, 0.6318, 1.997];
  const h = (t: number) =>
    (a0 * Math.cos((w0 * t) / sigma) + a1 * Math.sin((w0 * t) / sigma)) * Math.exp((-b0 * t) / sigma) +
    (c0 * Math.cos((w1 * t) / sigma) + c1 * Math.sin((w1 * t) / sigma)) * Math.exp((-b1 * t) / sigma);
  const p = [1, -2 * Math.exp(-b0 / sigma) * Math.cos(w0 / sigma), Math.exp((-2 * b0) / sigma)];
  const q = [1, -2 * Math.exp(-b1 / sigma) * Math.cos(w1 / sigma), Math.exp((-2 * b1) / sigma)];
  const d = new Float64Array(5);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) d[i + j] += p[i] * q[j];
  const numerator = (f: (t: number) => number) =>
    Float64Array.from([0, 1, 2, 3], (k) => {
      let acc = 0;
      for (let j = 0; j <= k; j++) acc += d[j] * f(k - j);
      return acc;
    });
  const n = numerator(h);
  const m = numerator((t) => h(t + 1));
  let sum = h(0);
  for (let t = 1; t < 20 * sigma + 50; t++) sum += 2 * h(t);
  for (let k = 0; k < 4; k++) (n[k] /= sum), (m[k] /= sum);
  return { n, m, d };
}

/** Normalised kernel half (index 0 is the centre), truncated at TRUNCATE sigmas as scipy does. */
function kernelHalf(sigma: number): Float64Array {
  const r = Math.floor(TRUNCATE * sigma + 0.5);
  const w = new Float64Array(r + 1);
  let sum = 0;
  for (let i = 0; i <= r; i++) {
    w[i] = Math.exp((-i * i) / (2 * sigma * sigma));
    sum += i ? 2 * w[i] : w[i];
  }
  for (let i = 0; i <= r; i++) w[i] /= sum;
  return w;
}

/** Recursive filters are accurate from here up; below, a direct kernel (few taps anyway). */
const RECURSIVE_MIN_SIGMA = 0.7;

/**
 * Blurs `src` along one axis in place of `dst`: `n` positions `stride` apart,
 * in `outer` groups `groupStride` apart, each a run of `inner` contiguous values.
 * Zero outside the volume.
 */
function blurAxis(
  src: Float32Array,
  dst: Float32Array,
  n: number,
  stride: number,
  inner: number,
  outer: number,
  groupStride: number,
  sigma: number,
) {
  if (sigma <= 0) {
    dst.set(src);
    return;
  }
  if (sigma < RECURSIVE_MIN_SIGMA) {
    const w = kernelHalf(sigma);
    const r = w.length - 1;
    for (let o = 0; o < outer; o++) {
      const g = o * groupStride;
      for (let i = 0; i < n; i++) {
        const out = g + i * stride;
        for (let j = 0; j < inner; j++) dst[out + j] = w[0] * src[out + j];
        for (let k = 1; k <= r; k++) {
          const wk = w[k];
          const lo = i - k >= 0 ? g + (i - k) * stride : -1;
          const hi = i + k < n ? g + (i + k) * stride : -1;
          if (lo >= 0) for (let j = 0; j < inner; j++) dst[out + j] += wk * src[lo + j];
          if (hi >= 0) for (let j = 0; j < inner; j++) dst[out + j] += wk * src[hi + j];
        }
      }
    }
    return;
  }
  const { n: N, m: M, d: D } = recursiveCoefficients(sigma);
  const [n0, n1, n2, n3] = N;
  const [m0, m1, m2, m3] = M;
  const [, d1, d2, d3, d4] = D;
  if (inner === 1) {
    // contiguous lines: one value at a time
    const back = new Float64Array(n);
    for (let o = 0; o < outer; o++) {
      const g = o * groupStride;
      let x1 = 0, x2 = 0, x3 = 0, y1 = 0, y2 = 0, y3 = 0, y4 = 0;
      for (let i = 0; i < n; i++) {
        const x0 = src[g + i * stride];
        const y0 = n0 * x0 + n1 * x1 + n2 * x2 + n3 * x3 - d1 * y1 - d2 * y2 - d3 * y3 - d4 * y4;
        dst[g + i * stride] = y0;
        (x3 = x2), (x2 = x1), (x1 = x0), (y4 = y3), (y3 = y2), (y2 = y1), (y1 = y0);
      }
      x1 = x2 = x3 = y1 = y2 = y3 = y4 = 0;
      let xa = 0; // x(i+1), then shifted down
      for (let i = n - 1; i >= 0; i--) {
        // y-(i) = m0 x(i+1) + m1 x(i+2) + m2 x(i+3) + m3 x(i+4) - sum d y-(i+k)
        const y0 = m0 * xa + m1 * x1 + m2 * x2 + m3 * x3 - d1 * y1 - d2 * y2 - d3 * y3 - d4 * y4;
        back[i] = y0;
        (x3 = x2), (x2 = x1), (x1 = xa), (xa = src[g + i * stride]);
        (y4 = y3), (y3 = y2), (y2 = y1), (y1 = y0);
      }
      for (let i = 0; i < n; i++) dst[g + i * stride] += back[i];
    }
    return;
  }
  // strided axis: whole rows of `inner` values at once (cache friendly). The
  // causal pass reads its history from src and dst; the anticausal pass keeps
  // its last 4 rows in a ring, and is added to dst.
  const ring = new Float32Array(4 * inner);
  for (let o = 0; o < outer; o++) {
    const g = o * groupStride;
    for (let i = 0; i < n; i++) {
      const b = g + i * stride;
      if (i >= 4) {
        const b1 = b - stride, b2 = b1 - stride, b3 = b2 - stride, b4 = b3 - stride;
        for (let j = 0; j < inner; j++)
          dst[b + j] =
            n0 * src[b + j] + n1 * src[b1 + j] + n2 * src[b2 + j] + n3 * src[b3 + j] -
            d1 * dst[b1 + j] - d2 * dst[b2 + j] - d3 * dst[b3 + j] - d4 * dst[b4 + j];
      } else {
        for (let j = 0; j < inner; j++) {
          let y = n0 * src[b + j];
          if (i >= 1) y += n1 * src[b - stride + j] - d1 * dst[b - stride + j];
          if (i >= 2) y += n2 * src[b - 2 * stride + j] - d2 * dst[b - 2 * stride + j];
          if (i >= 3) y += n3 * src[b - 3 * stride + j] - d3 * dst[b - 3 * stride + j];
          dst[b + j] = y;
        }
      }
    }
    ring.fill(0);
    for (let i = n - 1; i >= 0; i--) {
      const b = g + i * stride;
      const t = n - 1 - i; // steps taken; slot t % 4 is written, holding y-(i + 4) until then
      const r0 = (t % 4) * inner, r1 = ((t + 3) % 4) * inner, r2 = ((t + 2) % 4) * inner, r3 = ((t + 1) % 4) * inner;
      // x(i+1..i+4), 0 beyond the end
      const x1 = i + 1 < n ? b + stride : -1, x2 = i + 2 < n ? b + 2 * stride : -1;
      const x3 = i + 3 < n ? b + 3 * stride : -1, x4 = i + 4 < n ? b + 4 * stride : -1;
      if (x4 >= 0) {
        for (let j = 0; j < inner; j++) {
          const y =
            m0 * src[x1 + j] + m1 * src[x2 + j] + m2 * src[x3 + j] + m3 * src[x4 + j] -
            d1 * ring[r1 + j] - d2 * ring[r2 + j] - d3 * ring[r3 + j] - d4 * ring[r0 + j];
          ring[r0 + j] = y;
          dst[b + j] += y;
        }
      } else {
        for (let j = 0; j < inner; j++) {
          let y = -d1 * ring[r1 + j] - d2 * ring[r2 + j] - d3 * ring[r3 + j] - d4 * ring[r0 + j];
          if (x1 >= 0) y += m0 * src[x1 + j];
          if (x2 >= 0) y += m1 * src[x2 + j];
          if (x3 >= 0) y += m2 * src[x3 + j];
          ring[r0 + j] = y;
          dst[b + j] += y;
        }
      }
    }
  }
}

/** Separable Gaussian blur, sigma per axis (voxels, z, y, x), zero outside the volume. */
export function gaussianBlur(data: Float32Array, shape: Shape, sigma: Shape): Float32Array {
  const [nz, ny, nx] = shape;
  let a: Float32Array = data;
  let b: Float32Array = new Float32Array(data.length);
  // x: contiguous lines; y: rows within each plane; z: planes
  blurAxis(a, b, nx, 1, 1, nz * ny, nx, sigma[2]);
  a = b;
  b = new Float32Array(data.length);
  blurAxis(a, b, ny, nx, nx, nz, ny * nx, sigma[1]);
  [a, b] = [b, a];
  blurAxis(a, b, nz, ny * nx, ny * nx, 1, 0, sigma[0]);
  return b;
}

/** The blur of a 1D run of ones (zero outside): the weight normalisation of a block that is all tissue. */
function blurOnes(n: number, sigma: number): Float32Array {
  const ones = new Float32Array(n).fill(1);
  const out = new Float32Array(n);
  blurAxis(ones, out, n, 1, 1, 1, n, sigma);
  return out;
}

/**
 * Gaussian blur using only voxels where `weight` is set: G(I W) / G(W)
 * (dogthresh.normalized_blur), 0 where G(W) is below MIN_WEIGHT.
 */
export function normalizedBlur(img: Float32Array, weight: Uint8Array, shape: Shape, sigma: Shape): Float32Array {
  const [nz, ny, nx] = shape;
  const num = gaussianBlur(maskedCopy(img, weight), shape, sigma);
  let all = true;
  for (let i = 0; i < weight.length && all; i++) all = weight[i] !== 0;
  if (all) {
    // G(W) is separable: a product of 1D profiles
    const [pz, py, px] = [blurOnes(nz, sigma[0]), blurOnes(ny, sigma[1]), blurOnes(nx, sigma[2])];
    for (let z = 0, i = 0; z < nz; z++)
      for (let y = 0; y < ny; y++) {
        const wzy = pz[z] * py[y];
        for (let x = 0; x < nx; x++, i++) {
          const den = wzy * px[x];
          num[i] = den > MIN_WEIGHT ? num[i] / den : 0;
        }
      }
    return num;
  }
  const den = gaussianBlur(Float32Array.from(weight), shape, sigma);
  for (let i = 0; i < num.length; i++) num[i] = den[i] > MIN_WEIGHT ? num[i] / den[i] : 0;
  return num;
}

function maskedCopy(img: Float32Array, weight: Uint8Array): Float32Array {
  const out = new Float32Array(img.length);
  for (let i = 0; i < img.length; i++) out[i] = weight[i] ? img[i] : 0;
  return out;
}

/**
 * Mask-normalised DoG of a block (dogthresh.dog_response): `dog` and the
 * inner-blurred image `g1`, both 0 outside tissue.
 */
export function dogResponse(img: Float32Array, tissue: Uint8Array, shape: Shape, sigma1: Shape, sigma2: Shape) {
  const g1 = normalizedBlur(img, tissue, shape, sigma1);
  const g2 = normalizedBlur(img, tissue, shape, sigma2);
  const dog = new Float32Array(img.length);
  for (let i = 0; i < img.length; i++) {
    if (tissue[i]) dog[i] = g1[i] - g2[i];
    else g1[i] = 0;
  }
  return { dog, g1 };
}

// ---- threshold ------------------------------------------------------------------

/** Median and robust sd (1.4826 MAD) of values (dogthresh.robust_threshold). */
export function robustStats(values: Float32Array): { median: number; sd: number } {
  if (!values.length) return { median: 0, sd: 0 };
  const sorted = Float32Array.from(values).sort();
  const median = middle(sorted);
  const dev = sorted.map((v) => Math.abs(v - median)).sort();
  return { median, sd: MAD_TO_SIGMA * middle(dev) };
}

function middle(sorted: Float32Array): number {
  const n = sorted.length;
  return n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
}

/** Up to `n` values where `mask` is set, evenly through the volume (deterministic). */
export function sampleWhere(values: Float32Array, mask: Uint8Array, n: number): Float32Array {
  let count = 0;
  for (let i = 0; i < mask.length; i++) if (mask[i]) count++;
  const step = Math.max(1, count / n);
  const out = new Float32Array(Math.min(count, Math.ceil(count / step)));
  let k = 0;
  let next = 0;
  let seen = 0;
  for (let i = 0; i < mask.length && k < out.length; i++) {
    if (!mask[i]) continue;
    if (seen >= next) (out[k++] = values[i]), (next += step);
    seen++;
  }
  return out.subarray(0, k);
}

// ---- pools ------------------------------------------------------------------------

/** Offsets (z, y, x) of an ellipsoid of `radiusUm` (dogthresh.ellipsoid), or null if under half a voxel. */
export function ellipsoidOffsets(radiusUm: number, voxelSize: Shape): Shape[] | null {
  const radii = voxelSize.map((v) => radiusUm / v);
  const half = radii.map((r) => Math.floor(r));
  if (half.every((h) => h === 0)) return null;
  const out: Shape[] = [];
  for (let z = -half[0]; z <= half[0]; z++)
    for (let y = -half[1]; y <= half[1]; y++)
      for (let x = -half[2]; x <= half[2]; x++) {
        const d = (z / Math.max(radii[0], 1e-6)) ** 2 + (y / Math.max(radii[1], 1e-6)) ** 2 + (x / Math.max(radii[2], 1e-6)) ** 2;
        if (d <= 1) out.push([z, y, x]);
      }
  return out;
}

/** Binary dilation by a structuring element given as offsets (from surface voxels only). */
export function dilate(mask: Uint8Array, shape: Shape, offsets: Shape[] | null): Uint8Array {
  if (!offsets) return mask;
  const [nz, ny, nx] = shape;
  const out = Uint8Array.from(mask);
  for (let z = 0, i = 0; z < nz; z++)
    for (let y = 0; y < ny; y++)
      for (let x = 0; x < nx; x++, i++) {
        if (!mask[i]) continue;
        // inside voxels add nothing their neighbours do not
        if (x > 0 && x < nx - 1 && y > 0 && y < ny - 1 && z > 0 && z < nz - 1 && mask[i - 1] && mask[i + 1] && mask[i - nx] && mask[i + nx] && mask[i - nx * ny] && mask[i + nx * ny])
          continue;
        for (const [dz, dy, dx] of offsets) {
          const zz = z + dz, yy = y + dy, xx = x + dx;
          if (zz >= 0 && zz < nz && yy >= 0 && yy < ny && xx >= 0 && xx < nx) out[(zz * ny + yy) * nx + xx] = 1;
        }
      }
  return out;
}

/** 6-connected components: labels (Int32, 0 background) and sizes (index = label). */
export function label6(mask: Uint8Array, shape: Shape): { labels: Int32Array; sizes: number[] } {
  const [nz, ny, nx] = shape;
  const labels = new Int32Array(mask.length);
  const queue = new Int32Array(mask.length);
  const sizes = [0];
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || labels[start]) continue;
    const label = sizes.length;
    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    labels[start] = label;
    while (head < tail) {
      const i = queue[head++];
      const x = i % nx;
      const y = Math.floor(i / nx) % ny;
      const z = Math.floor(i / (nx * ny));
      if (x > 0 && mask[i - 1] && !labels[i - 1]) (labels[i - 1] = label), (queue[tail++] = i - 1);
      if (x < nx - 1 && mask[i + 1] && !labels[i + 1]) (labels[i + 1] = label), (queue[tail++] = i + 1);
      if (y > 0 && mask[i - nx] && !labels[i - nx]) (labels[i - nx] = label), (queue[tail++] = i - nx);
      if (y < ny - 1 && mask[i + nx] && !labels[i + nx]) (labels[i + nx] = label), (queue[tail++] = i + nx);
      const p = nx * ny;
      if (z > 0 && mask[i - p] && !labels[i - p]) (labels[i - p] = label), (queue[tail++] = i - p);
      if (z < nz - 1 && mask[i + p] && !labels[i + p]) (labels[i + p] = label), (queue[tail++] = i + p);
    }
    sizes.push(tail);
  }
  return { labels, sizes };
}

/** Number of 6-connected components (scipy.ndimage.label's default), without keeping labels. */
export function countComponents(mask: Uint8Array, shape: Shape): number {
  return label6(mask, shape).sizes.length - 1;
}

/** Block means over `factor` voxels per axis (partial blocks at the end are averaged too). */
export function blockMean(data: Float32Array, shape: Shape, factor: Shape): { data: Float32Array; shape: Shape } {
  const out = shape.map((n, a) => Math.ceil(n / factor[a])) as Shape;
  const [nz, ny, nx] = shape;
  const sum = new Float64Array(out[0] * out[1] * out[2]);
  const cnt = new Uint32Array(sum.length);
  for (let z = 0, i = 0; z < nz; z++) {
    const oz = Math.floor(z / factor[0]);
    for (let y = 0; y < ny; y++) {
      const oy = Math.floor(y / factor[1]);
      const row = (oz * out[1] + oy) * out[2];
      for (let x = 0; x < nx; x++, i++) {
        const o = row + Math.floor(x / factor[2]);
        sum[o] += data[i];
        cnt[o]++;
      }
    }
  }
  return { data: Float32Array.from(sum, (s, i) => s / cnt[i]), shape: out };
}

/**
 * Low-resolution pool mask (dogthresh.pool_mask_lowres): components of
 * `lowres > poolThresh` larger than `minVolumeUm3`, dilated by `dilateUm`.
 */
export function poolMaskLowres(lowres: Float32Array, shape: Shape, voxelSize: Shape, poolThresh: number, minVolumeUm3: number, dilateUm: number): Uint8Array {
  const bright = Uint8Array.from(lowres, (v) => (v > poolThresh ? 1 : 0));
  const { labels, sizes } = label6(bright, shape);
  const voxVol = voxelSize[0] * voxelSize[1] * voxelSize[2];
  const big = sizes.map((n, l) => l > 0 && n * voxVol > minVolumeUm3);
  if (!big.some(Boolean)) return new Uint8Array(lowres.length);
  const pool = Uint8Array.from(labels, (l) => (big[l] ? 1 : 0));
  return dilate(pool, shape, ellipsoidOffsets(dilateUm, voxelSize));
}

/**
 * Pool exclusion at full resolution (dogthresh.segment_block): the upsampled
 * low-resolution pool, restricted to `g1 > poolThresh`, dilated by `dilateUm`.
 */
export function poolMaskFull(poolUp: Uint8Array, g1: Float32Array, shape: Shape, voxelSize: Shape, poolThresh: number, dilateUm: number): Uint8Array {
  const pool = new Uint8Array(g1.length);
  let any = false;
  for (let i = 0; i < pool.length; i++) if (poolUp[i] && g1[i] > poolThresh) (pool[i] = 1), (any = true);
  return any ? dilate(pool, shape, ellipsoidOffsets(dilateUm, voxelSize)) : pool;
}

// ---- grids -------------------------------------------------------------------------

/**
 * Factors zarrnii's downsample_near_isotropic applies at a level: an axis finer
 * than the coarsest by a factor of 2 or more is averaged down by the nearest
 * power of 2, but only when exactly one axis needs it.
 */
export function nearIsotropicFactors(voxelSize: Shape): Shape {
  const max = Math.max(...voxelSize);
  const f = voxelSize.map((v) => {
    if (v >= max) return 1;
    const level = Math.floor(Math.log2(Math.round(max / v)));
    return level > 0 ? 2 ** level : 1;
  }) as Shape;
  return f.filter((x) => x > 1).length === 1 ? f : [1, 1, 1];
}
