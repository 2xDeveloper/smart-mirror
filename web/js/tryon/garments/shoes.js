// Shoes: real lofted 3D meshes, not sprites. Per foot: a sole (outsole + midsole with a tread edge and toe spring), an upper
// (toe box, vamp, tongue, heel counter, collar) and, for boots, a shaft that follows the shin. Plus a soft floor contact shadow and
// a depth-only ankle occluder, so a real leg comes out of the collar. Layering with pants and the shirt: docs/garments.md, "Shoes".
//
// Placement. MediaPipe's world foot vector is unreliable (on the simulated walk_across clip the tracker's heel->toe world length had a
// median of 0.13 m against 0.29 m true, and a median yaw error of 28 deg), so the foot is NOT oriented from world heel->toe alone.
// Instead a small model of three landmarks (ankle, heel, foot index) sits in the shoe's own frame, and per frame a grid over yaw and
// pitch finds the pose
// whose projection (with the same first-order perspective as tube.js) best matches where the tracker put those landmarks in the
// IMAGE, with the hips' facing direction as the prior. That keeps yaw right when the foot points at the camera (heavily
// foreshortened, the common case), where the 2D heel->toe vector is short and the prior carries most of the answer.
// Stance pinning: a foot that has (nearly) stopped is held where it stopped, so planted feet do not skate on tracker jitter.
// Fading: a shoe shows only while its ankle is really in the image (raw landmark, not a held guess); it fades out cleanly when the
// feet leave the frame, so it never floats.
//
// Coordinates: camera pixels, unmirrored, z = world z * pxPerM (-z toward camera), like every garment. The shoe is modelled in a
// local foot frame in METRES: x forward from the back of the heel, y up from the floor, z toward the outside of that foot.
import { Tube } from './tube.js';

export const SHOE_ATLAS = 512;
// Atlas rectangles [u0, v0, u1, v1]. The painter (paintShoe) uses the same constants.
export const RECT_UPPER = [0, 0, 1, 0.5];
export const RECT_SOLE = [0, 0.5, 1, 0.75];
export const RECT_SHAFT = [0, 0.75, 1, 0.9375];
export const RECT_SHADOW = [0.02, 0.95, 0.06, 0.99]; // painted solid black

// Stations along the shoe, 0 = back of the heel, 1 = toe tip. Denser at both ends for the rounded heel and toe.
const ST = [0, 0.012, 0.04, 0.085, 0.15, 0.23, 0.32, 0.41, 0.5, 0.59, 0.68, 0.76, 0.83, 0.89, 0.94, 0.975, 1];
const NS = ST.length;
const UP_SEG = 20, SOLE_SEG = 16, SHAFT_SEG = 16, SHAFT_RINGS = 6, SH_SEG = 16, SH_RINGS = 3, OCC_SEG = 8, OCC_RINGS = 3;
const HU_T = [0, 0.1, 0.22, 0.34, 0.45, 0.58, 0.7, 0.82, 0.92, 1];
const SH_R = [0, 0.62, 1], SH_F = [1, 0.62, 0]; // floor shadow rings: radius fraction, alpha fraction

// w: sole half-width at the ball, wh: at the heel, ww: at the arch. soleH/soleF: sole thickness at heel / forefoot. over: how far the
// sole sticks out past the upper. spring: toe spring. bevel: heel bevel. hu: upper height above the sole top at HU_T. n: toe box
// squareness (superellipse exponent). shaft: boot shaft around the shin (top height, side and front semi-axes, flare at the top).
// occ: top of the ankle occluder (m above the floor). creases: flex creases across the vamp (leather creases more than knit).
export const SHOE_STYLES = {
  sneaker: { len: 1.0, w: 0.047, wh: 0.037, ww: 0.039, soleH: 0.031, soleF: 0.024, over: 0.0045, spring: 0.011, bevel: 0.002,
    hu: [0.058, 0.061, 0.05, 0.071, 0.066, 0.055, 0.045, 0.038, 0.032, 0.026], n: 2.5, shaft: null, occ: 0.12, creases: 0.5 },
  runner: { len: 1.02, w: 0.049, wh: 0.04, ww: 0.04, soleH: 0.041, soleF: 0.027, over: 0.007, spring: 0.016, bevel: 0.008,
    hu: [0.062, 0.064, 0.052, 0.074, 0.068, 0.056, 0.046, 0.039, 0.033, 0.026], n: 2.3, shaft: null, occ: 0.13, creases: 0.25 },
  boot: { len: 1.03, w: 0.05, wh: 0.04, ww: 0.041, soleH: 0.034, soleF: 0.022, over: 0.006, spring: 0.008, bevel: 0,
    hu: [0.08, 0.085, 0.088, 0.09, 0.077, 0.06, 0.049, 0.041, 0.035, 0.028], n: 2.6, shaft: { top: 0.165, a: 0.046, b: 0.054, flare: 0.004 }, occ: 0.2, creases: 0.6 },
  chelsea: { len: 1.02, w: 0.046, wh: 0.036, ww: 0.038, soleH: 0.03, soleF: 0.017, over: 0.003, spring: 0.01, bevel: 0,
    hu: [0.078, 0.083, 0.086, 0.088, 0.072, 0.055, 0.045, 0.037, 0.031, 0.024], n: 2.4, shaft: { top: 0.155, a: 0.044, b: 0.052, flare: 0.006 }, occ: 0.19, creases: 0.6 },
};

// Tracking constants, measured or chosen against the simulator clips.
export const SHOE_TRACK = {
  camPitchDeg: 7,      // floor plane in the camera-aligned world frame. Sim clips use 7 deg; a mirror-top camera is similar.
  lenPerShin: 0.70,    // shoe length prior = 0.70 * shin (knee to ankle), clamped to LEN_MIN..LEN_MAX
  lenMin: 0.25, lenMax: 0.335,
  sigmaPx: 0.03,       // landmark noise in metres (real tracker on the clips: p50 7-9 px at about 230 px/m)
  sigmaYaw: 30,        // deg: feet against the hips' facing direction
  sigmaPitch: 18,      // deg: heel lift or toe lift
  turnout: 9,          // deg: feet point slightly outward
  stanceIn: 0.22,      // m/s: below this the foot counts as planted
  stanceOut: 0.5,      // m/s: above this it is moving again
  pinRelease: 0.035,   // m: the pin lets go if the live foot drifts this far
};

const DEG = Math.PI / 180;
// Yaw and pitch grids for the fit, relative to the prior. Fixed, so the per-frame work is a few hundred multiply-adds per foot.
const YAW_OFF = [], PITCH = [];
for (let d = -75; d <= 75.01; d += 7.5) YAW_OFF.push(d * DEG);
for (let p = -45; p <= 30.01; p += 7.5) PITCH.push(p * DEG);
const NY = YAW_OFF.length, NP = PITCH.length;
const cYO = new Float32Array(NY), sYO = new Float32Array(NY), cP = new Float32Array(NP), sP = new Float32Array(NP);
for (let i = 0; i < NY; i++) { cYO[i] = Math.cos(YAW_OFF[i]); sYO[i] = Math.sin(YAW_OFF[i]); }
for (let i = 0; i < NP; i++) { cP[i] = Math.cos(PITCH[i]); sP[i] = Math.sin(PITCH[i]); }
const COST = new Float32Array(NY * NP);

function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
function smooth(a, b, x) { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); }
function wrapPi(a) { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; }
function interp(xs, ys, x) {
  const n = xs.length;
  if (x <= xs[0]) return ys[0];
  if (x >= xs[n - 1]) return ys[n - 1];
  for (let i = 1; i < n; i++) if (x <= xs[i]) { const f = (x - xs[i - 1]) / (xs[i] - xs[i - 1]); return ys[i - 1] + (ys[i] - ys[i - 1]) * f; }
  return ys[n - 1];
}

// ---- shoe shape in the local frame (metres) ----
function soleHalfWidth(st, t) {
  const b = st.wh + (st.ww - st.wh) * smooth(0.18, 0.42, t) + (st.w - st.ww) * smooth(0.42, 0.72, t);
  const r1 = 1 - Math.min(1, t / 0.11);
  const r2 = Math.max(0, t - 0.78) / 0.22;
  return b * Math.sqrt(Math.max(0, 1 - r1 * r1)) * Math.sqrt(Math.max(0, 1 - r2 * r2));
}
function soleBottom(st, t) {
  const sp = smooth(0.72, 1, t);
  return st.spring * Math.pow(sp, 1.6) + st.bevel * (1 - smooth(0, 0.1, t));
}
function soleThick(st, t) {
  return (st.soleH + (st.soleF - st.soleH) * smooth(0.2, 0.7, t)) * (1 - 0.3 * smooth(0.86, 1, t));
}
function centreOff(t) { return -0.007 * smooth(0.62, 1, t) + 0.002 * smooth(0.25, 0.4, t) * (1 - smooth(0.45, 0.6, t)); }
function upperHeight(st, t) {
  const r = Math.max(0, t - 0.86) / 0.14;
  return interp(HU_T, st.hu, t) * Math.max(0.35, Math.sqrt(Math.max(0, 1 - r * r)));
}

class FootState {
  constructor() { this.reset(); }
  reset() {
    this.init = false;
    this.ox = 0; this.oy = 0; this.oz = 0; this.yaw = 0; this.pitch = 0; // live (fitted, lightly smoothed)
    this.px = 0; this.py = 0; this.pz = 0; this.pyaw = 0; this.ppitch = 0; // pin
    this.pinW = 0; this.stance = false;
    this.speed = 1; this.fade = 0; this.lastSeen = 1e9;
    this.prevX = 0; this.prevY = 0; this.prevZ = 0;
    // final pose used for geometry
    this.fx = 0; this.fy = 0; this.fz = 0; this.fyaw = 0; this.fpitch = 0;
  }
}

export class Shoes {
  constructor(item) {
    this.item = item;
    this.style = SHOE_STYLES[item.shoe] || SHOE_STYLES.sneaker;
    const st = this.style;
    this.uppers = [new Tube(NS, UP_SEG, { rect: RECT_UPPER }), new Tube(NS, UP_SEG, { rect: RECT_UPPER })];
    this.soles = [new Tube(NS, SOLE_SEG, { rect: RECT_SOLE }), new Tube(NS, SOLE_SEG, { rect: RECT_SOLE })];
    this.shafts = st.shaft ? [new Tube(SHAFT_RINGS, SHAFT_SEG, { rect: RECT_SHAFT }), new Tube(SHAFT_RINGS, SHAFT_SEG, { rect: RECT_SHAFT })] : [];
    this.shadows = [new Tube(SH_RINGS, SH_SEG, { rect: RECT_SHADOW }), new Tube(SH_RINGS, SH_SEG, { rect: RECT_SHADOW })];
    this.occs = [new Tube(OCC_RINGS, OCC_SEG), new Tube(OCC_RINGS, OCC_SEG)];
    for (const t of this.uppers) t.aoU = new Float32Array(NS * (UP_SEG + 1));
    for (const t of this.soles) t.aoU = new Float32Array(NS * (SOLE_SEG + 1));
    // Draw groups (tryon.js): sole + floor shadow in one draw (rubber), upper + shaft in another (leather or canvas).
    this.soleTubes = [this.shadows[0], this.shadows[1], this.soles[0], this.soles[1]];
    this.upperTubes = [this.uppers[0], this.uppers[1], ...this.shafts];
    this.tubes = [...this.soleTubes, ...this.upperTubes];
    this.occTubes = this.occs;
    this.feet = [new FootState(), new FootState()];
    this.lenScale = 1;     // learned from side-on views
    this.lenScaleN = 0;
    this.len = 0.29;
    this._prof = new Float32Array(Math.max(UP_SEG, SOLE_SEG, SHAFT_SEG, SH_SEG) * 2 + 4);
    this._f = { x: 0, y: 0, z: 0 }; this._u = { x: 0, y: 0, z: 0 }; this._l = { x: 0, y: 0, z: 0 };
    this._o = { x: 0, y: 0, z: 0 };
    this._tmpC = new Float32Array(3);
    this._hz = new Float32Array(9); this._hy = new Float32Array(9);
    this.debug = { yaw: [0, 0], pitch: [0, 0], fade: [0, 0], pin: [0, 0], speed: [0, 0] };
    this.lastSeq = -1;
  }

  reset() { for (const f of this.feet) f.reset(); this.lenScale = 1; this.lenScaleN = 0; }

  // Vertex count of this pair (for the budget report).
  get vertexCount() { let n = 0; for (const t of this.tubes) n += t.nv; for (const t of this.occTubes) n += t.nv; return n; }

  build(body) {
    const s = body.pxPerM;
    if (!(s > 0)) return;
    const tr = SHOE_TRACK;
    // Same perspective convention as tryon.js setPerspective: principal point at the centre, focal 0.66 of the width.
    this.pcx = body.w * 0.5; this.pcy = body.h * 0.5; this.invF = 1 / (body.w * 0.66);
    const th = tr.camPitchDeg * DEG;
    // Floor frame in the camera-aligned body frame (y down, -z toward camera): up, toward-camera-along-floor, image right.
    this.U0x = 0; this.U0y = -Math.cos(th); this.U0z = -Math.sin(th);
    this.ETx = 0; this.ETy = Math.sin(th); this.ETz = -Math.cos(th);
    // Size: shin-based prior times a factor learned from side-on views.
    const shin = 0.5 * ((body.boneLen ? body.boneLen[7] : 0.42) + (body.boneLen ? body.boneLen[9] : 0.42));
    this.len = clamp(clamp(tr.lenPerShin * shin, tr.lenMin, tr.lenMax) * this.lenScale, tr.lenMin, tr.lenMax * 1.08) * this.style.len;
    const dt = clamp(body.dt || 33, 1, 250);
    const fresh = body.seq !== this.lastSeq;
    this.lastSeq = body.seq;
    for (let k = 0; k < 2; k++) {
      const f = this.feet[k];
      if (fresh) this._track(body, k, f, dt, s);
      this._buildFoot(body, k, f, s);
    }
  }

  // ---- tracking: fit, pin, fade ----
  _track(body, k, f, dt, s) {
    const tr = SHOE_TRACK;
    const A = 27 + k, H = 29 + k, T = 31 + k;
    const w = body.w, h = body.h;
    const rx = body.rawX, ry = body.rawY, rv = body.rawV;
    const inF = (i, m) => rx[i] > m * w && rx[i] < (1 - m) * w && ry[i] > m * h && ry[i] < (1 - 0.01) * h;
    const ankleIn = inF(A, 0.005);
    const heelIn = inF(H, 0), toeIn = inF(T, 0);
    // Visibility: the truth clips mark self-occluded landmarks 0, the real tracker reports a confidence. A recently seen ankle
    // stays trusted for a moment (the far foot passes behind the near leg while walking).
    const va = rv[A];
    if (ankleIn && va > 0.35) f.lastSeen = 0; else f.lastSeen += dt;
    const seen = ankleIn && (va > 0.35 || f.lastSeen < 700);
    let target = seen && (heelIn || toeIn) ? 1 : 0;
    target *= smooth(0.2, 0.6, body.conf.bottom) * smooth(0.2, 0.6, k === 0 ? body.conf.legL : body.conf.legR);
    if (!body.personVisible) target = 0;
    const a = target > f.fade ? 1 - Math.exp(-dt / 110) : 1 - Math.exp(-dt / 170);
    f.fade += (target - f.fade) * a;
    if (target === 0 && !f.init) { f.fade = 0; return; }

    // Observed image points and weights.
    const ax = body.X[A], ay = body.Y[A];
    const wA = ankleIn ? Math.max(0.35, Math.min(1, va + 0.3)) : 0.2;
    const wH = heelIn ? 0.25 + 0.55 * clamp(rv[H], 0, 1) : 0;
    const wT = toeIn ? 0.25 + 0.55 * clamp(rv[T], 0, 1) : 0;
    const hx = rx[H], hy = ry[H], tx = rx[T], ty = ry[T];

    // Prior: hips' facing direction (yaw 0 = toward the camera, +90 = image right), feet turned out a little.
    const yaw0 = wrapPi(body.yawH + (k === 0 ? 1 : -1) * tr.turnout * DEG);
    const L = this.len;
    // Landmark model in the shoe frame (x fwd, y up, z lateral), metres.
    const mAx = 0.29 * L, mAy = 0.105, mHx = 0.02, mHy = 0.028, mTx = L - 0.04, mTy = 0.022, mTz = -0.004;
    const pcx = this.pcx, pcy = this.pcy, invF = this.invF;
    const perx = (ax - pcx) * invF, pery = (ay - pcy) * invF;
    const sw = wA + wH + wT;
    const isig2 = 1 / (tr.sigmaPx * tr.sigmaPx * s * s);
    const iy2 = 1 / (tr.sigmaYaw * DEG) ** 2, ip2 = 1 / (tr.sigmaPitch * DEG) ** 2;
    const c0 = Math.cos(yaw0), s0 = Math.sin(yaw0);
    const U0y = this.U0y, U0z = this.U0z, ETy = this.ETy, ETz = this.ETz;
    const side = k === 0 ? 1 : -1;
    let best = 1e30;
    for (let i = 0; i < NY; i++) {
      const cy = c0 * cYO[i] - s0 * sYO[i], sy = s0 * cYO[i] + c0 * sYO[i];
      // horizontal forward
      const hx_ = sy, hy_ = cy * ETy, hz_ = cy * ETz;
      for (let j = 0; j < NP; j++) {
        const cp = cP[j], sp = sP[j];
        const Fx = cp * hx_, Fy = cp * hy_ + sp * U0y, Fz = cp * hz_ + sp * U0z;
        const Ux = -sp * hx_, Uy = -sp * hy_ + cp * U0y, Uz = -sp * hz_ + cp * U0z;
        // lateral = side * (U x F)
        const Lx = side * (Uy * Fz - Uz * Fy), Ly = side * (Uz * Fx - Ux * Fz), Lz = side * (Ux * Fy - Uy * Fx);
        // projected offsets of the three model points (px), first-order perspective about the ankle
        const oAx = (Fx * mAx + Ux * mAy) * s, oAy = (Fy * mAx + Uy * mAy) * s, oAz = (Fz * mAx + Uz * mAy) * s;
        const oHx = (Fx * mHx + Ux * mHy) * s, oHy = (Fy * mHx + Uy * mHy) * s, oHz = (Fz * mHx + Uz * mHy) * s;
        const oTx = (Fx * mTx + Ux * mTy + Lx * mTz) * s, oTy = (Fy * mTx + Uy * mTy + Ly * mTz) * s, oTz = (Fz * mTx + Uz * mTy + Lz * mTz) * s;
        const qAx = oAx - perx * oAz, qAy = oAy - pery * oAz;
        const qHx = oHx - perx * oHz, qHy = oHy - pery * oHz;
        const qTx = oTx - perx * oTz, qTy = oTy - pery * oTz;
        // best origin for this pose, then weighted residual
        const Ox = (wA * (ax - qAx) + wH * (hx - qHx) + wT * (tx - qTx)) / sw;
        const Oy = (wA * (ay - qAy) + wH * (hy - qHy) + wT * (ty - qTy)) / sw;
        let r = 0, dx, dy;
        dx = ax - qAx - Ox; dy = ay - qAy - Oy; r += wA * (dx * dx + dy * dy);
        if (wH) { dx = hx - qHx - Ox; dy = hy - qHy - Oy; r += wH * (dx * dx + dy * dy); }
        if (wT) { dx = tx - qTx - Ox; dy = ty - qTy - Oy; r += wT * (dx * dx + dy * dy); }
        const c = r * isig2 + YAW_OFF[i] * YAW_OFF[i] * iy2 + PITCH[j] * PITCH[j] * ip2;
        COST[i * NP + j] = c;
        if (c < best) best = c;
      }
    }
    // Soft arg-min: a posterior mean over the grid, so the answer moves continuously instead of in 7.5 degree steps.
    let sw2 = 0, my = 0, mp = 0;
    for (let i = 0; i < NY; i++) for (let j = 0; j < NP; j++) {
      const e = Math.exp(-0.5 * (COST[i * NP + j] - best));
      sw2 += e; my += e * YAW_OFF[i]; mp += e * PITCH[j];
    }
    const yaw = wrapPi(yaw0 + my / sw2), pitch = mp / sw2;
    // Origin (back of the heel on the floor) for the chosen pose.
    const O = this._o;
    this._frame(yaw, pitch, side);
    {
      const F = this._f, U = this._u, Lt = this._l;
      const oAx = (F.x * mAx + U.x * mAy) * s, oAy = (F.y * mAx + U.y * mAy) * s, oAz = (F.z * mAx + U.z * mAy) * s;
      const oHx = (F.x * mHx + U.x * mHy) * s, oHy = (F.y * mHx + U.y * mHy) * s, oHz = (F.z * mHx + U.z * mHy) * s;
      const oTx = (F.x * mTx + U.x * mTy + Lt.x * mTz) * s, oTy = (F.y * mTx + U.y * mTy + Lt.y * mTz) * s, oTz = (F.z * mTx + U.z * mTy + Lt.z * mTz) * s;
      O.x = (wA * (ax - (oAx - perx * oAz)) + wH * (hx - (oHx - perx * oHz)) + wT * (tx - (oTx - perx * oTz))) / sw;
      O.y = (wA * (ay - (oAy - pery * oAz)) + wH * (hy - (oHy - pery * oHz)) + wT * (ty - (oTy - pery * oTz))) / sw;
      O.z = body.Z[A] - oAz;
      // Learn the shoe length from side-on views, where the heel->toe image distance is long and reliable.
      if (wH > 0.6 && wT > 0.6 && Math.abs(Math.sin(yaw)) > 0.8 && Math.abs(pitch) < 12 * DEG && f.fade > 0.8) {
        const pdx = (oTx - perx * oTz) - (oHx - perx * oHz), pdy = (oTy - pery * oTz) - (oHy - pery * oHz);
        const pl = Math.hypot(pdx, pdy), ol = Math.hypot(tx - hx, ty - hy);
        if (pl > 20) {
          const ratio = clamp(ol / pl, 0.8, 1.25);
          const rate = this.lenScaleN < 60 ? 0.05 : 0.01;
          this.lenScale = clamp(this.lenScale + (ratio * this.lenScale - this.lenScale) * rate, 0.88, 1.2);
          this.lenScaleN++;
        }
      }
    }
    // Light temporal smoothing of the live estimate (the server already smooths poses with lookahead).
    if (!f.init) {
      f.ox = O.x; f.oy = O.y; f.oz = O.z; f.yaw = yaw; f.pitch = pitch;
      f.prevX = O.x; f.prevY = O.y; f.prevZ = O.z;
      f.px = O.x; f.py = O.y; f.pz = O.z; f.pyaw = yaw; f.ppitch = pitch;
      f.init = true; f.speed = 1; f.pinW = 0; f.stance = false;
    } else {
      const al = 1 - Math.exp(-dt / 45);
      f.ox += (O.x - f.ox) * al; f.oy += (O.y - f.oy) * al; f.oz += (O.z - f.oz) * al;
      f.yaw = wrapPi(f.yaw + wrapPi(yaw - f.yaw) * al); f.pitch += (pitch - f.pitch) * al;
    }
    // Foot speed (m/s) from the ankle, which is the steadiest of the three landmarks.
    const vx = body.X[A] - f.prevX, vy = body.Y[A] - f.prevY;
    f.prevX = body.X[A]; f.prevY = body.Y[A]; f.prevZ = body.Z[A];
    const sp = (Math.hypot(vx, vy) / s) / (dt / 1000);
    f.speed += (Math.min(sp, 6) - f.speed) * (1 - Math.exp(-dt / 70));
    // Stance pinning with hysteresis.
    const drift = Math.hypot(f.ox - f.px, f.oy - f.py) / s;
    if (!f.stance && f.speed < tr.stanceIn) {
      f.stance = true;
      f.px = f.ox; f.py = f.oy; f.pz = f.oz; f.pyaw = f.yaw; f.ppitch = f.pitch;
    } else if (f.stance && (f.speed > tr.stanceOut || drift > tr.pinRelease || Math.abs(wrapPi(f.yaw - f.pyaw)) > 25 * DEG)) {
      f.stance = false;
    }
    if (f.stance) {
      // The pin follows slowly, so weight shifts and slow shuffles are absorbed without visible sliding.
      const ap = 1 - Math.exp(-dt / 600);
      f.px += (f.ox - f.px) * ap; f.py += (f.oy - f.py) * ap; f.pz += (f.oz - f.pz) * ap;
      f.pyaw = wrapPi(f.pyaw + wrapPi(f.yaw - f.pyaw) * ap); f.ppitch += (f.pitch - f.ppitch) * ap;
    }
    const pa = f.stance ? 1 - Math.exp(-dt / 50) : 1 - Math.exp(-dt / 60);
    f.pinW += ((f.stance ? 1 : 0) - f.pinW) * pa;
    const wpin = f.pinW;
    f.fx = f.ox + (f.px - f.ox) * wpin; f.fy = f.oy + (f.py - f.oy) * wpin; f.fz = f.oz + (f.pz - f.oz) * wpin;
    f.fyaw = wrapPi(f.yaw + wrapPi(f.pyaw - f.yaw) * wpin); f.fpitch = f.pitch + (f.ppitch - f.pitch) * wpin;
    const d = this.debug;
    d.yaw[k] = f.fyaw / DEG; d.pitch[k] = f.fpitch / DEG; d.fade[k] = f.fade; d.pin[k] = wpin; d.speed[k] = f.speed;
  }

  // Shoe frame for a yaw and pitch: F forward, U up, L lateral (outside of this foot). Results in this._f, this._u, this._l.
  _frame(yaw, pitch, side) {
    const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
    const hx = sy, hy = cy * this.ETy, hz = cy * this.ETz;
    const F = this._f, U = this._u, L = this._l;
    F.x = cp * hx; F.y = cp * hy + sp * this.U0y; F.z = cp * hz + sp * this.U0z;
    U.x = -sp * hx; U.y = -sp * hy + cp * this.U0y; U.z = -sp * hz + cp * this.U0z;
    L.x = side * (U.y * F.z - U.z * F.y); L.y = side * (U.z * F.x - U.x * F.z); L.z = side * (U.x * F.y - U.y * F.x);
  }

  // Writes one point: local (x, y, z) metres -> tube vertex q, with first-order perspective about the shoe origin.
  _put(P, q, x, y, z, s) {
    const F = this._f, U = this._u, L = this._l, O = this._o;
    const ox = (F.x * x + U.x * y + L.x * z) * s, oy = (F.y * x + U.y * y + L.y * z) * s, oz = (F.z * x + U.z * y + L.z * z) * s;
    const px = O.x + ox, py = O.y + oy, k = oz * this.invF;
    P[q] = px - (px - this.pcx) * k;
    P[q + 1] = py - (py - this.pcy) * k;
    P[q + 2] = O.z + oz;
  }

  _buildFoot(body, k, f, s) {
    const st = this.style, L = this.len, side = k === 0 ? 1 : -1;
    const fade = f.fade;
    const up = this.uppers[k], so = this.soles[k], shd = this.shadows[k], occ = this.occs[k];
    if (!f.init || fade < 0.002) {
      // Not shown: collapse to the ankle so nothing can flash or hide anything.
      collapse(up, body.X[27 + k], body.Y[27 + k], body.Z[27 + k]);
      collapse(so, body.X[27 + k], body.Y[27 + k], body.Z[27 + k]);
      collapse(shd, body.X[27 + k], body.Y[27 + k], body.Z[27 + k]);
      collapse(occ, body.X[27 + k], body.Y[27 + k], body.Z[27 + k]);
      if (this.shafts.length) collapse(this.shafts[k], body.X[27 + k], body.Y[27 + k], body.Z[27 + k]);
      return;
    }
    const O = this._o;
    O.x = f.fx; O.y = f.fy; O.z = f.fz;
    this._frame(f.fyaw, f.fpitch, side);
    // Flex creases across the vamp: stronger when the heel is lifted (toe-off bends the forefoot).
    const flex = st.creases * (0.45 + 1.2 * smooth(-3 * DEG, -25 * DEG, f.fpitch));

    // Upper.
    {
      const P = up.P, row = UP_SEG + 1, aoU = up.aoU;
      for (let j = 0; j < NS; j++) {
        const t = ST[j], x = t * L;
        const ws = soleHalfWidth(st, t), wu = Math.max(0, ws - st.over * Math.min(1, ws / 0.02));
        const ys = soleBottom(st, t) + soleThick(st, t), hu = upperHeight(st, t), c = centreOff(t);
        const n = 2.1 + (st.n - 2.1) * smooth(0.3, 0.8, t), e = 2 / n;
        for (let i = 0; i <= UP_SEG; i++) {
          let z, y;
          const ii = i === UP_SEG ? 0 : i;
          if (ii === 0) { z = 0; y = -0.006; }
          else if (ii === 1) { z = 0.6 * wu; y = -0.006; }
          else if (ii === UP_SEG - 1) { z = -0.6 * wu; y = -0.006; }
          else {
            const th = (Math.PI * (ii - 2)) / (UP_SEG - 4);
            const ca = Math.cos(th), sa = Math.sin(th);
            z = wu * Math.sign(ca) * Math.pow(Math.abs(ca), e);
            y = hu * Math.pow(Math.abs(sa), e);
          }
          this._put(P, (j * row + i) * 3, x, ys + y, z + c, s);
          // AO: darker where the upper meets the sole, and inside the collar opening (the top of the shoe behind the tongue).
          let ao = 1;
          if (ii <= 2 || ii >= UP_SEG - 2) ao = 0.82;
          else if (ii === 3 || ii === UP_SEG - 3) ao = 0.92;
          const top = Math.abs(ii - UP_SEG / 2);
          if (t > 0.03 && t < 0.33 && top <= 2) ao *= st.shaft ? 0.55 : 0.35 + 0.15 * top;
          aoU[j * row + i] = ao;
        }
        this._put(this._tmpC, 0, x, ys + 0.45 * hu, c, s);
        up.cx[j] = this._tmpC[0]; up.cy[j] = this._tmpC[1]; up.cz[j] = this._tmpC[2];
        up.ringV[j] = t;
        up.ringFold[j] = flex * Math.exp(-(((t - 0.66) / 0.07) ** 2)) + 0.08;
        up.ringDrape[j] = 0;
        up.ringAo[j] = 1;
        up.ringFade[j] = fade;
      }
      up.computeNormals();
    }
    // Sole.
    {
      const P = so.P, row = SOLE_SEG + 1, aoU = so.aoU;
      for (let j = 0; j < NS; j++) {
        const t = ST[j], x = t * L;
        const ws = soleHalfWidth(st, t), y0 = soleBottom(st, t), th = soleThick(st, t), y1 = y0 + th, c = centreOff(t);
        // half profile (lateral), mirrored for the medial side. Pooled arrays, no allocation per frame.
        const hz = this._hz, hy = this._hy;
        hz[0] = 0; hz[1] = 0.55 * ws; hz[2] = 0.9 * ws; hz[3] = 0.995 * ws; hz[4] = ws; hz[5] = 0.99 * ws; hz[6] = 0.9 * ws; hz[7] = 0.45 * ws; hz[8] = 0;
        hy[0] = y0; hy[1] = y0; hy[2] = y0 + 0.0012; hy[3] = y0 + 0.0055; hy[4] = y0 + 0.5 * th; hy[5] = y1 - 0.0015; hy[6] = y1; hy[7] = y1; hy[8] = y1;
        for (let i = 0; i <= SOLE_SEG; i++) {
          const ii = i === SOLE_SEG ? 0 : i;
          const m = ii <= 8 ? ii : SOLE_SEG - ii;
          const z = ii <= 8 ? hz[m] : -hz[m];
          this._put(P, (j * row + i) * 3, x, hy[m], z + c, s);
          aoU[j * row + i] = m === 6 || m === 7 ? 0.8 : m <= 1 ? 0.6 : 1;
        }
        this._put(this._tmpC, 0, x, y0 + 0.5 * th, c, s);
        so.cx[j] = this._tmpC[0]; so.cy[j] = this._tmpC[1]; so.cz[j] = this._tmpC[2];
        so.ringV[j] = t; so.ringFold[j] = 0; so.ringDrape[j] = 0; so.ringAo[j] = 1; so.ringFade[j] = fade;
      }
      so.computeNormals();
    }
    // Boot shaft: rings around the shin, from inside the upper to the shaft top.
    if (this.shafts.length) {
      const sh = this.shafts[k], P = sh.P, row = SHAFT_SEG + 1, sf = st.shaft;
      // shin direction (ankle -> knee) in camera px
      const A = 27 + k, K = 25 + k;
      let dx = body.X[K] - body.X[A], dy = body.Y[K] - body.Y[A], dz = body.Z[K] - body.Z[A];
      let dn = Math.hypot(dx, dy, dz) || 1; dx /= dn; dy /= dn; dz /= dn;
      // keep the shaft close to the foot's own up direction when the shin estimate is poor
      const U = this._u, F = this._f;
      const wu = 0.6;
      dx = dx * wu + U.x * (1 - wu); dy = dy * wu + U.y * (1 - wu); dz = dz * wu + U.z * (1 - wu);
      dn = Math.hypot(dx, dy, dz) || 1; dx /= dn; dy /= dn; dz /= dn;
      // front = F projected perpendicular to the shin, lateral = side * (D x front)
      const fd = F.x * dx + F.y * dy + F.z * dz;
      let fx = F.x - dx * fd, fy = F.y - dy * fd, fz = F.z - dz * fd;
      dn = Math.hypot(fx, fy, fz) || 1; fx /= dn; fy /= dn; fz /= dn;
      const lx = side * (dy * fz - dz * fy), ly = side * (dz * fx - dx * fz), lz = side * (dx * fy - dy * fx);
      // base centre in the shoe frame, slightly behind the ankle (Achilles)
      const bx = 0.255 * L, by = 0.06;
      for (let j = 0; j < SHAFT_RINGS; j++) {
        const a = j / (SHAFT_RINGS - 1);
        const hgt = (sf.top - by) * a;
        const fl = sf.flare * smooth(0.6, 1, a);
        const A_ = sf.a + fl, B_ = sf.b + fl * 0.6 - 0.006 * a;
        for (let i = 0; i <= SHAFT_SEG; i++) {
          const ph = (2 * Math.PI * (i === SHAFT_SEG ? 0 : i)) / SHAFT_SEG;
          const cb = -Math.cos(ph) * B_, sa = Math.sin(ph) * A_;
          // local = base + D*hgt + front*cb + lat*sa, expressed through the shoe frame for perspective
          this._putDir(P, (j * row + i) * 3, bx, by, 0, dx * hgt + fx * cb + lx * sa, dy * hgt + fy * cb + ly * sa, dz * hgt + fz * cb + lz * sa, s);
        }
        this._putDir(this._tmpC, 0, bx, by, 0, dx * hgt, dy * hgt, dz * hgt, s);
        sh.cx[j] = this._tmpC[0]; sh.cy[j] = this._tmpC[1]; sh.cz[j] = this._tmpC[2];
        sh.ringV[j] = a; sh.ringFold[j] = 0.15 + 0.35 * Math.exp(-(((a - 0.15) / 0.15) ** 2)); sh.ringDrape[j] = 0;
        sh.ringAo[j] = 1; sh.ringFade[j] = fade;
      }
      sh.computeNormals();
    }
    // Ankle occluder (depth only): the real leg comes out of the collar and hides the back of the shoe behind it.
    {
      const P = occ.P, row = OCC_SEG + 1;
      const A = 27 + k, K = 25 + k;
      let dx = body.X[K] - body.X[A], dy = body.Y[K] - body.Y[A], dz = body.Z[K] - body.Z[A];
      let dn = Math.hypot(dx, dy, dz) || 1; dx /= dn; dy /= dn; dz /= dn;
      const r = clamp(body.legRadiusAt ? body.legRadiusAt(k, 1.95) : 0.038, 0.03, 0.05) * 0.92;
      const F = this._f;
      const fd = F.x * dx + F.y * dy + F.z * dz;
      let fx = F.x - dx * fd, fy = F.y - dy * fd, fz = F.z - dz * fd;
      dn = Math.hypot(fx, fy, fz) || 1; fx /= dn; fy /= dn; fz /= dn;
      const lx = dy * fz - dz * fy, ly = dz * fx - dx * fz, lz = dx * fy - dy * fx;
      const bx = 0.27 * L, by = 0.045;
      const top = st.occ + 0.03;
      for (let j = 0; j < OCC_RINGS; j++) {
        const hgt = ((top - by) * j) / (OCC_RINGS - 1);
        for (let i = 0; i <= OCC_SEG; i++) {
          const ph = (2 * Math.PI * (i === OCC_SEG ? 0 : i)) / OCC_SEG;
          const cb = -Math.cos(ph) * r, sa = Math.sin(ph) * r;
          this._putDir(P, (j * row + i) * 3, bx, by, 0, dx * hgt + fx * cb + lx * sa, dy * hgt + fy * cb + ly * sa, dz * hgt + fz * cb + lz * sa, s);
        }
        occ.cx[j] = 0; occ.cy[j] = 0; occ.cz[j] = 0;
        occ.ringV[j] = 0; occ.ringFold[j] = 0; occ.ringDrape[j] = 0; occ.ringAo[j] = 1; occ.ringFade[j] = 1;
      }
    }
    // Floor contact shadow (last: it switches to the flat floor frame). A soft ellipse on the floor under the shoe, at the shoe's
    // lowest point, weaker while the foot swings.
    {
      const P = shd.P, row = SH_SEG + 1;
      const sp = Math.sin(f.fpitch);
      const floorY = Math.min(0, L * sp) - 0.003;
      this._frame(f.fyaw, 0, side);
      const contact = 1 - smooth(0.25, 0.9, f.speed);
      const alpha = fade * (0.16 + 0.42 * contact);
      const cxm = 0.5 * L * Math.cos(f.fpitch);
      const ex = 0.5 * L + 0.03, ez = st.w + 0.028;
      for (let j = 0; j < SH_RINGS; j++) {
        const rr = SH_R[j];
        for (let i = 0; i <= SH_SEG; i++) {
          const ph = (2 * Math.PI * (i === SH_SEG ? 0 : i)) / SH_SEG;
          this._put(P, (j * row + i) * 3, cxm + Math.cos(ph) * ex * rr, floorY, Math.sin(ph) * ez * rr, s);
        }
        this._put(this._tmpC, 0, cxm, floorY + 0.03, 0, s);
        shd.cx[j] = this._tmpC[0]; shd.cy[j] = this._tmpC[1]; shd.cz[j] = this._tmpC[2];
        shd.ringV[j] = 0.5; shd.ringFold[j] = 0; shd.ringDrape[j] = 0; shd.ringAo[j] = 1; shd.ringFade[j] = alpha * SH_F[j];
      }
      shd.computeNormals();
    }
  }

  // Like _put, plus an extra offset given directly in camera-space metres (dx, dy, dz) (shin-aligned parts).
  _putDir(P, q, x, y, z, ex, ey, ez, s) {
    const F = this._f, U = this._u, L = this._l, O = this._o;
    const ox = (F.x * x + U.x * y + L.x * z + ex) * s, oy = (F.y * x + U.y * y + L.y * z + ey) * s, oz = (F.z * x + U.z * y + L.z * z + ez) * s;
    const px = O.x + ox, py = O.y + oy, k = oz * this.invF;
    P[q] = px - (px - this.pcx) * k;
    P[q + 1] = py - (py - this.pcy) * k;
    P[q + 2] = O.z + oz;
  }
}

function collapse(tube, x, y, z) {
  const P = tube.P;
  for (let i = 0; i < P.length; i += 3) { P[i] = x; P[i + 1] = y; P[i + 2] = z; }
  for (let j = 0; j < tube.rings; j++) { tube.ringFade[j] = 0; tube.cx[j] = x; tube.cy[j] = y; tube.cz[j] = z; }
  tube.N.fill(0);
}

// ---------------------------------------------------------------------------------------------------------------------
// Atlas painter. 512 x 512: upper (u around the shoe, v heel->toe) in the top half, sole below it, boot shaft, then a black
// patch for the floor shadow. Original designs, no brands, no logos.
const PALETTES = {
  white_sneakers: { upper: '#efede7', upper2: '#e6e3dc', stitch: '#cfcbc2', lace: '#f3f1ec', lining: '#d9d5cc', tab: '#c9b79a',
    sole: '#ebe8e0', soleEdge: '#d8d3c8', tread: '#bdb6a8', midLine: '#d3cec3', eyelet: '#d6d2c9' },
  bw_runners: { upper: '#1c1d21', upper2: '#2a2c31', stitch: '#3a3c42', lace: '#202125', lining: '#141518', tab: '#e9e7e2',
    sole: '#ecebe6', soleEdge: '#dcdad3', tread: '#16171a', midLine: '#cfccc4', eyelet: '#3b3d43', accent: '#f1efea' },
  tan_boots: { upper: '#a8743f', upper2: '#97663a', stitch: '#e0c79a', lace: '#5a3b22', lining: '#5c4128', tab: '#7d5530',
    sole: '#3a2c22', soleEdge: '#2b211a', tread: '#1d1713', midLine: '#6b4e33', eyelet: '#c9b08a', welt: '#4a3626' },
  black_chelsea: { upper: '#1a1a1c', upper2: '#232326', stitch: '#2e2e32', lace: '#1a1a1c', lining: '#121214', tab: '#2c2c30',
    sole: '#1e1e20', soleEdge: '#161618', tread: '#0f0f10', midLine: '#2a2a2d', eyelet: '#2a2a2d', welt: '#202022', gusset: '#121214' },
};

function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }

export function paintShoe(item) {
  const S = SHOE_ATLAS;
  const cv = document.createElement('canvas');
  cv.width = S; cv.height = S;
  const g = cv.getContext('2d');
  const pal = PALETTES[item.id] || PALETTES.white_sneakers;
  const style = item.shoe || 'sneaker';
  const R = rng(item.id.length * 977 + 13);
  // Coordinates: X = u * S (around), Y = v * S. Upper rows 0..256 (v = t / 2), sole 256..384, shaft 384..480.
  const UY = (t) => t * 0.5 * S, SY = (t) => (0.5 + t * 0.25) * S;
  const UX = (u) => u * S;

  // ---------- upper ----------
  g.fillStyle = pal.upper; g.fillRect(0, 0, S, S * 0.5);
  // gentle tonal variation so it is not flat CG colour
  for (let i = 0; i < 260; i++) {
    g.fillStyle = `rgba(${R() < 0.5 ? '0,0,0' : '255,255,255'},${0.012 + R() * 0.02})`;
    const x = R() * S, y = R() * S * 0.5, r = 4 + R() * 18;
    g.beginPath(); g.ellipse(x, y, r, r * (0.6 + R()), R() * 3, 0, Math.PI * 2); g.fill();
  }
  const dash = (x0, y0, x1, y1, col, w = 1.2, on = 3, off = 2.5) => {
    g.save(); g.strokeStyle = col; g.lineWidth = w; g.setLineDash([on, off]);
    g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke(); g.restore();
  };
  const line = (x0, y0, x1, y1, col, w = 1.5) => { g.strokeStyle = col; g.lineWidth = w; g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke(); };
  // Upper base meets the sole at u = 0.1 (lateral) and 0.9 (medial); stitch line just above it all round.
  for (const u of [0.125, 0.875]) dash(UX(u), UY(0.02), UX(u), UY(0.97), pal.stitch, 1.2);
  if (style === 'sneaker' || style === 'runner') {
    // Toe cap panel (t > 0.8) and its stitched seam.
    g.fillStyle = pal.upper2; g.fillRect(UX(0.1), UY(0.81), UX(0.8), UY(0.19));
    line(UX(0.1), UY(0.81), UX(0.9), UY(0.81), shadeHex(pal.upper, -0.12), 1.4);
    dash(UX(0.1), UY(0.825), UX(0.9), UY(0.825), pal.stitch);
    // Heel counter overlay (t < 0.2) with stitching.
    g.fillStyle = pal.upper2; g.fillRect(0, 0, S, UY(0.2));
    line(0, UY(0.2), S, UY(0.2), shadeHex(pal.upper, -0.1), 1.4);
    dash(0, UY(0.185), S, UY(0.185), pal.stitch);
    // Eyestay: lace panel along the top centre, with eyelets and crossing laces.
    const e0 = 0.36, e1 = 0.66;
    g.fillStyle = pal.upper2; g.fillRect(UX(0.4), UY(e0), UX(0.2), UY(e1 - e0));
    dash(UX(0.405), UY(e0), UX(0.405), UY(e1), pal.stitch); dash(UX(0.595), UY(e0), UX(0.595), UY(e1), pal.stitch);
    // tongue (behind the first lace), a touch darker
    g.fillStyle = shadeHex(pal.upper, -0.05); g.fillRect(UX(0.44), UY(0.3), UX(0.12), UY(0.08));
    const holes = 6;
    for (let h = 0; h < holes; h++) {
      const t = e0 + 0.02 + ((e1 - e0 - 0.04) * h) / (holes - 1);
      for (const u of [0.43, 0.57]) { g.fillStyle = pal.eyelet; g.beginPath(); g.arc(UX(u), UY(t), 3.2, 0, Math.PI * 2); g.fill(); g.fillStyle = shadeHex(pal.upper, -0.45); g.beginPath(); g.arc(UX(u), UY(t), 1.5, 0, Math.PI * 2); g.fill(); }
      if (h < holes - 1) {
        const t2 = e0 + 0.02 + ((e1 - e0 - 0.04) * (h + 1)) / (holes - 1);
        g.strokeStyle = pal.lace; g.lineWidth = 4.2; g.lineCap = 'round';
        g.beginPath(); g.moveTo(UX(0.43), UY(t)); g.lineTo(UX(0.57), UY(t2)); g.stroke();
        g.beginPath(); g.moveTo(UX(0.57), UY(t)); g.lineTo(UX(0.43), UY(t2)); g.stroke();
        g.strokeStyle = 'rgba(0,0,0,0.18)'; g.lineWidth = 1;
        g.beginPath(); g.moveTo(UX(0.43), UY(t) + 2.5); g.lineTo(UX(0.57), UY(t2) + 2.5); g.stroke();
      }
    }
    // Collar: padded rim around the opening, lining inside.
    g.fillStyle = pal.lining; g.fillRect(UX(0.4), UY(0.03), UX(0.2), UY(0.29));
    g.strokeStyle = shadeHex(pal.upper, 0.04); g.lineWidth = 5; g.strokeRect(UX(0.4), UY(0.03), UX(0.2), UY(0.29));
    // Heel tab at the back top.
    g.fillStyle = pal.tab; g.fillRect(UX(0.44), 0, UX(0.12), UY(0.03));
    if (style === 'runner') {
      // Knit texture lines and a plain curved side panel.
      g.strokeStyle = 'rgba(255,255,255,0.05)'; g.lineWidth = 1;
      for (let y = 0; y < S * 0.5; y += 3) { g.beginPath(); g.moveTo(0, y); g.lineTo(S, y + 1); g.stroke(); }
      for (const [u0, u1] of [[0.13, 0.36], [0.64, 0.87]]) {
        g.fillStyle = pal.accent;
        g.beginPath(); g.moveTo(UX(u0), UY(0.22)); g.quadraticCurveTo(UX((u0 + u1) / 2), UY(0.5), UX(u0), UY(0.74));
        g.lineTo(UX(u0), UY(0.66)); g.quadraticCurveTo(UX((u0 + u1) / 2 - 0.04), UY(0.48), UX(u0), UY(0.3)); g.closePath(); g.fill();
      }
    }
  } else {
    // Boots: whole-cut look with a toe cap seam, a back seam, and (lace-up) hooks; chelsea gets a clean vamp.
    line(UX(0.1), UY(0.78), UX(0.9), UY(0.78), shadeHex(pal.upper, -0.15), 1.3);
    dash(UX(0.1), UY(0.795), UX(0.9), UY(0.795), pal.stitch);
    // burnished toe and heel (darker leather where it is polished/worn)
    const burn = (y0, y1) => { const gr = g.createLinearGradient(0, UY(y0), 0, UY(y1)); gr.addColorStop(0, 'rgba(0,0,0,0)'); gr.addColorStop(1, 'rgba(0,0,0,0.16)'); g.fillStyle = gr; g.fillRect(UX(0.1), UY(y0), UX(0.8), UY(y1 - y0)); };
    burn(0.82, 1);
    const gr2 = g.createLinearGradient(0, UY(0.15), 0, 0); gr2.addColorStop(0, 'rgba(0,0,0,0)'); gr2.addColorStop(1, 'rgba(0,0,0,0.14)'); g.fillStyle = gr2; g.fillRect(0, 0, S, UY(0.15));
    if (style === 'boot') {
      const e0 = 0.3, e1 = 0.58;
      g.fillStyle = pal.upper2; g.fillRect(UX(0.41), UY(e0), UX(0.18), UY(e1 - e0));
      dash(UX(0.41), UY(e0), UX(0.41), UY(e1), pal.stitch); dash(UX(0.59), UY(e0), UX(0.59), UY(e1), pal.stitch);
      for (let h = 0; h < 5; h++) {
        const t = e0 + 0.02 + ((e1 - e0 - 0.04) * h) / 4;
        for (const u of [0.435, 0.565]) { g.fillStyle = pal.eyelet; g.beginPath(); g.arc(UX(u), UY(t), 3, 0, Math.PI * 2); g.fill(); }
        if (h < 4) {
          const t2 = e0 + 0.02 + ((e1 - e0 - 0.04) * (h + 1)) / 4;
          g.strokeStyle = pal.lace; g.lineWidth = 3.4; g.lineCap = 'round';
          g.beginPath(); g.moveTo(UX(0.435), UY(t)); g.lineTo(UX(0.565), UY(t2)); g.stroke();
          g.beginPath(); g.moveTo(UX(0.565), UY(t)); g.lineTo(UX(0.435), UY(t2)); g.stroke();
        }
      }
    }
    g.fillStyle = pal.lining; g.fillRect(UX(0.42), UY(0.04), UX(0.16), UY(0.27));
  }
  // Leather grain / canvas weave speckle (tiny, camera-scale).
  for (let i = 0; i < 2600; i++) {
    g.fillStyle = `rgba(${R() < 0.5 ? '0,0,0' : '255,255,255'},${0.02 + R() * 0.03})`;
    g.fillRect(R() * S, R() * S * 0.5, 1, 1);
  }

  // ---------- sole (rows 256..384): u around the sole contour, see the sole profile in _buildFoot ----------
  const sy0 = SY(0), sh = 0.25 * S;
  g.fillStyle = pal.sole; g.fillRect(0, sy0, S, sh);
  // u bands (lateral half; medial mirrored): 0..0.125 bottom, 0.125..0.19 rounded bottom edge, 0.19..0.31 side wall,
  // 0.31..0.375 top ledge.
  const band = (u0, u1, col) => { g.fillStyle = col; g.fillRect(UX(u0), sy0, UX(u1 - u0), sh); g.fillRect(UX(1 - u1), sy0, UX(u1 - u0), sh); };
  band(0, 0.16, pal.tread);                      // outsole bottom and its edge: the tread colour
  band(0.16, 0.2, pal.soleEdge);                 // tread edge lip
  band(0.2, 0.31, pal.sole);                     // midsole side wall
  band(0.255, 0.262, pal.midLine);               // moulded groove line along the side
  band(0.31, 0.38, shadeHex(pal.sole, 0.03));   // top ledge
  // Tread pattern on the bottom and a toothed edge (visible as the dark/light lip at the floor).
  g.fillStyle = shadeHex(pal.tread, style === 'sneaker' ? -0.12 : 0.18);
  for (let y = sy0; y < sy0 + sh; y += 6) { g.fillRect(UX(0.02), y, UX(0.12), 2); g.fillRect(UX(0.86), y, UX(0.12), 2); }
  for (let y = sy0; y < sy0 + sh; y += 5) { g.fillRect(UX(0.16), y, UX(0.012), 2.4); g.fillRect(UX(0.828), y, UX(0.012), 2.4); }
  if (style === 'boot' || style === 'chelsea') {
    // Welt: a stitched leather strip on top of the sole edge.
    band(0.28, 0.34, pal.welt);
    g.save(); g.strokeStyle = pal.stitch; g.lineWidth = 1.4; g.setLineDash([3, 2.5]);
    for (const u of [0.305, 0.695]) { g.beginPath(); g.moveTo(UX(u), sy0); g.lineTo(UX(u), sy0 + sh); g.stroke(); }
    g.restore();
    // heel block: the back 22% of the sole is a stacked heel with layer lines
    g.strokeStyle = 'rgba(255,255,255,0.06)'; g.lineWidth = 1;
    for (const u of [0.22, 0.25, 0.75, 0.78]) { g.beginPath(); g.moveTo(UX(u), sy0); g.lineTo(UX(u), SY(0.22)); g.stroke(); }
  }
  if (style === 'runner') {
    // Sculpted midsole: a soft shadow wave along the side wall.
    g.fillStyle = 'rgba(0,0,0,0.06)';
    for (let i = 0; i < 2; i++) {
      const u0 = i ? 0.69 : 0.2, u1 = i ? 0.8 : 0.31;
      g.beginPath(); g.moveTo(UX(u0), SY(0.1));
      for (let t = 0.1; t <= 0.9; t += 0.05) g.lineTo(UX(u0 + (u1 - u0) * (0.5 + 0.35 * Math.sin(t * 9))), SY(t));
      g.lineTo(UX(i ? u0 : u1), SY(0.9)); g.lineTo(UX(i ? u0 : u1), SY(0.1)); g.closePath(); g.fill();
    }
  }
  // ---------- shaft (rows 384..480): u 0 back, 0.25 lateral, 0.5 front, 0.75 medial; v up the shin ----------
  const hy0 = 0.75 * S, hh = 0.1875 * S;
  g.fillStyle = pal.upper; g.fillRect(0, hy0, S, hh);
  if (style === 'chelsea') {
    // Elastic gussets on both sides: V-shaped ribbed panels.
    for (const uc of [0.25, 0.75]) {
      g.fillStyle = pal.gusset;
      g.beginPath(); g.moveTo(UX(uc - 0.07), hy0 + hh); g.lineTo(UX(uc + 0.07), hy0 + hh); g.lineTo(UX(uc + 0.01), hy0 + hh * 0.15); g.lineTo(UX(uc - 0.01), hy0 + hh * 0.15); g.closePath(); g.fill();
      g.strokeStyle = 'rgba(255,255,255,0.07)'; g.lineWidth = 1;
      for (let x = -0.065; x <= 0.065; x += 0.008) { g.beginPath(); g.moveTo(UX(uc + x), hy0 + hh); g.lineTo(UX(uc + x * 0.15), hy0 + hh * 0.2); g.stroke(); }
      g.save(); g.strokeStyle = pal.stitch; g.setLineDash([3, 2.5]); g.lineWidth = 1.2;
      g.beginPath(); g.moveTo(UX(uc - 0.078), hy0 + hh); g.lineTo(UX(uc - 0.016), hy0 + hh * 0.12); g.lineTo(UX(uc + 0.016), hy0 + hh * 0.12); g.lineTo(UX(uc + 0.078), hy0 + hh); g.stroke();
      g.restore();
    }
    // pull tab at the back top
    g.fillStyle = pal.tab; g.fillRect(UX(0.97), hy0 + hh * 0.82, UX(0.03), hh * 0.18); g.fillRect(0, hy0 + hh * 0.82, UX(0.03), hh * 0.18);
  } else if (style === 'boot') {
    // Speed hooks up the front and a padded collar.
    for (let h = 0; h < 3; h++) {
      const y = hy0 + hh * (0.25 + h * 0.25);
      for (const u of [0.46, 0.54]) { g.fillStyle = pal.eyelet; g.beginPath(); g.arc(UX(u), y, 3, 0, Math.PI * 2); g.fill(); }
      g.strokeStyle = pal.lace; g.lineWidth = 3.2; g.beginPath(); g.moveTo(UX(0.46), y); g.lineTo(UX(0.54), y + hh * 0.25); g.stroke();
      g.beginPath(); g.moveTo(UX(0.54), y); g.lineTo(UX(0.46), y + hh * 0.25); g.stroke();
    }
    g.fillStyle = pal.upper2; g.fillRect(0, hy0 + hh * 0.86, S, hh * 0.14);
    dash(0, hy0 + hh * 0.85, S, hy0 + hh * 0.85, pal.stitch);
  }
  // back seam
  dash(UX(0.01), hy0, UX(0.01), hy0 + hh, pal.stitch); dash(UX(0.99), hy0, UX(0.99), hy0 + hh, pal.stitch);
  // ---------- shadow patch ----------
  g.fillStyle = '#000'; g.fillRect(0, 0.94 * S, 0.08 * S, 0.06 * S);
  return cv;
}

function shadeHex(hex, f) {
  const n = parseInt(hex.slice(1), 16);
  let r = (n >> 16) & 255, gg = (n >> 8) & 255, b = n & 255;
  if (f >= 0) { r += (255 - r) * f; gg += (255 - gg) * f; b += (255 - b) * f; } else { r *= 1 + f; gg *= 1 + f; b *= 1 + f; }
  return `rgb(${r | 0},${gg | 0},${b | 0})`;
}
