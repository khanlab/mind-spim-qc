/**
 * measurementInfo.txt from ImSpector (UltraMicroscope Blaze): a tab-indented tree of
 * "key<TAB>value" lines in Latin-1 (µ is byte 0xB5).
 */

export interface MNode {
  key: string;
  value: string;
  children: MNode[];
}

export function decodeMeasurementInfo(bytes: ArrayBuffer): string {
  return new TextDecoder("latin1").decode(bytes);
}

export function parseMeasurementInfo(text: string): MNode[] {
  const root: MNode = { key: "", value: "", children: [] };
  const stack: { depth: number; node: MNode }[] = [{ depth: -1, node: root }];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const depth = /^\t*/.exec(line)![0].length;
    const [key, ...rest] = line.slice(depth).split("\t");
    const node: MNode = { key: key.trim(), value: rest.join(" ").trim(), children: [] };
    while (stack[stack.length - 1].depth >= depth) stack.pop();
    stack[stack.length - 1].node.children.push(node);
    stack.push({ depth, node });
  }
  return root.children;
}

/** First node along a path of keys (case-insensitive). */
export function find(nodes: MNode[], ...path: string[]): MNode | undefined {
  let level = nodes;
  let hit: MNode | undefined;
  for (const key of path) {
    hit = level.find((n) => n.key.toLowerCase() === key.toLowerCase());
    if (!hit) return undefined;
    level = hit.children;
  }
  return hit;
}

const val = (nodes: MNode[], ...path: string[]) => find(nodes, ...path)?.value || null;

/** Leading number of a value such as "-4.00 µm" or "37 %". */
export function num(value: string | null | undefined): number | null {
  if (!value) return null;
  const m = /-?\d+(\.\d+)?/.exec(value);
  return m ? Number(m[0]) : null;
}

export interface LaserChannel {
  excitation: number | null;
  emission: number | null;
  power: number | null;
}

export interface Measurement {
  software: string | null;
  instrumentMode: string | null;
  measurementMode: string | null;
  acquisitionSeconds: number | null;
  objective: string | null;
  objectiveNA: number | null;
  immersion: string | null;
  magnification: number | null;
  zoom: number | null;
  acquisitionMode: string | null;
  exposureMs: number | null;
  channels: LaserChannel[];
  sheet: { sides: string | null; na: number | null; widthPercent: number | null; thicknessUm: number | null; processing: string | null };
  dynamicFocus: string | null;
  z: { start: number | null; end: number | null; steps: number | null; stepUm: number | null };
  stepsX: number | null;
  stepsY: number | null;
  overlapPx: { x: number | null; y: number | null };
  overlapPercent: { x: number | null; y: number | null };
  pixelUm: { x: number | null; y: number | null; z: number | null };
  imagePx: { x: number | null; y: number | null; z: number | null };
  cameraRoi: string | null;
}

export function summarize(nodes: MNode[]): Measurement {
  const blaze = find(nodes, "Blaze")?.children ?? [];
  const channels = blaze
    .filter((n) => /^Ex:/i.test(n.key))
    .map((n) => ({ excitation: num(val(n.children, "Excitation")), emission: num(val(n.children, "Emission")), power: num(val(n.children, "Power")) }));
  const overlap = find(nodes, "xyz-Table", "Req. Overlap")?.children ?? [];
  const percent = (axis: string) => num(overlap.find((n) => n.key === axis && n.value.includes("%"))?.value);
  const roi = ["ROI left", "ROI top", "ROI right", "ROI bottom"].map((k) => num(val(nodes, "Camera", k)));
  return {
    software: val(nodes, "Measurement", "ImSpector version"),
    instrumentMode: val(nodes, "Measurement", "Instrument mode"),
    measurementMode: val(nodes, "Measurement", "Measurement mode"),
    acquisitionSeconds: num(val(nodes, "Measurement", "Acquisition Time")),
    objective: val(nodes, "Objective", "ID"),
    objectiveNA: num(val(nodes, "Objective", "NA")),
    immersion: val(nodes, "Objective", "Clearing solution"),
    magnification: num(val(nodes, "Blaze", "Magnification")),
    zoom: num(val(nodes, "Blaze", "Zoom")),
    acquisitionMode: val(nodes, "Blaze", "Acquisition Mode"),
    exposureMs: num(val(nodes, "Blaze", "Wavelength", "Exposure time")),
    channels,
    sheet: {
      sides: val(nodes, "Blaze", "Light sheet", "Sheet"),
      na: num(val(nodes, "Blaze", "Light sheet", "NA")),
      widthPercent: num(val(nodes, "Blaze", "Light sheet", "Width")),
      thicknessUm: num(val(nodes, "Blaze", "Light sheet", "Thickness")),
      processing: val(nodes, "Blaze", "Light sheet", "Processing"),
    },
    dynamicFocus: val(nodes, "Blaze", "Dynamic focus", "Used"),
    z: {
      start: num(val(nodes, "xyz-Table", "Z", "Start pos")),
      end: num(val(nodes, "xyz-Table", "Z", "End pos")),
      steps: num(val(nodes, "xyz-Table", "Z", "Number steps")),
      stepUm: num(val(nodes, "xyz-Table", "Z", "Step size")),
    },
    stepsX: num(val(nodes, "xyz-Table", "X", "Number steps")),
    stepsY: num(val(nodes, "xyz-Table", "Y", "Number steps")),
    overlapPx: { x: num(val(nodes, "xyz-Table", "Overlap", "X")), y: num(val(nodes, "xyz-Table", "Overlap", "Y")) },
    overlapPercent: { x: percent("X"), y: percent("Y") },
    pixelUm: {
      x: num(val(nodes, "Pixel sizes", "Blaze X")),
      y: num(val(nodes, "Pixel sizes", "Blaze Y")),
      z: num(val(nodes, "Pixel sizes", "xyz-Table Z")),
    },
    imagePx: {
      x: num(val(nodes, "Image sizes", "Blaze X")),
      y: num(val(nodes, "Image sizes", "Blaze Y")),
      z: num(val(nodes, "Image sizes", "xyz-Table Z")),
    },
    cameraRoi: roi.every((v) => v !== null) ? `x ${roi[0]}–${roi[2]}, y ${roi[1]}–${roi[3]}` : null,
  };
}

export function formatDuration(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.round((seconds % 3600) / 60);
  return h ? `${h} h ${m} min` : `${m} min`;
}
