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
  /** spimprep serve's default for runs' work folders (null: next to the output); newer helpers */
  work_root?: string | null;
  /** spimprep serve's default for deleting the intermediate zarrs; newer helpers */
  clean_work?: boolean;
  queue?: QueueState;
}

/** The helper's queue (feature "queue"): manual mode starts paused. */
export interface QueueState {
  mode: "manual" | "auto";
  paused: boolean;
  queued: number;
  running: number;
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

export interface FsRoots {
  roots: { path: string; label: string; free_bytes?: number | null }[];
  recent: string[];
}

export interface CheckProblem {
  level: "error" | "warning" | "info";
  text: string;
}

export interface CheckResult {
  ok: boolean;
  acquisition: {
    prefix: string;
    tiles: number[];
    n_tiles?: number;
    channels: string[];
    shape_zyx: number[];
    spacing_zyx_um: number[];
    bytes: number;
  } | null;
  problems: CheckProblem[];
  disk?: { work_bytes: number; output_bytes: number; formats: string[]; free_bytes: number | null; work_free_bytes: number | null };
}

export interface CheckRequest {
  input: string;
  output?: string;
  work?: string;
  formats?: string[];
  channels?: string[];
}

export interface RunRequest {
  input: string;
  output: string;
  formats?: string[] | null;
  channels?: string[] | null;
  work?: string | null;
  clean_work?: boolean;
  set?: Record<string, unknown>;
}

export type RunState = "queued" | "running" | "done" | "failed" | "cancelled" | "interrupted";

export interface RunQc {
  status: "pass" | "flag" | string;
  n_flags?: number;
  flags?: string[];
  report?: string | null;
}

export interface RunView {
  id: string;
  state: RunState;
  input: string;
  output: string;
  outputs: Record<string, string>;
  formats: string[] | null;
  channels: string[] | null;
  work: string;
  created: string;
  started: string | null;
  finished: string | null;
  step: string | null;
  fraction: number;
  step_fraction: number | null;
  steps: Record<string, { seconds?: number }>;
  qc: RunQc | null;
  error: string | null;
  exit_code: number | null;
  notes: { t: string; message: string }[];
  last_seq: number;
  command: string[];
  spimprep_version: string;
  position?: number;
}

/** One line of GET /api/runs/{id}/events. */
export interface RunEvent {
  seq: number;
  t: string;
  type: "state" | "step" | "progress" | "log" | "qc" | "note" | string;
  [k: string]: unknown;
}

export interface UpdateStatus {
  installed: string;
  latest: string | null;
  update_available: boolean;
  install: string;
  pinned: boolean;
  gpu: boolean;
  command: string[] | null;
  command_line: string | null;
  instructions: string | null;
  replace_after_exit: boolean;
  job?: {
    state: "running" | "done" | "failed" | "handed_off";
    version: string;
    command_line: string;
    exit_code: number | null;
    error?: string;
    log: string;
  };
}

/**
 * Splits NDJSON text into complete lines: the parsed objects and the unfinished
 * rest (to prepend to the next chunk).
 */
export function ndjsonLines(buffer: string): { items: unknown[]; rest: string } {
  const parts = buffer.split("\n");
  const rest = parts.pop() ?? "";
  const items: unknown[] = [];
  for (const line of parts) {
    const t = line.trim();
    if (!t) continue;
    try {
      items.push(JSON.parse(t));
    } catch {
      /* a broken line: skip it */
    }
  }
  return { items, rest };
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

  fsRoots(): Promise<FsRoots> {
    return this.json<FsRoots>("/api/fs/roots");
  }

  private post<T>(path: string, body: unknown): Promise<T> {
    return this.json<T>(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  }

  check(body: CheckRequest): Promise<CheckResult> {
    return this.post<CheckResult>("/api/check", body);
  }

  async runs(): Promise<RunView[]> {
    return (await this.runsAndQueue()).runs;
  }

  /** GET /api/runs; `queue` is null for helpers without the "queue" feature. */
  async runsAndQueue(): Promise<{ runs: RunView[]; queue: QueueState | null }> {
    const j = await this.json<{ runs: RunView[]; queue?: QueueState }>("/api/runs");
    return { runs: j.runs, queue: j.queue ?? null };
  }

  /** POST /api/queue: start (paused = false) or pause the queue. */
  setQueue(paused: boolean): Promise<QueueState> {
    return this.post<QueueState>("/api/queue", { paused });
  }

  run(id: string): Promise<RunView> {
    return this.json<RunView>(`/api/runs/${encodeURIComponent(id)}`);
  }

  /**
   * POST /api/runs. A refused run throws a HelperError with the code, field and
   * (for a failed input check) the check's problems.
   */
  async submitRun(body: RunRequest): Promise<RunView> {
    const r = await this.request("/api/runs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }, [404, 409, 422]);
    const j = await r.json();
    if (!r.ok) {
      const err = new HelperError(j.error ?? `helper: HTTP ${r.status}`, "other", r.status, j.code ?? null, j.field ?? null);
      (err as HelperError & { problems?: CheckProblem[] }).problems = j.problems;
      throw err;
    }
    return j as RunView;
  }

  cancelRun(id: string): Promise<RunView> {
    return this.post<RunView>(`/api/runs/${encodeURIComponent(id)}/cancel`, {});
  }

  runQc(id: string): Promise<any> {
    return this.json(`/api/runs/${encodeURIComponent(id)}/qc`);
  }

  /** The run's QC report as a Blob (shown from a blob URL, so no token in a URL). */
  async runReport(id: string): Promise<Blob> {
    const r = await this.request(`/api/runs/${encodeURIComponent(id)}/report`);
    return new Blob([await r.arrayBuffer()], { type: "text/html" });
  }

  /**
   * Follows a run's events from after `since` until the stream ends (the run
   * finished, or the connection dropped: then the caller reconnects with the
   * last seq it saw). Returns that last seq.
   */
  async events(id: string, since: number, onEvent: (e: RunEvent) => void, signal?: AbortSignal): Promise<number> {
    const r = await this.request(`/api/runs/${encodeURIComponent(id)}/events?since=${since}`, { signal });
    let last = since;
    if (!r.body) return last;
    const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        const { items, rest } = ndjsonLines(buf + value);
        buf = rest;
        for (const e of items as RunEvent[]) {
          if (typeof e.seq === "number" && e.seq <= last) continue;
          if (typeof e.seq === "number") last = e.seq;
          onEvent(e);
        }
      }
    } catch (e) {
      if ((e as Error).name !== "AbortError") throw new HelperError(`events of ${id}: ${(e as Error).message}`, "unreachable");
    }
    return last;
  }

  /** GET /api/update (contacts PyPI: only on request). */
  update(): Promise<UpdateStatus> {
    return this.json<UpdateStatus>("/api/update");
  }

  /** POST /api/update: 202, or a refusal (HelperError with its code). */
  startUpdate(): Promise<{ state: string; version: string; message: string }> {
    return this.post("/api/update", {});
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

/** a > b for release versions like 0.2.0 (pre-releases sort before the release). */
export function isNewer(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const key = (v: string) => {
    const m = /^v?(\d+(?:\.\d+)*)(.*)$/.exec(v.trim());
    if (!m) return { nums: [0], final: 0 };
    const nums = m[1].split(".").map(Number);
    while (nums.length > 1 && nums[nums.length - 1] === 0) nums.pop();
    const rest = m[2].split("+")[0];
    return { nums, final: !rest ? 1 : /^\.?post/.test(rest) ? 2 : 0 };
  };
  const x = key(a);
  const y = key(b);
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i++) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
    if (d) return d > 0;
  }
  return x.final > y.final;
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
