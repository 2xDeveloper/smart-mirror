// WebGL2 renderer. Passes: probe (scene light), occluders (depth only), garments, velocity (only while moving),
// composite over the mirrored camera image (camera-matched softness and motion blur, grain, picture filter).
import { GARMENT_VS, GARMENT_FS, DEPTH_VS, DEPTH_FS, SHADOW_VS, SHADOW_FS, FS_TRI_VS, PROBE_FS, COMPOSITE_FS, VEL_VS, VEL_FS } from './shaders.js';
import { makeFabricMap, makeFoldMaps, makeTopFoldMap } from './textures.js';
import { STRIDE } from '../garments/tube.js';

const MAX_VERTS = 16000;
const MAX_INDICES = 72000;
const MAX_INTERNAL = 1280;
const VEL_DIV = 4;          // velocity target is 1/4 x 1/4 of the garment layer
const VEL_RANGE = 0.16;     // largest blur vector encoded, in screen uv
const SHUTTER_MS = 40;      // assumed exposure of a webcam indoors (auto exposure stretches it in dim rooms)

// Material response. Item `material` in catalog.js picks one (unknown names fall back to cotton). One material per draw call:
// a shoe with a leather upper and a rubber sole is two draws.
//   transfer: how much real camera shading (folds, room shadows) is carried   normal: fabric normal-map strength
//   sheen: grazing sheen   mottle: low-frequency unevenness   wrap: soft wrap of the light (cloth is soft, leather is not)
//   spec, gloss: highlight strength and tightness   fuzz: soft bright rim (fleece, suede)   map: tiling fabric map in textures.js
//   real: scanned fabric (web/assets/real/fabrics/<real>/pack.png, see docs/garments.md). Its b channel is the scan's own unevenness
//   (rMottle 2 = exactly as scanned), rg its normal (rNormal strength). The procedural `map` is used while the scan loads, if it is
//   missing, and for materials that name no scan. A catalog item may name another scan in `fabric` (heather tee, black denim).
export const MATERIALS = {
  // cotton spec: a broad 2-3% surface sheen, independent of the dye, so a black tee shows its folds as soft grey like on camera
  cotton:  { transfer: 0.62, normal: 0.22, sheen: 0.010, mottle: 0.020, wrap: 0.50, spec: 0.018, gloss: 3, fuzz: 0,     map: 'cotton',  real: 'jersey',      rNormal: 0.30, rMottle: 1.6 },
  oxford:  { transfer: 0.60, normal: 0.25, sheen: 0.012, mottle: 0.06,  wrap: 0.45, spec: 0,    gloss: 8,  fuzz: 0,     map: 'oxford',  real: 'poplin',      rNormal: 0.30, rMottle: 1.8 },
  denim:   { transfer: 0.50, normal: 0.55, sheen: 0.030, mottle: 0.34,  wrap: 0.35, spec: 0,    gloss: 8,  fuzz: 0,     map: 'denim',   real: 'denim_indigo', rNormal: 0.45, rMottle: 1.0 },
  twill:   { transfer: 0.55, normal: 0.30, sheen: 0.020, mottle: 0.10,  wrap: 0.40, spec: 0,    gloss: 8,  fuzz: 0,     map: 'twill',   real: 'poplin',      rNormal: 0.35, rMottle: 2.0 },
  canvas:  { transfer: 0.50, normal: 0.40, sheen: 0.010, mottle: 0.12,  wrap: 0.40, spec: 0,    gloss: 8,  fuzz: 0,     map: 'canvas' },
  fleece:  { transfer: 0.55, normal: 0.12, sheen: 0,     mottle: 0.06,  wrap: 0.70, spec: 0,    gloss: 8,  fuzz: 0.10,  map: 'fleece',  real: 'heather',     rNormal: 0.25, rMottle: 1.2 },
  rib:     { transfer: 0.55, normal: 0.45, sheen: 0,     mottle: 0.04,  wrap: 0.55, spec: 0,    gloss: 8,  fuzz: 0.02,  map: 'rib' },
  suede:   { transfer: 0.45, normal: 0.15, sheen: 0,     mottle: 0.12,  wrap: 0.45, spec: 0,    gloss: 8,  fuzz: 0.06,  map: 'fleece' },
  leather: { transfer: 0.35, normal: 0.18, sheen: 0,     mottle: 0.08,  wrap: 0.20, spec: 0.16, gloss: 28, fuzz: 0,     map: 'leather', real: 'leather',     rNormal: 0.30, rMottle: 1.0 },
  mesh:    { transfer: 0.40, normal: 0.60, sheen: 0.010, mottle: 0.20,  wrap: 0.40, spec: 0,    gloss: 8,  fuzz: 0,     map: 'mesh' },
  rubber:  { transfer: 0.30, normal: 0.05, sheen: 0,     mottle: 0.03,  wrap: 0.25, spec: 0.08, gloss: 16, fuzz: 0,     map: 'rubber',  real: 'rubber',      rNormal: 0.10, rMottle: 0.4 },
};
// Real tile sizes in metres (mean of width and height), as published by Poly Haven. ambientCG gives no size for its two scans, so 0.5 m
// is assumed.
const FABRIC_TILE_M = {
  jersey: 0.264, heather: 0.273, denim_indigo: 0.271, denim_light: 0.271, denim_black: 0.254, poplin: 0.286, leather: 0.30,
  leather_black: 0.5, rubber: 0.5,
};
const FABRIC_DIR = new URL('../../../assets/real/fabrics/', import.meta.url).href;
export function materialOf(name) { return MATERIALS[name] || MATERIALS.cotton; }

// Picture filters (whole image: camera and garments). Order is the order a UI should show them in.
export const FILTERS = ['natural', 'warm', 'cool', 'film', 'mono'];
const FILTER_LOOK = {
  //        colour matrix rows (r, g, b)                       contrast pivot  lift   sat   vignette grain
  natural: { m: [1, 0, 0, 0, 1, 0, 0, 0, 1],                    c: 1.00, p: 0.50, l: 0,     s: 1.00, v: 0,    g: 0 },
  warm:    { m: [1.06, 0.02, 0, 0, 1.0, 0, 0, -0.02, 0.88],     c: 1.02, p: 0.45, l: 0,     s: 1.06, v: 0.10, g: 0 },
  cool:    { m: [0.93, 0, 0, 0, 0.99, 0.01, 0, 0.02, 1.08],     c: 1.03, p: 0.50, l: 0,     s: 0.96, v: 0.10, g: 0 },
  film:    { m: [1.03, 0.02, -0.02, 0, 1.0, 0.01, -0.02, 0.04, 0.94], c: 1.10, p: 0.42, l: 0.045, s: 0.82, v: 0.24, g: 0.010 },
  mono:    { m: [1, 0, 0, 0, 1, 0, 0, 0, 1],                    c: 1.12, p: 0.45, l: 0.02,  s: 0,    v: 0.18, g: 0.008 },
};
const LOOK_KEYS = 15; // 9 matrix + c p l s v g

export class Renderer {
  constructor(canvas) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl2', {
      alpha: false, antialias: false, depth: false, stencil: false, powerPreference: 'high-performance',
      preserveDrawingBuffer: false, desynchronized: false,
    });
    if (!gl) throw new Error('WebGL2 is not available');
    this.gl = gl;
    this.vertices = new Float32Array(MAX_VERTS * STRIDE);
    this.indices = new Uint16Array(MAX_INDICES);
    this.vertexCount = 0;
    this.indexCount = 0;
    this.drawCalls = 0;
    this.quality = 0;
    this.renderScale = 1;
    this.mirror = true;
    this.frame = 0;
    this.camW = 0; this.camH = 0; this.rotate = 0;
    this.hasMask = false;
    this.maskW = 0; this.maskH = 0;
    this.lost = false;
    // Motion blur state: previous vertex positions (camera px) and the per-vertex attribute uploaded as aPrev.
    this.prevXY = new Float32Array(MAX_VERTS * 2);
    this.prevAttr = new Float32Array(MAX_VERTS * 2);
    this.prevN = -1;
    this.layoutChanged = true;
    this.motionMax = 0;
    this.motionOn = false;
    this.motionDt = 33;      // ms between camera frames; tryon.js sets it from the body model each bundle
    this.motionGain = 1;     // tune: 0 turns the motion blur off
    // Look tuning (exposure refs, transfer limits); exposed for the dev tools.
    this.tune = {
      whiteRef: 0.75, roomRef: 0.30, gain: 1.0,       // exposure: white patch reflectance, room reflectance, gain
      fineLimit: 0.30, midLimit: 0.45, chroma: 0.018, designBias: 0.5,   // transfer limits in stops
      topFalloff: 0.22,                                                  // overhead light: a top's belly this much darker than its chest (linear)
      // Camera match. In the webcam picture (1024x768 view) a flat wall has a high-pass noise of only 0.3-0.5 levels because the webcam
      // denoises, and real fabric 2.3-2.5 levels, so the grain has to stay low. soft: garment edges as soft as the picture's own edges.
      // inner: the inside of a sleeve or hem opening is lit by the room through the opening, so it must not be too dark.
      inner: 0.55, shoulder: 0.86, soft: 0.9,
      grain: 0.004, grainDark: 0.002,
      handCheck: 1,   // arm/hand occluders cut only where the camera does not see the real shirt
    };
    this.axis = new Float32Array(4);
    this.halfW = new Float32Array(2);
    this.zone = new Float32Array(4);
    this.armSeg = new Float32Array(16);  // forearm / hand shadow casters
    this.armInf = new Float32Array(16);
    this.skinSeen = 0;   // tracked bundles with the face seen (skin probe 7 valid from 2)
    this.skinBlend = 0;  // 1 while the face is seen: probe 7 updates; 0 freezes it
    // Filter: current values eased toward the target over filterFadeMs.
    this.filterName = 'natural';
    this.filterFadeMs = 260;
    this.lookFrom = lookArray('natural');
    this.lookTo = lookArray('natural');
    this.lookCur = lookArray('natural');
    this.lookT0 = 0;
    this.gradeM = new Float32Array(9);
    canvas.addEventListener('webglcontextlost', this._onLost = (e) => { e.preventDefault(); this.lost = true; });
    this._init();
  }

  _init() {
    const gl = this.gl;
    this.pGarment = program(gl, GARMENT_VS, GARMENT_FS);
    this.pDepth = program(gl, DEPTH_VS, DEPTH_FS);
    this.pShadow = program(gl, SHADOW_VS, SHADOW_FS);
    this.pProbe = program(gl, FS_TRI_VS, PROBE_FS);
    this.pComposite = program(gl, FS_TRI_VS, COMPOSITE_FS);
    this.pVel = program(gl, VEL_VS, VEL_FS);

    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    this.vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.bufferData(gl.ARRAY_BUFFER, this.vertices.byteLength, gl.DYNAMIC_DRAW);
    const st = STRIDE * 4;
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, st, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, st, 12);
    gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 2, gl.FLOAT, false, st, 24);
    gl.enableVertexAttribArray(3); gl.vertexAttribPointer(3, 4, gl.FLOAT, false, st, 32);
    this.prevVbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.prevVbo);
    gl.bufferData(gl.ARRAY_BUFFER, this.prevAttr.byteLength, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(4); gl.vertexAttribPointer(4, 2, gl.FLOAT, false, 8, 0);
    this.ibo = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, this.indices.byteLength, gl.DYNAMIC_DRAW);
    this.emptyVao = gl.createVertexArray();
    gl.bindVertexArray(null);

    // Camera texture is created on first frame.
    this.camTex = gl.createTexture();
    this.maskTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.maskTex);
    texParams(gl, gl.LINEAR, gl.LINEAR, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 1, 1, 0, gl.RED, gl.UNSIGNED_BYTE, new Uint8Array(1));

    // Probe target: 8x1 RGBA8 (see PROBE_FS).
    this.probeTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.probeTex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 8, 1);
    texParams(gl, gl.NEAREST, gl.NEAREST, gl.CLAMP_TO_EDGE);
    this.probeFbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.probeFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.probeTex, 0);
    gl.clearColor(0.4, 0.4, 0.4, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.probePts = new Float32Array([0.5, 0.5, 0.5, 0.5, 0.45, 0.5, 0.55, 0.5, 0.5, 0.5, 0.45, 0.6, 0.55, 0.6, 0.5, 0.5]);

    // Fabric maps are made on first use; fold maps now. Real scans load in the background (_realFabric).
    this.fabricTex = {};
    this.realTex = {};
    this.assetsChanged = false;
    const fold = makeFoldMaps();
    this.foldTex = dataTexture(gl, fold.size, fold.data);
    this.foldHTex = dataTexture(gl, fold.size, fold.heights);
    this.resize(this.canvas.clientWidth || 1280, this.canvas.clientHeight || 720, 1);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
  }

  _fabric(name) {
    const map = materialOf(name).map;
    let t = this.fabricTex[map];
    if (!t) {
      const m = makeFabricMap(map);
      t = this.fabricTex[map] = dataTexture(this.gl, m.size, m.data);
    }
    return t;
  }

  // Real scanned fabric for a draw: the item's own scan (`fabric`) or the material's. Loads once in the background
  // (fetch + createImageBitmap off the main thread, one 512 px RGBA texture with mipmaps, about 1.4 MB of GPU memory). Returns the
  // texture entry, or null while it loads or if it failed (the caller then uses the procedural map).
  _realFabric(material, fabric) {
    const name = fabric || materialOf(material).real;
    if (!name || !FABRIC_TILE_M[name]) return null;
    let e = this.realTex[name];
    if (!e) { e = this.realTex[name] = { tex: null, ready: false, failed: false, promise: null }; e.promise = this._loadReal(name, e); }
    return e.ready ? e : null;
  }
  async _loadReal(name, e) {
    try {
      const res = await fetch(FABRIC_DIR + name + '/pack.png');
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const bmp = await createImageBitmap(await res.blob(), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
      if (this.lost || this.destroyed) { bmp.close(); return; }
      const gl = this.gl;
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, bmp);
      gl.generateMipmap(gl.TEXTURE_2D);
      texParams(gl, gl.LINEAR_MIPMAP_LINEAR, gl.LINEAR, gl.REPEAT);
      bmp.close();
      e.tex = t; e.tile = FABRIC_TILE_M[name]; e.ready = true;
      this.assetsChanged = true;
    } catch (err) {
      e.failed = true;
      console.warn('[tryon] real fabric ' + name + ' not loaded, using the procedural map:', err && err.message);
    }
  }
  // Starts loading the scans these draws need; resolves when they are in (or failed), at most `ms` later.
  preloadFabrics(list, ms = 4000) {
    const ps = [];
    for (const d of list) {
      if (!d) continue;
      if (d.foldMap === 'top' && !this.topFoldTex) {
        // Slow enough to be a visible hitch (about 20 ms on a desktop PC, more on a Pi), so it is made before the first frame.
        const tf = makeTopFoldMap();
        this.topFoldTex = dataTexture(this.gl, tf.size, tf.data);
        this.topFoldHTex = dataTexture(this.gl, tf.size, tf.heights);
      }
      this._realFabric(d.material, d.fabric);
      const e = this.realTex[d.fabric || materialOf(d.material).real];
      if (e && e.promise) ps.push(e.promise);
    }
    return Promise.race([Promise.all(ps), new Promise((r) => setTimeout(r, ms))]);
  }

  // Motion and light history from the geometry now in `vertices` (tryon.js goto(): the frame before the target), so a jump to a frame
  // renders exactly like live playback: motion blur from the previous frame, light probes measured fresh on the new picture.
  primeHistory(n) {
    const V = this.vertices, P = this.prevXY, A = this.prevAttr;
    for (let i = 0; i < n; i++) { const o = i * STRIDE; P[i * 2] = A[i * 2] = V[o]; P[i * 2 + 1] = A[i * 2 + 1] = V[o + 1]; }
    this.prevN = n; this.layoutChanged = false; this.motionMax = 0;
    this.probeReset = true;
  }

  // cssW, cssH: element size in CSS px. dpr: device pixel ratio.
  resize(cssW, cssH, dpr) {
    this.cssW = cssW; this.cssH = cssH; this.dpr = dpr;
    const pw = Math.max(1, Math.round(cssW * dpr)), ph = Math.max(1, Math.round(cssH * dpr));
    const cap = Math.min(1, MAX_INTERNAL / Math.max(pw, ph)) * this.renderScale;
    const w = Math.max(2, Math.round(pw * cap)), h = Math.max(2, Math.round(ph * cap));
    if (w === this.w && h === this.h && this.fboValid) return;
    this.w = w; this.h = h;
    this.canvas.width = w; this.canvas.height = h;
    this._makeTargets();
  }

  setQuality(q) {
    if (q === this.quality) return;
    this.quality = q;
    this.renderScale = q === 0 ? 1 : q === 1 ? 0.85 : 0.7;
    this.fboValid = false;
    this.resize(this.cssW, this.cssH, this.dpr);
  }

  _makeTargets() {
    const gl = this.gl;
    const w = this.w, h = this.h;
    for (const k of ['layerTex', 'velTex']) if (this[k]) gl.deleteTexture(this[k]);
    for (const k of ['msaaColor', 'depthRb', 'velDepth']) if (this[k]) gl.deleteRenderbuffer(this[k]);
    for (const k of ['msaaFbo', 'layerFbo', 'velFbo']) if (this[k]) gl.deleteFramebuffer(this[k]);
    this.msaaColor = null; this.msaaFbo = null;

    this.layerTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.layerTex);
    const levels = 1 + Math.floor(Math.log2(Math.max(w, h)));
    gl.texStorage2D(gl.TEXTURE_2D, levels, gl.RGBA8, w, h);
    texParams(gl, gl.LINEAR_MIPMAP_LINEAR, gl.LINEAR, gl.CLAMP_TO_EDGE);
    this.layerFbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.layerFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.layerTex, 0);

    const maxS = gl.getParameter(gl.MAX_SAMPLES);
    const samples = this.quality >= 2 ? 0 : Math.min(4, maxS);
    this.depthRb = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, this.depthRb);
    if (samples > 1) {
      gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, gl.DEPTH_COMPONENT24, w, h);
      this.msaaColor = gl.createRenderbuffer();
      gl.bindRenderbuffer(gl.RENDERBUFFER, this.msaaColor);
      gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, gl.RGBA8, w, h);
      this.msaaFbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.msaaFbo);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, this.msaaColor);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, this.depthRb);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        console.warn('[tryon] MSAA framebuffer incomplete, falling back');
        gl.deleteFramebuffer(this.msaaFbo); this.msaaFbo = null;
        gl.deleteRenderbuffer(this.msaaColor); this.msaaColor = null;
        gl.bindRenderbuffer(gl.RENDERBUFFER, this.depthRb);
        gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, w, h);
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.layerFbo);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, this.depthRb);
      }
    } else {
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, w, h);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, this.depthRb);
    }

    // Velocity target: small, mipmapped (the composite reads a coarse level to know the motion just outside a garment edge).
    const vw = Math.max(2, Math.round(w / VEL_DIV)), vh = Math.max(2, Math.round(h / VEL_DIV));
    this.velW = vw; this.velH = vh;
    this.velTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.velTex);
    gl.texStorage2D(gl.TEXTURE_2D, 1 + Math.floor(Math.log2(Math.max(vw, vh))), gl.RGBA8, vw, vh);
    texParams(gl, gl.LINEAR_MIPMAP_LINEAR, gl.LINEAR, gl.CLAMP_TO_EDGE);
    this.velDepth = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, this.velDepth);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, vw, vh);
    this.velFbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.velFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.velTex, 0);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, this.velDepth);
    this.velOk = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    if (!this.velOk) console.warn('[tryon] velocity target incomplete: motion blur off');
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.fboValid = true;
  }

  uploadCamera(bitmap, w, h, rotate) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.camTex);
    const bw = bitmap.width, bh = bitmap.height;
    if (bw !== this.texW || bh !== this.texH) {
      gl.deleteTexture(this.camTex);
      this.camTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this.camTex);
      const levels = 1 + Math.floor(Math.log2(Math.max(bw, bh)));
      gl.texStorage2D(gl.TEXTURE_2D, levels, gl.RGBA8, bw, bh);
      texParams(gl, gl.LINEAR_MIPMAP_LINEAR, gl.LINEAR, gl.CLAMP_TO_EDGE);
      this.texW = bw; this.texH = bh;
      this.probeReset = true;
    }
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
    gl.generateMipmap(gl.TEXTURE_2D);
    this.camW = w; this.camH = h; this.rotate = rotate || 0;
    this.haveCamera = true;
  }

  uploadMask(mask) {
    const gl = this.gl;
    if (!mask) { this.hasMask = false; return; }
    gl.bindTexture(gl.TEXTURE_2D, this.maskTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    if (mask.w !== this.maskW || mask.h !== this.maskH) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, mask.w, mask.h, 0, gl.RED, gl.UNSIGNED_BYTE, mask.data);
      this.maskW = mask.w; this.maskH = mask.h;
    } else {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, mask.w, mask.h, gl.RED, gl.UNSIGNED_BYTE, mask.data);
    }
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    this.hasMask = true;
  }

  // Canvas (design atlas) to a mipmapped texture.
  designTexture(canvas) {
    const gl = this.gl;
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
    gl.generateMipmap(gl.TEXTURE_2D);
    texParams(gl, gl.LINEAR_MIPMAP_LINEAR, gl.LINEAR, gl.CLAMP_TO_EDGE);
    return t;
  }
  deleteTexture(t) { if (t) this.gl.deleteTexture(t); }

  uploadIndices(count) {
    const gl = this.gl;
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ibo);
    gl.bufferSubData(gl.ELEMENT_ARRAY_BUFFER, 0, this.indices, 0, count);
    this.indexCount = count;
    this.layoutChanged = true; // vertex slots moved: no motion history
  }

  // Picture filter: one of FILTERS. Eases over filterFadeMs. Unknown names are ignored. Returns the active name.
  setFilter(name) {
    if (!FILTER_LOOK[name] || name === this.filterName) return this.filterName;
    this.filterName = name;
    this.lookFrom.set(this.lookCur);
    this.lookTo = lookArray(name);
    this.lookT0 = performance.now();
    return name;
  }
  getFilter() { return this.filterName; }

  _coverUniforms() {
    const W = this.camW || 1280, H = this.camH || 720;
    const scr = this.w / this.h, img = W / H;
    const sx = Math.min(1, scr / img), sy = Math.min(1, img / scr);
    const m = this.mirror ? -1 : 1;
    this.sx = sx; this.sy = sy; this.mirrorSign = m;
    this.proj = this.proj || new Float32Array(4);
    this.proj[0] = (2 / (W * sx)) * m;
    this.proj[1] = -2 / (H * sy);
    this.proj[2] = -m / sx;
    this.proj[3] = 1 / sy;
    // rotated-frame uv -> texture uv
    const r = this.rotate;
    this.camXf = this.camXf || new Float32Array(4);
    this.camOff = this.camOff || new Float32Array(2);
    const X = this.camXf, O = this.camOff;
    if (r === 90) { X[0] = 0; X[1] = -1; X[2] = 1; X[3] = 0; O[0] = 0; O[1] = 1; }
    else if (r === 180) { X[0] = -1; X[1] = 0; X[2] = 0; X[3] = -1; O[0] = 1; O[1] = 1; }
    else if (r === 270) { X[0] = 0; X[1] = 1; X[2] = -1; X[3] = 0; O[0] = 1; O[1] = 0; }
    else { X[0] = 1; X[1] = 0; X[2] = 0; X[3] = 1; O[0] = 0; O[1] = 0; }
  }

  // Maps a camera pixel to normalized screen coordinates (0..1), mirrored and cover-fit, for hands-free UI.
  cameraToScreen(x, y, out) {
    this._coverUniforms();
    const nx = (x * this.proj[0] + this.proj[2]);
    const ny = (y * this.proj[1] + this.proj[3]);
    out.x = nx * 0.5 + 0.5;
    out.y = 0.5 - ny * 0.5;
    return out;
  }

  _probePut(i, x, y) {
    const W = this.camW || 1280, H = this.camH || 720;
    const X = this.camXf, O = this.camOff, P = this.probePts;
    const u = Math.max(0.01, Math.min(0.99, x / W)), v = Math.max(0.01, Math.min(0.99, y / H));
    P[i * 2] = X[0] * u + X[2] * v + O[0];
    P[i * 2 + 1] = X[1] * u + X[3] * v + O[1];
  }

  setProbePoints(cx, cy, lx, ly, rx, ry) {
    this._coverUniforms();
    const P = this.probePts;
    P[0] = 0.5; P[1] = 0.5;
    this._probePut(1, cx, cy); this._probePut(2, lx, ly); this._probePut(3, rx, ry);
  }

  // Light probes on the real torso (both sides at shoulder and waist height), the body's centre line for body occlusion,
  // and the front-of-torso zone where real prints sit. Called once per tracked bundle with the BodyModel.
  setLightProbes(body) {
    if (!body || !body.initialized || !(body.pxPerM > 0)) { this.halfW[0] = 0; this.zone[2] = 0; this.armInf.fill(0); this.skinBlend = 0; return; }
    this._coverUniforms();
    const s = body.pxPerM, f = this._pf || (this._pf = {});
    // Skin reference (probe 7): the nose, sampled only while the face is really seen. From behind the tracker still reports a
    // confident face, so the shoulder yaw decides (about 0 rad facing the mirror, about 3 turned away).
    {
      const rel = body.rel;
      const faceSeen = Math.cos(body.yawS || 0) > 0.65 && (!rel || Math.min(rel[0], rel[2], rel[5]) > 0.7);
      if (faceSeen) { this._probePut(7, body.X[0], body.Y[0]); this.skinSeen = Math.min(100, (this.skinSeen || 0) + 1); }
      this.skinBlend = faceSeen ? 1 : 0;
    }
    // Shadow casters: each forearm (elbow -> wrist) and hand (wrist -> index knuckle), weighted by how reliable the joints are.
    {
      const X = body.X, Y = body.Y, Z = body.Z, rel = body.rel;
      const S = this.armSeg, I = this.armInf;
      let i = 0;
      for (let k = 0; k < 2; k++) {
        for (const [a, b, r] of [[13 + k, 15 + k, 0.036], [15 + k, 19 + k, 0.04]]) {
          const w = rel ? Math.min(rel[a], rel[b]) : 1;
          S[i * 4] = X[a]; S[i * 4 + 1] = Y[a]; S[i * 4 + 2] = X[b]; S[i * 4 + 3] = Y[b];
          I[i * 4] = 0.5 * (Z[a] + Z[b]); I[i * 4 + 1] = r * s; I[i * 4 + 2] = w > 0.5 ? Math.min(1, (w - 0.5) * 4) : 0; I[i * 4 + 3] = 0;
          i++;
        }
      }
    }
    const side = (t, k, i0, i1) => {
      body.spineAt(t, f);
      const a = body.torsoAAt(t) * s * k;
      this._probePut(i0, f.x - f.sx * a, f.y - f.sy * a);
      this._probePut(i1, f.x + f.sx * a, f.y + f.sy * a);
      return a / k;
    };
    // Probe 2/5 is the person's right (image left when they face the camera), as before: only the left/right balance matters.
    const aS = side(0.82, 0.6, 2, 3);
    const aW = side(0.3, 0.6, 5, 6);
    // Fix image-left/right order whatever the facing: compare x of the two points.
    for (const [i, j] of [[2, 3], [5, 6]]) {
      const P = this.probePts;
      const xi = this.camXf[0] * P[i * 2] + this.camXf[1] * P[i * 2 + 1], xj = this.camXf[0] * P[j * 2] + this.camXf[1] * P[j * 2 + 1];
      if (xi > xj) { const a = P[i * 2], b = P[i * 2 + 1]; P[i * 2] = P[j * 2]; P[i * 2 + 1] = P[j * 2 + 1]; P[j * 2] = a; P[j * 2 + 1] = b; }
    }
    this.axis[0] = body.Hx; this.axis[1] = body.Hy; this.axis[2] = body.Sx; this.axis[3] = body.Sy;
    const sideLen = Math.hypot(body.sideSx, body.sideSy);
    this.halfW[0] = Math.max(1, body.torsoAAt(0.05) * s * sideLen);
    this.halfW[1] = Math.max(1, Math.max(aS, body.shoulderHalf * s * 0.86) * sideLen);
    // Print zone: front centre of the real torso from chest to belly.
    body.spineAt(0.55, f);
    const A = body.torsoAAt(0.55) * s;
    const B = A * 0.7;
    const len = Math.hypot(body.Sx - body.Hx, body.Sy - body.Hy);
    this.zone[0] = f.x + f.fx * B; this.zone[1] = f.y + f.fy * B;
    this.zone[2] = Math.max(8, 0.62 * A * Math.max(0.35, Math.hypot(f.sx, f.sy)));
    this.zone[3] = Math.max(8, 0.36 * len);
  }

  // Per-vertex previous positions for the velocity pass. A redraw of the same geometry keeps the last motion.
  _updateMotion(n) {
    const gl = this.gl, V = this.vertices, P = this.prevXY, A = this.prevAttr;
    if (this.layoutChanged || n !== this.prevN) {
      for (let i = 0; i < n; i++) { const o = i * STRIDE; P[i * 2] = A[i * 2] = V[o]; P[i * 2 + 1] = A[i * 2 + 1] = V[o + 1]; }
      this.layoutChanged = false; this.prevN = n; this.motionMax = 0;
      gl.bindBuffer(gl.ARRAY_BUFFER, this.prevVbo);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, A, 0, n * 2);
      return;
    }
    let changed = false;
    for (let i = 0; i < n; i += 7) { const o = i * STRIDE; if (V[o] !== P[i * 2] || V[o + 1] !== P[i * 2 + 1]) { changed = true; break; } }
    if (!changed) return;
    const jump = 0.2 * Math.max(this.camW || 1280, this.camH || 720), jump2 = jump * jump;
    let max2 = 0;
    for (let i = 0; i < n; i++) {
      const o = i * STRIDE, x = V[o], y = V[o + 1];
      let px = P[i * 2], py = P[i * 2 + 1];
      const dx = x - px, dy = y - py, d2 = dx * dx + dy * dy;
      if (d2 > jump2) { px = x; py = y; } else if (d2 > max2) max2 = d2;
      A[i * 2] = px; A[i * 2 + 1] = py;
      P[i * 2] = x; P[i * 2 + 1] = y;
    }
    this.motionMax = Math.sqrt(max2);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.prevVbo);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, A, 0, n * 2);
  }

  _easeLook() {
    const t = this.filterFadeMs > 0 ? Math.min(1, (performance.now() - this.lookT0) / this.filterFadeMs) : 1;
    const e = t * t * (3 - 2 * t);
    const C = this.lookCur, F = this.lookFrom, T = this.lookTo;
    for (let i = 0; i < LOOK_KEYS; i++) C[i] = F[i] + (T[i] - F[i]) * e;
    // rows -> column-major mat3
    const M = this.gradeM;
    M[0] = C[0]; M[3] = C[1]; M[6] = C[2];
    M[1] = C[3]; M[4] = C[4]; M[7] = C[5];
    M[2] = C[6]; M[5] = C[7]; M[8] = C[8];
    return t < 1;
  }

  // drawList: array of {first, count, design, material, blackLift, zBias, shadowFirst, shadowCount}. occl: {first, count}.
  render(drawList, drawCount, occlFirst, occlCount, vertsUsed) {
    const gl = this.gl;
    if (this.lost || !this.haveCamera) return;
    this.frame++;
    this.drawCalls = 0;
    this._coverUniforms();
    this.filterEasing = this._easeLook();
    gl.bindVertexArray(this.vao);
    if (vertsUsed > 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.vertices, 0, vertsUsed * STRIDE);
      this._updateMotion(vertsUsed);
    }
    const motionK = Math.max(0.3, Math.min(1, SHUTTER_MS / Math.max(1, this.motionDt || 33))) * this.motionGain;
    this.motionOn = drawCount > 0 && this.velOk && motionK > 0 && this.motionMax * motionK > 1.0;

    // Probe pass: temporal blend without CPU readback.
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.probeFbo);
    gl.viewport(0, 0, 8, 1);
    gl.disable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(this.pProbe.p);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.camTex);
    gl.uniform1i(this.pProbe.u.uCam, 0);
    gl.uniform2fv(this.pProbe.u.uPts, this.probePts);
    gl.uniform1f(this.pProbe.u.uBlend, this.probeReset || this.frame < 3 ? 1 : 0.14);
    // Skin probe (7): sampled only while the face is seen (setLightProbes), quickly at first, then like the others.
    gl.uniform1f(this.pProbe.u.uBlend7, !this.skinBlend ? 0 : this.probeReset || this.skinSeen < 3 ? 1 : 0.14);
    this.probeReset = false;
    gl.bindVertexArray(this.emptyVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(this.vao);
    this.drawCalls++;

    const zScale = 1 / (Math.max(this.camW, this.camH) * 3);
    const pm = this.pxPerM || 300;
    // Garment layer.
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.msaaFbo || this.layerFbo);
    gl.viewport(0, 0, this.w, this.h);
    gl.clearColor(0, 0, 0, 0);
    gl.clearDepth(1);
    gl.depthMask(true);
    gl.colorMask(true, true, true, true);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.disable(gl.CULL_FACE);
    if (drawCount > 0) {
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
      // Occluders first, depth only.
      if (occlCount > 0) this._occluders(occlFirst, occlCount, zScale);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      const P = this.pGarment, T = this.tune;
      gl.useProgram(P.p);
      gl.uniform4fv(P.u.uProj, this.proj);
      gl.uniform1f(P.u.uZScale, zScale);
      gl.uniform2f(P.u.uCamSize, this.camW, this.camH);
      gl.uniform4fv(P.u.uCamXf, this.camXf);
      gl.uniform2fv(P.u.uCamOff, this.camOff);
      gl.uniform1i(P.u.uCam, 0);
      gl.uniform1i(P.u.uDesign, 1);
      gl.uniform1i(P.u.uFabric, 2);
      gl.uniform1i(P.u.uFold, 3);
      gl.uniform1i(P.u.uProbe, 4);
      gl.uniform1i(P.u.uFoldH, 5);
      gl.uniform2f(P.u.uTex, 4.0, 2.2);
      gl.uniform1f(P.u.uFoldQ, T.fold != null ? T.fold : 1);
      gl.uniform3f(P.u.uLod, Math.max(0.5, Math.log2(0.010 * pm)), Math.max(1.5, Math.log2(0.05 * pm)), Math.max(2.5, Math.log2(0.2 * pm)));
      gl.uniform4fv(P.u.uAxis, this.axis);
      gl.uniform2fv(P.u.uHalfW, this.halfW);
      gl.uniform4fv(P.u.uZone, this.zone);
      gl.uniform4fv(P.u.uArmSeg, this.armSeg);
      gl.uniform4fv(P.u.uArmInf, this.armInf);
      gl.uniform3f(P.u.uExpo, T.whiteRef, T.roomRef, T.gain);
      gl.uniform4f(P.u.uTune, T.fineLimit, T.midLimit, T.chroma, T.designBias);
      gl.uniform2f(P.u.uInner, T.inner, T.shoulder);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.camTex);
      gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, this.foldTex);
      gl.activeTexture(gl.TEXTURE4); gl.bindTexture(gl.TEXTURE_2D, this.probeTex);
      gl.activeTexture(gl.TEXTURE5); gl.bindTexture(gl.TEXTURE_2D, this.foldHTex);
      for (let i = 0; i < drawCount; i++) {
        const d = drawList[i];
        if (d.shadowCount) {
          // Darkens only what is already in the layer: blend keeps destination alpha, an empty pixel stays empty.
          const SP = this.pShadow;
          gl.useProgram(SP.p);
          gl.uniform4fv(SP.u.uProj, this.proj);
          gl.uniform1f(SP.u.uZScale, zScale);
          gl.uniform1f(SP.u.uZBias, (d.zBias || 0) * pm);
          gl.depthMask(false);
          gl.blendFuncSeparate(gl.ZERO, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE);
          gl.drawElements(gl.TRIANGLES, d.shadowCount, gl.UNSIGNED_SHORT, d.shadowFirst * 2);
          this.drawCalls++;
          gl.depthMask(true);
          gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
          gl.useProgram(P.p);
        }
        const m = materialOf(d.material);
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, d.design);
        // Real scan when loaded, tiled at its real size: the atlas spans d.atlasM metres (tops 1 px ~ 1 mm, so 1.024 m), so knit
        // loops and twill sit at their true scale and mostly average out at mirror distance, as they do on the camera.
        const rf = this._realFabric(d.material, d.fabric);
        gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, rf ? rf.tex : this._fabric(d.material));
        // Folds: tops use the fold layout (where a worn tee creases, makeTopFoldMap in textures.js), once over the atlas; other
        // garments use the tiled fold noise.
        const topFolds = d.foldMap === 'top';
        if (topFolds && !this.topFoldTex) {
          const tf = makeTopFoldMap();
          this.topFoldTex = dataTexture(gl, tf.size, tf.data);
          this.topFoldHTex = dataTexture(gl, tf.size, tf.heights);
        }
        gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, topFolds ? this.topFoldTex : this.foldTex);
        gl.activeTexture(gl.TEXTURE5); gl.bindTexture(gl.TEXTURE_2D, topFolds ? this.topFoldHTex : this.foldHTex);
        gl.uniform2f(P.u.uTex, rf ? (d.atlasM || 1.024) / rf.tile : 4.0, topFolds ? 1.0 : 1.5);
        gl.uniform1f(P.u.uTopFalloff, topFolds ? T.topFalloff : 0);
        gl.uniform4f(P.u.uMat, m.transfer, rf ? m.rNormal : m.normal, m.sheen, rf ? m.rMottle * (d.mottleMul != null ? d.mottleMul : 1) : m.mottle);
        gl.uniform4f(P.u.uMat2, m.wrap, m.spec, m.gloss, m.fuzz);
        gl.uniform1f(P.u.uBlackLift, d.blackLift || 0);
        gl.uniform1f(P.u.uZBias, (d.zBias || 0) * pm);
        gl.drawElements(gl.TRIANGLES, d.count, gl.UNSIGNED_SHORT, d.first * 2);
        this.drawCalls++;
      }
    }
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    if (this.msaaFbo) {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.msaaFbo);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.layerFbo);
      gl.blitFramebuffer(0, 0, this.w, this.h, 0, 0, this.w, this.h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    }
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.layerTex);
    gl.generateMipmap(gl.TEXTURE_2D);

    // Velocity pass, only while something moves: small target, same depth order as the garment layer.
    if (this.motionOn) this._velocity(drawList, drawCount, occlFirst, occlCount, zScale, pm, motionK);

    // Composite to screen.
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.w, this.h);
    const C = this.pComposite, T = this.tune;
    gl.useProgram(C.p);
    gl.bindVertexArray(this.emptyVao);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.camTex);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.layerTex);
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, this.maskTex);
    gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, this.velTex);
    gl.uniform1i(C.u.uCam, 0);
    gl.uniform1i(C.u.uLayer, 1);
    gl.uniform1i(C.u.uMask, 2);
    gl.uniform1i(C.u.uVel, 3);
    gl.uniform2f(C.u.uCover, this.sx, this.sy);
    gl.uniform1f(C.u.uMirror, this.mirrorSign);
    gl.uniform4fv(C.u.uCamXf, this.camXf);
    gl.uniform2fv(C.u.uCamOff, this.camOff);
    gl.uniform2f(C.u.uTexel, 1 / this.w, 1 / this.h);
    gl.uniform1f(C.u.uHasMask, this.hasMask ? 1 : 0);
    gl.uniform1f(C.u.uFrame, this.frame % 97);
    gl.uniform1f(C.u.uSoft, T.soft);
    gl.uniform1f(C.u.uMotion, this.motionOn ? 1 : 0);
    gl.uniform1f(C.u.uVelRange, VEL_RANGE);
    const L = this.lookCur;
    gl.uniform3f(C.u.uGrain, T.grain, T.grainDark, L[14]);
    gl.uniformMatrix3fv(C.u.uGrade, false, this.gradeM);
    gl.uniform4f(C.u.uCurve, L[9], L[10], L[11], L[12]);
    gl.uniform1f(C.u.uVig, L[13]);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    this.drawCalls++;
    gl.bindVertexArray(null);
  }

  _occluders(first, count, zScale) {
    const gl = this.gl, D = this.pDepth;
    gl.disable(gl.BLEND);
    gl.colorMask(false, false, false, false);
    gl.useProgram(D.p);
    gl.uniform4fv(D.u.uProj, this.proj);
    gl.uniform1f(D.u.uZScale, zScale);
    // Camera check for arm and hand occluders (see DEPTH_VS). tune.handCheck = 0 turns it off.
    gl.uniform2f(D.u.uCamSize, this.camW, this.camH);
    gl.uniform4fv(D.u.uCamXf, this.camXf);
    gl.uniform2fv(D.u.uCamOff, this.camOff);
    gl.uniform1f(D.u.uChk, this.tune.handCheck === 0 ? 0 : 1);
    gl.uniform1f(D.u.uSkinOk, this.skinSeen >= 2 ? 1 : 0);
    gl.uniform1i(D.u.uCam, 0);
    gl.uniform1i(D.u.uProbe, 4);
    gl.activeTexture(gl.TEXTURE4); gl.bindTexture(gl.TEXTURE_2D, this.probeTex);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.camTex);
    gl.drawElements(gl.TRIANGLES, count, gl.UNSIGNED_SHORT, first * 2);
    this.drawCalls++;
    gl.colorMask(true, true, true, true);
  }

  _velocity(drawList, drawCount, occlFirst, occlCount, zScale, pm, motionK) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.velFbo);
    gl.viewport(0, 0, this.velW, this.velH);
    gl.clearColor(0, 0, 0, 0);
    gl.depthMask(true);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.bindVertexArray(this.vao);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    if (occlCount > 0) this._occluders(occlFirst, occlCount, zScale);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    const V = this.pVel;
    gl.useProgram(V.p);
    gl.uniform4fv(V.u.uProj, this.proj);
    gl.uniform1f(V.u.uZScale, zScale);
    gl.uniform1f(V.u.uMotionK, motionK);
    gl.uniform1f(V.u.uVelRange, VEL_RANGE);
    for (let i = 0; i < drawCount; i++) {
      const d = drawList[i];
      gl.uniform1f(V.u.uZBias, (d.zBias || 0) * pm);
      gl.drawElements(gl.TRIANGLES, d.count, gl.UNSIGNED_SHORT, d.first * 2);
      this.drawCalls++;
    }
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, this.velTex);
    gl.generateMipmap(gl.TEXTURE_2D);
  }

  destroy() {
    const gl = this.gl;
    this.destroyed = true;
    this.canvas.removeEventListener('webglcontextlost', this._onLost);
    const ext = gl.getExtension('WEBGL_lose_context');
    if (ext) { try { ext.loseContext(); } catch {} }
  }
}

function lookArray(name) {
  const f = FILTER_LOOK[name] || FILTER_LOOK.natural;
  const a = new Float32Array(LOOK_KEYS);
  a.set(f.m, 0);
  a[9] = f.c; a[10] = f.p; a[11] = f.l; a[12] = f.s; a[13] = f.v; a[14] = f.g;
  return a;
}

function texParams(gl, minF, magF, wrap) {
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, minF);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, magF);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
}

function dataTexture(gl, size, data) {
  const t = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
  gl.generateMipmap(gl.TEXTURE_2D);
  texParams(gl, gl.LINEAR_MIPMAP_LINEAR, gl.LINEAR, gl.REPEAT);
  return t;
}

function program(gl, vs, fs) {
  const compile = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('shader: ' + gl.getShaderInfoLog(s));
    return s;
  };
  const p = gl.createProgram();
  gl.attachShader(p, compile(gl.VERTEX_SHADER, vs));
  gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('link: ' + gl.getProgramInfoLog(p));
  const u = {};
  const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < n; i++) {
    const info = gl.getActiveUniform(p, i);
    u[info.name] = gl.getUniformLocation(p, info.name);
    if (info.name.endsWith('[0]')) u[info.name.slice(0, -3)] = u[info.name];
  }
  return { p, u };
}
