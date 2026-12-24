# SPIM QC (prototype)

**Use it:** https://www.khanlab.ca/mind-spim-qc/ · [Guide for microscopists](docs/user-guide.md)

Two more pages: **raw tiles** (`stitch.html`, [guide](docs/stitching.md)) checks
an unstitched UltraMicroscope Blaze folder (tile montage at stage positions,
`measurementInfo.txt`, full-resolution planes and side views) and, through a
local `spimprep serve`, queues it for stitching with spimprep; **install spimprep** (`install.html`) gives the install
and update commands for the visitor's platform and the latest release on PyPI.
With a local `spimprep serve` running (opened from the link it prints), every page
shows the helper's status and can open files by their path on that computer
([guide](docs/stitching.md#with-spimprep-serve-local-helper)).

Browser tool for microscope operators: drop a lightsheet image, check it, set its
orientation, and save a QC JSON. Files are read locally (h5wasm in a Web Worker,
mounted with WORKERFS, so only the needed chunks are read) and never uploaded.

```bash
npm install
npm run dev        # http://localhost:5173
npm test           # unit tests (vitest)
npm run typecheck
npm run build      # static site in dist/
```

`npm run lint` runs [oxlint](https://oxc.rs) with type-aware rules (`.oxlintrc.json`):
bugs such as async calls whose errors are lost, not style. CI runs it on every PR.

Reads Imaris `.ims` files, OME-Zarr folders (NGFF 0.4/0.5, dropped or chosen)
`.ozx` (zipped OME-Zarr) and NIfTI `.nii` / `.nii.gz` (read whole into memory,
with a block-mean pyramid made in the worker). The overview is read from the finest pyramid level
that fits 32M voxels per channel, stepping through axes much finer than the
others (some pyramids never downsample z). The worker computes the projections
along the three array axes once; the views of any orientation are flips and
transposes of these, so rotating is instant.

## Below the views

- **Full-resolution zooms**: the two brightest and two dimmest places in the
  tissue, and any place clicked on a view (the slice shown, or the brightest
  voxel along a projection). Each shows the x-y imaging plane and an x-z cut,
  as projections or slices, with black and white levels shared by the zooms of
  a channel, sharpness and saturated fraction. A zoom is read at the finest
  level whose chunks fit 1.5 GB (OME-Zarr with whole-plane chunks falls back to
  a coarser level).
- **Metrics** per channel, as in SPIMquant's QC: SNR, tissue/background,
  signal range, non-uniformity with depth and across the field, tissue volume,
  tissue at the edge of the image, and correlation between channels.
- **Resolution (experimental)**: full-resolution blocks at points spread through
  the tissue. Widths (FWHM) of small bright spots along x, y and z, the average
  spot, and the extra blur along z from the power spectra
  (`ln(Sz/Sxy) = c - (2 pi k)^2 (sz^2 - sxy^2)`, assuming isotropic structure).
  Tissue has few objects smaller than the PSF, so spot widths are upper bounds;
  compare scans of the same stain, ideally a nuclear one.
  By default the two light-sheet sides are compared: the tissue is split at its
  median position along image x (or y), points are spread through the 10-40% and
  60-90% bands of the tissue on each side, and a side more than 20% wider along
  z on two of three measures is flagged.

- **Segmentation tuning (experimental)**: SPIMquant's DoG blob segmentation
  (`dog+s{s}r{r}k{k}`, as `dogthresh.py`) on one full-resolution patch at a
  zoom's place, for a list of s, with k on a slider, a table of objects/mm³ per
  s and k, and the tune report's s × k montage. The level is read as zarrnii
  reads it (`downsample_near_isotropic`); blurs are mask-normalised, with zero
  outside the block, and use 4th-order recursive Gaussians (within 0.06% of
  scipy's `gaussian_filter`, truncate 4, at any sigma). k units are the median
  and 1.4826 MAD of the DoG in blocks spread through the tissue (default 8;
  dogthresh samples 64), or of the patch alone. No bias field correction: the
  pool threshold is 4 × the tissue median of the patch, and an option divides
  each block by its tissue median.

## Orientation

`OrientationStringXYZ` as in SPIMquant / zarrnii: one letter per image axis X, Y, Z
(X = last array axis) for the direction it increases towards. Views are drawn in
neurological convention with labelled edges; the rotate buttons keep handedness,
and mirroring is a separate, confirmed step, since a mirrored brain looks normal.

The views stay fixed (same boxes, labels and scale); only the brain turns
inside them.

The starting orientation is the one stored in the file if there is one (NIfTI:
from the header affine; OME-Zarr `xyz_orientation`, or the legacy `orientation` in Z, Y, X order, as zarrnii reads
them). Otherwise a preset is chosen from what wrote the file
(`DataSetInfo/ImarisDataSet` `Creator`):

| Written by | Preset |
|---|---|
| Imaris Stitcher / Viewer | `RAI` |
| ImarisConvert (single Blaze tile) | `RPI` |
| SPIMprep | `RPI` |

The first two are based on two scans of one brain: a 4x scan stitched in Imaris and a 1x scan converted with ImarisConvert.

## Checking without a browser

```bash
npx tsx scripts/psf-probe.ts <image> [points] [channels]   # metrics and resolution estimate
npx tsx scripts/zoom-probe.ts <image> [channel]            # zoom level, cost and timing
npx tsx scripts/sides-probe.ts <image> [channel] [points per side] [x|y]  # light-sheet sides
npx tsx scripts/dog-probe.ts <image> [channel] [z,y,x|bright|dim] [level] [brain|patch] [norm]  # DoG grid on a patch
node scripts/browser-dog.mjs http://localhost:4173 <image> out.png [place] [s list] [brain|patch]  # headless check of segmentation tuning
node scripts/browser-panels.mjs http://localhost:4173 <image> out.png  # headless check of the panels
npx tsx scripts/render-views.ts <image.ims|folder.ome.zarr> <RAI|file> out.png [channel]  # the three views as a PNG
node scripts/browser-smoke.mjs http://localhost:4173 <image> out.png  # headless Chromium, after `npx vite preview`
```

## Continuous integration

`.github/workflows/ci.yml` runs on every pull request (and on `main` after a
merge): `npm audit` of the runtime dependencies, the type check, the unit tests
(with a coverage summary on the run page; `npm run coverage` locally writes
`coverage/index.html`), the production build, actionlint on the workflows, and a smoke test
of the built site in headless Chromium. The smoke test opens every page and
checks for page or console errors, then opens a synthetic Imaris file, a
synthetic OME-Zarr folder and the bundled ABAv3 NIfTI, and checks that the
views draw, the orientation is read and turns, and the QC JSON saves. Its
screenshots are uploaded as the `smoke-screenshots` artifact. To run it locally:

```bash
npm run build && npx vite preview --port 4173 --strictPort &
npm run fixtures -- /tmp/fixtures         # synthetic.ims and synthetic.ome.zarr, about 1 MB
npm run smoke -- http://localhost:4173 /tmp/fixtures /tmp/smoke
```

It needs Chromium for playwright-core (`npx playwright-core install --only-shell chromium`).

## Deploying

The site is static (`npm run build` writes `dist/`, with relative paths, so it
works at any URL path). `.github/workflows/deploy.yml` runs the type check and
tests, builds, and publishes to GitHub Pages on every push to `main`.

On the free GitHub plan Pages needs a public repository. To set it up in a
repository: Settings → Pages → Source: **GitHub Actions**. A project site is
served under the owner's Pages domain:

| Repository | URL |
|---|---|
| `khanlab/mind-spim-qc` | https://www.khanlab.ca/mind-spim-qc/ (the `khanlab.github.io` site has the custom domain `www.khanlab.ca`) |
| `mind-western/<name>` | https://www.mind-western.ca/&lt;name&gt;/ (the `mind-western.github.io` site has the custom domain `www.mind-western.ca`) |

To serve it on the MIND domain, either:

- **Move the repository to the `mind-western` organization** (Settings →
  Transfer ownership), then turn Pages on there with Source: GitHub Actions.
  It is then at `https://www.mind-western.ca/<name>/` with no DNS change, and
  GitHub redirects the old repository URL.
- **Or give it its own subdomain**, e.g. `qc.mind-western.ca`, keeping the
  repository where it is: add a DNS record `CNAME qc → khanlab.github.io` (for a
  repository in `khanlab`) at the `mind-western.ca` DNS provider, then enter the
  domain in Settings → Pages → Custom domain and tick Enforce HTTPS once the
  certificate is issued.

HTTPS matters: the folder picker (File System Access API) only works on secure
pages. Nothing else is needed from the server (no special headers).
