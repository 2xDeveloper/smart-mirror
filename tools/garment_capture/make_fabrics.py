"""Turns scanned fabric materials into the small texture files the renderer loads from web/assets/real/fabrics/<name>/.

    python tools/garment_capture/make_fabrics.py <downloads> web/assets/real/fabrics

<downloads>/<scan>/ holds the albedo, normal_gl and rough maps of one scan (jpg or png), where <scan> is a path from FABRICS below, for
example polyhaven/cotton_jersey. The pages are https://polyhaven.com/a/<id> and https://ambientcg.com/view?id=<id> (all CC0).

Per fabric it writes:
  pack.png     512 x 512 RGBA: red and green = normal map x and y, blue = unevenness of the cloth around 0.5, alpha = roughness
  albedo.jpg   the scan's own colour, only for the fabrics that use it
and prints the scan's average colour, which goes into web/js/tryon/catalog.js as albedoAvg. The real size of each scan is in
FABRIC_TILE_M in web/js/tryon/renderer/renderer.js.
"""
import os
import sys

import cv2
import numpy as np
from PIL import Image

# name -> (scan, size of albedo.jpg in px or None)
FABRICS = {
    "jersey": ("polyhaven/cotton_jersey", None),
    "heather": ("polyhaven/jogging_melange", 512),
    "denim_indigo": ("polyhaven/denim_fabric_03", 1024),
    "denim_light": ("polyhaven/denim_fabric_04", None),
    "denim_black": ("polyhaven/denim_fabric_06", 1024),
    "poplin": ("polyhaven/stretch_poplin", None),
    "leather": ("polyhaven/leather_white", None),
    "leather_black": ("ambientcg/Leather026", None),
    "rubber": ("ambientcg/Rubber004", None),
}
SIZE = 512


def srgb_to_lin(x):
    return np.where(x <= 0.04045, x / 12.92, ((x + 0.055) / 1.055) ** 2.4)


def lin_to_srgb(x):
    x = np.clip(x, 0, 1)
    return np.where(x <= 0.0031308, x * 12.92, 1.055 * np.power(x, 1 / 2.4) - 0.055)


def wrap_blur(a, sigma):
    """Gaussian blur with wrap-around borders (keeps a tileable map tileable)."""
    pad = int(sigma * 3) + 1
    p = np.pad(a, ((pad, pad), (pad, pad)) + ((0, 0),) * (a.ndim - 2), mode="wrap")
    b = cv2.GaussianBlur(p, (0, 0), sigma)
    return b[pad:-pad, pad:-pad]


def load(path, mode="RGB"):
    return np.asarray(Image.open(path).convert(mode), dtype=np.float32) / 255.0


def find(folder, base):
    for ext in (".jpg", ".png"):
        p = os.path.join(folder, base + ext)
        if os.path.exists(p):
            return p
    return None


def to_bytes(a):
    return (a * 255 + 0.5).clip(0, 255).astype(np.uint8)


def convert(src, dst, albedo_px):
    """One scan to pack.png (and albedo.jpg). Returns the scan's average colour as #rrggbb, or None when a map is missing."""
    paths = [find(src, base) for base in ("albedo", "normal_gl", "rough")]
    if not all(paths):
        return None
    os.makedirs(dst, exist_ok=True)
    lin = srgb_to_lin(load(paths[0]))
    lum = lin @ np.array([0.2126, 0.7152, 0.0722], dtype=np.float32)
    # Remove the lighting of the scan: divide by a wide wrap-around blur (an eighth of the tile). What is left is the cloth's own unevenness.
    low = np.maximum(wrap_blur(lum, max(8.0, lum.shape[1] / 8.0)), 1e-4)
    detail = lum / low
    detail = detail / detail.mean()

    normal = cv2.resize(load(paths[1]) * 2 - 1, (SIZE, SIZE), interpolation=cv2.INTER_AREA)
    normal /= np.maximum(np.linalg.norm(normal, axis=2, keepdims=True), 1e-6)
    detail = cv2.resize(detail, (SIZE, SIZE), interpolation=cv2.INTER_AREA)
    rough = cv2.resize(load(paths[2], "L"), (SIZE, SIZE), interpolation=cv2.INTER_AREA)
    pack = np.dstack([normal[..., 0] * 0.5 + 0.5, normal[..., 1] * 0.5 + 0.5, np.clip(0.5 + (detail - 1) * 0.5, 0, 1), rough])
    Image.fromarray(to_bytes(pack), "RGBA").save(os.path.join(dst, "pack.png"), optimize=True)

    if albedo_px:  # flattened the same way, so it tiles without blotches
        flat = lin * (low.mean() / low)[..., None]
        img = Image.fromarray(to_bytes(lin_to_srgb(flat)), "RGB").resize((albedo_px, albedo_px), Image.LANCZOS)
        img.save(os.path.join(dst, "albedo.jpg"), quality=88)
    return "#%02x%02x%02x" % tuple(int(round(c * 255)) for c in lin_to_srgb(lin.reshape(-1, 3).mean(0)))


def main():
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    src_root, out_root = sys.argv[1], sys.argv[2]
    for name, (scan, albedo_px) in FABRICS.items():
        avg = convert(os.path.join(src_root, *scan.split("/")), os.path.join(out_root, name), albedo_px)
        print(f"{name:14} {'average ' + avg if avg else 'skipped, maps not found in ' + scan}")


if __name__ == "__main__":
    main()
