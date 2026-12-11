# Raw tiles: check a Blaze acquisition before stitching

The [raw tiles page](https://www.khanlab.ca/mind-spim-qc/stitch.html) checks an
UltraMicroscope Blaze acquisition folder (one OME-TIFF z-stack per tile and
channel, `…_Blaze[00 x 00]_C00.ome.tif`, plus `measurementInfo.txt`) and writes
the command that stitches it with [spimprep](https://github.com/khanlab/SPIMprep/tree/main/spimprep_core).
Like the rest of SPIM QC, it runs in the browser and **nothing is uploaded**.

Drag the acquisition folder onto the page, or use **Choose folder** (Chrome and
Edge; in Firefox, drag the folder).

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

## Stitch with spimprep

Fill in the folder's path on the computer that will run spimprep (browsers do
not tell web pages where a dropped folder is), the output format and,
optionally, the stain in each channel. Copy the command into a terminal. The
page also estimates the free space needed: about 0.9× the raw size for the work
folder and 0.3× for an OME-Zarr (0.36× for an Imaris file), measured on one
whole brain.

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
this tab, and the start pages get a box to **open a folder or file by its
path** on that computer:

- raw tiles: an acquisition folder (e.g. `D:\data\brain1`); the command then
  already has the real path;
- stitched images: an `.ome.zarr` folder, an `.ozx` or a NIfTI file (Imaris
  `.ims` files still have to be dropped).

### Stitch from this page

With the helper connected, the raw tiles page can do the whole job:

1. **Find the acquisition** in *Folders on the helper's computer*: pick a
   drive, your home folder or a recent folder under *Go to…*, or type a path.
   Acquisition folders are marked **Blaze**; **Open** reads them through the
   helper (same montage and checks as a dropped folder), and fills in the
   folder's real path.
2. **spimprep's own check** is added to the checks: whether spimprep can read
   the folder (the same reader as `spimprep run`), its tiles, channels and
   size, and problems such as missing tiles or an existing output. The free
   space on the helper's computer appears next to the disk estimate.
3. Choose the output, its format and the stains. *Advanced settings* takes any
   config key, one `key=value` per line (e.g. `fusion.backend=cupy`; values
   are read as JSON when they can be, else as text; `spimprep config` lists the
   keys). They go into the command too.
4. **Stitch on the helper's computer** queues the run there. If spimprep
   refuses it (e.g. the output exists), the page says why.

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
