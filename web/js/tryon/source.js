// Frame sources. Both call onBundle(bundle) with a decoded bitmap. Latest frame wins: nothing queues on the main thread.
// bundle = {seq, t, w, h, rotate, bitmap, pose:{lm,world}|null, mask:{w,h,data}|null, interpolated, stats, truth?, frameIndex?}
import { parseMessage, splitPose, indexRecording } from './protocol.js';

class Decoder {
  constructor(onDone) {
    this.worker = new Worker(new URL('./decode-worker.js', import.meta.url));
    this.onDone = onDone;
    this.busy = false;
    this.pending = null;
    this.nextId = 1;
    this.metas = new Map();
    this.dropped = 0;
    this.worker.onmessage = (e) => {
      const { id, bitmap, error } = e.data;
      const meta = this.metas.get(id);
      this.metas.delete(id);
      this.busy = false;
      if (error) console.warn('[tryon] decode failed', error);
      if (bitmap) {
        if (this.closed) bitmap.close();
        else this.onDone(meta, bitmap);
      }
      this._pump();
    };
  }
  // jpegBuf must be an ArrayBuffer that this class may take over.
  submit(jpegBuf, meta) {
    if (this.pending) this.dropped++;
    this.pending = { jpegBuf, meta };
    this._pump();
  }
  _pump() {
    if (this.busy || !this.pending || this.closed) return;
    const { jpegBuf, meta } = this.pending;
    this.pending = null;
    this.busy = true;
    const id = this.nextId++;
    this.metas.set(id, meta);
    this.worker.postMessage({ id, jpeg: jpegBuf }, [jpegBuf]);
  }
  close() { this.closed = true; this.worker.terminate(); }
}

export class StreamSource {
  constructor({ url, onBundle, onStatus }) {
    this.url = url;
    this.onBundle = onBundle;
    this.onStatus = onStatus || (() => {});
    this.dec = new Decoder((meta, bitmap) => { meta.bitmap = bitmap; if (!this.closed) this.onBundle(meta); else bitmap.close(); });
    this.closed = false;
    this.ws = null;
    this.retryMs = 500;
    this.lastMessageAt = 0;
  }
  start() { this._connect(); return Promise.resolve(); }
  _connect() {
    if (this.closed) return;
    let ws;
    try { ws = new WebSocket(this.url); } catch (err) { this.onStatus('error', String(err)); this._retry(); return; }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onopen = () => { this.retryMs = 500; this.onStatus('open'); };
    ws.onclose = () => { this.onStatus('closed'); this._retry(); };
    ws.onerror = () => {};
    ws.onmessage = (e) => {
      if (typeof e.data === 'string') return;
      this.lastMessageAt = performance.now();
      let msg;
      try { msg = parseMessage(e.data); } catch (err) { console.warn('[tryon] bad message', err); return; }
      const h = msg.header;
      const meta = {
        seq: h.seq, t: h.t, w: h.w, h: h.h, rotate: h.rotate || 0, bitmap: null, pose: msg.pose,
        mask: msg.mask, interpolated: !!h.interpolated, stats: h.stats || null,
      };
      // The jpeg view shares the message buffer with the mask, so copy just the jpeg for transfer.
      const jpeg = msg.jpeg.slice().buffer;
      this.dec.submit(jpeg, meta);
    };
  }
  _retry() {
    if (this.closed) return;
    clearTimeout(this._t);
    this._t = setTimeout(() => this._connect(), this.retryMs);
    this.retryMs = Math.min(4000, this.retryMs * 1.6);
  }
  setSource(name) {
    if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify({ cmd: 'source', source: name }));
    this.url = this.url.replace(/source=[^&]*/, 'source=' + encodeURIComponent(name));
  }
  stop() {
    this.closed = true;
    clearTimeout(this._t);
    if (this.ws) { this.ws.onclose = null; try { this.ws.close(); } catch {} }
    this.dec.close();
  }
}

// PC dev source: clip frames plus truth poses, or a recorded .smb stream. No server tracking.
export class ReplaySource {
  constructor({ clip, poseMode = 'truth', loop = true, recording = null, base = 'clips', onBundle, onStatus }) {
    this.clip = clip;
    this.poseMode = poseMode;
    this.loop = loop;
    this.recording = recording || `recordings/${clip}_full.smb`;
    this.base = base;
    this.onBundle = onBundle;
    this.onStatus = onStatus || (() => {});
    this.playing = false;
    this.closed = false;
    this.busy = false;
    this.lastFrame = -1;
    this.waiters = new Map();
    this.dec = new Decoder((meta, bitmap) => {
      this.busy = false;
      meta.bitmap = bitmap;
      if (this.closed) { bitmap.close(); return; }
      this.onBundle(meta);
    });
  }
  async load() {
    if (this.poseMode === 'recorded') {
      const r = await fetch(this.recording);
      if (r.ok) {
        this.rec = await r.arrayBuffer();
        this.recIndex = indexRecording(this.rec);
        this.frames = this.recIndex.length;
        const first = parseMessage(this.rec.slice(this.recIndex[0].start, this.recIndex[0].start + this.recIndex[0].len));
        const lastE = this.recIndex[this.frames - 1];
        const last = parseMessage(this.rec.slice(lastE.start, lastE.start + lastE.len));
        // Real camera recordings run at whatever rate the camera managed (often 20-27 fps), so pace by capture time.
        const span = (last.header.t - first.header.t) / 1000;
        this.fps = span > 0.5 && this.frames > 1 ? Math.min(60, Math.max(5, (this.frames - 1) / span)) : 30;
        this.w = first.header.w; this.h = first.header.h;
        this.onStatus('recorded', this.recording);
        return;
      }
      console.warn('[tryon] no recording at', this.recording, '- falling back to truth poses');
      this.poseMode = 'truth';
    }
    const u = `${this.base}/${this.clip}`;
    const meta = await fetch(`${u}/meta.json`).then(okJson);
    // A clip without the person has one picture for all frames (meta.still) and packed labels, so it is small enough for the web.
    const [idx, still, truth, labels] = await Promise.all([
      meta.still ? null : fetch(`${u}/frames.idx`).then(okBuf),
      meta.still ? fetch(`${u}/${meta.still}`).then(okBuf) : null,
      fetch(`${u}/truth.json`).then(okJson),
      meta.still ? fetch(`${u}/labels.bin.gz`).then(okGzip) : fetch(`${u}/labels.bin`).then(okBuf),
    ]);
    this.meta = meta;
    this.frames = meta.frames;
    this.fps = meta.fps || 30;
    this.w = meta.w; this.h = meta.h;
    this.idx = idx && new Uint32Array(idx);
    this.still = still;
    this.truth = truth;
    this.labels = new Uint8Array(labels);
    this.labelW = meta.labelW; this.labelH = meta.labelH;
    this.mjpeg = `${u}/frames.mjpeg`;
    this.maskBuf = new Uint8Array(this.labelW * this.labelH);
  }
  // Pose and mask for frame i, no image. Used to warm up body-model state before a repeatable goto.
  poseBundle(i) {
    if (this.rec) {
      const e = this.recIndex[i];
      const msg = parseMessage(this.rec.slice(e.start, e.start + e.len));
      const h = msg.header;
      return { seq: i, frameIndex: i, t: (i / this.fps) * 1000, w: h.w, h: h.h, rotate: h.rotate || 0, bitmap: null, pose: msg.pose,
        mask: msg.mask, interpolated: !!h.interpolated, stats: h.stats || null, _jpeg: msg.jpeg };
    }
    const j = this.truth.joints[i];
    const raw = new Float32Array(33 * 8);
    for (let k = 0; k < 33; k++) raw.set(j[k], k * 8);
    const pose = splitPose(raw);
    const n = this.labelW * this.labelH;
    const data = new Uint8Array(n);
    const start = i * n;
    for (let p = 0; p < n; p++) data[p] = this.labels[start + p] ? 255 : 0;
    return { seq: i, frameIndex: i, t: (i / this.fps) * 1000, w: this.w, h: this.h, rotate: 0, bitmap: null, pose,
      mask: { w: this.labelW, h: this.labelH, data }, interpolated: false, stats: null,
      truth: { yaw: this.truth.yaw ? this.truth.yaw[i] : null } };
  }
  async _jpegOf(i) {
    if (this.rec) {
      const e = this.recIndex[i];
      const msg = parseMessage(this.rec.slice(e.start, e.start + e.len));
      return msg.jpeg.slice().buffer;
    }
    if (this.still) return this.still.slice(0);
    const a = this.idx[i], b = this.idx[i + 1];
    const r = await fetch(this.mjpeg, { headers: { Range: `bytes=${a}-${b - 1}` } });
    return r.arrayBuffer();
  }
  async loadFrame(i) {
    i = Math.max(0, Math.min(this.frames - 1, i | 0));
    this.busy = true;
    const bundle = this.poseBundle(i);
    delete bundle._jpeg;
    const jpeg = await this._jpegOf(i);
    if (this.closed) return i;
    this.lastFrame = i;
    this.dec.submit(jpeg, bundle);
    return i;
  }
  start() {
    this.playing = true;
    this.t0 = performance.now() - (Math.max(0, this.lastFrame) / this.fps) * 1000;
    clearInterval(this._iv);
    this._iv = setInterval(() => this._tick(), 8);
    return Promise.resolve();
  }
  pause() { this.playing = false; clearInterval(this._iv); this._iv = null; }
  _tick() {
    if (!this.playing || this.busy || this.closed) return;
    let f = Math.floor(((performance.now() - this.t0) / 1000) * this.fps);
    if (f >= this.frames) {
      if (!this.loop) { this.pause(); return; }
      this.t0 = performance.now();
      f = 0;
    }
    if (f === this.lastFrame) return;
    this.loadFrame(f).catch((e) => { this.busy = false; console.warn('[tryon] replay frame failed', e); });
  }
  stop() {
    this.closed = true;
    this.pause();
    this.dec.close();
    this.truth = null; this.labels = null; this.rec = null;
  }
}

function okJson(r) { if (!r.ok) throw new Error(`fetch failed ${r.url} ${r.status}`); return r.json(); }
function okBuf(r) { if (!r.ok) throw new Error(`fetch failed ${r.url} ${r.status}`); return r.arrayBuffer(); }
function okGzip(r) {
  if (!r.ok) throw new Error(`fetch failed ${r.url} ${r.status}`);
  return new Response(r.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
}
