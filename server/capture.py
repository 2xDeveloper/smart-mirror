"""Frame sources. CameraSource and ClipSource have the same interface:

    src = CameraSource(cfg_camera) or ClipSource(clip_dir)
    src.start(on_frame)     # on_frame(t_ms, jpeg_bytes, w, h, discontinuity, clip_frame) from the source's own thread
    src.stop()              # returns once the device or file is released
    src.status() -> dict

Frames are the original JPEG bytes, never re-encoded. w and h are the size of the JPEG itself, before any rotate.
A read failure or an unplugged camera never raises: it shows in status() and the source keeps retrying until stop().
"""
from __future__ import annotations

import json
import logging
import os
import subprocess
import threading
import time
from collections import deque
from pathlib import Path

# Must be set before the first capture opens. Seconds. Without it a stalled camera blocks read() for 10 s per retry.
os.environ.setdefault("OPENCV_VIDEOIO_V4L_SELECT_TIMEOUT", "2")

import cv2  # noqa: E402
import numpy as np  # noqa: E402

log = logging.getLogger("mirror.capture")

RETRY_S = 1.0
FAILS_BEFORE_REOPEN = 3


def mono_ms() -> float:
    return time.monotonic() * 1000.0


class _FpsMeter:
    def __init__(self, window_s: float = 2.0):
        self.window_ms = window_s * 1000.0
        self.times: deque[float] = deque()

    def tick(self, now: float) -> None:
        self.times.append(now)

    def fps(self, now: float) -> float:
        times = self.times
        while times and now - times[0] > self.window_ms:
            times.popleft()
        if len(times) < 2:
            return 0.0
        return (len(times) - 1) * 1000.0 / max(1.0, times[-1] - times[0])


class CameraSource:
    kind = "camera"

    def __init__(self, cfg: dict):
        self.device = cfg.get("device", "/dev/video0")
        self.width = int(cfg.get("width", 1280))
        self.height = int(cfg.get("height", 720))
        self.fps = int(cfg.get("fps", 30))
        self.power_line = cfg.get("power_line_frequency", 2)
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._on_frame = None
        self._open = False
        self._error: str | None = None
        self._meter = _FpsMeter()
        self._size = (self.width, self.height)
        self._lock = threading.Lock()

    def start(self, on_frame) -> None:
        self._on_frame = on_frame
        self._stop.clear()
        self._thread = threading.Thread(target=self._run, name="camera", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        thread = self._thread
        if thread is not None:
            # read() normally returns within a frame. A stalled camera returns within the select timeout at worst.
            thread.join(timeout=5.0)
            if thread.is_alive():
                log.warning("camera thread still in read() after 5 s, it releases the device when read() returns")
        self._thread = None

    def status(self) -> dict:
        with self._lock:
            fps = self._meter.fps(mono_ms())
        return {"open": self._open, "fps": round(fps, 1), "device": self.device, "error": self._error}

    def _open_device(self):
        if not os.path.exists(self.device):
            self._error = f"{self.device} not found"
            return None
        cap = cv2.VideoCapture(self.device, cv2.CAP_V4L2)
        if not cap.isOpened():
            cap.release()
            self._error = f"could not open {self.device}"
            return None
        cap.set(cv2.CAP_PROP_FOURCC, cv2.VideoWriter_fourcc(*"MJPG"))
        cap.set(cv2.CAP_PROP_FRAME_WIDTH, self.width)
        cap.set(cv2.CAP_PROP_FRAME_HEIGHT, self.height)
        cap.set(cv2.CAP_PROP_FPS, self.fps)
        cap.set(cv2.CAP_PROP_BUFFERSIZE, 1)
        cap.set(cv2.CAP_PROP_CONVERT_RGB, 0)
        w = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
        h = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
        self._size = (w, h)
        self._set_power_line()
        log.info("camera open %s %dx%d", self.device, w, h)
        return cap

    def _set_power_line(self) -> None:
        if self.power_line is None:
            return
        try:
            subprocess.run(
                ["v4l2-ctl", "-d", self.device, "-c", f"power_line_frequency={self.power_line}"],
                timeout=2, capture_output=True, check=True,
            )
        except Exception as err:  # Flicker only: never worth failing the camera over.
            log.warning("power_line_frequency not set: %s", err)

    def _run(self) -> None:
        while not self._stop.is_set():
            cap = None
            try:
                cap = self._open_device()
                if cap is None:
                    self._open = False
                    self._stop.wait(RETRY_S)
                    continue
                self._open = True
                self._error = None
                fails = 0
                discontinuity = True
                while not self._stop.is_set():
                    ok, buf = cap.read()
                    t = mono_ms()
                    jpeg = _as_jpeg(buf) if ok else None
                    if jpeg is None:
                        fails += 1
                        if fails >= FAILS_BEFORE_REOPEN:
                            self._error = "camera read failed"
                            log.warning("camera read failed %d times, reopening", fails)
                            break
                        continue
                    fails = 0
                    with self._lock:
                        self._meter.tick(t)
                    self._on_frame(t, jpeg, self._size[0], self._size[1], discontinuity, None)
                    discontinuity = False
            except Exception as err:
                self._error = f"camera error: {err}"
                log.exception("camera loop error")
            finally:
                self._open = False
                if cap is not None:
                    cap.release()
                    log.info("camera released")
            if not self._stop.is_set():
                self._stop.wait(RETRY_S)


def _as_jpeg(buf) -> bytes | None:
    """The raw MJPEG payload from V4L2 with CONVERT_RGB off. None if it is not a whole JPEG."""
    if buf is None or buf.size < 4:
        return None
    arr = np.asarray(buf).reshape(-1)
    if arr[0] != 0xFF or arr[1] != 0xD8:
        return None
    data = arr.tobytes()
    if data[-2:] != b"\xff\xd9":
        end = data.rfind(b"\xff\xd9")
        if end < 0:
            return None
        data = data[: end + 2]
    return data


class ClipSource:
    kind = "clip"

    def __init__(self, clip_dir: str | Path):
        self.dir = Path(clip_dir)
        self.meta = json.loads((self.dir / "meta.json").read_text(encoding="utf-8"))
        self.offsets = np.fromfile(self.dir / "frames.idx", dtype="<u4")
        self.frames = len(self.offsets) - 1
        self.width = int(self.meta["w"])
        self.height = int(self.meta["h"])
        self.fps = float(self.meta.get("fps", 30))
        self.name = self.meta.get("name", self.dir.name)
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._on_frame = None
        self._meter = _FpsMeter()
        self._lock = threading.Lock()

    def start(self, on_frame) -> None:
        self._on_frame = on_frame
        self._stop.clear()
        self._thread = threading.Thread(target=self._run, name="clip", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        thread = self._thread
        if thread is not None:
            thread.join(timeout=2.0)
        self._thread = None

    def status(self) -> dict:
        with self._lock:
            fps = self._meter.fps(mono_ms())
        return {"open": False, "fps": round(fps, 1), "clip": self.name, "error": None}

    def _run(self) -> None:
        period_ms = 1000.0 / self.fps
        index = 0
        next_t = mono_ms()
        with open(self.dir / "frames.mjpeg", "rb") as data:
            while not self._stop.is_set():
                wait = next_t - mono_ms()
                if wait > 0 and self._stop.wait(wait / 1000.0):
                    break
                now = mono_ms()
                if now - next_t > 2 * period_ms:
                    next_t = now  # Fell behind (cold SD read): do not burst to catch up.
                data.seek(int(self.offsets[index]))
                jpeg = data.read(int(self.offsets[index + 1]) - int(self.offsets[index]))
                with self._lock:
                    self._meter.tick(now)
                self._on_frame(next_t, jpeg, self.width, self.height, index == 0, index)
                index = (index + 1) % self.frames
                next_t += period_ms


def list_clips(clips_dir: str | Path) -> list[str]:
    root = Path(clips_dir)
    if not root.is_dir():
        return []
    return sorted(
        d.name for d in root.iterdir()
        if (d / "meta.json").is_file() and (d / "frames.mjpeg").is_file() and (d / "frames.idx").is_file()
    )
