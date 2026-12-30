"""Tracking thread: BlazePose on a 640x360 reduced decode of the newest untracked frame.

Two engines run the same BlazePose models (the .task files in models/):
  "litert"     server/pose_litert.py, the models through ai-edge-litert (XNNPACK) on `threads` cores. The default: on a Pi 5 it
               tracks about 20 frames a second while Chromium draws, against about 15 with MediaPipe (docs/benchmarks.md).
  "mediapipe"  MediaPipe Tasks PoseLandmarker, VIDEO mode. Single threaded on Linux. Used when LiteRT is missing or fails to load.

Timestamps given to the engine strictly increase for the life of the thread, across clip loops and source switches.
"""
from __future__ import annotations

import logging
import os
import threading
import time

import cv2
import numpy as np

log = logging.getLogger("mirror.tracker")

_ROTATE = {90: cv2.ROTATE_90_CLOCKWISE, 180: cv2.ROTATE_180, 270: cv2.ROTATE_90_COUNTERCLOCKWISE}
MASK_LONG = 256
ENGINES = ("litert", "mediapipe")

_mp_lock = threading.Lock()
_mp_modules = None


def load_mediapipe():
    """Imported on first use so that plain mirror mode never loads it. Thread safe. Slow the first time (seconds)."""
    global _mp_modules
    with _mp_lock:
        if _mp_modules is None:
            import mediapipe as mp
            from mediapipe.tasks.python import BaseOptions, vision
            _mp_modules = (mp, BaseOptions, vision)
        return _mp_modules


def load_engine(engine: str) -> None:
    """Background import at server start so the first try-on does not wait for it."""
    if engine == "litert":
        try:
            import pose_litert  # noqa: F401
            from ai_edge_litert.interpreter import Interpreter  # noqa: F401
            return
        except Exception:
            log.exception("LiteRT failed to import, preloading MediaPipe instead")
    load_mediapipe()


def mask_size(w: int, h: int) -> tuple[int, int]:
    """256 on the long side, the other side keeps the aspect and stays even (1280x720 gives 256x144)."""
    if w >= h:
        return MASK_LONG, max(2, int(round(MASK_LONG * h / w / 2)) * 2)
    return max(2, int(round(MASK_LONG * w / h / 2)) * 2), MASK_LONG


def pose_array(result) -> np.ndarray | None:
    """33 x 8 floats, as the stream sends them: x, y, z, visibility, presence, wx, wy, wz."""
    if not result.pose_landmarks:
        return None
    image_lm = result.pose_landmarks[0]
    world_lm = result.pose_world_landmarks[0] if result.pose_world_landmarks else None
    out = np.zeros((33, 8), dtype=np.float32)
    for i in range(33):
        p = image_lm[i]
        row = out[i]
        row[0] = p.x
        row[1] = p.y
        row[2] = p.z
        row[3] = p.visibility or 0.0
        row[4] = p.presence or 0.0
        if world_lm is not None:
            q = world_lm[i]
            row[5] = q.x
            row[6] = q.y
            row[7] = q.z
    return out


class Tracker(threading.Thread):
    """take_frame() blocks until a frame is ready and returns it, or None to quit. on_result(frame, pose, mask, ms).

    frame needs .jpeg, .t, .rotate and .epoch. pose is 33x8 float32 or None. mask is u8 (top row first) or None.
    """

    def __init__(self, take_frame, on_result, models_dir: str, model: str = "full", engine: str = "litert",
                 threads: int = 2, cpus: set[int] | None = None, redetect_every: int | None = None):
        super().__init__(name="tracker", daemon=True)
        self.take_frame = take_frame
        self.on_result = on_result
        self.models_dir = os.path.expanduser(models_dir)
        self.wanted_model = model
        self.active_model: str | None = None
        self.wanted_engine = engine if engine in ENGINES else "litert"
        self.active_engine: str | None = None
        self.threads = max(1, min(4, int(threads)))
        self.cpus = cpus            # CPU affinity for this thread and the inference threads it creates (None: any core)
        self.redetect_every = redetect_every  # LiteRT: detector re-check every N tracked frames (None: pose_litert default)
        self.last_ts = 0
        self._landmarker = None     # MediaPipe engine
        self._lite = None           # LiteRT engine (pose_litert.LitePose)
        self._epoch = None
        self.error: str | None = None

    def set_model(self, model: str) -> None:
        self.wanted_model = model

    def _open(self) -> None:
        self._close()
        path = os.path.join(self.models_dir, f"pose_landmarker_{self.wanted_model}.task")
        started = time.perf_counter()
        if self.wanted_engine == "litert":
            try:
                from pose_litert import LitePose
                extra = {} if self.redetect_every is None else {"redetect_every": self.redetect_every}
                self._lite = LitePose(path, threads=self.threads, **extra)
                self._epoch = None
            except Exception as err:
                log.warning("LiteRT engine failed (%s), falling back to MediaPipe", err)
                self._lite = None
        if self._lite is None:
            mp, BaseOptions, vision = load_mediapipe()
            options = vision.PoseLandmarkerOptions(
                base_options=BaseOptions(model_asset_path=path),
                running_mode=vision.RunningMode.VIDEO,
                num_poses=1,
                output_segmentation_masks=True,
            )
            self._landmarker = vision.PoseLandmarker.create_from_options(options)
        self.active_engine = "litert" if self._lite is not None else "mediapipe"
        self.active_model = self.wanted_model
        log.info("landmarker %s (%s%s) ready in %.0f ms", self.active_model, self.active_engine,
                 f", {self.threads} threads" if self._lite is not None else "", (time.perf_counter() - started) * 1000)

    def _close(self) -> None:
        self._lite = None
        if self._landmarker is not None:
            try:
                self._landmarker.close()
            except Exception:
                log.exception("landmarker close")
            self._landmarker = None

    def _pin(self) -> None:
        """Keep the tracker and its XNNPACK workers (created later from this thread, so they inherit it) on their own cores, away
        from Chromium's threads: a preempted worker stalls every layer of a multi-threaded model."""
        if not self.cpus or not hasattr(os, "sched_setaffinity"):
            return
        try:
            usable = set(self.cpus) & os.sched_getaffinity(0)
            if usable:
                os.sched_setaffinity(0, usable)  # 0 = this thread on Linux
                log.info("tracker pinned to cpus %s", sorted(usable))
        except OSError as err:
            log.warning("could not pin the tracker to cpus %s: %s", sorted(self.cpus), err)

    def run(self) -> None:
        self._pin()
        try:
            while True:
                frame = self.take_frame()
                if frame is None:
                    return
                try:
                    self._track(frame)
                    self.error = None
                    self._failures = 0
                except Exception as err:
                    self.error = str(err)
                    log.exception("tracking failed")
                    if self.active_engine == "litert":
                        self._failures = getattr(self, "_failures", 0) + 1
                        if self._failures >= 3:
                            log.warning("LiteRT failed 3 times in a row, switching to MediaPipe")
                            self.wanted_engine = "mediapipe"
                    self._close()
                    self.active_model = None  # Reopen on the next frame.
                    time.sleep(0.2)
        finally:
            self._close()

    def _track(self, frame) -> None:
        if (self._landmarker is None and self._lite is None) or self.active_model != self.wanted_model:
            self._open()
        started = time.perf_counter()
        bgr = cv2.imdecode(np.frombuffer(frame.jpeg, np.uint8), cv2.IMREAD_REDUCED_COLOR_2)
        if bgr is None:
            log.warning("bad JPEG seq %s", frame.seq)
            return
        if frame.rotate in _ROTATE:
            bgr = cv2.rotate(bgr, _ROTATE[frame.rotate])
        ts = max(self.last_ts + 1, int(frame.t))
        self.last_ts = ts
        if self._lite is not None:
            epoch = getattr(frame, "epoch", None)
            if epoch != self._epoch:
                self._lite.reset()  # Source switch or clip loop: find the person again rather than trust the old ROI.
                self._epoch = epoch
            self._lite.mask_size = mask_size(bgr.shape[1], bgr.shape[0])
            result = self._lite.process(bgr, float(ts))
            pose, mask = (result.pose, result.mask) if result is not None else (None, None)
        else:
            mp, _, _ = load_mediapipe()
            rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
            image = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)
            result = self._landmarker.detect_for_video(image, ts)
            pose = pose_array(result)
            mask = None
            if pose is not None and result.segmentation_masks:
                view = np.squeeze(result.segmentation_masks[0].numpy_view())
                mw, mh = mask_size(rgb.shape[1], rgb.shape[0])
                small = cv2.resize(view, (mw, mh), interpolation=cv2.INTER_AREA)
                mask = np.clip(small * 255.0 + 0.5, 0, 255).astype(np.uint8)
        self.on_result(frame, pose, mask, (time.perf_counter() - started) * 1000.0)
