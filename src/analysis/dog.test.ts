import { describe, expect, it } from "vitest";
import type { Shape } from "./mask";
import {
  blockMean,
  countComponents,
  dilate,
  dogResponse,
  ellipsoidOffsets,
  gaussianBlur,
  methodString,
  nearIsotropicFactors,
  normalizedBlur,
  parseMethod,
  poolMaskLowres,
  robustStats,
  sampleWhere,
} from "./dog";
import { crop, thresholdMask } from "./segtune";

let seed = 11;
const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const gaussNoise = () => Math.sqrt(-2 * Math.log(rand() + 1e-12)) * Math.cos(2 * Math.PI * rand());

/** scipy.ndimage.gaussian_filter(mode="constant", truncate=4), directly. */
function referenceBlur(data: Float32Array, shape: Shape, sigma: Shape): Float64Array {
  let src = Float64Array.from(data);
  const strides = [shape[1] * shape[2], shape[2], 1];
  for (let a = 2; a >= 0; a--) {
    const s = sigma[a];
    if (s <= 0) continue;
    const r = Math.floor(4 * s + 0.5);
    const w = Array.from({ length: 2 * r + 1 }, (_, i) => Math.exp(-((i - r) ** 2) / (2 * s * s)));
    const sum = w.reduce((p, q) => p + q, 0);
    const dst = new Float64Array(src.length);
    for (let i = 0; i < src.length; i++) {
      const pos = Math.floor(i / strides[a]) % shape[a];
      let acc = 0;
      for (let k = -r; k <= r; k++) if (pos + k >= 0 && pos + k < shape[a]) acc += (w[k + r] / sum) * src[i + k * strides[a]];
      dst[i] = acc;
    }
    src = dst;
  }
  return src;
}

describe("gaussianBlur", () => {
  it("matches a truncated kernel with zero boundaries, small and large sigmas", () => {
    const shape: Shape = [20, 30, 40];
    const data = Float32Array.from({ length: 20 * 30 * 40 }, () => 100 + 20 * gaussNoise());
    for (const sigma of [
      [0.4, 1.2, 1.2],
      [0.8, 3, 3],
      [3, 8, 8],
    ] as Shape[]) {
      const got = gaussianBlur(data, shape, sigma);
      const want = referenceBlur(data, shape, sigma);
      let err = 0;
      let max = 0;
      for (let i = 0; i < got.length; i++) (err = Math.max(err, Math.abs(got[i] - want[i]))), (max = Math.max(max, want[i]));
      expect(err / max).toBeLessThan(2e-3);
    }
  });

  it("normalises by the blurred mask (no rim at the tissue edge)", () => {
    const shape: Shape = [16, 24, 24];
    const img = new Float32Array(16 * 24 * 24);
    const tissue = new Uint8Array(img.length);
    for (let i = 0; i < img.length; i++) if (i % 24 < 12) (tissue[i] = 1), (img[i] = 50);
    const out = normalizedBlur(img, tissue, shape, [1, 3, 3]);
    for (let i = 0; i < img.length; i++) if (tissue[i]) expect(out[i]).toBeCloseTo(50, 3);
    // all tissue: the separable shortcut, flat at the block edges too
    const all = normalizedBlur(new Float32Array(img.length).fill(7), new Uint8Array(img.length).fill(1), shape, [1, 3, 3]);
    for (const v of all) expect(v).toBeCloseTo(7, 4);
  });
});

describe("dog", () => {
  it("finds blobs above k robust sd and counts them", () => {
    const shape: Shape = [40, 64, 64];
    const vs: Shape = [2, 1, 1];
    const n = 40 * 64 * 64;
    const img = Float32Array.from({ length: n }, () => 100 + 5 * gaussNoise());
    const centres: Shape[] = [
      [10, 16, 16],
      [10, 48, 48],
      [30, 16, 48],
      [30, 48, 16],
    ];
    for (let z = 0, i = 0; z < 40; z++)
      for (let y = 0; y < 64; y++)
        for (let x = 0; x < 64; x++, i++)
          for (const c of centres) img[i] += 60 * Math.exp(-(((z - c[0]) * vs[0]) ** 2 + (y - c[1]) ** 2 + (x - c[2]) ** 2) / (2 * 3 * 3));
    const tissue = new Uint8Array(n).fill(1);
    const { dog } = dogResponse(img, tissue, shape, [1.5, 3, 3], [6, 12, 12]);
    const { median, sd } = robustStats(sampleWhere(dog, tissue, 1e5));
    const mask = thresholdMask(dog, tissue, median + 6 * sd);
    expect(countComponents(mask, shape)).toBe(4);
    // the noise alone gives nothing at k = 6
    const noise = Float32Array.from({ length: n }, () => 100 + 5 * gaussNoise());
    const d2 = dogResponse(noise, tissue, shape, [1.5, 3, 3], [6, 12, 12]).dog;
    const st = robustStats(d2);
    expect(countComponents(thresholdMask(d2, tissue, st.median + 6 * st.sd), shape)).toBe(0);
  });

  it("robust stats of a normal sample", () => {
    const v = Float32Array.from({ length: 50000 }, () => 3 + 2 * gaussNoise());
    const { median, sd } = robustStats(v);
    expect(median).toBeCloseTo(3, 1);
    expect(sd).toBeCloseTo(2, 1);
  });
});

describe("method strings", () => {
  it("round-trips with p as the decimal separator", () => {
    expect(methodString(3, 4, 6)).toBe("dog+s3r4k6");
    expect(methodString(2.5, 4, 6.5)).toBe("dog+s2p5r4k6p5");
    expect(parseMethod("dog+s2p5r4k6")).toEqual({ s: 2.5, r: 4, k: 6 });
    expect(parseMethod("dog+s3r1k6")).toBeNull();
    expect(parseMethod("otsu+k3i2")).toBeNull();
  });
});

describe("grids and masks", () => {
  it("averages one finer axis near-isotropic, as zarrnii", () => {
    expect(nearIsotropicFactors([1, 4, 4])).toEqual([4, 1, 1]);
    expect(nearIsotropicFactors([2.75, 0.975, 0.975])).toEqual([1, 1, 1]); // two finer axes: left alone
    expect(nearIsotropicFactors([2, 2, 2])).toEqual([1, 1, 1]);
    const m = blockMean(Float32Array.from([1, 3, 5, 7, 9]), [5, 1, 1], [2, 1, 1]);
    expect([...m.data]).toEqual([2, 6, 9]);
  });

  it("dilates by an ellipsoid and finds large pools", () => {
    const shape: Shape = [9, 9, 9];
    const mask = new Uint8Array(729);
    mask[(4 * 9 + 4) * 9 + 4] = 1;
    const d = dilate(mask, shape, ellipsoidOffsets(2, [1, 1, 1]));
    expect(d.reduce((a, b) => a + b, 0)).toBe(33); // voxels within radius 2
    expect(ellipsoidOffsets(0.4, [1, 1, 1])).toBeNull();
    const low = new Float32Array(729);
    for (let i = 0; i < 729; i++) if (Math.floor(i / 81) < 3) low[i] = 10; // a slab of 243 voxels
    low[(7 * 9 + 7) * 9 + 7] = 10; // a single bright voxel
    const pool = poolMaskLowres(low, shape, [10, 10, 10], 5, 1e5, 0);
    expect(pool.reduce((a, b) => a + b, 0)).toBe(243);
  });

  it("crops", () => {
    const data = Float32Array.from({ length: 4 * 5 * 6 }, (_, i) => i);
    const c = crop(data, [4, 5, 6], [1, 2, 3], [2, 2, 2]);
    expect([...c]).toEqual([45, 46, 51, 52, 75, 76, 81, 82]);
  });
});
