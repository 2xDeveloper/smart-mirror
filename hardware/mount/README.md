# Wall mount

A 3D-printed mount that holds a two-way mirror sheet, a thin portable monitor, a Raspberry Pi 5 and a webcam, without a frame.

![Back of the mount with the parts labelled](../../docs/mount-back.jpg)

- **Backbone:** a plate on the back of the monitor. It carries the Pi and has two keyholes for wall screws.
- **Two latches:** they slide in from the top and the bottom, grip the monitor and hold the edges of the mirror. Two screws lock each
  one. The top latch has a tab for the webcam's own clip.
- **Six edge clips:** they snap over the edges and keep the mirror flat.

The front of the mirror sits 39.6 mm from the wall.

## Measure first

The model is made for these parts:

| part | size |
|---|---|
| two-way acrylic mirror | 406.4 x 304.8 x 1.0 mm (16 x 12 in) |
| monitor | 367.8 x 224.8 x 7.6 mm |

Measure yours, change the numbers at the top of [`build_mount.py`](build_mount.py) and build the files again. The latches need 3 mm of
black border above and below the screen. The side clips must not sit on a port (`side_clip_y` moves them).

## Print

The files in [`stl/`](stl) are already turned the way they should be printed. No supports are needed. The latches and clips stand
on their sides on a small area, so give them a brim.

| file | copies | plastic, solid |
|---|---|---|
| `01_backbone.stl` | 1 | 108.6 cm3 |
| `02_latch_bottom.stl` | 1 | 32.8 cm3 |
| `03_latch_top_camera.stl` | 1 | 55.2 cm3 |
| `04_clip_top_bottom.stl` | 4 | 6.4 cm3 each |
| `05_clip_side.stl` | 2 | 4.1 cm3 each |

Also needed: four M3 x 8 mm screws for the latches, four M2.5 x 6 mm screws for the Pi, and two number 8 wall screws.

## Put it together

1. Screw the Pi to the backbone.
2. Lay the mirror face down on a towel and the monitor on it, screen down and centred.
3. Put the backbone on the back of the monitor. Slide both latches in until their fingers sit over the black border of the monitor and
   their lips wrap the edge of the mirror. Tighten the screws.
4. Push the six clips onto the edges until they click.
5. Put the two wall screws 118 mm apart and level, and leave about 4.5 mm between the wall and the heads. Hang the backbone on them.
6. Clip the webcam to the tab on top.

## Build and check the files

With Python 3.11:

```
pip install -r hardware/mount/requirements.txt
python hardware/mount/build_mount.py
python hardware/mount/check_mount.py
```

`build_mount.py` writes `out/print/` (the parts to print) and `out/assembly/` (every part in place, with stand-ins for the parts you
buy). `check_mount.py` looks for parts that run into each other and slices every part to find plastic that would start in mid-air. With
the sizes above it finds no collisions and no overhangs, and the longest bridge is 12.5 mm.
