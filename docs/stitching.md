# Raw tiles: check a Blaze acquisition before stitching

The [raw tiles page](https://www.khanlab.ca/mind-spim-qc/stitch.html) checks an
UltraMicroscope Blaze acquisition folder (one OME-TIFF z-stack per tile and
channel, `…_Blaze[00 x 00]_C00.ome.tif`, plus `measurementInfo.txt`) and queues
it for stitching with [spimprep](https://github.com/khanlab/SPIMprep/tree/main/spimprep_core).
Like the rest of SPIM QC, it runs in the browser and **nothing is uploaded**.

Stitching goes through `spimprep serve`, a small program on the computer with
the data ([below](#with-spimprep-serve-local-helper)): the page then finds the
acquisition there and queues the runs. Without it the page can still **show**
an acquisition: drag its folder onto the page, or use **Choose folder** (Chrome
and Edge; in Firefox, drag the folder). Browsers don't tell a page where a
dropped folder is, so dropped folders can't be stitched; the page links to the
install page instead.

## Example data

Small acquisitions in the Blaze's file format (mouse brain, three channels), to
try the page and spimprep:

| Dataset | What it is | Download | Unzipped |
|---|---|---|---|
| `spim-crop-3um` | Hippocampus and cortex at 3.25 µm, 2 × 3 tiles. Real camera data, cropped; start here. | [.zip](https://zenodo.org/records/25588129/files/spim-crop-3um_tiles.zip?download=1) (197 MB) | 323 MB |
| `spim-brain-26um` | Whole brain, 26 µm, 3 × 3 tiles. Cut from a stitched scan, with known offsets and shading added. | [.zip](https://zenodo.org/records/25588129/files/spim-brain-26um_tiles.zip?download=1) (212 MB) | 397 MB |
| `spim-brain-13um` | The same whole brain, finer (13 µm), 3 × 3 tiles. | [.zip](https://zenodo.org/records/25588129/files/spim-brain-13um_tiles.zip?download=1) (1.7 GB) | 3.2 GB |

1. Download a `.zip` and unzip it, on the computer running `spimprep serve` if
   you want to stitch it.
2. Drop the `tiles` folder inside it onto the page, or open that folder from the
   folder list when the helper is connected.
3. To stitch it, name the stains (`Abeta`, `CD31`, `Iba1` for the crop; `Abeta`,
   `CD31`, `YoPro` for the brains). The tiles overlap by only 40–96 pixels, too
   few for the default registration binning of 4, so add this line under
   *Advanced settings* (use 2 instead of 1 for `spim-brain-13um`):

   ```
   registration.registration_binning={"z": 1, "y": 1, "x": 1}
   ```

   In a terminal, this is `--binning 1`:

   ```bash
   spimprep run spim-crop-3um_tiles/tiles crop.ome.zarr --channels Abeta CD31 Iba1 --binning 1
   ```

More files and details: [Zenodo](https://doi.org/10.5281/zenodo.25588128) (CC BY 4.0).

## What it reads

Only a few planes are read, never whole files. The Blaze files are
uncompressed and their planes are evenly spaced, so any plane or row can be read
directly. On a local disk a whole brain (188 tiles, 1.1 TB) shows its montage in
a few seconds. Network drives are slower, sometimes much slower: the page shows
the read speed and how long is left.

- **Montage**: one plane of every tile, placed at the stage positions in the
  OME metadata (before registration, so small offsets at the seams are
  normal). Choose the channel and one of five planes (10–90% of the stack); each
  choice is read once. *Overlaps* colours neighbouring tiles magenta and
  green: where they agree, the overlap looks grey or white.
- **Tile values**: colours each tile by its mean, 99.9th percentile or fraction
  of saturated pixels (65535), to spot dark, bright or saturated tiles.
- **Click a tile**: the plane at full resolution, the statistics of every plane
  read so far, and on request a side view (z across, x down) through the
  clicked row with the mean intensity along z. The side view reads a small strip
  of up to 512 planes; it shows depth fall-off, bleaching, dropped or shifted
  planes.

## Checks

- every tile has a file for every channel, and no file is truncated (an
  interrupted copy);
- one acquisition per folder; no per-plane files (`…_xyz-Table Z####.ome.tif`),
  which spimprep does not read;
- every tile has a stage position;
- `measurementInfo.txt` agrees with the files: tile grid, number of planes,
  image size, pixel size, z step and number of channels.

The acquisition summary comes from `measurementInfo.txt` (objective, light
sheet, lasers, z range, overlap, duration). A negative z step means plane 0 is
the top of the stack.

Installing and updating spimprep: [install page](https://www.khanlab.ca/mind-spim-qc/install.html).

## With spimprep serve (local helper)

`spimprep serve` (in spimprep releases after 0.1.0) is a small program that runs on the
computer with the data and lets this site read files there by their path, and
start spimprep runs. It
listens only on that computer (127.0.0.1) and answers only this site, with a
new key every start. Start it in a terminal:

```
spimprep serve
```

It prints a link to this page. Open the link (in Chrome, Edge or Firefox): the
header then shows **Helper: spimprep … · cores · memory · GPU** on every page of
this site, and the start pages get a box to **open a folder or file by its
path** on that computer:

- raw tiles: an acquisition folder (e.g. `D:\data\brain1`);
- stitched images: an `.ome.zarr` folder, an `.ozx` or a NIfTI file (Imaris
  `.ims` files still have to be dropped).

#### Several computers

Open the links of several helpers to use them all, for example this computer and
a workstation or cluster node through an SSH tunnel. The header then lists them:

- click one to use it: *Folders on …* shows its folders. A link you just opened
  is used at once;
- the runs of all of them are in one list, each with its helper, and each helper
  has its own queue. **Open result** reads the result through the helper that
  has the run;
- an acquisition is always checked and stitched on the helper it was opened from,
  which the button names (*Add to queue on 127.0.0.1:8766*).

This browser remembers the helpers until you press **forget** (or ×). One that
isn't running is shown in grey; **why?** says what to do. A restarted helper has
a new link, which replaces the old one.

### Stitch from this page

With the helper connected, the raw tiles page can do the whole job:

1. **Find the acquisition** in *Folders on the helper's computer*: pick a
   drive, your home folder or a recent folder under *Go to…*, or type a path.
   Acquisition folders are marked **Blaze**; **Open** reads them through the
   helper (montage, tiles and checks).
2. **spimprep's own check** is added to the checks: whether spimprep can read
   the folder (the same reader as `spimprep run`), its tiles, channels and
   size, and problems such as missing tiles or an existing output. The free
   space on the helper's computer appears next to the disk estimate: about
   0.9× the raw size for the work folder and 0.36× for an Imaris file (0.3×
   for an OME-Zarr), measured on one whole brain.
3. Choose the output (**Imaris** by default, OME-Zarr or both), where it goes
   and the stains. *Advanced settings* takes any config key, one `key=value`
   per line (e.g. `fusion.backend=cupy`; values are read as JSON when they can
   be, else as text; `spimprep config` lists the keys).
4. **Work folders in**: where the run's work folder goes
   (`<folder>/<output name>_work`; empty: next to the output). Put it on a fast
   local disk when the output goes to a network drive; with an Imaris output
   the .ims is then also written there first and copied to the output at the
   end (one sequential copy, much faster than writing over the network). **Delete
   the intermediate files at the end** (on by default) removes the large
   zarrs; the QC report and small files stay. The page remembers these and the
   output format in this browser; the first time it uses the helper's defaults
   (`work_root` and `clean_work` in its `serve.yaml`, or `spimprep serve
   --work-root DIR`).
5. **Add to queue** adds the run to the helper's queue; it doesn't start yet.
   If spimprep refuses it (e.g. the output exists), the page says why.
6. **Open another acquisition** goes back to the folder list for the next one.
   The browser's Back and Forward buttons work too: the address holds the open
   acquisition (`stitch.html#open=PATH`), so it can also be bookmarked or
   reloaded.
7. When all runs are added, **Start queue** under *Runs on the helper*.

### The queue

Stitching uses most of the computer, so runs don't start when they are added.
**Start queue** runs the queued runs one after another (more at a time with
`spimprep serve --max-runs N`); runs added while it runs join it. When it has
run out it pauses again, so the next runs wait for a new start. **Pause
queue** lets the running run finish and starts no new one. Runs queued again
after the helper restarted also wait for a start. To start runs as soon as
they are added, start the helper with `spimprep serve --queue auto` (or
`queue: auto` in `serve.yaml`); older helpers do that too.

**Runs on the helper** lists the runs, newest first: queued (with the
position in the queue), running (current step, its progress and a rough
progress bar for the whole run), done, failed, cancelled or interrupted.
Runs go on when you close the tab: open the helper's link again to see them.
For each run:

- **Log**: spimprep's messages; **Cancel** (or **Remove** for a queued run)
  stops it; its work folder is kept;
- notes, e.g. "queued again after the helper restarted";
- **QC**: pass, or the flagged checks; **QC report** shows spimprep's
  stitching QC report;
- **Open result**: the OME-Zarr in the stitched images viewer, read through
  the helper.

### Updating spimprep from the page

When a newer spimprep exists, the header shows **… available** next to the
helper. Click it to see the command the helper will run, then **Update**
(not while runs are queued or running). The helper updates spimprep and stops;
start `spimprep serve` again and open its new link. On Windows the update runs
in a new window once the helper has stopped.

The first time, the browser asks whether the site may reach apps on this
device ("local network access"): choose **Allow**. If the page says it can't
reach the helper, either that permission was blocked (the page says where to
change it) or the helper isn't running any more. When the helper was started
again, open the new link it printed: the old one stops working. For a helper on
another computer, run it there and forward its port
(`ssh -L 8765:127.0.0.1:8765 workstation`).
