// Try-on engine entry point. Owns the source, body model, garments and renderer; ui.js talks to it through `controller`.
import { catalog, itemById, FITS } from './catalog.js';
import { BodyModel } from './body-model.js';
import { StreamSource, ReplaySource } from './source.js';
import { Renderer, FILTERS } from './renderer/renderer.js';
import { setPerspective } from './garments/tube.js';
import { makeTop } from './garments/tops.js';
import { Pants } from './garments/pants.js';
import { Shoes, paintShoe } from './garments/shoes.js';
import { Occluders } from './garments/occluders.js';
import { paintTee, paintPants, designsVersion, preloadDesigns } from './garments/designs.js';

const NO_HANDS = { left: null, right: null };

let session = null;

function param(params, key) {
  if (!params) return null;
  if (typeof params.get === 'function') { const v = params.get(key); if (v != null) return v; }
  return params[key] != null ? params[key] : null;
}

class Session {
  constructor(container, opts) {
    this.container = container;
    this.onExit = opts.onExit || (() => {});
    this.params = opts.params;
    this.stopped = false;
    this.pending = null;
    this.outfit = {
      top: validItem(param(opts.params, 'top'), 'top', 'white_tee'),
      bottom: validItem(param(opts.params, 'bottom'), 'bottom', 'indigo_jeans'),
      shoes: validItem(param(opts.params, 'shoes'), 'shoes', null),
      fit: FITS.includes(param(opts.params, 'fit')) ? param(opts.params, 'fit') : 'regular',
    };
    this.sourceName = param(opts.params, 'source') || 'camera';
    this.poseMode = param(opts.params, 'pose');
    // ?hands=0: only touch, mouse and keyboard work the menu. The live demo uses it, because the person in its clip is not the visitor.
    this.handControl = param(opts.params, 'hands') !== '0';
    this.body = new BodyModel();
    this.occluders = new Occluders();
    this.garments = { top: null, bottom: null, shoes: null };
    // Draw entries in layer order: shoe soles (+ floor shadow), shoe uppers, pants, shirt.
    // fabric = the item's own scan (web/assets/real/fabrics), atlasM = metres the design atlas spans (fabric tiling).
    this.drawList = [0, 1, 2, 3].map(() => ({ first: 0, count: 0, design: null, material: 'cotton', fabric: null, atlasM: 1.024, blackLift: 0, shadowCount: 0, zBias: 0 }));
    this.drawCount = 0;
    this.occl = { first: 0, count: 0 };
    this.vertsUsed = 0;
    this.designCache = new Map();
    this.stats = {
      renderFps: 0, frameMs: 0, capFps: 0, trackFps: 0, trackMs: 0, holdMs: 0, verts: 0, drawCalls: 0,
      source: this.sourceName, personVisible: false, renderScale: 1,
    };
    this.fpsCount = 0; this.fpsT = performance.now();
    this.lastRaf = 0;
    this.slowMs = 0; this.fastMs = 0;
    this.hands = { left: null, right: null };
    this._hl = { x: 0, y: 0, conf: 0 }; this._hr = { x: 0, y: 0, conf: 0 };
    this._xy = { x: 0, y: 0 };
    this.gotoWait = null;
    this.onFrame = (t) => this._frame(t);
    this.controller = this._makeController();
  }

  async start() {
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;background:#000';
    this.canvas = canvas;
    if (getComputedStyle(this.container).position === 'static') this.container.style.position = 'relative';
    this.container.appendChild(canvas);
    this.renderer = new Renderer(canvas);
    this._measure();
    this.ro = new ResizeObserver(() => this._measure());
    this.ro.observe(this.container);
    // The outfit's photos and fabric scans first (at most 3 s; anything later still arrives in the background).
    try {
      const o = this.outfit;
      await preloadDesigns([itemById(o.top), itemById(o.bottom), itemById(o.shoes)], 3000);
      this._rebuildOutfit();
      await this.renderer.preloadFabrics(this.drawList.slice(0, this.drawCount), 3000);
    } catch (e) { console.warn('[tryon] garment assets', e && e.message); }
    if (this.stopped) return;
    this._rebuildOutfit();
    this._designsV = designsVersion();
    await this._openSource(this.sourceName);
    if (this.stopped) return;
    this.raf = requestAnimationFrame(this.onFrame);
    // The engine also runs without the UI (?ui=0, and the test tools use it that way).
    if (param(this.params, 'ui') === '0') return;
    try {
      const mod = await import('./ui.js');
      if (!this.stopped) this.ui = new mod.TryOnUI(this.container, this.controller);
    } catch (e) {
      console.warn('[tryon] ui.js not loaded:', e && e.message);
    }
  }

  _measure() {
    const r = this.container.getBoundingClientRect();
    this.renderer.resize(r.width || window.innerWidth, r.height || window.innerHeight, window.devicePixelRatio || 1);
    this.needsDraw = true;
  }

  async _openSource(name) {
    this.sourceName = name;
    this.stats.source = name;
    if (this.source) { this.source.stop(); this.source = null; }
    if (this.pending) { this.pending.bitmap && this.pending.bitmap.close(); this.pending = null; }
    this.body.reset();
    if (this.garments.shoes) this.garments.shoes.reset();
    const onBundle = (b) => {
      if (this.pending && this.pending.bitmap) this.pending.bitmap.close();
      this.pending = b;
    };
    // rec:<path> replays a recorded stream from /recordings/<path>.smb (dev server only).
    const r = /^rec:([A-Za-z0-9_/-]+)$/.exec(name);
    if (r) {
      const src = new ReplaySource({ clip: null, poseMode: 'recorded', recording: `recordings/${r[1]}.smb`, onBundle });
      this.source = src;
      await src.load();
      if (this.stopped) { src.stop(); return; }
      await src.start();
      return;
    }
    const m = /^clip:(.+)$/.exec(name);
    let replay = false;
    if (m) {
      if (this.poseMode === 'truth' || this.poseMode === 'recorded') replay = true;
      else {
        // The dev server has no stream, so clips replay locally.
        try {
          const st = await fetch('api/status').then((r) => r.json());
          this.apiSources = st.sources;
          if (st.dev) replay = true;
        } catch { replay = false; }
      }
    }
    if (this.stopped) return;
    if (replay) {
      const src = new ReplaySource({ clip: m[1], poseMode: this.poseMode === 'recorded' ? 'recorded' : 'truth', onBundle });
      this.source = src;
      await src.load();
      if (this.stopped) { src.stop(); return; }
      await src.start();
    } else {
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const src = new StreamSource({ url: `${proto}//${location.host}/ws/stream?source=${encodeURIComponent(name)}`, onBundle });
      this.source = src;
      await src.start();
    }
  }

  _design(item, fit) {
    // designsVersion() is part of the key: a photo or fabric scan that arrives later gets a freshly painted atlas.
    const key = (item.category === 'top' ? item.id + ':' + fit : item.id) + ':' + designsVersion() + ':' + (item.photo || '');
    let t = this.designCache.get(key);
    // Least-recently-used order: a hit moves to the end. Otherwise the pants atlas fetched a moment earlier in _rebuildOutfit could
    // be the one evicted when the top's atlas is created, and the pants would draw with a deleted texture.
    if (t) { this.designCache.delete(key); this.designCache.set(key, t); return t; }
    const canvas = item.category === 'top' ? paintTee(item, fit) : item.category === 'shoes' ? paintShoe(item) : paintPants(item);
    t = this.renderer.designTexture(canvas);
    this.designCache.set(key, t);
    // Keep GPU memory bounded: a handful of atlases at most.
    if (this.designCache.size > 8) {
      const firstKey = this.designCache.keys().next().value;
      this.renderer.deleteTexture(this.designCache.get(firstKey));
      this.designCache.delete(firstKey);
    }
    return t;
  }

  _rebuildOutfit() {
    const o = this.outfit;
    const topItem = itemById(o.top), botItem = itemById(o.bottom), shoeItem = itemById(o.shoes);
    if (!this.garments.top || this.garments.top.item !== topItem) this.garments.top = topItem ? makeTop(topItem) : null;
    if (!this.garments.bottom || this.garments.bottom.item !== botItem) this.garments.bottom = botItem ? new Pants(botItem) : null;
    if (!this.garments.shoes || this.garments.shoes.item !== shoeItem) this.garments.shoes = shoeItem ? new Shoes(shoeItem) : null;
    const r = this.renderer;
    // Layout: occluders, then bottom, then top (shirt hem over pants).
    let vb = 0, ib = 0;
    const layout = (g) => {
      const first = ib;
      for (const tube of g.tubes) {
        tube._vBase = vb;
        ib = tube.writeIndices(r.indices, ib, vb);
        vb += tube.nv;
      }
      return { first, count: ib - first };
    };
    this.occl = layout(this.occluders);
    const shoes = this.garments.shoes;
    let n = 0;
    if (shoes) {
      // The shoes' ankle occluders are depth-only like the body occluders, laid out right after them so one occluder draw covers
      // both. Then two draws: sole and floor shadow (rubber), upper and boot shaft (the item's material).
      this.occl.count += layout({ tubes: shoes.occTubes }).count;
      const design = this._design(shoeItem, o.fit);
      const sole = layout({ tubes: shoes.soleTubes });
      let d = this.drawList[n++];
      d.shadowCount = 0; d.first = sole.first; d.count = sole.count; d.design = design; d.material = 'rubber'; d.blackLift = 0; d.zBias = 0;
      d.fabric = null; d.atlasM = 1.0; d.mottleMul = null; d.foldMap = null;
      const up = layout({ tubes: shoes.upperTubes });
      d = this.drawList[n++];
      d.shadowCount = 0; d.first = up.first; d.count = up.count; d.design = design; d.material = shoeItem.material;
      d.blackLift = shoeItem.blackLift != null ? shoeItem.blackLift : 0; d.zBias = 0;
      d.fabric = shoeItem.fabric || null; d.atlasM = 1.0; d.mottleMul = shoeItem.mottleMul; d.foldMap = null;
    }
    if (this.garments.bottom) {
      const rng = layout(this.garments.bottom);
      const d = this.drawList[n++];
      d.shadowCount = 0; d.first = rng.first; d.count = rng.count; d.design = this._design(botItem, o.fit); d.material = botItem.material; d.blackLift = botItem.id === 'black_jeans' ? 1 : 0.2; d.zBias = 0;
      d.fabric = botItem.fabric || null; d.atlasM = 1.1; d.mottleMul = botItem.mottleMul; d.foldMap = null; // one leg is half the atlas for ~0.55 m around the thigh
    }
    if (this.garments.top) {
      const shadowFirst = ib;
      const st = this.garments.top.hemShadow;
      st._vBase = vb;
      ib = st.writeIndices(r.indices, ib, vb);
      vb += st.nv;
      const rng = layout(this.garments.top);
      const d = this.drawList[n++];
      d.shadowFirst = shadowFirst; d.shadowCount = this.garments.bottom ? rng.first - shadowFirst : 0;
      d.first = rng.first; d.count = rng.count; d.design = this._design(topItem, o.fit); d.material = topItem.material;
      d.blackLift = topItem.blackLift != null ? topItem.blackLift : topItem.id === 'black_tee' || topItem.id === 'graphic_tee' ? 1 : 0;
      d.zBias = 0.02;
      d.fabric = topItem.fabric || null; d.atlasM = 1.024; d.mottleMul = topItem.mottleMul; d.foldMap = 'top';
    }
    this.drawCount = n;
    this.vertsUsed = vb;
    r.uploadIndices(ib);
    this.stats.verts = vb;
    this.needsDraw = true;
  }

  _buildGeometry() {
    const body = this.body, r = this.renderer, fit = this.outfit.fit;
    const hasTop = !!this.garments.top;
    // Focal length of a typical webcam: 0.66 of image width. Only used for the curvature of rings, so an estimate is fine.
    setPerspective(body.w * 0.5, body.h * 0.5, body.w * 0.66);
    // Long sleeves cover the forearm, so the forearm occluder must not cut them (only the hand occludes).
    this.occluders.build(body, fit, hasTop, hasTop && this.garments.top.sleeveCover ? this.garments.top.sleeveCover(fit) : null);
    for (const tube of this.occluders.tubes) tube.writeTo(r.vertices, tube._vBase);
    const shoes = this.garments.shoes;
    if (shoes) {
      // A body reset (goto, a source change, a test harness) restarts body.count: start the feet over too, so no stance pin or
      // fade from before the reset survives it.
      if (body.count < this._shoeCount) shoes.reset();
      this._shoeCount = body.count;
      shoes.build(body);
      for (const tube of shoes.tubes) tube.writeTo(r.vertices, tube._vBase);
      for (const tube of shoes.occTubes) tube.writeTo(r.vertices, tube._vBase);
    }
    for (const g of [this.garments.bottom, this.garments.top]) {
      if (!g) continue;
      g.build(body, fit);
      for (const tube of g.tubes) tube.writeTo(r.vertices, tube._vBase);
      if (g.hemShadow) g.hemShadow.writeTo(r.vertices, g.hemShadow._vBase);
    }
  }

  _updateHands() {
    const b = this.body;
    const put = (idx, elbow, out) => {
      if (!b.initialized || b.rawV[idx] < 0.3 || !b.personVisible) return null;
      // Hands-free selection is for a RAISED hand. A wrist hanging below its elbow (walking, arms at the sides)
      // is not offered to the UI, so walking past the panel cannot select or clear anything.
      const fx = b.X[idx] - b.X[elbow], fy = b.Y[idx] - b.Y[elbow];
      if (!(fy <= 0.25 * Math.hypot(fx, fy))) return null;
      this.renderer.cameraToScreen(b.X[idx], b.Y[idx], this._xy);
      out.x = this._xy.x; out.y = this._xy.y; out.conf = b.rawV[idx];
      return out;
    };
    this.hands.left = put(15, 13, this._hl);
    this.hands.right = put(16, 14, this._hr);
  }

  // One bundle: upload, track state, build geometry.
  _processBundle(bun) {
    const r = this.renderer;
    if (bun.bitmap) {
      r.uploadCamera(bun.bitmap, bun.w, bun.h, bun.rotate);
      bun.bitmap.close();
      bun.bitmap = null;
    }
    r.uploadMask(bun.mask);
    this.body.update(bun);
    const s = bun.stats;
    if (s) {
      this.stats.capFps = s.capFps || 0; this.stats.trackFps = s.trackFps || 0; this.stats.trackMs = s.trackMs || 0; this.stats.holdMs = s.holdMs || 0;
    }
    if (this.body.initialized) {
      const b = this.body;
      const f = this._fr || (this._fr = {});
      b.spineAt(0.62, f);
      const hw = b.torsoAAt(0.62) * b.pxPerM * 0.6;
      r.setProbePoints(f.x, f.y, f.x - hw, f.y, f.x + hw, f.y);
      // Light probes also drive body occlusion (armpits, inner sleeves) and the zone where a real print may sit.
      // motionDt: the camera frame interval, for the length of the shutter blur.
      r.setLightProbes(b);
      r.motionDt = b.dt || 33;
      this._buildGeometry();
      this.geometryReady = true;
    }
    this._updateHands();
    this.stats.personVisible = this.body.personVisible;
  }

  _draw() {
    const r = this.renderer;
    if (this.geometryReady && this.body.present > 0.002) {
      r.pxPerM = this.body.pxPerM;
      const hiders = this.source?.still ? 0 : this.occl.count; // no person in the picture: no real arm that belongs in front
      r.render(this.drawList, this.drawCount, this.occl.first, hiders, this.vertsUsed);
    } else {
      r.render(this.drawList, 0, 0, 0, 0);
    }
    this.stats.drawCalls = r.drawCalls;
    this.stats.renderScale = r.renderScale;
  }

  _frame(now) {
    if (this.stopped) return;
    this.raf = requestAnimationFrame(this.onFrame);
    const dt = this.lastRaf ? now - this.lastRaf : 16;
    this.lastRaf = now;
    const t0 = performance.now();
    let drew = false;
    if (this.pending) {
      const b = this.pending;
      this.pending = null;
      this._processBundle(b);
      this._draw();
      drew = true;
      if (this.gotoWait && b.frameIndex === this.gotoWait.frame) {
        const w = this.gotoWait; this.gotoWait = null;
        // Resolve on the next tick so the frame reaches the screen before a screenshot.
        requestAnimationFrame(() => requestAnimationFrame(() => w.resolve(b.frameIndex)));
      }
      this.lastNewFrame = now;
    } else if (this.needsDraw && this.renderer.haveCamera) {
      this._draw();
      drew = true;
    } else if (this.lastNewFrame && now - this.lastNewFrame > 1500 && this.body.present > 0.002) {
      // Stream stalled: fade clothes out rather than freezing them on an old pose.
      this.body._fadeOut(dt);
      this._buildGeometry();
      this._draw();
      drew = true;
    }
    this.needsDraw = false;
    // A fabric scan or garment photo finished loading in the background: show it on the next frame.
    if (this.renderer.assetsChanged) { this.renderer.assetsChanged = false; this.needsDraw = true; }
    if (designsVersion() !== this._designsV) { this._designsV = designsVersion(); this._rebuildOutfit(); }
    // No frame for 3 s: the camera or the server is not reachable. The UI then says "Camera not connected" instead of telling the
    // person to move into view.
    if (!this.startT) this.startT = now;
    this.stats.noSignal = now - (this.lastNewFrame || this.startT) > 3000;
    if (drew) {
      const ms = performance.now() - t0;
      this.stats.frameMs += (ms - this.stats.frameMs) * 0.1;
      this.fpsCount++;
    }
    if (now - this.fpsT >= 1000) {
      this.stats.renderFps = (this.fpsCount * 1000) / (now - this.fpsT);
      this.fpsCount = 0; this.fpsT = now;
    }
    this._adaptQuality(dt, drew);
    if (this.ui && this.ui.update) {
      try { this.ui.update(dt); } catch (e) { console.warn('[tryon] ui.update', e); }
    }
  }

  // Lowers internal resolution if frames stay slow; raises it again after a long stretch of headroom. Only judged while drawing.
  _adaptQuality(dt, drew) {
    if (!drew || this.noAdapt) return;
    const r = this.renderer;
    const slow = dt > 45 && this.stats.frameMs > 6;
    if (slow) { this.slowMs += dt; this.fastMs = 0; } else if (dt < 30) { this.fastMs += dt; this.slowMs = Math.max(0, this.slowMs - dt); }
    if (this.slowMs > 2500 && r.quality < 2) { r.setQuality(r.quality + 1); this.slowMs = 0; this.fastMs = 0; }
    else if (this.fastMs > 30000 && r.quality > 0) { r.setQuality(r.quality - 1); this.fastMs = 0; }
  }

  async goto(frame) {
    const src = this.source;
    if (!src || !src.loadFrame) throw new Error('goto needs a ReplaySource');
    src.pause();
    // Run the frames before it through the body model so temporal state is repeatable.
    this.body.reset();
    if (this.garments.shoes) this.garments.shoes.reset(); // no stance pin carried over from another frame
    const w = 45;
    for (let i = Math.max(0, frame - w); i < frame; i++) {
      this.body.update(src.poseBundle(i));
      // Garments with their own temporal state (shoe fade-in and stance pin, hem sway, hip trust) warm up too, so a goto() frame
      // shows them as live playback would.
      if (this.body.initialized) this._buildGeometry();
    }
    // Motion and light history from the frame before the target. Without it a jump would blur the garments along the jump and keep
    // the old frame's light probes.
    if (this.renderer) this.renderer.primeHistory(this.body.initialized ? this.vertsUsed : 0);
    return new Promise((resolve) => {
      this.gotoWait = { frame, resolve };
      src.loadFrame(frame);
    });
  }

  _makeController() {
    const self = this;
    return {
      catalog,
      getOutfit() { const o = self.outfit; return { top: o.top, bottom: o.bottom, shoes: o.shoes, fit: o.fit }; },
      setOutfit(c) {
        const o = self.outfit;
        if ('top' in c) o.top = validItem(c.top, 'top', null);
        if ('bottom' in c) o.bottom = validItem(c.bottom, 'bottom', null);
        if ('shoes' in c) o.shoes = validItem(c.shoes, 'shoes', null);
        if ('fit' in c && FITS.includes(c.fit)) o.fit = c.fit;
        self._rebuildOutfit();
        if (self.body.initialized) self._buildGeometry();
        self.needsDraw = true;
      },
      getStats() { return self.stats; },
      getSource() { return self.sourceName; },
      setSource(name) { return self._openSource(name).catch((e) => console.warn('[tryon] setSource', e)); },
      async listSources() {
        try {
          const st = await fetch('api/status').then((r) => r.json());
          return st.sources || [];
        } catch { return []; }
      },
      getHands() { return self.handControl ? self.hands : NO_HANDS; },
      // Picture filters. ui.js shows the filter control only when the controller offers these.
      filters: FILTERS.slice(),
      getFilter() { return self.renderer ? self.renderer.getFilter() : 'natural'; },
      setFilter(name) { return self.renderer ? self.renderer.setFilter(name) : 'natural'; },
      // What the camera sees of the person, for hints like "Step back so your legs show" and for hands-free gating. No allocations.
      //   person, shoulders, hips, knees, ankles, head: seen in frame (visibility >= 0.5); speed: body travel in m/s (hips);
      //   facing: degrees, 0 = facing the mirror; x, shoulderY, hipY: screen-normalized and mirrored like getHands();
      //   halfW: half the 3D shoulder width in screen-normalized x, so it does not shrink when the person turns.
      getFraming() {
        const b = self.body;
        const f = self._framing || (self._framing = { person: false, shoulders: false, hips: false, knees: false, ankles: false, head: false, speed: 0, facing: 0, x: 0.5, shoulderY: 0.35, hipY: 0.65, halfW: 0.05 });
        const p = self._framingXY || (self._framingXY = { x: 0, y: 0 });
        const seen = (i) => b.inFrame[i] === 1 && b.rawV[i] >= 0.5;
        f.person = !!(b.initialized && b.personVisible);
        f.shoulders = f.person && (seen(11) || seen(12));
        f.hips = f.person && (seen(23) || seen(24));
        f.knees = f.person && (seen(25) || seen(26));
        f.ankles = f.person && (seen(27) || seen(28));
        f.head = f.person && (seen(0) || seen(7) || seen(8));
        f.speed = f.person && b.pxPerM > 0 ? (Math.hypot(b.hipVx, b.hipVy) * 1000) / b.pxPerM : 0;
        f.facing = (((b.yawS * 180) / Math.PI) % 360 + 540) % 360 - 180;
        if (b.initialized && self.renderer) {
          const r = self.renderer;
          r.cameraToScreen(b.Sx, b.Sy, p); f.x = p.x; f.shoulderY = p.y;
          r.cameraToScreen(b.Sx + b.shoulderHalf * b.pxPerM, b.Sy, p); f.halfW = Math.abs(p.x - f.x);
          r.cameraToScreen(b.Hx, b.Hy, p); f.hipY = p.y;
        }
        return f;
      },
      // True while the page is on the server's live stream (camera or a server-side clip), so sendCommand() can reach it.
      isLive() { const ws = self.source && self.source.ws; return !!(ws && ws.readyState === 1); },
      // Sends one control message over the page's own stream socket, e.g. {cmd:'record', seconds:40, name}. False if not live.
      sendCommand(msg) {
        const ws = self.source && self.source.ws;
        if (!ws || ws.readyState !== 1) return false;
        try { ws.send(JSON.stringify(msg)); return true; } catch { return false; }
      },
      exit() { self.onExit(); },
    };
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    if (this.raf) cancelAnimationFrame(this.raf);
    if (this.ro) this.ro.disconnect();
    if (this.ui && this.ui.destroy) { try { this.ui.destroy(); } catch {} }
    if (this.source) { this.source.stop(); this.source = null; }
    if (this.pending && this.pending.bitmap) this.pending.bitmap.close();
    this.pending = null;
    if (this.renderer) this.renderer.destroy();
    if (this.canvas && this.canvas.parentNode) this.canvas.parentNode.removeChild(this.canvas);
    if (window.__tryon && window.__tryon.session === this) delete window.__tryon;
  }
}

function validItem(id, category, fallback) {
  if (id == null || id === '') return fallback;   // not given: the default (white tee + indigo jeans on start)
  if (id === 'none') return null;
  const it = id ? itemById(id) : null;
  if (it && it.category === category && it.available) return id;
  return fallback;
}

export async function start(containerEl, { onExit, params } = {}) {
  if (session) stop();
  const s = new Session(containerEl, { onExit, params });
  session = s;
  window.__tryon = {
    session: s,
    goto: (f) => s.goto(f),
    controller: s.controller,
    stats: () => s.stats,
    body: s.body,
  };
  try {
    await s.start();
  } catch (e) {
    s.stop();
    if (session === s) session = null;
    throw e;
  }
}

export function stop() {
  if (session) { session.stop(); session = null; }
}
