/**
 * Minimal TIFF reader for uncompressed, single-sample 16-bit z-stacks (one page per plane), as
 * written by the UltraMicroscope Blaze. Reads only the bytes asked for, so 2 GB files open at once.
 *
 * Classic TIFF and BigTIFF; strips only (no tiles), no compression.
 */

/** Random access to the bytes of a file. */
export interface ByteSource {
  size: number;
  read(offset: number, length: number): Promise<ArrayBuffer>;
}

export function fileSource(file: Blob): ByteSource {
  return { size: file.size, read: (o, n) => file.slice(o, o + n).arrayBuffer() };
}

export function bufferSource(buf: ArrayBuffer): ByteSource {
  return { size: buf.byteLength, read: async (o, n) => buf.slice(o, o + n) };
}

export interface TiffHeader {
  little: boolean;
  big: boolean;
  firstIfd: number;
}

export interface Ifd {
  offset: number;
  next: number;
  width: number;
  height: number;
  bitsPerSample: number;
  samplesPerPixel: number;
  compression: number;
  sampleFormat: number;
  tiled: boolean;
  stripOffsets: number[];
  stripByteCounts: number[];
  description?: string;
}

const TYPE_SIZE: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 16: 8, 17: 8, 18: 8 };

export async function readHeader(src: ByteSource): Promise<TiffHeader> {
  const v = new DataView(await src.read(0, 16));
  const order = v.getUint16(0);
  if (order !== 0x4949 && order !== 0x4d4d) throw new Error("not a TIFF file");
  const little = order === 0x4949;
  const magic = v.getUint16(2, little);
  if (magic === 42) return { little, big: false, firstIfd: v.getUint32(4, little) };
  if (magic === 43) return { little, big: true, firstIfd: Number(v.getBigUint64(8, little)) };
  throw new Error("not a TIFF file");
}

function readValues(v: DataView, at: number, type: number, count: number, little: boolean): number[] {
  const out: number[] = [];
  const size = TYPE_SIZE[type] ?? 1;
  for (let i = 0; i < count; i++) {
    const p = at + i * size;
    switch (type) {
      case 3: out.push(v.getUint16(p, little)); break;
      case 4: case 13: out.push(v.getUint32(p, little)); break;
      case 16: case 18: out.push(Number(v.getBigUint64(p, little))); break;
      case 8: out.push(v.getInt16(p, little)); break;
      case 9: out.push(v.getInt32(p, little)); break;
      default: out.push(v.getUint8(p));
    }
  }
  return out;
}

/** Reads one IFD. The image description (often the large OME-XML) is read only when asked for. */
export async function readIfd(src: ByteSource, h: TiffHeader, offset: number, withDescription = false): Promise<Ifd> {
  const countSize = h.big ? 8 : 2;
  const entrySize = h.big ? 20 : 12;
  const nextSize = h.big ? 8 : 4;
  let buf = await src.read(offset, Math.min(4096, src.size - offset));
  let v = new DataView(buf);
  const n = h.big ? Number(v.getBigUint64(0, h.little)) : v.getUint16(0, h.little);
  const need = countSize + n * entrySize + nextSize;
  if (need > buf.byteLength) {
    buf = await src.read(offset, need);
    v = new DataView(buf);
  }
  const ifd: Ifd = {
    offset,
    next: 0,
    width: 0,
    height: 0,
    bitsPerSample: 1,
    samplesPerPixel: 1,
    compression: 1,
    sampleFormat: 1,
    tiled: false,
    stripOffsets: [],
    stripByteCounts: [],
  };
  const deferred: Promise<void>[] = [];
  for (let i = 0; i < n; i++) {
    const e = countSize + i * entrySize;
    const tag = v.getUint16(e, h.little);
    const type = v.getUint16(e + 2, h.little);
    const count = h.big ? Number(v.getBigUint64(e + 4, h.little)) : v.getUint32(e + 4, h.little);
    const valueAt = e + (h.big ? 12 : 8);
    const bytes = (TYPE_SIZE[type] ?? 1) * count;
    const inline = bytes <= (h.big ? 8 : 4);
    const pointer = inline ? 0 : h.big ? Number(v.getBigUint64(valueAt, h.little)) : v.getUint32(valueAt, h.little);
    const values = async (): Promise<number[]> =>
      inline ? readValues(v, valueAt, type, count, h.little) : readValues(new DataView(await src.read(pointer, bytes)), 0, type, count, h.little);
    const first = () => readValues(v, valueAt, type, 1, h.little)[0];
    switch (tag) {
      case 256: ifd.width = first(); break;
      case 257: ifd.height = first(); break;
      case 258: ifd.bitsPerSample = inline ? first() : 0; break;
      case 259: ifd.compression = first(); break;
      case 277: ifd.samplesPerPixel = first(); break;
      case 339: ifd.sampleFormat = first(); break;
      case 322: case 323: case 324: case 325: ifd.tiled = true; break;
      case 273: deferred.push(values().then((x) => void (ifd.stripOffsets = x))); break;
      case 279: deferred.push(values().then((x) => void (ifd.stripByteCounts = x))); break;
      case 270:
        if (withDescription)
          deferred.push(
            (inline ? Promise.resolve(buf.slice(valueAt, valueAt + count)) : src.read(pointer, count)).then((b) => {
              ifd.description = new TextDecoder().decode(b).replace(/\0+$/, "");
            }),
          );
        break;
    }
  }
  const nx = countSize + n * entrySize;
  ifd.next = h.big ? Number(v.getBigUint64(nx, h.little)) : v.getUint32(nx, h.little);
  await Promise.all(deferred);
  return ifd;
}

/** Where the planes of a z-stack are. Each plane is one contiguous run of bytes. */
export interface StackLayout {
  width: number;
  height: number;
  pages: number;
  little: boolean;
  /** byte offset of plane k */
  planeStart(k: number): number;
  /** true if plane offsets follow start0 + k * stride (checked at several pages) */
  regular: boolean;
  description?: string;
}

function planeStartOf(ifd: Ifd): number {
  if (ifd.compression !== 1) throw new Error(`compressed TIFF (compression ${ifd.compression}) is not supported`);
  if (ifd.tiled) throw new Error("tiled TIFF is not supported");
  if (ifd.samplesPerPixel !== 1 || ifd.bitsPerSample !== 16)
    throw new Error(`only single-channel 16-bit TIFF is supported (got ${ifd.samplesPerPixel} × ${ifd.bitsPerSample} bit)`);
  const { stripOffsets: o, stripByteCounts: c } = ifd;
  if (!o.length || o.length !== c.length) throw new Error("TIFF without strip offsets");
  let total = 0;
  for (let i = 0; i < o.length; i++) {
    if (o[i] !== o[0] + total) throw new Error("TIFF strips are not contiguous");
    total += c[i];
  }
  if (total !== ifd.width * ifd.height * 2) throw new Error("TIFF strip sizes do not match the image size");
  return o[0];
}

/**
 * Finds the planes of a z-stack. With the expected page count (e.g. OME SizeZ), a regular layout
 * (constant spacing of planes and IFDs) is confirmed at the last and middle page with a few small
 * reads; otherwise the IFD chain is walked, one small read per page.
 */
export async function stackLayout(src: ByteSource, expectedPages?: number, withDescription = false): Promise<StackLayout> {
  const h = await readHeader(src);
  const ifd0 = await readIfd(src, h, h.firstIfd, withDescription);
  const start0 = planeStartOf(ifd0);
  const base = { width: ifd0.width, height: ifd0.height, little: h.little, description: ifd0.description };
  const check = (ifd: Ifd) => {
    if (ifd.width !== ifd0.width || ifd.height !== ifd0.height) throw new Error("TIFF pages differ in size");
    return planeStartOf(ifd);
  };
  if (!ifd0.next) return { ...base, pages: 1, regular: true, planeStart: () => start0 };

  const ifd1 = await readIfd(src, h, ifd0.next);
  const stride = check(ifd1) - start0;
  if (expectedPages && expectedPages > 2 && ifd1.next) {
    const ifd2 = await readIfd(src, h, ifd1.next);
    const ifdStride = ifd2.offset - ifd1.offset;
    const predicted = async (k: number) => {
      const at = ifd1.offset + (k - 1) * ifdStride;
      if (at <= 0 || at >= src.size) return null;
      try {
        return await readIfd(src, h, at);
      } catch {
        return null;
      }
    };
    if (check(ifd2) - start0 === 2 * stride) {
      const last = expectedPages - 1;
      const mid = Math.floor(expectedPages / 2);
      const [a, b] = await Promise.all([predicted(last), predicted(mid)]);
      const ok =
        a && b && a.next === 0 && a.width === ifd0.width && b.width === ifd0.width &&
        planeStartOf(a) === start0 + last * stride && planeStartOf(b) === start0 + mid * stride;
      if (ok) return { ...base, pages: expectedPages, regular: true, planeStart: (k) => start0 + k * stride };
    }
  }
  // irregular, or no page count: walk the chain
  const starts = [start0, start0 + stride];
  let next = ifd1.next;
  while (next) {
    if (starts.length > 1_000_000) throw new Error("too many TIFF pages");
    const ifd = await readIfd(src, h, next);
    starts.push(check(ifd));
    next = ifd.next;
  }
  return { ...base, pages: starts.length, regular: false, planeStart: (k) => starts[k] };
}

const HOST_LITTLE = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

function toUint16(buf: ArrayBuffer, little: boolean): Uint16Array {
  const a = new Uint16Array(buf);
  if (little !== HOST_LITTLE) for (let i = 0; i < a.length; i++) a[i] = (a[i] >> 8) | ((a[i] & 0xff) << 8);
  return a;
}

/** Rows [row0, row0 + rows) of plane k, as a rows × width array. */
export async function readRows(src: ByteSource, s: StackLayout, k: number, row0: number, rows: number): Promise<Uint16Array> {
  const bytesPerRow = s.width * 2;
  return toUint16(await src.read(s.planeStart(k) + row0 * bytesPerRow, rows * bytesPerRow), s.little);
}

export function readPlane(src: ByteSource, s: StackLayout, k: number): Promise<Uint16Array> {
  return readRows(src, s, k, 0, s.height);
}

/**
 * True if a file has the planes where `layout` says (checked at the first two pages). Blaze files
 * of one acquisition differ by a few bytes (the OME-XML at the end), not in where planes are.
 */
export async function hasLayout(src: ByteSource, layout: StackLayout): Promise<boolean> {
  try {
    const h = await readHeader(src);
    const ifd0 = await readIfd(src, h, h.firstIfd);
    if (ifd0.width !== layout.width || ifd0.height !== layout.height || planeStartOf(ifd0) !== layout.planeStart(0)) return false;
    if (layout.pages < 2) return true;
    const ifd1 = await readIfd(src, h, ifd0.next);
    return planeStartOf(ifd1) === layout.planeStart(1) && src.size >= minimumSize(layout);
  } catch {
    return false;
  }
}

/** Bytes a stack with this layout should have at least (to spot truncated copies). */
export function minimumSize(s: StackLayout): number {
  return s.planeStart(s.pages - 1) + s.width * s.height * 2;
}
