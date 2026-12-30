# Simulator

Renders short test clips of a computer-made person walking, turning and posing in a computer-made bedroom. The clips play through the
mirror like a camera, so the tracker, the server and the clothes can be tested with nobody in front of it. Every frame also comes with
the exact joint positions and a body part map, so results can be measured and not only looked at.

A simulated person is not a real person. These clips are good for comparing two versions of the code. They do not prove how well
the mirror works on real people.

## Characters are not included

The character models come from the [three.js examples](https://github.com/mrdoob/three.js/tree/dev/examples/models/gltf). They belong to
their makers, so neither the models nor clips that show them are in this repository. This downloads them for local testing:

```
bash sim/fetch_assets.sh
```

## Commands

Run these from the root of the project, after `npm ci`:

```
node sim/render_clips.mjs                              all 13 clips (about 1 GB in sim/clips)
node sim/render_clips.mjs --only walk_across,arms      just these clips
node sim/render_clips.mjs --only arms --seconds 2      a short version, for a quick check
node sim/render_clips.mjs --only arms --stills 0,300   single frames into sim/debug/stills
node sim/render_clips.mjs --outdir demo/clips --only show_outfit   the clip of the live demo, without the person
node sim/check_clips.mjs                               checks the files, the alignment of the truth and foot sliding
node tools/eval_fit.mjs --every=5                      how much of each body part the clothes cover
```

The output is deterministic: there is no clock and no `Math.random` in the page, so two renders on the same machine give the same bytes.

The clip list is in [`clip_list.mjs`](clip_list.mjs): walking across, walking toward the mirror, turning around, arm poses, squatting and
bending, standing still, five other body shapes, and one clip in dim evening light. The file format is in
[`docs/architecture.md`](../docs/architecture.md#simulator-clips).

## How it works

- [`page/character.js`](page/character.js) rebuilds every character onto one common skeleton with the same axes, so movement, poses and body
  shapes are written once for all of them. A body shape is a scale per bone, so a wider chest really moves the shoulders out.
- [`page/motion.js`](page/motion.js) mixes the walk and idle animations, moves the person along a path, and locks each foot to the floor while
  it carries weight (two-bone inverse kinematics), so the feet do not slide. Arm poses are solved against the measured body, so "hands on
  hips" reaches the hips of every shape.
- [`page/room.js`](page/room.js) builds the bedroom and its uneven light from code. There are no image files.
- [`page/main.js`](page/main.js) acts as the webcam: motion blur from four samples per frame, lens softness, sharpening, vignette, sensor
  noise and JPEG compression. It also draws the body part map and works out which joints are hidden behind other parts.

## On the Raspberry Pi

[`bench/`](bench) has the scripts behind [`docs/benchmarks.md`](../docs/benchmarks.md):

- [`frame_rate.mjs`](bench/frame_rate.mjs) measures the whole mirror while it tracks a clip and draws clothes. It uses `pi_sampler.py` on the
  Pi to read CPU use, temperature and the server's own numbers.
- [`track_eval.py`](bench/track_eval.py) runs only the body tracker on the clips and measures its error against the truth.
