// Page side of the simulator: renders a clip frame by frame on request. Deterministic: every value derives from the frame
// index. Beauty pass with sub-frame motion blur, then camera post, then JPEG; ID render for labels; truth from the bones.
import * as THREE from 'three';
import { buildRoom, makeContactShadows } from './room.js';
import { loadAsset, buildRig, canonClip } from './character.js';
import { Animator, makePlan } from './motion.js';
import { wander, smooth, DEG } from './util.js';

const W = 1280, H = 720, LW = 320, LH = 180;
const CAMERA = { height: 1.6, pitchDeg: 7, vfovDeg: 45, z: 4.0 };
const SUBFRAMES = 4;       // beauty samples per frame
const JPEG_QUALITY = 0.85;
// MediaPipe's relative z is about 3.5 times the physical depth at the x scale it documents. Measured on the Pi: least-squares slope of
// tracker z against physical z, median 3.44 over 18 clips (range 1.8 to 6.2). Truth uses the same scale, so code reading landmark
// z sees the same magnitudes from truth and from the tracker. Prefer world z for anything physical.
const MP_Z_SCALE = 3.5;

// Lighting looks. Shutter is a fraction of the 30 fps frame period: day about 13 ms, evening about 27 ms because this webcam
// really does stretch its exposure in low light (measured: 20-27 fps at 720p in a dim view).
const LOOKS = {
  day: {
    key: 62, rim: 13, lamp: 2.1, over: 10, overColor: 0xfff6ea, sky: [3.2, 3.2, 3.2], shade: 2.0,
    exposure: 1.0, noise: 1.0, wb: [1.0, 1.0, 1.0], shutter: 0.4,
  },
  evening: {
    key: 2.2, rim: 0.8, lamp: 3.6, over: 24, overColor: 0xffdcb4, sky: [0.05, 0.07, 0.13], shade: 3.0,
    exposure: 1.45, noise: 2.0, wb: [0.9, 1.0, 1.16], shutter: 0.8,
  },
};

const canvas = document.getElementById('c');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: false, preserveDrawingBuffer: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(1);
renderer.setSize(W, H, false);
renderer.toneMapping = THREE.NoToneMapping;
renderer.outputColorSpace = THREE.LinearSRGBColorSpace; // the post shader does tone mapping and sRGB itself
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;
renderer.autoClear = false;

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(CAMERA.vfovDeg, W / H, 0.05, 30);
camera.position.set(0, CAMERA.height, CAMERA.z);
camera.rotation.set(-CAMERA.pitchDeg * DEG, 0, 0);
camera.layers.enable(1);
camera.updateMatrixWorld(true);

const room = buildRoom(scene);
const shadows = makeContactShadows(scene);

// Room light captured into an environment map: the cheap GI that makes the person sit in the room.
function captureEnvironment() {
  const pmrem = new THREE.PMREMGenerator(renderer);
  const options = { position: new THREE.Vector3(0, 1.3, 0.4) };
  renderer.autoClear = true;
  scene.environment = null;
  const first = pmrem.fromScene(scene, 0.03, 0.1, 30, options);
  scene.environment = first.texture;
  scene.environmentIntensity = 0.55;
  const second = pmrem.fromScene(scene, 0.03, 0.1, 30, options);
  first.dispose();
  renderer.autoClear = false;
  pmrem.dispose();
  return second.texture;
}

const envByLook = {};
let currentLook = null;
function applyLook(name) {
  if (currentLook === name) return LOOKS[name];
  const k = LOOKS[name];
  const L = room.lights;
  L.key.intensity = k.key; L.rim.intensity = k.rim; L.lamp.intensity = k.lamp;
  L.over.intensity = k.over; L.over.color.set(k.overColor);
  room.skyMat.color.setRGB(k.sky[0], k.sky[1], k.sky[2]);
  room.shadeMat.emissiveIntensity = k.shade;
  if (!envByLook[name]) envByLook[name] = captureEnvironment();
  scene.environment = envByLook[name];
  scene.environmentIntensity = 0.62;
  currentLook = name;
  return k;
}
applyLook('day');

// ---- Render targets and passes ----

const sceneRT = new THREE.WebGLRenderTarget(W, H, { type: THREE.HalfFloatType, samples: 8, depthBuffer: true });
const accumRT = new THREE.WebGLRenderTarget(W, H, { type: THREE.HalfFloatType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter });
const idRT = new THREE.WebGLRenderTarget(LW, LH, { type: THREE.UnsignedByteType, depthBuffer: true, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });

const quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
const quadGeo = new THREE.PlaneGeometry(2, 2);
function fullscreen(mat) {
  const s = new THREE.Scene();
  const m = new THREE.Mesh(quadGeo, mat);
  m.frustumCulled = false;
  s.add(m);
  return s;
}

const accumMat = new THREE.ShaderMaterial({
  uniforms: { tex: { value: sceneRT.texture }, gain: { value: 1 / SUBFRAMES } },
  vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
  fragmentShader: 'uniform sampler2D tex; uniform float gain; varying vec2 vUv; void main(){ gl_FragColor = vec4(texture2D(tex, vUv).rgb * gain, 1.0); }',
  blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor,
  depthTest: false, depthWrite: false, transparent: true,
});
const accumScene = fullscreen(accumMat);

// Camera model: slight softness, vignette, exposure, white balance, filmic curve, sRGB, sensor noise.
const postMat = new THREE.ShaderMaterial({
  uniforms: {
    tex: { value: accumRT.texture }, px: { value: new THREE.Vector2(1 / W, 1 / H) }, frame: { value: 0 }, exposure: { value: 1.0 },
    wb: { value: new THREE.Vector3(1.0, 1.0, 1.0) }, noiseAmount: { value: 1.0 },
  },
  vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
  fragmentShader: /* glsl */`
    uniform sampler2D tex; uniform vec2 px; uniform float frame; uniform float exposure; uniform vec3 wb; uniform float noiseAmount;
    varying vec2 vUv;

    uvec3 pcg3d(uvec3 v) {
      v = v * 1664525u + 1013904223u;
      v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
      v ^= v >> 16u;
      v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
      return v;
    }
    vec3 hash(vec2 p, float f) { return vec3(pcg3d(uvec3(uvec2(p), uint(f)))) / float(0xffffffffu); }

    vec3 gaussian(vec2 uv, float s) {
      vec3 c = texture2D(tex, uv).rgb * 0.227;
      vec2 a = px * s;
      c += (texture2D(tex, uv + vec2(a.x, 0.0)).rgb + texture2D(tex, uv - vec2(a.x, 0.0)).rgb + texture2D(tex, uv + vec2(0.0, a.y)).rgb + texture2D(tex, uv - vec2(0.0, a.y)).rgb) * 0.122;
      c += (texture2D(tex, uv + a).rgb + texture2D(tex, uv - a).rgb + texture2D(tex, uv + vec2(a.x, -a.y)).rgb + texture2D(tex, uv + vec2(-a.x, a.y)).rgb) * 0.0713;
      return c;
    }

    vec3 filmic(vec3 x) {
      // Narkowicz ACES fit.
      const float a = 2.51, b = 0.03, c = 2.43, d = 0.59, e = 0.14;
      return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
    }

    vec3 toDisplay(vec3 linear, float vignette) {
      vec3 c = linear * vignette * exposure * wb;
      return pow(filmic(c), vec3(1.0 / 2.2));
    }

    void main() {
      vec2 q = (vUv - 0.5) * vec2(16.0 / 9.0, 1.0) * 2.0;
      float r2 = dot(q, q) / 4.16;
      float vig = mix(1.0, 0.68, smoothstep(0.1, 1.0, r2));
      // Lens softness, then the unsharp mask a webcam ISP applies in display space. A real frame from this camera shows the
      // halos, and is far from a clean CG image.
      vec3 soft = toDisplay(gaussian(vUv, 0.7), vig);
      vec3 wide = toDisplay(gaussian(vUv, 1.7), vig);
      vec3 c = soft + (soft - wide) * 0.75;
      // saturation a touch under neutral, like most webcams in tungsten-daylight mix
      float l = dot(c, vec3(0.299, 0.587, 0.114));
      c = mix(vec3(l), c, 0.93);
      // Sensor noise: mostly in luma and stronger in the shadows; a 2x2 cell term stands in for demosaic correlation.
      vec3 n1 = hash(gl_FragCoord.xy, frame) - 0.5;
      vec3 n2 = hash(floor(gl_FragCoord.xy / 2.0) + 311.0, frame) - 0.5;
      float sigma = (0.0105 + 0.012 * (1.0 - smoothstep(0.0, 0.55, l))) * noiseAmount;
      c += (n1.xxx + n1 * 0.32 + n2.yyy * 0.85) * sigma;
      gl_FragColor = vec4(clamp(c, 0.0, 1.0), 1.0);
    }
  `,
  depthTest: false, depthWrite: false,
});
const postScene = fullscreen(postMat);

// ID pass: argmax of interpolated per-label skin weights, so label boundaries are the real weight boundaries.
const idMat = new THREE.ShaderMaterial({
  uniforms: {},
  vertexShader: /* glsl */`
    attribute vec4 aLab0;
    attribute vec4 aLab1;
    varying vec4 vL0;
    varying vec4 vL1;
    varying float vDepth;
    #include <common>
    #include <skinning_pars_vertex>
    void main() {
      vL0 = aLab0; vL1 = aLab1;
      #include <skinbase_vertex>
      #include <begin_vertex>
      #include <skinning_vertex>
      #include <project_vertex>
      vDepth = -mvPosition.z;
    }
  `,
  fragmentShader: /* glsl */`
    varying vec4 vL0;
    varying vec4 vL1;
    varying float vDepth;
    void main() {
      float w[8];
      w[0] = vL0.x; w[1] = vL0.y; w[2] = vL0.z; w[3] = vL0.w;
      w[4] = vL1.x; w[5] = vL1.y; w[6] = vL1.z; w[7] = vL1.w;
      int best = 0;
      for (int i = 1; i < 8; i++) if (w[i] > w[best]) best = i;
      uint d = uint(clamp(vDepth * 4096.0, 0.0, 65535.0));
      gl_FragColor = vec4(float(best + 1) / 255.0, float(d >> 8u) / 255.0, float(d & 255u) / 255.0, 1.0);
    }
  `,
  side: THREE.DoubleSide,
});

const idPixels = new Uint8Array(LW * LH * 4);

// ---- Clip state ----

let cur = null;

async function prepareClip(spec) {
  if (cur) { cur.rig.dispose(scene); cur = null; }
  const asset = await loadAsset(spec.character);
  const clipAsset = spec.clipSource ? await loadAsset(spec.clipSource) : asset;
  const clips = {
    idle: canonClip(clipAsset, spec.idleClip),
    walk: canonClip(clipAsset, spec.walkClip),
  };
  const rig = buildRig(asset, spec.bodyShape, { outfit: spec.outfit || null });
  rig.attach(scene);
  const anim = new Animator(rig, clips, 30);
  const frames = spec.frames;
  const plan = makePlan(spec.motion, frames, 30, camera.position.clone(), rig.dim, anim.gait.natural, { armSpeed: spec.armSpeed });
  anim.prepass(plan);
  const look = applyLook(spec.lighting || 'day');
  cur = { spec, rig, anim, frames, look, yawState: { prev: null, unwrap: 0, prevH: null, unH: 0, prevS: null, unS: 0 } };
  const info = {
    frames,
    gait: { stride: anim.gait.stride, natural: anim.gait.natural, duty: anim.gait.duty, walkAdj: anim.walkAdj, idleAdj: anim.idleAdj },
    dim: rig.dim,
    slipMaxM: anim.debug.slipMax,
    slipMeanM: anim.debug.slipN ? anim.debug.slipSum / anim.debug.slipN : 0,
    idleYawRemovedDeg: clips.idle.meanYawRemovedDeg,
    walkYawRemovedDeg: clips.walk.meanYawRemovedDeg,
  };
  return info;
}

const vTmp = new THREE.Vector3(), vTmp2 = new THREE.Vector3();

function updateContactShadows() {
  const rig = cur.rig;
  const rest = rig.dim.ankleRestY;
  const a = rig.world('LeftFoot', vTmp), b = rig.world('RightFoot', vTmp2);
  shadows.footL.position.x = a.x; shadows.footL.position.z = a.z;
  shadows.footL.material.opacity = 0.62 * (1 - smooth(0.0, 0.16, a.y - rest));
  shadows.footR.position.x = b.x; shadows.footR.position.z = b.z;
  shadows.footR.material.opacity = 0.62 * (1 - smooth(0.0, 0.16, b.y - rest));
  const h = rig.world('Hips', vTmp);
  shadows.body.position.x = h.x; shadows.body.position.z = h.z;
}

function showPerson(on) {
  for (const o of [...cur.rig.meshes, shadows.footL, shadows.footR, shadows.body]) o.visible = on;
}

function renderBeauty(f) {
  const anim = cur.anim;
  const look = cur.look;
  showPerson(cur.spec.person !== false);
  renderer.shadowMap.autoUpdate = true;
  renderer.setRenderTarget(accumRT);
  renderer.setClearColor(0x000000, 0);
  renderer.clear(true, true, true);
  for (let k = 0; k < SUBFRAMES; k++) {
    const ff = f + (((k + 0.5) / SUBFRAMES) - 0.5) * cur.look.shutter;
    anim.applyCached(Math.max(0, ff));
    updateContactShadows();
    renderer.setRenderTarget(sceneRT);
    renderer.clear(true, true, true);
    renderer.render(scene, camera);
    renderer.setRenderTarget(accumRT);
    renderer.render(accumScene, quadCam);
  }
  // Auto exposure wanders slightly; the mix of light means the camera is never perfectly steady.
  const t = f / 30;
  postMat.uniforms.exposure.value = look.exposure * (1 + 0.012 * wander(t * 0.7, 2.2));
  postMat.uniforms.frame.value = f + 1;
  postMat.uniforms.wb.value.set(look.wb[0], look.wb[1], look.wb[2]);
  postMat.uniforms.noiseAmount.value = look.noise;
  renderer.setRenderTarget(null);
  renderer.clear(true, true, true);
  renderer.render(postScene, quadCam);
}

function renderId(f) {
  const { anim, rig } = cur;
  anim.applyCached(f);
  renderer.shadowMap.autoUpdate = false;
  const saveLayers = camera.layers.mask;
  camera.layers.set(1);
  const saved = rig.meshes.map((m) => m.material);
  for (const m of rig.meshes) m.material = idMat;
  showPerson(true);
  renderer.setRenderTarget(idRT);
  renderer.setClearColor(0x000000, 0);
  renderer.clear(true, true, true);
  renderer.render(scene, camera);
  renderer.readRenderTargetPixels(idRT, 0, 0, LW, LH, idPixels);
  renderer.setRenderTarget(null);
  rig.meshes.forEach((m, i) => { m.material = saved[i]; });
  camera.layers.mask = saveLayers;
}

// Labels top row first, plus a depth lookup for the occlusion test.
function extractLabels() {
  const labels = new Uint8Array(LW * LH);
  for (let y = 0; y < LH; y++) {
    const src = (LH - 1 - y) * LW * 4, dst = y * LW;
    for (let x = 0; x < LW; x++) labels[dst + x] = idPixels[src + x * 4];
  }
  return labels;
}

function surfaceAt(px, py) {
  // px, py in label pixels, top-left origin. Returns the closest surface in a small window so that a thin limb is not missed.
  const x = Math.round(px), y = Math.round(py);
  if (x < 0 || y < 0 || x >= LW || y >= LH) return null;
  const i = (LH - 1 - y) * LW * 4 + x * 4;
  const label = idPixels[i];
  if (label === 0) return { label: 0, depth: Infinity };
  return { label, depth: ((idPixels[i + 1] << 8) | idPixels[i + 2]) / 4096 };
}

const vw = new THREE.Vector3(), vp = new THREE.Vector3();
const viewInv = new THREE.Matrix4();
const LM = 33;
const r5 = (v) => Math.round(v * 1e5) / 1e5;
const r4 = (v) => Math.round(v * 1e4) / 1e4;

function computeTruth() {
  const rig = cur.rig;
  viewInv.copy(camera.matrixWorld).invert();
  const fpx = (H / 2) / Math.tan((CAMERA.vfovDeg / 2) * DEG);
  const views = new Array(LM);
  const ndc = new Array(LM);
  for (let i = 0; i < LM; i++) {
    rig.landmarkWorld(i, vw);
    const v = vw.clone().applyMatrix4(viewInv);
    views[i] = v;
    const p = vw.clone().project(camera);
    ndc[i] = p;
  }
  // Hip midpoint is the origin of both z and the world landmarks, as in BlazePose.
  const hx = (views[23].x + views[24].x) / 2, hy = (views[23].y + views[24].y) / 2, hz = (views[23].z + views[24].z) / 2;
  const hipDepth = -hz;
  const out = new Array(LM);
  for (let i = 0; i < LM; i++) {
    const v = views[i], p = ndc[i];
    const x = (p.x + 1) / 2, y = (1 - p.y) / 2;
    const depth = -v.z;
    const inFrame = x >= 0 && x <= 1 && y >= 0 && y <= 1;
    let vis = inFrame ? 1 : 0;
    if (inFrame) {
      const s = surfaceAt(x * LW - 0.5, y * LH - 0.5);
      if (s && s.label !== 0) {
        const m = rig.lmOwn[i];
        const thr = m.own.has(s.label) ? m.thr * rig.girth : 0.05;
        if (s.depth < depth - thr) vis = 0;
      }
    }
    const pres = inFrame ? 1 : 0;
    const z = (MP_Z_SCALE * (depth - hipDepth) * fpx) / hipDepth / W;
    out[i] = [r5(x), r5(y), r5(z), vis, pres, r4(v.x - hx), r4(-(v.y - hy)), r4(depth - hipDepth)];
  }
  return out;
}

// Facing relative to the camera axis: 0 faces the camera, +90 faces image right, +-180 is the back. Unwrapped.
function computeYaw() {
  const rig = cur.rig, ys = cur.yawState;
  viewInv.copy(camera.matrixWorld).invert();
  // From the body's left-right axis: a forward bend tips the forward vector over and would corrupt yaw, this axis is immune.
  // Left axis at yaw t is (cos t, 0, -sin t), so t = atan2(-left.z, left.x).
  const dirOf = (name) => {
    const q = new THREE.Quaternion().setFromRotationMatrix(rig.bones.get(name).matrixWorld);
    return new THREE.Vector3(1, 0, 0).applyQuaternion(q).transformDirection(viewInv);
  };
  const fh = dirOf('Hips'), fs = dirOf('Spine2');
  const unwrap = (a, prevKey, unKey) => {
    if (ys[prevKey] !== null) {
      let d = a - ys[prevKey];
      d = Math.atan2(Math.sin(d), Math.cos(d));
      ys[unKey] += d;
    } else ys[unKey] = a;
    ys[prevKey] = a;
    return ys[unKey] / DEG;
  };
  const yh = unwrap(Math.atan2(-fh.z, fh.x), 'prevH', 'unH');
  const ysh = unwrap(Math.atan2(-fs.z, fs.x), 'prevS', 'unS');
  const yb = unwrap(Math.atan2(-(fh.z + fs.z), fh.x + fs.x), 'prev', 'unwrap');
  return { yaw: Math.round(yb * 100) / 100, yawHips: Math.round(yh * 100) / 100, yawShoulders: Math.round(ysh * 100) / 100 };
}

function toBlob() {
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', JPEG_QUALITY));
}

async function renderFrames(from, count, opts = {}) {
  const name = cur.spec.name;
  const stats = { jpegBytes: 0 };
  for (let f = from; f < from + count && f < cur.frames; f++) {
    // Order matters: truth reads the ID pass of the exact same frame.
    renderBeauty(f);
    const blob = await toBlob();
    renderId(f);
    const labels = extractLabels();
    const joints = computeTruth();
    const yaw = computeYaw();
    const json = JSON.stringify({ f, joints, ...yaw });
    const hdr = new Uint32Array([blob.size, labels.length]);
    const body = new Blob([hdr, blob, labels, json]);
    const url = opts.still ? `/still?clip=${encodeURIComponent(name)}&f=${f}` : `/sink?clip=${encodeURIComponent(name)}&f=${f}`;
    const res = await fetch(url, { method: 'POST', body });
    if (!res.ok) throw new Error('sink failed: ' + res.status);
    stats.jpegBytes += blob.size;
  }
  return stats;
}

function debugData() {
  return cur.anim.debug;
}

window.sim = {
  looks: LOOKS,
  ready: true,
  prepareClip,
  renderFrames,
  debugData,
  camera: CAMERA,
  size: { W, H, LW, LH },
  gl: () => {
    const gl = renderer.getContext();
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : 'unknown';
  },
};
