/**
 * Connection to a local `spimprep serve` helper (khanlab/SPIMprep,
 * spimprep_core/docs/helper-api.md). No DOM here, so it is tested in node.
 *
 * The helper prints a link to this site with `#helper=127.0.0.1:PORT&token=…`.
 * The fragment never reaches the web server; the page takes it out of the
 * address bar and keeps it in sessionStorage (this tab only). Every request
 * sends the token as `Authorization: Bearer …`, never in a URL.
 */
import type { AsyncReadable, RangeQuery } from "@zarrita/storage";
import type { ByteSource } from "../stitch/tiff";

/** The helper API versions this site works with: the current one and the previous one. */
export const API_VERSION = 1;
export const SUPPORTED_API = [API_VERSION - 1, API_VERSION].filter((v) => v >= 1);

const STORAGE_KEY = "spimqc.helper";

export interface HelperAddress {
  /** host:port, e.g. 127.0.0.1:8765 */
  host: string;
  token: string;
}

export interface HelperVersion {
  api_version: number;
  spimprep_version: string;
  latest_version: string | null;
  features: string[];
  platform: { os: string; release: string; machine: string; python: string };
  cpus: number;
  memory_bytes: number | null;
  gpus: { name: string; memory_bytes: number | null }[];
  roots: string[] | null;
  max_runs: number;
}

export interface FsEntry {
  name: string;
  kind: "dir" | "file";
  size?: number;
  mtime?: string;
  blaze?: boolean;
}

export interface FsListing {
  path: string;
  parent: string | null;
  blaze: boolean;
  free_bytes: number | null;
  entries: FsEntry[];
}

/** Only loopback: a link must not send the token (or file requests) anywhere else. */
export function validHost(host: string): boolean {
  return /^(127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$/.test(host) && Number(host.split(":").pop()) <= 65535;
}

/**
 * The helper address in a URL fragment (`#helper=…&token=…`), and the fragment
 * without those two (other fragment parameters are kept). null without a helper.
 */
export function parseFragment(hash: string): { address: HelperAddress | null; rest: string } {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const host = params.get("helper");
  const token = params.get("token");
  if (host === null && token === null) return { address: null, rest: hash };
  params.delete("helper");
  params.delete("token");
  const rest = params.toString();
  const address = host && token && validHost(host) ? { host, token } : null;
  return { address, rest: rest ? `#${rest}` : "" };
}

export interface StorageLike {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
}

/**
 * Takes a helper link out of the address bar into storage. Returns the stored
 * address (from this link or an earlier one in this tab), and whether a link was
 * in the address. Call once when the page loads.
 */
export function takeAddress(
  loc: { hash: string; pathname: string; search: string },
  storage: StorageLike,
  replace: (url: string) => void,
): { address: HelperAddress | null; fromLink: boolean; badLink: boolean } {
  const { address, rest } = parseFragment(loc.hash);
  const hadLink = rest !== loc.hash;
  if (hadLink) {
    replace(loc.pathname + loc.search + rest);
    if (address) storage.setItem(STORAGE_KEY, JSON.stringify(address));
  }
  return { address: address ?? stored(storage), fromLink: hadLink && !!address, badLink: hadLink && !address };
}

export function stored(storage: StorageLike): HelperAddress | null {
  try {
    const a = JSON.parse(storage.getItem(STORAGE_KEY) ?? "null");
    return a && typeof a.host === "string" && typeof a.token === "string" && validHost(a.host) ? a : null;
  } catch {
    return null;
  }
}

export function forget(storage: StorageLike) {
  storage.removeItem(STORAGE_KEY);
}

/** Why a helper can't be used. */
export type HelperProblem =
  /** fetch failed before reaching the helper: local network access not allowed, or no helper on that port */
  | "unreachable"
  /** the helper answered 401: it was restarted (new token) */
  | "token"
  /** 403 bad_origin: this site is not on the helper's allowlist */
  | "origin"
  /** api_version not supported */
  | "version"
  | "other";

export class HelperError extends Error {
  constructor(
    message: string,
    readonly problem: HelperProblem,
    readonly status: number | null = null,
    readonly code: string | null = null,
    readonly field: string | null = null,
  ) {
    super(message);
  }
}

/** A HelperError("version") when this site doesn't support the helper's API, else null. */
export function apiProblem(v: HelperVersion): HelperError | null {
  if (SUPPORTED_API.includes(v.api_version)) return null;
  return new HelperError(
    `spimprep ${v.spimprep_version} speaks helper API ${v.api_version}; this site needs ${SUPPORTED_API.join(" or ")}`,
    "version",
  );
}

/** True for a path on Windows (drive letter or UNC). */
export function isWindowsPath(path: string): boolean {
  return /^[A-Za-z]:([\\/]|$)/.test(path) || /^(\\\\|\/\/)[^\\/]/.test(path);
}

/** `/files/…` for a native absolute path (mirrors serve/paths.py path_to_url). */
export function filesPath(path: string): string {
  const win = isWindowsPath(path);
  const p = win ? path.replace(/\\/g, "/") : path.replace(/^\/+/, "");
  return "/files/" + p.split("/").map(encodeURIComponent).join("/");
}

/** Joins a folder and a relative (zarr) key with the folder's separator. */
export function joinPath(dir: string, rel: string): string {
  const sep = isWindowsPath(dir) && !dir.includes("/") ? "\\" : "/";
  const parts = rel.replace(/^\/+/, "").split("/").filter(Boolean);
  return [dir.replace(/[\\/]+$/, ""), ...parts].join(sep);
}

export function baseName(path: string): string {
  return path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? path;
}

export class Helper {
  readonly base: string;
  constructor(
    readonly address: HelperAddress,
    private readonly fetchFn: typeof fetch = (...a) => fetch(...a),
  ) {
    this.base = `http://${address.host}`;
  }

  get headers(): Record<string, string> {
    return { Authorization: `Bearer ${this.address.token}` };
  }

  /** fetch with the token; network failures and HTTP errors become HelperError. */
  async request(path: string, init: RequestInit = {}, okStatuses: number[] = []): Promise<Response> {
    let r: Response;
    try {
      r = await this.fetchFn(this.base + path, { ...init, headers: { ...this.headers, ...(init.headers as Record<string, string>) }, cache: "no-store" });
    } catch (e) {
      throw new HelperError(`could not reach the helper at ${this.address.host}: ${(e as Error).message}`, "unreachable");
    }
    if (r.ok || okStatuses.includes(r.status)) return r;
    let body: { error?: string; code?: string; field?: string } = {};
    try {
      body = await r.json();
    } catch {
      /* not JSON */
    }
    const problem: HelperProblem = r.status === 401 ? "token" : r.status === 403 && body.code === "bad_origin" ? "origin" : "other";
    throw new HelperError(body.error ?? `helper: HTTP ${r.status}`, problem, r.status, body.code ?? null, body.field ?? null);
  }

  async json<T>(path: string, init: RequestInit = {}): Promise<T> {
    return (await this.request(path, init)).json() as Promise<T>;
  }

  /** GET /api/version, and a HelperError("version") for an API this site doesn't know. */
  async version(): Promise<HelperVersion> {
    const v = await this.json<HelperVersion>("/api/version");
    const problem = apiProblem(v);
    if (problem) throw problem;
    return v;
  }

  fs(path: string): Promise<FsListing> {
    return this.json<FsListing>("/api/fs?" + new URLSearchParams({ path }));
  }

  check(body: { input: string; output?: string; formats?: string[]; channels?: string[] }): Promise<any> {
    return this.json("/api/check", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  }

  fileUrl(path: string): string {
    return this.base + filesPath(path);
  }

  /** Size of a file (HEAD), or null when it doesn't exist. */
  async size(path: string): Promise<number | null> {
    const r = await this.request(filesPath(path), { method: "HEAD" }, [404]);
    if (r.status === 404) return null;
    return Number(r.headers.get("Content-Length"));
  }

  /**
   * Bytes [offset, offset + length) of a file; null when the file doesn't
   * exist. Shorter at the end of the file.
   */
  async range(path: string, offset: number, length: number): Promise<ArrayBuffer | null> {
    if (length <= 0) return new ArrayBuffer(0);
    const r = await this.request(filesPath(path), { headers: { Range: `bytes=${offset}-${offset + length - 1}` } }, [404, 416]);
    if (r.status === 404) return null;
    if (r.status === 416) return new ArrayBuffer(0);
    const buf = await r.arrayBuffer();
    // 200: the server sent the whole file
    return r.status === 200 ? buf.slice(offset, offset + length) : buf;
  }

  async whole(path: string): Promise<ArrayBuffer | null> {
    const r = await this.request(filesPath(path), {}, [404]);
    return r.status === 404 ? null : r.arrayBuffer();
  }

  /** A ByteSource over a file (size from a listing, or a HEAD request). */
  async source(path: string, size?: number): Promise<ByteSource> {
    const n = size ?? (await this.size(path));
    if (n === null) throw new HelperError(`no such file: ${path}`, "other", 404);
    return {
      size: n,
      read: async (o, len) => (await this.range(path, o, Math.min(len, n - o))) ?? new ArrayBuffer(0),
    };
  }

  /** A zarrita store over a folder (an OME-Zarr), read through /files. */
  store(dir: string): AsyncReadable {
    return {
      get: async (key: string) => {
        const buf = await this.whole(joinPath(dir, key));
        return buf ? new Uint8Array(buf) : undefined;
      },
      getRange: async (key: string, range: RangeQuery) => {
        const path = joinPath(dir, key);
        let buf: ArrayBuffer | null;
        if ("suffixLength" in range) {
          const r = await this.request(filesPath(path), { headers: { Range: `bytes=-${range.suffixLength}` } }, [404]);
          buf = r.status === 404 ? null : await r.arrayBuffer();
        } else buf = await this.range(path, range.offset, range.length);
        return buf ? new Uint8Array(buf) : undefined;
      },
    };
  }
}

/** A folder seen through the helper: its file names, and a ByteSource per file. */
export interface SourceFolder {
  name: string;
  /** the folder's path on the helper's computer (null for dropped folders) */
  path: string | null;
  list(): Promise<string[]>;
  source(name: string): Promise<ByteSource | null>;
}

export async function helperFolder(helper: Helper, path: string): Promise<SourceFolder> {
  const listing = await helper.fs(path);
  const sizes = new Map(listing.entries.filter((e) => e.kind === "file").map((e) => [e.name, e.size ?? 0]));
  return {
    name: baseName(listing.path),
    path: listing.path,
    list: async () => [...sizes.keys()],
    source: async (name) => (sizes.has(name) ? helper.source(joinPath(listing.path, name), sizes.get(name)) : null),
  };
}

export function formatGiB(bytes: number | null | undefined): string {
  return bytes ? `${Math.round(bytes / 2 ** 30)} GB` : "?";
}

/** One line about the helper's computer, e.g. "spimprep 0.2.0 · 32 cores · 128 GB · NVIDIA RTX A5000". */
export function describe(v: HelperVersion): string {
  const parts = [`spimprep ${v.spimprep_version}`, `${v.cpus} cores`];
  if (v.memory_bytes) parts.push(formatGiB(v.memory_bytes));
  if (v.gpus.length) parts.push(v.gpus.map((g) => g.name).join(", "));
  return parts.join(" · ");
}
