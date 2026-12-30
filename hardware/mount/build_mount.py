"""Wall mount for the smart mirror, without a frame. A slim backbone on the monitor's back, two sliding latches that grip the
monitor's top and bottom edges and hold the mirror's edges, and six small edge clips that keep the mirror flat.

    python hardware/mount/build_mount.py

Landscape. Model axes: X right, Y up, Z toward the viewer, Z = 0 is the mirror's front face.
Stack from front to back: mirror (+ optional clear backer) | 1 mm air gap | monitor | backbone plate | Pi | wall.
Writes out/print/*.stl (turned for the printer, one of each part), out/assembly/*.stl (every part in place, zz_* are stand-ins for
the bought parts) and out/report.json.
"""
import json
import os
from dataclasses import dataclass

import cadquery as cq
from cadquery import Vector as V
from shapely.geometry import Point, box as sbox
from shapely.ops import unary_union

from cad import bx, cone, cut, cyl, export, fuse, poly_prism, prism

HERE = os.path.dirname(os.path.abspath(__file__))


@dataclass
class M:
    # The bought parts, in mm, from their listings. Measure yours and change these first.
    mir_w: float = 406.4          # 16 in, landscape
    mir_h: float = 304.8          # 12 in
    mir_t: float = 1.0            # acrylic two-way mirror
    backer_t: float = 0.0         # optional clear glass behind the mirror, 0 = none
    mon_w: float = 367.8
    mon_h: float = 224.8
    mon_t: float = 7.6
    gap: float = 1.0              # air between screen and mirror back; the latch fingers live in it
    finger_t: float = 0.7         # latch finger in front of the monitor's bezel
    finger_h: float = 3.0         # how far the finger reaches onto the bezel (keep inside the black border)
    clr: float = 0.4
    hole_comp: float = 0.3        # small printed holes come out about this much too small
    # backbone
    spine_w: float = 140.0
    plate_t: float = 5.0
    standoff: float = 25.0        # plate back to wall (Pi 5 + USB stack fits)
    # latches and clips
    latch_w: float = 48.0
    wall_t: float = 2.2
    lip_t: float = 1.6
    lip_over: float = 3.5
    clip_w: float = 22.0
    clip_hook_len: float = 14.0       # long, thin hook = a spring
    clip_hook_t: float = 1.6
    clip_squeeze: float = 0.45        # ridge stands this far proud of the monitor's back (about 0.35 mm of grip)
    tb_clip_x: float = 140.0      # top/bottom clips at +-x
    side_clip_y: float = 0.0      # side clips at this height (move them if a monitor port is there)
    cam_tab_h: float = 30.0       # camera tab rises this far above the mirror's top edge
    cam_tab_w: float = 48.0           # same width as the latch so it prints from the bed up
    pi_standoff: float = 4.0

    def hole(self, d):
        return d + self.hole_comp

    @property
    def T(self):                  # mirror stack thickness
        return self.mir_t + self.backer_t

    @property
    def z_screen(self):
        return -self.T - self.gap

    @property
    def z_mb(self):               # monitor back
        return self.z_screen - self.mon_t

    @property
    def z_pb(self):               # backbone plate back
        return self.z_mb - self.plate_t

    @property
    def z_wall(self):
        return self.z_pb - self.standoff


# ------------------------------------------------------------------ edge clip (top/bottom and sides)
def edge_clip(m: M, overhang_axis: str):
    """C-shaped clip: lip over the mirror's front edge, slot for the mirror, a thin finger in front of the monitor's
    black border and a springy hook behind the monitor with a rounded ridge. Finger + ridge squeeze the monitor's
    edge, so the clip snaps on and stays put with no tape. Built for the TOP edge in (y, z), turned for the others."""
    if overhang_axis == "y":
        e_mir, e_mon = m.mir_h / 2, m.mon_h / 2
    else:
        e_mir, e_mon = m.mir_w / 2, m.mon_w / 2
    c, w = m.clr, m.wall_t
    zl0, zl1 = 0.2, 0.2 + m.lip_t
    zs1 = -m.T - 0.2                       # spacer front (mirror back side)
    hw = m.clip_w / 2
    hook_len, hook_t = m.clip_hook_len, m.clip_hook_t
    parts = [
        bx(-hw, hw, e_mir + c, e_mir + c + w, m.z_mb - hook_t, zl1),              # outer wall
        bx(-hw, hw, e_mir - m.lip_over, e_mir + c + w, zl0, zl1),                 # lip
        bx(-hw, hw, e_mon + c, e_mir + c + 0.01, m.z_mb, zs1),                    # spacer
        bx(-hw, hw, e_mon - m.finger_h, e_mon + c + 0.01, m.z_screen + 0.1, zs1),  # finger on the black border
        bx(-hw, hw, e_mon - hook_len, e_mir + c + w, m.z_mb - hook_t, m.z_mb + 0.01),  # back + springy hook
        # rounded ridge near the hook tip, standing proud of the monitor's back: this is the squeeze
        cyl(2 * 1.0, (-hw, e_mon - hook_len + 3.0, m.z_mb - 1.0 + m.clip_squeeze), (1, 0, 0), m.clip_w),
    ]
    s = fuse(parts[0], parts[1:])
    # hollow the spacer when it is tall (top/bottom), keeps it light and quick
    if e_mir - e_mon > 14:
        s = cut(s, [bx(-hw - 1, hw + 1, e_mon + c + 2.4, e_mir + c - 2.4, m.z_mb + 1.8, zs1 - 1.8)])
    return s


# ------------------------------------------------------------------ latch (slides along the backbone)
def latch(m: M, camera_tab=False):
    """Bottom latch in its engaged position: finger in front of the monitor's bottom bezel, spacer under the
    monitor, channel cradling the mirror's bottom edge, tongue sliding in rails on the backbone's back."""
    c, w = m.clr, m.wall_t
    ymb, ymm = -m.mon_h / 2, -m.mir_h / 2          # monitor and mirror bottom edges
    zt0, zt1 = m.z_pb - 3.0, m.z_pb                 # tongue layer on the plate's back
    zs1 = -m.T - 0.2
    hw = m.latch_w / 2
    y_out = ymm - c - w
    parts = [
        bx(-hw, hw, ymb, ymb + 50.0, zt0, zt1),                                   # tongue (rides in the rails)
        bx(-hw, hw, y_out, ymb + 0.01, zt0, m.z_mb + 0.01),                       # body behind the monitor plane
        bx(-hw, hw, ymm - c, ymb - c, m.z_mb, zs1),                               # spacer below the monitor
        bx(-hw, hw, y_out, ymm - c + 0.01, zt0, 0.2 + m.lip_t),                   # outer wall
        bx(-hw, hw, y_out, ymm + m.lip_over, 0.2, 0.2 + m.lip_t),                 # mirror lip
        bx(-hw, hw, ymb - c - 0.01, ymb + m.finger_h, m.z_screen + 0.1, m.z_screen + 0.1 + m.finger_t),  # bezel finger
        bx(-hw, hw, ymb - c - 0.01, ymb - c + 1.0, m.z_screen + 0.1, zs1),       # finger root
    ]
    s = fuse(parts[0], parts[1:])
    tools = [bx(-hw - 1, hw + 1, ymm - c + 2.4, ymb - c - 2.4, m.z_mb + 1.8, zs1 - 1.8)]   # hollow spacer
    for x in (-12.0, 12.0):                                                        # adjustment slots
        tools.append(bx(x - (3.4 + m.hole_comp) / 2, x + (3.4 + m.hole_comp) / 2, ymb + 17.0, ymb + 37.0, zt0 - 1, zt1 + 1))
    s = cut(s, tools)
    if camera_tab:                                                                 # the webcam's own clip goes over it
        tw = m.cam_tab_w / 2
        s = fuse(s, [bx(-tw, tw, y_out - m.cam_tab_h, y_out + 0.01, zt0, m.z_screen)])
    return s


def rot180z(s):
    return s.rotate(V(0, 0, 0), V(0, 0, 1), 180)


# ------------------------------------------------------------------ backbone
def backbone(m: M):
    hw = m.spine_w / 2
    y0, y1 = -m.mon_h / 2, m.mon_h / 2
    s = cq.Workplane("XY").workplane(offset=m.z_pb).rect(m.spine_w, m.mon_h).extrude(m.plate_t).edges("|Z").fillet(6).val()
    adds, tools = [], []
    lw = m.latch_w / 2
    for sgn in (1, -1):                       # latch rails, top and bottom
        ya, yb = (y0, y0 + 52) if sgn < 0 else (y1 - 52, y1)
        for sx in (-1, 1):
            adds.append(bx(sx * (lw + m.clr) if sx > 0 else -(lw + m.clr + 3.0), sx * (lw + m.clr + 3.0) if sx > 0 else -(lw + m.clr),
                           ya, yb, m.z_pb - 3.0, m.z_pb + 0.01))
    # Pi 5 on standoffs, long side horizontal, USB/Ethernet end to the RIGHT, power + HDMI edge DOWN
    px0, py0 = -50.0, -2.0
    pi_holes = [(px0 + 3.5, py0 + 3.5), (px0 + 61.5, py0 + 3.5), (px0 + 3.5, py0 + 52.5), (px0 + 61.5, py0 + 52.5)]
    for x, y in pi_holes:
        adds.append(cyl(6.5, (x, y, m.z_pb + 0.01), (0, 0, -1), m.pi_standoff + 0.01))
    # wall posts: two keyhole posts at the top, two plain posts at the bottom
    posts = [(-hw + 11, y1 - 16, True), (hw - 11, y1 - 16, True), (-hw + 11, y0 + 14, False), (hw - 11, y0 + 14, False)]
    for x, y, key in posts:
        adds.append(cq.Workplane("XY").workplane(offset=m.z_wall).center(x, y).rect(18, 26).extrude(m.standoff + 0.01)
                    .edges("|Z").fillet(3).val())
    s = fuse(s, adds)
    for x, y, key in posts:                   # hollow posts: 2.4 mm walls, keyhole posts keep a 2.5 mm wall-side skin
        top = m.z_wall + (10.5 if key else -1)    # keyhole posts: 2 mm solid floor under the screw-head pocket
        tools.append(cq.Workplane("XY").workplane(offset=top).center(x, y).rect(18 - 4.8, 26 - 4.8)
                     .extrude(m.z_pb - 0.6 - top).edges("|Z").fillet(1).val())
    for x, y, key in posts:
        if key:   # keyhole: drop over a screw head, slide down 10 mm. Entry at the bottom, slot above it.
            # The pocket's sides slope 45 deg into the 5 mm slot instead of a flat 2.8 mm ledge, so it prints
            # with nothing hanging in the air. The head rests on the slopes.
            ye, zw = y - 6, m.z_wall
            trap = [(-5.3, zw + 8.5), (5.3, zw + 8.5), (5.3, zw + 5.3), (2.5, zw + 2.5), (-2.5, zw + 2.5), (-5.3, zw + 5.3)]
            tools.append(prism([(x + px, ye, pz) for px, pz in trap], (0, 8.5, 0)))
            tools.append(cone(5.0, 10.6, 2.8, (x, ye + 8.5, zw + 2.5), (0, 0, 1)))    # far end: countersink shape,
            tools.append(cyl(10.6, (x, ye + 8.5, zw + 5.3), (0, 0, 1), 3.2))          # centres the head when hung
            tools.append(bx(x - 2.5, x + 2.5, ye, ye + 11, zw - 1, zw + 3.0))
            tools.append(cyl(9.6, (x, ye, zw - 1), (0, 0, 1), 7.0))                 # entry hole, wall face to 6 mm deep
            tools.append(cone(9.6, 10.6, 0.5, (x, ye, zw + 4.8), (0, 0, 1)))        # round end flares at 45 deg too
            tools.append(cyl(10.6, (x, ye, zw + 5.3), (0, 0, 1), 3.2))
    for x, y in pi_holes:
        tools.append(cyl(m.hole(2.2), (x, y, m.z_pb + 0.5), (0, 0, -1), m.pi_standoff + 1.0))
    for sy in (1, -1):                        # latch screw pilots (M3 self-tapping, not through the plate)
        for x in (-12.0, 12.0):
            tools.append(cyl(m.hole(2.6), (x, sy * (m.mon_h / 2 - 27.0), m.z_pb - 0.01), (0, 0, 1), 4.5))
    # lightening windows, away from standoffs, rails, posts
    region = sbox(-hw + 7, y0 + 7, hw - 7, y1 - 7)
    keep = [Point(x, y).buffer(7.5) for x, y in pi_holes]
    keep += [sbox(-lw - 6, -1e3, lw + 6, y0 + 58), sbox(-lw - 6, y1 - 58, lw + 6, 1e3)]   # latch zones
    keep += [sbox(x - 14, y - 18, x + 14, y + 18) for x, y, _ in posts]                   # around the posts
    keep += [sbox(-5, -1e3, 5, 1e3), sbox(-1e3, 20, 1e3, 29), sbox(-1e3, -36, 1e3, -27)]  # ribs
    avail = region.difference(unary_union(keep))
    for g in getattr(avail, "geoms", [avail]):
        g = g.buffer(-3, join_style=1).buffer(3, join_style=1)
        for gg in getattr(g, "geoms", [g]):
            if not gg.is_empty and gg.area > 300:
                tools.append(poly_prism(gg.simplify(0.3), m.z_pb - 1, m.z_mb + 1))
    s = cut(s, tools)
    info = {"pi_holes": pi_holes, "pi_xy": (px0, py0), "posts": posts}
    return s, info


def stand_ins(m: M, info):
    d = {}
    d["mirror"] = bx(-m.mir_w / 2, m.mir_w / 2, -m.mir_h / 2, m.mir_h / 2, -m.mir_t, 0)
    if m.backer_t:
        d["backer"] = bx(-m.mir_w / 2, m.mir_w / 2, -m.mir_h / 2, m.mir_h / 2, -m.T, -m.mir_t)
    d["monitor"] = bx(-m.mon_w / 2, m.mon_w / 2, -m.mon_h / 2, m.mon_h / 2, m.z_mb, m.z_screen)
    d["screen"] = bx(-344.2 / 2, 344.2 / 2, -193.6 / 2, 193.6 / 2, m.z_screen - 0.05, m.z_screen)
    px0, py0 = info["pi_xy"]
    zb = m.z_pb - m.pi_standoff
    d["pi"] = fuse(bx(px0, px0 + 85, py0, py0 + 56, zb - 1.6, zb), [
        bx(px0 + 8, px0 + 52, py0 + 8, py0 + 48, zb - 1.6 - 12, zb - 1.6),            # Active Cooler
        bx(px0 + 64, px0 + 88, py0 + 1, py0 + 55, zb - 1.6 - 16.5, zb - 1.6)])         # USB + Ethernet
    heads = []
    for sy in (1, -1):
        for x in (-12.0, 12.0):
            heads.append(cyl(5.8, (x, sy * (m.mon_h / 2 - 27.0), m.z_pb - 3.0), (0, 0, -1), 2.2))
    d["screw_heads"] = fuse(heads[0], heads[1:])
    ws = []   # #8 wall screws where the mount hangs: 9 mm pan head, underside 4.7 mm off the wall, in the end cone
    for x, y, key in info["posts"]:
        if key:
            ys = y - 6 + 8.5
            ws += [cyl(9.0, (x, ys, m.z_wall + 4.7), (0, 0, 1), 3.0), cyl(4.2, (x, ys, m.z_wall), (0, 0, 1), 4.7)]
    d["wall_screws"] = fuse(ws[0], ws[1:])
    d["wall"] = bx(-600, 600, -600, 600, m.z_wall - 5, m.z_wall)
    return d


def to_bed(s, how):
    """Turns a part the way it is printed and puts it in the middle of the bed."""
    if how == "face_down":
        s = s.rotate(V(0, 0, 0), V(0, 1, 0), 180)
    elif how == "x_side":                      # profile in YZ lies on the bed
        s = s.rotate(V(0, 0, 0), V(0, 1, 0), -90)
    bb = s.BoundingBox()
    return s.translate(V(-(bb.xmin + bb.xmax) / 2, -(bb.ymin + bb.ymax) / 2, -bb.zmin))


def main():
    m = M()
    out = os.path.join(HERE, "out")
    for sub in ("print", "assembly"):
        os.makedirs(os.path.join(out, sub), exist_ok=True)
        for f in os.listdir(os.path.join(out, sub)):
            if f.endswith(".stl"):
                os.remove(os.path.join(out, sub, f))
    spine, info = backbone(m)
    lat_b = latch(m)
    lat_t = rot180z(latch(m, camera_tab=True))
    clip_tb = edge_clip(m, "y")
    clip_side = edge_clip(m, "x")       # built along y like the top clip; turned onto the side below
    asm = {"01_backbone": spine, "02_latch_bottom": lat_b, "03_latch_top_camera": lat_t}
    for i, (x, sy) in enumerate([(m.tb_clip_x, 1), (-m.tb_clip_x, 1), (m.tb_clip_x, -1), (-m.tb_clip_x, -1)]):
        c = clip_tb.translate(V(x, 0, 0))
        asm[f"04_clip_tb_{i}"] = c if sy > 0 else c.rotate(V(x, 0, 0), V(x, 0, 1), 180)
    for i, sx in enumerate((1, -1)):
        c = clip_side.rotate(V(0, 0, 0), V(0, 0, 1), -90)          # top clip turned so it points at +x
        c = c.translate(V(0, m.side_clip_y, 0))
        asm[f"05_clip_side_{i}"] = c if sx > 0 else c.rotate(V(0, m.side_clip_y, 0), V(0, m.side_clip_y, 1), 180)
    prints = [("01_backbone", spine, "face_down", 1), ("02_latch_bottom", lat_b, "x_side", 1),
              ("03_latch_top_camera", lat_t, "x_side", 1), ("04_clip_top_bottom", clip_tb, "x_side", 4),
              ("05_clip_side", clip_side, "x_side", 2)]
    rep = {"parts": [], "z": {"mirror_front": 0, "screen": m.z_screen, "monitor_back": m.z_mb,
           "plate_back": m.z_pb, "wall": m.z_wall}, "depth_from_wall_mm": round(-m.z_wall, 1)}
    for name, s, how, qty in prints:
        b = to_bed(s, how)
        bb = b.BoundingBox()
        export(b, os.path.join(out, "print", name + ".stl"))
        rep["parts"].append({"name": name, "qty": qty, "bed_mm": [round(bb.xlen, 1), round(bb.ylen, 1), round(bb.zlen, 1)],
                             "solid_cm3": round(s.Volume() / 1000, 1), "valid": bool(s.isValid())})
        print(f"  {name:28s} x{qty}  {bb.xlen:6.1f} x {bb.ylen:6.1f} x {bb.zlen:5.1f}  {s.Volume() / 1000:6.1f} cm3 valid={s.isValid()}")
    for name, s in asm.items():
        export(s, os.path.join(out, "assembly", name + ".stl"))
    for name, s in stand_ins(m, info).items():
        export(s, os.path.join(out, "assembly", "zz_" + name + ".stl"))
    rep["layout"] = {"posts": info["posts"], "pi_holes": info["pi_holes"]}
    with open(os.path.join(out, "report.json"), "w") as f:
        json.dump(rep, f, indent=1)
    print(f"depth from wall to mirror front: {-m.z_wall:.1f} mm")


if __name__ == "__main__":
    main()
