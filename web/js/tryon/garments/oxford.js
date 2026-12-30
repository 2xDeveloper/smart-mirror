// Button-up shirt in oxford cloth. top.js gives the torso with a shirt-tail hem (front and back hang lower), the
// shoulder dome and long sleeves with cuffs; this file adds the shirt collar: a standing band around the neck with the collar leaf folded
// down over it onto the shoulders, open at the throat (top button undone) so the two collar points spread into a small V.
// Atlas: tee torso layout; sleeves at OXFORD_SLEEVE_SCALE; collar in COLLAR_Y0..1023 (y = COLLAR_Y0 at the neckline seam, band, then the
// leaf to its outer edge at 1023). Placket, buttons, yoke, pocket and cuffs are painted (designs.js paintTee).
import { Top, sleeveMm, hemMmOf, ATLAS, COLLAR_Y0, SEG } from './top.js';
import { Tube, ringTable } from './tube.js';

export const OXFORD_SLEEVE_SCALE = 0.33;
export const OXFORD_FIT = {
  slim:      { ease: 0.016, slack: 0.30, hem: -0.12, sleeve: 2.02, sleeveEase: 0.008, neck: 1.0, drape: 0.3 },
  regular:   { ease: 0.028, slack: 0.55, hem: -0.16, sleeve: 2.04, sleeveEase: 0.014, neck: 1.0, drape: 0.5 },
  relaxed:   { ease: 0.045, slack: 0.75, hem: -0.20, sleeve: 2.06, sleeveEase: 0.022, neck: 1.0, drape: 0.65 },
  oversized: { ease: 0.070, slack: 0.95, hem: -0.24, sleeve: 2.08, sleeveEase: 0.034, neck: 1.0, drape: 0.8 },
};
export const OXFORD_STYLE = {
  name: 'oxford', thick: 0.0035, neckline: 'shirt', neckV: true, frontH: -0.045, hemStyle: 'tail', tailDrop: 0.045, sleeve: 'long',
  sleeveScale: OXFORD_SLEEVE_SCALE, bodyN: 2.3, fits: OXFORD_FIT, drapeMul: 0.9,
  longA: [0.08, 0.32, 0.56, 0.78, 0.92, 1.05, 1.2, 1.42, 1.64, 1.8, 1.9, 2.0],
  cut: [0.055, 0.043], cuffLen: 0.12, cuffR: 0.034, stack: 1.3,
};
export function oxfordHemMm(fit) { return hemMmOf(OXFORD_FIT[fit] || OXFORD_FIT.regular); }
export function oxfordSleeveEndMm(fit) { return sleeveMm((OXFORD_FIT[fit] || OXFORD_FIT.regular).sleeve); }

// Collar cross-section from the neckline seam outward (metres): up along the spine, out from the neck, back. Band up the neck, the fold
// at the top, the leaf down over the band and onto the shoulders.
const COL = [
  [0.000, 0.000, 0.000],
  [0.014, -0.002, 0.000],
  [0.025, -0.002, 0.002],   // top of the band (the fold line)
  [0.026, 0.006, 0.004],
  [0.010, 0.016, 0.006],    // leaf, outside the band
  [-0.012, 0.026, 0.008],   // leaf edge resting on the shoulders
];
// Front opening: the band follows the neckline (top button undone); the leaf's front comes down onto the chest in two points, about
// 25 degrees either side of the centre, and rises again between them where the shirt is open.
const COL_FRONT = [1.0, 1.0, 1.0, 1.0, 1.0, 1.0];
const COL_FRONT_EXTRA = [0, 0, 0, 0.01, 0.04, 0.075]; // metres below the neckline's front at the points
const tCol = ringTable(SEG, 2);
const wF = COL.map((_, j) => {
  const w = new Float32Array(SEG + 1);
  for (let i = 0; i <= SEG; i++) {
    const sa = Math.sin((i / SEG) * Math.PI * 2 - Math.PI / 2);
    w[i] = sa > 0 ? Math.pow(sa, 5) : 0;  // the neckline's own front dip (top.js tNeckV: the open V)
  }
  return w;
});
// The points: a wide dip peaking 25 degrees off centre, pulled back up at the very centre (the open V between the points).
const wPts = new Float32Array(SEG + 1);
for (let i = 0; i <= SEG; i++) {
  const a = (i / SEG) * Math.PI * 2 - Math.PI / 2, sa = Math.sin(a);
  if (sa <= 0) continue;
  const off = Math.abs(Math.cos(a));            // 0 at the front centre, 1 at the sides
  const pk = Math.exp(-Math.pow((off - 0.42) / 0.22, 2));
  wPts[i] = pk * (off < 0.42 ? 0.35 + 0.65 * off / 0.42 : 1);
}
const wNB = new Float32Array(SEG + 1);
for (let i = 0; i <= SEG; i++) {
  const sa = Math.sin((i / SEG) * Math.PI * 2 - Math.PI / 2);
  wNB[i] = sa < 0 ? sa * sa : 0;
}
const fr = {};

export class Oxford extends Top {
  constructor(item) {
    super(item, OXFORD_STYLE);
    this.collar = new Tube(COL.length, SEG);
    this.tubes.push(this.collar);
  }

  buildExtras(body, f, s, fade) {
    const nk = this.neck;
    if (!nk) return;
    body.spineAt(nk.t, fr);
    const col = this.collar, P = col.P, row = SEG + 1;
    const ux = fr.ux, uy = fr.uy, uz = fr.uz;
    for (let j = 0; j < COL.length; j++) {
      const [up, out, back] = COL[j];
      const x = nk.x + (ux * up - fr.fx * back) * s, y = nk.y + (uy * up - fr.fy * back) * s, z = nk.z + (uz * up - fr.fz * back) * s;
      const A = (nk.R + out) * s, B = (nk.B + out * 0.9) * s;
      const v = (COLLAR_Y0 + 2 + (j / (COL.length - 1)) * (ATLAS - COLLAR_Y0 - 4)) / ATLAS;
      // fold < 0: two-sided cloth (the collar's underside is lit like cloth where it shows)
      col.ring(j, tCol, x, y, z, fr.sx, fr.sy, fr.sz, fr.fx, fr.fy, fr.fz, A, B, v, -0.2, 0, j === 3 ? 1.05 : 1, fade);
      const dF = nk.D * COL_FRONT[j] * s, dP = COL_FRONT_EXTRA[j] * (nk.scale || 1) * s, dN = 0.27 * nk.D * s;
      const w = wF[j];
      for (let i = 0; i <= SEG; i++) {
        const d = dF * w[i] + dP * wPts[i] + dN * wNB[i];
        if (d === 0) continue;
        const p = (j * row + i) * 3;
        P[p] -= ux * d; P[p + 1] -= uy * d; P[p + 2] -= uz * d;
      }
    }
    col.computeNormals();
  }
}
