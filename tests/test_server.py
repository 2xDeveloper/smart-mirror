#!/usr/bin/env python3
"""Runs the real server and pipeline with a WebSocket client in one process. Needs no camera, no model file and no Pi.

    python tests/test_server.py

Generated clips stand in for the camera and a stand-in for the tracker: like the real one it is slower than the video (about
20 poses a second against 30 frames), and it reports a point whose exact position at any capture time is known. That makes the
most important promise testable: the pose that arrives with a frame belongs to that frame, not to an earlier one.
"""
from __future__ import annotations

import asyncio
import json
import math
import os
import random
import shutil
import struct
import sys
import tempfile
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HOME = Path(tempfile.mkdtemp(prefix="mirror-test-"))
os.environ["HOME"] = os.environ["USERPROFILE"] = str(HOME)  # recordings and config.local.json live under the home folder
sys.path[:0] = [str(ROOT / "server"), str(ROOT / "tools")]

import aiohttp  # noqa: E402
import cv2  # noqa: E402
import numpy as np  # noqa: E402
from aiohttp import web  # noqa: E402

import capture  # noqa: E402
import pipeline  # noqa: E402
from config import load_config  # noqa: E402
from mirror_server import MirrorServer  # noqa: E402
from stream_check import parse_message  # noqa: E402

START_MS = capture.mono_ms()
W, H, FPS = 64, 36, 30
failures = 0


def check(name: str, ok: bool, detail: object = "") -> None:
    global failures
    failures += not ok
    print(f"{'ok  ' if ok else 'FAIL'} {name}{f'  ({detail})' if detail != '' else ''}", flush=True)


def position(t_ms: float) -> tuple[float, float]:
    """Where the tracked point is at a capture time: x moves at a constant speed, y swings like an arm, once in 1.5 seconds."""
    s = (t_ms - START_MS) / 1000.0
    return 0.01 * s, 0.5 + 0.2 * math.sin(2 * math.pi * s / 1.5)


class StandInTracker(threading.Thread):
    """Takes the newest frame like server/tracker.py, needs 40 to 60 ms for it, and answers with position()."""

    person = True

    def __init__(self, take_frame, on_result, models_dir, model, engine=None, threads=None, cpus=None, redetect_every=None):
        super().__init__(daemon=True)
        self.take_frame, self.on_result = take_frame, on_result
        self.active_engine = self.wanted_engine = engine
        self.error = None
        self.random = random.Random(1)

    def set_model(self, model):
        pass

    def run(self):
        while (frame := self.take_frame()) is not None:
            took = self.random.uniform(0.04, 0.06)
            time.sleep(took)
            pose = mask = None
            if StandInTracker.person:
                pose = np.zeros((33, 8), np.float32)
                pose[:, 0], pose[:, 1] = position(frame.t)
                mask = np.full((144, 256), 255, np.uint8)
            self.on_result(frame, pose, mask, took * 1000)


def make_clip(root: Path, name: str, frames: int, shade: int) -> list[bytes]:
    """A clip in the simulator's format. Every frame is a different picture, so a mixed up frame would be noticed."""
    folder = root / name
    folder.mkdir(parents=True)
    jpegs = []
    for i in range(frames):
        image = np.full((H, W, 3), shade, np.uint8)
        image[:, : 1 + i * (W - 1) // frames] = 255 - shade
        jpegs.append(cv2.imencode(".jpg", image)[1].tobytes())
    (folder / "frames.mjpeg").write_bytes(b"".join(jpegs))
    np.cumsum([0] + [len(j) for j in jpegs]).astype("<u4").tofile(folder / "frames.idx")
    (folder / "meta.json").write_text(json.dumps({"name": name, "w": W, "h": H, "fps": FPS, "frames": frames}))
    return jpegs


async def collect(ws, seconds: float, delay_s: float = 0.0) -> list[tuple]:
    """(header, pose, mask, jpeg, age of the frame in ms) for every message in the time window. Stops when the socket closes."""
    out = []
    end = time.monotonic() + seconds
    while (left := end - time.monotonic()) > 0:
        try:
            msg = await asyncio.wait_for(ws.receive(), timeout=left)
        except (asyncio.TimeoutError, ConnectionError):
            break
        if msg.type != aiohttp.WSMsgType.BINARY:
            break
        header, pose, mask, jpeg = parse_message(msg.data)
        out.append((header, pose, mask, jpeg, capture.mono_ms() - header["t"]))
        if delay_s:
            await asyncio.sleep(delay_s)
    return out


def in_order(items) -> bool:
    return all(b[0]["seq"] > a[0]["seq"] and b[0]["t"] > a[0]["t"] for a, b in zip(items, items[1:]))


async def check_pairing(connect, clip) -> None:
    async with connect("clip:first") as ws:
        await collect(ws, 1.0)
        items = await collect(ws, 5.0)
    check("one message per frame, in order", in_order(items) and len(items) > 4.5 * FPS, f"{len(items)} messages in 5 s")
    check("each message carries the untouched JPEG of its own frame", all(j == clip[h["clipFrame"]] for h, _, _, j, _ in items))
    posed = [(h, p) for h, p, _, _, _ in items if p is not None]
    check("nearly every frame has a pose", len(posed) >= 0.9 * len(items), f"{len(posed)} of {len(items)}")
    between = sum(1 for h, _ in posed if h["interpolated"])
    check("although the tracker sees only some of the frames", 0.2 * len(posed) < between < 0.9 * len(posed), f"{between} poses lie between two tracked frames")
    period = 1000 / FPS
    # The clip starts over after its last frame, which a camera never does. The tracker may miss the last frames of a round, and
    # they keep the pose before them on purpose (EPOCH_END_HOLD_MS). They say nothing about the timing, so they are left out.
    held = math.ceil(pipeline.EPOCH_END_HOLD_MS / period)
    posed = [(h, p) for h, p in posed if h["clipFrame"] < len(clip) - held]
    x_err = max(abs(p[0, 0] - position(h["t"])[0]) for h, p in posed)
    y_err = max(abs(p[0, 1] - position(h["t"])[1]) for h, p in posed)
    stale = max(abs(position(h["t"] - period)[1] - position(h["t"])[1]) for h, _ in posed)
    check("steady motion: the pose is exactly where the point was in that frame", x_err < 1e-4, f"worst error {x_err:.1e}")
    check("swinging motion: closer than a pose that is one frame old", y_err < 0.5 * stale, f"worst error {y_err:.4f}, one frame late would be {stale:.4f}")


async def check_no_person(connect) -> None:
    StandInTracker.person = False
    try:
        async with connect("clip:first") as ws:
            items = await collect(ws, 1.5)
    finally:
        StandInTracker.person = True
    check("nobody there: the video goes on without a pose", len(items) > 20 and not any(h["hasPose"] for h, *_ in items), f"{len(items)} messages")


async def check_switch(connect) -> None:
    async with connect("clip:first") as ws:
        first = await collect(ws, 0.8)
        await ws.send_str(json.dumps({"cmd": "source", "source": "clip:no_such_clip"}))
        await ws.send_str(json.dumps({"cmd": "source", "source": "clip:second"}))
        second = await collect(ws, 1.5)
    tail = second[len(second) // 2:]
    check("switching the source keeps one ordered stream", in_order(first + second), f"{len(first) + len(second)} messages")
    check("the new source arrives, a bad one is ignored", bool(tail) and all(h["source"] == "clip:second" for h, *_ in tail))


async def check_replace(connect, status) -> None:
    async with connect("clip:first") as old:
        reading = asyncio.create_task(collect(old, 3.0))
        await asyncio.sleep(0.5)
        async with connect("clip:second") as new:
            items = await collect(new, 0.8)
            await reading
            check("a new connection replaces the old one", bool(items) and old.close_code == 4001, f"close code {old.close_code}")
    await asyncio.sleep(0.4)
    check("the pipeline stops when the last client leaves", (await status())["streaming"] is False)


async def check_slow_client(connect) -> None:
    async with connect("clip:first") as ws:
        items = await collect(ws, 5.0, delay_s=0.15)
    skipped = items[-1][0]["seq"] - items[0][0]["seq"] + 1 - len(items)
    age = max(item[4] for item in items[len(items) // 2:])
    check("a slow client skips frames instead of falling behind", in_order(items) and skipped > 0 and age < 1500, f"{skipped} skipped, oldest frame read {age:.0f} ms after capture")


async def check_record(connect, server) -> None:
    async with connect("clip:first") as ws:
        await ws.send_str(json.dumps({"cmd": "record", "name": "../escape", "seconds": 2}))
        await ws.send_str(json.dumps({"cmd": "record", "name": "take1", "seconds": 1}))
        await collect(ws, 1.6)
        server.cfg["devTools"] = False
        await ws.send_str(json.dumps({"cmd": "record", "name": "take2", "seconds": 1}))
        await collect(ws, 0.3)
        server.cfg["devTools"] = True
    files = sorted(p.relative_to(HOME).as_posix() for p in HOME.rglob("*.smb"))
    check("a recording is written, bad names and devTools off are refused", files == ["smartmirror/recordings/take1.smb"], files)
    data = (HOME / "smartmirror/recordings/take1.smb").read_bytes()
    at, headers = 0, []
    while at < len(data):
        size = struct.unpack_from("<I", data, at)[0]
        headers.append(parse_message(data[at + 4: at + 4 + size])[0])
        at += 4 + size
    check("and holds whole messages", at == len(data) and len(headers) > 20, f"{len(headers)} messages")


async def check_requests(session, base) -> None:
    for path in ("/ws/stream?source=clip:nope", "/clips/first/../../server/config.json", "/clips/first/secret.txt"):
        async with session.get(base + path) as resp:
            check(f"404 for {path}", resp.status == 404, resp.status)
    async with session.get(f"{base}/ws/stream?source=clip:first", headers={"Origin": "http://other.example"}) as resp:
        check("another site's page cannot open the stream", resp.status == 403, resp.status)
    async with session.get(base + "/") as resp:
        check("the home page is served", resp.status == 200 and "<title>" in await resp.text(), resp.status)


def check_camera_failure() -> None:
    camera = capture.CameraSource({"device": "/dev/video99", "power_line_frequency": None})
    camera.start(lambda *a: None)
    time.sleep(0.3)
    status = camera.status()
    camera.stop()
    check("no camera: shown in the status, no crash", status["open"] is False and "not found" in (status["error"] or ""), status["error"])

    class DyingCamera:
        """Gives five frames, then fails, like a camera that is unplugged."""
        opened = 0

        def __init__(self, *args):
            DyingCamera.opened += 1
            self.reads = 0

        def isOpened(self):
            return True

        def set(self, prop, value):
            return True

        def get(self, prop):
            return W if prop == cv2.CAP_PROP_FRAME_WIDTH else H

        def read(self):
            self.reads += 1
            time.sleep(0.005)
            return (True, np.frombuffer(b"\xff\xd8abcd\xff\xd9", np.uint8)) if self.reads <= 5 else (False, None)

        def release(self):
            pass

    frames = []
    saved = capture.cv2.VideoCapture, capture.RETRY_S
    capture.cv2.VideoCapture, capture.RETRY_S = DyingCamera, 0.05
    try:
        camera = capture.CameraSource({"device": str(HOME), "power_line_frequency": None})  # any path that exists
        camera.start(lambda *a: frames.append(a))
        time.sleep(0.8)
        started = time.monotonic()
        camera.stop()
        stop_ms = (time.monotonic() - started) * 1000
    finally:
        capture.cv2.VideoCapture, capture.RETRY_S = saved
    check("a camera that dies is opened again", DyingCamera.opened >= 3 and len(frames) >= 10 and stop_ms < 500, f"opened {DyingCamera.opened} times, {len(frames)} frames, stop took {stop_ms:.0f} ms")


async def main() -> None:
    pipeline.Tracker = StandInTracker
    clips = HOME / "clips"
    first = make_clip(clips, "first", 100, 40)
    make_clip(clips, "second", 60, 200)
    cfg = load_config()
    cfg["paths"] = {"clips": str(clips), "models": str(HOME)}
    server = MirrorServer(cfg, lan=False, port=0)
    runner = web.AppRunner(server.make_app(), access_log=None)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    server.port = site._server.sockets[0].getsockname()[1]
    base = f"http://127.0.0.1:{server.port}"
    async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=None)) as session:
        def connect(source):
            return session.ws_connect(f"{base}/ws/stream?source={source}", max_msg_size=32 << 20)

        async def status():
            async with session.get(f"{base}/api/status") as resp:
                return await resp.json()

        await check_requests(session, base)
        await check_pairing(connect, first)
        await check_no_person(connect)
        await check_switch(connect)
        await check_replace(connect, status)
        await check_slow_client(connect)
        await check_record(connect, server)
    await runner.cleanup()
    check_camera_failure()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    finally:
        shutil.rmtree(HOME, ignore_errors=True)
    print(f"{failures} failed" if failures else "all server tests passed")
    sys.exit(1 if failures else 0)
