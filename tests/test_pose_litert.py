#!/usr/bin/env python3
"""Checks for server/pose_litert.py that need no model file, only numpy and opencv.

    python tests/test_pose_litert.py

- The vectorised heatmap refinement gives the same result as a plain loop over the landmarks (random heatmaps, landmarks near
  and past the edges).
- The number of anchors matches the detector's 2254 boxes.
"""
import os
import sys

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "server"))
from pose_litert import HEATMAP_KERNEL, HEATMAP_MIN_CONF, LitePose, _sigmoid, ssd_anchors  # noqa: E402


def refine_loop(u, v, heat):
    """LitePose._refine written as a plain loop: a confidence-weighted centre in a 7x7 window around each landmark."""
    hh, hw, n = heat.shape
    off = (HEATMAP_KERNEL - 1) // 2
    u2, v2 = u.copy(), v.copy()
    for i in range(min(n, u.size)):
        col, row = int(u[i] * hw), int(v[i] * hh)
        if col < 0 or col >= hw or row < 0 or row >= hh:
            continue
        r0, r1 = max(0, row - off), min(hh, row + off + 1)
        c0, c1 = max(0, col - off), min(hw, col + off + 1)
        conf = _sigmoid(heat[r0:r1, c0:c1, i].astype(np.float64))
        total = conf.sum()
        if total <= 0 or conf.max() < HEATMAP_MIN_CONF:
            continue
        rows = np.arange(r0, r1)[:, None]
        cols = np.arange(c0, c1)[None, :]
        u2[i] = (conf * cols).sum() / hw / total
        v2[i] = (conf * rows).sum() / hh / total
    return u2, v2


def check_refine():
    rng = np.random.default_rng(7)
    worst = 0.0
    for trial in range(300):
        heat = (rng.normal(0.0, 3.0, (64, 64, 39)) + (2.0 if trial % 3 else -4.0)).astype(np.float32)
        u = rng.uniform(-0.1, 1.1, 39)
        v = rng.uniform(-0.1, 1.1, 39)
        if trial % 5 == 0:
            u[:6] = [0.0, 0.999, -0.001, 1.0, 0.5, 0.01]
        a = LitePose._refine(u, v, heat)
        b = refine_loop(u, v, heat)
        worst = max(worst, float(np.abs(a[0] - b[0]).max()), float(np.abs(a[1] - b[1]).max()))
    assert worst < 1e-12, worst
    print(f"ok   vectorised refine equals the loop (max diff {worst:.1e})")


def check_anchors():
    n = ssd_anchors().shape[0]
    assert n == 2254, n
    print("ok   2254 detector anchors")


if __name__ == "__main__":
    check_refine()
    check_anchors()
    print("all pose_litert tests passed")
