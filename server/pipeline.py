"""source -> tracker -> frame-lock sender. One Pipeline per server; it runs only while a client is connected.

The sender walks the frames in capture order. Each frame is held until a pose at or after it is known, plus the lookahead
needed for symmetric smoothing, then until its playout time, so messages leave at the source's cadence and not in the
bursts the tracker finishes in. Nothing here can stall: past the hold timeout a frame goes out with hasPose false.
"""
from __future__ import annotations

import json
import logging
import os
import struct
import threading
import time
from bisect import bisect_left
from collections import deque
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from capture import CameraSource, ClipSource, _FpsMeter, list_clips, mono_ms
from tracker import ENGINES, Tracker, load_engine

log = logging.getLogger("mirror.pipeline")

MAX_QUEUE = 45              # Unsent frames. Only reached if the sender thread itself is starved.
MAX_RESULTS = 32
MAX_GAP_MS = 350            # Two tracked frames further apart than this are a dropout: no interpolation across them.
EPOCH_END_HOLD_MS = 100     # Frames after the last tracked one in a clip loop keep that pose for this long.
MAX_HOLD_MS = 600
LATENCY_WINDOW = 60


@dataclass(slots=True)
class Frame:
    seq: int
    t: float
    jpeg: bytes
    w: int          # Rotated size, as sent in the header.
    h: int
    rotate: int
    epoch: int      # Goes up at every discontinuity (source switch, clip loop, camera reopen).
    clip_frame: int | None
    generation: int


@dataclass(slots=True)
class Track:
    seq: int
    t: float
    epoch: int
    pose: np.ndarray | None
    mask: np.ndarray | None


def pack_message(header: dict, pose: np.ndarray | None, mask: np.ndarray | None, jpeg: bytes) -> bytes:
    head = json.dumps(header, separators=(",", ":")).encode("utf-8")
    head += b" " * ((4 - (4 + len(head)) % 4) % 4)
    parts = [struct.pack("<I", len(head)), head]
    if pose is not None:
        parts.append(pose.astype("<f4").tobytes())
    if mask is not None:
        parts.append(mask.tobytes())
    parts.append(jpeg)
    return b"".join(parts)


def _triangle_weights(radius: int) -> list[float]:
    return [float(radius + 1 - abs(i)) for i in range(-radius, radius + 1)]


def smooth_coefficients(times: list[float], index: int, radius: int) -> list[float]:
    """Weighted local-linear fit evaluated at times[index]. Zero bias on linear motion even when tracked frames are
    unevenly spaced, which is what keeps the smoothing from adding lag relative to the image."""
    t0 = times[index]
    ts = [times[index + i] - t0 for i in range(-radius, radius + 1)]
    ws = _triangle_weights(radius)
    total = sum(ws)
    mean_t = sum(w * t for w, t in zip(ws, ts)) / total
    sxx = sum(w * (t - mean_t) ** 2 for w, t in zip(ws, ts))
    if sxx <= 1e-6:
        return [w / total for w in ws]
    return [w / total - mean_t * w * (t - mean_t) / sxx for w, t in zip(ws, ts)]


class Pipeline:
    def __init__(self, cfg: dict, emit):
        """emit(message_bytes) is called from the sender thread for each frame in order."""
        self.cfg = cfg
        self.emit = emit
        self.clips_dir = Path(cfg["paths"]["clips"]).expanduser()
        self.models_dir = str(Path(cfg["paths"]["models"]).expanduser())
        self.model = os.environ.get("MIRROR_MODEL") or cfg.get("model", "full")
        # Tracking engine (server/tracker.py). The MIRROR_... environment variables override the config, for comparing settings
        # on the Pi (sim/bench/frame_rate.mjs).
        self.engine = os.environ.get("MIRROR_ENGINE") or cfg.get("engine", "litert")
        if self.engine not in ENGINES:
            self.engine = "litert"
        self.threads = int(os.environ.get("MIRROR_THREADS") or cfg.get("threads", 2))
        cpus = os.environ.get("MIRROR_TRACK_CPUS") or cfg.get("trackerCpus") or ""   # e.g. "2,3"; "" or null: any core
        self.tracker_cpus = {int(c) for c in str(cpus).replace(" ", "").split(",") if c.isdigit()} or None
        redetect = os.environ.get("MIRROR_REDETECT") or cfg.get("redetectEvery")  # LiteRT detector re-check period, frames
        self.redetect_every = int(redetect) if redetect not in (None, "") else None
        self.lookahead = int(os.environ.get("MIRROR_LOOKAHEAD") or cfg.get("lookahead", 1))
        self.hold_timeout_ms = float(cfg.get("holdTimeoutMs", 150))
        self.rotate = int(cfg.get("camera", {}).get("rotate", 0))

        self._cv = threading.Condition()
        self._source = None
        self._source_name: str | None = None
        self._tracker: Tracker | None = None
        self._sender: threading.Thread | None = None
        self._running = False

        self._seq = 0
        self._epoch = 0
        self._generation = 0
        self._queue: deque[Frame] = deque()
        self._track_slot: Frame | None = None
        self._results: list[Track] = []
        self._dropped = 0

        self._cap_meter = _FpsMeter()
        self._track_meter = _FpsMeter()
        self._send_meter = _FpsMeter()
        self._track_ms = 0.0
        self._hold_ms = 0.0
        self._track_period_ms = 50.0
        self._last_result_at: float | None = None
        self._latencies: deque[float] = deque(maxlen=LATENCY_WINDOW)
        self._playout_ms = 0.0

    # ---- control, called off the event loop (they can block on the camera) ----

    @property
    def running(self) -> bool:
        return self._running

    @property
    def source_name(self) -> str | None:
        return self._source_name

    def validate_source(self, name: str) -> bool:
        if name == "camera":
            return True
        return name.startswith("clip:") and name[5:] in list_clips(self.clips_dir)

    def _make_source(self, name: str):
        if name == "camera":
            return CameraSource(self.cfg.get("camera", {}))
        return ClipSource(self.clips_dir / name[5:])

    def start(self, source_name: str) -> None:
        if self._running:
            self.set_source(source_name)
            return
        with self._cv:
            self._running = True
            self._queue.clear()
            self._track_slot = None
            self._results.clear()
            self._latencies.clear()
            self._playout_ms = 0.0
            self._last_result_at = None
            self._track_ms = 0.0
            self._hold_ms = 0.0
            self._track_period_ms = 50.0
            self._dropped = 0
        self._tracker = Tracker(self._take_frame, self._on_track_result, self.models_dir, self.model,
                                engine=self.engine, threads=self.threads, cpus=self.tracker_cpus,
                                redetect_every=self.redetect_every)
        self._tracker.start()
        self._sender = threading.Thread(target=self._run_sender, name="sender", daemon=True)
        self._sender.start()
        self._start_source(source_name)

    def stop(self) -> None:
        if not self._running:
            return
        source = self._source
        self._source = None
        if source is not None:
            source.stop()
        with self._cv:
            self._running = False
            self._cv.notify_all()
        for thread in (self._sender, self._tracker):
            if thread is not None:
                thread.join(timeout=3.0)
                if thread.is_alive():
                    log.warning("%s did not stop in 3 s", thread.name)
        self._sender = None
        self._tracker = None
        with self._cv:
            self._queue.clear()
            self._track_slot = None
            self._results.clear()
        log.info("pipeline stopped")

    def set_source(self, source_name: str) -> None:
        if source_name == self._source_name and self._source is not None:
            return
        old = self._source
        self._source = None
        if old is not None:
            old.stop()
        with self._cv:
            self._queue.clear()
            self._track_slot = None
            self._generation += 1
        self._start_source(source_name)

    def _start_source(self, source_name: str) -> None:
        source = self._make_source(source_name)
        self._source_name = source_name
        self._source = source
        source.start(self._on_frame)
        log.info("source %s", source_name)

    def set_model(self, model: str) -> None:
        self.model = model
        if self._tracker is not None:
            self._tracker.set_model(model)

    def set_lookahead(self, value: int) -> None:
        with self._cv:
            self.lookahead = max(0, min(3, int(value)))

    def status(self) -> dict:
        source = self._source
        camera = {"open": False, "fps": 0.0, "error": None}
        if isinstance(source, CameraSource):
            camera = source.status()
        tracker = self._tracker
        return {
            "running": self._running,
            "source": self._source_name if self._running else None,
            "camera": camera,
            "model": self.model,
            "engine": (tracker.active_engine or tracker.wanted_engine) if tracker else self.engine,
            "lookahead": self.lookahead,
            "trackerError": tracker.error if tracker else None,
            "stats": self._stats(mono_ms()) if self._running else None,
        }

    # ---- capture thread ----

    def _on_frame(self, t, jpeg, w, h, discontinuity, clip_frame) -> None:
        rotate = self.rotate if isinstance(self._source, CameraSource) else 0
        if rotate in (90, 270):
            w, h = h, w
        now = mono_ms()
        with self._cv:
            if discontinuity:
                self._epoch += 1
            self._seq += 1
            frame = Frame(self._seq, t, jpeg, w, h, rotate, self._epoch, clip_frame, self._generation)
            self._queue.append(frame)
            if len(self._queue) > MAX_QUEUE:
                self._queue.popleft()
                self._dropped += 1
            self._track_slot = frame
            self._cap_meter.tick(now)
            self._cv.notify_all()

    # ---- tracker thread ----

    def _take_frame(self):
        with self._cv:
            while self._running and self._track_slot is None:
                self._cv.wait(0.2)
            if not self._running:
                return None
            frame = self._track_slot
            self._track_slot = None
            return frame

    def _on_track_result(self, frame, pose, mask, ms) -> None:
        now = mono_ms()
        with self._cv:
            self._results.append(Track(frame.seq, frame.t, frame.epoch, pose, mask))
            if len(self._results) > MAX_RESULTS:
                del self._results[0]
            self._track_meter.tick(now)
            self._track_ms = ms if self._track_ms == 0 else self._track_ms * 0.9 + ms * 0.1
            if self._last_result_at is not None:
                gap = now - self._last_result_at
                if gap < 500:
                    self._track_period_ms = self._track_period_ms * 0.9 + gap * 0.1
            else:
                self._latencies.clear()  # Frames that timed out while the model loaded say nothing about normal hold.
            self._last_result_at = now
            self._cv.notify_all()

    # ---- sender thread ----

    def _hard_timeout_ms(self) -> float:
        # About 150 ms at the normal tracking speed. Stretches for a slower model so a slow tracker is not read as "no person".
        return min(MAX_HOLD_MS, max(self.hold_timeout_ms, 3.2 * self._track_period_ms))

    def _run_sender(self) -> None:
        while True:
            with self._cv:
                while self._running and not self._queue:
                    self._cv.wait(0.2)
                if not self._running:
                    return
                frame = self._queue[0]
                while True:
                    now = mono_ms()
                    deadline = frame.t + self._hard_timeout_ms()
                    resolved = self._resolve(frame, now >= deadline)
                    if resolved is not None or not self._running:
                        break
                    if not self._queue or self._queue[0] is not frame:
                        break  # A source switch flushed the queue.
                    self._cv.wait(max(0.001, (deadline - now) / 1000.0))
                if not self._running:
                    return
                if not self._queue or self._queue[0] is not frame or resolved is None:
                    continue
                self._queue.popleft()
                self._latencies.append(now - frame.t)
                ordered = sorted(self._latencies)
                self._playout_ms = ordered[min(len(ordered) - 1, int(len(ordered) * 0.9))]
                delay_ms = frame.t + self._playout_ms - now
                if delay_ms > 0:
                    self._cv.wait(delay_ms / 1000.0)
                    # Woken early is harmless only if time is up; otherwise finish the wait outside the lock.
                    remaining_ms = frame.t + self._playout_ms - mono_ms()
                else:
                    remaining_ms = 0.0
            if remaining_ms > 0.5:
                time.sleep(remaining_ms / 1000.0)  # Without the lock, so capture and tracker never wait on a held frame.
            with self._cv:
                if not self._running:
                    return
                if frame.generation != self._generation:
                    continue
                now = mono_ms()
                hold = now - frame.t
                self._hold_ms = hold if self._hold_ms == 0 else self._hold_ms * 0.95 + hold * 0.05
                self._send_meter.tick(now)
                self._prune(frame.seq)
                stats = self._stats(now)
                source_name = self._source_name
            pose, mask, mask_seq, interpolated = resolved
            header = {
                "seq": frame.seq,
                "t": round(frame.t, 1),
                "w": frame.w,
                "h": frame.h,
                "rotate": frame.rotate,
                "hasPose": pose is not None,
                "interpolated": interpolated,
                "maskW": mask.shape[1] if mask is not None else 0,
                "maskH": mask.shape[0] if mask is not None else 0,
                "maskSeq": mask_seq,
                "source": source_name,
                "stats": stats,
            }
            if frame.clip_frame is not None:
                header["clipFrame"] = frame.clip_frame
            try:
                self.emit(pack_message(header, pose, mask, frame.jpeg))
            except Exception:
                log.exception("emit failed")

    def _resolve(self, f: Frame, final: bool):
        """(pose|None, mask|None, maskSeq|None, interpolated), or None to keep waiting."""
        rs = self._results
        i = bisect_left(rs, f.seq, key=lambda r: r.seq)
        after = rs[i] if i < len(rs) else None
        if after is not None and after.seq == f.seq:
            before, before_i = after, i
        else:
            before, before_i = (rs[i - 1], i - 1) if i > 0 else (None, -1)
        if before is not None and before.epoch != f.epoch:
            before = None
        epoch_over = after is not None and after.epoch != f.epoch
        if epoch_over:
            after = None

        if after is None:
            if epoch_over and before is not None and before.pose is not None and f.t - before.t <= EPOCH_END_HOLD_MS:
                return self._smoothed(before_i), before.mask, before.seq, True
            if epoch_over or final:
                return None, None, None, False
            return None
        if after.pose is None or before is None or before.pose is None:
            return None, None, None, False
        if after.t - before.t > MAX_GAP_MS:
            return None, None, None, False

        if not final:
            for k in range(1, self.lookahead + 1):
                if i + k >= len(rs):
                    return None
                ahead = rs[i + k]
                if ahead.pose is None or ahead.epoch != f.epoch:
                    break  # A dropout or a new epoch: nothing further to wait for.

        if before is after:
            return self._smoothed(i), after.mask, after.seq, False
        alpha = (f.t - before.t) / max(1e-3, after.t - before.t)
        a, b = self._smoothed(before_i), self._smoothed(i)
        pose = a + (b - a) * float(alpha)
        near = before if alpha < 0.5 else after
        if near.mask is None:
            near = after if near is before else before
        return pose, near.mask, near.seq if near.mask is not None else None, True

    def _smoothed(self, k: int) -> np.ndarray:
        rs = self._results
        base = rs[k]
        radius = 0
        for r in range(1, self.lookahead + 1):
            if k - r < 0 or k + r >= len(rs):
                break
            left, right = rs[k - r], rs[k + r]
            if left.pose is None or right.pose is None or left.epoch != base.epoch or right.epoch != base.epoch:
                break
            if rs[k - r + 1].t - left.t > MAX_GAP_MS or right.t - rs[k + r - 1].t > MAX_GAP_MS:
                break
            radius = r
        if radius == 0:
            return base.pose
        times = [rs[j].t for j in range(k - radius, k + radius + 1)]
        coeffs = smooth_coefficients(times, radius, radius)
        out = np.zeros_like(base.pose)
        for j, c in zip(range(k - radius, k + radius + 1), coeffs):
            out += rs[j].pose * float(c)
        return out

    def _prune(self, sent_seq: int) -> None:
        keep_behind = self.lookahead + 2
        rs = self._results
        i = bisect_left(rs, sent_seq, key=lambda r: r.seq)
        if i > keep_behind:
            del rs[: i - keep_behind]

    def _stats(self, now: float) -> dict:
        return {
            "capFps": round(self._cap_meter.fps(now), 1),
            "trackFps": round(self._track_meter.fps(now), 1),
            "trackMs": round(self._track_ms, 1),
            "sendFps": round(self._send_meter.fps(now), 1),
            "holdMs": round(self._hold_ms, 1),
            "dropped": self._dropped,
        }

    def count_dropped(self) -> None:
        with self._cv:
            self._dropped += 1


def preload_engine(cfg: dict) -> None:
    """Background import at server start so the first try-on does not wait for it."""
    engine = os.environ.get("MIRROR_ENGINE") or cfg.get("engine", "litert")
    try:
        load_engine(engine)
        log.info("tracking engine %s loaded", engine)
    except Exception:
        log.exception("tracking engine failed to load")
