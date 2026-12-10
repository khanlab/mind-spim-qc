#!/usr/bin/env bash
# Builds the via templates in public/templates/<name>/: the anatomical image
# (uint8, 0-255 = 0-99.9th percentile), its brain mask, and the affine from
# ABAv3 world to the template's world (tpl-<name>_from-ABAv3_desc-affine_xfm.json).
# See docs/templates.md for adding a template.
#
#   scripts/make_via_templates.sh WORKDIR
#
# Needs c3d and greedy (ITK-SNAP) on the PATH, python3, and a SPIMquant checkout
# (SPIMQUANT, default ../SPIMquant) for the template files. Takes under a minute.
set -euo pipefail
work=$(realpath -m "${1:?usage: $0 WORKDIR}")
repo=$(cd "$(dirname "$0")/.." && pwd)
spimquant=${SPIMQUANT:-$repo/../SPIMquant}
out=$repo/public/templates
mkdir -p "$work" && cd "$work"

# ABAv3: the 100 um copy the page already uses
c3d "$out/ABAv3/tpl-ABAv3_res-100um_anat.nii.gz" -o aba_anat.nii.gz
c3d "$out/ABAv3/tpl-ABAv3_res-100um_desc-brain_mask.nii.gz" -o aba_mask.nii.gz
c3d aba_anat.nii.gz aba_mask.nii.gz -multiply -o aba_brain.nii.gz

# build_via NAME RES ANAT MASK
#   NAME  template name (folder and tpl- entity)
#   RES   resolution entity for the file names, e.g. 100um; ANAT is resampled to
#         it if its voxels are finer than about 75 um (the page registers at 100
#         and 200 um, so finer only costs download size)
#   ANAT  anatomical image (NIfTI, any type), MASK its brain mask (same world)
build_via() {
  local name=$1 res=$2 anat=$3 mask=$4
  local mm vox
  mm=$(python3 -c "print(${res%um} / 1000)")
  # smallest voxel size (mm), from c3d's "vox = [x, y, z]"
  vox=$(c3d "$anat" -info | sed -n 's/.*vox = \[\([^]]*\)\].*/\1/p' | tr ',' '\n' | sort -g | head -1 | tr -d ' ')
  [[ $vox =~ ^[0-9.e-]+$ ]] || { echo "cannot read the voxel size of $anat" >&2; exit 1; }
  if python3 -c "import sys; sys.exit(0 if $vox < 0.075 else 1)"; then
    c3d "$anat" -smooth-fast "${vox}mm" -resample-mm "${mm}x${mm}x${mm}mm" -o "${name}_anat.nii.gz"
  else
    c3d "$anat" -o "${name}_anat.nii.gz"
  fi
  c3d "${name}_anat.nii.gz" "$mask" -reslice-identity -thresh 0.5 inf 1 0 -o "${name}_mask.nii.gz"
  c3d "${name}_anat.nii.gz" "${name}_mask.nii.gz" -multiply -o "${name}_brain.nii.gz"
  # ABAv3 fixed, via template moving: the matrix maps ABAv3 RAS -> via RAS.
  # Masks first (contrast-free), then the masked brains by mutual information.
  greedy -d 3 -threads 8 -a -dof 12 -i aba_mask.nii.gz "${name}_mask.nii.gz" -m SSD -ia-image-centers -n 100x50x0 -o "m_${name}.mat" >/dev/null
  greedy -d 3 -threads 8 -a -dof 12 -i aba_brain.nii.gz "${name}_brain.nii.gz" -m NMI -ia "m_${name}.mat" -n 100x50x20 -o "aba_to_${name}.mat" >/dev/null
  greedy -d 3 -rf aba_anat.nii.gz -ri NN -rm "${name}_mask.nii.gz" "${name}_mask_in_aba.nii.gz" -r "aba_to_${name}.mat" >/dev/null
  greedy -d 3 -rf aba_anat.nii.gz -rm "${name}_anat.nii.gz" "${name}_in_aba.nii.gz" -r "aba_to_${name}.mat" >/dev/null
  local dice
  dice=$(c3d aba_mask.nii.gz "${name}_mask_in_aba.nii.gz" -thresh 0.5 inf 1 0 -overlap 1 | awk -F', ' '{print $5}')
  mkdir -p "$out/$name"
  c3d "${name}_anat.nii.gz" -stretch 0% 99.9% 0 255 -clip 0 255 -type uchar -o "$out/$name/tpl-${name}_res-${res}_anat.nii.gz"
  c3d "${name}_mask.nii.gz" -type uchar -o "$out/$name/tpl-${name}_res-${res}_desc-brain_mask.nii.gz"
  python3 - "$name" "$dice" "aba_to_${name}.mat" > "$out/$name/tpl-${name}_from-ABAv3_desc-affine_xfm.json" <<'EOF'
import json, sys
name, dice, mat = sys.argv[1], float(sys.argv[2]), sys.argv[3]
m = [float(x) for line in open(mat) for x in line.split()]
print(json.dumps({
    "Description": f"Affine from ABAv3 world to {name} world (RAS mm, row-major 4x4): "
                   f"x_{name} = M x_ABAv3. The page aligns {name} to the image and composes "
                   "this, so ABAv3 protocols can be used.",
    "From": "ABAv3",
    "To": name,
    "matrix": [round(x, 6) for x in m],
    "Method": "greedy 12-dof affine on the 100 um ABAv3 grid: brain masks (SSD), then "
              "masked brains (NMI); scripts/make_via_templates.sh",
    "BrainMaskDice": round(dice, 3),
}, indent=1))
EOF
  echo "$name: brain mask Dice after the affine $dice; check $work/${name}_in_aba.nii.gz over aba_anat.nii.gz"
}

# MouseIn (MP2RAGE inv-1, as SPIMquant uses it), 150 um as distributed
mi=$spimquant/spimquant/resources/tpl-MouseIn
build_via MouseIn 150um "$mi/tpl-MouseIn_res-1_inv-1_MP2RAGE.nii.gz" "$mi/tpl-MouseIn_res-1_desc-brain_mask.nii.gz"

# More templates: one build_via line each (see docs/templates.md), e.g.
#   build_via NAME 100um path/to/anat.nii.gz path/to/brain_mask.nii.gz
