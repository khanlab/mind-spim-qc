/** Consistency checks of a Blaze acquisition folder before it is stitched. */

import type { BlazeFiles, OmeInfo } from "./blaze";
import type { Measurement } from "./measurement";

export type Level = "ok" | "warn" | "error" | "info";

export interface Check {
  level: Level;
  text: string;
}

export interface CheckInput {
  files: BlazeFiles;
  ome: OmeInfo | null;
  measurement: Measurement | null;
  /** file sizes by name */
  sizes: Map<string, number>;
  /** smallest size a complete z-stack file can have (from the first file's layout) */
  minimumSize: number | null;
  unplaced: string[];
}

const close = (a: number, b: number, rel = 0.01) => Math.abs(a - b) <= rel * Math.max(Math.abs(a), Math.abs(b));

export function checkAcquisition(x: CheckInput): Check[] {
  const out: Check[] = [];
  const { files: f, ome, measurement: m } = x;
  const nTiles = f.tilesX.length * f.tilesY.length;

  if (f.perPlane)
    out.push({ level: "error", text: "One file per plane (…_xyz-Table Z####.ome.tif): spimprep only reads one z-stack file per tile and channel." });
  if (!f.files.size) {
    out.push({ level: "error", text: "No Blaze tile files (…_Blaze[NN x NN]_CNN.ome.tif) in this folder." });
    return out;
  }
  if (f.prefixes.length > 1)
    out.push({ level: "warn", text: `${f.prefixes.length} acquisitions in one folder; showing “${f.prefix}”. spimprep needs one acquisition per folder.` });
  if (f.missing.length)
    out.push({ level: "error", text: `${f.missing.length} tile file(s) missing, e.g. ${f.missing[0]}` });
  else out.push({ level: "ok", text: `${nTiles} tiles (${f.tilesX.length} × ${f.tilesY.length}) × ${f.channels.length} channels, no files missing.` });

  // truncated or unequal files (e.g. an interrupted copy)
  // sizes vary by a few bytes (OME-XML text); a plane's worth or more is a real difference
  const sizes = [...f.files.values()].map((n) => x.sizes.get(n) ?? 0);
  const common = mode(sizes);
  const tolerance = ome ? ome.sizeX * ome.sizeY * 2 : 0;
  const odd = [...f.files.values()].filter((n) => Math.abs((x.sizes.get(n) ?? 0) - common) >= Math.max(1, tolerance));
  const short = x.minimumSize ? [...f.files.values()].filter((n) => (x.sizes.get(n) ?? 0) < x.minimumSize!) : [];
  if (short.length) out.push({ level: "error", text: `${short.length} file(s) too small for their planes (truncated copy?), e.g. ${short[0]}` });
  else if (odd.length) out.push({ level: "warn", text: `${odd.length} file(s) differ in size from the others, e.g. ${odd[0]}` });
  else out.push({ level: "ok", text: "All tile files are complete (same size within a few bytes)." });

  if (ome) {
    if (ome.pixelType && ome.pixelType !== "uint16") out.push({ level: "error", text: `Pixel type ${ome.pixelType}; expected uint16.` });
    if (ome.sizeC !== f.channels.length)
      out.push({ level: "warn", text: `OME metadata lists ${ome.sizeC} channels, the folder has ${f.channels.length}.` });
    if (x.unplaced.length) out.push({ level: "error", text: `${x.unplaced.length} tile(s) without a stage position in the OME TileConfiguration, e.g. ${x.unplaced[0]}` });
  }

  if (!m) {
    out.push({ level: f.measurementInfo ? "warn" : "info", text: f.measurementInfo ? "measurementInfo.txt could not be read." : "No measurementInfo.txt in the folder." });
    return out;
  }
  // the first index in the filenames steps the stage in Y, the second in X
  if (m.stepsY !== null && m.stepsX !== null) {
    const ok = m.stepsY === f.tilesX.length && m.stepsX === f.tilesY.length;
    out.push({
      level: ok ? "ok" : "warn",
      text: ok
        ? `Tile grid matches measurementInfo (${m.stepsY} Y × ${m.stepsX} X stage steps).`
        : `measurementInfo has ${m.stepsY} Y × ${m.stepsX} X stage steps; the files have ${f.tilesX.length} × ${f.tilesY.length} tiles.`,
    });
  }
  if (ome) {
    if (m.z.steps !== null && m.z.steps !== ome.sizeZ)
      out.push({ level: "warn", text: `measurementInfo has ${m.z.steps} z steps; the files have ${ome.sizeZ} planes.` });
    if (m.imagePx.x !== null && m.imagePx.y !== null && (m.imagePx.x !== ome.sizeX || m.imagePx.y !== ome.sizeY))
      out.push({ level: "warn", text: `measurementInfo image size ${m.imagePx.x} × ${m.imagePx.y}; the files are ${ome.sizeX} × ${ome.sizeY}.` });
    if (m.pixelUm.x !== null && !close(m.pixelUm.x, ome.physical.x))
      out.push({ level: "warn", text: `Pixel size ${m.pixelUm.x} µm in measurementInfo, ${ome.physical.x} µm in the OME metadata.` });
    if (m.pixelUm.z !== null && !close(Math.abs(m.pixelUm.z), Math.abs(ome.physical.z)))
      out.push({ level: "warn", text: `z step ${m.pixelUm.z} µm in measurementInfo, ${ome.physical.z} µm in the OME metadata.` });
    if (m.channels.length && m.channels.length !== f.channels.length)
      out.push({ level: "warn", text: `measurementInfo lists ${m.channels.length} lasers/channels; the folder has ${f.channels.length}.` });
  }
  if (m.z.stepUm !== null && m.z.stepUm < 0)
    out.push({ level: "info", text: `The z stage moved in negative steps (${m.z.stepUm} µm): plane 0 is at the top of the stack (${m.z.start} µm).` });
  return out;
}

function mode(xs: number[]): number {
  const c = new Map<number, number>();
  for (const v of xs) c.set(v, (c.get(v) ?? 0) + 1);
  let best = 0;
  let n = -1;
  for (const [v, k] of c) if (k > n) [best, n] = [v, k];
  return best;
}

export function formatBytes(b: number): string {
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (b >= 1000 && i < u.length - 1) {
    b /= 1000;
    i++;
  }
  return `${b.toFixed(b < 10 && i ? 1 : 0)} ${u[i]}`;
}

/**
 * Disk space a spimprep run needs, as fractions of the raw size, measured on one whole brain
 * (1.1 TB raw: work 1.0 TB, OME-Zarr 318 GB, .ims 393 GB).
 */
export function diskEstimate(rawBytes: number, format: "ome_zarr" | "imaris" | "both"): { work: number; output: number } {
  const work = 0.92 * rawBytes;
  const zarr = 0.29 * rawBytes;
  const ims = 0.36 * rawBytes;
  // with .ims only, the fused OME-Zarr lives in the work folder until the .ims is written
  if (format === "imaris") return { work: work + zarr, output: ims };
  return { work, output: format === "both" ? zarr + ims : zarr };
}
