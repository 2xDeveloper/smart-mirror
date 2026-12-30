// Shared geometry for every top: a torso shell (hem, body, shoulder dome, neckline) and two sleeves, configured by a style object from
// tee.js, longsleeve.js, oxford.js or hoodie.js. The atlas layout lives here so designs.js paints the same places: 1 px is about 1 mm on
// the torso, u = 0.5 front centre, u = 0.25 the person's left, u = 0 back centre.
//
// Shoulders: tracker shoulder landmarks are JOINT centres, so a shirt hung from them leaves skin showing above it. The dome instead
// follows the body's measured shoulder-top profile (body.shoulderTopAt, from the mask) up to the neck base, and the neckline sits at the
// base of the neck (body.neckHalf), with the neck occluder of the same radius hiding the back of the collar.
import { Tube, ringTable, limbFrame } from './tube.js';
import { kAt, SH_C, FORE_R } from '../body-model.js';

export const ATLAS = 1024;
export const SLEEVE_Y0 = 744;   // atlas y where the sleeve region starts (sleeve mm * style.sleeveScale below it)
export const STRING_Y0 = 959;   // hoodie drawstrings: an 8 px strip
export const COLLAR_Y0 = 968;   // collar rib, shirt collar or hood region (to the bottom of the atlas)
export const DOME_LEN = 0.10;   // nominal metres from the neck seam to the shoulder line (atlas mm)
export const BAND_MM = 62;      // ribbed hem band height (hoodies)

// Atlas mm along the sleeve for arm-chain position a (0 shoulder, 1 elbow, 2 wrist). The cap uses 0..50.
export function sleeveMm(a) { return a <= 1 ? 50 + a * 300 : 350 + (a - 1) * 270; }
export function hemMmOf(fitRow) { return (DOME_LEN + (1 - fitRow.hem) * 0.5) * 1000; }

const BODY_RINGS = 12, DOME = 6;
export const SEG = 40;
const SLEEVE_SEG = 18;
const DOME_F = [0, 0.22, 0.45, 0.66, 0.84, 1];

// Ring table with a custom drop weighting (the `front` array of tube.ring): w(sa, ca) for each vertex angle.
function weightTable(segs, n, w) {
  const base = ringTable(segs, n);
  const front = new Float32Array(segs + 1);
  for (let i = 0; i <= segs; i++) {
    const a = (i / segs) * Math.PI * 2 - Math.PI / 2;
    front[i] = w(Math.sin(a), Math.cos(a));
  }
  return { c: base.c, s: base.s, front };
}
const tBodyCache = new Map();
function tBodyOf(n) { let t = tBodyCache.get(n); if (!t) { t = ringTable(SEG, n); tBodyCache.set(n, t); } return t; }
const tDome = ringTable(SEG, 2.1);
// Neckline: the front scoops down by the full drop, the back of the neck by about a quarter of it (a crew neck sits at the base of the
// back of the neck; a fifth stood high on the neck).
const tNeck = weightTable(SEG, 2, (sa) => (sa > 0 ? Math.pow(sa, 1.6) : 0.27 * sa * sa));
// V opening (style.neckV: an open shirt collar): only the very front dips, in a V down the placket.
export const tNeckV = weightTable(SEG, 2, (sa) => (sa > 0 ? Math.pow(sa, 5) : 0.27 * sa * sa));
// Shirt tail: front and back hang lower than the sides.
const tTail = weightTable(SEG, 2.2, (sa) => Math.pow(Math.abs(sa), 1.3));
const tSleeve = ringTable(SLEEVE_SEG, 2);

const fr = {}, fr2 = {}, lf = {}, lf1 = {}, lf2 = {};
function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
export function bump(x, c, w) { const d = (x - c) / w; return d * d >= 1 ? 0 : (1 - d * d) * (1 - d * d); }
export function sstep(a, b, x) { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); }

// Forearm radius (m): the body model keeps a prior (it does not scan forearms), scaled by how big this person's upper arm is.
function foreRadius(body, f) {
  const fl = body.foreLearned, x = clamp(f, 0, 1);
  let r;
  if (x <= FORE_R[0]) r = fl[0];
  else if (x >= FORE_R[2]) r = fl[2];
  else if (x <= FORE_R[1]) r = fl[0] + (fl[1] - fl[0]) * (x - FORE_R[0]) / (FORE_R[1] - FORE_R[0]);
  else r = fl[1] + (fl[2] - fl[1]) * (x - FORE_R[1]) / (FORE_R[2] - FORE_R[1]);
  return r * clamp(body.armLearned[2] / 0.049, 0.8, 1.35);
}

export class Top {
  constructor(item, style) {
    this.item = item;
    this.style = style;
    this.nBand = style.hemStyle === 'band' ? 2 : 0;
    this.nNeck = style.neckline === 'crew' ? 4 : 2;
    this.torsoRings = 1 + this.nBand + BODY_RINGS + DOME + this.nNeck;
    this.torso = new Tube(this.torsoRings, SEG);
    this.longSleeve = style.sleeve === 'long';
    const nSl = this.longSleeve ? 3 + style.longA.length + 1 : 3 + 6 + 1;
    this.sleeves = [new Tube(nSl, SLEEVE_SEG), new Tube(nSl, SLEEVE_SEG, { uFlip: true })];
    this.tubes = [this.torso, this.sleeves[0], this.sleeves[1]];
    // Contact shadow the hem drops on the pants. Multiplies what is already in the garment layer, never darkens the room.
    this.hemShadow = new Tube(3, SEG);
    this.torso.aoU = new Float32Array(this.torso.nv).fill(1);
    this.ringT = new Float32Array(this.torsoRings);
    this.swayX = 0; this.swayY = 0; this.swayVx = 0; this.swayVy = 0;
    this._hc = [new Float32Array(8), new Float32Array(8)]; // profile c per side (neck, 4 measured, 3 on the rounded deltoid)
    this._hh = [new Float32Array(8), new Float32Array(8)]; // profile height per side (m)
  }

  fitRow(fitName) { return this.style.fits[fitName] || this.style.fits.regular; }
  // How far along the arm chain the sleeve covers (0..1 upper arm, 1..2 forearm). occluders.js uses it.
  sleeveCover(fitName) { return this.fitRow(fitName).sleeve; }

  build(body, fitName) {
    const st = this.style, f = this.fitRow(fitName);
    const s = body.pxPerM;
    const fade = body.conf.torso;
    const torso = this.torso;
    const dirx = body.scanDirX || 1, diry = body.scanDirY || 0;
    const thick = st.thick;
    this._sway(body, s);

    const ash = body.shoulderHalf;
    const scale = clamp(ash / 0.19, 0.8, 1.35);
    const lenPx = Math.hypot(body.Sx - body.Hx, body.Sy - body.Hy, body.Sz - body.Hz) || 1;
    const lenM = lenPx / s;
    const bend = body.bendAmount;
    // Raised arms pull the whole shirt up a few cm (the shoulders and the armpits lift it).
    const raiseBoth = Math.min(body.armRaise[0], body.armRaise[1]), raiseAny = Math.max(body.armRaise[0], body.armRaise[1]);
    const tHem = f.hem + (0.035 * raiseAny + 0.025 * raiseBoth) / Math.max(0.3, Math.hypot(body.Sx - body.Hx, body.Sy - body.Hy, body.Sz - body.Hz) / s);
    this._tHem = tHem; // the hem's contact shadow follows it

    // Hang line: a shirt bridges the waist from the chest to the hips instead of vacuum-sealing it, and it is not a box either.
    let aChest = 0;
    for (let q = 0.62; q <= 0.87; q += 0.08) aChest = Math.max(aChest, body.torsoAAt(q));
    aChest = Math.max(aChest, ash * 0.84);
    const aHip = Math.max(body.torsoAAt(0), body.torsoAAt(Math.max(-0.2, tHem)));

    // ---- Shoulder profile measured from the mask. Computed before the body rings so the top body rings can run smoothly into the dome:
    // a jump from the body's top ring to a wider, shallower dome ring leaves a horizontal crease across the chest and a "shoulder pad" ledge.
    const neckR = clamp(body.neckHalf, 0.045, 0.072) * f.neck;
    const cN = clamp(neckR / ash, 0.2, 0.42);
    let HN = 0;
    for (let k = 0; k < 2; k++) {
      const hc = this._hc[k], hh = this._hh[k];
      // + cover: the virtual shirt lies OVER the real clothes, so it must clear the measured outline by a few mm or the real shirt shows
      // along the shoulder tops.
      const cover = 0.007 + thick;
      const H0 = body.shoulderTopAt(k, SH_C[0]) + cover, H1 = body.shoulderTopAt(k, SH_C[1]) + cover;
      const H2 = body.shoulderTopAt(k, SH_C[2]) + cover, H3 = body.shoulderTopAt(k, SH_C[3]) + cover;
      // Neck base: the trapezius line carried a little further in toward the neck.
      let hn = H0 + 0.5 * Math.max(0, H0 - H1) * (SH_C[0] - cN) / (SH_C[1] - SH_C[0]);
      hn = clamp(hn, 0.055 * scale, 0.105 * scale);
      const raise = body.armRaise[k];
      const armR = this._armR(body, k, 0.12); // the robust radius: the raw shoulder scan would make the dome too wide as well
      const cE = 1 + (0.55 * armR / ash) * (1 - raise) - 0.06 * raise;
      hc[0] = cN; hh[0] = hn;
      hc[1] = SH_C[0]; hh[1] = Math.min(H0, hn);
      hc[2] = SH_C[1]; hh[2] = Math.min(H1, hh[1]);
      hc[3] = SH_C[2]; hh[3] = Math.min(H2, hh[2]);
      hc[4] = SH_C[3]; hh[4] = Math.min(H3, hh[3]);
      // A raised arm lifts the outer shoulder (the scans there are skipped while the arm is up, so the learned arms-down profile would
      // leave a flat shelf between the arms).
      // With the arms up a real tee runs from the collar up into the raised sleeves; the dome is built from horizontal rings and cannot
      // make that valley, so it flattens toward the neck height and the sleeves rise from its edge.
      if (raise > 0.05) {
        const w = 0.5 * raise;
        for (let i = 1; i <= 4; i++) hh[i] = Math.min(hh[i - 1], hh[i] + (hn - hh[i]) * w);
      }
      // Round the deltoid: a quarter ellipse from the last measured point down to the arm (a straight cut makes a square shoulder corner).
      const c5 = Math.max(cE, SH_C[3] + 0.04), dc = c5 - SH_C[3];
      hc[5] = SH_C[3] + 0.5 * dc; hh[5] = 0.87 * hh[4];
      hc[6] = SH_C[3] + 0.87 * dc; hh[6] = 0.5 * hh[4];
      hc[7] = c5; hh[7] = 0;
      HN += 0.5 * hn;
    }
    // Width of the dome where it meets the body (shoulder line), and the body ring there.
    const domeA0 = 0.5 * (this._invProf(0, 0) + this._invProf(1, 0)) * ash + thick + f.ease * 0.4;
    const T_TOP = 0.94;
    let Btop = 0;

    let j = 0;
    const aoU = torso.aoU, row = SEG + 1;
    const band = this.nBand > 0;
    const tBandTop = band ? tHem + (BAND_MM / 1000) / lenM : tHem;
    const hemMm = hemMmOf(f);
    const tBody = tBodyOf(st.bodyN || 2.2);
    const tail = st.hemStyle === 'tail' ? (st.tailDrop || 0.05) : 0;
    // Rings from the hem up: lip (inside), [band bottom, band top], body rings to t = 0.88.
    const nLow = 1 + this.nBand;
    for (let b = -nLow; b < BODY_RINGS; b++) {
      let t, v, isBand = false, lip = b === -nLow;
      if (b < 0) {
        // lip / band rings
        if (band) {
          const bi = b + nLow; // 0 lip, 1 band bottom, 2 band top
          t = bi === 2 ? tBandTop : tHem;
          v = bi === 2 ? hemMm - BAND_MM : hemMm;
          isBand = true;
        } else { t = tHem; v = hemMm; }
      } else {
        const q = b / (BODY_RINGS - 1);
        const t0 = band ? tBandTop + 0.012 / lenM : tHem;
        t = t0 + (T_TOP - t0) * q; // to just under the shoulder line
        v = (DOME_LEN + (1 - t) * 0.5) * 1000;
        if (band && b === 0) v = hemMm - BAND_MM - 6;
      }
      body.spineAt(t, fr);
      let ab = body.torsoAAt(t);
      ab += (Math.max(ab, ash * 0.9) - ab) * sstep(0.72, 0.88, t);
      const hull = t >= 0.75 ? aChest : t <= 0 ? aHip : aHip + (aChest - aHip) * (t / 0.75);
      const hw = 1 - sstep(0.6, 0.84, t);
      let A = ab + f.ease + thick + Math.max(0, hull - ab) * f.slack * hw;
      A += 0.006 * f.slack * sstep(0.2, tHem, t); // a little flare toward the hem
      if (isBand) A = Math.min(A, body.torsoAAt(t) + thick + 0.006 + f.ease * 0.25);
      if (band && b === 0) A *= 1.015; // blousing over the band
      const k = kAt(t);
      let B = A * k + 0.004;
      // Top rings: widen smoothly into the dome's shoulder width (armhole region, mostly under the sleeves); the front stays flush.
      if (!isBand && !lip) {
        // (less with raised arms: under a raised arm the body narrows into the armpit and a widened corner would stick out)
        const wTop = sstep(0.74, T_TOP, t) * (1 - 0.7 * raiseAny);
        A += (Math.max(A, domeA0) - A) * wTop * wTop;
        if (t >= T_TOP - 1e-4) Btop = B;
      }
      const off = body.torsoOffAt(t) * s;
      const below = Math.max(0, (0.55 - t) / (0.55 - tHem));
      const sw = below * below;
      let x = fr.x + dirx * off + this.swayX * sw, y = fr.y + diry * off + this.swayY * sw, z = fr.z;
      let Apx = A * s, Bpx = B * s;
      if (lip) {
        // hem lip: folded back inside the shell, gives the hem real thickness
        Apx *= 0.985; Bpx *= 0.97;
        x += fr.ux * 0.018 * s; y += fr.uy * 0.018 * s; z += fr.uz * 0.018 * s;
        v -= 20;
      }
      // Fold strengths. Tops sample a fold LAYOUT (renderer/textures.js makeTopFoldMap: armpit fans, waist side folds, drape), so these
      // can be firm: a worn tee always shows its armpit folds.
      const waistFold = 0.3 + 0.7 * bend * bump(t, 0.3, 0.3) + (band && b >= 0 && b < 2 ? 0.35 : 0);
      const pitFold = 0.65 * bump(t, 0.8, 0.18) * (0.7 + 0.3 * Math.max(body.armRaise[0], body.armRaise[1]));
      const drape = (st.drapeMul || 1) * f.drape * sstep(0.62, tHem, t) * (isBand ? 0.2 : 1);
      const ringAo = lip ? 0.8 : 1;
      // Shirt tail: the lowest rings dip at the front and back.
      const tailW = tail ? (lip || b === -nLow + 1 ? 1 : b < 0 ? 1 : Math.max(0, 1 - b / 3)) : 0;
      const tbl = tailW > 0 ? tTail : tBody;
      const drop = tail * tailW * s;
      this.ringT[j] = t;
      torso.ring(j, tbl, x, y, z, fr.sx, fr.sy, fr.sz, fr.fx, fr.fy, fr.fz, Apx, Bpx, v / ATLAS, waistFold + pitFold, drape, ringAo, fade,
        drop, -fr.ux, -fr.uy, -fr.uz, isBand ? 0.04 : 0.08);
      // Side shading: soft occlusion along the side seams, stronger under the arms, fading out again toward the shoulder line so it
      // meets the dome without a step (a step shows as a light rectangle across the upper chest).
      const pit = sstep(0.6, 0.8, t) * (1 - sstep(0.84, T_TOP, t));
      for (let i = 0; i <= SEG; i++) {
        const u = i / SEG;
        const side = Math.max(bump(u, 0.25, 0.1), bump(u, 0.75, 0.1));
        aoU[j * row + i] = 1 - side * (0.07 + 0.2 * pit);
      }
      j++;
    }

    // ---- Shoulder dome from the measured profile (computed above) ----
    // Front of the neckline: its height above the shoulder line (crew: about the top of the breastbone).
    const frontH = st.frontH * scale;
    const D = Math.max(0, HN - frontH);
    // Depth at the shoulder line = the body's top ring, so the chest runs up into the shoulders without a step.
    const Bsh = Math.max(Btop, 0.09 * scale + thick);
    this.topDepth = Btop; // chest depth just under the shoulder line (m), for extras in front of the chest (hoodie strings)
    const Bneck = neckR * 0.96 + thick + 0.004;
    for (let d = 0; d < DOME; d++) {
      const fd = DOME_F[d];
      const h = (d === 0 ? 0.004 : fd * HN) + thick;
      const t = 1 + h / lenM;
      body.spineAt(t, fr);
      const easeD = thick + f.ease * 0.4 * (1 - fd);
      let eL, eR;
      if (d === DOME - 1) { eL = eR = neckR + thick + 0.005; }
      else {
        eL = this._invProf(0, fd * HN) * ash + easeD;
        eR = this._invProf(1, fd * HN) * ash + easeD;
      }
      const A = 0.5 * (eL + eR), off = 0.5 * (eL - eR) * s;
      // The chest stays upright most of the way up and turns back over the shoulders near the collar (a fast turn at the shoulder line
      // reads as a lit "yoke" rectangle across the chest).
      const B = Bsh + (Bneck - Bsh) * Math.pow(fd, 2.6);
      const v = 2 + (1 - fd) * DOME_LEN * 1000;
      const isTop = d === DOME - 1;
      this.ringT[j] = t;
      torso.ring(j, st.neckV ? tNeckV : isTop ? tNeck : tDome, fr.x + fr.sx * off, fr.y + fr.sy * off, fr.z + fr.sz * off, fr.sx, fr.sy, fr.sz, fr.fx, fr.fy, fr.fz,
        A * s, B * s, v / ATLAS, 0.1, 0, isTop ? 0.92 : 1, fade, Math.pow(fd, 1.6) * D * s, -fr.ux, -fr.uy, -fr.uz);
      // continue the body's side-seam shading (0.07 at the shoulder line) and let it fade toward the neck
      for (let i = 0; i <= SEG; i++) {
        const u = i / SEG;
        aoU[j * row + i] = 1 - Math.max(bump(u, 0.25, 0.1), bump(u, 0.75, 0.1)) * 0.07 * (1 - fd);
      }
      j++;
    }
    // Neckline finish.
    {
      const h0 = HN + thick, t = 1 + h0 / lenM;
      body.spineAt(t, fr);
      const R = neckR + thick + 0.005, Bn = Bneck;
      if (st.neckline === 'crew') {
        // Rib band: seam, top edge, inner lip, then down inside the shirt. 1.3 cm high; anything taller reads as a mock neck.
        const ups = [0, 0.013, 0.011, -0.025], rs = [0, -0.003, -0.0055, -0.008];
        const vs = [COLLAR_Y0 + 2, COLLAR_Y0 + 24, COLLAR_Y0 + 34, COLLAR_Y0 + 52];
        for (let c = 0; c < 4; c++) {
          const u = ups[c] * s;
          this.ringT[j] = t;
          torso.ring(j, tNeck, fr.x + fr.ux * u, fr.y + fr.uy * u, fr.z + fr.uz * u, fr.sx, fr.sy, fr.sz, fr.fx, fr.fy, fr.fz,
            (R + rs[c]) * s, (Bn + rs[c]) * s, vs[c] / ATLAS, 0, 0, c >= 2 ? 0.75 : 1, fade, D * s, -fr.ux, -fr.uy, -fr.uz);
          for (let i = 0; i <= SEG; i++) aoU[j * row + i] = 1;
          j++;
        }
      } else {
        // Plain seam and a short facing inside; the collar or hood (separate tubes) covers it.
        const ups = [0.004, -0.02], rs = [-0.002, -0.006];
        for (let c = 0; c < 2; c++) {
          const u = ups[c] * s;
          this.ringT[j] = t;
          torso.ring(j, st.neckV ? tNeckV : tNeck, fr.x + fr.ux * u, fr.y + fr.uy * u, fr.z + fr.uz * u, fr.sx, fr.sy, fr.sz, fr.fx, fr.fy, fr.fz,
            (R + rs[c]) * s, (Bn + rs[c]) * s, (c === 0 ? 0 : 4) / ATLAS, 0, 0, 0.8, fade, D * s, -fr.ux, -fr.uy, -fr.uz);
          for (let i = 0; i <= SEG; i++) aoU[j * row + i] = 1;
          j++;
        }
      }
      // Remember the neckline for collars and hoods.
      this.neck = this.neck || {};
      const nk = this.neck;
      nk.x = fr.x; nk.y = fr.y; nk.z = fr.z; nk.t = t;
      nk.R = R; nk.B = Bn; nk.D = D; nk.HN = HN; nk.neckR = neckR; nk.scale = scale;
    }
    torso.computeNormals();
    this._hemShadow(body, f, s, fade, dirx, diry);

    body.spineAt(0.85, fr2);
    for (let k = 0; k < 2; k++) {
      if (this.longSleeve) this._longSleeve(body, k, f, s, fade, fr2);
      else this._sleeve(body, k, f, s, fade, fr2);
    }
    if (this.buildExtras) this.buildExtras(body, f, s, fade);
  }

  // Inverse of the piecewise-linear shoulder profile: lateral fraction c where the top surface is at height h (m).
  _invProf(k, h) {
    const hc = this._hc[k], hh = this._hh[k];
    if (h >= hh[0]) return hc[0];
    for (let i = 0; i < 7; i++) {
      if (h <= hh[i] && h >= hh[i + 1]) {
        const dh = hh[i] - hh[i + 1];
        return dh > 1e-6 ? hc[i] + (hc[i + 1] - hc[i]) * (hh[i] - h) / dh : hc[i + 1];
      }
    }
    return hc[7];
  }

  _sway(body, s) {
    // Secondary motion: the hem lags behind the hips on a damped spring.
    const dtS = Math.min(0.05, body.dt / 1000);
    const stiff = this.style.swayStiff || 90, damp = 11;
    const ax = -stiff * this.swayX - damp * this.swayVx - body.hipVx * 1000 * 1.6;
    const ay = -stiff * this.swayY - damp * this.swayVy - body.hipVy * 1000 * 0.8;
    this.swayVx += ax * dtS; this.swayVy += ay * dtS;
    this.swayX += this.swayVx * dtS; this.swayY += this.swayVy * dtS;
    const lim = 0.02 * s;
    this.swayX = clamp(this.swayX, -lim, lim);
    this.swayY = clamp(this.swayY, -lim, lim);
  }

  _hemShadow(body, f, s, fade, dirx, diry) {
    const tHem = this._tHem != null ? this._tHem : f.hem;
    const lenM = Math.hypot(body.Sx - body.Hx, body.Sy - body.Hy, body.Sz - body.Hz) / s || 0.5;
    // Reuse the hem ring's own semi-axes, measured back from the torso shell (ring 1 is the hem).
    const row = SEG + 1, P = this.torso.P;
    const i0 = row + (SEG >> 2), i1 = row + ((3 * SEG) >> 2), i2 = row + (SEG >> 1), i3 = row;
    const A = 0.5 * Math.hypot(P[i0 * 3] - P[i1 * 3], P[i0 * 3 + 1] - P[i1 * 3 + 1], P[i0 * 3 + 2] - P[i1 * 3 + 2]);
    const B = 0.5 * Math.hypot(P[i2 * 3] - P[i3 * 3], P[i2 * 3 + 1] - P[i3 * 3 + 1], P[i2 * 3 + 2] - P[i3 * 3 + 2]);
    const off = body.torsoOffAt(tHem) * s;
    const drops = [0, 0.018, 0.05];
    const alphas = [0.5, 0.26, 0];
    const tail = this.style.hemStyle === 'tail' ? (this.style.tailDrop || 0.05) * s : 0;
    for (let j = 0; j < 3; j++) {
      const t = tHem - drops[j] / lenM;
      body.spineAt(t, fr);
      this.hemShadow.ring(j, tail ? tTail : tBodyOf(2.2), fr.x + dirx * off + this.swayX, fr.y + diry * off + this.swayY, fr.z,
        fr.sx, fr.sy, fr.sz, fr.fx, fr.fy, fr.fz, A, B, 0, 0, 0, 1, alphas[j] * fade, tail, -fr.ux, -fr.uy, -fr.uz);
    }
    this.hemShadow.computeNormals();
  }

  // Upper-arm radius for a sleeve (m). The body model's scans near the shoulder run into the torso (arms hanging close) or the head
  // (arms raised) and can read 1.5 to 2 times too wide, which would show as puffy sleeve caps. Trust the scans near the elbow and let
  // the deltoid swell only modestly above them.
  _armR(body, k, f) {
    const ref = Math.min(0.5 * (body.armRadiusAt(k, 0.7) + body.armRadiusAt(k, 0.9)), 0.07);
    // 1.3 covers a loose real sleeve underneath at the outer shoulder; the cap itself sits inside the dome, so no ball shows on top.
    const cap = ref * (1.3 - 0.3 * clamp(f / 0.9, 0, 1));
    return Math.max(0.026, Math.min(body.armRadiusAt(k, Math.max(0.12, f)), cap));
  }

  // Short sleeve: a small cap hidden under the shoulder dome (no ball on top), then rings along the upper arm.
  _sleeve(body, k, f, s, fade, torsoFrame) {
    const st = this.style;
    const X = body.X, Y = body.Y, Z = body.Z;
    const sh = 11 + k, el = 13 + k;
    let ax = X[el] - X[sh], ay = Y[el] - Y[sh], az = Z[el] - Z[sh];
    const L = Math.hypot(ax, ay, az) || 1;
    ax /= L; ay /= L; az /= L;
    limbFrame(ax, ay, az, torsoFrame, lf);
    const tube = this.sleeves[k];
    const thick = st.thick;
    const r0 = this._armR(body, k, 0.12) + f.sleeveEase * 0.5 + thick;
    const nsign = k === 0 ? -1 : 1;
    const nx = body.sideSx * nsign, ny = body.sideSy * nsign, nz = body.sideSz * nsign;
    const raise = body.armRaise[k];
    const sc = st.sleeveScale;
    let j = 0;
    // [back along the arm (x r), radius (x r), in toward the neck (x r)]. The cap stays low and inside the dome, so the dome's shoulder
    // slope runs straight into the sleeve.
    const cap = [[-0.28, 0.62, 0.38], [-0.12, 0.86, 0.16], [0.0, 0.97, 0.03]];
    const capMm = [0, 25, 50];
    for (let c = 0; c < 3; c++) {
      const r = r0 * s;
      // Arm raised: the sleeve's underside stretches down to the armpit, so the cap reaches further back and wider (otherwise the real
      // shirt shows through a gap between the sleeve and the torso), and in toward the neck, so the sleeve's base slopes down onto the
      // dome like a real raised sleeve instead of a step.
      const rz = 1 + (c < 2 ? 0.5 * raise : 0.1 * raise);
      const back = cap[c][0] * (1 + 3.0 * raise) * r, ins = cap[c][2] * (1 + 1.8 * raise) * r;
      tube.ring(j, tSleeve, X[sh] + ax * back + nx * ins, Y[sh] + ay * back + ny * ins, Z[sh] + az * back + nz * ins,
        lf.sx, lf.sy, lf.sz, lf.fx, lf.fy, lf.fz, r * cap[c][1] * rz, r * cap[c][1] * 0.93 * rz,
        (SLEEVE_Y0 + capMm[c] * sc) / ATLAS, 0.25 + 0.3 * raise, 0, 1, fade);
      j++;
    }
    const n = 6;
    for (let q = 0; q < n; q++) {
      const a = q / (n - 1);
      const fAlong = 0.05 + (f.sleeve - 0.05) * a;
      const r = (this._armR(body, k, fAlong) + f.sleeveEase * (0.5 + 0.5 * a) + thick + 0.006 * a * f.slack) * s;
      const d = fAlong * L;
      tube.ring(j, tSleeve, X[sh] + ax * d, Y[sh] + ay * d, Z[sh] + az * d, lf.sx, lf.sy, lf.sz, lf.fx, lf.fy, lf.fz, r, r * 0.94,
        (SLEEVE_Y0 + sleeveMm(fAlong) * sc) / ATLAS, 0.25 + 0.4 * (1 - a) * raise, 0.25, 1, fade);
      j++;
    }
    // hem lip: a shallow fold back inside, so the opening reads as cloth with thickness, not a dark band
    {
      const fAlong = f.sleeve;
      const r = (this._armR(body, k, fAlong) + f.sleeveEase + thick) * s * 0.975;
      const d = fAlong * L - 0.007 * s;
      tube.ring(j, tSleeve, X[sh] + ax * d, Y[sh] + ay * d, Z[sh] + az * d, lf.sx, lf.sy, lf.sz, lf.fx, lf.fy, lf.fz, r, r * 0.92,
        (SLEEVE_Y0 + (sleeveMm(fAlong) - 10) * sc) / ATLAS, 0, 0, 0.95, fade);
    }
    tube.computeNormals();
  }

  // Long sleeve: shoulder to wrist through the elbow, frames blended across the elbow, compression folds at the elbow and stacking above
  // the cuff. Where the forearm is in front of the torso it is kept in front of the shell (tracker depth is noisy, a sleeve sinking
  // into the shirt looks far worse than one slightly too far forward).
  _longSleeve(body, k, f, s, fade, torsoFrame) {
    const st = this.style;
    const X = body.X, Y = body.Y, Z = body.Z;
    const sh = 11 + k, el = 13 + k, wr = 15 + k;
    let ux = X[el] - X[sh], uy = Y[el] - Y[sh], uz = Z[el] - Z[sh];
    const L1 = Math.hypot(ux, uy, uz) || 1; ux /= L1; uy /= L1; uz /= L1;
    let wx = X[wr] - X[el], wy = Y[wr] - Y[el], wz = Z[wr] - Z[el];
    const L2 = Math.hypot(wx, wy, wz) || 1; wx /= L2; wy /= L2; wz /= L2;
    limbFrame(ux, uy, uz, torsoFrame, lf1);
    limbFrame(wx, wy, wz, torsoFrame, lf2);
    const elbowBend = clamp((1 - (ux * wx + uy * wy + uz * wz)) / 1.2, 0, 1);
    const tube = this.sleeves[k];
    const thick = st.thick;
    const sc = st.sleeveScale;
    const r0 = this._armR(body, k, 0.12) + f.sleeveEase * 0.5 + thick;
    const nsign = k === 0 ? -1 : 1;
    const nx = body.sideSx * nsign, ny = body.sideSy * nsign, nz = body.sideSz * nsign;
    const raise = body.armRaise[k];
    // Torso front, for keeping a forearm sleeve in front of the shell.
    body.spineAt(0.6, fr);
    const shellFront = fr.z - (body.torsoAAt(0.6) * kAt(0.6) + 0.03) * s;
    let j = 0;
    const cap = [[-0.28, 0.62, 0.38], [-0.12, 0.86, 0.16], [0.0, 0.97, 0.03]]; // as _sleeve (no ball above the dome)
    const capMm = [0, 25, 50];
    for (let c = 0; c < 3; c++) {
      const r = r0 * s;
      const back = cap[c][0] * r, ins = cap[c][2] * r;
      tube.ring(j, tSleeve, X[sh] + ux * back + nx * ins, Y[sh] + uy * back + ny * ins, Z[sh] + uz * back + nz * ins,
        lf1.sx, lf1.sy, lf1.sz, lf1.fx, lf1.fy, lf1.fz, r * cap[c][1], r * cap[c][1] * 0.93,
        (SLEEVE_Y0 + capMm[c] * sc) / ATLAS, 0.25 + 0.3 * raise, 0, 1, fade);
      j++;
    }
    const A = st.longA, cut = st.cut;
    const aEnd = f.sleeve;
    const cuffTop = aEnd - (st.cuffLen || 0.12);
    // The forearm radius is a prior (foreLearned, not scanned), so on a slim arm it can be wider than the measured upper arm just above
    // it and the sleeve balloons at the elbow. Scale it so the forearm meets the upper arm at the elbow. The ease also tapers to half on
    // the forearm; the upper sleeve keeps its full width, which covers a loose real short sleeve underneath.
    const foreK = clamp(this._armR(body, k, 0.9) / Math.max(1e-3, foreRadius(body, 0)), 0.75, 1);
    for (let q = 0; q < A.length; q++) {
      // Positions are given for a sleeve ending at 2.0 (the wrist); scale to this fit's sleeve end.
      const a = A[q] * aEnd / 2;
      let x, y, z;
      if (a <= 1) { const d = a * L1; x = X[sh] + ux * d; y = Y[sh] + uy * d; z = Z[sh] + uz * d; }
      else { const d = (a - 1) * L2; x = X[el] + wx * d; y = Y[el] + wy * d; z = Z[el] + wz * d; }
      const w = sstep(0.85, 1.15, a);
      let fsx = lf1.sx + (lf2.sx - lf1.sx) * w, fsy = lf1.sy + (lf2.sy - lf1.sy) * w, fsz = lf1.sz + (lf2.sz - lf1.sz) * w;
      let ffx = lf1.fx + (lf2.fx - lf1.fx) * w, ffy = lf1.fy + (lf2.fy - lf1.fy) * w, ffz = lf1.fz + (lf2.fz - lf1.fz) * w;
      let m = Math.hypot(fsx, fsy, fsz) || 1; fsx /= m; fsy /= m; fsz /= m;
      m = Math.hypot(ffx, ffy, ffz) || 1; ffx /= m; ffy /= m; ffz /= m;
      const inCuff = a >= cuffTop - 1e-4;
      const body_r = a <= 1 ? this._armR(body, k, Math.max(0.05, a)) : foreRadius(body, a - 1) * foreK;
      // Cloth radius: body plus ease, never tighter than the cut; the cuff is snug.
      const cutR = cut[0] + (cut[1] - cut[0]) * clamp((a - 1) / 0.85, 0, 1);
      const easeA = f.sleeveEase * (1 - 0.5 * clamp((a - 0.8) / 0.6, 0, 1));
      let r = Math.max(body_r + easeA + thick, cutR * clamp(body.armLearned[2] / 0.049, 0.85, 1.3));
      if (inCuff) r = Math.max(foreRadius(body, 0.95) * foreK + thick + 0.004, st.cuffR || 0.032);
      // Stacking just above the cuff: the sleeve bunches a little wider.
      if (!inCuff && a > cuffTop - 0.25) r *= 1 + 0.06 * (st.stack || 1) * sstep(cuffTop - 0.25, cuffTop - 0.05, a);
      // Forearm in front of the body: keep it in front of the shirt.
      if (a > 0.6) {
        const push = sstep(0.6, 1.1, a);
        const zMax = shellFront - r * s;
        if (z < fr.z + 0.03 * s && z > zMax) z = z + (zMax - z) * push;
      }
      const elbowFold = bump(a, 1.0, 0.22) * (0.35 + 1.1 * elbowBend);
      const stackFold = 0.8 * bump(a, cuffTop - 0.1, 0.16) * (st.stack || 1);
      const shoulderFold = bump(a, 0.1, 0.2) * 0.35 * raise;
      const mm = sleeveMm(a);
      tube.ring(j, tSleeve, x, y, z, fsx, fsy, fsz, ffx, ffy, ffz, r * s, r * s * 0.94, (SLEEVE_Y0 + mm * sc) / ATLAS,
        0.2 + elbowFold + stackFold + shoulderFold + (inCuff ? 0.25 : 0), inCuff ? 0.05 : 0.2, 1, fade);
      j++;
    }
    // cuff lip, folded inside
    {
      const a = aEnd;
      const d = (a - 1) * L2 - 0.008 * s;
      const r = Math.max(foreRadius(body, 0.95) * foreK + thick + 0.004, st.cuffR || 0.032) * s * 0.95;
      let z = Z[el] + wz * d;
      const zMax = shellFront - r / s * s;
      if (z < fr.z + 0.03 * s && z > zMax) z = zMax;
      tube.ring(j, tSleeve, X[el] + wx * d, Y[el] + wy * d, z, lf2.sx, lf2.sy, lf2.sz, lf2.fx, lf2.fy, lf2.fz, r, r * 0.92,
        (SLEEVE_Y0 + (sleeveMm(a) - 8) * sc) / ATLAS, 0, 0, 0.9, fade);
    }
    tube.computeNormals();
  }
}
