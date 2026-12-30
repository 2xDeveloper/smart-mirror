#!/usr/bin/env node
// Frame rate of the whole mirror on the Raspberry Pi: the server tracks a simulator clip while Chromium draws the clothes on
// the same Pi. It plays clips only and never opens the camera.
//
//   PI=user@host node sim/bench/frame_rate.mjs --top charcoal_hoodie --shoes tan_boots --label hoodie_boots
//
// Options: --top, --bottom, --shoes (catalog ids), --engine litert|mediapipe, --model full|lite, --threads 2, --walk 30,
//   --idle 25, --warm 14 (seconds), --env "NAME=value" (more settings for the server), --tune contact=0,poseFolds=0 (switch
//   parts of the renderer off to see what they cost).
// Needs on the Pi: the deployed app, the clips walk_across and idle_front in ~/smartmirror/clips, and pi_sampler.py in
//   ~/smartmirror/bench. Needs here: the same two clips in sim/clips.
//
// 1. Restarts the mirror on the Pi with start.sh at /?mode=tryon&source=clip:walk_across (env MIRROR_ENGINE, MIRROR_THREADS,
//    MIRROR_MODEL), warms up, then for --walk seconds samples the page (render fps) and the Pi (pi_sampler.py: trackFps,
//    trackMs, holdMs, CPU cores of the server and of Chromium, temperature).
// 2. Switches the page to clip:idle_front and records every streamed pose with its clipFrame for --idle seconds, then
//    compares with sim/clips/idle_front/truth.json: jitter = mean frame-to-frame change of (pose - truth), px of 1280x720,
//    over the 12 main joints. This is what the renderer gets: after the server's interpolation and lookahead smoothing.
// 3. Leaves the Pi on the mirror home screen (start.sh "/"), camera closed.
// Prints one JSON line and appends it to sim/bench/results/frame_rate.jsonl.

import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectPi } from '../../tools/pi_browser.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const PI = process.env.PI;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]);
  return acc;
}, []));
const engine = args.engine || 'litert';
const threads = Number(args.threads || 2);
const model = args.model || 'full';
const walkS = Number(args.walk || 30);
const idleS = Number(args.idle || 25);
const warmS = Number(args.warm || 14);
const label = args.label || `${engine}-${model}${engine === 'litert' ? `-t${threads}` : ''}`;
const extraEnv = args.env ? String(args.env) : '';   // for example "MIRROR_LOOKAHEAD=0"

function ssh(cmd, { timeoutMs = 120000 } = {}) {
  return new Promise((done, fail) => {
    const child = spawn('ssh', ['-o', 'ConnectTimeout=8', PI, cmd], { windowsHide: true });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const t = setTimeout(() => { child.kill(); fail(new Error(`ssh timeout: ${cmd}`)); }, timeoutMs);
    child.on('exit', (code) => { clearTimeout(t); code === 0 ? done(out) : fail(new Error(`ssh ${code}: ${err || out}`)); });
  });
}

const MAIN = [11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28];

const HOOK = `(() => {
  const s = window.__tryon && window.__tryon.session;
  const ws = s && s.source && s.source.ws;
  if (!ws) return 'no socket';
  if (ws.__hooked) return 'already';
  const orig = ws.onmessage;
  window.__poses = [];
  const dec = new TextDecoder();
  ws.onmessage = (e) => {
    try {
      if (typeof e.data !== 'string') {
        const dv = new DataView(e.data);
        const hl = dv.getUint32(0, true);
        const h = JSON.parse(dec.decode(new Uint8Array(e.data, 4, hl)));
        if (h.hasPose && h.clipFrame != null) {
          const p = new Float32Array(e.data, 4 + hl, 264);
          const row = [h.source, h.clipFrame, h.interpolated ? 1 : 0];
          for (const i of ${JSON.stringify(MAIN)}) row.push(p[i * 8], p[i * 8 + 1]);
          window.__poses.push(row);
        }
      }
    } catch (err) { /* keep streaming */ }
    return orig.call(ws, e);
  };
  ws.__hooked = true;
  return 'hooked';
})()`;

function jitter(rows, truth) {
  // rows: [source, clipFrame, interp, x0,y0,...] in stream order. Consecutive clip frames only (no loop wrap, no gap).
  const W = 1280, H = 720;
  const rel = rows.map((r) => {
    const T = truth.joints[r[1]];
    return MAIN.map((j, k) => (T[j][3] > 0.5 ? [(r[3 + 2 * k] - T[j][0]) * W, (r[4 + 2 * k] - T[j][1]) * H] : null));
  });
  const d = [], err = [];
  for (let i = 0; i < rows.length; i++) {
    for (const v of rel[i]) if (v) err.push(Math.hypot(v[0], v[1]));
    if (i === 0 || rows[i][1] !== rows[i - 1][1] + 1) continue;
    for (let k = 0; k < MAIN.length; k++) {
      const a = rel[i][k], b = rel[i - 1][k];
      if (a && b) d.push(Math.hypot(a[0] - b[0], a[1] - b[1]));
    }
  }
  const mean = (v) => (v.length ? v.reduce((x, y) => x + y, 0) / v.length : null);
  return { jitter: mean(d), err12: mean(err), frames: rows.length, pairs: d.length };
}

async function sampleRender(pi, seconds) {
  const fps = [], frameMs = [];
  for (let i = 0; i < seconds; i++) {
    await sleep(1000);
    try {
      const st = await pi.evaluate('window.__tryon ? window.__tryon.stats() : null');
      if (st) { fps.push(st.renderFps); frameMs.push(st.frameMs); }
    } catch { /* page busy */ }
  }
  const mean = (v) => (v.length ? +(v.reduce((x, y) => x + y, 0) / v.length).toFixed(1) : null);
  return { renderFps: mean(fps), renderFpsMin: fps.length ? +Math.min(...fps).toFixed(1) : null, frameMs: mean(frameMs) };
}

async function main() {
  if (!PI) throw new Error('Set PI to the SSH login of the Pi (user@host)');
  const env = `MIRROR_ENGINE=${engine} MIRROR_THREADS=${threads} MIRROR_MODEL=${model} ${extraEnv}`;
  // Default outfit: graphic T-shirt and indigo jeans, no shoes. The hoodie with boots is the heaviest one.
  const url = `/?mode=tryon&source=clip:walk_across&top=${args.top || 'graphic_tee'}&bottom=${args.bottom || 'indigo_jeans'}${args.shoes ? `&shoes=${args.shoes}` : ''}`;
  console.error(`[${label}] restarting the mirror: ${env} ${url}`);
  await ssh(`${env} ~/smartmirror/app/start.sh "${url}"`);
  await sleep(warmS * 1000);
  const pi = await connectPi();
  if (args.tune) {   // overrides for renderer.tune
    const kv = Object.fromEntries(String(args.tune).split(',').map((s) => s.split('=')).map(([k, v]) => [k, Number(v)]));
    await pi.evaluate(`Object.assign(window.__tryon.session.renderer.tune, ${JSON.stringify(kv)})`);
    console.error(`[${label}] tune ${JSON.stringify(kv)}`);
  }
  let result;
  try {
    const walkHooked = await pi.evaluate(HOOK);
    const sampler = ssh(`~/smartmirror/.venv/bin/python ~/smartmirror/bench/pi_sampler.py --seconds ${walkS}`,
      { timeoutMs: (walkS + 30) * 1000 });
    const render = await sampleRender(pi, walkS);
    const walk = JSON.parse(await sampler).summary;
    const walkPoses = (await pi.evaluate('window.__poses || []')).filter((r) => r[0] === 'clip:walk_across');
    const walkTruth = JSON.parse(readFileSync(join(ROOT, 'sim', 'clips', 'walk_across', 'truth.json'), 'utf8'));
    Object.assign(walk, jitter(walkPoses, walkTruth), { hooked: walkHooked });
    // Idle clip for jitter: source switch through the controller (it opens a new socket), then hook that socket.
    await pi.evaluate("window.__tryon.controller.setSource('clip:idle_front')");
    await sleep(3000);
    const hooked = await pi.evaluate(HOOK);
    await sleep(500);
    await pi.evaluate('window.__poses && (window.__poses.length = 0)');
    const idleSampler = ssh(`~/smartmirror/.venv/bin/python ~/smartmirror/bench/pi_sampler.py --seconds ${idleS}`,
      { timeoutMs: (idleS + 30) * 1000 });
    const idleRender = await sampleRender(pi, idleS);
    const idle = JSON.parse(await idleSampler).summary;
    const poses = (await pi.evaluate('window.__poses || []')).filter((r) => r[0] === 'clip:idle_front');
    const truth = JSON.parse(readFileSync(join(ROOT, 'sim', 'clips', 'idle_front', 'truth.json'), 'utf8'));
    result = { label, engine, threads, model, time: new Date().toISOString(), hooked, walk: { ...walk, ...render },
      idle: { ...idle, ...idleRender, ...jitter(poses, truth) } };
  } finally {
    await pi.close();
    console.error(`[${label}] back to the mirror home screen`);
    await ssh('~/smartmirror/app/start.sh "/"');
  }
  const line = JSON.stringify(result);
  console.log(line);
  mkdirSync(join(HERE, 'results'), { recursive: true });
  appendFileSync(join(HERE, 'results', 'frame_rate.jsonl'), line + '\n');
}

main().catch((err) => { console.error(err); process.exit(1); });
