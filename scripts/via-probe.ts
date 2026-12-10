// Start error of the template alignment on NIfTI images with placed landmarks:
// runs registerAffine in Node, directly to ABAv3 or via MouseIn / DSURQE, at 6, 9
// and 12 dof, and compares where the ABAv3 protocol's points land with the
// rater's placements.
//   npx tsx scripts/via-probe.ts PROTOCOL.json IMAGE.nii.gz:LANDMARKS.tsv [...]
// Configurations: VIA_PROBE_CONFIGS="ABAv3/12,MouseIn/9" (default: all).
import { readFileSync, writeFileSync } from "node:fs";
import { apply, inv, mul, registerAffine, type Dof, type Grid, type M4 } from "../src/registration/affine";
import { gunzip, parseNifti } from "../src/registration/nifti";

const [protoPath, ...pairs] = process.argv.slice(2);
const proto = JSON.parse(readFileSync(protoPath, "utf8"));
const tplPts = new Map<string, number[]>(proto.landmarks.filter((l: any) => l.template_mm).map((l: any) => [l.id, l.template_mm]));

const load = async (p: string): Promise<Grid & { affine: M4 }> => {
  const b = readFileSync(p);
  const n = parseNifti(await gunzip(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer));
  return { dims: n.dims, data: n.data, vox2world: n.affine, affine: n.affine };
};
const T = "public/templates";
const templates: Record<string, { anat: string; mask: string; head: boolean; fromABA?: M4 }> = {
  ABAv3: { anat: `${T}/ABAv3/tpl-ABAv3_res-100um_anat.nii.gz`, mask: `${T}/ABAv3/tpl-ABAv3_res-100um_desc-brain_mask.nii.gz`, head: false },
  MouseIn: { anat: `${T}/MouseIn/tpl-MouseIn_res-150um_anat.nii.gz`, mask: `${T}/MouseIn/tpl-MouseIn_res-150um_desc-brain_mask.nii.gz`, head: true },
  DSURQE: { anat: `${T}/DSURQE/tpl-DSURQE_res-100um_anat.nii.gz`, mask: `${T}/DSURQE/tpl-DSURQE_res-100um_desc-brain_mask.nii.gz`, head: true },
};
for (const k of ["MouseIn", "DSURQE"])
  templates[k].fromABA = JSON.parse(readFileSync(`${T}/${k}/tpl-${k}_from-ABAv3_desc-affine_xfm.json`, "utf8")).matrix;

const configs = (process.env.VIA_PROBE_CONFIGS ?? "ABAv3/12,ABAv3/9,ABAv3/6,MouseIn/12,MouseIn/9,MouseIn/6,DSURQE/12,DSURQE/9,DSURQE/6")
  .split(",").map((c) => { const [t, d] = c.split("/"); return { t, dof: Number(d) as Dof }; });
const grids: Record<string, { anat: Grid; mask: Grid }> = {};
for (const { t } of configs) grids[t] ??= { anat: await load(templates[t].anat), mask: await load(templates[t].mask) };

const q = (v: number[], x: number) => { const s = v.slice().sort((a, b) => a - b); return s[Math.floor(x * (s.length - 1))]; };
const all: Record<string, number[]> = {};
console.log(["image", ...configs.map((c) => `${c.t}/${c.dof}`)].join("\t"));
for (const pair of pairs) {
  const [img, tsv] = pair.split(":");
  const sub = await load(img);
  const rows = readFileSync(tsv, "utf8").trim().split("\n").map((l) => l.split("\t"));
  const h = rows[0];
  const placed = rows.slice(1).filter((r) => r[h.indexOf("status")] === "placed" && tplPts.has(r[h.indexOf("landmark")]))
    .map((r) => ({ tpl: tplPts.get(r[h.indexOf("landmark")])!, w: apply(sub.affine, ["x0", "y0", "z0"].map((k) => Number(r[h.indexOf(k)]))) }));
  const cells = [img.split("/").pop()!.replace(/_ses.*/, "")];
  for (const { t, dof } of configs) {
    const tp = templates[t];
    const r = registerAffine(grids[t].anat, grids[t].mask, sub, { dof, head: tp.head, starts: process.env.VIA_PROBE_STARTS?.split(",") as any, log: process.env.VIA_PROBE_LOG ? (m) => console.log(`  ${t}/${dof}: ${m}`) : undefined });
    if (process.env.VIA_PROBE_SAVE) // subject world -> template world, as greedy reads it (RAS, fixed -> moving)
      writeFileSync(`${process.env.VIA_PROBE_SAVE}/${cells[0]}_${t}_${dof}.mat`, [0, 1, 2, 3].map((i) => inv(r.T).slice(4 * i, 4 * i + 4).join(" ")).join("\n") + "\n");
    const Tab: M4 = tp.fromABA ? mul(r.T, tp.fromABA) : r.T; // ABAv3 world -> subject world
    const e = placed.map((p) => Math.hypot(...apply(Tab, p.tpl).map((v, k) => v - p.w[k])) * 1000);
    (all[`${t}/${dof}`] ??= []).push(...e);
    cells.push(`${q(e, 0.5).toFixed(0)}/${q(e, 0.9).toFixed(0)}`);
  }
  console.log(cells.join("\t"));
}
console.log(["all (median/90% um)", ...configs.map((c) => { const e = all[`${c.t}/${c.dof}`]; return `${q(e, 0.5).toFixed(0)}/${q(e, 0.9).toFixed(0)}`; })].join("\t"));
