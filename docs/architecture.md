# Architecture

Everything runs on the Raspberry Pi 5: camera, body tracking, drawing and the user interface. A PC is only used for testing.

```
camera (MJPEG, 1280x720)
  -> capture thread     keeps the JPEG bytes as they came, no re-encoding
  -> tracker thread     newest frame only: decode at half size, body pose and body mask
  -> sender thread      holds each frame until its own pose is known, smooths, packs
  -> WebSocket /ws/stream
browser (Chromium in kiosk mode)
  -> decode worker      JPEG to bitmap, off the main thread
  -> body model         pose + mask -> joints, spine, widths
  -> garments           3D shells rebuilt around the body for every frame
  -> WebGL2 renderer    camera picture, hidden body parts, clothes, filter
```

## Decisions

- **The screen shows the camera picture during a try-on.** Clothes on a screen cannot be lined up with a real reflection. The
  reflection sits behind the glass, and where it appears depends on where the viewer's eyes are. So the try-on shows the mirrored
  camera picture with the clothes drawn in. On the home screen the page is black, and only the clock and weather shine through the
  two-way glass.
- **Each frame is drawn with its own pose.** The tracker is slower than the camera. If the newest pose were drawn over the newest
  picture, the clothes would slide behind the body. The sender holds every frame until a pose is known for it. Frames between two
  tracked ones get a pose interpolated from both sides.
- **Smoothing without lag.** Because the frame is held anyway, the pose can be smoothed with one tracked frame before it and one
  after it. The smoothing is a local straight-line fit, so steady movement is not delayed.
- **Clothes are 3D shells, not flat pictures.** Rings are placed around the tracked skeleton and stitched into tubes. The depth
  buffer handles an arm in front of the chest, the inside of a collar, and a hoodie over a waistband.
- **The body outline sets the width.** The mask from the pose model is scanned across the torso, arms and legs, and the ring widths
  come from it. A slowly learned body shape takes over when an arm covers the outline.
- **Real light on the cloth.** The shading of the virtual cloth is mixed with the brightness of the camera picture under it, so real
  shadows and folds show up on the garment.
- **The camera is closed unless it is needed.** It opens when a try-on page connects and closes when that page leaves. The server
  listens on 127.0.0.1 only, unless it is started with `--lan`. Nothing is recorded unless someone presses Record in the developer
  overlay, and a release build turns that off.
- **It works without the internet.** The page loads no outside scripts or fonts. The only network calls are the weather
  (Open-Meteo) and, when no location is set, one rough location lookup from the public IP address.

## Stream protocol

`/ws/stream?source=camera` or `/ws/stream?source=clip:<name>`. One binary message per frame:

| part | content |
|---|---|
| `u32` little-endian | length of the header |
| header | JSON in UTF-8, padded with spaces so that 4 + length is a multiple of 4 |
| `f32[33 * 8]` | the pose, only if `hasPose`. Per joint: `x, y, z, visibility, presence, wx, wy, wz` |
| `u8[maskW * maskH]` | the body mask, 0 to 255, only if `maskW` is above 0 |
| the rest | the JPEG from the camera |

`x` and `y` go from 0 to 1 across the camera image, which is not mirrored. `z` is MediaPipe's relative depth. `wx, wy, wz` are metres
from the middle of the hips, with `wy` pointing down and `wz` pointing away from the camera. The 33 joints are the ones of MediaPipe
Pose.

```json
{"seq": 123, "t": 171234.5, "w": 1280, "h": 720, "rotate": 0, "hasPose": true, "interpolated": false,
 "maskW": 256, "maskH": 144, "maskSeq": 122, "source": "camera",
 "stats": {"capFps": 29.8, "trackFps": 19.9, "trackMs": 50.4, "sendFps": 29.7, "holdMs": 151.0, "dropped": 0}}
```

- `t` is the capture time in milliseconds. `rotate` is clockwise and is applied to the JPEG by the browser. The pose, the mask, `w`
  and `h` are already turned.
- `maskSeq` is the frame the mask was made from. Clip sources add `clipFrame`.
- `holdMs` is the time a frame waits in the server. It does not include the camera, the browser or the screen.

The browser can send JSON text back:

| message | effect |
|---|---|
| `{"cmd": "source", "source": "clip:walk_across"}` | switch between the camera and a clip |
| `{"cmd": "config", "model": "lite", "lookahead": 0}` | other model size, or no smoothing |
| `{"cmd": "record", "seconds": 30, "name": "test"}` | record this stream; refused when `devTools` is false |

The server pings after every message, and the answers tell it how far the browser has read. Once three messages are unread it waits
and then sends only the newest frame, so a slow browser never builds up delay. Only one page can be connected: a newer page closes the
old one with code 4001.

## Recordings

A `.smb` file is the exact stream written to disk: for each message its length as a little-endian `u32`, then the message. The browser
can play it back with no server and no camera, at `/tryon-dev.html?source=rec:<name>` on the development server, which looks in
`recordings/`. `tools/stream_check.py --record out.smb` also writes one.

## Simulator clips

`sim/render_clips.mjs` writes one folder per clip. The mirror plays a clip as if it came from the camera.

| file | content |
|---|---|
| `meta.json` | name, fps, number of frames, sizes, character, body shape, motion, camera height and angle |
| `frames.mjpeg` | all JPEG frames, one after the other |
| `frames.idx` | `u32` little-endian, frames + 1 numbers: where each JPEG starts |
| `truth.json` | `joints`: for each frame 33 x 8 numbers in the layout of the stream, taken from the skeleton. `yaw`, `yawHips` and `yawShoulders` in degrees |
| `labels.bin` | one byte per pixel at 320x180 for each frame: 0 background, 1 head, 2 torso, 3 upper arm, 4 forearm, 5 hand, 6 thigh, 7 shin, 8 foot |
| `preview.jpg` | one frame |

The clip of the live demo, [`demo/clips/show_outfit`](../demo/clips/show_outfit), leaves the person out of the picture. Then every
frame is the same empty room: `still` in `meta.json` names the one picture that replaces `frames.mjpeg` and `frames.idx`, and the
labels are packed as `labels.bin.gz`. With no person there is also no real arm or hand, so nothing cuts into the clothes.

## Weather and time

`GET /api/weather` always answers with status 200. When there is no location or no network the answer is
`{"ok": false, "reason": "..."}` and the home screen shows one quiet line instead of a guess. Old weather is shown for up to 6 hours
and then dropped. The clock uses the time zone of the weather location, because the time zone of a new Pi is often wrong.

## Try-on without touching anything

The tracked wrists move a pointer. Holding a hand still on a card for 1.2 seconds picks it. Clear and Back take 2 seconds and then a
second hold to confirm. A hand only counts while it is raised and away from the body, and not while the person is walking or turned
away. `tools/tryon_ui_test.mjs` checks these rules. Mouse, touch and keyboard work too:

| key | action |
|---|---|
| Left, Right | next item |
| Up, Down | next category |
| `F` | fit |
| `L` | picture filter |
| `H` | hide the panel |
| `D` | developer overlay with frame rates |
| `Esc` | back to the mirror |
