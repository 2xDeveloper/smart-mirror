// The clip of the live demo loads through the page's own ReplaySource, starts and ends with an empty room so that it can repeat,
// and the body model follows it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { ReplaySource } from '../web/js/tryon/source.js';
import { BodyModel } from '../web/js/tryon/body-model.js';

const demo = new URL('../demo/', import.meta.url);

test('the demo clip goes from an empty room to an empty room', async (t) => {
  t.mock.method(globalThis, 'fetch', async (file) => new Response(fs.readFileSync(new URL(file, demo))));
  globalThis.Worker = class { postMessage() {} terminate() {} }; // the worker only decodes pictures, which this test does not need
  t.after(() => { delete globalThis.Worker; });

  const clip = new ReplaySource({ clip: 'show_outfit', onBundle() {} });
  await clip.load();
  assert.equal(clip.truth.joints.length, clip.frames);
  assert.equal(clip.labels.length, clip.frames * clip.labelW * clip.labelH);
  assert.ok((await clip._jpegOf(0)).byteLength > 10000, 'the picture of the room');

  const body = new BodyModel();
  const seen = [];
  for (let i = 0; i < clip.frames; i++) {
    const bundle = clip.poseBundle(i);
    body.update(bundle);
    assert.ok(Number.isFinite(body.Sx) && Number.isFinite(body.Hy), `frame ${i}`);
    if (bundle.mask.data.some((v) => v > 0)) seen.push(i);
  }
  assert.ok(seen[0] > 0 && seen.at(-1) < clip.frames - 1, `a person is in frames ${seen[0]} to ${seen.at(-1)} of ${clip.frames}`);
  assert.equal(seen.length, seen.at(-1) - seen[0] + 1, 'and never disappears in between');
});
