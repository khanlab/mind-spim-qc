import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseOme, placeTiles, scanBlazeFolder } from "./blaze";
import { checkAcquisition, diskEstimate } from "./checks";
import { cleanPath, defaultOutput, installCommand, outputStem, quote, runCommand, workFolder } from "./command";
import { decodeMeasurementInfo, parseMeasurementInfo, summarize } from "./measurement";
import { compose, downsample, planeStats } from "./montage";
import { bufferSource, hasLayout, minimumSize, readPlane, readRows, stackLayout } from "./tiff";

/**
 * A little-endian classic TIFF z-stack. "blaze": plane data first, each IFD after its plane, and
 * the first IFD (with the description) at the end of the file, like ImSpector. "ifdFirst": each
 * IFD before its plane, like tifffile.
 */
function makeStack(w: number, h: number, pages: number, order: "blaze" | "ifdFirst", description = "", rowsPerStrip = 3): ArrayBuffer {
  const planeBytes = w * h * 2;
  const strips = Math.ceil(h / rowsPerStrip);
  const nTags = 9;
  const ifdBytes = 2 + nTags * 12 + 4 + strips * 8; // + strip offsets and counts
  const desc = new TextEncoder().encode(description + "\0");
  const total = 8 + (pages + 1) * (planeBytes + ifdBytes) + desc.length;
  const buf = new ArrayBuffer(total);
  const v = new DataView(buf);
  v.setUint16(0, 0x4949);
  v.setUint16(2, 42, true);
  const dataAt: number[] = [];
  const ifdAt: number[] = [];
  let p = 8;
  for (let k = 0; k < pages; k++) {
    if (order === "ifdFirst") {
      ifdAt.push(p);
      p += ifdBytes;
      dataAt.push(p);
      p += planeBytes;
    } else {
      dataAt.push(p);
      p += planeBytes;
      // ImSpector leaves an IFD-sized gap after plane 0 too, so planes are evenly spaced
      ifdAt.push(k > 0 ? p : -1);
      p += ifdBytes;
    }
  }
  let descAt = p;
  p += desc.length;
  if (order === "blaze") {
    ifdAt[0] = p;
    p += ifdBytes;
  }
  new Uint8Array(buf, descAt, desc.length).set(desc);
  v.setUint32(4, ifdAt[0], true);
  for (let k = 0; k < pages; k++) {
    const px = new Uint16Array(buf, dataAt[k], w * h);
    for (let i = 0; i < w * h; i++) px[i] = (k * 100 + i) % 65536;
    const at = ifdAt[k];
    const arrays = at + 2 + nTags * 12 + 4;
    let e = at + 2;
    v.setUint16(at, nTags, true);
    const tag = (t: number, type: number, count: number, value: number) => {
      v.setUint16(e, t, true);
      v.setUint16(e + 2, type, true);
      v.setUint32(e + 4, count, true);
      if (type === 3 && count === 1) v.setUint16(e + 8, value, true);
      else v.setUint32(e + 8, value, true);
      e += 12;
    };
    tag(256, 3, 1, w);
    tag(257, 3, 1, h);
    tag(258, 3, 1, 16);
    tag(259, 3, 1, 1);
    tag(270, 2, k === 0 ? desc.length : 1, k === 0 ? descAt : 0);
    tag(273, 4, strips, strips === 1 ? dataAt[k] : arrays);
    tag(277, 3, 1, 1);
    tag(278, 3, 1, rowsPerStrip);
    tag(279, 4, strips, strips === 1 ? planeBytes : arrays + strips * 4);
    const next = k + 1 < pages ? ifdAt[k + 1] : 0;
    v.setUint32(at + 2 + nTags * 12, next, true);
    for (let s = 0; s < strips; s++) {
      const rows = Math.min(rowsPerStrip, h - s * rowsPerStrip);
      v.setUint32(arrays + s * 4, dataAt[k] + s * rowsPerStrip * w * 2, true);
      v.setUint32(arrays + strips * 4 + s * 4, rows * w * 2, true);
    }
  }
  return buf.slice(0, p);
}

describe("tiff stack layout", () => {
  for (const order of ["blaze", "ifdFirst"] as const) {
    it(`finds the planes (${order})`, async () => {
      const buf = makeStack(5, 7, 12, order, "<OME/>");
      const src = bufferSource(buf);
      const s = await stackLayout(src, 12, true);
      expect(s.regular).toBe(true);
      expect([s.width, s.height, s.pages]).toEqual([5, 7, 12]);
      expect(s.description).toBe("<OME/>");
      const plane = await readPlane(src, s, 9);
      expect(plane[0]).toBe(900);
      expect(plane[34]).toBe(934);
      const rows = await readRows(src, s, 4, 2, 2);
      expect(Array.from(rows.slice(0, 3))).toEqual([410, 411, 412]);
      expect(minimumSize(s)).toBeLessThanOrEqual(buf.byteLength);
    });
  }

  it("walks the chain without a page count, and when the count is wrong", async () => {
    const src = bufferSource(makeStack(4, 4, 6, "blaze"));
    const a = await stackLayout(src);
    expect(a.pages).toBe(6);
    expect(a.regular).toBe(false);
    const b = await stackLayout(src, 9);
    expect(b.pages).toBe(6);
    expect((await readPlane(src, b, 5))[1]).toBe(501);
  });

  it("reuses a layout across files whose OME-XML differs in length", async () => {
    const ref = await stackLayout(bufferSource(makeStack(4, 4, 6, "blaze", "<a/>")), 6);
    expect(await hasLayout(bufferSource(makeStack(4, 4, 6, "blaze", "<longer/>")), ref)).toBe(true);
    // planes elsewhere (another writer) or another size
    expect(await hasLayout(bufferSource(makeStack(4, 4, 6, "ifdFirst", "<a/>")), ref)).toBe(false);
    expect(await hasLayout(bufferSource(makeStack(4, 5, 6, "blaze", "<a/>")), ref)).toBe(false);
  });

  it("rejects compressed data", async () => {
    const buf = makeStack(4, 4, 2, "ifdFirst");
    const v = new DataView(buf);
    // compression is the 4th tag of the first IFD
    v.setUint16(8 + 2 + 3 * 12 + 8, 5, true);
    await expect(stackLayout(bufferSource(buf))).rejects.toThrow(/compressed/);
  });
});

const NAMES = ["[00 x 00]", "[00 x 01]", "[01 x 00]", "[01 x 01]"].flatMap((t) => ["C00", "C01"].map((c) => `13-39-33_brain_Blaze${t}_${c}.ome.tif`));

const OME = `<OME><Image><CreationDate>2026-10-23T13:37:21</CreationDate><Pixels ID="P" DimensionOrder="XYZCT" PixelType="uint16" SizeX="224" SizeY="2560" SizeZ="1718" SizeT="1" SizeC="2" PhysicalSizeX="1.625000" PhysicalSizeY="1.625000" PhysicalSizeZ="4.000000">
<ca:CustomAttributes><TileConfiguration TileConfiguration="3
13-39-33_brain_Blaze[00 x 00]_C00.ome.tif;;(-17598.914063, -245.358398,0)
13-39-33_brain_Blaze[00 x 01]_C00.ome.tif;;(-17364.914063, -245.358398,0)
13-39-33_brain_Blaze[01 x 00]_C00.ome.tif;;(-17598.914063, -4275.358398,0)
13-39-33_brain_Blaze[01 x 01]_C00.ome.tif;;(-17364.914063, -4275.358398,0)
13-39-33_brain_Blaze[01 x 01]_C01.ome.tif;;(-17364.914063, -4275.358398,1) "/></ca:CustomAttributes></Pixels></Image></OME>`;

describe("blaze folder", () => {
  it("sorts files into tiles and channels", () => {
    const f = scanBlazeFolder([...NAMES.slice(1), "measurementInfo.txt", "notes.txt"]);
    expect(f.prefix).toBe("13-39-33_brain");
    expect(f.tilesX).toEqual(["00", "01"]);
    expect(f.channels).toEqual(["00", "01"]);
    expect(f.missing).toEqual(["13-39-33_brain_Blaze[00 x 00]_C00.ome.tif"]);
    expect(f.measurementInfo).toBe("measurementInfo.txt");
    expect(f.other).toEqual(["notes.txt"]);
  });

  it("flags per-plane files", () => {
    expect(scanBlazeFolder(["x_Blaze[00 x 00]_C00_xyz-Table Z0001.ome.tif"]).perPlane).toBe(true);
  });

  it("places tiles from the OME TileConfiguration", () => {
    const ome = parseOme(OME);
    expect([ome.sizeX, ome.sizeY, ome.sizeZ, ome.sizeC]).toEqual([224, 2560, 1718, 2]);
    const { tiles, width, height } = placeTiles(scanBlazeFolder(NAMES), ome);
    const at = Object.fromEntries(tiles.map((t) => [`${t.tx},${t.ty}`, [t.row, t.col]]));
    // the second index steps x by 234 µm = 144 px (80 px overlap); the first steps y by 4030 µm
    expect(at["00,00"]).toEqual([0, 0]);
    expect(at["00,01"]).toEqual([0, 144]);
    expect(at["01,00"]).toEqual([2480, 0]);
    expect([height, width]).toEqual([2480 + 2560, 144 + 224]);
  });
});

describe("measurementInfo.txt", () => {
  const text = decodeMeasurementInfo(new Uint8Array(readFileSync(new URL("./fixtures/measurementInfo.txt", import.meta.url))).buffer);
  const m = summarize(parseMeasurementInfo(text));

  it("reads the acquisition settings", () => {
    expect(m.acquisitionSeconds).toBeCloseTo(15025.6);
    expect(m.objective).toBe("LVBT 4x");
    expect(m.magnification).toBe(4);
    expect(m.channels.map((c) => c.excitation)).toEqual([640, 561, 488]);
    expect(m.channels.map((c) => c.power)).toEqual([40, 40, 30]);
    expect(m.exposureMs).toBe(10);
    expect(m.sheet).toMatchObject({ sides: "Left & Right", na: 0.148, thicknessUm: 4 });
    expect(m.z).toEqual({ start: 2505.62, end: -4362.38, steps: 1718, stepUm: -4 });
    expect([m.stepsX, m.stepsY]).toEqual([47, 4]);
    expect(m.overlapPx).toEqual({ x: 80, y: 80 });
    expect(m.overlapPercent).toEqual({ x: 37, y: 3 });
    expect(m.pixelUm).toEqual({ x: 1.62, y: 1.62, z: -4 });
    expect(m.imagePx).toEqual({ x: 224, y: 2560, z: 1718 });
    expect(text).toContain("µm");
  });

  it("checks it against the files", () => {
    const files = scanBlazeFolder(NAMES);
    const sizes = new Map(NAMES.map((n, i) => [n, i === 3 ? 10 : 100]));
    const checks = checkAcquisition({ files, ome: parseOme(OME), measurement: m, sizes, minimumSize: 50, unplaced: [] });
    const text = checks.map((c) => `${c.level}: ${c.text}`).join("\n");
    expect(text).toMatch(/error: 1 file\(s\) too small/);
    expect(text).toMatch(/warn: measurementInfo has 4 Y × 47 X stage steps; the files have 2 × 2 tiles/);
    expect(text).toMatch(/warn: measurementInfo lists 3 lasers/);
    expect(text).toMatch(/info: The z stage moved in negative steps/);
    expect(text).not.toMatch(/Pixel size/); // 1.62 vs 1.625 is rounding
  });
});

describe("montage", () => {
  it("downsamples, measures and composes", () => {
    const a = new Uint16Array([0, 2, 4, 6, 65535, 65535]);
    expect(Array.from(downsample(a, 2, 3, 2).data)).toEqual([(0 + 2 + 6 + 65535) / 4, (4 + 65535) / 2]);
    const s = planeStats(a);
    expect(s.saturated).toBeCloseTo(2 / 6);
    expect(s.max).toBe(65535);
    const img = { data: new Float32Array([1, 1, 1, 1]), height: 2, width: 2 };
    const m = compose(
      [
        { row: 0, col: 0, odd: false, image: img },
        { row: 0, col: 1, odd: true, image: img },
      ],
      2,
      3,
      1,
    );
    expect(Array.from(m.counts[0])).toEqual([1, 1, 0, 1, 1, 0]);
    expect(Array.from(m.counts[1])).toEqual([0, 1, 1, 0, 1, 1]);
  });
});

describe("commands", () => {
  it("quotes paths for each shell", () => {
    expect(quote("D:\\data\\my brain", "windows")).toBe('"D:\\data\\my brain"');
    expect(quote("/data/brain1", "linux")).toBe("/data/brain1");
    expect(quote("/data/it's", "macos")).toBe(`'/data/it'\\''s'`);
    expect(cleanPath('"D:\\data\\x"')).toBe("D:\\data\\x");
    expect(defaultOutput("D:\\data\\x\\", "imaris")).toBe("D:\\data\\x_stitched.ims");
  });

  it("puts the work folder under the work root", () => {
    expect(outputStem("D:\\data\\b1_stitched.ims")).toBe("D:\\data\\b1_stitched");
    expect(outputStem("/n/b1.ome.zarr/")).toBe("/n/b1");
    expect(workFolder("/nfs/out/b1.ims", "")).toBe("/nfs/out/b1_work");
    expect(workFolder("/nfs/out/b1.ims", "/scratch/work/")).toBe("/scratch/work/b1_work");
    expect(workFolder("\\\\server\\share\\b1.ome.zarr", "D:\\work")).toBe("D:\\work\\b1_work");
    expect(workFolder("Z:\\out\\b1", "C:/work")).toBe("C:/work/b1_work");
    expect(workFolder("", "/w")).toBe("");
  });

  it("builds the run command", () => {
    const cmd = runCommand({ input: "/d/in", output: "/d/out", format: "both", stains: ["YOPRO", "Abeta"], platform: "linux" });
    expect(cmd).toBe("spimprep run /d/in /d/out --format ome_zarr --format imaris --channels YOPRO Abeta");
    // incomplete stain names are left out
    expect(runCommand({ input: "", output: "", format: "ome_zarr", stains: ["a", ""], platform: "linux" })).toBe("spimprep run INPUT_FOLDER OUTPUT");
  });

  it("builds install commands", () => {
    expect(installCommand({ platform: "windows", mode: "latest", gpu: false, version: "0.1.0" })).toBe("uv tool install --python 3.12 spimprep-core");
    expect(installCommand({ platform: "linux", mode: "latest", gpu: false, version: null })).toContain("download.pytorch.org/whl/cpu");
    const pinned = installCommand({ platform: "linux", mode: "pinned", gpu: true, version: "0.1.0" });
    expect(pinned).toContain("whl/cu124");
    expect(pinned).toContain("spimprep-core-v0.1.0/spimprep_core/deploy/requirements-gpu-linux.txt");
    expect(pinned).toContain("'spimprep-core[gpu]==0.1.0'");
    const win = installCommand({ platform: "windows", mode: "pinned", gpu: true, version: "0.1.1" });
    expect(win).toContain("whl/cu124");
    expect(win).toContain('--with "torch==2.6.0+cu124"');
    expect(win).toContain('"spimprep-core[gpu]==0.1.1"');
    expect(win).not.toContain("requirements-gpu-linux.txt");
    expect(installCommand({ platform: "windows", mode: "latest", gpu: true, version: "0.1.1" })).toMatch(/"spimprep-core\[gpu\]"$/);
    expect(installCommand({ platform: "macos", mode: "latest", gpu: true, version: null })).toBe("uv tool install --python 3.12 spimprep-core");
  });

  it("estimates disk space", () => {
    const e = diskEstimate(1000, "imaris");
    expect(e.output).toBeCloseTo(360);
    expect(e.work).toBeCloseTo(1210);
  });
});
