# Template alignment and landmark annotation

The QC page works in steps on the one open image (the file is chosen once):

1. **Check and orientation**: the QC views. Confirm the orientation ("I checked the
   orientation"); it is kept in this browser for the image and filled in next time.
2. **Align template**: an affine alignment of the ABAv3 template to the image
   (about 10 s). Check the outline (magenta template edges, yellow template brain)
   and nudge it with the turn (5°), move (0.1 mm, shift 0.5 mm) and size (2 %)
   buttons; "Refine from here" searches again from the nudged position; Accept.
   Align on a channel showing the anatomy (nuclear stain or autofluorescence): the
   page picks one by stain name, else the channel whose signal covers the most of
   the brain. Left-right cannot be judged from the fit, so the orientation must come
   from the acquisition. Accepted alignments are kept per image (file name and size).

   **Register via** an MRI template for MRI with the head in the image (ABAv3 is an
   extracted brain, and fits an in-skull MRI poorly): **MouseIn** (in vivo MP2RAGE)
   or **DSURQE** (ex vivo, 40 µm average). The image is aligned to that template,
   which is drawn in the views, and its fixed affine from ABAv3
   (`public/templates/<name>/tpl-<name>_from-ABAv3_desc-affine_xfm.json`) is
   composed, so the alignment and the protocols are still in ABAv3 space. Nudges
   and "Refine from here" work as usual. An in-skull template is started both from
   its brain and from its whole head, and 1.5 mm anterior and posterior of each,
   keeping the best fit, so it takes about 20 s.

   **Degrees of freedom**: 12 (affine), 9 (a size per axis, no shears) or 6 (rigid).
   Fewer are more robust when the image and template differ in shape. The choice of
   template and degrees of freedom is kept for the next image.

   On six in vivo GRE MRIs (100 µm) with 27 placed landmarks each, the median start
   error was 1.6–1.9 mm aligning ABAv3 directly, 200–300 µm via MouseIn and
   210–320 µm via DSURQE, at any of the three settings (an affine fitted to the
   landmarks themselves: 160–230 µm). `scripts/via-probe.ts` measures this.
3. **Annotate**: appears once a landmark **protocol** (`.json`, from
   spimquant-fiducials) is loaded ("Load protocol", or drop it on the page). A
   template protocol uses the orientation from step 1 and the alignment from step 2;
   a protocol made for this image needs neither. Enter your initials and a session
   number and Start. The alignment only starts each landmark view near its place: a
   few hundred µm off is fine; "Re-align template" goes back to step 2, and an
   accepted change moves the starting positions (placements are kept).

Starting positions are not marked (tick "show start position" to see them).

In step 3, for each landmark: read the definition, compare with the template thumbnail,
   click the views to move the cursor, and press **Space** to place it.
   Mark **Absent** or **Damaged** if it cannot be placed.
When done, save placements: `<image>_desc-<rater>_landmarks.tsv` and its `.json`
   sidecar, for a derivatives dataset (positions are level-0 voxel indices of the
   image). "Save for 3D Slicer" writes the same points as `.fcsv` and `.mrk.json`
   (RAS mm). Placements are also kept in the browser and
   come back for the same protocol, image, rater and session.

Views
- **3D points**: coronal, sagittal and axial views through the cursor. The wheel
  moves through slices; choose a smaller field (0.4 mm) for full resolution.
- **Barrels**: a flat view tangential to layer 4 with a cross-section beside it.
  Move the depth slider (or click the cross-section) until the barrels are sharp;
  use tilt to flatten the plane. Defaults: 40 µm slab, 12 µm smoothing.
- **Hippocampus, MOp/SSp border**: a locked plane; click within it. If the plane
  does not cut the anatomy as in the thumbnail, move it with "Plane offset"
  (±400 µm); the offset is saved with the placement.
- **Layer probes**: a locked plane with the pia at the top. Click pia, then select
  "3. WM" and click the white-matter boundary; "Suggest L4" proposes the densest
  nuclear band between them. Check it and press Space, or mark L4 absent.

Keys: Space place · A absent · D damaged · C centre · N/P next/previous · +/− field.

## Making and editing template protocols

A template protocol holds each landmark's position in template space (RAS mm), its
definition, view and a 2 mm thumbnail of the template around it. To make a new one
from an existing one (move landmarks, remove or add some, rename, rewrite
definitions, change views), edit it on the template itself:

1. Open the template NIfTI (`tpl-ABAv3_anat.nii.gz`, e.g. from a SPIMquant run's
   `tpl-ABAv3/` folder; `.nii` and `.nii.gz` open like any image). The page builds
   its own pyramid; a 25 µm template takes a few seconds.
2. Step 2 takes the alignment from the NIfTI header ("Image is the template";
   chosen automatically for files named `tpl-<template>_…`). Accept. Positions then
   map to template mm exactly; nudges are not allowed while editing.
3. Load the protocol, tick **Edit the protocol**, enter your initials (recorded as
   the author) and **Start editing**.

In the editor:
- **Space** (Move here) moves the landmark to the cursor and redraws its thumbnail.
- Id, name, group, side, clicks and definition are edited above the views. A
  renamed landmark keeps its old id in `aliases`, so placements made with the
  earlier revision still match it.
- **View**: 3 views; a locked plane or flat view (coronal, sagittal, axial); or, for
  a flat view, "as shown now" to keep the current tilt and depth.
- **Add landmark here** adds one at the cursor after the current one; **Remove
  landmark**; ▲/▼ reorder.
- **Redraw all thumbnails** draws every thumbnail from the open template (about 1 s
  for 35), as `make_protocol.py` does: coronal, sagittal, axial, 2 mm wide, window
  1–99.5 % of the template.
- Unsaved edits are kept in the browser and offered again next time.

**Save revision** downloads `tpl-<template>_desc-<id>_landmarks.json`, with the
template points as `.mrk.json` and `.fcsv` for 3D Slicer. Keeping the protocol id
raises `revision` by one; a new id starts a new protocol at revision 1. The file
records:
- `derived_from`: parent protocol, revision and the sha256 of the parent file;
- `changes`: the change log, one entry per revision (date, author, note, and the
  edits, worked out from parent to draft: moves with distance, renames, removals,
  additions, field and view changes);
- `template_image` and `template_sha256` (of the file as stored, as `sha256sum`
  gives).

Commit saved revisions to the protocols repository (spimquant-fiducials,
`protocols/template/`).

## 3D Slicer markups

- **As a template protocol**: load one or many `.mrk.json` / `.fcsv` files placed on
  the template with "Load protocol" (or drop them). Points are read in the file's
  coordinate system (LPS or RAS), undefined points are skipped, and names are
  normalised as `import_markups.py` does (a `Template_`, `Template_SPIM_`, `SPIM_`
  or `MRI_` prefix and a trailing `-<n>` are dropped; a file holding one unlabelled
  point is named after the file). The protocol has no thumbnails yet: open the
  template, edit it and "Redraw all thumbnails", then save.
- **As placements**: while annotating, "Import 3D Slicer markups" reads points placed
  on this image. If the image open is a NIfTI, its header is used. Otherwise choose
  the NIfTI the points were placed on (e.g. SPIMquant's level-5 image) together with
  the markups; level-0 voxels are `i0 = f v + (f − 1)/2`, with `v` the voxel in that
  NIfTI and `f = round(n0 / n)` per axis, the inverse of SPIMquant's
  `level0_to_world`. Points match landmarks by id (or alias), or `<id>_<click>` for
  multi-click landmarks.
