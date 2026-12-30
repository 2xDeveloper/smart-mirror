#!/usr/bin/env node
// Checks rendered clips against the clip format (docs/architecture.md, "Simulator clips") and measures how well the truth lines
// up with the picture. Everything printed is measured from the files on disk.
//
//   node sim/check_clips.mjs [--clipsdir sim/clips] [names...]
//
// Checks:
//   files      all files present; idx is frames+1 u32s, monotonic, ends at the mjpeg size; every offset is a JPEG (SOI..EOI)
//   labels     size is labelW*labelH*frames; values are 0..8
//   truth      frames x 33 x 8; yaw per frame; world is hip centred; finite
//   left/right person's left (11) is on image right whenever truth says they face the camera, reversed from behind
//   alignment  percentage of visible main joints whose label pixel (within 1 pixel) is a part that joint belongs to
//   skate      from sim/debug/<name>.motion.json. slip: largest distance a foot moved while the pipeline says it is planted.
//              ground speed: horizontal ankle speed in every frame the ankle is within 1.5 cm of its lowest height, however the
//              pipeline classified that frame. A planted foot should read near zero.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const simDir = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const cdIdx = args.indexOf('--clipsdir');
const clipsDir = cdIdx >= 0 ? path.resolve(args[cdIdx + 1]) : path.join(simDir, 'clips');
const names = args.filter((a, i) => !a.startsWith('--') && (cdIdx < 0 || i !== cdIdx + 1));
const list = names.length ? names : fs.readdirSync(clipsDir).filter((d) => fs.existsSync(path.join(clipsDir, d, 'meta.json')));

const OWN = {
  11: [2, 3], 12: [2, 3], 13: [3, 4], 14: [3, 4], 15: [4, 5], 16: [4, 5],
  23: [2, 6], 24: [2, 6], 25: [6, 7], 26: [6, 7], 27: [7, 8], 28: [7, 8],
};
const MAIN = Object.keys(OWN).map(Number);
let allOk = true;
const totals = { bytes: 0, frames: 0 };
const rows = [];

for (const name of list) {
  const dir = path.join(clipsDir, name);
  const problems = [];
  const need = ['meta.json', 'frames.mjpeg', 'frames.idx', 'truth.json', 'labels.bin', 'preview.jpg'];
  for (const f of need) if (!fs.existsSync(path.join(dir, f))) problems.push('missing ' + f);
  if (problems.length) { console.log(name, 'FAIL', problems); allOk = false; continue; }
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
  for (const k of ['name', 'fps', 'frames', 'w', 'h', 'labelW', 'labelH', 'character', 'bodyShape', 'motion', 'camera', 'offsets']) {
    if (meta[k] === undefined) problems.push('meta lacks ' + k);
  }
  if (meta.fps !== 30 || meta.w !== 1280 || meta.h !== 720 || meta.labelW !== 320 || meta.labelH !== 180 || meta.offsets !== 'frames.idx') problems.push('meta values differ from the clip format');
  const N = meta.frames;

  // frames
  const idxBuf = fs.readFileSync(path.join(dir, 'frames.idx'));
  if (idxBuf.length !== (N + 1) * 4) problems.push(`idx length ${idxBuf.length / 4} != ${N + 1}`);
  const mjpegSize = fs.statSync(path.join(dir, 'frames.mjpeg')).size;
  const fd = fs.openSync(path.join(dir, 'frames.mjpeg'), 'r');
  let prev = -1, badJpeg = 0;
  const two = Buffer.alloc(2);
  for (let i = 0; i <= N; i++) {
    const o = idxBuf.readUInt32LE(i * 4);
    if (o <= prev) problems.push('idx not increasing at ' + i);
    prev = o;
    if (i < N) {
      fs.readSync(fd, two, 0, 2, o);
      if (two[0] !== 0xff || two[1] !== 0xd8) badJpeg++;
      const end = idxBuf.readUInt32LE((i + 1) * 4);
      fs.readSync(fd, two, 0, 2, end - 2);
      if (two[0] !== 0xff || two[1] !== 0xd9) badJpeg++;
    }
  }
  fs.closeSync(fd);
  if (prev !== mjpegSize) problems.push(`idx ends at ${prev}, mjpeg size ${mjpegSize}`);
  if (badJpeg) problems.push(`${badJpeg} bad JPEG markers`);

  // labels
  const lw = meta.labelW, lh = meta.labelH;
  const labels = fs.readFileSync(path.join(dir, 'labels.bin'));
  if (labels.length !== lw * lh * N) problems.push(`labels size ${labels.length}`);
  let maxLabel = 0;
  const hist = new Array(9).fill(0);
  for (let i = 0; i < labels.length; i++) { const v = labels[i]; hist[Math.min(v, 8)]++; if (v > maxLabel) maxLabel = v; }
  if (maxLabel > 8) problems.push('label value above 8');
  for (let c = 1; c <= 8; c++) if (hist[c] === 0) problems.push('label class never seen: ' + c);

  // truth
  const truth = JSON.parse(fs.readFileSync(path.join(dir, 'truth.json'), 'utf8'));
  if (truth.joints.length !== N) problems.push('truth frames ' + truth.joints.length);
  if (truth.yaw.length !== N) problems.push('yaw length ' + truth.yaw.length);
  let hipOff = 0, inLabel = 0, nearLabel = 0, nVis = 0, lrFront = 0, nFront = 0, lrBack = 0, nBack = 0, nan = 0, personPx = 0, visMain = 0, allMain = 0;
  let yawJump = 0;
  for (let f = 0; f < N; f++) {
    const J = truth.joints[f];
    if (J.length !== 33) problems.push('joints in frame ' + f);
    for (const j of J) { if (j.length !== 8) problems.push('landmark size'); for (const v of j) if (!Number.isFinite(v)) nan++; }
    hipOff = Math.max(hipOff, Math.abs(J[23][5] + J[24][5]) / 2, Math.abs(J[23][6] + J[24][6]) / 2, Math.abs(J[23][7] + J[24][7]) / 2);
    const yaw = ((truth.yaw[f] + 180) % 360 + 360) % 360 - 180;
    if (Math.abs(yaw) < 35 && J[11][3] && J[12][3]) { nFront++; if (J[11][0] > J[12][0]) lrFront++; }
    if (Math.abs(yaw) > 145 && J[11][4] && J[12][4]) { nBack++; if (J[11][0] < J[12][0]) lrBack++; }
    if (f > 0) yawJump = Math.max(yawJump, Math.abs(truth.yaw[f] - truth.yaw[f - 1]));
    const base = f * lw * lh;
    for (const m of MAIN) {
      allMain++;
      if (!J[m][3]) continue;
      visMain++;
      const x = Math.floor(J[m][0] * lw), y = Math.floor(J[m][1] * lh);
      nVis++;
      let hit = false, near = false;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= lw || yy >= lh) continue;
          const l = labels[base + yy * lw + xx];
          if (OWN[m].includes(l)) { hit = true; if (dx === 0 && dy === 0) near = true; }
        }
      }
      if (hit) nearLabel++;
      if (near) inLabel++;
    }
    let cnt = 0;
    for (let i = 0; i < lw * lh; i++) if (labels[base + i]) cnt++;
    personPx += cnt;
  }
  if (nan) problems.push(nan + ' non-finite values in truth');
  if (hipOff > 0.001) problems.push('world not hip centred, max offset ' + hipOff);

  let skate = null;
  const mp = path.join(simDir, 'debug', name + '.motion.json');
  if (fs.existsSync(mp)) {
    const d = JSON.parse(fs.readFileSync(mp, 'utf8'));
    skate = { slipMaxCm: d.slipMax * 100, slipMeanCm: d.slipN ? (d.slipSum / d.slipN) * 100 : 0 };
    const speeds = [];
    for (const key of ['ankleL', 'ankleR']) {
      const a = d[key];
      let minY = Infinity;
      for (let i = 1; i < a.length; i += 3) minY = Math.min(minY, a[i]);
      for (let i = 3; i + 2 < a.length; i += 3) {
        if (a[i + 1] < minY + 0.015 && a[i - 2] < minY + 0.015) {
          speeds.push(Math.hypot(a[i] - a[i - 3], a[i + 2] - a[i - 1]) * 30);
        }
      }
    }
    speeds.sort((x, y) => x - y);
    skate.groundSpeedP50 = speeds.length ? speeds[Math.floor(speeds.length * 0.5)] : 0;
    skate.groundSpeedP95 = speeds.length ? speeds[Math.floor(speeds.length * 0.95)] : 0;
    skate.groundFrames = speeds.length;
  }
  const sizes = {};
  let bytes = 0;
  for (const f of need) { const s = fs.statSync(path.join(dir, f)).size; sizes[f] = s; bytes += s; }
  totals.bytes += bytes;
  totals.frames += N;
  const ok = problems.length === 0;
  if (!ok) allOk = false;
  rows.push({
    name, character: meta.character, shape: meta.bodyShape, motion: meta.motion, frames: N, seconds: N / meta.fps, MB: bytes / 1e6,
    KBperJpeg: mjpegSize / N / 1024,
    jointInLabel: (100 * inLabel) / Math.max(1, nVis), jointNearLabel: (100 * nearLabel) / Math.max(1, nVis),
    visMainPct: (100 * visMain) / Math.max(1, allMain),
    lrFront: nFront ? `${lrFront}/${nFront}` : '-', lrBack: nBack ? `${lrBack}/${nBack}` : '-',
    maxYawStepDeg: yawJump,
    personPctOfFrame: (100 * personPx) / (N * lw * lh),
    slipMaxCm: skate ? skate.slipMaxCm : null,
    groundSpeedP50: skate ? skate.groundSpeedP50 : null,
    groundSpeedP95: skate ? skate.groundSpeedP95 : null,
    ok, problems,
  });
}

console.log('clip            character        shape    motion       frames    MB  KB/jpg  joint-in-label  within-1px  vis%  L/R front   L/R back   slip cm  ground m/s p50 p95  ok');
for (const r of rows) {
  console.log(`${r.name.padEnd(15)} ${r.character.padEnd(16)} ${r.shape.padEnd(8)} ${r.motion.padEnd(12)} ${String(r.frames).padStart(6)} ${r.MB.toFixed(1).padStart(6)} ${r.KBperJpeg.toFixed(1).padStart(6)} ${r.jointInLabel.toFixed(1).padStart(14)} ${r.jointNearLabel.toFixed(1).padStart(10)} ${r.visMainPct.toFixed(0).padStart(5)} ${String(r.lrFront).padStart(10)} ${String(r.lrBack).padStart(10)} ${(r.slipMaxCm === null ? '-' : r.slipMaxCm.toFixed(2)).padStart(8)} ${(r.groundSpeedP50 === null ? '-' : r.groundSpeedP50.toFixed(3)).padStart(12)} ${(r.groundSpeedP95 === null ? '-' : r.groundSpeedP95.toFixed(3)).padStart(6)}  ${r.ok ? 'ok' : 'FAIL ' + r.problems.join('; ')}`);
}
console.log(`total ${rows.length} clips, ${totals.frames} frames, ${(totals.bytes / 1e6).toFixed(1)} MB`);
fs.mkdirSync(path.join(simDir, 'debug'), { recursive: true });
fs.writeFileSync(path.join(simDir, 'debug', 'check_clips.json'), JSON.stringify({ rows, totals }, null, 1));
process.exit(allOk ? 0 : 1);
