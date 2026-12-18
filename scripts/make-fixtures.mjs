// Small synthetic images for CI: the same volume as an Imaris .ims file and an
// OME-Zarr folder (NGFF 0.4, Zarr v2, uncompressed chunks), so the browser
// smoke test needs no lab data.
//   node scripts/make-fixtures.mjs OUT_DIR
// Writes OUT_DIR/synthetic.ims and OUT_DIR/synthetic.ome.zarr.
//
// The volume: 2 channels of uint16, z × y × x = 48 × 80 × 64 at 20 µm, an
// ellipsoid "brain" with a gradient along y and some bright spots, plus a level
// at half size. Deterministic, so runs are comparable.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import h5wasm from "h5wasm/node";

const out = process.argv[2];
if (!out) {
  console.error("usage: node scripts/make-fixtures.mjs OUT_DIR");
  process.exit(2);
}
mkdirSync(out, { recursive: true });

const SHAPE = [48, 80, 64]; // z, y, x
const VOXEL_UM = 20;
const CHANNELS = ["YoPro", "Abeta"];

function makeVolume(channel) {
  const [nz, ny, nx] = SHAPE;
  const v = new Uint16Array(nz * ny * nx);
  // a fixed pseudo-random generator for the spots
  let seed = 12345 + channel;
  const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const spots = Array.from({ length: 40 }, () => [rand() * nz, rand() * ny, rand() * nx]);
  for (let z = 0; z < nz; z++)
    for (let y = 0; y < ny; y++)
      for (let x = 0; x < nx; x++) {
        // ellipsoid, a bit off centre so that orientation matters
        const r = ((z - nz * 0.5) / (nz * 0.4)) ** 2 + ((y - ny * 0.45) / (ny * 0.42)) ** 2 + ((x - nx * 0.5) / (nx * 0.4)) ** 2;
        let val = 100; // background
        if (r < 1) val += 1000 + 1500 * (y / ny) * (channel ? 0.5 : 1);
        for (const [sz, sy, sx] of spots) {
          const d2 = (z - sz) ** 2 + (y - sy) ** 2 + (x - sx) ** 2;
          if (d2 < 9) val += 8000 * Math.exp(-d2 / 2);
        }
        v[(z * ny + y) * nx + x] = Math.min(65535, Math.round(val));
      }
  return v;
}

/** Half size by 2×2×2 means (shapes here are even). */
function downsample(v, [nz, ny, nx]) {
  const [mz, my, mx] = [nz / 2, ny / 2, nx / 2];
  const o = new Uint16Array(mz * my * mx);
  for (let z = 0; z < mz; z++)
    for (let y = 0; y < my; y++)
      for (let x = 0; x < mx; x++) {
        let s = 0;
        for (let dz = 0; dz < 2; dz++)
          for (let dy = 0; dy < 2; dy++)
            for (let dx = 0; dx < 2; dx++) s += v[((2 * z + dz) * ny + 2 * y + dy) * nx + 2 * x + dx];
        o[(z * my + y) * mx + x] = Math.round(s / 8);
      }
  return { data: o, shape: [mz, my, mx] };
}

const levels = CHANNELS.map((_, c) => {
  const l0 = { data: makeVolume(c), shape: SHAPE };
  return [l0, downsample(l0.data, l0.shape)];
}); // [channel][level]

// --- Imaris: attribute strings are arrays of single characters, as Imaris writes them
await h5wasm.ready;
const imsPath = join(out, "synthetic.ims");
rmSync(imsPath, { force: true });
const f = new h5wasm.File(imsPath, "w");
const attr = (g, k, s) => g.create_attribute(k, [...String(s)], [String(s).length], "S1");
const info = f.create_group("DataSetInfo");
const image = info.create_group("Image");
const [nz, ny, nx] = SHAPE;
for (const [i, n] of [nx, ny, nz].entries()) {
  attr(image, `ExtMin${i}`, 0);
  attr(image, `ExtMax${i}`, n * VOXEL_UM);
}
attr(image, "Unit", "um");
attr(image, "Name", "synthetic");
attr(info.create_group("ImarisDataSet"), "Creator", "Imaris Viewer x64");
CHANNELS.forEach((name, c) => attr(info.create_group(`Channel ${c}`), "Name", name));
const ds = f.create_group("DataSet");
for (let l = 0; l < 2; l++) {
  const tp = ds.create_group(`ResolutionLevel ${l}`).create_group("TimePoint 0");
  CHANNELS.forEach((_, c) => {
    const { data, shape } = levels[c][l];
    const ch = tp.create_group(`Channel ${c}`);
    ["X", "Y", "Z"].forEach((a, i) => attr(ch, `ImageSize${a}`, shape[2 - i]));
    ch.create_dataset({ name: "Data", data, shape, dtype: "<H", chunks: [16, 32, 32], compression: "gzip", compression_opts: 2 });
  });
}
f.close();
console.log("wrote", imsPath);

// --- OME-Zarr folder, NGFF 0.4 on Zarr v2, one chunk per level and channel
const zarrPath = join(out, "synthetic.ome.zarr");
rmSync(zarrPath, { recursive: true, force: true });
mkdirSync(zarrPath);
const json = (p, o) => writeFileSync(p, JSON.stringify(o, null, 1));
json(join(zarrPath, ".zgroup"), { zarr_format: 2 });
json(join(zarrPath, ".zattrs"), {
  multiscales: [
    {
      version: "0.4",
      axes: [
        { name: "c", type: "channel" },
        { name: "z", type: "space", unit: "micrometer" },
        { name: "y", type: "space", unit: "micrometer" },
        { name: "x", type: "space", unit: "micrometer" },
      ],
      datasets: [0, 1].map((l) => ({
        path: String(l),
        coordinateTransformations: [{ type: "scale", scale: [1, ...Array(3).fill(VOXEL_UM * 2 ** l)] }],
      })),
    },
  ],
  omero: { channels: CHANNELS.map((label, c) => ({ label, color: c ? "FF00FF" : "00FF00" })) },
  xyz_orientation: "RAI",
});
for (let l = 0; l < 2; l++) {
  const shape = levels[0][l].shape;
  const dir = join(zarrPath, String(l));
  mkdirSync(dir);
  json(join(dir, ".zarray"), {
    zarr_format: 2,
    shape: [CHANNELS.length, ...shape],
    chunks: [1, ...shape],
    dtype: "<u2",
    compressor: null,
    fill_value: 0,
    order: "C",
    filters: null,
    dimension_separator: "/",
  });
  CHANNELS.forEach((_, c) => {
    const chunkDir = join(dir, String(c), "0", "0");
    mkdirSync(chunkDir, { recursive: true });
    const { data } = levels[c][l];
    writeFileSync(join(chunkDir, "0"), new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  });
}
console.log("wrote", zarrPath);
