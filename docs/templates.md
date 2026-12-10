# Templates for alignment, and adding one

Step 2 (Align template) aligns **ABAv3**, the template of the landmark protocols,
to the image. It can instead register the image to a **via template** and compose
that template's fixed affine from ABAv3 (`T = T_via · A`), so the alignment and
the protocols stay in ABAv3 space. This is what SPIMquant's `--via-template`
does. Use a via template when the image does not look like ABAv3 (an extracted
brain): MRI with the head in it, another contrast, another field of view.

The page offers every template in `public/templates/templates.json`. Today:

| Template | For | Head in the image |
|---|---|---|
| ABAv3 | light-sheet; the protocols' template | no (extracted brain) |
| MouseIn | in vivo MRI (MP2RAGE inversion 1) | yes |

## What a template needs

In `public/templates/<name>/`:

- `tpl-<name>_res-<res>_anat.nii.gz`: the anatomical image, about 100–150 µm
  (the page registers at 200 and 100 µm, so finer only costs download size).
  NIfTI-1 with an sform, little-endian, uint8, int16, uint16 or float32;
  `make_via_templates.sh` writes uint8 (0–255 = 0–99.9th percentile).
- `tpl-<name>_res-<res>_desc-brain_mask.nii.gz`: its brain mask, same grid.
- `tpl-<name>_from-ABAv3_desc-affine_xfm.json`: `matrix`, the 4×4 affine
  (row-major) from ABAv3 world to the template's world, RAS mm:
  `x_<name> = M x_ABAv3`.

And an entry in `public/templates/templates.json` (paths relative to
`public/templates/`):

```json
"MouseIn": {
  "label": "MouseIn (in vivo MRI)",
  "anat": "MouseIn/tpl-MouseIn_res-150um_anat.nii.gz",
  "mask": "MouseIn/tpl-MouseIn_res-150um_desc-brain_mask.nii.gz",
  "head": true,
  "fromABAv3": "MouseIn/tpl-MouseIn_from-ABAv3_desc-affine_xfm.json"
}
```

- `label`: shown in the "Register via" menu.
- `head`: `true` if the image includes tissue outside the brain (skull, muscle,
  eyes), as in-skull MRI templates do. The registration then starts rigid and
  tries several starts (from the brain and from the whole head, each also
  1.5 mm anterior and posterior), keeping the one with the best mutual
  information at 100 µm. It takes about 20 s instead of about 14 s. Leave it out
  for an extracted brain.

No code changes are needed.

## Steps

1. **Get the files.** Take them from SPIMquant if it has the template
   (`spimquant/resources/tpl-<name>/`, or the URLs under `templates:` in
   `spimquant/config/snakebids.yml`), so the two agree. Look at the image and the
   mask together: a mask whose header does not match its image is common (see
   DSURQE below).
2. **Check the licence.** The files go into a public repository and are served
   to anyone. Add the source, licence and citation to
   `public/templates/README.md`; do not add a template whose licence does not
   allow redistributing a changed copy.
3. **Build.** Add a line to `scripts/make_via_templates.sh`:
   ```bash
   build_via NAME 100um path/to/anat.nii.gz path/to/brain_mask.nii.gz
   ```
   and run it (needs c3d and greedy, e.g. from the ITK-SNAP container):
   ```bash
   SPIMQUANT=../SPIMquant scripts/make_via_templates.sh /tmp/via-work
   ```
   It downsamples images finer than 75 µm, fits the 12-dof affine from ABAv3
   with greedy (brain masks first, then the masked brains by mutual information),
   writes the three files, and prints the Dice of the brain masks after the
   affine (MouseIn: 0.95). Check `/tmp/via-work/<name>_in_aba.nii.gz` over
   `aba_anat.nii.gz` by eye too. The script rebuilds every template; greedy
   samples at random, so a rebuilt affine differs slightly from the committed
   one. Commit only the files of the template you added.
4. **Add it to `templates.json`** as above.
5. **Measure.** With images that have landmarks placed for an ABAv3 protocol:
   ```bash
   npx tsx scripts/via-probe.ts tpl-ABAv3_desc-<id>_landmarks.json \
     image1.nii.gz:image1_desc-<rater>_landmarks.tsv ...
   ```
   prints the start error (median / 90th percentile, µm) per image for every
   template and 6, 9 and 12 dof (`VIA_PROBE_CONFIGS=NAME/12,NAME/6` for fewer).
   For the page itself, in headless Chromium:
   ```bash
   npx vite build && npx vite preview --port 4417 &
   node scripts/via-smoke.mjs http://localhost:4417 image.nii.gz outdir \
     protocol.json landmarks.tsv NAME/12 NAME/6
   ```
   A few hundred µm is the aim. For reference, an affine fitted to the
   landmarks themselves was 160–230 µm on the MRIs below.
6. **Document** the result in `docs/landmarks.md` (step 2) and this table.

## Results so far

Six in vivo GRE MRIs (ki3, ses-11m, 100 µm), 27 fTRE landmarks each; median
start error per image (µm):

| Alignment | 12 dof | 9 dof | 6 dof |
|---|---|---|---|
| ABAv3 directly | 1550–1930 | 1590–2030 | 2920–4770 |
| via MouseIn | 200–260 | 210–270 | 250–300 |

## DSURQE (tried, not included)

DSURQE (the Mouse Imaging Centre's 40 µm ex vivo average) was added and removed
again: ex vivo in-skull MRI is rare at our site, and the atlas comes without a
licence. It is an example of a harder template:

- Its mask file (`DSURQE_40micron_mask.nii`) holds the voxels of the average but
  has a header with the axes swapped; use the average's header
  (`c3d average.nii mask.nii -copy-transform -o mask_fixed.nii.gz`).
- Affine from ABAv3: brain-mask Dice 0.95.
- On the in vivo MRIs above, a single start landed about 2 mm posterior, or
  turned about 35°, on 4 of 6 images. Refining from the landmark-fitted affine
  stayed put, so the metric was fine and the starts were the problem: the
  anterior and posterior starts were added for it. With them, 210–320 µm
  median at any dof.

To bring it back: `build_via DSURQE 100um DSURQE_40micron_average.nii mask_fixed.nii.gz`
(files from <https://www.mouseimaging.ca/repo/DSURQE_40micron/>), an entry in
`templates.json` with `"head": true`, and a licence decision.
