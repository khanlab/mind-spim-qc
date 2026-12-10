# Templates

The page's code is MIT-licensed. These template files are not part of that
licence: each keeps the licence and citation terms of its source, as SPIMquant
lists them in its `THIRD_PARTY_LICENSES.md`. All three allow only
non-commercial use or come without a licence.

| Folder | Used for | Files here |
|---|---|---|
| `ABAv3/` | the protocols' template; aligned directly | 100 µm anatomical image and brain mask |
| `MouseIn/` | via template for in vivo MRI | 150 µm image and brain mask, affine from ABAv3 |
| `DSURQE/` | via template for ex vivo MRI | 100 µm image and brain mask, affine from ABAv3 |

`MouseIn/` and `DSURQE/` are made by `scripts/make_via_templates.sh`: the image
is rescaled to 8 bits (0–255 = 0–99.9th percentile) and, for DSURQE, resampled
from 40 µm. `tpl-<name>_from-ABAv3_desc-affine_xfm.json` is a 12-dof affine
(greedy) from ABAv3 world to the template's world, RAS mm; after it, the brain
masks overlap with a Dice of about 0.95.

## ABAv3

- From [Zenodo 25060743](https://doi.org/10.5281/zenodo.25060743)
  (CC-BY-NC-4.0), prepared for SPIMquant from the Allen Mouse Brain Common
  Coordinate Framework v3, downsampled to 100 µm.
- The [Allen Institute Terms of Use](https://alleninstitute.org/terms-of-use/)
  allow use and derivative works for research or other non-commercial purposes.
- Cite: Allen Institute (2004). Allen Mouse Brain Atlas [dataset]. Available
  from mouse.brain-map.org; and Wang Q, et al. The Allen Mouse Brain Common
  Coordinate Framework: A 3D Reference Atlas. *Cell* 181(4):936–953, 2020.

## MouseIn

- Source: In Vivo MP2RAGE Templates of the C57Bl6/J Mouse Brain (Kim E,
  MacNicol E, Cash D), <https://osf.io/szyqe/>; the inversion-1 image and brain
  mask, as SPIMquant uses them (`spimquant/resources/tpl-MouseIn/`).
- Licence: [CC-BY-NC-SA-4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/)
  (from the template's TemplateFlow description). The files in `MouseIn/` are
  changed (rescaled to 8 bits, the affine added) and shared under the same
  licence.

## DSURQE

- Source: the Mouse Imaging Centre (Toronto) DSURQE 40 µm atlas average and
  mask, <https://www.mouseimaging.ca/repo/DSURQE_40micron/>. Its mask file's
  header has the axes swapped; the average's header is used for it.
- Licence: no licence file is provided with the atlas; see
  <https://www.mouseimaging.ca/research/mouse_atlas.html>.
- Cite: Dorr AE, Lerch JP, Spring S, Kabani N, Henkelman RM. High resolution
  three dimensional brain atlas using an average magnetic resonance image of
  40 adult C57Bl/6j mice. *NeuroImage* 42(1):60–69, 2008; see the atlas
  [notes](https://www.mouseimaging.ca/repo/DSURQE_40micron/notes_on_DSURQE_atlas)
  for the other sources it combines.
