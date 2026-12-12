/** Downsampled tiles placed at their stage positions, and per-tile intensity statistics. */

export interface PlaneStats {
  mean: number;
  p999: number;
  max: number;
  /** fraction of pixels at 65535 */
  saturated: number;
}

const hist = new Uint32Array(65536);

export function planeStats(a: Uint16Array): PlaneStats {
  hist.fill(0);
  let sum = 0;
  let max = 0;
  for (let i = 0; i < a.length; i++) {
    const v = a[i];
    hist[v]++;
    sum += v;
    if (v > max) max = v;
  }
  const target = a.length * 0.999;
  let acc = 0;
  let p999 = 0;
  for (let v = 0; v < 65536; v++) {
    acc += hist[v];
    if (acc >= target) {
      p999 = v;
      break;
    }
  }
  return { mean: a.length ? sum / a.length : 0, p999, max, saturated: a.length ? hist[65535] / a.length : 0 };
}

/** Block mean by an integer factor; the last row/column of blocks may be partial. */
export function downsample(a: Uint16Array | Float32Array, height: number, width: number, f: number): { data: Float32Array; height: number; width: number } {
  const h = Math.ceil(height / f);
  const w = Math.ceil(width / f);
  const sum = new Float32Array(h * w);
  const cnt = new Uint16Array(h * w);
  for (let y = 0; y < height; y++) {
    const row = Math.floor(y / f) * w;
    for (let x = 0; x < width; x++) {
      const o = row + Math.floor(x / f);
      sum[o] += a[y * width + x];
      cnt[o]++;
    }
  }
  for (let i = 0; i < sum.length; i++) sum[i] /= cnt[i];
  return { data: sum, height: h, width: w };
}

export interface PlacedTile {
  row: number; // full-resolution pixels
  col: number;
  /** parity of the tile in the grid, for the alternating-colour overlap check */
  odd: boolean;
  image: { data: Float32Array; height: number; width: number } | null;
}

/**
 * Montage at 1/f resolution. Tiles are averaged where they overlap, separately for the two
 * parities (`even`, `odd`), so overlaps can be shown in two colours.
 */
export function compose(tiles: PlacedTile[], height: number, width: number, f: number) {
  const H = Math.ceil(height / f);
  const W = Math.ceil(width / f);
  const sums = [new Float32Array(H * W), new Float32Array(H * W)];
  const counts = [new Uint16Array(H * W), new Uint16Array(H * W)];
  for (const t of tiles) {
    if (!t.image) continue;
    const p = t.odd ? 1 : 0;
    const r0 = Math.round(t.row / f);
    const c0 = Math.round(t.col / f);
    const { data, height: th, width: tw } = t.image;
    for (let y = 0; y < th; y++) {
      const r = r0 + y;
      if (r < 0 || r >= H) continue;
      for (let x = 0; x < tw; x++) {
        const c = c0 + x;
        if (c < 0 || c >= W) continue;
        sums[p][r * W + c] += data[y * tw + x];
        counts[p][r * W + c]++;
      }
    }
  }
  return { height: H, width: W, sums, counts };
}

export type Montage = ReturnType<typeof compose>;

/** Percentile window over the covered pixels of a montage. */
export function autoWindow(m: Montage, lo = 0.005, hi = 0.995): [number, number] {
  const vals: number[] = [];
  const step = Math.max(1, Math.floor((m.height * m.width) / 200_000));
  for (let i = 0; i < m.height * m.width; i += step) {
    const n = m.counts[0][i] + m.counts[1][i];
    if (n) vals.push((m.sums[0][i] + m.sums[1][i]) / n);
  }
  if (!vals.length) return [0, 1];
  vals.sort((a, b) => a - b);
  const a = vals[Math.floor(lo * (vals.length - 1))];
  const b = vals[Math.floor(hi * (vals.length - 1))];
  return [a, b > a ? b : a + 1];
}

/** RGBA pixels: grey (`average`) or even tiles magenta / odd tiles green (`parity`). */
export function renderMontage(m: Montage, window: [number, number], mode: "average" | "parity"): ImageData {
  const img = new ImageData(m.width, m.height);
  const [lo, hi] = window;
  const scale = 255 / (hi - lo);
  const g = (v: number) => Math.max(0, Math.min(255, (v - lo) * scale));
  for (let i = 0; i < m.width * m.height; i++) {
    const n0 = m.counts[0][i];
    const n1 = m.counts[1][i];
    const o = i * 4;
    img.data[o + 3] = 255;
    if (!n0 && !n1) {
      img.data[o] = img.data[o + 1] = img.data[o + 2] = 24;
      continue;
    }
    if (mode === "average") {
      const v = g((m.sums[0][i] + m.sums[1][i]) / (n0 + n1));
      img.data[o] = img.data[o + 1] = img.data[o + 2] = v;
    } else {
      const a = n0 ? g(m.sums[0][i] / n0) : 0;
      const b = n1 ? g(m.sums[1][i] / n1) : 0;
      img.data[o] = a;
      img.data[o + 1] = b;
      img.data[o + 2] = a;
    }
  }
  return img;
}
