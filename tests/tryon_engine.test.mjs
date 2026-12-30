// Small engine tests: binary protocol, ellipse rule, and body-model robustness on synthetic bad input.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMessage, buildMessage, indexRecording, POSE_FLOATS } from '../web/js/tryon/protocol.js';
import { BodyModel, ellipseA, ellipseW } from '../web/js/tryon/body-model.js';
import { Tee } from '../web/js/tryon/garments/tee.js';
import { Pants } from '../web/js/tryon/garments/pants.js';

function fakeRaw(fill) {
  const raw = new Float32Array(POSE_FLOATS);
  for (let i = 0; i < POSE_FLOATS; i++) raw[i] = fill ? fill(i) : i * 0.5;
  return raw;
}

test('parseMessage reads header, pose, mask and jpeg at the right offsets', () => {
  const raw = fakeRaw();
  const mask = new Uint8Array(6 * 4).map((_, i) => i);
  const jpeg = new Uint8Array([0xff, 0xd8, 1, 2, 3]);
  const buf = buildMessage({ seq: 7, t: 12.5, w: 1280, h: 720, rotate: 0, hasPose: true, maskW: 6, maskH: 4 }, raw, mask, jpeg);
  assert.equal((new DataView(buf).getUint32(0, true) + 4) % 4, 0, 'pose must start 4-byte aligned');
  const m = parseMessage(buf);
  assert.equal(m.header.seq, 7);
  // landmark 2: x at raw index 16, vis at 19, wx at 21
  assert.equal(m.pose.lm[2 * 5], raw[16]);
  assert.equal(m.pose.lm[2 * 5 + 3], raw[19]);
  assert.equal(m.pose.world[2 * 3], raw[21]);
  assert.equal(m.mask.w, 6);
  assert.deepEqual([...m.mask.data.slice(0, 3)], [0, 1, 2]);
  assert.deepEqual([...m.jpeg], [...jpeg]);
});

test('parseMessage without pose and mask', () => {
  const jpeg = new Uint8Array([9, 8, 7]);
  const m = parseMessage(buildMessage({ seq: 1, hasPose: false, maskW: 0, maskH: 0 }, null, null, jpeg));
  assert.equal(m.pose, null);
  assert.equal(m.mask, null);
  assert.deepEqual([...m.jpeg], [9, 8, 7]);
});

test('indexRecording walks length-prefixed messages', () => {
  const a = new Uint8Array(buildMessage({ seq: 1, hasPose: false, maskW: 0 }, null, null, new Uint8Array([1])));
  const b = new Uint8Array(buildMessage({ seq: 2, hasPose: false, maskW: 0 }, null, null, new Uint8Array([2, 3])));
  const out = new Uint8Array(8 + a.length + b.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, a.length, true); out.set(a, 4);
  dv.setUint32(4 + a.length, b.length, true); out.set(b, 8 + a.length);
  const idx = indexRecording(out.buffer);
  assert.equal(idx.length, 2);
  assert.equal(parseMessage(out.buffer.slice(idx[1].start, idx[1].start + idx[1].len)).header.seq, 2);
});

test('ellipse rule: frontal, side-on, and round trip', () => {
  assert.ok(Math.abs(ellipseA(100, 0, 0.65) - 100) < 1e-9);
  assert.ok(Math.abs(ellipseA(65, Math.PI / 2, 0.65) - 100) < 1e-9);
  const phi = 0.7;
  assert.ok(Math.abs(ellipseA(ellipseW(0.19, phi, 0.65), phi, 0.65) - 0.19) < 1e-9);
});

// A standing person, frontal, in a 1280x720 image. wx/wy in metres; pxPerM = 300.
const JOINTS = {
  0: [0, -0.75], 7: [0.07, -0.72], 8: [-0.07, -0.72], 11: [0.19, -0.5], 12: [-0.19, -0.5], 13: [0.23, -0.2], 14: [-0.23, -0.2], 15: [0.25, 0.05], 16: [-0.25, 0.05],
  17: [0.26, 0.12], 18: [-0.26, 0.12], 19: [0.25, 0.14], 20: [-0.25, 0.14], 23: [0.09, 0], 24: [-0.09, 0], 25: [0.1, 0.44], 26: [-0.1, 0.44], 27: [0.1, 0.86], 28: [-0.1, 0.86],
  29: [0.1, 0.9], 30: [-0.1, 0.9], 31: [0.1, 0.92], 32: [-0.1, 0.92],
};
function bundle(i, { hipY = 280, visOf = () => 1, pose = true } = {}) {
  const lm = new Float32Array(165), world = new Float32Array(99);
  for (let k = 0; k < 33; k++) {
    const q = JOINTS[k] || [0, -0.6];
    lm[k * 5] = (640 + q[0] * 300) / 1280;
    lm[k * 5 + 1] = (hipY + q[1] * 300) / 720;
    lm[k * 5 + 3] = visOf(k);
    lm[k * 5 + 4] = 1;
    world[k * 3] = q[0]; world[k * 3 + 1] = q[1]; world[k * 3 + 2] = 0;
  }
  // Solid blob mask around the body.
  const mw = 64, mh = 36, data = new Uint8Array(mw * mh);
  for (let y = 0; y < mh; y++) for (let x = 0; x < mw; x++) {
    const px = (x + 0.5) * 20, py = (y + 0.5) * 20;
    if (Math.abs(px - 640) < 60 && py > hipY - 150 && py < hipY + 270) data[y * mw + x] = 255;
  }
  return { seq: i, t: i * 33, w: 1280, h: 720, rotate: 0, pose: pose ? { lm, world } : null, mask: { w: mw, h: mh, data } };
}
function allFinite(tubes) {
  for (const t of tubes) for (let i = 0; i < t.P.length; i++) if (!Number.isFinite(t.P[i])) return false;
  return true;
}

test('no person: clothes fade out, nothing throws', () => {
  const b = new BodyModel();
  for (let i = 0; i < 30; i++) b.update(bundle(i));
  assert.ok(b.conf.torso > 0.95);
  for (let i = 30; i < 90; i++) b.update(bundle(i, { pose: false }));
  assert.ok(b.conf.torso < 0.02);
  assert.equal(b.personVisible, false);
});

test('partial body: legs out of frame keep stable held pose, garments stay finite', () => {
  const b = new BodyModel();
  const tee = new Tee({ id: 'white_tee' }), pants = new Pants({ id: 'indigo_jeans' });
  for (let i = 0; i < 30; i++) b.update(bundle(i));
  const dir0 = [b.dirX[6], b.dirY[6]]; // left thigh direction
  // Person walks closer: hips near the bottom, knees and ankles out of frame with garbage positions and low visibility.
  for (let i = 30; i < 120; i++) {
    const bu = bundle(i, { hipY: 700, visOf: (k) => (k >= 25 ? 0.05 : 1) });
    const lm = bu.pose.lm;
    for (const k of [25, 26, 27, 28]) { lm[k * 5] = Math.random() * 3; lm[k * 5 + 1] = 1.1 + Math.random(); }
    b.update(bu);
    tee.build(b, 'regular'); pants.build(b, 'regular');
    assert.ok(allFinite(tee.tubes) && allFinite(pants.tubes));
    const thighDx = b.X[25] - b.X[23], thighDy = b.Y[25] - b.Y[23];
    assert.ok(Math.hypot(thighDx, thighDy) < 0.44 * b.pxPerM * 1.35, 'bone cannot stretch');
    assert.ok(Math.abs(thighDx) < 0.2 * b.pxPerM, `thigh must not flail, dx=${thighDx}`);
  }
  assert.ok(Math.abs(b.dirX[6] - dir0[0]) < 0.05);
});

test('NaN in the pose fades instead of corrupting state', () => {
  const b = new BodyModel();
  for (let i = 0; i < 20; i++) b.update(bundle(i));
  const bu = bundle(20);
  bu.pose.lm[11 * 5] = NaN;
  b.update(bu);
  assert.ok(Number.isFinite(b.Sx));
  assert.ok(b.pxPerM > 0);
});
