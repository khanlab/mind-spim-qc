/**
 * DoG parameter grid on one full-resolution patch of an image in Node, with the app's code.
 *   npx tsx scripts/dog-probe.ts <image.ims|folder.ome.zarr> [channel=0] [z,y,x level-0 voxel | bright | dim] [level=0] [brain|patch] [norm]
 * Without a place, the brightest site of the tissue (as the zooms choose it).
 */
import h5wasm from "h5wasm/node";
import { FileSystemStore } from "@zarrita/storage";
import { ImsReader } from "../src/readers/ims";
import { OmeZarrReader } from "../src/readers/omezarr";
import { readPlan, type ImageReader } from "../src/readers/types";
import { analyseChannel, chooseSites } from "../src/analysis/channel";
import { DEFAULT_DOG_OPTIONS, runDog } from "../src/analysis/segtune";
import { methodString } from "../src/analysis/dog";
import type { Shape } from "../src/analysis/mask";

const [path, chArg, placeArg, levelArg, unitsArg, normArg] = process.argv.slice(2);
let reader: ImageReader;
if (path.endsWith(".ims")) {
  await h5wasm.ready;
  reader = new ImsReader(new h5wasm.File(path, "r"), path);
} else reader = await OmeZarrReader.open(new FileSystemStore(path) as any, path);
const channel = Number(chArg ?? 0);
const plan = readPlan(reader.info);
let t = performance.now();
const overview = await reader.read(plan, channel, () => {});
const a = analyseChannel(overview, plan);
console.log(`overview level ${plan.level} in ${((performance.now() - t) / 1000).toFixed(1)} s`);
let level0: Shape;
if (placeArg && /^\d+,\d+,\d+$/.test(placeArg)) level0 = placeArg.split(",").map(Number) as Shape;
else {
  const sites = chooseSites(a, reader, 1, 1);
  const site = sites.find((s) => s.label.toLowerCase().startsWith(placeArg ?? "bright")) ?? sites[0];
  level0 = site.level0;
  console.log(`site ${site.label}`);
}
const tissue = { plan: a.plan, mask: a.mask };
t = performance.now();
const { patch: r, options, scales, blocks } = await runDog(reader, tissue, level0, channel, { ...DEFAULT_DOG_OPTIONS, s: [2, 4, 6], level: Number(levelArg ?? 0), normalize: normArg === "norm" }, (unitsArg ?? "brain") as "brain" | "patch");
if (blocks.length) console.log(`k units from ${blocks.length} blocks at ${blocks.map((b) => b.join(",")).join(" ")}`);
const total = performance.now() - t;
const f = (v: number, d = 2) => v.toFixed(d);
console.log(
  `patch at ${level0} (level-0 z,y,x): level ${r.box.level}, ${r.shape} voxels of ${r.voxelSize.map((v) => f(v))} um, margin ${r.margin}; ` +
    `tissue ${f(r.tissueFraction * 100, 0)}%; patch tissue median ${f(r.tissueMedian, 1)}; read ${f(r.readMs / 1000, 1)} s, total ${f(total / 1000, 1)} s`,
);
if (r.levelNote) console.log(r.levelNote);
console.log(`k: ${options.k.join(" ")}`);
for (const s of scales) {
  console.log(
    `s=${s.s} k units (${s.kUnits}) median ${f(s.median, 3)} sd ${f(s.sd, 3)}; patch alone median ${f(s.patchStats.median, 3)} sd ${f(s.patchStats.sd, 3)}; pool ${s.pool ? s.pool.reduce((p, q) => p + q, 0) : 0} vox, ${f(s.ms / 1000, 1)} s\n` +
      `   objects/mm3 ${s.objectsPerMm3.map((v) => f(v, 0)).join(" ")}\n` +
      `   vol frac %  ${s.volumeFraction.map((v) => f(v * 100, 2)).join(" ")}`,
  );
}
console.log(`e.g. ${methodString(3, options.ratio, 6)}`);
