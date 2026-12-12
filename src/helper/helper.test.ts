/**
 * The helper client against a fake `spimprep serve` (a small node server with
 * the same token, Range and error rules as the real one).
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bufferSource, readHeader, readPlane, stackLayout } from "../stitch/tiff";
import {
  API_VERSION,
  apiProblem,
  baseName,
  describe as describeHelper,
  filesPath,
  Helper,
  HelperError,
  helperFolder,
  isWindowsPath,
  joinPath,
  parseFragment,
  stored,
  takeAddress,
  validHost,
  type HelperVersion,
} from "./helper";

const TOKEN = "tok-123";

const VERSION: HelperVersion = {
  api_version: API_VERSION,
  spimprep_version: "0.2.0",
  latest_version: "0.2.0",
  features: ["check", "files", "runs"],
  platform: { os: "Linux", release: "6.8", machine: "x86_64", python: "3.12.8" },
  cpus: 32,
  memory_bytes: 128 * 2 ** 30,
  gpus: [{ name: "NVIDIA L40S", memory_bytes: 48 * 2 ** 30 }],
  roots: null,
  max_runs: 1,
};

/** A fake helper serving the folder `root` (paths in URLs are absolute POSIX paths). */
function fakeHelper(root: string, opts: { version?: Partial<HelperVersion>; ignoreRange?: boolean } = {}): Promise<Server> {
  const server = createServer((req, res) => {
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.headers.origin === "https://evil.example") return json(403, { error: "origin not allowed", code: "bad_origin" });
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return json(401, { error: "missing or wrong token", code: "bad_token" });
    const url = new URL(req.url!, "http://x");
    if (url.pathname === "/api/version") return json(200, { ...VERSION, ...opts.version });
    if (url.pathname === "/api/fs") {
      const p = url.searchParams.get("path")!;
      if (!existsSync(p)) return json(404, { error: `no such folder: ${p}`, code: "not_found", field: "path" });
      const entries = readdirSync(p, { withFileTypes: true }).map((e) =>
        e.isDirectory() ? { name: e.name, kind: "dir" } : { name: e.name, kind: "file", size: statSync(join(p, e.name)).size },
      );
      return json(200, { path: p, parent: null, blaze: false, free_bytes: null, entries });
    }
    if (url.pathname.startsWith("/files/")) {
      const p = "/" + decodeURIComponent(url.pathname.slice("/files/".length));
      if (!existsSync(p) || statSync(p).isDirectory()) return json(404, { error: `no such file: ${p}`, code: "not_found" });
      const data = readFileSync(p);
      const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
      if (!m || opts.ignoreRange) {
        res.writeHead(200, { "Content-Length": data.length, "Accept-Ranges": "bytes" });
        return res.end(req.method === "HEAD" ? undefined : data);
      }
      let start: number, end: number;
      if (m[1]) {
        start = Number(m[1]);
        end = m[2] ? Math.min(Number(m[2]), data.length - 1) : data.length - 1;
      } else {
        start = Math.max(0, data.length - Number(m[2]));
        end = data.length - 1;
      }
      if (start >= data.length) {
        res.writeHead(416, { "Content-Range": `bytes */${data.length}` });
        return res.end();
      }
      res.writeHead(206, { "Content-Range": `bytes ${start}-${end}/${data.length}`, "Content-Length": end - start + 1 });
      return res.end(data.subarray(start, end + 1));
    }
    json(404, { error: "no such endpoint", code: "not_found" });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

const hostOf = (s: Server) => `127.0.0.1:${(s.address() as AddressInfo).port}`;

/** A small uncompressed 16-bit TIFF stack (tifffile layout: IFD before each plane). */
function tiffStack(w: number, h: number, pages: number): Uint8Array {
  const nTags = 8;
  const ifdBytes = 2 + nTags * 12 + 4;
  const plane = w * h * 2;
  const buf = new ArrayBuffer(8 + pages * (ifdBytes + plane));
  const v = new DataView(buf);
  v.setUint16(0, 0x4949);
  v.setUint16(2, 42, true);
  v.setUint32(4, 8, true);
  let p = 8;
  for (let k = 0; k < pages; k++) {
    const ifd = p;
    const data = ifd + ifdBytes;
    const tags: [number, number, number, number][] = [
      [256, 3, 1, w],
      [257, 3, 1, h],
      [258, 3, 1, 16],
      [259, 3, 1, 1],
      [273, 4, 1, data],
      [277, 3, 1, 1],
      [278, 3, 1, h],
      [279, 4, 1, plane],
    ];
    v.setUint16(ifd, nTags, true);
    tags.forEach(([tag, type, count, value], i) => {
      const o = ifd + 2 + i * 12;
      v.setUint16(o, tag, true);
      v.setUint16(o + 2, type, true);
      v.setUint32(o + 4, count, true);
      if (type === 3) v.setUint16(o + 8, value, true);
      else v.setUint32(o + 8, value, true);
    });
    const next = k + 1 < pages ? data + plane : 0;
    v.setUint32(ifd + 2 + nTags * 12, next, true);
    for (let i = 0; i < w * h; i++) v.setUint16(data + 2 * i, (k * 1000 + i) & 0xffff, true);
    p = data + plane;
  }
  return new Uint8Array(buf);
}

// ---- address and paths -------------------------------------------------------------

describe("helper link", () => {
  it("reads and strips the fragment, keeping other parameters", () => {
    expect(parseFragment("#helper=127.0.0.1:8765&token=Zx3-_a")).toEqual({ address: { host: "127.0.0.1:8765", token: "Zx3-_a" }, rest: "" });
    expect(parseFragment("#view=2&helper=localhost:8766&token=t")).toEqual({ address: { host: "localhost:8766", token: "t" }, rest: "#view=2" });
    expect(parseFragment("#view=2")).toEqual({ address: null, rest: "#view=2" });
    expect(parseFragment("")).toEqual({ address: null, rest: "" });
  });

  it("only accepts loopback hosts", () => {
    for (const h of ["127.0.0.1:8765", "localhost:1", "[::1]:8765"]) expect(validHost(h)).toBe(true);
    for (const h of ["evil.example:443", "127.0.0.1", "127.0.0.2:80", "127.0.0.1:99999", "127.0.0.1:80/x", "localhost.evil.example:80"])
      expect(validHost(h)).toBe(false);
    expect(parseFragment("#helper=evil.example:443&token=t").address).toBeNull();
  });

  it("moves the link into session storage and out of the address bar", () => {
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
    const replaced: string[] = [];
    const r = takeAddress({ hash: "#helper=127.0.0.1:8765&token=abc", pathname: "/mind-spim-qc/stitch.html", search: "" }, storage, (u) => replaced.push(u));
    expect(r).toEqual({ address: { host: "127.0.0.1:8765", token: "abc" }, fromLink: true, badLink: false });
    expect(replaced).toEqual(["/mind-spim-qc/stitch.html"]);
    // another page of the same tab: from storage, the address bar untouched
    const r2 = takeAddress({ hash: "", pathname: "/mind-spim-qc/index.html", search: "?a=1" }, storage, (u) => replaced.push(u));
    expect(r2.address).toEqual({ host: "127.0.0.1:8765", token: "abc" });
    expect(r2.fromLink).toBe(false);
    expect(replaced).toHaveLength(1);
    // a bad link is removed and reported, the stored helper kept
    const r3 = takeAddress({ hash: "#helper=evil.example:1&token=x", pathname: "/p", search: "" }, storage, (u) => replaced.push(u));
    expect(r3.badLink).toBe(true);
    expect(r3.address?.host).toBe("127.0.0.1:8765");
    expect(replaced[1]).toBe("/p");
    store.set("spimqc.helper", "not json");
    expect(stored(storage)).toBeNull();
  });
});

describe("paths", () => {
  it("builds /files URLs like the helper's path_to_url", () => {
    expect(filesPath("/data/a b/x_Blaze[00 x 01]_C00.ome.tif")).toBe("/files/data/a%20b/x_Blaze%5B00%20x%2001%5D_C00.ome.tif");
    expect(filesPath("D:\\data\\brain1\\x.tif")).toBe("/files/D%3A/data/brain1/x.tif");
    expect(filesPath("\\\\server\\share\\x")).toBe("/files///server/share/x");
    expect(isWindowsPath("C:\\")).toBe(true);
    expect(isWindowsPath("/data")).toBe(false);
  });

  it("joins zarr keys", () => {
    expect(joinPath("/data/a.ome.zarr", "/0/zarr.json")).toBe("/data/a.ome.zarr/0/zarr.json");
    expect(joinPath("/data/a.ome.zarr/", "zarr.json")).toBe("/data/a.ome.zarr/zarr.json");
    expect(joinPath("D:\\data\\a.ome.zarr", "/0/c/0/0")).toBe("D:\\data\\a.ome.zarr\\0\\c\\0\\0");
    expect(baseName("D:\\data\\brain1\\")).toBe("brain1");
    expect(baseName("/data/a.ome.zarr")).toBe("a.ome.zarr");
  });
});

// ---- against a fake helper -----------------------------------------------------------

describe("Helper client", () => {
  let server: Server;
  let root: string;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "helper-test-"));
    writeFileSync(join(root, "bytes.bin"), Uint8Array.from({ length: 1000 }, (_, i) => i & 255));
    writeFileSync(join(root, "stack.tif"), tiffStack(16, 8, 5));
    mkdirSync(join(root, "img.ome.zarr", "0"), { recursive: true });
    writeFileSync(join(root, "img.ome.zarr", "zarr.json"), '{"zarr_format": 3}');
    writeFileSync(join(root, "img.ome.zarr", "0", "chunk"), Uint8Array.from([1, 2, 3, 4, 5, 6]));
    server = await fakeHelper(root);
  });
  afterAll(() => server.close());

  const helper = () => new Helper({ host: hostOf(server), token: TOKEN });

  it("gets the version and describes the computer", async () => {
    const v = await helper().version();
    expect(v.spimprep_version).toBe("0.2.0");
    expect(describeHelper(v)).toBe("spimprep 0.2.0 · 32 cores · 128 GB · NVIDIA L40S");
  });

  it("accepts the current and the previous API version only", () => {
    expect(apiProblem({ ...VERSION, api_version: API_VERSION })).toBeNull();
    expect(apiProblem({ ...VERSION, api_version: API_VERSION + 1 })?.problem).toBe("version");
    expect(apiProblem({ ...VERSION, api_version: 0 })?.problem).toBe("version");
  });

  it("classifies failures", async () => {
    const bad = new Helper({ host: hostOf(server), token: "wrong" });
    await expect(bad.version()).rejects.toMatchObject({ problem: "token", status: 401 });
    const evil = new Helper({ host: hostOf(server), token: TOKEN }, (u, init) => fetch(u, { ...init, headers: { ...(init?.headers as object), Origin: "https://evil.example" } }));
    await expect(evil.version()).rejects.toMatchObject({ problem: "origin", status: 403 });
    // nothing listens: fetch throws TypeError, as when local network access is denied
    const closed = await new Promise<Server>((r) => {
      const s = createServer();
      s.listen(0, "127.0.0.1", () => r(s));
    });
    const host = hostOf(closed);
    await new Promise((r) => closed.close(r));
    const gone = new Helper({ host, token: TOKEN });
    const err = await gone.version().catch((e) => e);
    expect(err).toBeInstanceOf(HelperError);
    expect(err.problem).toBe("unreachable");
    const fsErr = await helper().fs(join(root, "nope")).catch((e) => e);
    expect(fsErr).toMatchObject({ problem: "other", status: 404, code: "not_found", field: "path" });
  });

  it("reads byte ranges as a ByteSource", async () => {
    const h = helper();
    const src = await h.source(join(root, "bytes.bin"));
    expect(src.size).toBe(1000);
    expect([...new Uint8Array(await src.read(10, 4))]).toEqual([10, 11, 12, 13]);
    expect(new Uint8Array(await src.read(990, 50))).toHaveLength(10); // clamped at the end
    expect(await h.size(join(root, "missing.bin"))).toBeNull();
    await expect(h.source(join(root, "missing.bin"))).rejects.toMatchObject({ status: 404 });
  });

  it("reads a TIFF plane through the helper like from memory", async () => {
    const src = await helper().source(join(root, "stack.tif"));
    const bytes = readFileSync(join(root, "stack.tif"));
    const mem = bufferSource(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) as ArrayBuffer);
    const [a, b] = await Promise.all([stackLayout(src), stackLayout(mem)]);
    const { planeStart: pa, ...la } = a;
    const { planeStart: pb, ...lb } = b;
    expect(la).toEqual(lb);
    expect([0, 1, 4].map(pa)).toEqual([0, 1, 4].map(pb));
    expect(a.pages).toBe(5);
    expect(await readPlane(src, a, 3)).toEqual(await readPlane(mem, b, 3));
    expect((await readHeader(src)).little).toBe(true);
  });

  it("falls back when the server sends the whole file", async () => {
    const s2 = await fakeHelper(root, { ignoreRange: true });
    try {
      const h = new Helper({ host: hostOf(s2), token: TOKEN });
      expect([...new Uint8Array((await h.range(join(root, "bytes.bin"), 5, 3))!)]).toEqual([5, 6, 7]);
    } finally {
      s2.close();
    }
  });

  it("is a zarrita store over a folder", async () => {
    const store = helper().store(join(root, "img.ome.zarr"));
    expect(new TextDecoder().decode(await store.get("/zarr.json"))).toContain("zarr_format");
    expect(await store.get("/0/zarr.json")).toBeUndefined();
    expect([...(await store.getRange!("/0/chunk", { offset: 2, length: 3 }))!]).toEqual([3, 4, 5]);
    expect([...(await store.getRange!("/0/chunk", { suffixLength: 2 }))!]).toEqual([5, 6]);
    expect(await store.getRange!("/0/nope", { offset: 0, length: 1 })).toBeUndefined();
  });

  it("lists a folder with sizes, without a request per file", async () => {
    let requests = 0;
    const h = new Helper({ host: hostOf(server), token: TOKEN }, (...a) => {
      requests++;
      return fetch(...a);
    });
    const folder = await helperFolder(h, root);
    expect(folder.path).toBe(root);
    expect((await folder.list()).sort()).toEqual(["bytes.bin", "stack.tif"]);
    const src = await folder.source("bytes.bin");
    expect(src?.size).toBe(1000);
    expect(await folder.source("img.ome.zarr")).toBeNull(); // folders aren't files
    expect(requests).toBe(1);
  });

  it("checks the API version on /api/version", async () => {
    const s3 = await fakeHelper(root, { version: { api_version: 99, spimprep_version: "9.0.0" } });
    try {
      const err = await new Helper({ host: hostOf(s3), token: TOKEN }).version().catch((e) => e);
      expect(err.problem).toBe("version");
      expect(err.message).toContain("9.0.0");
    } finally {
      s3.close();
    }
  });
});
