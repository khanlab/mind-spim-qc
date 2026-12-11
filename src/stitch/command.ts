/** Commands to paste into a terminal: spimprep runs, and installing or updating spimprep. */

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

export interface RunOptions {
  input: string;
  output: string;
  format: OutputFormat;
  stains: string[];
  platform: Platform;
}

export function runCommand(o: RunOptions): string {
  const q = (s: string) => quote(s, o.platform);
  const args = ["spimprep", "run", q(cleanPath(o.input) || "INPUT_FOLDER"), q(cleanPath(o.output) || "OUTPUT")];
  if (o.format === "both") args.push("--format", "ome_zarr", "--format", "imaris");
  const stains = o.stains.map((s) => s.trim());
  if (stains.length && stains.every(Boolean)) args.push("--channels", ...stains.map(q));
  return args.join(" ");
}

// ---- install and update --------------------------------------------------------------

export const PACKAGE = "spimprep-core";
const LOCK_URL = (v: string, file: string) =>
  `https://raw.githubusercontent.com/khanlab/SPIMprep/spimprep-core-v${v}/spimprep_core/deploy/${file}`;
const TORCH_INDEX = (variant: "cpu" | "cu124") => `--index https://download.pytorch.org/whl/${variant} --index-strategy unsafe-best-match`;

export interface InstallOptions {
  platform: Platform;
  /** "pinned": the tested dependency versions of one release; "latest": newest of everything */
  mode: "pinned" | "latest";
  /** Linux: NVIDIA GPU fusion (cupy) */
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
  const gpu = o.gpu && o.platform === "linux";
  const parts = ["uv tool install --python 3.12"];
  if (o.mode === "pinned" && o.version) {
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
