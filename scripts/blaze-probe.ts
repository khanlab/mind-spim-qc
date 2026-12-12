// Reads a Blaze folder with the browser code (node file handles instead of File):
//   npx tsx scripts/blaze-probe.ts FOLDER [plane]
// Prints the layout of the first tile file and statistics of one plane.
import { open, readdir } from "node:fs/promises";
import { parseOme, placeTiles, scanBlazeFolder } from "../src/stitch/blaze";
import { planeStats } from "../src/stitch/montage";
import { readHeader, readIfd, readPlane, stackLayout, type ByteSource } from "../src/stitch/tiff";

const [dir, planeArg] = process.argv.slice(2);
const files = scanBlazeFolder(await readdir(dir));
const first = [...files.files.values()][0];
const fh = await open(`${dir}/${first}`);
const size = (await fh.stat()).size;
let reads = 0;
const src: ByteSource = {
  size,
  async read(o, n) {
    reads++;
    const b = Buffer.alloc(n);
    await fh.read(b, 0, n, o);
    return b.buffer.slice(b.byteOffset, b.byteOffset + n);
  },
};
let t = performance.now();
const h = await readHeader(src);
const ome = parseOme((await readIfd(src, h, h.firstIfd, true)).description ?? "");
const layout = await stackLayout(src, ome.sizeZ);
console.log(JSON.stringify({ first, tiles: [files.tilesX.length, files.tilesY.length], channels: files.channels, missing: files.missing.length, ome: { ...ome, positions: ome.positions.size }, pages: layout.pages, regular: layout.regular, start: [0, 1, 2, layout.pages - 1].map((k) => layout.planeStart(k)), reads, ms: Math.round(performance.now() - t) }));
const { tiles, height, width } = placeTiles(files, ome);
console.log("mosaic", height, "x", width, "tiles", tiles.length);
const k = Number(planeArg ?? Math.floor(layout.pages / 2));
t = performance.now();
const plane = await readPlane(src, layout, k);
console.log("plane", k, planeStats(plane), "first values", Array.from(plane.slice(0, 4)), Math.round(performance.now() - t), "ms");
await fh.close();
