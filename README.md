# Smart Mirror with Virtual Try-On

[![tests](https://github.com/2xDeveloper/smart-mirror/actions/workflows/tests.yml/badge.svg)](https://github.com/2xDeveloper/smart-mirror/actions/workflows/tests.yml)

A mirror for the wall that shows the time and the weather, and can also dress the person in front of it in 3D clothes that follow
them live. Everything runs on one Raspberry Pi 5 with a webcam, behind a sheet of two-way mirror.

[Try it in your browser](https://2xdeveloper.github.io/smart-mirror/demo/): pick an outfit and watch it follow a simulated person, who
is left out of the picture so that only the clothes show.

![The try-on screen with a T-shirt, jeans and shoes, and the outfit panel on the right](docs/try-on.jpg)

*The try-on screen. The room is a computer-made test scene and the simulated person is left out, so only the clothes show.*

## What it does

- Shows a clock, the date, the weather with a short forecast, and a fun fact on a black page that shines through the mirror glass.
- Draws 3D T-shirts, a long-sleeve shirt, hoodies, a button-up shirt, pants and shoes on the live camera picture.
- Fits the clothes to the outline of the person and keeps them on when the person turns around. Four fits, from slim to oversized.
- Works by mouse, touch or keyboard, or without touching anything: raise a hand and hold it over a button.
- Keeps the camera closed on the home screen, and does the whole try-on without a cloud service.
- Includes the files for a 3D-printable wall mount that holds the mirror, the monitor and the Pi.

![Five more outfits from the catalog](docs/outfits.jpg)

## How it works

A Python server on the Pi reads the webcam, tracks the body and streams each frame together with its pose to a web page. The page runs
in full-screen Chromium on the same Pi and draws the clothes with WebGL2.

On a Raspberry Pi 5 with a 1024x768 screen, tracking and drawing together averaged 27 frames a second with a T-shirt and jeans, and 25
with a hoodie, jeans and boots, while a simulated person walked. The body tracking itself runs about 20 times a second, and the poses
in between are interpolated. [`docs/benchmarks.md`](docs/benchmarks.md) explains how this was measured.

- **Clothes that stay lined up.** The tracker is slower than the camera, so [`server/pipeline.py`](server/pipeline.py) holds every frame
  until its own pose is known. Frames between two tracked ones get a pose interpolated from both sides, and the smoothing does not lag
  behind steady movement.
- **Faster tracking on the Pi.** [`server/pose_litert.py`](server/pose_litert.py) runs Google's BlazePose model through LiteRT on two
  threads. With the browser drawing at the same time, a pose takes 50 ms instead of 65 ms with the MediaPipe library.
- **A fit from the real outline.** [`web/js/tryon/body-model.js`](web/js/tryon/body-model.js) scans the body mask across the torso, arms
  and legs. [`web/js/tryon/garments/top.js`](web/js/tryon/garments/top.js) then builds the shirt as rings around the body, new for
  every frame.
- **Real light on the cloth.** The shaders in [`web/js/tryon/renderer/shaders.js`](web/js/tryon/renderer/shaders.js) take shadows and folds
  from the camera picture and put them on the virtual fabric. Hidden body shapes keep a real hand visible in front of a shirt.
- **Tests without a person.** [`sim/`](sim/README.md) renders clips of a computer-made person with the exact position of every joint, so
  tracking and fit can be measured.

More detail: [architecture and stream format](docs/architecture.md), [adding clothes](docs/garments.md), [wall mount](hardware/mount/README.md).

![The home screen with clock, weather and a fun fact](docs/home-screen.png)

*The home screen, with sample weather.*

## Run it

**On a computer, without a Pi or a camera.** Needs Node 22 or newer.

```
npm ci
npm run dev
```

- `http://127.0.0.1:8090/demo/` is the live demo: moving clothes and the outfit panel.
- `http://127.0.0.1:8090/` is the home screen. There is no weather here, because that comes from the Python server.

To see the clothes on a person, render a test clip. This needs Google Chrome and downloads three character models, about 8 MB:

```
bash sim/fetch_assets.sh
node sim/render_clips.mjs --only walk_across
```

Then open `http://127.0.0.1:8090/tryon-dev.html?clip=walk_across&top=charcoal_hoodie&bottom=indigo_jeans&shoes=tan_boots`.

**On a Raspberry Pi 5** with Raspberry Pi OS (64-bit, with desktop), Chromium and a USB webcam that sends MJPEG. Copy the app from the
computer:

```
PI=user@host bash tools/deploy.sh
```

Then set it up once on the Pi:

```
cd ~/smartmirror
python3 -m venv .venv
.venv/bin/pip install -r app/server/requirements.txt
mkdir -p models
curl -o models/pose_landmarker_full.task https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_full/float16/latest/pose_landmarker_full.task
```

`~/smartmirror/app/start.sh` starts the mirror and `~/smartmirror/app/stop.sh` stops it. Settings such as a fixed weather location go in
`~/smartmirror/config.local.json`, which overrides [`server/config.json`](server/config.json).

**Tests.** The Python ones need `pip install aiohttp numpy opencv-python-headless`, the last two need Google Chrome.

```
npm test
python tests/test_weather.py
python tests/test_pose_litert.py
python tests/test_server.py
node tools/tryon_ui_test.mjs
node tools/mirror_verify.mjs
```

## Built with

Python, aiohttp, LiteRT, OpenCV, NumPy, plain JavaScript, WebGL2, Three.js (simulator only), CadQuery, Raspberry Pi 5.

## Status

Prototype, November 2026.

Pictures, fonts and fabric scans made by others are listed in [`CREDITS.md`](CREDITS.md).
