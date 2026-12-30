#!/usr/bin/env python3
"""Samples the Pi once a second while the mirror runs: server stats from /api/status, CPU use of the server and of
Chromium (cores, from /proc), whole-system CPU, SoC temperature and the throttle flags. Prints one JSON summary at the end.
It only reads. frame_rate.mjs runs it over SSH.

    ~/smartmirror/.venv/bin/python ~/smartmirror/bench/pi_sampler.py --seconds 30 [--port 8080]
"""
import argparse
import json
import os
import subprocess
import time
import urllib.request

HZ = os.sysconf("SC_CLK_TCK")


def proc_ticks(pid):
    try:
        with open(f"/proc/{pid}/stat") as f:
            parts = f.read().rsplit(")", 1)[1].split()
        return int(parts[11]) + int(parts[12])  # utime + stime
    except (OSError, IndexError, ValueError):
        return None


def pids_named(fragment):
    out = []
    for name in os.listdir("/proc"):
        if not name.isdigit():
            continue
        try:
            with open(f"/proc/{name}/cmdline", "rb") as f:
                cmd = f.read().replace(b"\0", b" ").decode("utf-8", "replace")
        except OSError:
            continue
        if fragment in cmd:
            out.append(int(name))
    return out


def system_ticks():
    with open("/proc/stat") as f:
        vals = [int(v) for v in f.readline().split()[1:]]
    idle = vals[3] + vals[4]
    return sum(vals), idle


def temp_c():
    try:
        with open("/sys/class/thermal/thermal_zone0/temp") as f:
            return int(f.read()) / 1000.0
    except OSError:
        return None


def throttled():
    try:
        return subprocess.run(["vcgencmd", "get_throttled"], capture_output=True, text=True, timeout=2).stdout.strip()
    except Exception:
        return None


def arm_mhz():
    try:
        out = subprocess.run(["vcgencmd", "measure_clock", "arm"], capture_output=True, text=True, timeout=2).stdout
        return round(int(out.strip().split("=")[1]) / 1e6)
    except Exception:
        return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--seconds", type=float, default=30)
    ap.add_argument("--port", type=int, default=8080)
    a = ap.parse_args()
    server = pids_named("server/mirror_server.py")
    chrome = [p for p in pids_named("chromium") if p not in server]
    groups = {"server": server, "chromium": chrome}
    last = {k: sum(filter(None, (proc_ticks(p) for p in v))) for k, v in groups.items()}
    last_sys = system_ticks()
    t_last = time.monotonic()
    rows = []
    end = t_last + a.seconds
    while time.monotonic() < end:
        time.sleep(1.0)
        now = time.monotonic()
        dt = now - t_last
        t_last = now
        row = {}
        for k, v in groups.items():
            ticks = sum(filter(None, (proc_ticks(p) for p in v)))
            row[k + "Cores"] = round((ticks - last[k]) / HZ / dt, 2)
            last[k] = ticks
        tot, idle = system_ticks()
        row["sysCores"] = round(4.0 * (1.0 - (idle - last_sys[1]) / max(1, tot - last_sys[0])), 2)
        last_sys = (tot, idle)
        row["tempC"] = temp_c()
        row["armMHz"] = arm_mhz()
        try:
            st = json.load(urllib.request.urlopen(f"http://127.0.0.1:{a.port}/api/status", timeout=1))
            row.update(st.get("stats") or {})
            row["engine"] = st.get("engine")
            row["source"] = st.get("source")
        except Exception as err:
            row["error"] = str(err)
        rows.append(row)

    def mean(key):
        vals = [r[key] for r in rows if isinstance(r.get(key), (int, float))]
        return round(sum(vals) / len(vals), 2) if vals else None

    keys = ["trackFps", "trackMs", "holdMs", "sendFps", "capFps", "serverCores", "chromiumCores", "sysCores", "tempC", "armMHz"]
    summary = {k: mean(k) for k in keys}
    summary["tempMax"] = max((r["tempC"] for r in rows if r.get("tempC") is not None), default=None)
    summary["dropped"] = rows[-1].get("dropped") if rows else None
    summary["engine"] = rows[-1].get("engine") if rows else None
    summary["throttled"] = throttled()
    summary["samples"] = len(rows)
    print(json.dumps({"summary": summary, "rows": rows}))


if __name__ == "__main__":
    main()
