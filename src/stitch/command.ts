/** spimprep run requests (output, work folder, stains, config keys), the equivalent command line, and commands to install or update spimprep. */

export type Platform = "windows" | "macos" | "linux";

export function detectPlatform(): Platform {
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const p = (nav.userAgentData?.platform || navigator.platform || navigator.userAgent).toLowerCase();
  if (p.includes("win")) return "windows";
  if (p.includes("mac")) return "macos";
  return "linux";
}

/** Quotes one argument for PowerShell / cmd (Windows) or a POSIX shell. */
export function quote(arg: string, platform: Platform): string {
  if (platform === "windows") return /[\s"&|<>^();,'`$]/.test(arg) || !arg ? `"${arg.replace(/"/g, '\\"')}"` : arg;
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** Strips the quotes that "Copy as path" (Windows) or a pasted shell argument brings along. */
export function cleanPath(p: string): string {
  const t = p.trim();
  return /^(["']).*\1$/.test(t) ? t.slice(1, -1) : t;
}

export type OutputFormat = "ome_zarr" | "imaris" | "both";

export function defaultOutput(input: string, format: OutputFormat): string {
  const trimmed = cleanPath(input).replace(/[\\/]+$/, "");
  const base = trimmed ? `${trimmed}_stitched` : "sample";
  return base + (format === "ome_zarr" ? ".ome.zarr" : format === "imaris" ? ".ims" : "");
}

/** The output path without its .ome.zarr / .ims suffix. */
export function outputStem(output: string): string {
  return cleanPath(output).replace(/[\\/]+$/, "").replace(/(\.ome\.zarr|\.ims)$/i, "");
}

/**
 * A run's work folder, as spimprep serve makes it: `<root>/<output name>_work`,
 * or next to the output (`<output stem>_work`) without a root.
 */
export function workFolder(output: string, root: string): string {
  const stem = outputStem(output);
  if (!stem) return "";
  const r = cleanPath(root).replace(/[\\/]+$/, "");
  if (!r) return `${stem}_work`;
  const name = stem.split(/[\\/]/).pop()!;
  // the root's own separator; a bare drive ("D:") is Windows
  const sep = r.includes("\\") ? "\\" : r.includes("/") ? "/" : /^[A-Za-z]:$/.test(r) ? "\\" : "/";
  return `${r}${sep}${name}_work`;
}

export interface RunOptions {
  input: string;
  output: string;
  format: OutputFormat;
  stains: string[];
  platform: Platform;
  /** config keys (`--set key=value`), as parseSets gives them */
  sets?: [string, string][];
}

export function runCommand(o: RunOptions): string {
  const q = (s: string) => quote(s, o.platform);
  const args = ["spimprep", "run", q(cleanPath(o.input) || "INPUT_FOLDER"), q(cleanPath(o.output) || "OUTPUT")];
  if (o.format === "both") args.push("--format", "ome_zarr", "--format", "imaris");
  const stains = channelNames(o.stains);
  if (stains) args.push("--channels", ...stains.map(q));
  for (const [k, v] of o.sets ?? []) args.push("--set", q(`${k}=${v}`));
  return args.join(" ");
}

/** The stain names when every channel has one, else null (spimprep then uses C00, C01, …). */
export function channelNames(stains: string[]): string[] | null {
  const s = stains.map((x) => x.trim());
  return s.length && s.every(Boolean) ? s : null;
}

/** `formats` of a run request for a format choice. */
export function runFormats(format: OutputFormat): string[] {
  return format === "both" ? ["ome_zarr", "imaris"] : [format];
}

/**
 * "key=value" lines (blank lines and # comments skipped). `pairs` keeps the
 * text for the command line; `values` parses each value as JSON (else a
 * string) for a run request, like `--set` parses YAML.
 */
export function parseSets(text: string): { pairs: [string, string][]; values: Record<string, unknown>; errors: string[] } {
  const pairs: [string, string][] = [];
  const values: Record<string, unknown> = {};
  const errors: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const i = line.indexOf("=");
    const key = i > 0 ? line.slice(0, i).trim() : "";
    if (!/^[A-Za-z_][\w]*(\.[A-Za-z_][\w]*)*$/.test(key)) {
      errors.push(`not key=value: ${line}`);
      continue;
    }
    const v = line.slice(i + 1).trim();
    pairs.push([key, v]);
    try {
      values[key] = JSON.parse(v);
    } catch {
      values[key] = v;
    }
  }
  return { pairs, values, errors };
}

// ---- install and update --------------------------------------------------------------

export const PACKAGE = "spimprep-core";
const LOCK_URL = (v: string, file: string) =>
  `https://raw.githubusercontent.com/khanlab/SPIMprep/spimprep-core-v${v}/spimprep_core/deploy/${file}`;
const TORCH_INDEX = (variant: "cpu" | "cu124") => `--index https://download.pytorch.org/whl/${variant} --index-strategy unsafe-best-match`;
/** Windows GPU: PyPI's Windows torch is CPU-only, so take this CUDA 12.4 build from the PyTorch index.
 * Pinned exactly: with unsafe-best-match uv would otherwise pick the newer CPU torch from PyPI. */
export const WINDOWS_GPU_TORCH = "torch==2.6.0+cu124";

export interface InstallOptions {
  platform: Platform;
  /** "pinned": the tested dependency versions of one release; "latest": newest of everything */
  mode: "pinned" | "latest";
  /** NVIDIA GPU (cupy fusion, CUDA torch): Linux and Windows */
  gpu: boolean;
  version: string | null;
}

export function uvInstallCommand(platform: Platform): string {
  return platform === "windows"
    ? `powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"`
    : "curl -LsSf https://astral.sh/uv/install.sh | sh";
}

/** One-line `uv tool install` command for spimprep. */
export function installCommand(o: InstallOptions): string {
  const gpu = o.gpu && o.platform !== "macos";
  const parts = ["uv tool install --python 3.12"];
  if (gpu && o.platform === "windows") {
    // no Windows GPU lock file: the CUDA torch build is pinned, the rest is resolved
    if (o.mode === "pinned" && o.version) parts.push("--force");
    parts.push(TORCH_INDEX("cu124"), `--with ${quoteSpec(WINDOWS_GPU_TORCH, o.platform)}`);
    parts.push(quoteSpec(`${PACKAGE}[gpu]${o.mode === "pinned" && o.version ? `==${o.version}` : ""}`, o.platform));
  } else if (o.mode === "pinned" && o.version) {
    // the lock files pin torch: CPU builds from the PyTorch index, or the CUDA 12.4 build for GPUs
    parts.push("--force");
    if (gpu) parts.push(TORCH_INDEX("cu124"), `--with-requirements ${LOCK_URL(o.version, "requirements-gpu-linux.txt")}`);
    else parts.push(TORCH_INDEX("cpu"), `--with-requirements ${LOCK_URL(o.version, "requirements-cpu.txt")}`);
    parts.push(quoteSpec(`${PACKAGE}${gpu ? "[gpu]" : ""}==${o.version}`, o.platform));
  } else {
    // PyPI's Linux torch bundles CUDA (several GB); without a GPU the CPU build is much smaller
    if (o.platform === "linux" && !gpu) parts.push(TORCH_INDEX("cpu"));
    parts.push(gpu ? quoteSpec(`${PACKAGE}[gpu]`, o.platform) : PACKAGE);
  }
  return parts.join(" ");
}

/** Command that checks that torch and cupy both see the GPU (PowerShell on Windows). */
export function gpuCheckCommand(platform: Platform): string {
  const code = "import torch, cupy; print(torch.cuda.is_available()); print(cupy.arange(10).sum())";
  return platform === "windows"
    ? `& "$(uv tool dir)\\${PACKAGE}\\Scripts\\python.exe" -c "${code}"`
    : `"$(uv tool dir)/${PACKAGE}/bin/python" -c '${code}'`;
}

function quoteSpec(spec: string, platform: Platform): string {
  // [ ] are glob characters in zsh/bash; PowerShell is fine with double quotes too
  return platform === "windows" ? `"${spec}"` : `'${spec}'`;
}

export function updateCommand(o: InstallOptions): string {
  // a pinned install is replaced by installing the new version; a latest install is upgraded in place
  return o.mode === "pinned" ? installCommand(o) : `uv tool upgrade ${PACKAGE}`;
}

export interface Release {
  version: string;
  date: string | null;
}

/** Newest release on PyPI (sends CORS headers), or null. */
export async function latestRelease(fetchFn: typeof fetch = fetch): Promise<Release | null> {
  try {
    const r = await fetchFn(`https://pypi.org/pypi/${PACKAGE}/json`, { cache: "no-cache" });
    if (!r.ok) return null;
    const j = await r.json();
    return { version: j.info.version, date: j.urls?.[0]?.upload_time_iso_8601?.slice(0, 10) ?? null };
  } catch {
    return null;
  }
}
