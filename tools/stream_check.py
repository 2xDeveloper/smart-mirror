#!/usr/bin/env python3
"""Connects to a running mirror server, checks every streamed message against the protocol (docs/architecture.md) and reports
what it measured.

    python tools/stream_check.py --source clip:walk_across --seconds 10 [--truth ~/smartmirror/clips] [--record out.smb]
    python tools/stream_check.py --source camera --seconds 20

Exit code 0 only when no protocol violation was seen. --record also writes the messages to a file that the try-on page can
replay (docs/architecture.md, "Recordings"). --truth compares the poses with a simulator clip's exact joint positions.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import struct
import sys
import time

import aiohttp
import numpy as np

MAIN = [11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28]


def parse_message(data: bytes) -> tuple[dict, np.ndarray | None, np.ndarray | None, bytes]:
    """Raises ValueError on any violation of the message layout."""
    if len(data) < 8:
        raise ValueError("message too short")
    head_len = struct.unpack_from("<I", data, 0)[0]
    if (4 + head_len) % 4 != 0:
        raise ValueError(f"header not aligned: headerLen {head_len}")
    header = json.loads(data[4:4 + head_len].decode("utf-8"))
    at = 4 + head_len
    pose = None
    if header.get("hasPose"):
        pose = np.frombuffer(data, dtype="<f4", count=33 * 8, offset=at).reshape(33, 8)
        at += 33 * 8 * 4
    mask = None
    mw, mh = header.get("maskW", 0), header.get("maskH", 0)
    if mw > 0:
        mask = np.frombuffer(data, dtype=np.uint8, count=mw * mh, offset=at).reshape(mh, mw)
        at += mw * mh
    jpeg = data[at:]
    if jpeg[:2] != b"\xff\xd8" or jpeg[-2:] != b"\xff\xd9":
        raise ValueError(f"bad JPEG at seq {header.get('seq')}: starts {jpeg[:2].hex()} ends {jpeg[-2:].hex()}")
    return header, pose, mask, jpeg


def percentile(values, p):
    return float(np.percentile(values, p)) if len(values) else None


class Stats:
    def __init__(self):
        self.count = 0
        self.errors: list[str] = []
        self.has_pose = 0
        self.interpolated = 0
        self.has_mask = 0
        self.intervals: list[float] = []
        self.holds: list[float] = []
        self.sizes: list[int] = []
        self.seq_gaps = 0
        self.last_seq = None
        self.last_t = None
        self.last_rx = None
        self.first_rx = None
        self.last_stats = None
        self.stat_samples: list[dict] = []
        self.pose_range_ok = True
        self.mask_person = []
        self.px_err: list[float] = []
        self.px_err_interp: list[float] = []
        self.px_err_exact: list[float] = []
        self.first_header = None

    def add(self, data: bytes, truth=None):
        now = time.monotonic()
        try:
            header, pose, mask, jpeg = parse_message(data)
        except Exception as err:
            self.errors.append(str(err))
            return None
        if self.first_header is None:
            self.first_header = header
        self.count += 1
        self.sizes.append(len(data))
        if self.first_rx is None:
            self.first_rx = now
        if self.last_rx is not None:
            self.intervals.append((now - self.last_rx) * 1000.0)
        self.last_rx = now
        seq, t = header["seq"], header["t"]
        if self.last_seq is not None:
            if seq <= self.last_seq:
                self.errors.append(f"seq went from {self.last_seq} to {seq}")
            elif seq != self.last_seq + 1:
                self.seq_gaps += seq - self.last_seq - 1
            if t < self.last_t:
                self.errors.append(f"t went from {self.last_t} to {t}")
        self.last_seq, self.last_t = seq, t
        self.holds.append(time.monotonic() * 1000.0 - t)
        if header.get("hasPose"):
            self.has_pose += 1
            if header.get("interpolated"):
                self.interpolated += 1
            if pose is not None and not np.isfinite(pose).all():
                self.pose_range_ok = False
                self.errors.append(f"non-finite pose at seq {seq}")
        if mask is not None:
            self.has_mask += 1
            self.mask_person.append(float((mask > 127).mean()))
        self.last_stats = header.get("stats")
        if self.last_stats:
            self.stat_samples.append(self.last_stats)
        if truth is not None and pose is not None and header.get("clipFrame") is not None:
            tj = truth["joints"][header["clipFrame"]]
            vis = tj[:, 3] > 0.5
            if vis.any():
                d = (pose[MAIN, :2] - tj[:, :2]) * np.array([header["w"], header["h"]], dtype=np.float32)
                e = float(np.linalg.norm(d, axis=1)[vis].mean())
                self.px_err.append(e)
                (self.px_err_interp if header.get("interpolated") else self.px_err_exact).append(e)
        return header

    def report(self) -> dict:
        span = (self.last_rx - self.first_rx) if self.count > 1 else 0
        mean = lambda key: round(float(np.mean([s[key] for s in self.stat_samples[len(self.stat_samples) // 4:]])), 1) if self.stat_samples else None
        out = {
            "messages": self.count,
            "rxFps": round((self.count - 1) / span, 2) if span else 0,
            "intervalMs": {
                "p50": round(percentile(self.intervals, 50), 1) if self.intervals else None,
                "p95": round(percentile(self.intervals, 95), 1) if self.intervals else None,
                "max": round(max(self.intervals), 1) if self.intervals else None,
            },
            "hasPosePct": round(100 * self.has_pose / max(1, self.count), 1),
            "interpolatedPct": round(100 * self.interpolated / max(1, self.has_pose), 1),
            "hasMaskPct": round(100 * self.has_mask / max(1, self.count), 1),
            "rxLatencyMs": {"p50": round(percentile(self.holds, 50), 1), "p95": round(percentile(self.holds, 95), 1)} if self.holds else None,
            "seqGaps": self.seq_gaps,
            "maskPersonPct": round(100 * float(np.mean(self.mask_person)), 1) if self.mask_person else None,
            "meanMessageKB": round(float(np.mean(self.sizes)) / 1024, 1) if self.sizes else None,
            "server": {k: mean(k) for k in ("capFps", "trackFps", "trackMs", "sendFps", "holdMs")} if self.stat_samples else None,
            "droppedTotal": self.last_stats.get("dropped") if self.last_stats else None,
            "errors": self.errors[:10],
            "errorCount": len(self.errors),
        }
        if self.px_err:
            out["pxErr12Mean"] = round(float(np.mean(self.px_err)), 2)
            out["pxErr12P90"] = round(percentile(self.px_err, 90), 2)
            if self.px_err_exact:
                out["pxErrTracked"] = round(float(np.mean(self.px_err_exact)), 2)
            if self.px_err_interp:
                out["pxErrInterpolated"] = round(float(np.mean(self.px_err_interp)), 2)
        return out


def load_truth(clips_root: str, name: str):
    path = os.path.join(os.path.expanduser(clips_root), name, "truth.json")
    raw = json.load(open(path))
    joints = np.array(raw["joints"], dtype=np.float32)[:, MAIN, :]
    return {"joints": joints}


async def run(args) -> dict:
    url = f"http://{args.host}/ws/stream?source={args.source}"
    truth = None
    if args.truth and args.source.startswith("clip:"):
        truth = load_truth(args.truth, args.source[5:])
    stats = Stats()
    out = open(args.record, "wb") if args.record else None
    recorded_bytes = 0
    timeout = aiohttp.ClientTimeout(total=None)
    try:
        async with aiohttp.ClientSession(timeout=timeout) as session:
            async with session.ws_connect(url, max_msg_size=32 * 1024 * 1024) as ws:
                if args.send:
                    await ws.send_str(args.send)
                end = time.monotonic() + args.seconds
                while time.monotonic() < end:
                    remain = end - time.monotonic()
                    try:
                        msg = await asyncio.wait_for(ws.receive(), timeout=min(remain, args.stall))
                    except asyncio.TimeoutError:
                        if remain > args.stall:
                            stats.errors.append(f"no message for {args.stall} s")
                        continue
                    if msg.type == aiohttp.WSMsgType.BINARY:
                        header = stats.add(msg.data, truth)
                        if out and header is not None and (not args.record_pose_only or header.get("hasPose")):
                            out.write(struct.pack("<I", len(msg.data)))
                            out.write(msg.data)
                            recorded_bytes += 4 + len(msg.data)
                    elif msg.type == aiohttp.WSMsgType.TEXT:
                        stats.errors.append("unexpected text message: " + msg.data[:80])
                    else:
                        stats.errors.append(f"socket ended: {msg.type} {ws.close_code}")
                        break
    finally:
        if out:
            out.close()
    report = stats.report()
    report["source"] = args.source
    if args.record:
        report["recorded"] = {"path": args.record, "MB": round(recorded_bytes / 1e6, 1)}
    if stats.first_header:
        h = stats.first_header
        report["frame"] = {"w": h["w"], "h": h["h"], "rotate": h["rotate"], "maskW": h["maskW"], "maskH": h["maskH"]}
    return report


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="127.0.0.1:8080")
    ap.add_argument("--source", default="camera")
    ap.add_argument("--seconds", type=float, default=10.0)
    ap.add_argument("--stall", type=float, default=2.0, help="seconds without a message that count as a stall")
    ap.add_argument("--truth", default=None, help="clips folder: also measure pixel error against truth.json")
    ap.add_argument("--record", default=None, help="write the messages to this .smb file")
    ap.add_argument("--record-pose-only", action="store_true")
    ap.add_argument("--send", default=None, help="control message to send right after connecting")
    args = ap.parse_args()
    report = asyncio.run(run(args))
    print(json.dumps(report, indent=1))
    return 0 if report["errorCount"] == 0 and report["messages"] > 0 else 1


if __name__ == "__main__":
    sys.exit(main())
