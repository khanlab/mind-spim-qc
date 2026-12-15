/** Install / update instructions for spimprep, for the visitor's platform and the latest release. */

import { detectPlatform, gpuCheckCommand, installCommand, latestRelease, runCommand, updateCommand, uvInstallCommand, type InstallOptions, type Platform } from "../stitch/command";

import { initHelper } from "../helper/status";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

let version: string | null = null;

function options(): InstallOptions {
  const platform = $<HTMLSelectElement>("platform").value as Platform;
  const mode = $<HTMLSelectElement>("mode").value as InstallOptions["mode"];
  return { platform, mode: version ? mode : "latest", gpu: platform !== "macos" && $<HTMLInputElement>("gpu").checked, version };
}

function render() {
  const o = options();
  document.querySelectorAll<HTMLElement>("[data-os]").forEach((el) => (el.hidden = el.dataset.os !== o.platform));
  $("gpu-label").hidden = o.platform === "macos";
  document.querySelectorAll<HTMLElement>("[data-gpu]").forEach((el) => (el.hidden = !o.gpu || (el.dataset.gpu !== "any" && el.dataset.gpu !== o.platform)));
  $("cmd-gpu-check").textContent = gpuCheckCommand(o.platform);
  $("cmd-uv").textContent = uvInstallCommand(o.platform);
  $("cmd-install").textContent = installCommand(o);
  $("cmd-update").textContent = updateCommand(o);
  $("cmd-run").textContent = runCommand({
    input: o.platform === "windows" ? "D:\\data\\brain1" : "/data/brain1",
    output: o.platform === "windows" ? "D:\\data\\brain1.ome.zarr" : "/data/brain1.ome.zarr",
    format: "ome_zarr",
    stains: ["YOPRO", "Abeta", "Iba1"],
    platform: o.platform,
  });
  const notes: string[] = [];
  if (o.mode === "pinned") notes.push(`Installs spimprep ${o.version} with the dependency versions it was tested with.`);
  else notes.push("Installs the newest spimprep and the newest version of each dependency.");
  if (o.platform === "linux" && !o.gpu) notes.push("Uses the CPU build of PyTorch, which is much smaller than the CUDA one.");
  if (o.gpu && o.platform === "linux") notes.push("Needs an NVIDIA driver for CUDA 12 (driver 525 or newer). If GPU fusion fails, the container below has everything pinned.");
  if (o.gpu && o.platform === "windows") {
    notes.push("Installs the CUDA 12.4 build of PyTorch (about 2.5 GB) and CuPy; it needs the CUDA Toolkit from the step above.");
    if (o.mode === "pinned") notes.push("spimprep itself is pinned to this release; there is no lock file of tested dependency versions for Windows GPU yet.");
  }
  if (o.platform === "macos") notes.push("Apple silicon and Intel Macs run on the CPU.");
  $("install-note").textContent = notes.join(" ");
  $("update-text").textContent =
    o.mode === "pinned"
      ? "Run the install command again when a new release is out (this page always shows the latest one). It replaces the installed version."
      : "Upgrades spimprep and its dependencies to the newest versions.";
  const v = o.version ?? "latest";
  $("cmd-apptainer").textContent = `apptainer build spimprep-core-${v}.sif docker://ghcr.io/khanlab/spimprep-core:${v}\napptainer run --nv -B /data spimprep-core-${v}.sif run /data/brain1 /data/brain1.ome.zarr`;
}

async function init() {
  $<HTMLSelectElement>("platform").value = detectPlatform();
  for (const id of ["platform", "mode", "gpu"]) $(id).addEventListener("change", render);
  document.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button.copy");
    if (!b) return;
    void navigator.clipboard.writeText($(b.dataset.copy!).textContent ?? "").then(() => {
      b.textContent = "Copied";
      setTimeout(() => (b.textContent = "Copy"), 1200);
    });
  });
  render();
  const r = await latestRelease();
  version = r?.version ?? null;
  $("release").innerHTML = r
    ? `Latest release: <b>spimprep-core ${r.version}</b>${r.date ? ` (${r.date})` : ""} · <a href="https://github.com/khanlab/SPIMprep/releases/tag/spimprep-core-v${r.version}" target="_blank" rel="noopener">release notes</a>`
    : `Could not reach PyPI to look up the latest release; the commands below install the newest version.`;
  if (!r) $<HTMLSelectElement>("mode").disabled = true;
  render();
}

void init();
void initHelper();
