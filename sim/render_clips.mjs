#!/usr/bin/env node
// Renders the test clips into sim/clips/<name>/ (format: docs/architecture.md, "Simulator clips"). Run sim/fetch_assets.sh first.
//
//   node sim/render_clips.mjs                         all clips in clip_list.mjs
//   node sim/render_clips.mjs --only arms,idle_front  just these
//   node sim/render_clips.mjs --stills 0,90,300 --only arms   single frames to sim/debug/stills, no clip written
//   node sim/render_clips.mjs --seconds 2             short smoke test, overrides each clip's length
//   node sim/render_clips.mjs --outdir sim/debug/samples --only arms  somewhere else than sim/clips
//   node sim/render_clips.mjs --outdir demo/clips --only show_outfit   the clip of the live demo
//
// Deterministic: everything derives from the frame index, there is no wall clock in the page.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { openBrowser } from '../tools/browser.mjs';
import { CLIPS, DEMO_CLIP } from './clip_list.mjs';

const simDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(simDir, '..');
const debugDir = path.join(simDir, 'debug');
const BUDGET_BYTES = 2 * 1024 ** 3; // stop before the clips fill more than 2 GB

const args = process.argv.slice(2);
const argVal = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const clipsDir = argVal('--outdir') ? path.resolve(argVal('--outdir')) : path.join(simDir, 'clips');
const only = argVal('--only')?.split(',').map((s) => s.trim());
const stills = argVal('--stills')?.split(',').map(Number);
const secondsOverride = argVal('--seconds') ? Number(argVal('--seconds')) : null;
const BATCH = 45;

if (!fs.existsSync(path.join(simDir, 'assets'))) {
  console.error('The character models are missing. Download them with: bash sim/fetch_assets.sh');
  process.exit(1);
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.glb': 'model/gltf-binary', '.json': 'application/json' };

function dirSize(dir) {
  let total = 0;
  if (!fs.existsSync(dir)) return 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    total += e.isDirectory() ? dirSize(p) : fs.statSync(p).size;
  }
  return total;
}

// Writers for the clip being rendered. One clip at a time.
let writer = null;
function openWriter(spec, frames) {
  const dir = path.join(clipsDir, spec.name);
  fs.mkdirSync(dir, { recursive: true });
  for (const f of ['frames.mjpeg', 'frames.idx', 'labels.bin', 'labels.bin.gz', 'room.jpg', 'truth.json', 'meta.json', 'preview.jpg']) {
    fs.rmSync(path.join(dir, f), { force: true });
  }
  writer = {
    spec, dir, frames,
    mjpeg: fs.openSync(path.join(dir, 'frames.mjpeg'), 'w'),
    labels: fs.openSync(path.join(dir, 'labels.bin'), 'w'),
    offsets: [0],
    truth: [],
    yaw: [], yawHips: [], yawShoulders: [],
    next: 0,
    previewFrame: spec.previewFrame ?? Math.floor(frames / 2),
  };
}

function closeWriter(meta) {
  const w = writer;
  fs.closeSync(w.mjpeg); fs.closeSync(w.labels);
  if (w.next !== w.frames) throw new Error(`${w.spec.name}: got ${w.next} of ${w.frames} frames`);
  const idx = Buffer.alloc(w.offsets.length * 4);
  w.offsets.forEach((o, i) => idx.writeUInt32LE(o, i * 4));
  fs.writeFileSync(path.join(w.dir, 'frames.idx'), idx);
  // truth.json by hand so a long clip does not need one giant stringify.
  const fd = fs.openSync(path.join(w.dir, 'truth.json'), 'w');
  fs.writeSync(fd, '{"joints":[');
  w.truth.forEach((j, i) => fs.writeSync(fd, (i ? ',' : '') + j));
  fs.writeSync(fd, `],"yaw":${JSON.stringify(w.yaw)},"yawHips":${JSON.stringify(w.yawHips)},"yawShoulders":${JSON.stringify(w.yawShoulders)}}`);
  fs.closeSync(fd);
  fs.writeFileSync(path.join(w.dir, 'meta.json'), JSON.stringify(meta, null, 1));
  // preview
  const fdm = fs.openSync(path.join(w.dir, 'frames.mjpeg'), 'r');
  const a = w.offsets[w.previewFrame], b = w.offsets[w.previewFrame + 1];
  const buf = Buffer.alloc(b - a);
  fs.readSync(fdm, buf, 0, b - a, a);
  fs.closeSync(fdm);
  fs.writeFileSync(path.join(w.dir, 'preview.jpg'), buf);
  if (w.spec.person === false) packStill(w.dir);
  writer = null;
}

// Without the person every frame shows the same empty room, so one picture is enough. The labels shrink to about 1% of their size.
function packStill(dir) {
  const at = (file) => path.join(dir, file);
  fs.writeFileSync(at('labels.bin.gz'), zlib.gzipSync(fs.readFileSync(at('labels.bin')), { level: 9 }));
  fs.renameSync(at('preview.jpg'), at('room.jpg'));
  for (const file of ['frames.mjpeg', 'frames.idx', 'labels.bin']) fs.rmSync(at(file));
}

function parseBody(body) {
  const jl = body.readUInt32LE(0), ll = body.readUInt32LE(4);
  return {
    jpeg: body.subarray(8, 8 + jl),
    labels: body.subarray(8 + jl, 8 + jl + ll),
    json: body.subarray(8 + jl + ll).toString('utf8'),
  };
}

function handleSink(url, body, res) {
  const clip = url.searchParams.get('clip'), f = Number(url.searchParams.get('f'));
  const { jpeg, labels, json } = parseBody(body);
  if (url.pathname === '/still') {
    const dir = path.join(debugDir, 'stills');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${clip}_${String(f).padStart(4, '0')}.jpg`), jpeg);
    fs.writeFileSync(path.join(dir, `${clip}_${String(f).padStart(4, '0')}.labels.bin`), labels);
    fs.writeFileSync(path.join(dir, `${clip}_${String(f).padStart(4, '0')}.json`), json);
    res.writeHead(200); res.end('ok');
    return;
  }
  const w = writer;
  if (!w || w.spec.name !== clip || f !== w.next) { res.writeHead(409); res.end('out of order'); return; }
  fs.writeSync(w.mjpeg, jpeg);
  fs.writeSync(w.labels, labels);
  w.offsets.push(w.offsets[w.offsets.length - 1] + jpeg.length);
  const parsed = JSON.parse(json);
  w.truth.push(JSON.stringify(parsed.joints));
  w.yaw.push(parsed.yaw); w.yawHips.push(parsed.yawHips); w.yawShoulders.push(parsed.yawShoulders);
  w.next++;
  res.writeHead(200); res.end('ok');
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'POST' && (url.pathname === '/sink' || url.pathname === '/still')) {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try { handleSink(url, Buffer.concat(chunks), res); } catch (e) { console.error(e); res.writeHead(500); res.end(String(e)); }
    });
    return;
  }
  let file = null;
  const p = decodeURIComponent(url.pathname);
  if (p.startsWith('/page/')) file = path.join(simDir, 'page', p.slice(6));
  else if (p.startsWith('/assets/')) file = path.join(simDir, 'assets', p.slice(8));
  else if (p.startsWith('/three/')) file = path.join(root, 'node_modules', 'three', p.slice(7));
  if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); res.end('not found ' + p); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  fs.createReadStream(file).pipe(res);
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const { browser, page, consoleLines } = await openBrowser({ width: 1280, height: 720 });
const flushConsole = () => { while (consoleLines.length) console.log('  [page]', consoleLines.shift()); };

try {
  await page.goto(`http://127.0.0.1:${port}/page/sim.html`, { waitUntil: 'load' });
  await page.waitForFunction('window.sim && window.sim.ready', { timeout: 120000 });
  flushConsole();
  console.log('GPU:', await page.evaluate(() => window.sim.gl()));
  const specs = only ? [...CLIPS, DEMO_CLIP].filter((c) => only.includes(c.name)) : CLIPS;
  if (only && specs.length !== only.length) throw new Error('unknown clip in --only');
  let totalFrames = 0;
  for (const c of specs) {
    const frames = Math.round((secondsOverride ?? c.seconds) * 30);
    const spec = { ...c, frames };
    const t0 = process.hrtime.bigint();
    const info = await page.evaluate((s) => window.sim.prepareClip(s), spec);
    flushConsole();
    fs.mkdirSync(debugDir, { recursive: true });
    fs.writeFileSync(path.join(debugDir, `${c.name}.info.json`), JSON.stringify(info, null, 1));
    console.log(`${c.name}: ${c.character}/${c.bodyShape}/${c.motion} ${frames}f stride ${info.gait.stride.toFixed(3)} m natural ${info.gait.natural.toFixed(3)} m/s duty L${info.gait.duty.L.toFixed(2)} R${info.gait.duty.R.toFixed(2)} slip max ${(info.slipMaxM * 100).toFixed(2)} cm mean ${(info.slipMeanM * 100).toFixed(3)} cm`);
    if (stills) {
      for (const f of stills) {
        if (f < frames) await page.evaluate((f2) => window.sim.renderFrames(f2, 1, { still: true }), f);
      }
      flushConsole();
      continue;
    }
    if (dirSize(clipsDir) > BUDGET_BYTES) throw new Error('clip budget of 2 GB would be exceeded, stopping');
    openWriter(spec, frames);
    let jpegBytes = 0;
    for (let f = 0; f < frames; f += BATCH) {
      const st = await page.evaluate((a, b) => window.sim.renderFrames(a, b), f, BATCH);
      jpegBytes += st.jpegBytes;
      flushConsole();
    }
    const dbg = await page.evaluate(() => window.sim.debugData());
    fs.writeFileSync(path.join(debugDir, `${c.name}.motion.json`), JSON.stringify(dbg));
    const meta = {
      name: c.name, fps: 30, frames, w: 1280, h: 720, labelW: 320, labelH: 180,
      character: c.character, bodyShape: c.bodyShape, motion: c.motion,
      camera: await page.evaluate(() => { const k = window.sim.camera; return { height: k.height, pitchDeg: k.pitchDeg, vfovDeg: k.vfovDeg }; }),
      ...(c.person === false ? { still: 'room.jpg' } : { offsets: 'frames.idx' }),
      sim: { outfit: c.outfit || null, clipSource: c.clipSource || c.character, shutterFrames: 0.55, subframes: 4, jpegQuality: 0.85, notes: 'Computer-made person. The character models are for local testing only.' },
    };
    closeWriter(meta);
    totalFrames += frames;
    const secs = Number(process.hrtime.bigint() - t0) / 1e9;
    console.log(`  wrote ${frames} frames, jpeg ${(jpegBytes / 1e6).toFixed(1)} MB (${(jpegBytes / frames / 1024).toFixed(1)} KB/frame), ${secs.toFixed(1)} s (${(frames / secs).toFixed(1)} fps)`);
  }
  console.log(`done. ${totalFrames} frames. sim/clips total ${(dirSize(clipsDir) / 1e6).toFixed(0)} MB`);
} finally {
  flushConsole();
  await browser.close();
  server.close();
}
