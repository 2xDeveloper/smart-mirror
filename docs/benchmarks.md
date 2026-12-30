# Benchmarks

Measured on a Raspberry Pi 5 (8 GB, 2.4 GHz) on November 7, 2026, with the mirror's browser at 1024x768 on the same Pi. The raw rows are in
[`sim/bench/results`](../sim/bench/results).

All of these runs used the [simulator](../sim/README.md) in place of the camera: a computer-made person at 1280x720 and 30 frames a
second. That makes every run the same, but it does not show how well a real person is tracked.

## Frame rate of the whole mirror

[`sim/bench/frame_rate.mjs`](../sim/bench/frame_rate.mjs) starts the mirror on the Pi, waits 14 seconds, and then reads the page's own
frame counter once a second: 30 times while the person walks, and 15 to 25 times while they stand still. The tracker runs on the
same Pi at the same time.

| outfit | walking, average | walking, lowest second | standing, average | tracker |
|---|---|---|---|---|
| T-shirt with a print, jeans | 27.1 fps | 25.0 fps | 28.1 fps | 19.8 poses/s |
| hoodie, jeans, boots | 25.4 fps | 21.6 fps | 26.5 fps | 19.9 poses/s |

The whole Pi used 3.2 of its 4 cores, stayed at or below 58 C, and did not slow itself down.

Things to know about these numbers:

- The server sent 30 frames a second in both runs. The browser drew 25 to 28 of them.
- The tracker makes about 20 poses a second. The frames in between use a pose interpolated from the tracked frames on both sides.
- The renderer that was measured had two more shading effects than the one in this repository: extra folds that followed the pose, and
  extra shadows from the arms. The closest build without them drew 28.9 frames a second with the T-shirt and jeans (lowest second
  24.6). The version in this repository was not measured again.
- A frame waits about 150 ms in the server, so that its own pose can be drawn on it (`holdMs`). The full delay from the camera to the
  screen was not measured.

## Choosing the tracker

The mirror started with the MediaPipe Tasks library. The same body model through LiteRT, on two threads, is faster on the Pi while the
browser is drawing. These runs used an earlier and lighter renderer with the T-shirt and jeans, so the drawing speed stayed near 30.

| setting | poses/s | time per pose | hold | jitter while walking | whole Pi |
|---|---|---|---|---|---|
| MediaPipe, full model | 15.4 | 64.7 ms | 184 ms | 2.66 px | 2.2 cores |
| **LiteRT, full model, 2 threads (used)** | **19.9** | **50.4 ms** | **151 ms** | **2.69 px** | **3.2 cores** |
| LiteRT, full model, 3 threads | 19.9 | 50.1 ms | 150 ms | not measured | 3.5 cores |
| LiteRT, full model, 2 threads, no smoothing | 20.3 | 49.1 ms | 96 ms | 3.29 px | 3.2 cores |
| LiteRT, lite model, 2 threads | 26.8 | 37.3 ms | 112 ms | 3.06 px | 3.2 cores |

Jitter is how much the error of a joint changes from one frame to the next, in pixels of the 1280x720 picture. The last three rows were
run without the detector check that is described below.

What this showed:

- A third thread does not help. The model alone takes 24.8 ms on an idle Pi with two threads, and about 38 ms while the browser draws,
  with about one core still free. Giving the tracker and the browser their own cores did not help either. The slowdown looks like
  shared memory traffic, not a lack of processor time.
- Turning the smoothing off cuts the hold from 147 to 96 ms, but the pose jitters 23% more while walking. It stays an option
  (`"lookahead": 0`).
- The lite model is faster, but its error was larger on all seven walking clips with normal light. It stays an option
  (`"model": "lite"`).

## Accuracy of the tracker

[`sim/bench/track_eval.py`](../sim/bench/track_eval.py) runs only the tracker, on every frame of 13 clips, and compares it with the exact
joint positions. The error is the average over the 12 main joints, in pixels of the 1280x720 picture.

| setting | person found | error | left and right swapped | jitter standing still | body mask overlap | time per frame |
|---|---|---|---|---|---|---|
| MediaPipe, full | 99.9% | 8.5 px | 1.6% | 0.11 px | 0.934 | 43.8 ms |
| LiteRT, full, 2 threads | 99.9% | 8.7 px | 1.8% | 0.03 px | 0.934 | 28.5 ms |
| LiteRT, lite, 2 threads | 99.9% | 7.9 px | 0.9% | 0.03 px | 0.928 | 20.6 ms |

So LiteRT gives the same accuracy as MediaPipe in two thirds of the time. The worst clip for the full model is the one in dim evening
light: 15 to 17 px, with left and right swapped in 13 to 15% of the frames.

## A bug that the clips did not show

The tracker follows a box around the person from frame to frame. When somebody walked into view half cut off, that box could lock onto
one arm and stay there for more than two seconds. The full-body detector now runs again every 20 frames. If it clearly disagrees with the
box, the pose model scores both and the better one wins. In a replay of the recording that showed the problem, the wrong lock went from
2.3 seconds to 0.6 seconds. The check adds about 4 ms to the hold.
