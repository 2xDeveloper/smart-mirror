// Character assets, rebuilt onto one canonical rig.
//
// Every GLB is converted so that all bones have IDENTITY rest rotation in canonical axes:
//   +X = the person's left, +Y = up, +Z = the person's forward, metres, feet on y = 0.
// That one decision makes everything else rig independent:
//   - a retargeted clip is just "rotation of this bone relative to its parent" in those axes
//   - body shapes are a scale per bone in those axes, baked into the bone inverses, so nothing shears down the hierarchy
//   - IK and additive poses can be written once for all characters
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { makeOutfitMaterial, OUTFITS } from './outfit.js';

const canon = (n) => n.replace(/^mixamorig[:_]?/, '');

// Ground-truth label for a bone (docs/architecture.md, "Simulator clips").
export function labelOfBone(name) {
  if (/^(Head|Neck|HeadTop_End|LeftEye|RightEye)$/.test(name)) return 1;
  if (/^(Hips|Spine|Spine1|Spine2|LeftShoulder|RightShoulder)$/.test(name)) return 2;
  if (/^(Left|Right)Arm$/.test(name)) return 3;
  if (/^(Left|Right)ForeArm$/.test(name)) return 4;
  if (/^(Left|Right)Hand/.test(name)) return 5;
  if (/^(Left|Right)UpLeg$/.test(name)) return 6;
  if (/^(Left|Right)Leg$/.test(name)) return 7;
  if (/^(Left|Right)(Foot|ToeBase|Toe_End)$/.test(name)) return 8;
  throw new Error('no label for bone ' + name);
}

const loader = new GLTFLoader();
const assets = new Map();

export async function loadAsset(name) {
  if (assets.has(name)) return assets.get(name);
  const gltf = await loader.loadAsync(`/assets/${name}.glb`);
  const asset = analyzeAsset(name, gltf);
  assets.set(name, asset);
  return asset;
}

function analyzeAsset(name, gltf) {
  const scene = gltf.scene;
  scene.updateMatrixWorld(true);
  const skinned = [];
  scene.traverse((o) => { if (o.isSkinnedMesh) skinned.push(o); });

  const joints = new Map();
  for (const m of skinned) {
    m.skeleton.bones.forEach((b, i) => {
      const n = canon(b.name);
      if (!joints.has(n)) joints.set(n, { src: b, ibm: m.skeleton.boneInverses[i].clone() });
    });
  }

  // K0: vertex position -> file world at bind. Verified on all three assets: rest pose == bind pose.
  const hipsJ = joints.get('Hips');
  const K0 = hipsJ.src.matrixWorld.clone().multiply(hipsJ.ibm);
  const posIn = (K, n) => new THREE.Vector3().setFromMatrixPosition(K.clone().multiply(joints.get(n).ibm.clone().invert()));

  // Yaw fix so the person's left is +X, whichever way the file faces.
  const left = posIn(K0, 'LeftArm').sub(posIn(K0, 'RightArm'));
  const yawFix = Math.atan2(left.z, left.x);
  const Y = new THREE.Matrix4().makeRotationY(yawFix);

  // Centre on hips in XZ, put the lowest vertex on the floor.
  const Kyaw = Y.clone().multiply(K0);
  let minY = Infinity;
  const v = new THREE.Vector3();
  for (const m of skinned) {
    const p = m.geometry.attributes.position;
    for (let i = 0; i < p.count; i++) {
      v.fromBufferAttribute(p, i).applyMatrix4(Kyaw);
      if (v.y < minY) minY = v.y;
    }
  }
  const hipsPos = posIn(Kyaw, 'Hips');
  const A = new THREE.Matrix4().makeTranslation(-hipsPos.x, -minY, -hipsPos.z).multiply(Y);
  const K = A.clone().multiply(K0);

  // Topological joint list.
  const names = [];
  const visit = (n) => {
    if (names.includes(n)) return;
    const par = joints.get(n).src.parent;
    const pn = par && par.isBone ? canon(par.name) : null;
    if (pn && joints.has(pn)) visit(pn);
    names.push(n);
  };
  for (const n of joints.keys()) visit(n);

  const info = {};
  const qA = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().extractRotation(A));
  for (const n of names) {
    const j = joints.get(n);
    const W = K.clone().multiply(j.ibm.clone().invert());
    const p = new THREE.Vector3(), q = new THREE.Quaternion(), s = new THREE.Vector3();
    W.decompose(p, q, s);
    const par = j.src.parent;
    const pn = par && par.isBone ? canon(par.name) : null;
    info[n] = { p, qBind: q.normalize(), parent: pn && joints.has(pn) ? pn : null, src: j.src };
  }

  // Per-vertex data shared by every rig built from this asset: label weights for the ID pass and canonical positions.
  const meshes = [];
  let totalVerts = 0;
  for (const m of skinned) totalVerts += m.geometry.attributes.position.count;
  const vPos = new Float32Array(totalVerts * 3);
  const vLabel = new Uint8Array(totalVerts);
  const vJoint = new Int16Array(totalVerts);
  let vi = 0;
  const mat3 = new THREE.Vector3();
  for (const m of skinned) {
    const g = m.geometry;
    const jn = m.skeleton.bones.map((b) => canon(b.name));
    const si = g.attributes.skinIndex, sw = g.attributes.skinWeight, pa = g.attributes.position;
    const lab0 = new Float32Array(pa.count * 4), lab1 = new Float32Array(pa.count * 4);
    for (let i = 0; i < pa.count; i++) {
      const w = [0, 0, 0, 0, 0, 0, 0, 0];
      let bestW = -1, bestJ = 0;
      for (let k = 0; k < 4; k++) {
        const wt = sw.getComponent(i, k);
        if (wt <= 0) continue;
        const ji = si.getComponent(i, k);
        const l = labelOfBone(jn[ji]);
        w[l - 1] += wt;
        if (wt > bestW) { bestW = wt; bestJ = ji; }
      }
      lab0.set(w.slice(0, 4), i * 4);
      lab1.set(w.slice(4, 8), i * 4);
      let bestL = 0, bl = -1;
      for (let k = 0; k < 8; k++) if (w[k] > bl) { bl = w[k]; bestL = k + 1; }
      mat3.fromBufferAttribute(pa, i).applyMatrix4(K);
      vPos[vi * 3] = mat3.x; vPos[vi * 3 + 1] = mat3.y; vPos[vi * 3 + 2] = mat3.z;
      vLabel[vi] = bestL;
      vJoint[vi] = names.indexOf(jn[bestJ]);
      vi++;
    }
    g.setAttribute('aLab0', new THREE.BufferAttribute(lab0, 4));
    g.setAttribute('aLab1', new THREE.BufferAttribute(lab1, 4));
    meshes.push({ geometry: g, material: m.material, jointNames: jn, name: m.name });
  }

  return { name, gltf, K, qA, A, names, info, meshes, vPos, vLabel, vJoint, clips: new Map() };
}

// ---- Clips converted to canonical local rotations ----

// Returns {names, n, duration, q:Float32Array(n*names*4), hips:Float32Array(n*3)} with hips offsets in metres, relative to
// the bind hips position, with the mean horizontal offset and mean body yaw removed so that blending clips does not slide
// the body. The last sample wraps to the first.
export function canonClip(asset, clipName, rate = 60) {
  const key = clipName + '@' + rate;
  if (asset.clips.has(key)) return asset.clips.get(key);
  const clip = asset.gltf.animations.find((a) => a.name === clipName);
  if (!clip) throw new Error(`${asset.name} has no clip ${clipName}`);
  const root = asset.gltf.scene;
  const mixer = new THREE.AnimationMixer(root);
  const action = mixer.clipAction(clip);
  action.play();
  const n = Math.max(2, Math.round(clip.duration * rate));
  const names = asset.names;
  const q = new Float32Array(n * names.length * 4);
  const hips = new Float32Array(n * 3);
  const qW = new THREE.Quaternion(), delta = names.map(() => new THREE.Quaternion());
  const tmp = new THREE.Quaternion(), inv = new THREE.Quaternion();
  const m4 = new THREE.Matrix4();
  const pos = new THREE.Vector3(), sc = new THREE.Vector3();
  let sumSin = 0, sumCos = 0, hx = 0, hz = 0;
  const fwd = new THREE.Vector3();
  for (let i = 0; i < n; i++) {
    mixer.setTime((i / n) * clip.duration);
    root.updateMatrixWorld(true);
    for (let b = 0; b < names.length; b++) {
      const inf = asset.info[names[b]];
      m4.multiplyMatrices(asset.A, inf.src.matrixWorld).decompose(pos, qW, sc);
      delta[b].copy(qW).multiply(inv.copy(inf.qBind).invert());
      if (names[b] === 'Hips') {
        hips[i * 3] = pos.x - inf.p.x; hips[i * 3 + 1] = pos.y - inf.p.y; hips[i * 3 + 2] = pos.z - inf.p.z;
      }
      const par = inf.parent;
      tmp.copy(delta[b]);
      if (par) tmp.premultiply(inv.copy(delta[names.indexOf(par)]).invert());
      tmp.toArray(q, (i * names.length + b) * 4);
    }
    hx += hips[i * 3]; hz += hips[i * 3 + 2];
    // Body yaw, averaged over hips and chest.
    for (const bn of ['Hips', 'Spine2']) {
      fwd.set(0, 0, 1).applyQuaternion(delta[names.indexOf(bn)]);
      const a = Math.atan2(fwd.x, fwd.z);
      sumSin += Math.sin(a); sumCos += Math.cos(a);
    }
  }
  mixer.stopAllAction();
  mixer.uncacheRoot(root);
  hx /= n; hz /= n;
  const meanYaw = Math.atan2(sumSin, sumCos);
  const unYaw = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), -meanYaw);
  const hipsIdx = names.indexOf('Hips');
  for (let i = 0; i < n; i++) {
    tmp.fromArray(q, (i * names.length + hipsIdx) * 4).premultiply(unYaw).toArray(q, (i * names.length + hipsIdx) * 4);
    pos.set(hips[i * 3] - hx, hips[i * 3 + 1], hips[i * 3 + 2] - hz).applyQuaternion(unYaw);
    hips[i * 3] = pos.x; hips[i * 3 + 1] = pos.y; hips[i * 3 + 2] = pos.z;
  }
  const out = { name: clipName, source: asset.name, sourceInfo: asset.info, names, n, duration: clip.duration, q, hips, srcLegLen: legLength(asset), meanYawRemovedDeg: meanYaw * 57.3 };
  asset.clips.set(key, out);
  return out;
}

function legLength(asset) {
  const i = asset.info;
  return i.LeftUpLeg.p.distanceTo(i.LeftLeg.p) + i.LeftLeg.p.distanceTo(i.LeftFoot.p);
}

// ---- Body shapes ----
// Factors are in canonical bind axes around each bone's own origin. In the T-pose an arm's length axis is X and a leg's
// is Y. Any child bone is moved by its parent's factors, so a wider chest really carries the shoulders out.
export const SHAPES = {
  average: { uniform: 1, parts: {} },
  slim: {
    uniform: 1.0,
    parts: {
      Hips: [0.88, 1, 0.84], Spine: [0.8, 1, 0.76], Spine1: [0.8, 1, 0.76], Spine2: [0.86, 1, 0.78], Neck: [0.88, 1, 0.88],
      Shoulder: [0.94, 0.9, 0.9], Arm: [1, 0.78, 0.78], ForeArm: [1, 0.8, 0.8], UpLeg: [0.76, 1, 0.76], Leg: [0.8, 1, 0.8],
    },
  },
  heavy: {
    uniform: 1.0,
    parts: {
      Hips: [1.24, 1, 1.34], Spine: [1.38, 1, 1.62], Spine1: [1.34, 1, 1.56], Spine2: [1.2, 1, 1.32], Neck: [1.28, 1, 1.28],
      Shoulder: [1.08, 1.12, 1.12], Arm: [1, 1.34, 1.34], ForeArm: [1, 1.2, 1.2], Hand: [1, 1.08, 1.08], UpLeg: [1.36, 1, 1.36], Leg: [1.22, 1, 1.22], Foot: [1.08, 1, 1.03],
    },
    offsets: { Hips: [0, 0, 0.012], Spine: [0, 0, 0.05], Spine1: [0, 0, 0.045], Spine2: [0, 0, 0.012] },
  },
  tall: {
    uniform: 1.05,
    parts: {
      Spine: [0.94, 1.04, 0.94], Spine1: [0.94, 1.04, 0.94], Spine2: [0.96, 1.03, 0.94], Neck: [0.95, 1.05, 0.95],
      Arm: [1.05, 0.92, 0.92], ForeArm: [1.05, 0.92, 0.92], UpLeg: [0.92, 1.07, 0.92], Leg: [0.92, 1.07, 0.92],
    },
  },
  short: {
    uniform: 0.9,
    parts: {
      Hips: [1.08, 1, 1.1], Spine: [1.12, 0.98, 1.16], Spine1: [1.12, 0.98, 1.16], Spine2: [1.08, 0.98, 1.1],
      Arm: [0.97, 1.08, 1.08], ForeArm: [0.97, 1.06, 1.06], UpLeg: [1.08, 0.95, 1.08], Leg: [1.06, 0.95, 1.06],
    },
  },
};

// Corrections for characters whose rig is not human-proportioned. Same format as a shape, applied first.
// Michelle is stylised out of the box: shoulder width 0.123 of stature (people: about 0.2), thigh shorter than the
// shin (ratio 0.78, people: about 1.2), head 18% of stature (people: about 13%). Xbot has a wasp waist and a thin neck.
const ASSET_BASE = {
  // RPM's knee pivot is at 0.310 of stature (people: about 0.285) with thigh/shin 1.03 (people: about 1.2). Trousers carry no
  // visible knee, so moving the pivot only moves where the leg bends, to where a person's would.
  'readyplayer.me': { parts: { UpLeg: [1, 1.1, 1], Leg: [1, 0.9, 1] } },
  Michelle: {
    parts: {
      Hips: [1.06, 1.1, 1.05], Spine: [1.1, 1.33, 1.06], Spine1: [1.12, 1.33, 1.08], Spine2: [1.2, 1.33, 1.12], Neck: [1.05, 1.1, 1.05],
      Shoulder: [1.8, 1.05, 1.1], Arm: [1.12, 1.05, 1.05], ForeArm: [1.12, 1.05, 1.05], Hand: [1.05, 1.05, 1.05],
      UpLeg: [1.0, 1.2, 1.0], Leg: [1.0, 0.85, 1.0], Head: [0.82, 0.82, 0.82],
    },
  },
  Xbot: {
    parts: {
      Hips: [0.96, 1, 1.0], Spine: [1.5, 1, 1.32], Spine1: [1.24, 1, 1.16], Neck: [1.3, 1, 1.3],
      Arm: [1, 1.08, 1.08], ForeArm: [1, 1.12, 1.12],
    },
  },
};

// Where the face is on each model, in the file's own mesh coordinates, read from its head geometry (nose tip is the
// front-most point; RPM and Xbot have eye bones; mouth from the teeth or painted lips). Person's left side.
const FACE = {
  'readyplayer.me': { eye: [0.03, 1.726, 0.098], nose: [0, 1.69, 0.147], mouth: [0.027, 1.659, 0.125], ear: [0.076, 1.712, 0.012] },
  Xbot: { eye: [0.033, 1.666, 0.112], nose: [0, 1.636, 0.127], mouth: [0.024, 1.606, 0.12], ear: [0.087, 1.65, 0.0] },
  Michelle: { eye: [0.032, 1.468, 0.09], nose: [0, 1.436, 0.11], mouth: [0.024, 1.395, 0.095], ear: [0.078, 1.455, -0.02] },
};

// How far below the rig's thigh pivot the true hip joint sits. The RPM (Ready Player Me) rig pivots the thigh at 0.559 of stature, Michelle's at 0.55
// after her proportions are corrected; a human hip joint is at about 0.52 to 0.53 (Xbot's rig is 0.539 and the tracker agrees with it to
// about 1 cm). Landmarks are meant to sit where the anatomical joint is, so this moves only the truth landmark, never the mesh.
const HIP_DROP = { 'readyplayer.me': 0.07, Michelle: 0.04 };

function partKey(n) {
  if (/^(Left|Right)Shoulder$/.test(n)) return 'Shoulder';
  if (/^(Left|Right)Arm$/.test(n)) return 'Arm';
  if (/^(Left|Right)ForeArm$/.test(n)) return 'ForeArm';
  if (/^(Left|Right)Hand/.test(n)) return 'Hand';
  if (/^(Left|Right)UpLeg$/.test(n)) return 'UpLeg';
  if (/^(Left|Right)Leg$/.test(n)) return 'Leg';
  if (/^(Left|Right)(Foot|ToeBase|Toe_End)$/.test(n)) return 'Foot';
  if (/^(Head|HeadTop_End|LeftEye|RightEye)$/.test(n)) return 'Head';
  return n;
}

// ---- Rig ----

export function buildRig(asset, shapeName, { outfit = null } = {}) {
  const shape = SHAPES[shapeName];
  if (!shape) throw new Error('unknown shape ' + shapeName);
  const base = ASSET_BASE[asset.name] || { parts: {} };
  const names = asset.names;
  const info = asset.info;
  const root = new THREE.Group();
  root.name = 'rigRoot';
  const bones = new Map();
  const C = new Map(), O = new Map();
  const u = (shape.uniform ?? 1) * (base.uniform ?? 1);
  for (const n of names) {
    const pk = partKey(n);
    const a = shape.parts[pk] || [1, 1, 1];
    const b = base.parts[pk] || [1, 1, 1];
    C.set(n, new THREE.Vector3(a[0] * b[0] * u, a[1] * b[1] * u, a[2] * b[2] * u));
    const oa = (shape.offsets && shape.offsets[pk]) || [0, 0, 0];
    O.set(n, new THREE.Vector3(oa[0] * u, oa[1] * u, oa[2] * u));
  }
  const pNew = new Map();
  for (const n of names) {
    const inf = info[n];
    const b = new THREE.Bone();
    b.name = n;
    if (inf.parent) {
      const pc = C.get(inf.parent);
      const d = inf.p.clone().sub(info[inf.parent].p);
      d.set(d.x * pc.x, d.y * pc.y, d.z * pc.z);
      b.position.copy(d);
      pNew.set(n, pNew.get(inf.parent).clone().add(d));
      bones.get(inf.parent).add(b);
    } else {
      const p0 = inf.p.clone().multiplyScalar(u);
      b.position.copy(p0);
      pNew.set(n, p0);
      root.add(b);
    }
    bones.set(n, b);
  }

  const inverseOf = (n) => {
    const c = C.get(n), o = O.get(n), p = info[n].p;
    const m = new THREE.Matrix4().makeScale(c.x, c.y, c.z);
    m.setPosition(o.x, o.y, o.z);
    return m.multiply(new THREE.Matrix4().makeTranslation(-p.x, -p.y, -p.z)).multiply(asset.K);
  };

  const meshes = [];
  for (const am of asset.meshes) {
    const skelBones = am.jointNames.map((n) => bones.get(n));
    const inverses = am.jointNames.map((n) => inverseOf(n));
    const mat = outfit ? makeOutfitMaterial(asset, OUTFITS[outfit], am) : tuneMaterial(am.material, asset.name);
    const mesh = new THREE.SkinnedMesh(am.geometry, mat);
    mesh.bind(new THREE.Skeleton(skelBones, inverses), new THREE.Matrix4());
    mesh.frustumCulled = false;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.layers.enable(1);
    meshes.push(mesh);
  }

  const rig = new Rig(asset, shapeName, root, bones, meshes, C, O, pNew);
  rig.floorAlign();
  rig.measure();
  rig.buildLandmarks();
  return rig;
}

function tuneMaterial(src, assetName) {
  const m = src.clone();
  m.metalness = 0;
  if (m.metalnessMap) m.metalnessMap = null;
  if (assetName === 'Michelle') {
    m.roughness = 0.8;
    m.roughnessMap = null;
  }
  return m;
}

export class Rig {
  constructor(asset, shapeName, root, bones, meshes, C, O, pNew) {
    this.asset = asset;
    this.shapeName = shapeName;
    this.root = root;
    this.bones = bones;
    this.meshes = meshes;
    this.C = C; this.O = O;
    this.names = asset.names;
    this.boneList = this.names.map((n) => bones.get(n));
    this.indexOf = new Map(this.names.map((n, i) => [n, i]));
    this.hips = bones.get('Hips');
    this.hipsRest = this.hips.position.clone();
  }

  update() { this.root.updateMatrixWorld(true); }

  reset() {
    this.root.position.set(0, 0, 0);
    this.root.quaternion.identity();
    for (const b of this.boneList) b.quaternion.identity();
    this.hips.position.copy(this.hipsRest);
    this.update();
  }

  // Lift so the skinned bind pose has its lowest vertex on the floor.
  floorAlign() {
    this.reset();
    let minY = Infinity;
    const v = new THREE.Vector3();
    for (const mesh of this.meshes) {
      const p = mesh.geometry.attributes.position;
      for (let i = 0; i < p.count; i++) {
        v.fromBufferAttribute(p, i);
        mesh.applyBoneTransform(i, v);
        if (v.y < minY) minY = v.y;
      }
    }
    this.hipsRest.y -= minY;
    this.hips.position.copy(this.hipsRest);
    this.update();
  }

  world(name, out = new THREE.Vector3()) { return out.setFromMatrixPosition(this.bones.get(name).matrixWorld); }

  // Measures the shaped body in bind pose. Used by shape-aware poses (hands on hips reach the real hip surface).
  measure() {
    this.reset();
    const v = new THREE.Vector3();
    const P = (n) => this.world(n, new THREE.Vector3());
    const hipY = P('LeftUpLeg').y, chestY = P('Spine2').y, shoulderY = P('LeftArm').y;
    let chestFront = -Infinity, chestHalfW = 0, hipHalfW = 0, bellyFront = -Infinity, topY = -Infinity, backZ = Infinity;
    let vi = 0;
    for (const mesh of this.meshes) {
      const p = mesh.geometry.attributes.position;
      for (let i = 0; i < p.count; i++, vi++) {
        const label = this.asset.vLabel[vi];
        v.fromBufferAttribute(p, i);
        mesh.applyBoneTransform(i, v);
        if (v.y > topY) topY = v.y;
        if (label === 2) {
          if (Math.abs(v.y - chestY) < 0.09) { chestFront = Math.max(chestFront, v.z); chestHalfW = Math.max(chestHalfW, Math.abs(v.x)); backZ = Math.min(backZ, v.z); }
          if (v.y > hipY + 0.05 && v.y < hipY + 0.25) bellyFront = Math.max(bellyFront, v.z);
        }
        if ((label === 2 || label === 6) && Math.abs(v.y - hipY) < 0.1) hipHalfW = Math.max(hipHalfW, Math.abs(v.x));
      }
    }
    const lenTo = (a, b) => P(a).distanceTo(P(b));
    this.dim = {
      topY, hipY, chestY, shoulderY, chestFront, bellyFront, chestHalfW, hipHalfW, backZ,
      armLen: lenTo('LeftArm', 'LeftForeArm') + lenTo('LeftForeArm', 'LeftHand'),
      legLen: lenTo('LeftUpLeg', 'LeftLeg') + lenTo('LeftLeg', 'LeftFoot'),
      ankleRestY: P('LeftFoot').y,
      hipJointX: Math.abs(P('LeftUpLeg').x),
      chestFrontFromSpine2: chestFront - P('Spine2').z,
    };
    // How much thicker than a plain body this shape is, for the self-occlusion thresholds.
    this.girth = Math.max(1, this.C.get('Spine1').z);
    this.update();
  }

  // Where the 33 BlazePose landmarks sit, as an offset from a bone. Defined from the bind-pose mesh, so that they follow
  // the actual geometry of each character.
  buildLandmarks() {
    const a = this.asset, inf = a.info;
    const vp = a.vPos, vj = a.vJoint;
    const jn = (i) => a.names[vj[i]];
    const count = a.vLabel.length;

    const attach = (boneName, q) => {
      const c = this.C.get(boneName), o = this.O.get(boneName), p = inf[boneName].p;
      return { bone: this.bones.get(boneName), offset: new THREE.Vector3((q.x - p.x) * c.x + o.x, (q.y - p.y) * c.y + o.y, (q.z - p.z) * c.z + o.z) };
    };
    const at = (boneName) => ({ bone: this.bones.get(boneName), offset: new THREE.Vector3() });

    // Feet
    const footPoints = (side) => {
      const owners = new Set([side + 'Foot', side + 'ToeBase', side + 'Toe_End']);
      let zMin = Infinity, zMax = -Infinity, yMin = Infinity;
      const idx = [];
      for (let i = 0; i < count; i++) {
        if (!owners.has(jn(i))) continue;
        idx.push(i);
        const y = vp[i * 3 + 1], z = vp[i * 3 + 2];
        if (y < yMin) yMin = y;
        if (z > zMax) zMax = z;
      }
      // The heel is the rearmost point of the low part of the foot (ignores a tall boot shaft).
      for (const i of idx) if (vp[i * 3 + 1] < yMin + 0.05 && vp[i * 3 + 2] < zMin) zMin = vp[i * 3 + 2];
      let hx = 0, hn = 0, tx = 0, tn = 0, ty = 0;
      for (const i of idx) {
        const x = vp[i * 3], y = vp[i * 3 + 1], z = vp[i * 3 + 2];
        if (z < zMin + 0.025 && y < yMin + 0.06) { hx += x; hn++; }
        if (z > zMax - 0.025) { tx += x; ty += y; tn++; }
      }
      return {
        heel: new THREE.Vector3(hx / hn, yMin + 0.025, zMin + 0.012),
        // Foot index is the toes, which are a few centimetres behind the tip of a shoe.
        toe: new THREE.Vector3(tx / tn, ty / tn, zMax - 0.045),
      };
    };
    const fl = footPoints('Left'), fr = footPoints('Right');
    const toeBone = (side) => side + 'ToeBase';

    // Face: per-character feature positions in mesh coordinates, carried into canonical space and onto the Head bone.
    const F = FACE[a.name];
    const fv = (x, y, z) => attach('Head', new THREE.Vector3(x, y, z).applyMatrix4(a.K));
    const eye = F.eye, nose = F.nose, mouth = F.mouth, ear = F.ear;
    const L = new Array(33);
    L[0] = fv(nose[0], nose[1], nose[2]);
    L[1] = fv(eye[0] * 0.58, eye[1], eye[2] - Math.sign(eye[2]) * 0.004);
    L[2] = fv(eye[0], eye[1], eye[2] - Math.sign(eye[2]) * 0.006);
    L[3] = fv(eye[0] * 1.5, eye[1], eye[2] - Math.sign(eye[2]) * 0.016);
    L[4] = fv(-eye[0] * 0.58, eye[1], eye[2] - Math.sign(eye[2]) * 0.004);
    L[5] = fv(-eye[0], eye[1], eye[2] - Math.sign(eye[2]) * 0.006);
    L[6] = fv(-eye[0] * 1.5, eye[1], eye[2] - Math.sign(eye[2]) * 0.016);
    L[7] = fv(ear[0], ear[1], ear[2]);
    L[8] = fv(-ear[0], ear[1], ear[2]);
    L[9] = fv(mouth[0], mouth[1], mouth[2]);
    L[10] = fv(-mouth[0], mouth[1], mouth[2]);
    L[11] = at('LeftArm'); L[12] = at('RightArm');
    L[13] = at('LeftForeArm'); L[14] = at('RightForeArm');
    L[15] = at('LeftHand'); L[16] = at('RightHand');
    L[17] = at('LeftHandPinky1'); L[18] = at('RightHandPinky1');
    L[19] = at('LeftHandIndex1'); L[20] = at('RightHandIndex1');
    L[21] = at('LeftHandThumb2'); L[22] = at('RightHandThumb2');
    const hipLm = (side) => {
      const drop = HIP_DROP[a.name] || 0;
      if (!drop) return at(side + 'UpLeg');
      const q = inf[side + 'UpLeg'].p.clone();
      q.y -= drop;
      return attach('Hips', q);
    };
    L[23] = hipLm('Left'); L[24] = hipLm('Right');
    L[25] = at('LeftLeg'); L[26] = at('RightLeg');
    L[27] = at('LeftFoot'); L[28] = at('RightFoot');
    L[29] = attach('LeftFoot', fl.heel); L[30] = attach('RightFoot', fr.heel);
    L[31] = attach(toeBone('Left'), fl.toe); L[32] = attach(toeBone('Right'), fr.toe);
    this.landmarks = L;

    // Per-landmark groups used for the self-occlusion test.
    const own = (...ls) => new Set(ls);
    this.lmOwn = L.map((_, i) => {
      if (i <= 10) return { own: own(1), thr: 0.05 };
      if (i <= 12) return { own: own(2, 3), thr: 0.15 };
      if (i <= 14) return { own: own(3, 4), thr: 0.1 };
      if (i <= 16) return { own: own(4, 5), thr: 0.08 };
      if (i <= 22) return { own: own(5), thr: 0.05 };
      if (i <= 24) return { own: own(2, 6), thr: 0.2 };
      if (i <= 26) return { own: own(6, 7), thr: 0.11 };
      if (i <= 28) return { own: own(7, 8), thr: 0.1 };
      return { own: own(8), thr: 0.07 };
    });
  }

  landmarkWorld(i, out) {
    const l = this.landmarks[i];
    return out.copy(l.offset).applyMatrix4(l.bone.matrixWorld);
  }

  attach(scene) {
    scene.add(this.root);
    for (const m of this.meshes) scene.add(m);
  }

  dispose(scene) {
    scene.remove(this.root);
    for (const m of this.meshes) {
      scene.remove(m);
      m.skeleton.dispose();
      m.material.dispose(); // per-rig clone; the textures it shares stay alive
    }
  }
}

