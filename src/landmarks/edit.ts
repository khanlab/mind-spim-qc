/**
 * Editing a template protocol: a draft copied from the loaded protocol (the
 * parent), changed by the editor in annotate.ts, then saved as a new revision.
 * The change log is the difference between parent and draft, worked out at
 * save time, so moving a landmark three times logs one move. Renamed landmarks
 * keep their old ids as aliases, so placements made with the parent still
 * match. Independent of the DOM.
 */
import { applyVec, inv, type M4 } from "../registration/affine";
import { normalize, rasAxis, type V3 } from "./geometry";
import type { Alignment } from "./frames";
import { isValid } from "../orientation";
import type { Landmark, Protocol, ViewDef } from "./protocol";

/** a draft landmark remembers the parent landmark it came from */
export type DraftLandmark = Landmark & { _from?: string };
export type Draft = Omit<Protocol, "landmarks"> & { landmarks: DraftLandmark[] };

export function makeDraft(parent: Protocol): Draft {
  const d = structuredClone(parent) as Draft;
  for (const l of d.landmarks) l._from = l.id;
  return d;
}

const fmtMm = (p: number[]) => p.map((v) => v.toFixed(3)).join(", ");

/** Human-readable edits from parent to draft. */
export function diffProtocols(parent: Protocol, draft: Draft): string[] {
  const out: string[] = [];
  const byId = new Map(parent.landmarks.map((l) => [l.id, l]));
  const kept = new Set<string>();
  for (const l of draft.landmarks) {
    const p = l._from ? byId.get(l._from) : undefined;
    if (!p) {
      out.push(`added ${l.id} at (${fmtMm(l.template_mm ?? [])}) mm`);
      continue;
    }
    kept.add(p.id);
    if (p.id !== l.id) out.push(`renamed ${p.id} to ${l.id}`);
    const a = p.template_mm ?? [0, 0, 0];
    const b = l.template_mm ?? [0, 0, 0];
    const d = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]) * 1000;
    if (d >= 0.5) out.push(`moved ${l.id} by ${d.toFixed(0)} µm to (${fmtMm(b)}) mm`);
    for (const k of ["name", "group", "hemi", "definition"] as const)
      if ((p[k] ?? "") !== (l[k] ?? "")) out.push(`${k} of ${l.id}: ${k === "definition" ? "rewritten" : `"${p[k] ?? ""}" -> "${l[k] ?? ""}"`}`);
    if (p.clicks.join(",") !== l.clicks.join(",")) out.push(`clicks of ${l.id}: ${p.clicks.join(", ")} -> ${l.clicks.join(", ")}`);
    if (viewKey(p.view) !== viewKey(l.view)) out.push(`view of ${l.id}: ${describeView(p.view)} -> ${describeView(l.view)}`);
  }
  for (const p of parent.landmarks) if (!kept.has(p.id)) out.push(`removed ${p.id}`);
  const order = (ls: Landmark[], from: (l: Landmark) => string) => ls.map(from).filter((id) => kept.has(id)).join(",");
  if (order(parent.landmarks, (l) => l.id) !== order(draft.landmarks, (l) => (l as DraftLandmark)._from ?? ""))
    out.push("reordered landmarks");
  return out;
}

const r3 = (v?: number[]) => (v ? v.map((x) => x.toFixed(3)).join(",") : "");
const viewKey = (v: ViewDef) =>
  [v.kind, r3(v.u), r3(v.v), r3(v.normal), v.slab_um ?? "", v.smooth_um ?? "", v.depth_range_um?.join(",") ?? "", v.locked ?? ""].join("|");

export function describeView(v: ViewDef): string {
  if (v.kind === "ortho") return "3 views";
  const n = v.normal ?? [0, 0, 0];
  const k = [0, 1, 2].reduce((a, b) => (Math.abs(n[b]) > Math.abs(n[a]) ? b : a), 0);
  const name = ["sagittal", "coronal", "axial"][k];
  const oblique = Math.abs(n[k]) < 0.999 ? " (oblique)" : "";
  return `${v.kind === "plane" ? "locked plane" : "flat view"} ${name}${oblique}`;
}

/** Next revision of a parent protocol, with derived_from, change log and checksums. */
export function finalize(
  parent: Protocol,
  parentSha256: string | undefined,
  draft: Draft,
  meta: { id: string; author: string; note?: string; templateImage?: string; templateSha256?: string; date?: string },
): { protocol: Protocol; edits: string[] } {
  const edits = diffProtocols(parent, draft);
  const sameLine = meta.id === parent.protocol;
  const revision = sameLine ? (parent.revision ?? 1) + 1 : 1;
  const landmarks = draft.landmarks.map((l) => {
    const { _from, ...rest } = l as DraftLandmark;
    if (_from && _from !== l.id) rest.aliases = [...new Set([...(rest.aliases ?? []), _from])].filter((a) => a !== l.id);
    if (!rest.aliases?.length) delete rest.aliases;
    // template protocols hold template positions only; the page works out voxels per image
    if (draft.space === "template") delete (rest as Partial<Landmark>).position0;
    return rest as Landmark;
  });
  const { image: _image, ...head } = draft;
  const protocol: Protocol = {
    ...(head as Protocol),
    protocol: meta.id,
    revision,
    derived_from: { protocol: parent.protocol, revision: parent.revision ?? 1, ...(parentSha256 ? { sha256: parentSha256 } : {}) },
    template_image: meta.templateImage ?? draft.template_image,
    ...(meta.templateSha256 ? { template_sha256: meta.templateSha256 } : {}),
    changes: [
      ...(sameLine ? parent.changes ?? [] : []),
      { revision, date: meta.date ?? new Date().toISOString(), author: meta.author, ...(meta.note ? { note: meta.note } : {}), edits },
    ],
    landmarks,
  };
  return { protocol, edits };
}

/** File name of a template protocol: tpl-<template>_desc-<id, alphanumeric>_landmarks.json */
export const protocolFileName = (p: Protocol) =>
  `tpl-${p.template ?? "ABAv3"}_desc-${p.protocol.replace(/[^A-Za-z0-9]/g, "")}_landmarks.json`;

export async function sha256Hex(data: ArrayBuffer | string): Promise<string> {
  const buf = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const h = await crypto.subtle.digest("SHA-256", buf);
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A direction in the image's physical frame as a unit vector in template space: the inverse of tplVecToPhys. */
export function physVecToTpl(al: Alignment, p: V3): V3 {
  const o = isValid(al.orientation) ? al.orientation : "RAS";
  const w = [0, 1, 2].map((k) => rasAxis(o, k).reduce((s, d, a) => s + d * p[a], 0));
  const L: M4 = al.tpl2world.slice() as M4;
  L[3] = L[7] = L[11] = 0;
  return normalize(applyVec(inv(L), w));
}

/** Rounded template RAS mm. */
export const roundMm = (p: number[]): V3 => p.map((v) => Math.round(v * 1e4) / 1e4) as V3;
