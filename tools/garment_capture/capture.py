"""Garment capture: photos of a real garment lying flat -> the 1024 px texture the try-on code wraps around the body (docs/garments.md).

  python tools/garment_capture/capture.py --kind tee   --front front.jpg [--back back.jpg] --name my_white_tee --out web/assets/real/garments
  python tools/garment_capture/capture.py --kind pants --front front.jpg [--back back.jpg] --name my_jeans    --out web/assets/real/garments

Photos: garment flat on a plain floor or sheet that differs from the garment colour, collar / waistband at the top of the frame, camera
straight above, soft window light, whole garment in frame with a margin. Back photo: turn the garment over sideways (like a page).

Writes <out>/<name>/atlas.jpg (1024 x 1024, sRGB) and garment.json (measured colour, key points, catalog entry), and
tools/garment_capture/debug/<name>/debug_front.jpg / debug_back.jpg (outline and key points drawn on the photo, for checking).
"""
import argparse
import json
import os
import sys

import cv2
import numpy as np
from PIL import Image, ImageOps

ATLAS = 1024
# Tops layout (web/js/tryon/garments/top.js and tee.js). Atlas y is mm from the neck seam (1 px is about 1 mm).
SLEEVE_Y0, SLEEVE_SCALE, STRING_Y0, COLLAR_Y0, DOME_LEN = 744, 0.72, 959, 968, 100
FRONT_H = 12  # mm: crew neckline front centre above the shoulder line (TEE_STYLE.frontH)
TEE_HEM = {"slim": 610, "regular": 640, "relaxed": 665, "oversized": 700}      # hemMm(fit)
TEE_SLEEVE_END = {"slim": 176, "regular": 206, "relaxed": 230, "oversized": 266}  # sleeveEndMm(fit)
# Pants layout (web/js/tryon/garments/pants.js): y = 0.9 px per mm from 140 mm above the hip joint line.
P_VSCALE, P_WAIST_MM, P_CROTCH_MM, P_HEM_MM = 0.9, 40, 225, 1030


# ---------------------------------------------------------------- utilities
def srgb_to_lin(x):
    return np.where(x <= 0.04045, x / 12.92, ((x + 0.055) / 1.055) ** 2.4).astype(np.float32)


def lin_to_srgb(x):
    x = np.clip(x, 0, 1)
    return np.where(x <= 0.0031308, x * 12.92, 1.055 * np.power(x, 1 / 2.4) - 0.055).astype(np.float32)


def load_photo(path, max_side=2000, rotate=0):
    im = ImageOps.exif_transpose(Image.open(path)).convert("RGB")
    if rotate:
        im = im.rotate(-rotate, expand=True)
    s = max_side / max(im.size)
    if s < 1:
        im = im.resize((round(im.size[0] * s), round(im.size[1] * s)), Image.LANCZOS)
    return np.asarray(im, dtype=np.float32) / 255.0


def segment(img):
    """Garment mask: distance from the border (floor) colour in Lab, Otsu, cleanup, largest blob, then GrabCut refinement."""
    H, W = img.shape[:2]
    blur = cv2.GaussianBlur(img, (0, 0), max(1.5, min(H, W) / 400))
    lab = cv2.cvtColor(blur, cv2.COLOR_RGB2LAB)
    b = max(4, int(min(H, W) * 0.03))
    border = np.concatenate([lab[:b].reshape(-1, 3), lab[-b:].reshape(-1, 3), lab[:, :b].reshape(-1, 3), lab[:, -b:].reshape(-1, 3)])
    med = np.median(border, 0)
    mad = np.median(np.abs(border - med), 0) * 1.4826 + np.array([2.0, 1.5, 1.5])
    dist = np.sqrt((((lab - med) / mad) ** 2).sum(2))
    d8 = np.clip(dist / np.percentile(dist, 99.5) * 255, 0, 255).astype(np.uint8)
    _, m = cv2.threshold(d8, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    k = max(3, int(min(H, W) / 200) | 1)
    m = cv2.morphologyEx(m, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k, k)))
    m = cv2.morphologyEx(m, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k * 3, k * 3)))
    m = largest_blob(m)
    # GrabCut on a reduced image: sure background outside a dilated mask, probable foreground inside.
    s = 900 / max(H, W)
    small = cv2.resize((img * 255).astype(np.uint8), (round(W * s), round(H * s)), interpolation=cv2.INTER_AREA)
    ms = cv2.resize(m, (small.shape[1], small.shape[0]), interpolation=cv2.INTER_NEAREST)
    gc = np.full(ms.shape, cv2.GC_PR_BGD, np.uint8)
    gc[cv2.erode(ms, np.ones((9, 9), np.uint8)) > 0] = cv2.GC_PR_FGD
    gc[cv2.erode(ms, np.ones((25, 25), np.uint8)) > 0] = cv2.GC_FGD
    gc[cv2.dilate(ms, np.ones((31, 31), np.uint8)) == 0] = cv2.GC_BGD
    try:
        bgd, fgd = np.zeros((1, 65), np.float64), np.zeros((1, 65), np.float64)
        cv2.grabCut(cv2.cvtColor(small, cv2.COLOR_RGB2BGR), gc, None, bgd, fgd, 4, cv2.GC_INIT_WITH_MASK)
        g = np.where((gc == cv2.GC_FGD) | (gc == cv2.GC_PR_FGD), 255, 0).astype(np.uint8)
        g = cv2.resize(g, (W, H), interpolation=cv2.INTER_LINEAR)
        g = (g > 127).astype(np.uint8) * 255
        g = largest_blob(cv2.morphologyEx(g, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k, k))))
        if 0.6 < g.sum() / max(1, m.sum()) < 1.4:  # refuse a GrabCut result that ran away
            m = g
    except cv2.error:
        pass
    return fill_holes(m) > 0


def largest_blob(m):
    n, lab, st, _ = cv2.connectedComponentsWithStats((m > 0).astype(np.uint8), 8)
    if n <= 1:
        return m
    i = 1 + int(np.argmax(st[1:, cv2.CC_STAT_AREA]))
    return np.where(lab == i, 255, 0).astype(np.uint8)


def fill_holes(m):
    h, w = m.shape
    ff = np.zeros((h + 2, w + 2), np.uint8)
    inv = (m == 0).astype(np.uint8) * 255
    flood = inv.copy()
    cv2.floodFill(flood, ff, (0, 0), 0)
    return np.maximum(m, flood)


def fill_background(img, mask):
    """Push-pull fill: background pixels take the colour of nearby garment pixels, so samples at the edge never bring in the floor."""
    m = cv2.erode(mask.astype(np.uint8), np.ones((5, 5), np.uint8)).astype(np.float32)
    levels, cur, cm = [], img * m[..., None], m
    while min(cur.shape[:2]) > 8:
        levels.append((cur, cm))
        cur = cv2.resize(cur, (max(1, cur.shape[1] // 2), max(1, cur.shape[0] // 2)), interpolation=cv2.INTER_AREA)
        cm = cv2.resize(cm, (max(1, cm.shape[1] // 2), max(1, cm.shape[0] // 2)), interpolation=cv2.INTER_AREA)
    fill = (cur.sum((0, 1)) / max(cm.sum(), 1e-6)) * np.ones_like(cur)
    for c, w in reversed(levels):
        up = cv2.resize(fill, (c.shape[1], c.shape[0]), interpolation=cv2.INTER_LINEAR)
        col = c / np.maximum(w, 1e-6)[..., None]
        a = np.clip(w * 1.5, 0, 1)[..., None]
        fill = col * a + up * (1 - a)
    return np.where(m[..., None] > 0.5, img, fill)


def flatten_light(img, mask, sigma_px):
    """Even out the photo's light (window falloff) inside the garment, keeping wrinkles and print detail."""
    lin = srgb_to_lin(img)
    Y = lin @ np.array([0.2126, 0.7152, 0.0722], np.float32)
    m = mask.astype(np.float32)
    num = cv2.GaussianBlur(Y * m, (0, 0), sigma_px)
    den = cv2.GaussianBlur(m, (0, 0), sigma_px)
    low = num / np.maximum(den, 1e-4)
    target = float(np.median(Y[mask]))
    gain = np.clip(target / np.maximum(low, 1e-4), 0.75, 1.35)
    return lin_to_srgb(lin * gain[..., None])


def mean_colour(img, mask):
    lin = srgb_to_lin(img)[mask]
    avg = lin.mean(0)
    s = lin_to_srgb(avg)
    return avg, "#%02x%02x%02x" % tuple(int(round(float(c) * 255)) for c in s)


def neutralize(img, mask):
    lin = srgb_to_lin(img)
    avg = lin[mask].mean(0)
    Yv = float(avg @ np.array([0.2126, 0.7152, 0.0722]))
    return lin_to_srgb(lin * (Yv / np.maximum(avg, 1e-4)))


def remap(img, mx, my):
    return cv2.remap(img, mx.astype(np.float32), my.astype(np.float32), cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)


def runs(row):
    """Start/end (inclusive) of each True run in a boolean row."""
    d = np.diff(np.concatenate([[0], row.astype(np.int8), [0]]))
    return list(zip(np.where(d == 1)[0], np.where(d == -1)[0] - 1))


# ---------------------------------------------------------------- tops
def tee_points(mask, img):
    H, W = mask.shape
    ys = np.where(mask.any(1))[0]
    y0, y1 = int(ys[0]), int(ys[-1])
    L = y1 - y0
    left = np.array([np.argmax(r) if r.any() else W for r in mask])
    right = np.array([W - 1 - np.argmax(r[::-1]) if r.any() else -1 for r in mask])
    width = np.where(right >= left, right - left + 1, 0)
    lo, hi = y0 + int(0.62 * L), y1 - int(0.06 * L)
    torso_w = float(np.median(width[lo:hi]))
    # armpit: lowest row (above the torso band) whose width is clearly wider than the torso
    wide = np.where(width[y0:lo] > torso_w * 1.12)[0]
    y_pit = y0 + int(wide[-1]) if len(wide) else y0 + int(0.3 * L)
    band = slice(min(y_pit + int(0.04 * L), y1), min(y_pit + int(0.16 * L), y1))
    xl, xr = float(np.median(left[band])), float(np.median(right[band]))
    c = (xl + xr) / 2
    hw = (xr - xl) / 2
    s = (xr - xl) / 512.0  # photo px per atlas mm (the flat chest width is half the circumference = 512 atlas px)
    top = np.array([np.argmax(mask[:, x]) if mask[:, x].any() else H for x in range(W)], np.float32)
    # high point shoulder: highest silhouette point on each side of the centre, within the neck zone
    zl = np.arange(int(c - 0.5 * hw), int(c - 0.12 * hw))
    zr = np.arange(int(c + 0.12 * hw), int(c + 0.5 * hw))
    hl = int(zl[np.argmin(top[zl])]) if len(zl) else int(c - 0.3 * hw)
    hr = int(zr[np.argmin(top[zr])]) if len(zr) else int(c + 0.3 * hw)
    y_hps = float((top[hl] + top[hr]) / 2)
    nw = max((hr - hl) / 2, 30 * s)
    # front neckline depth: darkest shadow line along the centre column, 40..140 mm below the HPS line
    lum = cv2.GaussianBlur(img.mean(2), (0, 0), max(1.0, 2 * s))
    # search window scales with the neck opening (crew necks drop about 0.8 to 1.5 x the half width)
    a, b = int(y_hps + max(40 * s, 0.75 * nw)), int(min(y_hps + max(140 * s, 1.6 * nw), y_pit))
    col = lum[a:b, int(c) - int(8 * s): int(c) + int(8 * s) + 1].mean(1) if b > a + 3 else None
    if col is not None and len(col) > 5:
        dark = int(np.argmin(col))
        depth = (a + dark - y_hps) / s
    else:
        depth = 80.0
    hem = float(np.median([np.where(mask[:, x])[0][-1] for x in range(int(c - 0.3 * hw), int(c + 0.3 * hw)) if mask[:, x].any()]))
    return dict(y0=y0, y1=y1, xl=xl, xr=xr, c=c, hw=hw, s=s, y_pit=float(y_pit), hl=hl, hr=hr, y_hps=y_hps, nw=nw,
                neck_depth_mm=float(depth), hem=hem, left=left, right=right)


def sleeve_frame(mask, P, side):
    """Sleeve on the photo's right (side=+1) or left (-1): its root, axis and length, from the pixels outside the torso above the armpit."""
    H, W = mask.shape
    yy, xx = np.nonzero(mask)
    if side > 0:
        sel = (xx > P["xr"] + 2) & (yy < P["y_pit"] + 0.02 * (P["y1"] - P["y0"]))
    else:
        sel = (xx < P["xl"] - 2) & (yy < P["y_pit"] + 0.02 * (P["y1"] - P["y0"]))
    if sel.sum() < 50:
        return None
    pts = np.stack([xx[sel], yy[sel]], 1).astype(np.float32)
    # Root: middle of the armhole on the torso side line. Axis: toward the centroid of the farthest pixels (the cuff), twice.
    # (The longest axis of the pixels is no use here: short sleeves are wider than they are long.)
    xs = P["xr"] if side > 0 else P["xl"]
    col = mask[:, int(np.clip(xs + side * 3, 0, W - 1))]
    y_top = float(np.argmax(col)) if col.any() else P["y_hps"]
    root = np.array([xs, (y_top + P["y_pit"]) / 2], np.float32)
    ax = np.array([side, 0.0], np.float32)
    for _ in range(3):
        t = (pts - root) @ ax
        far = pts[t > np.percentile(t, 85)]
        d = far.mean(0) - root
        ax = (d / max(np.linalg.norm(d), 1e-6)).astype(np.float32)
    nrm = np.array([ax[1], -ax[0]], np.float32)  # perpendicular
    if nrm[1] > 0:
        nrm = -nrm  # pointing up (toward the sleeve's top edge)
    t = (pts - root) @ ax
    n = (pts - root) @ nrm
    t_end = float(np.percentile(t, 99.5))
    return dict(root=root, ax=ax, nrm=nrm, t_end=t_end, pts_t=t, pts_n=n)


def sleeve_edges(fr, nb=40):
    """Top / bottom edge of the sleeve (in n) as a function of t, from the pixel cloud, smoothed."""
    t, n = fr["pts_t"], fr["pts_n"]
    edges = np.linspace(0, fr["t_end"], nb + 1)
    hi, lo, mid = [], [], []
    for i in range(nb):
        sel = (t >= edges[i]) & (t < edges[i + 1])
        if sel.sum() < 5:
            hi.append(np.nan); lo.append(np.nan)
        else:
            hi.append(np.percentile(n[sel], 98)); lo.append(np.percentile(n[sel], 2))
        mid.append((edges[i] + edges[i + 1]) / 2)
    hi, lo, mid = np.array(hi), np.array(lo), np.array(mid)
    ok = ~np.isnan(hi)
    hi = np.interp(mid, mid[ok], hi[ok]); lo = np.interp(mid, mid[ok], lo[ok])
    k = np.ones(5) / 5
    hi = np.convolve(np.pad(hi, 2, mode="edge"), k, "valid"); lo = np.convolve(np.pad(lo, 2, mode="edge"), k, "valid")
    return mid, hi, lo


def tee_atlas(front, fmask, back, bmask, fit, args):
    P = tee_points(fmask, front)
    s, c, hw = P["s"], P["c"], P["hw"]
    hemV = TEE_HEM[fit]
    if args.neck_depth:
        P["neck_depth_mm"] = float(args.neck_depth)
    D = float(np.clip(P["neck_depth_mm"], 50, 120)) * s
    y_sh = P["y_hps"] + D + FRONT_H * s
    kv = (P["hem"] - y_sh) / ((hemV - DOME_LEN) * s)  # vertical stretch so the photo hem lands on hemV
    kv = float(np.clip(kv, 0.75, 1.35))
    u = (np.arange(ATLAS) + 0.5) / ATLAS
    v = np.arange(ATLAS, dtype=np.float32) + 0.5
    U, V = np.meshgrid(u, v)
    mx = np.zeros((ATLAS, ATLAS), np.float32); my = np.zeros_like(mx)
    src_is_back = np.zeros((ATLAS, ATLAS), bool)

    # torso panel, front: u in [0.25, 0.75]; back: u in [0.75, 1.25] (wraps through 0)
    def panel(Uw, Vw, Pp, depth, mirror_y_dome, ysh, kvp):
        # A flat lay is the panel unrolled, so u maps LINEARLY across it: u .25 (wearer's left) -> photo right edge, .75 -> left edge.
        w = 1 - 4 * (Uw - 0.25)  # +1 .. -1
        x_line = Pp["c"] + (Pp["hw"] - 3 * Pp["s"]) * w  # 3 mm inside the outline: the outline itself is fold shadow
        x_neck = Pp["c"] + Pp["nw"] * w
        y_neck = Pp["y_hps"] + depth * np.sqrt(np.clip(1 - w * w, 0, 1))  # elliptical scoop
        f = np.clip((Vw - 2) / (DOME_LEN - 2), 0, 1)
        xd = x_neck + (x_line - x_neck) * f
        yd = y_neck + (ysh - y_neck) * f
        yb = np.minimum(ysh + (Vw - DOME_LEN) * Pp["s"] * kvp, Pp["hem"] - 2 * Pp["s"])  # past the hem: repeat the hem band
        dome = Vw < DOME_LEN
        if mirror_y_dome:  # no back photo: the upper back is the fabric just below the shoulder line, reflected (no neck hole)
            yd = ysh + (DOME_LEN - Vw) * Pp["s"]
            xd = x_line
        return np.where(dome, xd, x_line), np.where(dome, yd, yb)

    body = V < SLEEVE_Y0 - 4
    fr = body & (U >= 0.25) & (U < 0.75)
    # Shoulder line (front): the shell puts the crew neckline's front centre FRONT_H above it (tee.js frontH), so anchor it there.
    x1, y1 = panel(U, V, P, D, False, y_sh, kv)
    mx[fr], my[fr] = x1[fr], y1[fr]
    bk = body & ~fr
    Ub = np.where(U < 0.25, U + 1.0, U)  # 0.75 .. 1.25
    if back is not None:
        PB = tee_points(bmask, back)
        # back photo: the wearer's right is on the photo right, so u = 0.75 -> photo right: the same form, shifted by half a turn.
        # Back neckline about 20 mm deep; its shoulder line is DOME_LEN below the shoulder high points.
        ysb = PB["y_hps"] + DOME_LEN * PB["s"]
        kvb = float(np.clip((PB["hem"] - ysb) / ((hemV - DOME_LEN) * PB["s"]), 0.75, 1.35))
        x2, y2 = panel(Ub - 0.5, V, PB, 20 * PB["s"], False, ysb, kvb)
        src_is_back[bk] = True
    else:
        PB = None
        x2, y2 = panel(1.5 - Ub, V, P, D, True, y_sh, kv)  # reflect the front about the side seams
    mx[bk], my[bk] = x2[bk], y2[bk]

    # sleeves: one shared region, wearer's left sleeve (photo right in the front photo)
    sl = (V >= SLEEVE_Y0) & (V < STRING_Y0)
    fr_s = sleeve_frame(fmask, P, +1)
    if fr_s is not None:
        mid, hi, lo = sleeve_edges(fr_s)
        mm0, mmEnd = 20.0, float(TEE_SLEEVE_END[fit])
        mm = (V - SLEEVE_Y0) / SLEEVE_SCALE
        tt = np.clip((mm - mm0) / (mmEnd - mm0), 0, 1.02) * fr_s["t_end"]
        h_ = np.interp(tt, mid, hi); l_ = np.interp(tt, mid, lo)
        uu = np.where(U < 0.25, U + 1.0, U)  # 0.25 .. 1.25 continuous around the arm
        a_front = np.clip((uu - 0.25) / 0.5, 0, 1)        # 0 top edge (outer) .. 1 underarm, front half
        a_back = np.clip((1.25 - uu) / 0.5, 0, 1)         # back half mirrored: 0.75 underarm .. 1.25 outer
        a = np.where(uu <= 0.75, a_front, a_back)
        n = h_ + (l_ - h_) * a
        sx = fr_s["root"][0] + fr_s["ax"][0] * tt + fr_s["nrm"][0] * n
        sy = fr_s["root"][1] + fr_s["ax"][1] * tt + fr_s["nrm"][1] * n
        mx[sl], my[sl] = sx[sl], sy[sl]
    # collar rib: rows from the opening edge (968) to the seam (1023), all the way round the neck
    co = V >= COLLAR_Y0
    rib = 18 * s
    uu = np.where(U < 0.25, U + 1.0, U)  # 0.25 .. 1.25
    uf = np.where(uu <= 0.75, uu, 1.5 - uu)  # back of the collar reuses the front rib (mirrored about the sides)
    w = 1 - 4 * (uf - 0.25)
    fcol = (V - COLLAR_Y0) / (ATLAS - COLLAR_Y0)
    cx = c + P["nw"] * w * (1 + 0.2 * fcol)
    cy = P["y_hps"] + D * np.sqrt(np.clip(1 - w * w, 0, 1)) + rib * fcol
    mx[co], my[co] = cx[co], cy[co]
    st = (V >= STRING_Y0) & (V < COLLAR_Y0)  # hoodie drawstrings: plain garment fabric from mid chest
    mx[st], my[st] = c, P["y_pit"]

    out = remap(front, mx, my)
    if back is not None:
        ob = remap(back, mx, my)
        out = np.where(src_is_back[..., None], ob, out)
    meas = {"chestFlatPx": round(2 * hw, 1), "pxPerAtlasMm": round(s, 4), "neckDepthMm": round(P["neck_depth_mm"], 1),
            "photoLengthMm": round((P["hem"] - P["y_hps"]) / s, 1), "verticalStretch": round(1 / kv, 3),
            "sleeveLenMm": round(fr_s["t_end"] / s, 1) if fr_s else None}
    return out, P, PB, meas, fr_s


# ---------------------------------------------------------------- pants
def pants_points(mask, img=None):
    H, W = mask.shape
    ys = np.where(mask.any(1))[0]
    y0, y1 = int(ys[0]), int(ys[-1])
    L = y1 - y0
    two = [y for y in range(y0, y1 + 1) if sum(1 for a, b in runs(mask[y]) if b - a > 0.02 * W) >= 2]
    # crotch: top of the longest stretch of two-leg rows that reaches the lower half
    y_cr = y0 + int(0.3 * L)
    if two:
        two = np.array(two)
        lower = two[two > y0 + 0.2 * L]
        if len(lower):
            y_cr = int(lower.min())
    legs = {}
    for y in range(y0, y1 + 1):
        r = [(a, b) for a, b in runs(mask[y]) if b - a > 0.02 * W]
        if not r:
            continue
        if y < y_cr or len(r) < 2:
            a, b = r[0][0], r[-1][1]
            legs[y] = ("one", a, b)
        else:
            legs[y] = ("two", r[0][0], r[0][1], r[-1][0], r[-1][1])
    # leg bottoms: last row where each leg exists, minus any dark band at the very bottom (shadow under a folded hem, shoes)
    ylL = max((y for y, t in legs.items() if t[0] == "two"), default=y1)
    if img is not None and ylL > y_cr + 10:
        lum = img.mean(2)
        rows = np.arange(y_cr, ylL + 1)
        lm = np.array([lum[y][mask[y]].mean() if mask[y].any() else 0 for y in rows])
        med = float(np.median(lm))
        k = len(lm) - 1
        while k > len(lm) * 0.8 and lm[k] < 0.7 * med:
            k -= 1
        ylL = int(rows[k])
    w_waist = np.median([legs[y][2] - legs[y][1] for y in range(y0, min(y0 + int(0.05 * L), y_cr)) if y in legs]) if L > 20 else 0
    return dict(y0=y0, y1=y1, y_cr=y_cr, y_leg_end=ylL, legs=legs, waist_px=float(w_waist))


def pants_atlas(front, fmask, back, bmask):
    P = pants_points(fmask, front)
    PB = pants_points(bmask, back) if back is not None else None
    v = np.arange(ATLAS, dtype=np.float32) + 0.5
    mm = v / P_VSCALE

    def photo_y(Pp, mmv):
        return np.interp(mmv, [P_WAIST_MM, P_CROTCH_MM, P_HEM_MM], [Pp["y0"], Pp["y_cr"], Pp["y_leg_end"]])

    def spans(Pp, y, wearer_left, back_view):
        """(outer x, inner x) of one leg at photo row y. Front view: wearer's left leg is on the photo right; back view: on the left."""
        yi = int(np.clip(round(y), Pp["y0"], Pp["y1"]))
        t = Pp["legs"].get(yi)
        k = 0
        while t is None and k < 50:
            k += 1
            t = Pp["legs"].get(yi - k) or Pp["legs"].get(yi + k)
        if t is None:
            return 0.0, 0.0
        on_right = wearer_left != back_view
        if t[0] == "one":
            a, b = t[1], t[2]
            cmid = (a + b) / 2
            return (b, cmid) if on_right else (a, cmid)
        _, a1, b1, a2, b2 = t
        return (b2, a2) if on_right else (a1, b1)

    mx = np.zeros((ATLAS, ATLAS), np.float32); my = np.zeros_like(mx)
    use_back = np.zeros((ATLAS, ATLAS), bool)
    for j in range(ATLAS):
        mmj = mm[j]
        yF = float(photo_y(P, mmj))
        blend = float(np.clip((mmj - (P_CROTCH_MM - 30)) / 60.0, 0, 1))
        q_in_f = 0.625 + 0.125 * blend        # front: outer seam 0.25 -> fly (pelvis) or inseam (leg)
        q_in_b = 0.875 - 0.125 * blend        # back: centre back seam (pelvis) or inseam (leg)
        for leg in (0, 1):  # 0: wearer's left (atlas x 0..511), 1: wearer's right (512..1023)
            xs = np.arange(512) + 0.5
            q = xs / 512.0 if leg == 0 else 1.0 - xs / 512.0
            o, i = spans(P, yF, leg == 0, False)
            f = np.clip((q - 0.25) / (q_in_f - 0.25), 0, 1)
            xf = o + (i - o) * f
            qb = np.where(q < 0.25, q + 1.0, q)  # 0.75 .. 1.25 behind
            if PB is not None:
                yB = float(photo_y(PB, mmj))
                ob, ib = spans(PB, yB, leg == 0, True)
                fb = np.clip((1.25 - qb) / (1.25 - q_in_b), 0, 1)
                xb, yb = ob + (ib - ob) * fb, np.full_like(xs, yB)
            else:
                fb = np.clip((1.25 - qb) / (1.25 - q_in_b), 0, 1)
                xb, yb = o + (i - o) * fb, np.full_like(xs, yF)
            front_half = (q >= 0.25) & (q <= q_in_f)
            cols = slice(0, 512) if leg == 0 else slice(512, 1024)
            mx[j, cols] = np.where(front_half, xf, xb)
            my[j, cols] = np.where(front_half, yF, yb)
            if PB is not None:
                use_back[j, cols] = ~front_half
    out = remap(front, mx, my)
    if back is not None:
        out = np.where(use_back[..., None], remap(back, mx, my), out)
    meas = {"waistFlatPx": P["waist_px"], "crotchY": P["y_cr"], "legEndY": P["y_leg_end"],
            "riseToLegRatio": round((P["y_cr"] - P["y0"]) / max(1, P["y_leg_end"] - P["y_cr"]), 3)}
    return out, P, PB, meas


# ---------------------------------------------------------------- debug drawing
def debug_tee(img, mask, P, fr_s, path):
    d = (img * 255).astype(np.uint8).copy()
    cnts, _ = cv2.findContours(mask.astype(np.uint8), cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    cv2.drawContours(d, cnts, -1, (0, 255, 0), 3)
    s = P["s"]
    for x in (P["xl"], P["xr"]):
        cv2.line(d, (int(x), int(P["y_pit"])), (int(x), int(P["hem"])), (255, 0, 255), 2)
    th = np.linspace(0, np.pi, 40)
    D = float(np.clip(P["neck_depth_mm"], 50, 120)) * s
    ysh = int(P["y_hps"] + D + FRONT_H * s)  # shoulder line as the atlas uses it (orange)
    cv2.line(d, (int(P["xl"]), ysh), (int(P["xr"]), ysh), (255, 128, 0), 2)
    pts = np.stack([P["c"] + P["nw"] * np.cos(th), P["y_hps"] + D * np.sin(th)], 1).astype(np.int32)
    cv2.polylines(d, [pts], False, (255, 0, 0), 3)
    for x in (P["hl"], P["hr"]):
        cv2.circle(d, (int(x), int(P["y_hps"])), 10, (0, 0, 255), -1)
    if fr_s is not None:
        r = fr_s["root"]; e = r + fr_s["ax"] * fr_s["t_end"]
        cv2.arrowedLine(d, (int(r[0]), int(r[1])), (int(e[0]), int(e[1])), (0, 200, 255), 3)
    im = Image.fromarray(d); im.thumbnail((1000, 1000)); im.save(path, quality=85)


def debug_pants(img, mask, P, path):
    d = (img * 255).astype(np.uint8).copy()
    cnts, _ = cv2.findContours(mask.astype(np.uint8), cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    cv2.drawContours(d, cnts, -1, (0, 255, 0), 2)
    W = d.shape[1]
    for y, col in ((P["y0"], (255, 0, 0)), (P["y_cr"], (255, 0, 255)), (P["y_leg_end"], (0, 0, 255))):
        cv2.line(d, (0, int(y)), (W - 1, int(y)), col, 2)
    im = Image.fromarray(d); im.thumbnail((1000, 1000)); im.save(path, quality=85)


# ---------------------------------------------------------------- main
def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--kind", choices=["tee", "pants"], required=True)
    ap.add_argument("--front", required=True)
    ap.add_argument("--back")
    ap.add_argument("--name", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--fit", default="regular", choices=list(TEE_HEM))
    ap.add_argument("--rotate", type=int, default=0, help="clockwise degrees to make the collar / waistband point up")
    ap.add_argument("--neutral", action="store_true", help="white, grey or black garment: remove the photo's colour cast")
    ap.add_argument("--neck-depth", type=float, help="tees: front neckline depth below the shoulder high points in mm, if debug_front.jpg shows the red curve wrong")
    ap.add_argument("--display-name")
    ap.add_argument("--fabric", help="real fabric scan for close-up detail, a folder in web/assets/real/fabrics (default jersey / denim_indigo)")
    ap.add_argument("--material", help="renderer material constants (renderer.js MATERIALS: cotton, denim, twill, fleece, ...)")
    ap.add_argument("--target-color", help="#rrggbb the garment should average to (phone exposure varies); keeps the photo's detail")
    ap.add_argument("--source-json", help="JSON with source/licence fields to copy into garment.json")
    ap.add_argument("--debug-dir", help="where debug_front.jpg / debug_back.jpg go (default tools/garment_capture/debug/<name>/)")
    a = ap.parse_args()

    od = os.path.join(a.out, a.name)
    os.makedirs(od, exist_ok=True)
    # The debug pictures stay out of web/, which is served to the browser.
    dd = os.path.join(a.debug_dir or os.path.join(os.path.dirname(os.path.abspath(__file__)), "debug"), a.name)
    os.makedirs(dd, exist_ok=True)
    photos = {}
    for side in ("front", "back"):
        p = getattr(a, side)
        if not p:
            continue
        img = load_photo(p, rotate=a.rotate)
        mask = segment(img)
        frac = mask.mean()
        if frac < 0.08 or frac > 0.92:
            sys.exit("%s photo: garment outline not found (covers %.0f%% of the frame). Use a plain floor that differs from the garment." % (side, frac * 100))
        photos[side] = (img, mask)
    front, fmask = photos["front"]
    back, bmask = photos.get("back", (None, None))
    # light and colour clean-up before sampling
    scale = np.sqrt(fmask.sum()) / 300.0  # ~ px per cm, roughly
    front = flatten_light(front, fmask, max(8.0, 25 * scale))
    if back is not None:
        back = flatten_light(back, bmask, max(8.0, 25 * scale))
    if a.neutral:
        front = neutralize(front, fmask)
        if back is not None:
            back = neutralize(back, bmask)
    photo_avg_lin, photo_avg_hex = mean_colour(front, fmask)
    if a.target_color:
        tgt = srgb_to_lin(np.array([int(a.target_color.lstrip("#")[i:i + 2], 16) / 255 for i in (0, 2, 4)], np.float32))
        # per-channel gain on the garment mean: sets both brightness and colour to the target, keeps every wrinkle and print
        gain = tgt / np.maximum(photo_avg_lin, 1e-4)
        front = lin_to_srgb(srgb_to_lin(front) * gain)
        if back is not None:
            back = lin_to_srgb(srgb_to_lin(back) * gain)
    avg_lin, avg_hex = mean_colour(front, fmask)
    front_f = fill_background(front, fmask)
    back_f = fill_background(back, bmask) if back is not None else None

    if a.kind == "tee":
        atlas, P, PB, meas, fr_s = tee_atlas(front_f, fmask, back_f, bmask, a.fit, a)
        debug_tee(front, fmask, P, fr_s, os.path.join(dd, "debug_front.jpg"))
        if PB is not None:
            debug_tee(back, bmask, PB, None, os.path.join(dd, "debug_back.jpg"))
        layout = {"layout": "top-v1", "hemV": TEE_HEM[a.fit], "sleeveEndMm": TEE_SLEEVE_END[a.fit], "fit": a.fit}
        category, garment, material, fabric = "top", "tee", a.material or "cotton", a.fabric or "jersey"
        fit_rows = {"photoHem": TEE_HEM[a.fit], "photoSleeve": TEE_SLEEVE_END[a.fit]}  # designs.js stretches the photo from these to other fits
    else:
        atlas, P, PB, meas = pants_atlas(front_f, fmask, back_f, bmask)
        debug_pants(front, fmask, P, os.path.join(dd, "debug_front.jpg"))
        if PB is not None:
            debug_pants(back, bmask, PB, os.path.join(dd, "debug_back.jpg"))
        layout = {"layout": "pants-v1", "vScale": P_VSCALE, "waistMm": P_WAIST_MM, "crotchMm": P_CROTCH_MM, "hemMm": P_HEM_MM}
        category, garment, material, fabric = "bottom", "pants", a.material or "denim", a.fabric or "denim_indigo"
        fit_rows = {}
    Image.fromarray((np.clip(atlas, 0, 1) * 255 + 0.5).astype(np.uint8)).save(os.path.join(od, "atlas.jpg"), quality=90)
    src = json.load(open(a.source_json, encoding="utf-8")) if a.source_json else {"source": "own photo"}
    info = {
        "name": a.name, "kind": a.kind, "photos": {"front": os.path.basename(a.front), "back": os.path.basename(a.back) if a.back else None},
        "backFromFront": a.back is None, "avgColorSrgb": avg_hex, "avgColorLinear": [round(float(x), 4) for x in avg_lin],
        "photoAvgColorSrgb": photo_avg_hex, "targetColor": a.target_color, "neutralized": bool(a.neutral),
        "measured": meas, "atlas": dict(file="atlas.jpg", size=ATLAS, **layout), "source": src,
        "catalog": {"id": a.name, "name": a.display_name or a.name.replace("_", " ").capitalize(), "category": category, "swatch": avg_hex,
                    "pattern": "solid" if garment == "tee" else material, "material": material, "garment": garment, "available": True,
                    "photo": "garments/%s/atlas.jpg" % a.name, "fabric": fabric, **fit_rows},
    }
    json.dump(info, open(os.path.join(od, "garment.json"), "w", encoding="utf-8"), indent=1)
    print(json.dumps({k: info[k] for k in ("avgColorSrgb", "measured", "atlas")}, indent=1))


if __name__ == "__main__":
    main()
