// Pullover hoodie. top.js gives the torso (rib hem band, heavier cloth, more ease), the shoulder dome and long
// sleeves with rib cuffs; this file adds what makes it a hoodie: the hood lying down around the neck (a thick roll at the sides and
// back, its two front edges dipping into a V at the throat, its bulk resting on the upper back) and two drawstrings hanging from the V.
// Atlas: the tee torso layout; sleeves at HOODIE_SLEEVE_SCALE; drawstrings in the STRING_Y0 strip; hood in COLLAR_Y0..1023
// (y = COLLAR_Y0 at the seam, 1023 at the outside of the roll). The kangaroo pocket and band are painted (designs.js paintTee).
import { Top, sleeveMm, hemMmOf, ATLAS, COLLAR_Y0, STRING_Y0, SEG } from './top.js';
import { Tube, ringTable } from './tube.js';

export const HOODIE_SLEEVE_SCALE = 0.33;
export const HOODIE_FIT = {
  slim:      { ease: 0.022, slack: 0.40, hem: -0.06, sleeve: 2.02, sleeveEase: 0.012, neck: 1.0, drape: 0.35 },
  regular:   { ease: 0.030, slack: 0.60, hem: -0.10, sleeve: 2.04, sleeveEase: 0.015, neck: 1.0, drape: 0.5 },
  relaxed:   { ease: 0.055, slack: 0.80, hem: -0.14, sleeve: 2.06, sleeveEase: 0.026, neck: 1.0, drape: 0.65 },
  oversized: { ease: 0.085, slack: 1.00, hem: -0.20, sleeve: 2.08, sleeveEase: 0.038, neck: 1.0, drape: 0.8 },
};
export const HOODIE_STYLE = {
  name: 'hoodie', thick: 0.006, neckline: 'hood', frontH: 0.0, hemStyle: 'band', sleeve: 'long',
  sleeveScale: HOODIE_SLEEVE_SCALE, bodyN: 2.3, fits: HOODIE_FIT, drapeMul: 0.8, swayStiff: 70,
  longA: [0.08, 0.32, 0.56, 0.78, 0.92, 1.05, 1.2, 1.42, 1.64, 1.8, 1.9, 2.0],
  cut: [0.053, 0.041], cuffLen: 0.14, cuffR: 0.033, stack: 1.4,
};
export function hoodieHemMm(fit) { return hemMmOf(HOODIE_FIT[fit] || HOODIE_FIT.regular); }
export function hoodieSleeveEndMm(fit) { return sleeveMm((HOODIE_FIT[fit] || HOODIE_FIT.regular).sleeve); }

// Hood roll cross-section, from the seam outward (metres): up along the spine, out from the neck, back (behind the neck).
// Low and set back: from the front a hood lying down shows as a soft roll at the sides and behind the neck, not a high cowl. It lies on
// the shoulders and rises at most 1.6 cm; with the front V and the back dip, a higher roll would stand up at the sides of the neck.
const HOOD = [
  [0.000, 0.000, 0.000],
  [0.010, 0.014, 0.010],
  [0.016, 0.030, 0.020],
  [0.016, 0.046, 0.030],
  [0.008, 0.058, 0.040],
  [-0.008, 0.066, 0.048],
  [-0.035, 0.070, 0.055],
];
// How far each ring dips at the front centre (x neckline depth) and hangs down the back (m): the V and the hood's bulk on the back.
const HOOD_FRONT = [1.0, 1.1, 1.2, 1.3, 1.38, 1.44, 1.5];
const HOOD_BACK = [0, 0, 0.004, 0.015, 0.04, 0.09, 0.17];
const tHood = ringTable(SEG, 2);
// Front dip weights per ring: the seam ring matches the torso's neckline exactly (top.js tNeck: sa^1.6), the outer rings dip only at
// the very front (sa^6), which is the crossed-over V of the hood's two edges.
const wFront = HOOD.map((_, j) => {
  const w = new Float32Array(SEG + 1), m = j / (HOOD.length - 1);
  for (let i = 0; i <= SEG; i++) {
    const sa = Math.sin((i / SEG) * Math.PI * 2 - Math.PI / 2);
    w[i] = sa > 0 ? (1 - m) * Math.pow(sa, 1.6) + m * Math.pow(sa, 6) : 0;
  }
  return w;
});
const wBack = new Float32Array(SEG + 1), wNeckBack = new Float32Array(SEG + 1);
for (let i = 0; i <= SEG; i++) {
  const sa = Math.sin((i / SEG) * Math.PI * 2 - Math.PI / 2);
  wBack[i] = sa < 0 ? -sa * sa * sa : 0; // |sa|^3: the hood's bulk on the back ends in a rounded U, not a square slab
  wNeckBack[i] = sa < 0 ? sa * sa : 0;   // the neckline's own dip at the back (top.js tNeck)
}
const STR_SEG = 6, STR_RINGS = 5;
const tStr = ringTable(STR_SEG, 2);
const fr = {};

export class Hoodie extends Top {
  constructor(item) {
    super(item, HOODIE_STYLE);
    this.hood = new Tube(HOOD.length, SEG);
    this.strings = [new Tube(STR_RINGS, STR_SEG), new Tube(STR_RINGS, STR_SEG)];
    this.tubes.push(this.hood, this.strings[0], this.strings[1]);
  }

  buildExtras(body, f, s, fade) {
    const nk = this.neck;
    if (!nk) return;
    body.spineAt(nk.t, fr);
    const hood = this.hood, P = hood.P, row = SEG + 1;
    const ux = fr.ux, uy = fr.uy, uz = fr.uz;
    for (let j = 0; j < HOOD.length; j++) {
      const [up, out, back] = HOOD[j];
      const x = nk.x + (ux * up - fr.fx * back) * s, y = nk.y + (uy * up - fr.fy * back) * s, z = nk.z + (uz * up - fr.fz * back) * s;
      const A = (nk.R + out) * s, B = (nk.B + out * 0.85) * s;
      const v = (COLLAR_Y0 + 2 + (j / (HOOD.length - 1)) * (ATLAS - COLLAR_Y0 - 4)) / ATLAS;
      // inner face of the roll (j < 3) is the hood's lining side: a little darker
      // fold < 0: two-sided cloth (renderer: the lining side is lit like cloth, not darkened like a shirt's opening)
      hood.ring(j, tHood, x, y, z, fr.sx, fr.sy, fr.sz, fr.fx, fr.fy, fr.fz, A, B, v, -0.45, 0.2, j < 3 ? 0.85 : 1, fade);
      // the V at the throat and the bulk lying on the back: per-vertex drops down the body
      // (+ 0.27 D at the back with the neckline's own weighting: the torso's neckline dips there too, top.js tNeck)
      const dF = (j === 0 ? nk.D : (nk.D + 0.01) * HOOD_FRONT[j]) * s, dB = HOOD_BACK[j] * (nk.scale || 1) * s, dN = 0.27 * nk.D * s;
      const wf = wFront[j];
      for (let i = 0; i <= SEG; i++) {
        const d = dF * wf[i] + dB * wBack[i] + dN * wNeckBack[i];
        if (d === 0) continue;
        const p = (j * row + i) * 3;
        P[p] -= ux * d; P[p + 1] -= uy * d; P[p + 2] -= uz * d;
        // lying on the back: the flap follows the back surface out and down
        if (wBack[i] > 0) { const o = 0.25 * d * wBack[i]; P[p] -= fr.fx * o; P[p + 1] -= fr.fy * o; P[p + 2] -= fr.fz * o; }
      }
    }
    hood.computeNormals();
    // Drawstrings: from either side of the V, hanging down the chest in front of the shirt, swinging a little with the hem sway.
    const len = 0.21 * (nk.scale || 1);
    for (let k = 0; k < 2; k++) {
      const st = this.strings[k], side = k === 0 ? 1 : -1;
      const ox = 0.028 * side;
      const r = 0.0042 * s;
      // in front of the shirt's front surface: the neckline's depth at the V, the chest's (top body ring) further down
      const chestB = Math.max(nk.B, this.topDepth || nk.B) + this.style.thick;
      for (let q = 0; q < STR_RINGS; q++) {
        const a = q / (STR_RINGS - 1);
        const down = nk.D + 0.012 + a * len;
        const fwd = nk.B + (chestB - nk.B) * Math.min(1, a * 2.5) + 0.009;
        const sw = a * a;
        const x = nk.x + (fr.sx * ox - ux * down + fr.fx * fwd) * s + this.swayX * sw;
        const y = nk.y + (fr.sy * ox - uy * down + fr.fy * fwd) * s + this.swayY * sw;
        const z = nk.z + (fr.sz * ox - uz * down + fr.fz * fwd) * s;
        st.ring(q, tStr, x, y, z, fr.sx, fr.sy, fr.sz, fr.fx, fr.fy, fr.fz, r, r, (STRING_Y0 + 1 + a * 6) / ATLAS, 0, 0, q === STR_RINGS - 1 ? 0.8 : 1, fade);
      }
      st.computeNormals();
    }
  }
}
