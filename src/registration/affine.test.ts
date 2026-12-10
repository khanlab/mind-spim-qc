import { describe, expect, it } from "vitest";
import { apply, registerAffine, type Grid, type M4 } from "./affine";

/** A textured ellipsoid "brain" (two lobes and a bright core) on a 0.1 mm grid. */
function phantom(n: number, T: M4 | null, head = false): { img: Grid; mask: Grid } {
  const vox2world: M4 = [0.1, 0, 0, -n * 0.05, 0, 0.1, 0, -n * 0.05, 0, 0, 0.1, -n * 0.05, 0, 0, 0, 1];
  const img = new Float32Array(n ** 3);
  const mask = new Float32Array(n ** 3);
  for (let z = 0; z < n; z++)
    for (let y = 0; y < n; y++)
      for (let x = 0; x < n; x++) {
        const w = apply(vox2world, [x, y, z]);
        // world point in the phantom's own frame
        const p = T ? apply(T, w) : w;
        const r = (p[0] / 2.2) ** 2 + (p[1] / 3) ** 2 + (p[2] / 1.6) ** 2;
        const i = x + n * (y + n * z);
        if (r <= 1) {
          mask[i] = 1;
          const lobe = Math.exp(-((p[0] - 0.9) ** 2 + (p[1] - 1) ** 2 + p[2] ** 2) / 0.4) + 0.6 * Math.exp(-((p[0] + 0.8) ** 2 + (p[1] + 1.2) ** 2 + (p[2] - 0.3) ** 2) / 0.3);
          img[i] = 100 + 80 * lobe + (p[2] > 0.6 ? 40 : 0);
        } else if (head && r <= 1.6) img[i] = 60;
      }
  return { img: { dims: [n, n, n], data: img, vox2world }, mask: { dims: [n, n, n], data: mask, vox2world } };
}

const linear = (T: M4) => [[T[0], T[1], T[2]], [T[4], T[5], T[6]], [T[8], T[9], T[10]]];
const col = (L: number[][], c: number) => [L[0][c], L[1][c], L[2][c]];
const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

describe("registerAffine degrees of freedom", { timeout: 60000 }, () => {
  // subject: the phantom turned 8 degrees about S-I, moved, and 10 % larger along A-P
  const a = (8 * Math.PI) / 180;
  const c = Math.cos(a), s = Math.sin(a);
  // subject world -> phantom frame
  const toPhantom: M4 = [c, s, 0, -0.3, -s / 1.1, c / 1.1, 0, 0.2, 0, 0, 1, 0.1, 0, 0, 0, 1];
  const tpl = phantom(70, null);
  const sub = phantom(80, toPhantom).img;

  it("6 dof is rigid", () => {
    const L = linear(registerAffine(tpl.img, tpl.mask, sub, { dof: 6 }).T);
    for (let i = 0; i < 3; i++)
      for (let j = 0; j < 3; j++) expect(dot(col(L, i), col(L, j))).toBeCloseTo(i === j ? 1 : 0, 6);
  });

  it("9 dof scales but does not shear, and finds the stretch", () => {
    const T = registerAffine(tpl.img, tpl.mask, sub, { dof: 9 }).T;
    const L = linear(T);
    // L = R S: the columns stay orthogonal
    for (let i = 0; i < 3; i++)
      for (let j = i + 1; j < 3; j++) expect(Math.abs(dot(col(L, i), col(L, j)))).toBeLessThan(1e-6);
    // the template's A-P axis is stretched about 10 %
    expect(Math.hypot(...col(L, 1))).toBeGreaterThan(1.04);
  });

  it("head templates: the brain lands where it should", () => {
    const head = phantom(70, null, true);
    const subHead = phantom(80, toPhantom, true).img;
    const T = registerAffine(head.img, head.mask, subHead, { dof: 12, head: true }).T;
    // template points near the brain surface map to the subject points of the same phantom coordinates
    let worst = 0;
    for (const p of [[2, 0, 0], [-2, 0, 0], [0, 2.7, 0], [0, -2.7, 0], [0, 0, 1.4], [0.9, 1, 0]]) {
      const q = apply(T, p);
      const back = apply(toPhantom, q);
      worst = Math.max(worst, Math.hypot(back[0] - p[0], back[1] - p[1], back[2] - p[2]));
    }
    expect(worst).toBeLessThan(0.15);
  });
});
