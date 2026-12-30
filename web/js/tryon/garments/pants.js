// Pants. Two leg tubes, each running from the waistband to the hem, the way real trousers are cut: every leg
// carries its own half of the seat and the front rise, the two halves meet at the centre seams (fly in front, seat seam behind), and
// below the crotch point each half turns into a round leg. No pelvis "skirt" and no overlapping tubes at the crotch.
// Vertices are written one by one (Tube.ring with an identity frame and a per-ring offset table, see writeRing), so a cross-section can
// be a D (pelvis half), an egg (seat), rippled (knee and ankle stacking) or tilted (hem break) without changing tube.js.
import { Tube, limbFrame } from './tube.js';
import { kAt } from '../body-model.js';

export const ATLAS = 1024;
// Atlas layout. u 0..0.5 is the wearer's left leg, 0.5..1 the right leg, mirrored, so both share one local coordinate q:
//   q = 0 back of the leg, 0.25 outer side seam, 0.5 front (crease line), 0.625 centre front seam (fly), 0.75 inseam,
//   0.875 centre back seam (pelvis rows only; 0.625..0.875 is the hidden wall where the halves meet), 1 back again.
// v runs down the garment at V_SCALE atlas px per mm. v = 0 is V_TOP_MM above the hip joint line (the waistband top sits at
// V_TOP_MM - rise), the knee is at KNEE_MM and the hem is always at HEM_MM (the shin stretches to fit).
export const V_SCALE = 0.9;
export const V_TOP_MM = 140;
export const KNEE_MM = V_TOP_MM + 440;
export const HEM_MM = KNEE_MM + 450;
export const HEM_ZONE_MM = 150;   // rows above the hem that belong to the hem zone (stacking, cuffs)

// Styles. cut: minimum radius in metres at thigh top, mid thigh, knee, mid shin, hem for an average leg (cloth, not skin).
// rise: waistband top above the hip joint centres (MediaPipe hips are joint centres, inside the pelvis). drop: crotch point below them.
// hemDrop: hem centre below the ankle landmark (ankle is about 75 mm above the floor). stack: ankle stacking. cuff: rib cuff length.
export const PANTS_STYLES = {
  jeans:   { rise: 0.100, band: 0.038, drop: 0.085, cut: [0.097, 0.083, 0.068, 0.065, 0.063], hemDrop: 0.045, stack: 1.0, cuff: 0, seat: 1.0, waistEase: 0.004, drape: 0.30 },
  chinos:  { rise: 0.095, band: 0.034, drop: 0.085, cut: [0.095, 0.081, 0.066, 0.061, 0.058], hemDrop: 0.035, stack: 0.55, cuff: 0, seat: 0.9, waistEase: 0.005, drape: 0.35 },
  joggers: { rise: 0.112, band: 0.046, drop: 0.105, cut: [0.103, 0.090, 0.074, 0.064, 0.056], hemDrop: -0.006, stack: 0, cuff: 0.062, cuffR: 0.046, seat: 1.05, waistEase: 0.006, drape: 0.65 },
  cargo:   { rise: 0.105, band: 0.040, drop: 0.095, cut: [0.106, 0.096, 0.081, 0.078, 0.076], hemDrop: 0.040, stack: 0.8, cuff: 0, seat: 1.0, waistEase: 0.006, drape: 0.55, pockets: 1 },
};
// Fit scales the cut and adds ease (metres) over the measured body.
export const PANTS_FIT = {
  slim:      { k: 0.90, ease: 0.006, drape: 0.6 },
  regular:   { k: 1.00, ease: 0.011, drape: 1.0 },
  relaxed:   { k: 1.10, ease: 0.018, drape: 1.35 },
  oversized: { k: 1.24, ease: 0.030, drape: 1.7 },
};
export function styleOf(item) {
  if (item && item.style && PANTS_STYLES[item.style]) return item.style;
  const id = (item && item.id) || '';
  if (/jogger/.test(id)) return 'joggers';
  if (/cargo/.test(id)) return 'cargo';
  if (/chino/.test(id) || (item && item.material === 'twill')) return 'chinos';
  return 'jeans';
}

const SEGS = 24;
const N_PELVIS = 8, N_TRANS = 3, N_HEM = 8;
const LEG_R = [0, 0.48, 0.62, 0.76, 0.87, 0.95, 1.02, 1.1, 1.22, 1.36, 1.5, 1.62]; // [0] is set per frame (first ring under the crotch)
const N_LEG = LEG_R.length;
const RINGS = N_PELVIS + N_TRANS + N_LEG + N_HEM + 1;
export const PANTS_RINGS = RINGS;
// Hem zone ring heights above the hem point, metres. Stacked hems ripple; cuffed hems blouse over a rib band.
const HEM_STACK = [0.15, 0.125, 0.1, 0.078, 0.057, 0.038, 0.02, 0.0];
const HEM_CUFF_TOP = [0.15, 0.125, 0.1, 0.082]; // then cuff + 0.008 (overhang), cuff, cuff / 2, 0
// Transition blend (pelvis half -> round leg) on the 3 rings around the crotch, per direction class: medial, front, back, outer.
const TW = { medial: [0.0, 0.5, 0.92], front: [0.15, 0.42, 0.72], back: [0.1, 0.28, 0.52], outer: [0.18, 0.45, 0.72] };

const COS = new Float32Array(SEGS + 1), SIN = new Float32Array(SEGS + 1);
const DC = new Float32Array(SEGS + 1), DS = new Float32Array(SEGS + 1); // pelvis half (left leg), normalized: -1 = midline wall
const PH1 = new Float32Array(SEGS + 1), PH2 = new Float32Array(SEGS + 1); // fold phases around the ring, two legs
for (let i = 0; i <= SEGS; i++) {
  const a = (i / SEGS) * Math.PI * 2 - Math.PI / 2;
  const c = Math.abs(Math.cos(a)) < 1e-7 ? 0 : Math.cos(a), s = Math.abs(Math.sin(a)) < 1e-7 ? 0 : Math.sin(a);
  COS[i] = c; SIN[i] = s;
  // Ray from the half's centre to the boundary of { ((x+1)/2)^2 + y^2 <= 1, x >= -1 }: half of the pelvis ellipse, cut at the midline.
  const q = c * c + 4 * s * s;
  let t = (-c + Math.sqrt(c * c + 3 * q)) / q;
  if (c < -1e-6) t = Math.min(t, -1 / c);
  DC[i] = t * c; DS[i] = t * s;
  PH1[i] = 0.35 * Math.sin(2 * a + 1.0) + 0.15 * Math.sin(3 * a + 2.1);
  PH2[i] = 0.35 * Math.sin(2 * a + 2.3) + 0.15 * Math.sin(3 * a + 0.4);
}

function bump(x, c, w) { const d = (x - c) / w; return d * d >= 1 ? 0 : (1 - d * d) * (1 - d * d); }
function sstep(a, b, x) { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); }
function cutAt(cut, r) {
  const x = Math.max(0, Math.min(2, r)) * 2;
  const i = Math.min(3, x | 0), f = x - i;
  return cut[i] + (cut[i + 1] - cut[i]) * f;
}

const fr = {}, hipFr = {}, lf1 = {}, lf2 = {};

export class Pants {
  constructor(item) {
    this.item = item;
    this.style = styleOf(item);
    this.legs = [
      new Tube(RINGS, SEGS, { rect: [0, 0, 0.5, 1] }),
      new Tube(RINGS, SEGS, { uFlip: true, rect: [0.5, 0, 1, 1] }),
    ];
    this.tubes = this.legs;
    for (const t of this.legs) t.aoU = new Float32Array(t.nv).fill(1);
    // One offset table, reused ring by ring (Tube.ring reads it immediately).
    this.tbl = { c: new Float32Array(SEGS + 1), s: new Float32Array(SEGS + 1), front: new Float32Array(SEGS + 1) };
    // Pelvis-half vertex positions of the lowest pelvis ring and the transition rings, per leg: [ring][vertex][xyz]
    this.pel = [new Float32Array((N_TRANS + 1) * (SEGS + 1) * 3), new Float32Array((N_TRANS + 1) * (SEGS + 1) * 3)];
    this.pelC = [new Float32Array((N_TRANS + 1) * 3), new Float32Array((N_TRANS + 1) * 3)];
    this.hang = new Float32Array(9); // outer, back, front hang points from the lowest pelvis ring (per leg, rewritten)
    // Transition weights per leg, ring and vertex.
    this.tw = [new Float32Array(N_TRANS * (SEGS + 1)), new Float32Array(N_TRANS * (SEGS + 1))];
    for (let k = 0; k < 2; k++) for (let t = 0; t < N_TRANS; t++) for (let i = 0; i <= SEGS; i++) {
      const o = k === 0 ? COS[i] : -COS[i];
      const m2 = o < 0 ? o * o : 0, o2 = o > 0 ? o * o : 0, f2 = SIN[i] > 0 ? SIN[i] * SIN[i] : 0, b2 = SIN[i] < 0 ? SIN[i] * SIN[i] : 0;
      this.tw[k][t * (SEGS + 1) + i] = (m2 * TW.medial[t] + o2 * TW.outer[t] + f2 * TW.front[t] + b2 * TW.back[t]) / Math.max(1e-6, m2 + o2 + f2 + b2);
    }
    this.hipTrust = -1; this.hipTimer = 0;
    // Hem info for the shoe layer: per leg, hem centre (camera px) and radius (px).
    this.hem = [{ x: 0, y: 0, z: 0, r: 0, lift: 0, cuff: false }, { x: 0, y: 0, z: 0, r: 0, lift: 0, cuff: false }];
  }

  // Hips are trustworthy when they are in the frame and on the person (mask), seen by the tracker or held by a reliable torso.
  // Occluded-but-in-frame hips (hands over them, a deep squat, side-on) keep the pants; out-of-frame or off-mask hips fade them.
  _trust(body) {
    const fr = body.inFrame, V = body.rawV;
    let ok = fr[23] && fr[24] && body.conf.torso > 0.3;
    if (ok && body.mask && body.pxPerM > 0) {
      const y1 = body.Hy - 0.05 * body.pxPerM;
      ok = body._maskAt(body.Hx, body.Hy) >= 0.4 || body._maskAt(body.Hx, y1) >= 0.4;
    }
    if (ok) ok = Math.max(V[23], V[24]) > 0.3 || body.conf.torso > 0.6;
    const dt = body.dt || 33;
    this.hipTimer = ok ? 0 : this.hipTimer + dt;
    const target = this.hipTimer > 160 ? 0 : 1;
    if (this.hipTrust < 0) this.hipTrust = target * body.conf.torso;
    const a = 1 - Math.exp(-dt / (target > this.hipTrust ? 110 : 220));
    this.hipTrust += (target - this.hipTrust) * a;
    return this.hipTrust;
  }

  build(body, fitName) {
    const f = PANTS_FIT[fitName] || PANTS_FIT.regular;
    const st = PANTS_STYLES[this.style];
    const s = body.pxPerM;
    const fadeB = this._trust(body) * body.conf.torso;
    const lenPx = Math.hypot(body.Sx - body.Hx, body.Sy - body.Hy, body.Sz - body.Hz) || s * 0.5;
    const lenM = Math.max(0.25, lenPx / s);
    const dirx = body.scanDirX || 1, diry = body.scanDirY || 0;
    body.spineAt(0, hipFr);
    for (let k = 0; k < 2; k++) this._leg(body, k, f, st, s, lenM, dirx, diry, fadeB);
  }

  // Writes one ring from absolute vertex positions in VX/VY/VZ around centre (cx, cy, cz). Identity frame: c = dx, s = dy, front = dz.
  _write(tube, j, cx, cy, cz, v, fold, drape, ao, fade) {
    const t = this.tbl;
    for (let i = 0; i <= SEGS; i++) { t.c[i] = VX[i] - cx; t.s[i] = VY[i] - cy; t.front[i] = VZ[i] - cz; }
    t.c[SEGS] = t.c[0]; t.s[SEGS] = t.s[0]; t.front[SEGS] = t.front[0];
    tube.ring(j, t, cx, cy, cz, 1, 0, 0, 0, 1, 0, 1, 1, v / ATLAS, fold, drape, ao, fade, 1, 0, 0, 1, 0);
  }

  _leg(body, k, f, st, s, lenM, dirx, diry, fadeB) {
    const tube = this.legs[k], aoU = tube.aoU, row = SEGS + 1;
    const X = body.X, Y = body.Y, Z = body.Z;
    const sgn = k === 0 ? 1 : -1;            // outer side along the body's side axis (person's left is +)
    const hp = 23 + k, kn = 25 + k, an = 27 + k;
    let tx = X[kn] - X[hp], ty = Y[kn] - Y[hp], tz = Z[kn] - Z[hp];
    let tL = Math.hypot(tx, ty, tz);
    if (tL < 0.15 * s) { tx = hipFr.ux * -1; ty = hipFr.uy * -1; tz = hipFr.uz * -1; tL = 0.44 * s; } else { tx /= tL; ty /= tL; tz /= tL; }
    let sx = X[an] - X[kn], sy = Y[an] - Y[kn], sz = Z[an] - Z[kn];
    let sL = Math.hypot(sx, sy, sz);
    if (sL < 0.15 * s) { sx = tx; sy = ty; sz = tz; sL = 0.42 * s; } else { sx /= sL; sy /= sL; sz /= sL; }
    limbFrame(tx, ty, tz, hipFr, lf1);
    limbFrame(sx, sy, sz, hipFr, lf2);
    const kneeX = X[hp] + tx * tL, kneeY = Y[hp] + ty * tL, kneeZ = Z[hp] + tz * tL;
    const legConf = k === 0 ? body.conf.legL : body.conf.legR;
    const size = Math.max(0.82, Math.min(1.45, body.legLearned[1] / 0.087));
    const kb = body.kneeBend[k];
    const ease = f.ease;
    // Hip flexion: how far the thigh swings away from straight down the spine (0 standing, 1 at 90 degrees).
    const flex = Math.max(0, Math.min(1, 1 + (tx * hipFr.ux + ty * hipFr.uy + tz * hipFr.uz)));
    const rHem = 1 + (sL + st.hemDrop * s) / sL;
    const rHz0 = rHem - (0.15 * s) / sL;
    const r0 = Math.min(0.4, ((st.drop + 0.055) * s) / tL);
    const drapeAmt = st.drape * f.drape;
    let j = 0;

    // ---- pelvis half: waistband to just above the crotch ----
    const rise = st.rise, band = st.band;
    const hs = [rise - 0.013, rise, rise - band, Math.max(0.045, rise - band - 0.025), 0.022, -0.008, -0.035, -0.058];
    for (let p = 0; p < N_PELVIS + N_TRANS; p++) {
      const isT = p >= N_PELVIS;
      const h = isT ? -st.drop + [0.012, -0.006, -0.026][p - N_PELVIS] : hs[p];
      const t = h / lenM;
      body.spineAt(t, fr);
      const inBand = h > rise - band - 0.004;
      let A = body.torsoAAt(t) + (inBand ? st.waistEase : ease * 0.8 + 0.004);
      if (h < 0.03) A *= 1 + 0.03 * sstep(0.03, -0.06, h); // fabric hangs off the widest hip point
      const B = A * kAt(t) + 0.004;
      const Bf = B * (1 - 0.05 * bump(h, -0.045, 0.09));
      const Bb = B * (1 + 0.09 * st.seat * bump(h, -0.03, 0.1));
      const off = body.torsoOffAt(t) * s;
      let cx = fr.x + dirx * off, cy = fr.y + diry * off, cz = fr.z;
      const lip = p === 0;
      const sh = lip ? 0.965 : 1;
      for (let i = 0; i <= SEGS; i++) {
        const idx = k === 0 ? i : (SEGS - i) % SEGS;
        const xo = sgn * 0.5 * A * s * (1 + DC[idx]) * sh;          // along the body's side axis, from the midline
        const yo = DS[idx] * (DS[idx] > 0 ? Bf : Bb) * s * sh;      // along front
        VX[i] = cx + fr.sx * xo + fr.fx * yo;
        VY[i] = cy + fr.sy * xo + fr.fy * yo;
        VZ[i] = cz + fr.sz * xo + fr.fz * yo;
      }
      if (p >= N_PELVIS - 1) {
        // Keep the lowest pelvis ring and the transition rings' pelvis shapes for blending with the leg.
        const q = p - (N_PELVIS - 1), P = this.pel[k], C = this.pelC[k];
        for (let i = 0; i <= SEGS; i++) { const o = (q * row + i) * 3; P[o] = VX[i]; P[o + 1] = VY[i]; P[o + 2] = VZ[i]; }
        C[q * 3] = cx; C[q * 3 + 1] = cy; C[q * 3 + 2] = cz;
        if (q === 0) {
          // Hang points for the top of the thigh: outer hip, seat, front.
          const H = this.hang;
          const ao = sgn * A * s, am = sgn * 0.5 * A * s;
          H[0] = cx + fr.sx * ao; H[1] = cy + fr.sy * ao; H[2] = cz + fr.sz * ao;
          H[3] = cx + fr.sx * am - fr.fx * Bb * s; H[4] = cy + fr.sy * am - fr.fy * Bb * s; H[5] = cz + fr.sz * am - fr.fz * Bb * s;
          H[6] = cx + fr.sx * am + fr.fx * 0.866 * Bf * s; H[7] = cy + fr.sy * am + fr.fy * 0.866 * Bf * s; H[8] = cz + fr.sz * am + fr.fz * 0.866 * Bf * s;
        }
      }
      if (isT) {
        // Blend toward the round leg below the crotch, per vertex (medial side turns first, the seat last).
        const q = p - (N_PELVIS - 1);
        const rT = Math.min(r0 - 0.02, (-h * s) / tL);
        this._legRing(body, k, f, st, s, rT, tx, ty, tz, tL, sx, sy, sz, sL, kneeX, kneeY, kneeZ, size, kb, ease, r0, rHem, -1);
        const W = this.tw[k], base = (p - N_PELVIS) * row;
        let wm = 0;
        for (let i = 0; i <= SEGS; i++) {
          const w = W[base + i];
          wm += w;
          VX[i] = this.pel[k][(q * row + i) * 3] + (LX[i] - this.pel[k][(q * row + i) * 3]) * w;
          VY[i] = this.pel[k][(q * row + i) * 3 + 1] + (LY[i] - this.pel[k][(q * row + i) * 3 + 1]) * w;
          VZ[i] = this.pel[k][(q * row + i) * 3 + 2] + (LZ[i] - this.pel[k][(q * row + i) * 3 + 2]) * w;
        }
        wm /= row;
        cx += (legC[0] - cx) * wm; cy += (legC[1] - cy) * wm; cz += (legC[2] - cz) * wm;
        for (let i = 0; i <= SEGS; i++) {
          const o = k === 0 ? COS[i] : -COS[i];
          const med = o < 0 ? o * o : 0, back = SIN[i] < 0 ? SIN[i] * SIN[i] : 0;
          aoU[j * row + i] = 1 - 0.2 * med - 0.1 * back * (p - N_PELVIS + 1) / 3;
        }
        const fold = 0.25 + 0.6 * flex + 0.5 * body.bendAmount;
        this._write(tube, j, cx, cy, cz, vPx(V_TOP_MM - h * 1000), fold, 0, 1, fadeB);
      } else {
        for (let i = 0; i <= SEGS; i++) aoU[j * row + i] = 1;
        const fold = 0.12 + 0.5 * body.bendAmount * bump(h, 0, 0.12) + 0.4 * flex * bump(h, -0.04, 0.06);
        // The lip is the inside facing of the waistband: atlas rows just above the top edge.
        this._write(tube, j, cx, cy, cz, vPx(lip ? V_TOP_MM - rise * 1000 - 14 : V_TOP_MM - h * 1000), fold, 0, lip ? 0.6 : 1, fadeB);
      }
      j++;
    }

    // ---- leg: thigh, knee, shin ----
    for (let q = 0; q < N_LEG; q++) {
      let r = q === 0 ? r0 : LEG_R[q];
      if (r > 1) r = 1 + (r - 1) * Math.max(0.2, (rHz0 - 1) / 0.72); // the shin rings always stay above the hem zone
      this._legRing(body, k, f, st, s, r, tx, ty, tz, tL, sx, sy, sz, sL, kneeX, kneeY, kneeZ, size, kb, ease, r0, rHem, q);
      for (let i = 0; i <= SEGS; i++) { VX[i] = LX[i]; VY[i] = LY[i]; VZ[i] = LZ[i]; }
      const o0 = k === 0 ? 1 : -1;
      for (let i = 0; i <= SEGS; i++) {
        const o = o0 * COS[i];
        const med = o < 0 ? o * o : 0, back = SIN[i] < 0 ? SIN[i] * SIN[i] : 0;
        aoU[j * row + i] = 1 - 0.14 * med * (1 - sstep(r0, 0.7, r)) - 0.05 * med - 0.22 * kb * back * bump(r, 1.0, 0.16);
      }
      const v = r <= 1 ? V_TOP_MM + r * 440 : KNEE_MM + ((r - 1) / Math.max(0.05, rHz0 - 1)) * (HEM_MM - HEM_ZONE_MM - KNEE_MM);
      const fold = 0.1 + 0.9 * kb * bump(r, 1, 0.28) + 0.35 * flex * bump(r, r0, 0.25);
      const drape = drapeAmt * (0.25 + 0.55 * sstep(1.1, 1.7, r));
      const fade = fadeB * (r < 0.3 ? 1 : 1 - (1 - legConf) * sstep(0.3, 0.7, r));
      this._write(tube, j, legC[0], legC[1], legC[2], vPx(v), fold, drape, 1, fade);
      j++;
    }

    // ---- hem zone: stacking or a ribbed cuff, then the turned-up lip ----
    const cuff = st.cuff > 0;
    const legFade = fadeB * legConf;
    for (let q = 0; q <= N_HEM; q++) {
      const lip = q === N_HEM;
      let hz;
      if (lip) hz = 0.012;
      else if (cuff) hz = q < 4 ? HEM_CUFF_TOP[q] : q === 4 ? st.cuff + 0.008 : q === 5 ? st.cuff : q === 6 ? st.cuff * 0.5 : 0;
      else hz = HEM_STACK[q];
      const r = rHem - (hz * s) / sL;
      this._legRing(body, k, f, st, s, r, tx, ty, tz, tL, sx, sy, sz, sL, kneeX, kneeY, kneeZ, size, kb, ease, r0, rHem, 100 + q);
      const shrink = lip ? 0.93 : 1;
      // Tilted hem: front rests on the shoe, back drops toward the heel (the break). Ripples: stacked folds or cuff blousing.
      const tilt = !cuff ? 0.013 * s * (1 - sstep(0, 0.07, hz)) : 0;
      const amp = cuff ? (q >= 2 && q <= 4 ? 0.05 : 0) : 0.05 * st.stack * (1 - 0.45 * (hz / 0.15)) * (q > 0 ? 1 : 0.3);
      const ph = k === 0 ? PH1 : PH2;
      const cuffR = cuff && q >= 5 ? Math.max(st.cuffR * size * (0.94 + 0.06 * f.k), body.legRadiusAt(k, 1.92) + 0.004) * s : 0;
      for (let i = 0; i <= SEGS; i++) {
        let dx = LX[i] - legC[0], dy = LY[i] - legC[1], dz = LZ[i] - legC[2];
        if (cuffR > 0) {
          const m = Math.hypot(dx, dy, dz) || 1;
          const want = cuffR * (q === 5 ? 1.04 : 1);
          dx *= want / m; dy *= want / m; dz *= want / m;
        }
        const rip = 1 + amp * Math.cos(Math.PI * (q + ph[i]));
        dx *= rip * shrink; dy *= rip * shrink; dz *= rip * shrink;
        const lift = tilt * SIN[i];
        VX[i] = legC[0] + dx - sx * lift; VY[i] = legC[1] + dy - sy * lift; VZ[i] = legC[2] + dz - sz * lift;
        aoU[j * row + i] = 1 - 0.05 * ((k === 0 ? -COS[i] : COS[i]) > 0 ? 1 : 0);
      }
      const v = lip ? HEM_MM + 14 : HEM_MM - hz * 1000;
      const fold = cuff ? (q >= 2 && q <= 4 ? 0.7 : q >= 5 ? 0.05 : 0.3) : 0.2 + 0.7 * st.stack * (1 - hz / 0.15);
      const drape = drapeAmt * (cuff ? 0.4 : 0.6);
      this._write(tube, j, legC[0], legC[1], legC[2], vPx(v), fold, drape, lip ? 0.62 : 1, legFade);
      j++;
    }
    tube.computeNormals();
    // Publish the hem ring for the shoe layer.
    const hm = this.hem[k], last = RINGS - 2;
    hm.x = tube.cx[last]; hm.y = tube.cy[last]; hm.z = tube.cz[last];
    hm.r = this._lastR; hm.lift = cuff ? 0 : 0.013 * s; hm.cuff = cuff;
  }

  // Round leg ring at r (0 hip, 1 knee, 2 ankle) into LX/LY/LZ and legC, with the thigh-top hang toward the hip, seat and front.
  _legRing(body, k, f, st, s, r, tx, ty, tz, tL, sx, sy, sz, sL, kneeX, kneeY, kneeZ, size, kb, ease, r0, rHem, q) {
    const X = body.X, Y = body.Y, Z = body.Z, hp = 23 + k;
    let cx, cy, cz;
    if (r <= 1) { const d = r * tL; cx = X[hp] + tx * d; cy = Y[hp] + ty * d; cz = Z[hp] + tz * d; }
    else { const d = (r - 1) * sL; cx = kneeX + sx * d; cy = kneeY + sy * d; cz = kneeZ + sz * d; }
    legC[0] = cx; legC[1] = cy; legC[2] = cz;
    // Frames blend across the knee so rings do not fold through each other.
    const w = sstep(0.82, 1.18, r);
    let fsx = lf1.sx + (lf2.sx - lf1.sx) * w, fsy = lf1.sy + (lf2.sy - lf1.sy) * w, fsz = lf1.sz + (lf2.sz - lf1.sz) * w;
    let ffx = lf1.fx + (lf2.fx - lf1.fx) * w, ffy = lf1.fy + (lf2.fy - lf1.fy) * w, ffz = lf1.fz + (lf2.fz - lf1.fz) * w;
    let m = Math.hypot(fsx, fsy, fsz) || 1; fsx /= m; fsy /= m; fsz /= m;
    m = Math.hypot(ffx, ffy, ffz) || 1; ffx /= m; ffy /= m; ffz /= m;
    const R = Math.max(body.legRadiusAt(k, Math.max(0, Math.min(1.95, r))) + ease, cutAt(st.cut, r) * size * (f.k || 1)) * s;
    this._lastR = R;
    // Hang: near the top of the thigh the cloth falls from the hip, the seat and the front instead of hugging the thigh.
    let eO = 0, eB = 0, eF = 0, capO = Infinity;
    if (r < 0.9) {
      const H = this.hang, sg = k === 0 ? 1 : -1;
      const ox = H[0] - cx, oy = H[1] - cy, oz = H[2] - cz;
      const lat = (ox * fsx + oy * fsy + oz * fsz) * sg;
      eO = Math.min(0.05 * s, Math.max(0, lat - R)) * (1 - sstep(r0, 0.85, r));
      // The style's minimum cut must not push the outer thigh past the outer hip point, or a flat "ear" sticks out under the shirt hem
      // where the pelvis rings turn into the legs. Never squeezes below 0.75 R.
      if (lat < R) capO = R + (Math.max(0.75 * R, lat) - R) * (1 - sstep(r0, 0.85, r));
      const bx = H[3] - cx, by = H[4] - cy, bz = H[5] - cz;
      eB = Math.min(0.05 * s, Math.max(0, -(bx * ffx + by * ffy + bz * ffz) - R)) * (1 - sstep(r0, 0.62, r)) * st.seat;
      const gx = H[6] - cx, gy = H[7] - cy, gz = H[8] - cz;
      eF = Math.min(0.04 * s, Math.max(0, (gx * ffx + gy * ffy + gz * ffz) - R)) * (1 - sstep(r0, 0.5, r));
    }
    // Cargo pockets: a flat box on the outer thigh. Knee: soft bunching behind a bent knee.
    const pk = st.pockets ? 0.016 * s * sstep(0.4, 0.46, r) * (1 - sstep(0.76, 0.8, r)) : 0;
    const kneeRip = q >= 0 && q < 100 && r > 0.85 && r < 1.2 ? 0.07 * kb : 0;
    const ph = k === 0 ? PH1 : PH2;
    const sg = k === 0 ? 1 : -1;
    for (let i = 0; i <= SEGS; i++) {
      const o = sg * COS[i], fb = SIN[i];
      const ro = o > 0 ? Math.min(R + eO, R + (capO - R) * o) : R, rf = fb > 0 ? R + eF : R + eB;
      let lat = o * ro, fwd = fb * rf;
      if (pk > 0 && o > 0.55) lat += pk * Math.min(1, (o - 0.55) / 0.2) * (fb > -0.6 && fb < 0.75 ? 1 : 0.4);
      if (kneeRip > 0 && fb < 0) { const g = 1 + kneeRip * (-fb) * Math.cos(Math.PI * (q + ph[i])); lat *= g; fwd *= g; }
      const xs = sg * lat;
      LX[i] = cx + fsx * xs + ffx * fwd; LY[i] = cy + fsy * xs + ffy * fwd; LZ[i] = cz + fsz * xs + ffz * fwd;
    }
  }
}

export function vPx(mm) { return mm * V_SCALE; }
const VX = new Float32Array(SEGS + 1), VY = new Float32Array(SEGS + 1), VZ = new Float32Array(SEGS + 1);
const LX = new Float32Array(SEGS + 1), LY = new Float32Array(SEGS + 1), LZ = new Float32Array(SEGS + 1);
const legC = new Float32Array(3);
