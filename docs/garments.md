# Garments

How to add clothes to the try-on. The code is in [`web/js/tryon/garments`](../web/js/tryon/garments), the list of items in
[`web/js/tryon/catalog.js`](../web/js/tryon/catalog.js).

## A new colour or pattern

Add a row to the catalog:

```js
{ id: 'navy_tee', name: 'Navy tee', category: 'top', swatch: '#1f2a44', pattern: 'solid', material: 'cotton', garment: 'tee',
  available: true, fabric: 'jersey' },
```

`garment` picks the shape: `tee`, `longsleeve`, `hoodie`, `oxford`, `pants` or `shoes`. `material` picks how the cloth reacts to light
(`MATERIALS` in `renderer/renderer.js`). Patterns are painted in `garments/designs.js`.

Optional fields. The files are in `web/assets/real`:

| field | meaning |
|---|---|
| `fabric` | scanned cloth used for the knit or weave, `fabrics/<name>/pack.png`. The default comes from `material` |
| `mottleMul` | scales how uneven that scan looks, 1 is as scanned |
| `albedo`, `albedoAvg`, `albedoTileMm`, `albedoTint` | a scanned colour picture, its average colour, its real size in mm, and the colour to tint it to (default: `swatch`) |
| `photo` | a photo of a real garment, already laid out as described below |
| `photoMix` | tops: how much of the photo's own detail to keep over the `swatch` colour, 1 is all of it |
| `photoHem`, `photoSleeve` | tees: the hem row and sleeve length the photo was made for |
| `blackLift` | makes near-black cloth a little lighter, so it does not look like a hole |
| `shoe` | shape of a shoe: `sneaker`, `runner`, `boot` or `chelsea` |

## Texture layout

Every garment has one 1024 x 1024 texture (shoes 512 x 512) that is wrapped around the body.

**Tops** (`garments/top.js`). `u` goes around the body: 0 is the middle of the back, 0.25 the wearer's left side, 0.5 the middle of the
front, 0.75 the wearer's right side. `y` is about one pixel per millimetre from the neck seam:

| rows | part |
|---|---|
| 0 to 100 | shoulders |
| 100 to the hem | body. The hem of a T-shirt is at 610 (slim), 640 (regular), 665 (relaxed) or 700 (oversized) |
| 744 to 958 | sleeves, 0.72 pixels per mm for short sleeves. Both sleeves share this area |
| 959 to 967 | hoodie strings |
| 968 to 1023 | collar |

**Pants** (`garments/pants.js`). The left half of the texture is the wearer's left leg, the right half is the right leg, mirrored. Rows
start 140 mm above the hip joints and run at 0.9 pixels per mm.

**Shoes** (`garments/shoes.js`). The upper half is the upper of the shoe, below it are the sole and the boot shaft.

## A new shape

A garment is a class with:

- `item`, its row in the catalog.
- `tubes`, a list of `Tube` objects ([`garments/tube.js`](../web/js/tryon/garments/tube.js)). They are made once in the constructor.
- `build(body, fit)`, called for every frame. It places the rings of each tube and then calls `tube.computeNormals()`. It should not
  create new objects, because garbage collection shows up as stutter.

Useful parts of the body model ([`body-model.js`](../web/js/tryon/body-model.js)). Positions are camera pixels, widths are metres:

| member | meaning |
|---|---|
| `X`, `Y`, `Z`, `rel` | joints, and how far each one can be trusted (0 to 1) |
| `pxPerM` | pixels per metre at the person's distance |
| `spineAt(t, out)` | position and directions on the spine, 0 at the hips, 1 at the shoulders |
| `torsoAAt(t)`, `armRadiusAt(k, f)`, `legRadiusAt(k, r)` | measured half-width of the torso, arm or leg. `k` is 0 for the person's left side |
| `conf` | how visible the torso, the legs and the head are (0 to 1), used to fade parts out |

Tops share one base class, `Top`, and differ in a style object and a few extra tubes (a hood, strings, a shirt collar). Nothing in the
garment code flips left and right for the mirror. The renderer does that once, at the end.

## Order of the layers

`_rebuildOutfit` in [`tryon.js`](../web/js/tryon/tryon.js) sets the drawing order: hidden body parts first (head, neck, bare forearms,
hands and ankles write depth but no colour, so the camera picture stays visible there), then shoes, pants and the top. The top is pulled
2 cm toward the viewer so that its hem stays over the waistband.

## Shoes

A shoe is a sole, an upper and, for boots, a shaft that follows the shin. The tracker's 3D foot direction is not good enough to aim a
shoe. So for each frame the code searches over direction and tilt for the shoe pose whose ankle, heel and toe land closest to the tracked
points in the picture. A foot that has stopped is held in place, so a standing person's shoes do not slide. Pants go over the shoes, and
a boot shaft ends inside the trouser leg.

## Real clothes from photos

[`tools/garment_capture/capture.py`](../tools/garment_capture/capture.py) turns one or two photos of a garment lying on the floor into the
texture above.

1. Lay the garment flat on a plain floor or sheet of a clearly different colour, collar or waistband at the top.
2. Use soft daylight and no flash. Hold the camera straight above the middle, with some floor visible on every side.
3. Take the front. Turn the garment over sideways, like a page, and take the back.
4. Run the tool:

```
pip install -r tools/garment_capture/requirements.txt
python tools/garment_capture/capture.py --kind tee --front front.jpg --back back.jpg --name my_tee --out web/assets/real/garments
```

It finds the outline of the garment, the shoulders, the neckline, the side seams and the hem, evens out the light, and warps the photo
into the layout. Look at `tools/garment_capture/debug/my_tee/debug_front.jpg` to check the points it found. The row for the catalog is in
`garment.json`, under `catalog`.

| option | use |
|---|---|
| `--kind pants` | jeans and other pants |
| `--fit` | the T-shirt fit the texture is made for |
| `--neck-depth <mm>` | sets the neckline by hand if the tool drew it in the wrong place |
| `--neutral` | removes a colour cast from white, grey and black clothes |
| `--target-color #rrggbb` | sets the average colour and keeps the folds |
| `--rotate 90` | when the collar is not at the top of the photo |
| `--fabric`, `--material` | which scanned cloth and which light settings to use |

Limits: only short-sleeve T-shirts and five-pocket pants were tested. Hoods, shirt collars and shoes are not captured. Without a photo of
the back, the back is a mirrored copy of the front.

[`tools/garment_capture/make_fabrics.py`](../tools/garment_capture/make_fabrics.py) turns downloaded fabric scans into the `fabrics`
folder.

## Look at the result

```
node tools/dev_server.mjs 8090
```

Then open `http://127.0.0.1:8090/tryon-dev.html?clip=idle_front&top=navy_tee&bottom=indigo_jeans&fit=regular`. This needs a clip from the
[simulator](../sim/README.md). Add `&frame=100` to stop on one frame. `node tools/eval_fit.mjs` measures how well the clothes cover the
body on every clip.
