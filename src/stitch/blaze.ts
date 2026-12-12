/**
 * UltraMicroscope Blaze acquisition folders: one OME-TIFF z-stack per tile and channel, named
 * `{prefix}_Blaze[{tilex} x {tiley}]_C{channel}.ome.tif`. Stage positions come from the
 * `TileConfiguration` custom attribute in the OME-XML (same conventions as spimprep_core:
 * a tile's world origin in (y, x) is (-stage_y, stage_x) micrometres).
 */

export const ZSTACK_RE = /^(.+)_Blaze\[(\d+) x (\d+)\]_C(\d+)\.ome\.tif$/;
export const PER_PLANE_RE = /_xyz-Table Z\d+\.ome\.tif$/;
const TILECONFIG_RE = /Blaze\[(\d+) x (\d+)\]_C(\d+)\.ome\.tif;;\(([^)]*)\)/g;

export interface BlazeFiles {
  prefix: string;
  /** every prefix seen (more than one = several acquisitions in the folder) */
  prefixes: string[];
  tilesX: string[];
  tilesY: string[];
  channels: string[];
  /** file name per tile and channel: key `${tx},${ty},${c}` */
  files: Map<string, string>;
  missing: string[];
  perPlane: boolean;
  measurementInfo: string | null;
  other: string[];
}

export const fileKey = (tx: string, ty: string, c: string) => `${tx},${ty},${c}`;

export function blazeFileName(prefix: string, tx: string, ty: string, c: string): string {
  return `${prefix}_Blaze[${tx} x ${ty}]_C${c}.ome.tif`;
}

/** Sorts the names in a folder into the tiles and channels of one acquisition. */
export function scanBlazeFolder(names: string[]): BlazeFiles {
  const parsed: { name: string; prefix: string; tx: string; ty: string; c: string }[] = [];
  const other: string[] = [];
  let perPlane = false;
  let measurementInfo: string | null = null;
  for (const name of names) {
    const m = ZSTACK_RE.exec(name);
    if (PER_PLANE_RE.test(name)) perPlane = true;
    else if (m) parsed.push({ name, prefix: m[1], tx: m[2], ty: m[3], c: m[4] });
    else if (/^measurementinfo\.txt$/i.test(name)) measurementInfo = name;
    else other.push(name);
  }
  const count = new Map<string, number>();
  for (const p of parsed) count.set(p.prefix, (count.get(p.prefix) ?? 0) + 1);
  const prefixes = [...count.keys()].sort();
  // the acquisition with the most files
  const prefix = prefixes.reduce((a, b) => ((count.get(b) ?? 0) > (count.get(a) ?? 0) ? b : a), prefixes[0] ?? "");
  const mine = parsed.filter((p) => p.prefix === prefix);
  const uniq = (xs: string[]) => [...new Set(xs)].sort((a, b) => Number(a) - Number(b));
  const tilesX = uniq(mine.map((p) => p.tx));
  const tilesY = uniq(mine.map((p) => p.ty));
  const channels = uniq(mine.map((p) => p.c));
  const files = new Map(mine.map((p) => [fileKey(p.tx, p.ty, p.c), p.name]));
  const missing: string[] = [];
  for (const tx of tilesX) for (const ty of tilesY) for (const c of channels) if (!files.has(fileKey(tx, ty, c))) missing.push(blazeFileName(prefix, tx, ty, c));
  return { prefix, prefixes, tilesX, tilesY, channels, files, missing, perPlane, measurementInfo, other };
}

export interface OmeInfo {
  sizeX: number;
  sizeY: number;
  sizeZ: number;
  sizeC: number;
  pixelType: string;
  physical: { x: number; y: number; z: number };
  /** stage position (µm) per tile, key `${tx},${ty}` */
  positions: Map<string, [number, number]>;
  creationDate: string | null;
}

function attr(tag: string, name: string): string | null {
  const m = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
  return m ? m[1] : null;
}

/** The parts of the Blaze OME-XML this page needs (regular expressions: also works in workers). */
export function parseOme(xml: string): OmeInfo {
  const pixels = /<Pixels\s[^>]*>/.exec(xml)?.[0];
  if (!pixels) throw new Error("no OME Pixels element in the TIFF description");
  const num = (name: string, fallback = NaN) => {
    const v = attr(pixels, name);
    return v === null ? fallback : Number(v);
  };
  const positions = new Map<string, [number, number]>();
  for (const m of xml.matchAll(TILECONFIG_RE)) {
    const key = `${m[1]},${m[2]}`;
    const nums = m[4].split(",").map(Number);
    if (!positions.has(key) && nums.length >= 2) positions.set(key, [nums[0], nums[1]]);
  }
  return {
    sizeX: num("SizeX"),
    sizeY: num("SizeY"),
    sizeZ: num("SizeZ"),
    sizeC: num("SizeC", 1),
    pixelType: attr(pixels, "PixelType") ?? "",
    physical: { x: num("PhysicalSizeX", 1), y: num("PhysicalSizeY", 1), z: num("PhysicalSizeZ", 1) },
    positions,
    creationDate: /<CreationDate>([^<]*)<\/CreationDate>/.exec(xml)?.[1] ?? null,
  };
}

export interface TilePlacement {
  tx: string;
  ty: string;
  /** top-left corner in the montage, pixels of the full-resolution tile */
  row: number;
  col: number;
}

/** Tile corners in full-resolution pixels, relative to the top-left of the whole mosaic. */
export function placeTiles(files: BlazeFiles, ome: OmeInfo): { tiles: TilePlacement[]; height: number; width: number; unplaced: string[] } {
  const raw: { tx: string; ty: string; y: number; x: number }[] = [];
  const unplaced: string[] = [];
  for (const tx of files.tilesX)
    for (const ty of files.tilesY) {
      const p = ome.positions.get(`${tx},${ty}`);
      if (!p) unplaced.push(`[${tx} x ${ty}]`);
      else raw.push({ tx, ty, y: -p[1] / ome.physical.y, x: p[0] / ome.physical.x });
    }
  const y0 = Math.min(...raw.map((t) => t.y));
  const x0 = Math.min(...raw.map((t) => t.x));
  const tiles = raw.map((t) => ({ tx: t.tx, ty: t.ty, row: Math.round(t.y - y0), col: Math.round(t.x - x0) }));
  const height = Math.max(0, ...tiles.map((t) => t.row + ome.sizeY));
  const width = Math.max(0, ...tiles.map((t) => t.col + ome.sizeX));
  return { tiles, height, width, unplaced };
}
