"""Checks the parts that build_mount.py wrote to out/.

    python hardware/mount/check_mount.py

1. Collisions: no two assembled parts may share space, including the stand-ins for the mirror, monitor, Pi, screws and wall. The one
   exception is the edge clips, which are meant to squeeze the monitor.
2. Printing without supports: slices every part every 0.2 mm in its printing position and looks for plastic that would start in mid-air.
   An area held on two sides or all the way round is a bridge (fine up to about 25 mm); anything else is reported as an overhang.
"""
import itertools
import os
import sys

import numpy as np
import trimesh
from shapely.geometry import MultiPolygon
from shapely.ops import unary_union

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "out")
TOUCHING_MM3 = 5.0  # faces that touch are modelled 0.01 mm into each other, which adds up to a few mm3


def load(path):
    m = trimesh.load_mesh(path)
    m.merge_vertices()
    return m


def stls(folder):
    return sorted(f for f in os.listdir(folder) if f.endswith(".stl"))


def collisions():
    """Pairs of assembled parts that overlap, as (a, b, mm3), the same for clips on the monitor, and the parts that are not watertight."""
    folder = os.path.join(OUT, "assembly")
    asm = {f[:-4]: load(os.path.join(folder, f)) for f in stls(folder)}
    clashes, squeezed = [], []
    for a, b in itertools.combinations([n for n in asm if n != "zz_screen"], 2):  # the screen area lies inside the monitor
        ma, mb = asm[a], asm[b]
        if not (ma.bounds[0] <= mb.bounds[1]).all() or not (mb.bounds[0] <= ma.bounds[1]).all():
            continue
        with np.errstate(divide="ignore", invalid="ignore"):  # an empty result has no centre of mass
            inter = trimesh.boolean.intersection([ma, mb], engine="manifold")
            volume = float(inter.volume) if inter is not None and len(inter.faces) else 0.0
        if volume > TOUCHING_MM3:
            (squeezed if "_clip_" in a and b == "zz_monitor" else clashes).append((a, b, round(volume, 1)))
    return clashes, squeezed, [n for n, m in asm.items() if not m.is_watertight]


def section_polys(mesh, z):
    sec = mesh.section(plane_origin=[0, 0, z], plane_normal=[0, 0, 1])
    if sec is None:
        return None
    to_2d = np.eye(4)
    to_2d[2, 3] = -z  # the same XY frame for every layer, so layers can be compared
    flat, _ = sec.to_2D(to_2D=to_2d)
    polys = [p.buffer(0) for p in flat.polygons_full if p.area > 1e-3]
    return unary_union(polys) if polys else None


def unsupported(path, layer=0.2, overhang=0.35, bridge_max=25.0):
    """Areas of each layer that the layer below does not hold, as rows with kind "bridge" or "OVERHANG"."""
    mesh = load(path)
    rows, prev, z = [], None, layer / 2
    while z < mesh.bounds[1][2]:
        cur = section_polys(mesh, z)
        if cur is not None and prev is not None:
            loose = cur.difference(prev.buffer(overhang, join_style=2))
            for g in loose.geoms if isinstance(loose, MultiPolygon) else [loose]:
                if g.is_empty or g.area < 2.0:
                    continue
                xs, ys = g.minimum_rotated_rectangle.exterior.coords.xy
                span = min(np.hypot(xs[1] - xs[0], ys[1] - ys[0]), np.hypot(xs[2] - xs[1], ys[2] - ys[1]))
                # A bridge is held on at least two separate sides, or on its whole outline; a ledge held on one side is an overhang.
                anchor = g.buffer(0.6).intersection(prev)
                held = [a for a in getattr(anchor, "geoms", [anchor]) if not a.is_empty and a.area > 0.3]
                if (len(held) >= 2 or any(a.interiors for a in held)) and span <= bridge_max:
                    kind = "bridge"
                elif span <= 1.2 or (span <= 3.5 and g.area <= 12):
                    continue  # a small step outward, or the top of a small screw hole
                else:
                    kind = "OVERHANG"
                rows.append({"z": round(z, 2), "area": round(g.area, 1), "span": round(span, 1), "kind": kind})
        if cur is not None:
            prev = cur
        z += layer
    return sorted(rows, key=lambda r: -r["span"])


def main():
    if not os.path.isdir(os.path.join(OUT, "assembly")):
        sys.exit("Run build_mount.py first.")
    clashes, squeezed, leaky = collisions()
    print("collisions:", len(clashes) or "none")
    for a, b, volume in clashes:
        print(f"  {a} and {b} share {volume} mm3")
    print(f"clips that squeeze the monitor: {len(squeezed)}, by {', '.join(sorted({str(v) for _, _, v in squeezed}))} mm3 each")
    for name in leaky:
        print("  not watertight:", name)
    print("printing without supports:")
    bad = bool(clashes or leaky)
    for f in stls(os.path.join(OUT, "print")):
        rows = unsupported(os.path.join(OUT, "print", f))
        over = [r for r in rows if r["kind"] == "OVERHANG"]
        bridges = [r["span"] for r in rows if r["kind"] == "bridge"]
        print(f"  {f[:-4]:22s} overhangs {len(over)}, bridges {len(bridges)} (longest {max(bridges, default=0):.1f} mm)")
        for r in over[:4]:
            print(f"      overhang at z = {r['z']} mm: {r['area']} mm2, {r['span']} mm wide")
        bad = bad or bool(over)
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
