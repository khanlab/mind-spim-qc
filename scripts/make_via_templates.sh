#!/usr/bin/env bash
# Builds the via templates in public/templates/{MouseIn,DSURQE}: the anatomical
# image (uint8, 0-255 = 0-99.9th percentile) and brain mask at about 100 um, and
# the affine from ABAv3 world to the via template's world
# (tpl-<name>_from-ABAv3_desc-affine_xfm.json).
#
#   scripts/make_via_templates.sh WORKDIR
#
# Needs c3d and greedy (ITK-SNAP) on the PATH, curl, and a SPIMquant checkout
# (SPIMQUANT, default ../SPIMquant) for the MouseIn files. DSURQE is downloaded
# from the Mouse Imaging Centre. Takes about a minute.
set -euo pipefail
work=$(realpath -m "${1:?usage: $0 WORKDIR}")
repo=$(cd "$(dirname "$0")/.." && pwd)
spimquant=${SPIMQUANT:-$repo/../SPIMquant}
out=$repo/public/templates
mkdir -p "$work" && cd "$work"

dsurqe=https://www.mouseimaging.ca/repo/DSURQE_40micron/Dorr_2008_Steadman_2013_Ullmann_2013_Richards_2011_Qiu_2016_Egan_2015_40micron/nifti
for f in average mask; do
  [ -s DSURQE_40micron_$f.nii ] || curl -sfLO "$dsurqe/DSURQE_40micron_$f.nii"
done

# ABAv3: the 100 um copy the page already uses
c3d "$out/ABAv3/tpl-ABAv3_res-100um_anat.nii.gz" -o aba_anat.nii.gz
c3d "$out/ABAv3/tpl-ABAv3_res-100um_desc-brain_mask.nii.gz" -o aba_mask.nii.gz

# DSURQE at 100 um. Its mask file has the voxels of the average but a header with
# the axes swapped: take the average's header.
c3d DSURQE_40micron_average.nii DSURQE_40micron_mask.nii -copy-transform -o dsurqe_mask40.nii.gz
c3d DSURQE_40micron_average.nii -smooth-fast 0.04mm -resample-mm 0.1x0.1x0.1mm -o dsurqe_anat.nii.gz
c3d dsurqe_anat.nii.gz dsurqe_mask40.nii.gz -reslice-identity -thresh 0.5 inf 1 0 -o dsurqe_mask.nii.gz

# MouseIn (MP2RAGE inv-1, as SPIMquant uses it), 150 um as distributed
mi=$spimquant/spimquant/resources/tpl-MouseIn
c3d "$mi/tpl-MouseIn_res-1_inv-1_MP2RAGE.nii.gz" -o mousein_anat.nii.gz
c3d mousein_anat.nii.gz "$mi/tpl-MouseIn_res-1_desc-brain_mask.nii.gz" -reslice-identity -thresh 0.5 inf 1 0 -o mousein_mask.nii.gz

c3d aba_anat.nii.gz aba_mask.nii.gz -multiply -o aba_brain.nii.gz
for pair in "dsurqe DSURQE 100um" "mousein MouseIn 150um"; do
  set -- $pair
  v=$1 name=$2 res=$3
  c3d ${v}_anat.nii.gz ${v}_mask.nii.gz -multiply -o ${v}_brain.nii.gz
  # ABAv3 fixed, via template moving: the matrix maps ABAv3 RAS -> via RAS
  greedy -d 3 -threads 8 -a -dof 12 -i aba_mask.nii.gz ${v}_mask.nii.gz -m SSD -ia-image-centers -n 100x50x0 -o m_$v.mat >/dev/null
  greedy -d 3 -threads 8 -a -dof 12 -i aba_brain.nii.gz ${v}_brain.nii.gz -m NMI -ia m_$v.mat -n 100x50x20 -o aba_to_$v.mat >/dev/null
  greedy -d 3 -rf aba_anat.nii.gz -ri NN -rm ${v}_mask.nii.gz ${v}mask_in_aba.nii.gz -r aba_to_$v.mat >/dev/null
  dice=$(c3d aba_mask.nii.gz ${v}mask_in_aba.nii.gz -thresh 0.5 inf 1 0 -overlap 1 | awk -F', ' '{print $5}')
  mkdir -p "$out/$name"
  c3d ${v}_anat.nii.gz -stretch 0% 99.9% 0 255 -clip 0 255 -type uchar -o "$out/$name/tpl-${name}_res-${res}_anat.nii.gz"
  c3d ${v}_mask.nii.gz -type uchar -o "$out/$name/tpl-${name}_res-${res}_desc-brain_mask.nii.gz"
  python3 - "$name" "$dice" aba_to_$v.mat > "$out/$name/tpl-${name}_from-ABAv3_desc-affine_xfm.json" <<'EOF'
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
  echo "$name: brain mask Dice after the affine $dice"
done
