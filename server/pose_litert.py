"""BlazePose run directly through LiteRT (ai-edge-litert), so inference can use more than one core.

MediaPipe's Python Tasks API runs XNNPACK on one thread on Linux and has no option to change it. On a Raspberry Pi 5 the full
landmark model takes 37 ms on 1 thread, 25 ms on 2 and 22 ms on 3. This module runs the same two models that are inside
pose_landmarker_{lite,full,heavy}.task, with the same pre and post processing as MediaPipe's pose graphs:

  detector (224x224, only when there is no pose to track) -> rotated square ROI from the hip centre and the "full body" point
  -> landmark model on a 256x256 crop of that ROI (every frame) -> heatmap refinement -> projection back to the image
  -> world landmarks rotated by the ROI angle -> ROI for the next frame from the two auxiliary landmarks.

Differences from MediaPipe, on purpose: the person mask comes out straight at the size the stream sends (256 on the long side) instead
of being warped to the full image and resized; the landmark projection is done in pixels, which is exact for a rotated ROI on a 16:9
image (MediaPipe logs "NORM_RECT without IMAGE_DIMENSIONS is only supported for the square ROI" for the path it takes); and the
temporal one-euro smoothing MediaPipe applies in VIDEO mode is optional (`smoothing`), because the server already smooths poses with
its zero-lag lookahead filter. The mask is not blended with the previous frame's mask.

    pose = LitePose(task_path, threads=2)
    result = pose.process(bgr_640x360, t_ms)     # PoseResult or None when no person
    result.pose  33 x 8 float32 (see PoseResult)   result.mask  u8 (mask_h, mask_w) or None
"""
from __future__ import annotations

import math
import zipfile
from dataclasses import dataclass

import cv2
import numpy as np

DET_SIZE = 224
LM_SIZE = 256
ROI_SCALE = 1.25
MIN_DET_SCORE = 0.5
MIN_PRESENCE = 0.5      # MediaPipe's min_pose_presence_confidence and min_tracking_confidence defaults.
NMS_IOU = 0.3
HEATMAP_KERNEL = 7
HEATMAP_MIN_CONF = 0.5
REDETECT_EVERY = 20        # While tracking, the detector checks the tracked ROI every this many frames (0: never).


def _sigmoid(x):
    return 1.0 / (1.0 + np.exp(-np.clip(x, -60.0, 60.0)))


def ssd_anchors() -> np.ndarray:
    """Anchor centres of MediaPipe's pose detector: 5 layers, strides 8, 16, 32, 32, 32, fixed size, 2 per layer and cell."""
    strides = [8, 16, 32, 32, 32]
    out = []
    layer = 0
    while layer < len(strides):
        last = layer
        per_cell = 0
        while last < len(strides) and strides[last] == strides[layer]:
            per_cell += 2  # aspect ratio 1 plus the interpolated scale
            last += 1
        cells = math.ceil(DET_SIZE / strides[layer])
        for y in range(cells):
            for x in range(cells):
                out.extend([((x + 0.5) / cells, (y + 0.5) / cells)] * per_cell)
        layer = last
    return np.array(out, dtype=np.float32)


class OneEuro:
    """MediaPipe's OneEuroFilter, vectorised over an array of values. value_scale turns speed into object sizes per second."""

    def __init__(self, min_cutoff: float, beta: float, d_cutoff: float = 1.0):
        self.min_cutoff, self.beta, self.d_cutoff = min_cutoff, beta, d_cutoff
        self.reset()

    def reset(self):
        self.x = None
        self.raw = None
        self.dx = None
        self.t = None

    @staticmethod
    def _alpha(cutoff, dt):
        tau = 1.0 / (2.0 * math.pi * cutoff)
        return 1.0 / (1.0 + tau / dt)

    def __call__(self, value: np.ndarray, t_s: float, value_scale: float = 1.0) -> np.ndarray:
        if self.x is None or self.t is None or t_s <= self.t:
            if self.x is not None and self.t is not None and t_s <= self.t:
                return value
            self.x, self.raw, self.dx, self.t = value.copy(), value.copy(), np.zeros_like(value), t_s
            return value
        dt = t_s - self.t
        self.t = t_s
        d = (value - self.raw) * value_scale / dt
        self.raw = value.copy()
        a_d = self._alpha(self.d_cutoff, dt)
        self.dx = a_d * d + (1.0 - a_d) * self.dx
        cutoff = self.min_cutoff + self.beta * np.abs(self.dx)
        tau = 1.0 / (2.0 * math.pi * cutoff)
        a = 1.0 / (1.0 + tau / dt)
        self.x = a * value + (1.0 - a) * self.x
        return self.x


@dataclass(slots=True)
class PoseResult:
    pose: np.ndarray            # 33 x 8: x, y, z, visibility, presence, wx, wy, wz
    mask: np.ndarray | None     # u8, mask_h x mask_w
    presence: float
    detected: bool              # True when the detector ran for this frame
    roi: tuple                  # (cx, cy, size, rotation) in pixels of the processed image


class LitePose:
    def __init__(self, task_path: str, threads: int = 2, smoothing: str = "all",
                 mask_size: tuple[int, int] | None = (256, 144), redetect_every: int = REDETECT_EVERY):
        """smoothing: "all", "" or a comma list of lm, world, aux, vis (MediaPipe's one-euro filters, per part)."""
        from ai_edge_litert.interpreter import Interpreter  # Imported here: without the package the tracker uses MediaPipe.

        with zipfile.ZipFile(task_path) as z:
            det_bytes = z.read("pose_detector.tflite")
            lm_bytes = z.read("pose_landmarks_detector.tflite")
        self.det = Interpreter(model_content=det_bytes, num_threads=threads)
        self.det.allocate_tensors()
        self.lm = Interpreter(model_content=lm_bytes, num_threads=threads)
        self.lm.allocate_tensors()
        self.det_in = self.det.get_input_details()[0]["index"]
        dout = {d["name"]: d for d in self.det.get_output_details()}
        self.det_boxes = dout["Identity"]["index"]
        self.det_scores = dout["Identity_1"]["index"]
        self.lm_in = self.lm.get_input_details()[0]["index"]
        lout = {d["name"]: d for d in self.lm.get_output_details()}
        self.lm_landmarks = lout["Identity"]["index"]
        self.lm_flag = lout["Identity_1"]["index"]
        self.lm_seg = lout["Identity_2"]["index"]
        self.lm_heat = lout["Identity_3"]["index"]
        self.lm_world = lout["Identity_4"]["index"]
        self.anchors = ssd_anchors()
        self.threads = threads
        if smoothing == "all":
            smoothing = "lm,world,aux,vis"
        self.smooth = {part.strip() for part in smoothing.split(",") if part.strip()}
        self.mask_size = mask_size
        self._det_buf = np.zeros((1, DET_SIZE, DET_SIZE, 3), np.float32)
        self._lm_buf = np.zeros((1, LM_SIZE, LM_SIZE, 3), np.float32)
        self.roi = None
        # MediaPipe pose_landmark_filtering.pbtxt settings.
        self.f_lm = OneEuro(0.05, 80.0, 1.0)
        self.f_world = OneEuro(0.1, 40.0, 1.0)
        self.f_aux = OneEuro(0.01, 10.0, 1.0)
        self.vis = None
        self.det_runs = 0
        self.frames = 0
        # Re-detection while tracking. When the first detection catches someone half in the picture, the ROI can lock onto an
        # arm and stay on it for seconds. So every `redetect_every` frames the detector also runs (13 ms on 2 threads), and when
        # its ROI clearly disagrees with the tracked one, the landmark model's presence score on each decides which to keep.
        # 20 frames measured best on the Pi: the wrong lock went from 2.3 s to 0.6 s for 4 ms more hold time. 10 frames gave
        # 0.2 s for 13 ms more. Starting from a whole-frame ROI when the detector finds nobody does not work: the presence
        # score also passes on a pile of clothes, which is then tracked.
        self.redetect_every = max(0, int(redetect_every))
        self.since_detect = 0
        self.redetected = 0

    def reset(self) -> None:
        """Forget tracking state, e.g. at a source switch or a clip loop."""
        self.roi = None
        self.since_detect = 0
        self.f_lm.reset()
        self.f_world.reset()
        self.f_aux.reset()
        self.vis = None

    # ---- detector ----

    def _detect(self, img: np.ndarray):
        h, w = img.shape[:2]
        s = DET_SIZE / max(w, h)
        ox, oy = (DET_SIZE - w * s) / 2.0, (DET_SIZE - h * s) / 2.0
        # Corner-convention letterbox map, written for cv2's pixel-centre convention.
        m = np.array([[s, 0.0, ox + 0.5 * s - 0.5], [0.0, s, oy + 0.5 * s - 0.5]], np.float32)
        small = cv2.warpAffine(img, m, (DET_SIZE, DET_SIZE), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=0)
        np.multiply(small[..., ::-1], 1.0 / 127.5, out=self._det_buf[0], casting="unsafe")
        self._det_buf -= 1.0
        self.det.set_tensor(self.det_in, self._det_buf)
        self.det.invoke()
        self.det_runs += 1
        raw = self.det.get_tensor(self.det_boxes)[0]
        scores = _sigmoid(np.clip(self.det.get_tensor(self.det_scores)[0, :, 0], -100.0, 100.0))
        keep = np.nonzero(scores >= MIN_DET_SCORE)[0]
        if keep.size == 0:
            return None
        raw, scores, anchors = raw[keep], scores[keep], self.anchors[keep]
        cx = raw[:, 0] / DET_SIZE + anchors[:, 0]
        cy = raw[:, 1] / DET_SIZE + anchors[:, 1]
        bw = raw[:, 2] / DET_SIZE
        bh = raw[:, 3] / DET_SIZE
        kx = raw[:, 4::2] / DET_SIZE + anchors[:, :1]
        ky = raw[:, 5::2] / DET_SIZE + anchors[:, 1:2]
        best = int(np.argmax(scores))
        x0, y0, x1, y1 = cx - bw / 2, cy - bh / 2, cx + bw / 2, cy + bh / 2
        iw = np.clip(np.minimum(x1, x1[best]) - np.maximum(x0, x0[best]), 0, None)
        ih = np.clip(np.minimum(y1, y1[best]) - np.maximum(y0, y0[best]), 0, None)
        inter = iw * ih
        iou = inter / np.maximum(bw * bh + bw[best] * bh[best] - inter, 1e-9)
        group = iou > NMS_IOU
        group[best] = True
        wts = scores[group] / scores[group].sum()
        kxs = (kx[group] * wts[:, None]).sum(axis=0)
        kys = (ky[group] * wts[:, None]).sum(axis=0)
        # Letterbox removal: normalized tensor coords to image pixels.
        px = (kxs * DET_SIZE - ox) / s
        py = (kys * DET_SIZE - oy) / s
        return (px[0], py[0]), (px[1], py[1]), float(scores[best])

    @staticmethod
    def _roi(p0, p1) -> tuple:
        dx, dy = p1[0] - p0[0], p1[1] - p0[1]
        size = 2.0 * math.hypot(dx, dy) * ROI_SCALE
        rot = math.pi / 2 - math.atan2(-dy, dx)
        rot = (rot + math.pi) % (2 * math.pi) - math.pi
        return (float(p0[0]), float(p0[1]), float(size), float(rot))

    # ---- landmarks ----

    @staticmethod
    def _crop_matrix(roi) -> np.ndarray:
        """3x3: crop corner-convention coords (0..256) to image corner-convention coords."""
        cx, cy, size, rot = roi
        c, s = math.cos(rot), math.sin(rot)
        k = size / LM_SIZE
        tlx = cx - size / 2 * c + size / 2 * s
        tly = cy - size / 2 * s - size / 2 * c
        return np.array([[k * c, -k * s, tlx], [k * s, k * c, tly], [0.0, 0.0, 1.0]], np.float64)

    def _invoke_roi(self, img: np.ndarray, roi) -> float:
        """Runs the landmark model on the ROI's 256x256 crop and returns its presence score; the outputs stay in self.lm."""
        crop2img = self._crop_matrix(roi)
        # Crop pixel index -> image pixel index, for cv2 (pixel centres at integers).
        shift_in = np.array([[1, 0, 0.5], [0, 1, 0.5], [0, 0, 1]], np.float64)
        shift_out = np.array([[1, 0, -0.5], [0, 1, -0.5], [0, 0, 1]], np.float64)
        m = (shift_out @ crop2img @ shift_in)[:2]
        crop = cv2.warpAffine(img, m, (LM_SIZE, LM_SIZE), flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP,
                              borderMode=cv2.BORDER_REPLICATE)
        np.multiply(crop[..., ::-1], 1.0 / 255.0, out=self._lm_buf[0], casting="unsafe")
        self.lm.set_tensor(self.lm_in, self._lm_buf)
        self.lm.invoke()
        return float(_sigmoid(self.lm.get_tensor(self.lm_flag)[0, 0]))

    @staticmethod
    def _disagree(a, b) -> bool:
        """Two ROIs (cx, cy, size, rot) clearly describe different boxes: centres apart by over a third of the larger size,
        or sizes off by more than 1.5x."""
        big = max(a[2], b[2], 1e-6)
        far = math.hypot(a[0] - b[0], a[1] - b[1]) > 0.35 * big
        return far or big / max(min(a[2], b[2]), 1e-6) > 1.5

    def _reset_filters(self) -> None:
        self.f_lm.reset()
        self.f_world.reset()
        self.f_aux.reset()
        self.vis = None

    def process(self, img: np.ndarray, t_ms: float) -> PoseResult | None:
        """img: BGR uint8 (the reduced decode). t_ms: capture time, strictly increasing."""
        self.frames += 1
        h, w = img.shape[:2]
        detected = False
        presence = None
        if self.roi is None:
            found = self._detect(img)
            if found is None:
                return None
            self.roi = self._roi(found[0], found[1])
            detected = True
            self.since_detect = 0
            self._reset_filters()
        elif self.redetect_every and self.since_detect >= self.redetect_every:
            self.since_detect = 0
            found = self._detect(img)
            if found is not None:
                droi = self._roi(found[0], found[1])
                if self._disagree(droi, self.roi):
                    p_det = self._invoke_roi(img, droi)
                    p_trk = self._invoke_roi(img, self.roi)
                    if p_det > p_trk:
                        self.roi = droi
                        presence = self._invoke_roi(img, droi)  # its outputs back in the interpreter
                        detected = True
                        self.redetected += 1
                        self._reset_filters()
                    else:
                        presence = p_trk  # the tracked ROI's outputs are the last ones in the interpreter
        self.since_detect += 1
        roi = self.roi
        crop2img = self._crop_matrix(roi)
        if presence is None:
            presence = self._invoke_roi(img, roi)
        if presence < MIN_PRESENCE:
            self.roi = None
            return None
        raw = self.lm.get_tensor(self.lm_landmarks)[0].reshape(39, 5).astype(np.float64)
        u = raw[:, 0] / LM_SIZE
        v = raw[:, 1] / LM_SIZE
        heat = self.lm.get_tensor(self.lm_heat)[0]  # 64 x 64 x 39 logits
        u, v = self._refine(u, v, heat)
        # Project crop-normalized coords to image pixels (exact for a rotated square ROI on any aspect).
        pts = crop2img @ np.stack([u * LM_SIZE, v * LM_SIZE, np.ones_like(u)])
        x_px, y_px = pts[0], pts[1]
        cx, cy, size, rot = roi
        z = raw[:, 2] / LM_SIZE * size / w
        world = self.lm.get_tensor(self.lm_world)[0].reshape(39, 3).astype(np.float64)
        c, s = math.cos(rot), math.sin(rot)
        wx = c * world[:, 0] - s * world[:, 1]
        wy = s * world[:, 0] + c * world[:, 1]
        wz = world[:, 2]
        vis = _sigmoid(raw[:, 3])
        pres = _sigmoid(raw[:, 4])

        t_s = t_ms / 1000.0
        sm = self.smooth
        x_s, y_s, z_s = x_px[:33], y_px[:33], z[:33]
        wv = np.stack([wx[:33], wy[:33], wz[:33]], axis=1)
        aux = np.stack([x_px[33:35], y_px[33:35]], axis=1)
        vis_out = vis[:33]
        if "lm" in sm:
            xy = np.stack([x_px[:33], y_px[:33], z[:33] * w], axis=1)
            xy = self.f_lm(xy, t_s, 1.0 / max(size, 1e-6))
            x_s, y_s, z_s = xy[:, 0], xy[:, 1], xy[:, 2] / w
        if "world" in sm:
            wv = self.f_world(wv, t_s)
        if "aux" in sm:
            aux = self.f_aux(aux, t_s, 1.0 / max(size, 1e-6))
        if "vis" in sm:
            self.vis = vis[:33].copy() if self.vis is None else 0.1 * vis[:33] + 0.9 * self.vis
            vis_out = self.vis
        self.roi = self._roi(aux[0], aux[1])

        pose = np.empty((33, 8), np.float32)
        pose[:, 0] = x_s / w
        pose[:, 1] = y_s / h
        pose[:, 2] = z_s
        pose[:, 3] = vis_out
        pose[:, 4] = pres[:33]
        pose[:, 5:8] = wv
        mask = None
        if self.mask_size is not None:
            mask = self._mask(crop2img, w, h)
        return PoseResult(pose, mask, presence, detected, roi)

    @staticmethod
    def _refine(u, v, heat):
        """MediaPipe's RefineLandmarksFromHeatmapCalculator: kernel 7, min confidence 0.5. Vectorised over the landmarks: a
        plain loop (tests/test_pose_litert.py has one to compare with) cost 1.0 ms of a 28.4 ms frame on the Pi."""
        hh, hw, n = heat.shape
        m = min(n, u.size)
        k = HEATMAP_KERNEL
        off = (k - 1) // 2
        u2, v2 = u.copy(), v.copy()
        col = (u[:m] * hw).astype(np.int64)  # truncation toward zero, like int()
        row = (v[:m] * hh).astype(np.int64)
        idx = np.nonzero((col >= 0) & (col < hw) & (row >= 0) & (row < hh))[0]
        if idx.size == 0:
            return u2, v2
        steps = np.arange(-off, off + 1)
        rows = row[idx][:, None, None] + steps[None, :, None]          # (k, 7, 1) heatmap rows
        cols = col[idx][:, None, None] + steps[None, None, :]          # (k, 1, 7) heatmap cols
        valid = (rows >= 0) & (rows < hh) & (cols >= 0) & (cols < hw)  # (k, 7, 7): the window clipped at the edges
        win = heat[np.clip(rows, 0, hh - 1), np.clip(cols, 0, hw - 1), idx[:, None, None]].astype(np.float64)
        conf = np.where(valid, _sigmoid(win), 0.0)
        total = conf.sum(axis=(1, 2))
        good = (total > 0) & (conf.max(axis=(1, 2)) >= HEATMAP_MIN_CONF)
        if not good.any():
            return u2, v2
        safe = np.where(good, total, 1.0)
        u_new = (conf * cols).sum(axis=(1, 2)) / hw / safe
        v_new = (conf * rows).sum(axis=(1, 2)) / hh / safe
        u2[idx[good]] = u_new[good]
        v2[idx[good]] = v_new[good]
        return u2, v2

    def _mask(self, crop2img: np.ndarray, w: int, h: int) -> np.ndarray:
        mw, mh = self.mask_size
        if (w >= h) != (mw >= mh):
            mw, mh = mh, mw
        seg = self.lm.get_tensor(self.lm_seg)[0, :, :, 0]  # 256 x 256 logits in crop space
        ow, oh = mw * 2, mh * 2  # warped at twice the size, then averaged down, for smooth edges
        # mask pixel index -> image corner coords -> crop corner coords -> crop pixel index
        to_img = np.array([[w / ow, 0, 0.5 * w / ow], [0, h / oh, 0.5 * h / oh], [0, 0, 1]], np.float64)
        img2crop = np.linalg.inv(crop2img)
        to_index = np.array([[1, 0, -0.5], [0, 1, -0.5], [0, 0, 1]], np.float64)
        m = (to_index @ img2crop @ to_img)[:2]
        prob = _sigmoid(seg).astype(np.float32)
        out = cv2.warpAffine(prob, m, (ow, oh), flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP,
                             borderMode=cv2.BORDER_CONSTANT, borderValue=0.0)
        out = cv2.resize(out, (mw, mh), interpolation=cv2.INTER_AREA)
        return np.clip(out * 255.0 + 0.5, 0, 255).astype(np.uint8)
