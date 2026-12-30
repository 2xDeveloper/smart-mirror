// Motion: pure function of the frame index, computed once in order, then cached.
//
// Layers, bottom to top:
//   1. Blend of the character's idle and walk clips, retargeted through the canonical rig.
//   2. Programmatic root motion (a path, or a dwell with a turn). Stride length comes from the clip's own foot travel, and
//      phase advances so that root speed matches it. That is what stops the feet skating.
//   3. Foot locks and two-bone leg IK: a stance foot stays exactly where it was planted while the body moves over it.
//      Standing, a small stepping controller moves the feet when the body turns or drifts.
//   4. Additive body motion (squat, bend), shape-aware arm poses solved by IK, head looking toward the camera.
import * as THREE from 'three';
import { clamp, lerp, smooth, DEG, wander } from './util.js';

const X_AXIS = new THREE.Vector3(1, 0, 0);
const Y_AXIS = new THREE.Vector3(0, 1, 0);
const Z_AXIS = new THREE.Vector3(0, 0, 1);
const wrapPi = (a) => Math.atan2(Math.sin(a), Math.cos(a));

// ---- Root tracks -----------------------------------------------------------------------------------------------

function walkSamples(start, headingDeg, segs, ds) {
  let x = start[0], z = start[1], th = headingDeg * DEG;
  const pts = [];
  for (const seg of segs) {
    if (seg.line !== undefined) {
      const n = Math.max(1, Math.round(seg.line / ds));
      for (let i = 0; i < n; i++) {
        x += Math.sin(th) * ds; z += Math.cos(th) * ds;
        pts.push({ x, z, th, arc: false });
      }
    } else {
      const ang = seg.deg * DEG;
      const n = Math.max(1, Math.round((seg.r * Math.abs(ang)) / ds));
      const dth = ang / n;
      for (let i = 0; i < n; i++) {
        th += dth;
        x += Math.sin(th) * ds; z += Math.cos(th) * ds;
        pts.push({ x, z, th, arc: true });
      }
    }
  }
  return pts;
}

// script: list of {walk:{start?, heading?, segs, speed, arcSpeed, vStart, vEnd}} and {dwell:{dur, yawTo?}}.
export function buildRootTrack(script, frames, fps) {
  const dt = 1 / fps;
  const n = frames + 3;
  const x = new Float32Array(n), z = new Float32Array(n), yaw = new Float32Array(n), v = new Float32Array(n);
  let f = 0, cx = 0, cz = 0, cth = 0;
  const ACC = 0.95, ds = 0.01;
  for (const item of script) {
    if (f >= n) break;
    if (item.dwell) {
      const d = item.dwell;
      const m = Math.round(d.dur * fps);
      const th0 = cth;
      const th1 = d.yawTo !== undefined ? d.yawTo * DEG : th0;
      if (d.at) { cx = d.at[0]; cz = d.at[1]; }
      for (let i = 0; i < m && f < n; i++, f++) {
        const e = smooth(0, 1, (i + 1) / m);
        x[f] = cx; z[f] = cz; yaw[f] = th0 + (th1 - th0) * e; v[f] = 0;
      }
      cth = th1;
    } else if (item.walk) {
      const w = item.walk;
      const start = w.start || [cx, cz];
      const heading = w.heading !== undefined ? w.heading : cth / DEG;
      const pts = walkSamples(start, heading, w.segs, ds);
      const N = pts.length;
      const vmax = new Float32Array(N);
      for (let i = 0; i < N; i++) vmax[i] = pts[i].arc ? w.arcSpeed : w.speed;
      vmax[0] = Math.min(vmax[0], w.vStart ?? 0.02);
      vmax[N - 1] = Math.min(vmax[N - 1], w.vEnd ?? 0.02);
      for (let i = 1; i < N; i++) vmax[i] = Math.min(vmax[i], Math.sqrt(vmax[i - 1] ** 2 + 2 * ACC * ds));
      for (let i = N - 2; i >= 0; i--) vmax[i] = Math.min(vmax[i], Math.sqrt(vmax[i + 1] ** 2 + 2 * ACC * ds));
      // Smooth heading so the yaw rate has no steps where a line meets an arc.
      const k = 14;
      const thSm = new Float32Array(N);
      for (let i = 0; i < N; i++) {
        let s = 0, c = 0;
        for (let j = Math.max(0, i - k); j <= Math.min(N - 1, i + k); j++) { s += pts[j].th; c++; }
        thSm[i] = s / c;
      }
      let s = 0;
      while (s < N - 1 && f < n) {
        const i = Math.min(N - 1, Math.floor(s));
        x[f] = pts[i].x; z[f] = pts[i].z; yaw[f] = thSm[i]; v[f] = vmax[i];
        cx = pts[i].x; cz = pts[i].z; cth = thSm[i];
        s += (Math.max(vmax[i], 0.04) * dt) / ds;
        f++;
      }
    }
  }
  while (f < n) { x[f] = cx; z[f] = cz; yaw[f] = cth; v[f] = 0; f++; }
  return { x, z, yaw, v };
}

// ---- Clip binding ----------------------------------------------------------------------------------------------

class BoundClip {
  constructor(rig, clip) {
    this.clip = clip;
    this.map = rig.names.map((n) => clip.names.indexOf(n));
    this.ratio = rig.dim.legLen / clip.srcLegLen;
    this.tmpA = new Float32Array(4);
    this.buf = new Float32Array(rig.names.length * 4);
    this.hips = new THREE.Vector3();
  }

  // Samples at time t (looping) into this.buf (one quaternion per rig bone) and this.hips (metres, scaled to this rig).
  sample(t) {
    const c = this.clip;
    let u = (t / c.duration) % 1;
    if (u < 0) u += 1;
    const pos = u * c.n;
    const i0 = Math.floor(pos) % c.n, i1 = (i0 + 1) % c.n, a = pos - Math.floor(pos);
    const nb = c.names.length;
    for (let b = 0; b < this.map.length; b++) {
      const m = this.map[b];
      if (m < 0) {
        this.buf[b * 4] = 0; this.buf[b * 4 + 1] = 0; this.buf[b * 4 + 2] = 0; this.buf[b * 4 + 3] = 1;
        continue;
      }
      THREE.Quaternion.slerpFlat(this.buf, b * 4, c.q, (i0 * nb + m) * 4, c.q, (i1 * nb + m) * 4, a);
    }
    this.hips.set(
      lerp(c.hips[i0 * 3], c.hips[i1 * 3], a) * this.ratio,
      lerp(c.hips[i0 * 3 + 1], c.hips[i1 * 3 + 1], a) * this.ratio,
      lerp(c.hips[i0 * 3 + 2], c.hips[i1 * 3 + 2], a) * this.ratio,
    );
  }
}

// ---- Animator --------------------------------------------------------------------------------------------------

const qa = new THREE.Quaternion(), qb = new THREE.Quaternion(), qc = new THREE.Quaternion(), qd = new THREE.Quaternion();
const va = new THREE.Vector3(), vb = new THREE.Vector3(), vc = new THREE.Vector3(), vd = new THREE.Vector3(), ve = new THREE.Vector3();

function worldQuat(obj, out) { return out.setFromRotationMatrix(obj.matrixWorld); }

// Sets a bone's local rotation from a wanted world rotation. Its parent's matrixWorld must be current.
function setWorldQuat(bone, q) {
  qd.setFromRotationMatrix(bone.parent.matrixWorld).invert();
  bone.quaternion.copy(qd).multiply(q).normalize();
  bone.updateMatrixWorld(true);
}

// Rotation mapping two orthogonal-ish source axes onto two target axes.
function rotFromFrames(e1, e2, f1, f2, out) {
  const a1 = e1.clone().normalize();
  const a3 = a1.clone().cross(e2).normalize();
  const a2 = a3.clone().cross(a1);
  const b1 = f1.clone().normalize();
  const b3 = b1.clone().cross(f2).normalize();
  const b2 = b3.clone().cross(b1);
  const mA = new THREE.Matrix4().makeBasis(a1, a2, a3);
  const mB = new THREE.Matrix4().makeBasis(b1, b2, b3);
  mB.multiply(mA.transpose());
  return out.setFromRotationMatrix(mB);
}

// Two-bone IK in world space. Rotates upper and lower so the end reaches target, bending toward pole.
// swivel rotates the whole limb about the root-to-target axis first: used to share foot yaw up the leg.
function twoBoneIK(upper, lower, end, target, pole, swivel = 0) {
  const A = new THREE.Vector3().setFromMatrixPosition(upper.matrixWorld);
  const B = new THREE.Vector3().setFromMatrixPosition(lower.matrixWorld);
  const C = new THREE.Vector3().setFromMatrixPosition(end.matrixWorld);
  const a = A.distanceTo(B), b = B.distanceTo(C);
  const D = target.clone().sub(A);
  let d = D.length();
  const reach = a + b;
  d = clamp(d, Math.abs(a - b) + 1e-3, reach * 0.9995);
  D.normalize();
  const cosA = clamp((a * a + d * d - b * b) / (2 * a * d), -1, 1);
  const sinA = Math.sqrt(1 - cosA * cosA);
  const P = pole.clone().addScaledVector(D, -pole.dot(D));
  if (P.lengthSq() < 1e-8) P.set(0, 0, 1).addScaledVector(D, -D.z);
  P.normalize();
  const E = A.clone().addScaledVector(D, a * cosA).addScaledVector(P, a * sinA);
  const T = A.clone().addScaledVector(D, d);

  const qU = new THREE.Quaternion().setFromRotationMatrix(upper.matrixWorld);
  const qL = new THREE.Quaternion().setFromRotationMatrix(lower.matrixWorld);
  let B0 = B.clone(), C0 = C.clone();
  if (Math.abs(swivel) > 1e-4) {
    const qs = new THREE.Quaternion().setFromAxisAngle(D, swivel);
    B0 = A.clone().add(B.clone().sub(A).applyQuaternion(qs));
    C0 = A.clone().add(C.clone().sub(A).applyQuaternion(qs));
    qU.premultiply(qs); qL.premultiply(qs);
  }
  const u0 = B0.clone().sub(A).normalize();
  const u1 = E.clone().sub(A).normalize();
  const r1 = new THREE.Quaternion().setFromUnitVectors(u0, u1);
  setWorldQuat(upper, qU.clone().premultiply(r1));
  const v0 = C0.clone().sub(B0).normalize().applyQuaternion(r1);
  const v1 = T.clone().sub(E).normalize();
  const r2 = new THREE.Quaternion().setFromUnitVectors(v0, v1);
  setWorldQuat(lower, qL.clone().premultiply(r1).premultiply(r2));
}

export class Animator {
  constructor(rig, clips, fps) {
    this.rig = rig;
    this.plan = null;
    this.fps = fps;
    this.idle = new BoundClip(rig, clips.idle);
    this.walk = new BoundClip(rig, clips.walk);
    const b = rig.bones;
    this.spine = ['Spine', 'Spine1', 'Spine2'].map((n) => b.get(n));
    this.neck = b.get('Neck');
    this.head = b.get('Head');
    const foot = (name, side) => ({
      name, side,
      upLeg: b.get(name + 'UpLeg'), leg: b.get(name + 'Leg'), foot: b.get(name + 'Foot'),
      locked: false, pos: new THREE.Vector3(), yaw: 0, rel: 0, relFrom: new THREE.Vector3(), relYaw: 0, swing: null, slip: 0,
    });
    this.feet = { L: foot('Left', 1), R: foot('Right', -1) };
    const arm = (name, side) => ({
      name, side, shoulder: b.get(name + 'Shoulder'), upper: b.get(name + 'Arm'), lower: b.get(name + 'ForeArm'), hand: b.get(name + 'Hand'),
    });
    this.arms = { L: arm('Left', 1), R: arm('Right', -1) };
    this.nb = rig.names.length;
    this.phase = 0;
    this.stepCooldown = 0;
    this.prevYaw = null;
    this.yawRate = 0;
    this.computeRestCorrections();
    this.computeGaitTables();
    // Pose cache layout: per frame, nb quaternions, hips position, root position, root quaternion.
    this.stride0 = this.nb * 4 + 3 + 3 + 4;
    this.debug = { slipMax: 0, slipSum: 0, slipN: 0, w: [], speed: [], rootX: [], rootZ: [], ankleL: [], ankleR: [], lockedL: [], lockedR: [] };
  }

  // Bind poses differ: Michelle's legs are splayed, the ReadyPlayerMe avatar is in an A-pose. When a clip comes from another
  // character, align this rig's rest limb directions to the source's, so clips and arm poses mean the same thing on every
  // body. Rotation only; bone lengths stay this character's own. Fingers ride along with the hand; feet stay flat as bound.
  computeRestCorrections() {
    const rig = this.rig;
    const src = this.walk.clip.source === rig.asset.name ? null : this.walk.clip.sourceInfo;
    this.tc = rig.names.map(() => null);
    if (!src) return;
    const set = (n, childName) => {
      if (!rig.bones.has(n) || !rig.bones.has(childName) || !src[n] || !src[childName]) return;
      const child = rig.bones.get(childName);
      const dirT = child.position.clone().normalize();
      const dirS = src[childName].p.clone().sub(src[n].p).normalize();
      this.tc[rig.indexOf.get(n)] = new THREE.Quaternion().setFromUnitVectors(dirT, dirS);
    };
    for (const s of ['Left', 'Right']) {
      set(s + 'UpLeg', s + 'Leg');
      set(s + 'Leg', s + 'Foot');
      set(s + 'Shoulder', s + 'Arm');
      set(s + 'Arm', s + 'ForeArm');
      set(s + 'ForeArm', s + 'Hand');
      set(s + 'Hand', s + 'HandMiddle1');
      const tcHand = this.tc[rig.indexOf.get(s + 'Hand')];
      if (tcHand) {
        rig.names.forEach((n, i) => { if (n.startsWith(s + 'Hand') && n !== s + 'Hand') this.tc[i] = tcHand; });
      }
    }
  }

  // Writes a retargeted rotation into a bone, honouring the leg corrections: local = Tc(parent)^-1 * q * Tc(bone).
  setBoneFromClip(i, q) {
    const rig = this.rig;
    const bone = rig.boneList[i];
    const tcB = this.tc[i];
    const parentName = rig.asset.info[rig.names[i]].parent;
    const tcP = parentName ? this.tc[rig.indexOf.get(parentName)] : null;
    bone.quaternion.copy(q);
    if (tcB) bone.quaternion.multiply(tcB);
    if (tcP) { qd.copy(tcP).invert(); bone.quaternion.premultiply(qd); }
  }

  applyClipPose(bound) {
    const q = qa;
    for (let i = 0; i < this.nb; i++) {
      q.fromArray(bound.buf, i * 4);
      this.setBoneFromClip(i, q);
    }
  }

  computeGaitTables() {
    const rig = this.rig;
    rig.reset();
    const M = 128;
    const ankle = { L: [], R: [] };
    const fl = this.feet.L.foot, fr = this.feet.R.foot;
    const cyc = this.walk.clip.duration;
    let minY = Infinity;
    for (let i = 0; i < M; i++) {
      this.walk.sample((i / M) * cyc);
      this.applyClipPose(this.walk);
      rig.hips.position.copy(rig.hipsRest).add(this.walk.hips);
      rig.update();
      const l = new THREE.Vector3().setFromMatrixPosition(fl.matrixWorld);
      const r = new THREE.Vector3().setFromMatrixPosition(fr.matrixWorld);
      ankle.L.push(l); ankle.R.push(r);
      minY = Math.min(minY, l.y, r.y);
    }
    const restY = rig.dim.ankleRestY;
    this.walkAdj = restY - minY;

    const scale = rig.dim.legLen / 0.9;
    const contact = { L: new Array(M), R: new Array(M) };
    let sumSpeed = 0, nSpeed = 0;
    for (const k of ['L', 'R']) {
      const a = ankle[k];
      const low = 0.032 * scale;
      for (let i = 0; i < M; i++) {
        const dz = a[(i + 1) % M].z - a[(i - 1 + M) % M].z;
        contact[k][i] = a[i].y - minY < low && dz < 0;
      }
      for (let i = 0; i < M; i++) {
        if (contact[k][i]) {
          const dz = a[(i + 1) % M].z - a[i].z;
          sumSpeed += -dz * M;
          nSpeed++;
        }
      }
    }
    const stride = nSpeed > 0 ? sumSpeed / nSpeed : 1.2;
    // The clip's own ankle height over the gait cycle. Slowing down blends toward idle, which would flatten the step and drag
    // the swing foot along the floor, so clearance is taken from here instead of from the blended pose.
    const lift = { L: ankle.L.map((p) => p.y - minY), R: ankle.R.map((p) => p.y - minY) };

    // Idle: hips height that puts the feet on the floor, mean hips offset, and the stance the stepper returns to.
    let idleLow = 0;
    const idleN = 40;
    this.idleMeanHips = new THREE.Vector3();
    const stance = { L: new THREE.Vector3(), R: new THREE.Vector3() };
    for (let i = 0; i < idleN; i++) {
      this.idle.sample((i / idleN) * this.idle.clip.duration);
      this.applyClipPose(this.idle);
      this.idleMeanHips.add(this.idle.hips);
      rig.hips.position.copy(rig.hipsRest).add(this.idle.hips);
      rig.update();
      idleLow += Math.min(fl.matrixWorld.elements[13], fr.matrixWorld.elements[13]);
      stance.L.add(vb.setFromMatrixPosition(fl.matrixWorld));
      stance.R.add(vb.setFromMatrixPosition(fr.matrixWorld));
    }
    this.idleMeanHips.divideScalar(idleN);
    stance.L.divideScalar(idleN); stance.R.divideScalar(idleN);
    // The clips stand very wide. People at a mirror stand about hip width: keep the ankles near the hip joints.
    const halfWidth = rig.dim.hipJointX * 1.28;
    for (const k of ['L', 'R']) stance[k].x = Math.sign(stance[k].x) * Math.min(Math.abs(stance[k].x), halfWidth);
    this.idleStance = stance;
    this.idleAdj = restY - idleLow / idleN;

    // Mean idle pose, used to scale idle motion down for the near-still clip.
    this.idleMean = new Float32Array(this.nb * 4);
    const acc = new Array(this.nb * 4).fill(0);
    for (let i = 0; i < idleN; i++) {
      this.idle.sample((i / idleN) * this.idle.clip.duration);
      for (let k = 0; k < this.nb; k++) {
        const s = Math.sign(this.idle.buf[k * 4 + 3] || 1);
        for (let c = 0; c < 4; c++) acc[k * 4 + c] += this.idle.buf[k * 4 + c] * s;
      }
    }
    for (let k = 0; k < this.nb; k++) {
      const len = Math.hypot(acc[k * 4], acc[k * 4 + 1], acc[k * 4 + 2], acc[k * 4 + 3]) || 1;
      for (let c = 0; c < 4; c++) this.idleMean[k * 4 + c] = acc[k * 4 + c] / len;
    }
    rig.reset();
    const rate0 = 1 / cyc;
    this.gait = { M, contact, lift, stride, rate0, natural: stride * rate0, minY, restY, duty: { L: contact.L.filter(Boolean).length / M, R: contact.R.filter(Boolean).length / M } };
  }

  contactAt(k, phase) {
    const M = this.gait.M;
    return this.gait.contact[k][Math.floor(((phase % 1) + 1) % 1 * M) % M];
  }

  liftAt(k, phase) {
    const M = this.gait.M;
    const u = (((phase % 1) + 1) % 1) * M;
    const i0 = Math.floor(u) % M, i1 = (i0 + 1) % M;
    return lerp(this.gait.lift[k][i0], this.gait.lift[k][i1], u - Math.floor(u));
  }

  // Runs the whole clip once, in order. All later rendering reads from the cache.
  prepass(plan) {
    this.plan = plan;
    this.frames = plan.frames;
    this.cache = new Float32Array((this.frames + 2) * this.stride0);
    const n = this.frames + 2;
    for (let f = 0; f < n; f++) {
      this.stepFrame(f);
      this.saveCache(f);
    }
  }

  saveCache(f) {
    const rig = this.rig, c = this.cache;
    let o = f * this.stride0;
    for (let i = 0; i < this.nb; i++) {
      rig.boneList[i].quaternion.toArray(c, o);
      o += 4;
    }
    rig.hips.position.toArray(c, o); o += 3;
    rig.root.position.toArray(c, o); o += 3;
    rig.root.quaternion.toArray(c, o);
  }

  // Applies the pose at fractional frame ff. Pure read of the cache.
  applyCached(ff) {
    const rig = this.rig, c = this.cache, s = this.stride0;
    const fl = clamp(ff, 0, this.frames);
    const f0 = Math.floor(fl), f1 = Math.min(this.frames + 1, f0 + 1), a = fl - f0;
    const o0 = f0 * s, o1 = f1 * s;
    const tmp = this._tmp4 || (this._tmp4 = new Float32Array(4));
    for (let i = 0; i < this.nb; i++) {
      THREE.Quaternion.slerpFlat(tmp, 0, c, o0 + i * 4, c, o1 + i * 4, a);
      rig.boneList[i].quaternion.fromArray(tmp);
    }
    let p0 = o0 + this.nb * 4, p1 = o1 + this.nb * 4;
    rig.hips.position.set(lerp(c[p0], c[p1], a), lerp(c[p0 + 1], c[p1 + 1], a), lerp(c[p0 + 2], c[p1 + 2], a));
    p0 += 3; p1 += 3;
    rig.root.position.set(lerp(c[p0], c[p1], a), lerp(c[p0 + 1], c[p1 + 1], a), lerp(c[p0 + 2], c[p1 + 2], a));
    p0 += 3; p1 += 3;
    THREE.Quaternion.slerpFlat(tmp, 0, c, p0, c, p1, a);
    rig.root.quaternion.fromArray(tmp);
    rig.update();
  }

  stepFrame(f) {
    this.frameIndex = f;
    const dt = 1 / this.fps;
    const t = f * dt;
    const rig = this.rig, plan = this.plan, g = this.gait;
    const tr = plan.track;
    const x = tr.x[f], z = tr.z[f], yaw = tr.yaw[f], v = tr.v[f];
    const fNext = Math.min(tr.yaw.length - 1, f + 1), fPrev = Math.max(0, f - 1);
    const yawRate = (tr.yaw[fNext] - tr.yaw[fPrev]) / ((fNext - fPrev) * dt);
    this.yawRate = yawRate;

    // Gait from speed: slower walking uses shorter steps and a slower cadence.
    const v0 = g.natural;
    let rate = g.rate0 * lerp(0.72, 1.0, clamp(v / v0, 0, 1));
    rate = Math.max(rate, v / g.stride);
    const w = clamp(v / (g.stride * rate), 0, 1);
    this.phase += rate * dt * (v > 0.01 ? 1 : 0);
    const walking = w > 0.03;

    // 1. Base pose
    const idleAmp = plan.idleAmp ?? 1;
    this.idle.sample(t * (plan.idleSpeed ?? 1));
    if (idleAmp < 1) {
      for (let i = 0; i < this.nb; i++) THREE.Quaternion.slerpFlat(this.idle.buf, i * 4, this.idleMean, i * 4, this.idle.buf, i * 4, idleAmp);
    }
    this.walk.sample(this.phase * this.walk.clip.duration);
    const bufA = this.idle.buf, bufB = this.walk.buf;
    const out = this._blend || (this._blend = new Float32Array(this.nb * 4));
    for (let i = 0; i < this.nb; i++) THREE.Quaternion.slerpFlat(out, i * 4, bufA, i * 4, bufB, i * 4, w);
    for (let i = 0; i < this.nb; i++) {
      qa.fromArray(out, i * 4);
      this.setBoneFromClip(i, qa);
    }
    const hipsOff = va.copy(this.idle.hips);
    if (idleAmp < 1) hipsOff.sub(this.idleMeanHips).multiplyScalar(idleAmp).add(this.idleMeanHips);
    hipsOff.lerp(this.walk.hips, w);
    hipsOff.y += lerp(this.idleAdj, this.walkAdj, w);
    rig.hips.position.copy(rig.hipsRest).add(hipsOff);

    // 2. Root, with a little lean into turns.
    rig.root.position.set(x, 0, z);
    const lean = -clamp((v * yawRate) / 9.81, -0.2, 0.2) * 0.75;
    rig.root.quaternion.setFromAxisAngle(Y_AXIS, yaw).multiply(qa.setFromAxisAngle(Z_AXIS, lean));

    // 3. Additive body
    const body = plan.body ? plan.body(t, this) : null;
    if (body) {
      rig.hips.position.y -= body.drop || 0;
      rig.hips.position.z -= body.back || 0;
      rig.hips.position.x += body.side || 0;
      if (body.pelvis) rig.hips.quaternion.premultiply(qa.setFromAxisAngle(X_AXIS, body.pelvis));
      if (body.spine) {
        qb.setFromAxisAngle(X_AXIS, body.spine / 3);
        for (const s of this.spine) s.quaternion.premultiply(qb);
      }
      if (body.neck) {
        qb.setFromAxisAngle(X_AXIS, body.neck / 2);
        this.neck.quaternion.premultiply(qb);
        this.head.quaternion.premultiply(qb);
      }
    }
    // Turning: chest and head lead the hips.
    const twist = clamp(yawRate * 0.14, -18 * DEG, 18 * DEG);
    if (Math.abs(twist) > 1e-4) {
      qb.setFromAxisAngle(Y_AXIS, twist * 0.2);
      for (const s of this.spine) s.quaternion.premultiply(qb);
      qb.setFromAxisAngle(Y_AXIS, twist * 0.2);
      this.neck.quaternion.premultiply(qb);
    }
    if (plan.sway) {
      rig.hips.position.x += plan.sway * wander(t * 0.8, 1.3);
      rig.hips.position.z += plan.sway * 0.6 * wander(t * 0.6, 4.1);
    }

    // 4. Feet
    this.applyFeet(t, dt, w, walking, yaw, yawRate);

    // 5. Arms and head
    this.applyArms(t);
    this.applyHeadLook(t, yaw);

    rig.update();
    // Diagnostics: how far a locked ankle really is from its lock, in metres.
    for (const k of ['L', 'R']) {
      const ft = this.feet[k];
      vb.setFromMatrixPosition(ft.foot.matrixWorld);
      if (ft.locked && !ft.swing) {
        const slip = Math.hypot(vb.x - ft.pos.x, vb.z - ft.pos.z);
        this.debug.slipMax = Math.max(this.debug.slipMax, slip);
        this.debug.slipSum += slip; this.debug.slipN++;
      }
      this.debug['ankle' + k].push(+vb.x.toFixed(4), +vb.y.toFixed(4), +vb.z.toFixed(4));
      this.debug['locked' + k].push(ft.locked && !ft.swing ? 1 : 0);
    }
    this.debug.w.push(+w.toFixed(3));
    this.debug.speed.push(+v.toFixed(3));
    this.debug.rootX.push(+x.toFixed(4));
    this.debug.rootZ.push(+z.toFixed(4));
  }

  applyFeet(t, dt, w, walking, yaw, yawRate) {
    const rig = this.rig;
    rig.update();
    const restY = rig.dim.ankleRestY;
    const swayHips = walking ? null : this.updateStepper(dt, yaw, yawRate, restY);
    if (swayHips) {
      rig.hips.position.x += swayHips.x;
      rig.hips.position.y -= swayHips.y;
      rig.update();
    }
    const forward = va.set(Math.sin(yaw), 0, Math.cos(yaw)).clone();
    for (const k of ['L', 'R']) {
      const ft = this.feet[k];
      const fk = new THREE.Vector3().setFromMatrixPosition(ft.foot.matrixWorld);
      const target = new THREE.Vector3();
      let yawDelta = 0, pitch = 0, useIK = false;
      if (walking) {
        ft.swing = null;
        const contact = this.contactAt(k, this.phase);
        if (contact) {
          if (!ft.locked) { ft.locked = true; ft.pos.copy(fk); ft.yaw = yaw; ft.rel = 0; }
          target.set(ft.pos.x, 0, ft.pos.z);
          yawDelta = wrapPi(ft.yaw - yaw);
          useIK = true;
        } else {
          if (ft.locked) {
            ft.locked = false; ft.rel = 1; ft.relFrom.copy(ft.pos); ft.relYaw = wrapPi(ft.yaw - yaw);
          }
          if (ft.rel > 0) {
            const e = smooth(0, 1, ft.rel);
            target.copy(fk).lerp(ft.relFrom, e);
            yawDelta = ft.relYaw * e;
            ft.rel = Math.max(0, ft.rel - dt / 0.16);
            useIK = true;
          } else {
            target.copy(fk);
          }
        }
        // Foot height: never through the floor, stance feet settle to it, and a swinging foot keeps its clearance when the
        // walk slows down. Only a near-stop (very low w) may shuffle.
        target.y = lerp(restY, Math.max(restY, fk.y), clamp(w * 1.5, 0, 1));
        if (!contact) {
          const clearance = this.liftAt(k, this.phase) * clamp(w * 2.2, 0, 1) * lerp(0.6, 1, w);
          target.y = Math.max(target.y, restY + clearance);
        }
        if (target.y !== fk.y) useIK = true;
      } else {
        // Standing or turning: the stepper owns the feet.
        ft.rel = 0;
        if (ft.swing) {
          const s = ft.swing;
          const e = smooth(0, 1, s.s);
          target.copy(s.from).lerp(s.to, e);
          target.y = restY + s.h * Math.sin(Math.PI * s.s);
          yawDelta = wrapPi(lerp(s.yawFrom, s.yawTo, e) - yaw);
          pitch = 14 * DEG * Math.sin(Math.PI * s.s);
          ft.yaw = lerp(s.yawFrom, s.yawTo, e);
          ft.pos.copy(target);
        } else {
          if (!ft.locked) {
            // First frame standing goes straight to the natural stance; arriving from a walk keeps the foot where it is.
            ft.pos.copy(this.frameIndex === 0 ? this.idealFoot(ft, yaw, rig.root.position, restY) : fk);
            ft.locked = true;
            ft.yaw = yaw;
          }
          target.set(ft.pos.x, restY, ft.pos.z);
          yawDelta = wrapPi(ft.yaw - yaw);
        }
        useIK = true;
      }
      if (!useIK) continue;
      const qFoot = new THREE.Quaternion().setFromRotationMatrix(ft.foot.matrixWorld);
      const pole = forward.clone();
      if (Math.abs(yawDelta) > 1e-4) pole.applyAxisAngle(Y_AXIS, yawDelta * 0.5);
      pole.x += Math.cos(yaw) * ft.side * 0.12;
      pole.z -= Math.sin(yaw) * ft.side * 0.12;
      pole.multiplyScalar(0.3);
      twoBoneIK(ft.upLeg, ft.leg, ft.foot, target, pole, -yawDelta * 0.5);
      // Final foot rotation: FK rotation plus the locked yaw (and a toe-down pitch mid-step).
      qFoot.premultiply(qa.setFromAxisAngle(Y_AXIS, yawDelta));
      if (pitch !== 0) {
        vb.set(Math.cos(ft.yaw), 0, -Math.sin(ft.yaw));
        qFoot.premultiply(qa.setFromAxisAngle(vb, pitch));
      }
      setWorldQuat(ft.foot, qFoot);
    }
  }

  // Where a standing foot wants to be: its mean idle stance, carried by the root. Not read from the current pose, because a
  // squat or a bend moves the FK ankle a long way and that must not look like the body walked away.
  idealFoot(ft, yawNow, rootP, restY) {
    const m = this.idleStance[ft === this.feet.L ? 'L' : 'R'];
    const wide = this.plan.stanceWide ?? 1;
    const c2 = Math.cos(yawNow), s2 = Math.sin(yawNow);
    const x = m.x * wide;
    return new THREE.Vector3(rootP.x + c2 * x + s2 * m.z, restY, rootP.z - s2 * x + c2 * m.z);
  }

  // Standing feet controller: when the body has turned or moved away from a foot, step it to a new spot.
  updateStepper(dt, yaw, yawRate, restY) {
    const rig = this.rig;
    const L = this.feet.L, R = this.feet.R;
    const rootP = rig.root.position;
    const ideal = (ft, yawNow) => this.idealFoot(ft, yawNow, rootP, restY);
    this.stepCooldown = Math.max(0, this.stepCooldown - dt);
    let sway = null;
    for (const ft of [L, R]) {
      if (ft.swing) {
        ft.swing.s += dt / ft.swing.dur;
        if (ft.swing.s >= 1) {
          ft.pos.copy(ft.swing.to);
          ft.yaw = ft.swing.yawTo;
          ft.swing = null;
          ft.locked = true;
          this.stepCooldown = 0.02;
        } else {
          sway = { x: -ft.side * 0.026 * Math.sin(Math.PI * ft.swing.s), y: 0.006 * Math.sin(Math.PI * ft.swing.s) };
        }
      }
    }
    if (!L.swing && !R.swing && this.stepCooldown <= 0 && L.locked && R.locked) {
      const turning = Math.abs(yawRate) > 8 * DEG;
      const errOf = (ft) => {
        const yawErr = Math.abs(wrapPi(ft.yaw - yaw));
        const posErr = ideal(ft, yaw).distanceTo(vb.copy(ft.pos).setY(restY));
        return Math.max(yawErr / ((turning ? 10 : 24) * DEG), posErr / (turning ? 0.08 : 0.13));
      };
      const eL = errOf(L), eR = errOf(R);
      // Keep alternating while turning. Never the same foot twice unless it is the only one out of place.
      let pick = null;
      const first = eL >= eR ? L : R, second = first === L ? R : L;
      const e1 = Math.max(eL, eR), e2 = Math.min(eL, eR);
      if (e1 > 1) pick = this.lastStep === first && e2 > 0.6 ? second : first;
      if (pick) {
        const leadT = turning ? 0.42 : 0;
        const toYaw = yaw + yawRate * leadT;
        const to = ideal(pick, toYaw);
        const dist = to.distanceTo(vb.copy(pick.pos).setY(restY));
        const dur = clamp(0.3 + dist * 0.6, 0.3, 0.46);
        pick.swing = { s: 0, dur, from: pick.pos.clone().setY(restY), to, yawFrom: pick.yaw, yawTo: toYaw, h: clamp(0.03 + dist * 0.25, 0.035, 0.075) };
        this.lastStep = pick;
      }
    }
    return sway;
  }

  // ---- arms ----

  armContext(side) {
    const rig = this.rig;
    const s = side === 'L' ? 1 : -1;
    const q = rig.root.quaternion;
    return {
      s,
      X: new THREE.Vector3(1, 0, 0).applyQuaternion(q),
      Y: new THREE.Vector3(0, 1, 0),
      Z: new THREE.Vector3(0, 0, 1).applyQuaternion(q),
      shoulder: new THREE.Vector3().setFromMatrixPosition(this.arms[side].upper.matrixWorld),
      chest: new THREE.Vector3().setFromMatrixPosition(rig.bones.get('Spine2').matrixWorld),
      head: new THREE.Vector3().setFromMatrixPosition(this.head.matrixWorld),
      hipJoint: new THREE.Vector3().setFromMatrixPosition(rig.bones.get(side === 'L' ? 'LeftUpLeg' : 'RightUpLeg').matrixWorld),
      dim: rig.dim,
      chestFrontLocal: rig.dim.chestFrontFromSpine2,
    };
  }

  // Solves one named pose for one arm from the current spine, returning local rotations for shoulder, upper, lower, hand.
  solveArmPose(side, poseName, t) {
    const arm = this.arms[side];
    const save = [arm.shoulder.quaternion.clone(), arm.upper.quaternion.clone(), arm.lower.quaternion.clone(), arm.hand.quaternion.clone()];
    const def = ARM_POSES[poseName];
    arm.shoulder.updateMatrixWorld(true);
    // Start from the T-pose relative to the chest: minimal rotations from there are natural and well defined.
    if (def.lift) {
      const s = arm.side;
      arm.shoulder.quaternion.multiply(qa.setFromAxisAngle(Z_AXIS, s * def.lift * DEG));
    }
    qb.identity();
    this.setBoneFromClip(this.rig.indexOf.get(arm.name + 'Arm'), qb);
    this.setBoneFromClip(this.rig.indexOf.get(arm.name + 'ForeArm'), qb);
    arm.shoulder.updateMatrixWorld(true);
    const ctx = this.armContext(side);
    const sol = def.solve(ctx, t);
    twoBoneIK(arm.upper, arm.lower, arm.hand, sol.target, sol.pole);
    if (sol.hand) {
      const e1 = new THREE.Vector3(arm.side, 0, 0), e2 = new THREE.Vector3(0, -1, 0);
      const q = rotFromFrames(e1, e2, sol.hand.fingers, sol.hand.palm, new THREE.Quaternion());
      const tcHand = this.tc[this.rig.indexOf.get(arm.name + 'Hand')];
      if (tcHand) q.multiply(tcHand);
      setWorldQuat(arm.hand, q);
    }
    const res = [arm.shoulder.quaternion.clone(), arm.upper.quaternion.clone(), arm.lower.quaternion.clone(), arm.hand.quaternion.clone()];
    arm.shoulder.quaternion.copy(save[0]); arm.upper.quaternion.copy(save[1]); arm.lower.quaternion.copy(save[2]); arm.hand.quaternion.copy(save[3]);
    arm.shoulder.updateMatrixWorld(true);
    return res;
  }

  applyArms(t) {
    const plan = this.plan;
    if (!plan.arms) return;
    this.rig.update();
    const tl = plan.arms(t, this);
    for (const side of ['L', 'R']) {
      const e = tl[side];
      if (!e || (!e.a && !e.b)) continue;
      if ((!e.b && e.mix >= 1) || (!e.a && e.mix <= 0)) continue; // plain FK this frame
      const arm = this.arms[side];
      const bones = [arm.shoulder, arm.upper, arm.lower, arm.hand];
      const fk = bones.map((b) => b.quaternion.clone());
      const A = e.a ? this.solveArmPose(side, e.a, t) : fk;
      const B = e.b ? this.solveArmPose(side, e.b, t) : fk;
      for (let i = 0; i < 4; i++) bones[i].quaternion.copy(A[i]).slerp(B[i], e.mix);
      arm.shoulder.updateMatrixWorld(true);
    }
  }

  // People in front of a mirror look at themselves. Yaw the neck and head toward the camera when it is in reach.
  applyHeadLook(t, yaw) {
    const plan = this.plan;
    if (!plan.camera || plan.look === 0) return;
    const rig = this.rig;
    rig.update();
    const hp = vb.setFromMatrixPosition(this.head.matrixWorld);
    const to = vc.copy(plan.camera).sub(hp);
    const faced = worldQuat(this.head, qa);
    const fwd = vd.set(0, 0, 1).applyQuaternion(faced);
    const a = Math.atan2(to.x, to.z), b = Math.atan2(fwd.x, fwd.z);
    let dy = wrapPi(a - b);
    const look = plan.look ?? 0.7;
    const reach = 1 - smooth(85 * DEG, 125 * DEG, Math.abs(dy));
    dy = clamp(dy, -60 * DEG, 60 * DEG) * look * reach;
    // Pitch a little toward the lens too.
    const pitchWanted = -Math.atan2(to.y, Math.hypot(to.x, to.z));
    const pitchNow = -Math.atan2(fwd.y, Math.hypot(fwd.x, fwd.z));
    const dp = clamp(pitchWanted - pitchNow, -18 * DEG, 18 * DEG) * look * reach * 0.6;
    const axisP = ve.set(Math.cos(a), 0, -Math.sin(a));
    const apply = (bone, share) => {
      const q = worldQuat(bone, qc);
      q.premultiply(qb.setFromAxisAngle(Y_AXIS, dy * share));
      q.premultiply(qb.setFromAxisAngle(axisP, dp * share));
      setWorldQuat(bone, q);
    };
    apply(this.neck, 0.45);
    apply(this.head, 0.55);
  }
}

// ---- Arm poses, solved against the actual shaped body ----

const ARM_POSES = {
  overhead: {
    lift: 18,
    solve: (c) => ({
      target: c.shoulder.clone().addScaledVector(c.X, c.s * 0.11).addScaledVector(c.Y, c.dim.armLen * 0.95).addScaledVector(c.Z, 0.05),
      pole: c.X.clone().multiplyScalar(c.s).addScaledVector(c.Z, -0.5),
    }),
  },
  tpose: {
    lift: 2,
    solve: (c) => ({
      target: c.shoulder.clone().addScaledVector(c.X, c.s * c.dim.armLen * 0.97).addScaledVector(c.Y, -0.05).addScaledVector(c.Z, 0.02),
      pole: c.Y.clone().multiplyScalar(-0.5).addScaledVector(c.Z, -1),
    }),
  },
  crossed: {
    lift: 2,
    solve: (c) => {
      const left = c.s > 0;
      return {
        target: c.chest.clone()
          .addScaledVector(c.X, -c.s * c.dim.chestHalfW * (left ? 0.5 : 0.6))
          .addScaledVector(c.Y, left ? 0.0 : -0.075)
          .addScaledVector(c.Z, c.chestFrontLocal + (left ? 0.055 : 0.09)),
        pole: c.X.clone().multiplyScalar(c.s).addScaledVector(c.Y, -0.8).addScaledVector(c.Z, 0.15),
        hand: {
          fingers: c.X.clone().multiplyScalar(-c.s * 0.8).addScaledVector(c.Z, -0.55).addScaledVector(c.Y, left ? 0.25 : 0.1),
          palm: c.Z.clone().multiplyScalar(-1).addScaledVector(c.X, -c.s * 0.4),
        },
      };
    },
  },
  hips: {
    lift: 4,
    solve: (c) => {
      const out = c.dim.hipHalfW - c.dim.hipJointX + 0.045;
      return {
        target: c.hipJoint.clone().addScaledVector(c.X, c.s * out).addScaledVector(c.Y, 0.1).addScaledVector(c.Z, -0.01),
        pole: c.X.clone().multiplyScalar(c.s).addScaledVector(c.Z, -0.35).addScaledVector(c.Y, 0.05),
        hand: {
          fingers: c.Z.clone().multiplyScalar(0.75).addScaledVector(c.Y, -0.65).addScaledVector(c.X, -c.s * 0.1),
          palm: c.X.clone().multiplyScalar(-c.s).addScaledVector(c.Y, -0.15),
        },
      };
    },
  },
  wave: {
    lift: 12,
    solve: (c, t) => {
      const osc = Math.sin(t * Math.PI * 2 * 1.45);
      return {
        target: c.shoulder.clone().addScaledVector(c.X, c.s * (0.3 + 0.1 * osc)).addScaledVector(c.Y, 0.33).addScaledVector(c.Z, 0.09),
        pole: c.X.clone().multiplyScalar(c.s).addScaledVector(c.Y, -1.1).addScaledVector(c.Z, 0.15),
        hand: {
          fingers: c.Y.clone().addScaledVector(c.X, c.s * 0.34 * osc),
          palm: c.Z.clone(),
        },
      };
    },
  },
  forward: {
    lift: 4,
    solve: (c) => ({
      target: c.shoulder.clone().addScaledVector(c.Z, c.dim.armLen * 0.93).addScaledVector(c.Y, -0.03).addScaledVector(c.X, -c.s * 0.02),
      pole: c.Y.clone().multiplyScalar(-1).addScaledVector(c.X, c.s * 0.4),
    }),
  },
  squatForward: {
    lift: 2,
    solve: (c) => ({
      target: c.shoulder.clone().addScaledVector(c.Z, c.dim.armLen * 0.86).addScaledVector(c.Y, -0.05).addScaledVector(c.X, -c.s * 0.04),
      pole: c.Y.clone().multiplyScalar(-1).addScaledVector(c.X, c.s * 0.5),
    }),
  },
  hang: {
    lift: 0,
    solve: (c) => ({
      target: c.shoulder.clone().addScaledVector(c.Y, -c.dim.armLen * 0.97).addScaledVector(c.Z, 0.03).addScaledVector(c.X, c.s * 0.02),
      pole: c.Z.clone().multiplyScalar(-1).addScaledVector(c.X, c.s * 0.4),
    }),
  },
};

// ---- Motion plans ----------------------------------------------------------------------------------------------

// timeline: list of [startSeconds, poseName|null]. Each new entry cross-fades in over `fade` seconds.
function poseTimeline(entries, fade) {
  return (t) => {
    let i = 0;
    while (i + 1 < entries.length && entries[i + 1][0] <= t) i++;
    const cur = entries[i], prev = i > 0 ? entries[i - 1] : [0, null];
    const mix = smooth(cur[0], cur[0] + fade, t);
    return { a: prev[1], b: cur[1], mix };
  };
}

export function makePlan(kind, frames, fps, camera, rigDim, gaitNatural, opts = {}) {
  const dur = frames / fps;
  const scale = rigDim.legLen / 0.9;
  const cruise = Math.min(1.28 * scale, gaitNatural * 1.08);
  const arcV = cruise * 0.58;
  const plan = { kind, frames, camera, look: 0.6 };

  if (kind === 'walk_across') {
    // Stadium loop at about 3.3 m to 4.1 m from the camera. A right-end turn shows the back, a left-end turn shows the front.
    const halfLen = 1.85, r = 0.38;
    const zNear = 0.7, xL = -halfLen;
    const loop = [{ line: 2 * halfLen }, { r, deg: 180 }, { line: 2 * halfLen }, { r, deg: 180 }];
    const segs = [];
    for (let i = 0; i < 6; i++) segs.push(...loop);
    plan.track = buildRootTrack([{ walk: { start: [xL, zNear], heading: 90, segs, speed: cruise, arcSpeed: arcV, vStart: cruise, vEnd: 0.1 } }], frames, fps);
    plan.look = 0.55;
  } else if (kind === 'walk_stop') {
    // Across, stops in the middle, turns to the mirror, looks, turns back, carries on. Exercises the stand transitions.
    const zNear = 0.55;
    plan.track = buildRootTrack([
      { walk: { start: [-1.9, zNear], heading: 90, segs: [{ line: 1.9 }], speed: cruise, arcSpeed: arcV, vStart: cruise, vEnd: 0.05 } },
      { dwell: { dur: 0.3 } },
      { dwell: { dur: 1.2, yawTo: 0 } },
      { dwell: { dur: 2.0 } },
      { dwell: { dur: 1.2, yawTo: 90 } },
      { walk: { segs: [{ line: 1.8 }, { r: 0.38, deg: 180 }, { line: 3.6 }, { r: 0.38, deg: 180 }, { line: 3.6 }, { r: 0.38, deg: 180 }, { line: 3.6 }], speed: cruise, arcSpeed: arcV, vStart: 0.05, vEnd: 0.1 } },
    ], frames, fps);
  } else if (kind === 'show_outfit') {
    // Walks in from outside the picture, faces the mirror, turns all the way around, lifts the arms and walks out on the other side.
    // The first and the last frame are empty, so the clip repeats without a jump.
    const zNear = 0.55, outside = 3.5;
    plan.track = buildRootTrack([
      { walk: { start: [-outside, zNear], heading: 90, segs: [{ line: outside }], speed: cruise, arcSpeed: arcV, vStart: cruise, vEnd: 0.05 } },
      { dwell: { dur: 0.9, yawTo: 0 } },
      { dwell: { dur: 2.0 } },
      { dwell: { dur: 5.0, yawTo: 360 } },
      { dwell: { dur: 3.6 } },
      { dwell: { dur: 0.9, yawTo: 450 } },
      { walk: { segs: [{ line: outside }], speed: cruise, arcSpeed: arcV, vStart: 0.05, vEnd: cruise } },
    ], frames, fps);
    const lift = poseTimeline([[0, null], [11.4, 'tpose'], [13.2, null]], 0.9);
    plan.arms = (t) => ({ L: lift(t), R: lift(t) });
  } else if (kind === 'walk_toward') {
    // Away and back along the camera axis. Near end about 2.55 m: feet just leave the frame, a real thing that happens.
    const zFar = -1.35, len = 2.75, r = 0.3;
    const loop = [{ line: len }, { r, deg: 180 }, { line: len }, { r, deg: 180 }];
    const segs = [];
    for (let i = 0; i < 6; i++) segs.push(...loop);
    plan.track = buildRootTrack([{ walk: { start: [-0.15, zFar], heading: 0, segs, speed: cruise * 0.95, arcSpeed: arcV * 0.95, vStart: cruise * 0.9, vEnd: 0.1 } }], frames, fps);
    plan.look = 0.75;
  } else if (kind === 'turn_around') {
    const hold = 1.4, turn = 6.2;
    plan.track = buildRootTrack([
      { dwell: { dur: hold, at: [0.05, 0.35] } },
      { dwell: { dur: turn, yawTo: 360 } },
      { dwell: { dur: hold } },
      { dwell: { dur: turn, yawTo: 0 } },
      { dwell: { dur: dur + 1 } },
    ], frames, fps);
    plan.look = 0.35;
  } else if (kind === 'arms') {
    plan.track = buildRootTrack([{ dwell: { dur: dur + 1, at: [0, 0.3] } }], frames, fps);
    const both = (p) => p;
    const k = 1 / (opts.armSpeed ?? 1); // squeezes the same routine into a shorter clip
    const seq = [
      [0, null], [1.4, both('overhead')], [4.0, both('tpose')], [6.2, null],
      [7.4, both('crossed')], [10.2, null],
      [11.2, 'waveR'], [14.2, null],
      [15.0, 'waveL'], [18.0, null],
      [18.8, both('hips')], [21.6, both('forward')], [23.6, null],
    ];
    const mapSide = (pose, side) => {
      if (pose === 'waveR') return side === 'R' ? 'wave' : null;
      if (pose === 'waveL') return side === 'L' ? 'wave' : null;
      return pose;
    };
    const L = poseTimeline(seq.map(([t, p]) => [t * k, mapSide(p, 'L')]), 0.95 * k);
    const R = poseTimeline(seq.map(([t, p]) => [t * k, mapSide(p, 'R')]), 0.95 * k);
    plan.arms = (t) => ({ L: L(t), R: R(t) });
    plan.sway = 0.006;
  } else if (kind === 'squat_bend') {
    plan.track = buildRootTrack([
      { dwell: { dur: 9.3, at: [0, 0.35] } },
      { dwell: { dur: 1.1, yawTo: 38 } },
      { dwell: { dur: dur + 1 } },
    ], frames, fps);
    const bump = (t, t0, t1, hold = 0.2) => {
      // Down, hold, up: 0 before t0 and after t1, 1 at the bottom.
      if (t <= t0 || t >= t1) return 0;
      const m = (t0 + t1) / 2, h = (t1 - t0) * hold;
      return smooth(t0, m - h, t) * (1 - smooth(m + h, t1, t));
    };
    const squats = [[1.0, 3.8], [4.0, 6.8], [7.0, 9.3], [10.6, 13.2]];
    const bends = [[13.5, 16.3], [16.6, 19.4]];
    const legScale = rigDim.legLen;
    plan.stanceWide = 1.45;
    plan.body = (t) => {
      let sq = 0, bd = 0;
      for (const [a, b] of squats) sq = Math.max(sq, bump(t, a, b));
      for (const [a, b] of bends) bd = Math.max(bd, bump(t, a, b));
      return {
        drop: sq * legScale * 0.42 + bd * 0.035,
        back: sq * 0.14 + bd * 0.14,
        pelvis: (sq * 26 + bd * 62) * DEG,
        spine: (sq * 12 + bd * 26) * DEG,
        neck: (-sq * 24 - bd * 34) * DEG,
        sq, bd,
      };
    };
    plan.arms = (t) => {
      const b = plan.body(t);
      const pick = b.bd > b.sq ? { a: null, b: 'hang', mix: b.bd } : { a: null, b: 'squatForward', mix: Math.min(1, b.sq * 1.25) };
      return { L: pick, R: pick };
    };
    plan.look = 0.25;
  } else if (kind === 'idle_front') {
    plan.track = buildRootTrack([{ dwell: { dur: dur + 1, at: [0, 0.2] } }], frames, fps);
    plan.idleAmp = 0.3;
    plan.sway = 0.0025;
    plan.look = 0.3;
  } else {
    throw new Error('unknown motion ' + kind);
  }
  return plan;
}
