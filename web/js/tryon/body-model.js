// BodyModel: turns each pose + silhouette mask into a body the garments can be built on (joints, spine, widths, confidences).
// All positions in CAMERA pixels, unmirrored. Z = world z * pxPerM (-z toward camera). The mirror flip lives only in the renderer.
// Widths are stored in METRES and converted with pxPerM on use, so a person walking toward the camera keeps their shape.
//
// BlazePose landmark indices used here and in garments/ (left = the person's left): 0 nose, 7/8 ears, 11/12 shoulders, 13/14 elbows,
// 15/16 wrists, 17/18 little fingers, 19/20 index fingers, 23/24 hips, 25/26 knees, 27/28 ankles, 29/30 heels, 31/32 foot tips.

const NJ = 33;
// parent -> child chain, with prior length in metres. Children are predicted from a held direction when unreliable.
const CHAIN = [
  [11, 13, 0.30], [13, 15, 0.26], [12, 14, 0.30], [14, 16, 0.26],
  [11, 23, 0.50], [12, 24, 0.50],
  [23, 25, 0.44], [25, 27, 0.42], [24, 26, 0.44], [26, 28, 0.42],
];
const PX_BONES = [[11, 12], [23, 24], [11, 23], [12, 24], [11, 13], [13, 15], [12, 14], [14, 16], [23, 25], [25, 27], [24, 26], [26, 28]];

export function ellipseA(W, phi, k) {
  const c = Math.cos(phi), s = Math.sin(phi);
  return W / Math.sqrt(c * c + k * k * s * s);
}
export function ellipseW(A, phi, k) {
  const c = Math.cos(phi), s = Math.sin(phi);
  return A * Math.sqrt(c * c + k * k * s * s);
}

// Depth / width ratio prior along the torso: hips .75, waist .72, chest .65.
export function kAt(t) {
  if (t <= 0) return 0.75;
  if (t < 0.35) return 0.75 + (0.72 - 0.75) * (t / 0.35);
  if (t < 0.7) return 0.72 + (0.65 - 0.72) * ((t - 0.35) / 0.35);
  return 0.65;
}

export const T_SCAN = [-0.2, -0.1, 0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.88];
const TORSO_PRIOR = [0.185, 0.185, 0.18, 0.17, 0.16, 0.155, 0.155, 0.16, 0.168, 0.175, 0.18, 0.185];
const NT = T_SCAN.length;
export const ARM_R = [0.12, 0.3, 0.5, 0.7, 0.9];         // along upper arm
const ARM_PRIOR = [0.055, 0.052, 0.049, 0.046, 0.044];
export const FORE_R = [0.15, 0.5, 0.85];
const FORE_PRIOR = [0.044, 0.038, 0.030];
export const LEG_R = [0.08, 0.25, 0.42, 0.6, 0.8, 0.95, 1.08, 1.25, 1.42, 1.6, 1.8, 1.95]; // 0..1 thigh, 1..2 shin
const LEG_PRIOR = [0.092, 0.087, 0.08, 0.072, 0.064, 0.058, 0.056, 0.056, 0.052, 0.046, 0.04, 0.038];
const NL = LEG_R.length;
// Shoulder-top profile. Lateral fractions of the way from the shoulder centre to a shoulder landmark, and the prior height (metres) of
// the body's top surface above the shoulder line there. Shoulder landmarks are joint centres; the trapezius and the neck base sit well
// above them, so a shirt placed on the landmarks alone leaves skin showing above its shoulders.
export const SH_C = [0.45, 0.6, 0.75, 0.9];
const SH_PRIOR = [0.078, 0.066, 0.053, 0.040];
const NSH = SH_C.length;

function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
function smooth(a, b, x) { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); }
function wrapPi(a) { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; }

export class BodyModel {
  constructor() {
    this.X = new Float32Array(NJ); this.Y = new Float32Array(NJ); this.Z = new Float32Array(NJ);
    this.rel = new Float32Array(NJ); this.inFrame = new Uint8Array(NJ);
    this.rawX = new Float32Array(NJ); this.rawY = new Float32Array(NJ); this.rawV = new Float32Array(NJ);
    this.wx = new Float32Array(NJ); this.wy = new Float32Array(NJ); this.wz = new Float32Array(NJ);
    this.zSm = new Float32Array(NJ);
    this.boneLen = new Float32Array(CHAIN.length);
    this.dirX = new Float32Array(CHAIN.length); this.dirY = new Float32Array(CHAIN.length); this.dirZ = new Float32Array(CHAIN.length);
    this.torsoLearned = new Float32Array(TORSO_PRIOR);
    this.torsoFit = new Float32Array(TORSO_PRIOR);
    this.torsoA = new Float32Array(TORSO_PRIOR);
    this.torsoOffRaw = new Float32Array(NT);
    this.torsoOff = new Float32Array(NT);
    this.armLearned = new Float32Array(ARM_PRIOR);
    this.armFit = [new Float32Array(ARM_PRIOR), new Float32Array(ARM_PRIOR)];
    this.legLearned = new Float32Array(LEG_PRIOR);
    this.legFit = [new Float32Array(LEG_PRIOR), new Float32Array(LEG_PRIOR)];
    this.foreLearned = new Float32Array(FORE_PRIOR);
    // Shoulder-top profile: learned shared by both sides, fitted per side (metres).
    this.shTopLearned = new Float32Array(SH_PRIOR);
    this.shTopFit = [new Float32Array(SH_PRIOR), new Float32Array(SH_PRIOR)];
    this.mask = null;
    this.reset();
  }

  reset() {
    this.initialized = false;
    this.count = 0;
    this.pxPerM = 0;
    this.lastT = null;
    this.w = 1280; this.h = 720;
    this.present = 0;
    this.conf = { torso: 0, bottom: 0, legL: 0, legR: 0, head: 0 };
    this.timers = { bottom: 0, legL: 0, legR: 0 };
    this.yawS = 0; this.yawH = 0; this.facing = 0;
    this.personVisible = false;
    this.seq = -1;
    this.dt = 33;
    for (let i = 0; i < CHAIN.length; i++) {
      this.boneLen[i] = CHAIN[i][2];
      this.dirX[i] = 0; this.dirY[i] = 1; this.dirZ[i] = 0;
    }
    this.torsoLearned.set(TORSO_PRIOR); this.torsoFit.set(TORSO_PRIOR); this.torsoA.set(TORSO_PRIOR);
    this.torsoOff.fill(0); this.torsoOffRaw.fill(0);
    this.armLearned.set(ARM_PRIOR); this.armFit[0].set(ARM_PRIOR); this.armFit[1].set(ARM_PRIOR);
    this.legLearned.set(LEG_PRIOR); this.legFit[0].set(LEG_PRIOR); this.legFit[1].set(LEG_PRIOR);
    // spine basis, updated every frame
    this.Sx = 0; this.Sy = 0; this.Sz = 0; this.Hx = 0; this.Hy = 0; this.Hz = 0;
    this.sideSx = 1; this.sideSy = 0; this.sideSz = 0; this.sideHx = 1; this.sideHy = 0; this.sideHz = 0;
    this.hipVx = 0; this.hipVy = 0;
    this.shoulderHalf = 0.19;
    this.bendAmount = 0;
    this.kneeBend = [0, 0];
    this.armRaise = [0, 0];
    this.earAboveS = 0.17;   // m from the shoulder line up to the ears, learned with the arms down (see _updateBasis)
    // shoulder-top profile and neck half width (m)
    this.shTopLearned.set(SH_PRIOR); this.shTopFit[0].set(SH_PRIOR); this.shTopFit[1].set(SH_PRIOR);
    this.neckHalf = 0.056; this.neckLearned = 0.056;
  }

  update(b) {
    this.w = b.w; this.h = b.h; this.seq = b.seq; this.mask = b.mask;
    const dtMs = this.lastT == null ? 33 : clamp(b.t - this.lastT, 1, 250);
    this.dt = dtMs;
    this.lastT = b.t;
    if (!b.pose) { this._fadeOut(dtMs); return this; }
    this._readPose(b.pose, b.w, b.h);
    if (!this._nanCheck()) { this._fadeOut(dtMs); return this; }
    this._updateScale();
    this._updateJoints(dtMs);
    this._updateBasis(dtMs);
    this._updateConf(dtMs);
    if (this.pxPerM > 0 && this.mask) {
      this._scanTorso(dtMs);
      this._scanLimbs(dtMs);
      this._scanShoulders(dtMs);
    } else {
      this._relaxWidths(dtMs);
    }
    this._smoothTorso();
    this.initialized = true;
    this.count++;
    return this;
  }

  _fadeOut(dtMs) {
    const c = this.conf;
    const a = 1 - Math.exp(-dtMs / 220);
    c.torso += (0 - c.torso) * a; c.bottom += (0 - c.bottom) * a; c.legL += (0 - c.legL) * a; c.legR += (0 - c.legR) * a; c.head += (0 - c.head) * a;
    this.present = c.torso;
    this.personVisible = false;
  }

  _readPose(pose, w, h) {
    const lm = pose.lm, wd = pose.world;
    for (let i = 0; i < NJ; i++) {
      this.rawX[i] = lm[i * 5] * w;
      this.rawY[i] = lm[i * 5 + 1] * h;
      this.rawV[i] = lm[i * 5 + 3];
      this.wx[i] = wd[i * 3]; this.wy[i] = wd[i * 3 + 1]; this.wz[i] = wd[i * 3 + 2];
    }
  }

  _nanCheck() {
    for (let i = 11; i < 29; i++) {
      if (!Number.isFinite(this.rawX[i]) || !Number.isFinite(this.rawY[i]) || !Number.isFinite(this.wz[i])) return false;
    }
    return true;
  }

  _updateScale() {
    const X = this.rawX, Y = this.rawY, V = this.rawV, wx = this.wx, wy = this.wy;
    const ratios = this._ratios || (this._ratios = new Float32Array(PX_BONES.length));
    let n = 0;
    for (let i = 0; i < PX_BONES.length; i++) {
      const a = PX_BONES[i][0], b = PX_BONES[i][1];
      if (V[a] < 0.3 || V[b] < 0.3) continue;
      const d3 = Math.hypot(wx[a] - wx[b], wy[a] - wy[b]);
      if (d3 < 0.12) continue;
      ratios[n++] = Math.hypot(X[a] - X[b], Y[a] - Y[b]) / d3;
    }
    if (n >= 2) {
      // median, insertion sort on the small pre-allocated array
      for (let i = 1; i < n; i++) { const v = ratios[i]; let j = i - 1; while (j >= 0 && ratios[j] > v) { ratios[j + 1] = ratios[j]; j--; } ratios[j + 1] = v; }
      const m = n % 2 ? ratios[n >> 1] : 0.5 * (ratios[(n >> 1) - 1] + ratios[n >> 1]);
      if (this.pxPerM <= 0) this.pxPerM = m;
      else this.pxPerM += (m - this.pxPerM) * 0.25;
    } else if (this.pxPerM <= 0) {
      this.pxPerM = this.h / 2.2;
    }
    this.pxPerM = clamp(this.pxPerM, this.h / 8, this.h * 4);
  }

  _updateJoints(dtMs) {
    const w = this.w, h = this.h, s = this.pxPerM;
    const X = this.X, Y = this.Y, Z = this.Z, rel = this.rel, fr = this.inFrame;
    const zA = 1 - Math.exp(-dtMs / 60);
    for (let i = 0; i < NJ; i++) {
      X[i] = this.rawX[i]; Y[i] = this.rawY[i];
      const zt = this.wz[i] * s;
      this.zSm[i] = this.initialized ? this.zSm[i] + (zt - this.zSm[i]) * zA : zt;
      Z[i] = this.zSm[i];
      const f = X[i] > -0.01 * w && X[i] < 1.01 * w && Y[i] > -0.01 * h && Y[i] < 1.01 * h ? 1 : 0;
      fr[i] = f;
      rel[i] = f ? smooth(0.2, 0.5, this.rawV[i]) : 0;
    }
    // Chain: hold direction and length when a joint is unreliable, so nothing flails.
    for (let c = 0; c < CHAIN.length; c++) {
      const p = CHAIN[c][0], j = CHAIN[c][1];
      let dx = X[j] - X[p], dy = Y[j] - Y[p], dz = Z[j] - Z[p];
      const len = Math.hypot(dx, dy, dz);
      if (rel[j] > 0.6 && rel[p] > 0.6 && len > 1) {
        const a = this.count < 15 ? 0.5 : 0.2;
        this.dirX[c] += (dx / len - this.dirX[c]) * a;
        this.dirY[c] += (dy / len - this.dirY[c]) * a;
        this.dirZ[c] += (dz / len - this.dirZ[c]) * a;
        const n = Math.hypot(this.dirX[c], this.dirY[c], this.dirZ[c]) || 1;
        this.dirX[c] /= n; this.dirY[c] /= n; this.dirZ[c] /= n;
        const m = Math.hypot(this.wx[j] - this.wx[p], this.wy[j] - this.wy[p], this.wz[j] - this.wz[p]);
        this.boneLen[c] += (m - this.boneLen[c]) * (this.count < 30 ? 0.2 : 0.03);
      }
      const L = this.boneLen[c] * s;
      const px = X[p] + this.dirX[c] * L, py = Y[p] + this.dirY[c] * L, pz = Z[p] + this.dirZ[c] * L;
      const weight = fr[j] ? Math.max(rel[j], 0.55) : 0;
      if (weight < 1) {
        X[j] = px + (X[j] - px) * weight;
        Y[j] = py + (Y[j] - py) * weight;
        Z[j] = pz + (Z[j] - pz) * weight;
      }
      // Anti-flail: a bone cannot be longer than it really is.
      dx = X[j] - X[p]; dy = Y[j] - Y[p]; dz = Z[j] - Z[p];
      const l2 = Math.hypot(dx, dy, dz);
      const maxL = L * 1.3;
      if (l2 > maxL && l2 > 0) {
        const f = maxL / l2;
        X[j] = X[p] + dx * f; Y[j] = Y[p] + dy * f; Z[j] = Z[p] + dz * f;
      }
    }
  }

  _updateBasis(dtMs) {
    const X = this.X, Y = this.Y, Z = this.Z;
    const prevHx = this.Hx, prevHy = this.Hy;
    this.Sx = 0.5 * (X[11] + X[12]); this.Sy = 0.5 * (Y[11] + Y[12]); this.Sz = 0.5 * (Z[11] + Z[12]);
    this.Hx = 0.5 * (X[23] + X[24]); this.Hy = 0.5 * (Y[23] + Y[24]); this.Hz = 0.5 * (Z[23] + Z[24]);
    // With the arms raised the shoulder landmarks ride up toward the ears, and S (the top of every shirt) would follow them until a tee
    // reads as a turtleneck. Learn how far below the ears S sits with the arms down; with the arms raised (last frame's armRaise) pull S
    // part of the way back. The sleeves still start at the shoulder landmarks, so the shirt slopes up from the collar into them.
    {
      let ux = this.Sx - this.Hx, uy = this.Sy - this.Hy, uz = this.Sz - this.Hz;
      const ul = Math.hypot(ux, uy, uz) || 1; ux /= ul; uy /= ul; uz /= ul;
      const s = this.pxPerM || 1;
      const ex = 0.5 * (X[7] + X[8]), ey = 0.5 * (Y[7] + Y[8]), ez = 0.5 * (Z[7] + Z[8]);
      const gap = ((ex - this.Sx) * ux + (ey - this.Sy) * uy + (ez - this.Sz) * uz) / s;   // m, ears above S along the torso
      const raise = Math.max(this.armRaise[0], this.armRaise[1]);
      const headOk = Math.min(this.rel[7], this.rel[8]) > 0.5;
      if (raise < 0.2 && headOk && gap > 0.08 && gap < 0.3) this.earAboveS += (gap - this.earAboveS) * (this.initialized ? 0.05 : 1);
      // Only a quarter of the rise: real shoulders do lift a few cm with the arms, and so does the real shirt underneath. A full
      // correction would put the virtual collar below the real one.
      const drop = clamp(0.25 * (this.earAboveS - gap), 0, 0.03) * smooth(0.25, 0.65, raise) * s;
      if (drop > 0 && headOk) { this.Sx -= ux * drop; this.Sy -= uy * drop; this.Sz -= uz * drop; }
    }
    if (this.initialized) {
      const a = 1 - Math.exp(-dtMs / 80);
      this.hipVx += ((this.Hx - prevHx) / dtMs - this.hipVx) * a;
      this.hipVy += ((this.Hy - prevHy) / dtMs - this.hipVy) * a;
    }
    let sx = X[11] - X[12], sy = Y[11] - Y[12], sz = Z[11] - Z[12];
    let n = Math.hypot(sx, sy, sz) || 1;
    this.shoulderHalf += ((n / (2 * this.pxPerM)) - this.shoulderHalf) * (this.initialized ? 0.2 : 1);
    this.sideSx = sx / n; this.sideSy = sy / n; this.sideSz = sz / n;
    sx = X[23] - X[24]; sy = Y[23] - Y[24]; sz = Z[23] - Z[24];
    n = Math.hypot(sx, sy, sz) || 1;
    this.sideHx = sx / n; this.sideHy = sy / n; this.sideHz = sz / n;
    // Hips and shoulders cannot be twisted more than 90 degrees apart. If the tracker says so, one pair has its labels crossed:
    // trust the shoulders, otherwise the shirt's rings collapse through zero width at the waist.
    const crossed = this.sideHx * this.sideSx + this.sideHy * this.sideSy + this.sideHz * this.sideSz < 0;
    if (crossed) { this.sideHx = -this.sideHx; this.sideHy = -this.sideHy; this.sideHz = -this.sideHz; }
    // Yaw from world x/z of the pairs. atan2 works past 90 degrees, so the back of a garment shows when turned around.
    const yS = Math.atan2(this.wz[11] - this.wz[12], this.wx[11] - this.wx[12]);
    let yH = Math.atan2(this.wz[23] - this.wz[24], this.wx[23] - this.wx[24]);
    if (Math.abs(wrapPi(yH - yS)) > Math.PI / 2) yH = wrapPi(yH + Math.PI);
    const a = this.initialized ? 1 - Math.exp(-dtMs / 70) : 1;
    this.yawS += wrapPi(yS - this.yawS) * a;
    this.yawH += wrapPi(yH - this.yawH) * a;
    this.facing = this.yawS;
    // Bend and joint metrics for folds.
    const ux = this.Sx - this.Hx, uy = this.Sy - this.Hy, uz = this.Sz - this.Hz;
    const ul = Math.hypot(ux, uy, uz) || 1;
    this.bendAmount = clamp(1 - (-uy / ul), 0, 1);
    for (let k = 0; k < 2; k++) {
      const hp = 23 + k, kn = 25 + k, an = 27 + k;
      const a1x = X[hp] - X[kn], a1y = Y[hp] - Y[kn], a1z = Z[hp] - Z[kn], a2x = X[an] - X[kn], a2y = Y[an] - Y[kn], a2z = Z[an] - Z[kn];
      const d = (a1x * a2x + a1y * a2y + a1z * a2z) / ((Math.hypot(a1x, a1y, a1z) * Math.hypot(a2x, a2y, a2z)) || 1);
      this.kneeBend[k] = clamp((d + 1) * 0.8, 0, 1);
      const sh = 11 + k, el = 13 + k;
      const ax = X[el] - X[sh], ay = Y[el] - Y[sh], az = Z[el] - Z[sh];
      const al = Math.hypot(ax, ay, az) || 1;
      this.armRaise[k] = clamp(1 - (ax * -ux + ay * -uy + az * -uz) / (al * ul), 0, 1);
    }
  }

  _updateConf(dtMs) {
    const rel = this.rel, fr = this.inFrame, c = this.conf, tm = this.timers;
    const up = 1 - Math.exp(-dtMs / 110), down = 1 - Math.exp(-dtMs / 220);
    const approach = (cur, tgt) => cur + (tgt - cur) * (tgt > cur ? up : down);
    const torsoT = Math.max(rel[11], rel[12]) > 0.35 ? 1 : 0;
    c.torso = approach(c.torso, torsoT);
    const hipsOK = Math.max(rel[23], rel[24]) > 0.3;
    tm.bottom = hipsOK ? 0 : tm.bottom + dtMs;
    c.bottom = approach(c.bottom, tm.bottom > 160 ? 0 : 1);
    // Knee in frame but unseen for a while on BOTH legs means the leg guess is junk. One hidden leg (side-on, walking) keeps its held
    // pose and is hidden by the z-buffer anyway; a knee out of frame is simply cropped by the image edge.
    const lowL = fr[25] && rel[25] < 0.25, lowR = fr[26] && rel[26] < 0.25;
    tm.legL = lowL && lowR ? tm.legL + dtMs : 0;
    const legT = tm.legL > 700 ? 0 : 1;
    c.legL = approach(c.legL, legT);
    c.legR = c.legL;
    c.head = approach(c.head, Math.max(rel[7], rel[8], rel[0]) > 0.3 ? 1 : 0);
    this.present = c.torso;
    this.personVisible = c.torso > 0.5;
  }

  // Reads the mask with bilinear filtering. x, y in camera pixels. Returns 0..1.
  _maskAt(x, y) {
    const m = this.mask;
    const fx = (x * m.w) / this.w - 0.5, fy = (y * m.h) / this.h - 0.5;
    const ix = fx | 0, iy = fy | 0;
    if (fx < 0 || fy < 0 || ix >= m.w - 1 || iy >= m.h - 1) return 0;
    const ax = fx - ix, ay = fy - iy;
    const d = m.data, p = iy * m.w + ix;
    const top = d[p] + (d[p + 1] - d[p]) * ax;
    const bot = d[p + m.w] + (d[p + m.w + 1] - d[p + m.w]) * ax;
    return (top + (bot - top) * ay) / 255;
  }

  // Walks the mask along +/- (dx, dy). Results in this.sPos, this.sNeg (pixels), this.sPosEdge, this.sNegEdge, this.sInside.
  scan(cx, cy, dx, dy, maxDist) {
    const m = this.mask;
    this.sPos = 0; this.sNeg = 0; this.sPosEdge = false; this.sNegEdge = false;
    if (!m) { this.sInside = false; return; }
    const step = Math.max(1, (this.w / m.w) * 0.8);
    const v0 = this._maskAt(cx, cy);
    this.sInside = v0 >= 0.5;
    for (let dir = 0; dir < 2; dir++) {
      const sgn = dir === 0 ? 1 : -1;
      let d = 0, prev = v0, ext = maxDist, edge = false;
      if (v0 < 0.5) { ext = 0; }
      else {
        while (d < maxDist) {
          d += step;
          const x = cx + dx * d * sgn, y = cy + dy * d * sgn;
          if (x < 1 || y < 1 || x > this.w - 2 || y > this.h - 2) { edge = true; ext = d; break; }
          const v = this._maskAt(x, y);
          if (v < 0.5) { ext = d - step * ((0.5 - v) / Math.max(prev - v, 1e-3)); break; }
          prev = v;
        }
      }
      if (dir === 0) { this.sPos = ext; this.sPosEdge = edge; } else { this.sNeg = ext; this.sNegEdge = edge; }
    }
  }

  // Where does the scan line through (cx, cy) along (dx, dy) cross segment a-b? Returns signed distance or NaN.
  _crossSeg(cx, cy, dx, dy, a, b) {
    const X = this.X, Y = this.Y;
    const ex = X[b] - X[a], ey = Y[b] - Y[a];
    const den = dx * ey - dy * ex;
    if (Math.abs(den) < 1e-4) return NaN;
    const qx = X[a] - cx, qy = Y[a] - cy;
    const s = (qx * ey - qy * ex) / den;
    const r = (qx * dy - qy * dx) / den;
    if (r < -0.05 || r > 1.05) return NaN;
    return s;
  }

  _scanTorso(dtMs) {
    const s = this.pxPerM;
    let ux = this.Sx - this.Hx, uy = this.Sy - this.Hy;
    const ul = Math.hypot(ux, uy);
    const torsoLenPx = Math.hypot(ux, uy, this.Sz - this.Hz);
    const alpha = 1 - Math.exp(-dtMs / 90);
    const reliableSpine = ul > 0.45 * torsoLenPx && ul > 20;
    if (ul > 1) { ux /= ul; uy /= ul; }
    const dx = -uy, dy = ux;
    const armThick = 0.05 * s;
    for (let j = 0; j < NT; j++) {
      const t = T_SCAN[j];
      const cx = this.Hx + (this.Sx - this.Hx) * t, cy = this.Hy + (this.Sy - this.Hy) * t;
      const k = kAt(t);
      const tc = clamp(t, 0, 1);
      const phi = this.yawH + wrapPi(this.yawS - this.yawH) * tc;
      const learnedW = ellipseW(this.torsoLearned[j], phi, k) * s;
      let ok = reliableSpine && this.conf.torso > 0.5 && this.count >= 0;
      if (ok) {
        this.scan(cx, cy, dx, dy, learnedW * 3);
        if (!this.sInside || this.sPosEdge || this.sNegEdge) ok = false;
      }
      if (ok) {
        // Occlusion-aware: arms in the scan.
        let sPos = this.sPos, sNeg = this.sNeg;
        // Also the hands (wrist -> index finger): hands hanging beside the hips would otherwise be read as torso and make the hip
        // rings too wide.
        for (let a = 0; a < 6 && ok; a++) {
          const si = a === 0 ? 11 : a === 1 ? 13 : a === 2 ? 12 : a === 3 ? 14 : a === 4 ? 15 : 16;
          const ei = a === 0 ? 13 : a === 1 ? 15 : a === 2 ? 14 : a === 3 ? 16 : a === 4 ? 19 : 20;
          const c = this._crossSeg(cx, cy, dx, dy, si, ei);
          if (c !== c) continue; // NaN
          const ac = Math.abs(c);
          if (ac < 0.55 * learnedW) { ok = false; break; } // arm in front of or behind the torso
          if (c > 0 && c < sPos + armThick) sPos = Math.min(sPos, Math.max(c - armThick, 0.6 * learnedW));
          if (c < 0 && -c < sNeg + armThick) sNeg = Math.min(sNeg, Math.max(-c - armThick, 0.6 * learnedW));
        }
        if (ok) {
          const W = 0.5 * (sPos + sNeg);
          if (W < 0.5 * learnedW || W > 2.3 * learnedW) ok = false;
          else {
            const A = ellipseA(W / s, phi, k);
            const sinp = Math.abs(Math.sin(phi));
            if (this.conf.torso > 0.8) {
              // Side-on views depend on the k prior, so they teach more slowly than frontal ones.
              const rate = (this.count < 40 ? 0.15 : 0.03) * (1 - 0.7 * sinp);
              this.torsoLearned[j] += clamp(A - this.torsoLearned[j], -0.03, 0.03) * rate;
            }
            const w = 0.7 * (1 - 0.35 * sinp);
            const fit = this.torsoLearned[j] + (A - this.torsoLearned[j]) * w;
            this.torsoFit[j] += (fit - this.torsoFit[j]) * alpha;
            const off = clamp(0.5 * (sPos - sNeg) / s, -0.35 * W / s, 0.35 * W / s);
            this.torsoOffRaw[j] += (off - this.torsoOffRaw[j]) * alpha;
          }
        }
      }
      if (!ok) {
        this.torsoFit[j] += (this.torsoLearned[j] - this.torsoFit[j]) * alpha * 0.6;
        this.torsoOffRaw[j] += (0 - this.torsoOffRaw[j]) * alpha * 0.6;
      }
    }
    this.scanDirX = dx; this.scanDirY = dy;
  }

  _smoothTorso() {
    const f = this.torsoFit, o = this.torsoOffRaw;
    for (let j = 0; j < NT; j++) {
      const a = f[Math.max(0, j - 1)], b = f[j], c = f[Math.min(NT - 1, j + 1)];
      this.torsoA[j] = 0.25 * a + 0.5 * b + 0.25 * c;
      const a2 = o[Math.max(0, j - 1)], b2 = o[j], c2 = o[Math.min(NT - 1, j + 1)];
      this.torsoOff[j] = 0.25 * a2 + 0.5 * b2 + 0.25 * c2;
    }
  }

  _relaxWidths(dtMs) {
    const alpha = 1 - Math.exp(-dtMs / 200);
    for (let j = 0; j < NT; j++) this.torsoFit[j] += (this.torsoLearned[j] - this.torsoFit[j]) * alpha;
  }

  _limbObs(cx, cy, dirx, diry, learnedPx, maxRatio = 1.5) {
    // Returns observed radius in px or -1.
    const d = Math.hypot(dirx, diry);
    if (d < 1e-3) return -1;
    const px = -diry / d, py = dirx / d;
    this.scan(cx, cy, px, py, learnedPx * 3.5);
    if (!this.sInside) return -1;
    const pe = this.sPosEdge, ne = this.sNegEdge;
    let a, b;
    if (pe && ne) return -1;
    if (pe) a = b = this.sNeg;
    else if (ne) a = b = this.sPos;
    else { a = Math.min(this.sPos, this.sNeg); b = Math.max(this.sPos, this.sNeg); }
    if (a > maxRatio * learnedPx) return -1;      // inside a bigger blob: limb in front of the body
    if (a < 0.45 * learnedPx) return -1;           // joint is off-centre, do not trust
    return b < 1.35 * a ? 0.5 * (a + b) : a * 1.08;
  }

  _scanLimbs(dtMs) {
    const X = this.X, Y = this.Y, Z = this.Z, s = this.pxPerM;
    const alpha = 1 - Math.exp(-dtMs / 110);
    // Legs. Learned shape is shared by both legs.
    for (let k = 0; k < 2; k++) {
      const hip = 23 + k, kn = 25 + k, an = 27 + k;
      const fit = this.legFit[k];
      const ohip = 23 + 1 - k, okn = 25 + 1 - k, oan = 27 + 1 - k;
      for (let j = 0; j < NL; j++) {
        const r = LEG_R[j];
        const a = r <= 1 ? hip : kn, b = r <= 1 ? kn : an;
        const f = r <= 1 ? r : r - 1;
        const dx = X[b] - X[a], dy = Y[b] - Y[a], dz = Z[b] - Z[a];
        const len3 = Math.hypot(dx, dy, dz), len2 = Math.hypot(dx, dy);
        const cx = X[a] + dx * f, cy = Y[a] + dy * f;
        const learnedPx = this.legLearned[j] * s;
        let obs = -1;
        const seen = this.rel[a] > 0.5 && this.rel[b] > 0.5;
        if (seen && len2 > 0.55 * len3) {
          // Other leg crossing this ring?
          const o1 = r <= 1 ? ohip : okn, o2 = r <= 1 ? okn : oan;
          const dOther = distToSeg(cx, cy, X[o1], Y[o1], X[o2], Y[o2]);
          if (dOther > 1.0 * learnedPx) obs = this._limbObs(cx, cy, dx, dy, learnedPx, 1.85);
        }
        if (obs > 0) {
          const m = clamp(obs / s, this.legLearned[j] * 0.65, this.legLearned[j] * 1.4);
          this.legLearned[j] += (m - this.legLearned[j]) * (this.count < 40 ? 0.1 : 0.02);
          fit[j] += (this.legLearned[j] + (m - this.legLearned[j]) * 0.5 - fit[j]) * alpha;
        } else {
          fit[j] += (this.legLearned[j] - fit[j]) * alpha * 0.6;
        }
      }
      // Arms.
      const sh = 11 + k, el = 13 + k;
      const afit = this.armFit[k];
      const dx = X[el] - X[sh], dy = Y[el] - Y[sh], dz = Z[el] - Z[sh];
      const len3 = Math.hypot(dx, dy, dz), len2 = Math.hypot(dx, dy);
      for (let j = 0; j < ARM_R.length; j++) {
        const f = ARM_R[j];
        const cx = X[sh] + dx * f, cy = Y[sh] + dy * f;
        const learnedPx = this.armLearned[j] * s;
        let obs = -1;
        if (this.rel[sh] > 0.5 && this.rel[el] > 0.5 && len2 > 0.55 * len3) obs = this._limbObs(cx, cy, dx, dy, learnedPx);
        if (obs > 0) {
          const m = clamp(obs / s, this.armLearned[j] * 0.65, this.armLearned[j] * 1.35);
          this.armLearned[j] += (m - this.armLearned[j]) * (this.count < 40 ? 0.1 : 0.02);
          afit[j] += (this.armLearned[j] + (m - this.armLearned[j]) * 0.5 - afit[j]) * alpha;
        } else {
          afit[j] += (this.armLearned[j] - afit[j]) * alpha * 0.6;
        }
      }
    }
  }

  // ---- queries used by garments. No allocation: results go into caller's object. ----

  // Ring frame on the spine. t: 0 at hip line, 1 at shoulder line, extrapolates. o gets c{x,y,z}, side, up, front.
  spineAt(t, o) {
    o.x = this.Hx + (this.Sx - this.Hx) * t;
    o.y = this.Hy + (this.Sy - this.Hy) * t;
    o.z = this.Hz + (this.Sz - this.Hz) * t;
    const tc = t < 0 ? 0 : t > 1 ? 1 : t;
    let sx = this.sideHx + (this.sideSx - this.sideHx) * tc;
    let sy = this.sideHy + (this.sideSy - this.sideHy) * tc;
    let sz = this.sideHz + (this.sideSz - this.sideHz) * tc;
    let ux = this.Sx - this.Hx, uy = this.Sy - this.Hy, uz = this.Sz - this.Hz;
    let n = Math.hypot(ux, uy, uz) || 1;
    ux /= n; uy /= n; uz /= n;
    // front = side x up
    let fx = sy * uz - sz * uy, fy = sz * ux - sx * uz, fz = sx * uy - sy * ux;
    n = Math.hypot(fx, fy, fz) || 1;
    fx /= n; fy /= n; fz /= n;
    // side = up x front
    sx = uy * fz - uz * fy; sy = uz * fx - ux * fz; sz = ux * fy - uy * fx;
    o.sx = sx; o.sy = sy; o.sz = sz; o.ux = ux; o.uy = uy; o.uz = uz; o.fx = fx; o.fy = fy; o.fz = fz;
    return o;
  }

  torsoAAt(t) { return lerpTable(T_SCAN, this.torsoA, t); }
  torsoOffAt(t) { return lerpTable(T_SCAN, this.torsoOff, t); }
  legRadiusAt(k, r) { return lerpTable(LEG_R, this.legFit[k], r); }
  armRadiusAt(k, f) { return lerpTable(ARM_R, this.armFit[k], f); }

  // ---- shoulder tops and neck from the mask ----
  // Height (m) of the body's top surface above the shoulder line, side k (0 = person's left), lateral fraction c of the way from the
  // shoulder centre to that shoulder landmark. Clamped to the measured range SH_C; garments extrapolate toward the neck and the arm.
  shoulderTopAt(k, c) { return lerpTable(SH_C, this.shTopFit[k], c); }

  _scanShoulders(dtMs) {
    const s = this.pxPerM, X = this.X, Y = this.Y;
    let ux = this.Sx - this.Hx, uy = this.Sy - this.Hy;
    const ul = Math.hypot(ux, uy);
    const alpha = 1 - Math.exp(-dtMs / 120);
    const torsoLenPx = Math.hypot(ux, uy, this.Sz - this.Hz);
    const frontal = Math.abs(Math.cos(this.yawS));
    const usable = ul > 20 && ul > 0.45 * torsoLenPx && this.conf.torso > 0.6 && frontal > 0.5;
    if (ul > 1) { ux /= ul; uy /= ul; }
    const lrn = this.shTopLearned;
    const rate = (this.count < 40 ? 0.12 : 0.02) * frontal;
    for (let k = 0; k < 2; k++) {
      const sh = 11 + k, fit = this.shTopFit[k];
      const raise = this.armRaise[k];
      for (let j = 0; j < NSH; j++) {
        const c = SH_C[j];
        let obs = -1;
        // A raised arm fills the space above the outer shoulder: skip those scans.
        const armInWay = (c >= 0.7 && raise > 0.45) || (c >= 0.55 && raise > 0.8);
        if (usable && this.rel[sh] > 0.6 && !armInWay) {
          const px = this.Sx + (X[sh] - this.Sx) * c, py = this.Sy + (Y[sh] - this.Sy) * c;
          // scan() walks +/- the direction: sPos is along (ux, uy), i.e. up the spine.
          this.scan(px, py, ux, uy, 0.2 * s);
          if (this.sInside && !this.sPosEdge && this.sPos < 0.17 * s) obs = this.sPos / s;
        }
        if (obs > 0.008 && obs < 0.16) {
          const m = clamp(obs, lrn[j] * 0.55, lrn[j] * 1.6);
          lrn[j] += clamp(m - lrn[j], -0.02, 0.02) * rate * 0.5;
          fit[j] += (lrn[j] + (m - lrn[j]) * 0.8 - fit[j]) * alpha;
        } else {
          fit[j] += (lrn[j] - fit[j]) * alpha * 0.5;
        }
      }
      // Keep the profile falling from the neck toward the arm.
      for (let j = 1; j < NSH; j++) if (fit[j] > fit[j - 1]) fit[j] = fit[j - 1];
    }
    // Neck: width across, about halfway from the shoulder line to the ears.
    let nObs = -1;
    if (usable && this.conf.head > 0.5 && this.rel[11] > 0.6 && this.rel[12] > 0.6) {
      let hN = 0.09 * s;
      if (this.rel[7] > 0.5 && this.rel[8] > 0.5) {
        const ex = 0.5 * (X[7] + X[8]) - this.Sx, ey = 0.5 * (Y[7] + Y[8]) - this.Sy;
        const up = ex * ux + ey * uy;
        if (up > 0.08 * s && up < 0.32 * s) hN = 0.5 * up;
      }
      let dx = X[11] - X[12], dy = Y[11] - Y[12];
      const dl = Math.hypot(dx, dy) || 1; dx /= dl; dy /= dl;
      this.scan(this.Sx + ux * hN, this.Sy + uy * hN, dx, dy, 0.12 * s);
      if (this.sInside && !this.sPosEdge && !this.sNegEdge) {
        const half = 0.5 * (this.sPos + this.sNeg) / s;
        if (half > 0.035 && half < 0.085) nObs = half;
      }
    }
    if (nObs > 0) {
      this.neckLearned += clamp(nObs - this.neckLearned, -0.01, 0.01) * (this.count < 40 ? 0.12 : 0.02);
      this.neckHalf += (clamp(nObs, this.neckLearned * 0.85, this.neckLearned * 1.15) - this.neckHalf) * alpha * 0.5;
    } else this.neckHalf += (this.neckLearned - this.neckHalf) * alpha * 0.3;
    this.neckHalf = clamp(this.neckHalf, 0.042, 0.075);
  }
}

function lerpTable(xs, ys, x) {
  const n = xs.length;
  if (x <= xs[0]) return ys[0];
  if (x >= xs[n - 1]) return ys[n - 1];
  for (let i = 1; i < n; i++) {
    if (x <= xs[i]) { const f = (x - xs[i - 1]) / (xs[i] - xs[i - 1]); return ys[i - 1] + (ys[i] - ys[i - 1]) * f; }
  }
  return ys[n - 1];
}

function distToSeg(px, py, ax, ay, bx, by) {
  const ex = bx - ax, ey = by - ay;
  const l2 = ex * ex + ey * ey;
  let t = l2 > 0 ? ((px - ax) * ex + (py - ay) * ey) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return Math.hypot(px - (ax + ex * t), py - (ay + ey * t));
}
