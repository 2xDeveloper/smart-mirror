// How well the clothes cover the body, measured on the simulator clips. Runs the body model and the garment builders in Node (no GPU) with
// the clip's exact poses, draws the garment outline into the label grid and compares it with labels.bin.
//   node tools/eval_fit.mjs [--every=3] [--fit=regular] [--clips=walk_across,arms]
// Reports per clip: coverage of each body part (fraction of its label pixels under the garment), spill (garment pixels on background, as a
// fraction of garment pixels), and stability (NaN count, worst vertex distance outside the person's bbox in metres, worst frame).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BodyModel } from '../web/js/tryon/body-model.js';
import { splitPose } from '../web/js/tryon/protocol.js';
import { setPerspective } from '../web/js/tryon/garments/tube.js';
import { Tee } from '../web/js/tryon/garments/tee.js';
import { Pants } from '../web/js/tryon/garments/pants.js';
import { Occluders } from '../web/js/tryon/garments/occluders.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const opts = Object.fromEntries(process.argv.slice(2).filter((a) => a.startsWith('--')).map((a) => a.slice(2).split('=')));
const every = Number(opts.every || 3);
const fit = opts.fit || 'regular';
const clipsDir = path.join(root, 'sim', 'clips');
const clips = opts.clips ? opts.clips.split(',') : fs.readdirSync(clipsDir);

function rasterTube(tube, grid, W, H, scale, depth) {
  const P = tube.P, row = tube.segs + 1;
  const tri = (a, b, c) => {
    const ax = P[a * 3] * scale, ay = P[a * 3 + 1] * scale, bx = P[b * 3] * scale, by = P[b * 3 + 1] * scale, cx = P[c * 3] * scale, cy = P[c * 3 + 1] * scale;
    const minx = Math.max(0, Math.floor(Math.min(ax, bx, cx))), maxx = Math.min(W - 1, Math.ceil(Math.max(ax, bx, cx)));
    const miny = Math.max(0, Math.floor(Math.min(ay, by, cy))), maxy = Math.min(H - 1, Math.ceil(Math.max(ay, by, cy)));
    const den = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
    if (Math.abs(den) < 1e-6) return;
    for (let y = miny; y <= maxy; y++) for (let x = minx; x <= maxx; x++) {
      const px = x + 0.5, py = y + 0.5;
      const w0 = ((by - cy) * (px - cx) + (cx - bx) * (py - cy)) / den;
      const w1 = ((cy - ay) * (px - cx) + (ax - cx) * (py - cy)) / den;
      if (w0 >= 0 && w1 >= 0 && w0 + w1 <= 1) grid[y * W + x] = 1;
    }
  };
  for (let j = 0; j < tube.rings - 1; j++) for (let i = 0; i < tube.segs; i++) {
    const a = j * row + i, b = a + 1, c = a + row, d = c + 1;
    tri(a, c, b); tri(b, c, d);
  }
}

const PARTS = { 2: 'torso', 3: 'upperArm', 4: 'forearm', 6: 'thigh', 7: 'shin' };
const rows = [];
for (const name of clips) {
  const dir = path.join(clipsDir, name);
  if (!fs.existsSync(path.join(dir, 'truth.json'))) continue;
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json')));
  const truth = JSON.parse(fs.readFileSync(path.join(dir, 'truth.json')));
  const labels = fs.readFileSync(path.join(dir, 'labels.bin'));
  const LW = meta.labelW, LH = meta.labelH, n = LW * LH;
  const body = new BodyModel();
  setPerspective(meta.w * 0.5, meta.h * 0.5, meta.w * 0.66);
  const tee = new Tee({ id: 'white_tee', category: 'top' }), pants = new Pants({ id: 'indigo_jeans', category: 'bottom' }), occ = new Occluders();
  const grid = new Uint8Array(n);
  const cov = {}, tot = {};
  let garmentPx = 0, spillPx = 0, nan = 0, worst = 0, worstFrame = -1, frames = 0;
  let yawErr = 0, yawN = 0;
  for (const p of Object.values(PARTS)) { cov[p] = 0; tot[p] = 0; }
  const mask = new Uint8Array(n);
  for (let f = 0; f < meta.frames; f++) {
    const raw = new Float32Array(33 * 8);
    for (let k = 0; k < 33; k++) raw.set(truth.joints[f][k], k * 8);
    const lab = labels.subarray(f * n, (f + 1) * n);
    for (let i = 0; i < n; i++) mask[i] = lab[i] ? 255 : 0;
    body.update({ seq: f, t: (f / meta.fps) * 1000, w: meta.w, h: meta.h, rotate: 0, pose: splitPose(raw), mask: { w: LW, h: LH, data: mask } });
    if (!body.initialized) continue;
    tee.build(body, fit); pants.build(body, fit); occ.build(body, fit, true);
    let minx = 1e9, maxx = -1e9, miny = 1e9, maxy = -1e9;
    for (let y = 0; y < LH; y++) for (let x = 0; x < LW; x++) if (lab[y * LW + x]) {
      if (x < minx) minx = x; if (x > maxx) maxx = x; if (y < miny) miny = y; if (y > maxy) maxy = y;
    }
    const sc = LW / meta.w;
    for (const g of [tee, pants, occ]) for (const tube of g.tubes) {
      const P = tube.P;
      for (let i = 0; i < P.length; i += 3) {
        if (!(Number.isFinite(P[i]) && Number.isFinite(P[i + 1]) && Number.isFinite(P[i + 2]))) { nan++; continue; }
        if (minx > maxx) continue;
        const dx = Math.max(minx / sc - P[i], P[i] - maxx / sc, 0), dy = Math.max(miny / sc - P[i + 1], P[i + 1] - maxy / sc, 0);
        const d = Math.hypot(dx, dy) / body.pxPerM;
        if (d > worst) { worst = d; worstFrame = f; }
      }
    }
    if (f % every) continue;
    frames++;
    grid.fill(0);
    for (const g of [tee, pants]) for (const tube of g.tubes) rasterTube(tube, grid, LW, LH, sc);
    for (let i = 0; i < n; i++) {
      const l = lab[i];
      if (grid[i]) { garmentPx++; if (!l) spillPx++; }
      const pn = PARTS[l];
      if (pn) { tot[pn]++; if (grid[i]) cov[pn]++; }
    }
    if (truth.yaw) {
      const d = Math.abs(((body.yawS * 180) / Math.PI - truth.yaw[f] + 540 * 3) % 360 - 180);
      yawErr += d; yawN++;
    }
  }
  const row = { clip: name, frames };
  for (const p of Object.keys(cov)) row[p] = tot[p] ? +(cov[p] / tot[p]).toFixed(3) : null;
  row.spill = +(spillPx / Math.max(1, garmentPx)).toFixed(3);
  row.nan = nan; row.worstOutM = +worst.toFixed(3); row.worstFrame = worstFrame;
  row.yawErrDeg = yawN ? +(yawErr / yawN).toFixed(1) : null;
  rows.push(row);
  console.log(JSON.stringify(row));
}
const avg = (k) => { const v = rows.map((r) => r[k]).filter((x) => x != null); return +(v.reduce((a, b) => a + b, 0) / Math.max(1, v.length)).toFixed(3); };
console.log('MEAN', JSON.stringify({ torso: avg('torso'), upperArm: avg('upperArm'), thigh: avg('thigh'), shin: avg('shin'), spill: avg('spill'), worstOutM: Math.max(...rows.map((r) => r.worstOutM)), nan: rows.reduce((a, r) => a + r.nan, 0) }));
