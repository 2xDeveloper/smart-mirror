#!/usr/bin/env python3
"""The mirror's server. Serves web/ at /, clips at /clips, /api/status, /api/weather and the WebSocket /ws/stream.

    ~/smartmirror/.venv/bin/python server/mirror_server.py [--lan] [--port 8080]

Binds to 127.0.0.1 unless --lan is given. The camera opens only while a client is connected to /ws/stream.
The message format is in docs/architecture.md, "Stream protocol".
"""
from __future__ import annotations

import argparse
import asyncio
import json
import logging
import mimetypes
import re
import signal
import socket
import struct
import threading
from pathlib import Path

from aiohttp import WSMsgType, web

from capture import list_clips
from config import load_config
from pipeline import Pipeline, preload_engine
from recorder import StreamRecorder
from weather import get_weather, known_timezone

log = logging.getLogger("mirror.server")

VERSION = "0.1.0"
HERE = Path(__file__).resolve().parent
WEB_DIR = HERE.parent / "web"
CLIP_FILES = {"meta.json", "frames.mjpeg", "frames.idx", "truth.json", "labels.bin", "preview.jpg"}
CLIP_NAME = re.compile(r"^[A-Za-z0-9_-]+$")
MODELS = {"lite", "full", "heavy"}
SEND_BUFFER_BYTES = 256 * 1024  # Linux doubles it: about 3 frames in the kernel at most.
FLOW_WINDOW = 3                 # Messages the client may be behind before the writer skips to the newest frame.
CLIENT_DEAD_S = 10.0            # No pong for this long while frames wait: the client is gone, so the camera must be released.

for ext, kind in ((".js", "text/javascript"), (".mjs", "text/javascript"), (".woff2", "font/woff2"), (".json", "application/json")):
    mimetypes.add_type(kind, ext)


class Client:
    def __init__(self, ws: web.WebSocketResponse):
        self.ws = ws
        self.slot: bytes | None = None
        self.ready = asyncio.Event()
        self.sent = 0       # Messages written to the socket.
        self.acked = 0      # The highest of those the client has read, known from its pong to the ping after each message.
        self.acked_event = asyncio.Event()


class MirrorServer:
    def __init__(self, cfg: dict, lan: bool, port: int):
        self.cfg = cfg
        self.lan = lan
        self.port = port
        self.clips_dir = Path(cfg["paths"]["clips"]).expanduser()
        self.loop: asyncio.AbstractEventLoop | None = None
        self.pipeline = Pipeline(cfg, self._emit_threadsafe)
        self.client: Client | None = None
        self.recorder: StreamRecorder | None = None  # Test tool: copies the live stream to a file while the page watches it.
        self.recorder_owner: Client | None = None    # The page that started the recording; it stops when that page leaves.
        self.control = asyncio.Lock()  # One pipeline start, stop or switch at a time.
        self.closing: set[asyncio.Task] = set()

    # ---- frames: sender thread to the event loop to the socket ----

    def _emit_threadsafe(self, message: bytes) -> None:
        loop = self.loop
        if loop is not None and not loop.is_closed():
            loop.call_soon_threadsafe(self._deliver, message)

    def _deliver(self, message: bytes) -> None:
        recorder = self.recorder
        if recorder is not None:
            if not recorder.add(message):
                self.recorder = None
        client = self.client
        if client is None:
            return
        if client.slot is not None:
            self.pipeline.count_dropped()  # Client behind: the newest frame replaces the one still waiting.
        client.slot = message
        client.ready.set()

    async def _writer(self, client: Client) -> None:
        """Newest frame only, with at most FLOW_WINDOW messages unread by the client. Socket buffers along the way can hold
        seconds of video, so waiting for the socket alone would build latency. Every browser answers pings by itself."""
        while True:
            await client.ready.wait()
            client.ready.clear()
            waited = 0.0
            while client.sent - client.acked >= FLOW_WINDOW:
                client.acked_event.clear()
                try:
                    await asyncio.wait_for(client.acked_event.wait(), timeout=1.0)
                except asyncio.TimeoutError:
                    waited += 1.0
                    if waited >= CLIENT_DEAD_S:
                        log.warning("no pong for %.0f s, closing the client", waited)
                        await client.ws.close(code=1001, message=b"no pong")
                        return
            message, client.slot = client.slot, None
            if message is not None:
                await client.ws.send_bytes(message)
                client.sent += 1
                await client.ws.ping(struct.pack("<I", client.sent))

    # ---- WebSocket ----

    def _origin_ok(self, request: web.Request) -> bool:
        """Only this mirror's own page may read the camera. With --lan any device on the network is opted in anyway."""
        if self.lan:
            return True
        host = request.headers.get("Host", "")
        allowed = {f"127.0.0.1:{self.port}", f"localhost:{self.port}", f"[::1]:{self.port}"}
        if host not in allowed:
            return False
        origin = request.headers.get("Origin")
        return origin is None or origin in {f"http://{h}" for h in allowed}

    async def ws_stream(self, request: web.Request) -> web.StreamResponse:
        if not self._origin_ok(request):
            raise web.HTTPForbidden(text="origin not allowed")
        source = request.query.get("source", "camera")
        if not self.pipeline.validate_source(source):
            raise web.HTTPNotFound(text=f"unknown source {source}")
        ws = web.WebSocketResponse(autoping=False, compress=False, max_msg_size=64 * 1024)
        await ws.prepare(request)
        transport = request.transport
        sock = transport.get_extra_info("socket") if transport else None
        if sock is not None:
            try:
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, SEND_BUFFER_BYTES)
            except OSError:
                pass

        client = Client(ws)
        previous = self.client
        self.client = client
        if previous is not None:
            log.info("new connection replaces the old one")
            # Not awaited: a stuck old client must not delay the new one. Its handler ends itself and sees it was replaced.
            self.closing.add(task := asyncio.create_task(previous.ws.close(code=4001, message=b"replaced")))
            task.add_done_callback(self.closing.discard)
        writer = asyncio.create_task(self._writer(client))
        log.info("client connected, source %s", source)
        try:
            async with self.control:
                await asyncio.to_thread(self.pipeline.start, source)
            async for msg in ws:
                if msg.type == WSMsgType.PONG:
                    if len(msg.data) == 4:
                        client.acked = max(client.acked, struct.unpack("<I", msg.data)[0])
                        client.acked_event.set()
                elif msg.type == WSMsgType.PING:
                    await ws.pong(msg.data)
                elif msg.type == WSMsgType.TEXT:
                    await self._control_message(msg.data, client)
                elif msg.type in (WSMsgType.ERROR, WSMsgType.CLOSE):
                    break
        except (ConnectionResetError, asyncio.CancelledError):
            pass
        finally:
            writer.cancel()
            try:
                await writer
            except (asyncio.CancelledError, ConnectionResetError, ConnectionError):
                pass
            except Exception:
                log.exception("writer ended")
            if self.recorder is not None and self.recorder_owner is client:
                # A recording ends with the page that asked for it; it never carries over to a later session.
                self.recorder.stop()
                self.recorder = None
                self.recorder_owner = None
            if self.client is client:
                self.client = None
                async with self.control:
                    # A new client may have arrived while waiting for the lock.
                    if self.client is None:
                        await asyncio.to_thread(self.pipeline.stop)
            log.info("client disconnected")
        return ws

    async def _control_message(self, text: str, client: Client | None = None) -> None:
        try:
            msg = json.loads(text)
        except ValueError:
            log.warning("bad control message")
            return
        if not isinstance(msg, dict):
            return
        cmd = msg.get("cmd")
        if cmd == "source":
            source = msg.get("source")
            if isinstance(source, str) and self.pipeline.validate_source(source):
                async with self.control:
                    await asyncio.to_thread(self.pipeline.set_source, source)
            else:
                log.warning("unknown source %r", source)
        elif cmd == "config":
            model = msg.get("model")
            if model in MODELS:
                self.pipeline.set_model(model)
            elif model is not None:
                log.warning("unknown model %r", model)
            if isinstance(msg.get("lookahead"), int):
                self.pipeline.set_lookahead(msg["lookahead"])
        elif cmd == "record":
            # Test tool. Copies exactly what this client is sent, so the page keeps the camera. Records only on this explicit
            # command, under a safe file name inside ~/smartmirror/recordings, and stops after `seconds` or when the page that
            # asked for it disconnects. Refused when "devTools" is false in the config (tools/deploy.sh --release sets that).
            if not self.cfg.get("devTools", True):
                log.warning("record refused: devTools is off")
                return
            name = str(msg.get("name", "rec"))
            if not re.fullmatch(r"[A-Za-z0-9_-]{1,40}", name):
                log.warning("bad recording name %r", name)
                return
            seconds = min(max(float(msg.get("seconds", 30)), 1.0), 120.0)
            if self.recorder is not None:
                self.recorder.stop()
            out = Path("~/smartmirror/recordings").expanduser() / f"{name}.smb"
            self.recorder = StreamRecorder(out, seconds)
            self.recorder_owner = client
            log.info("recording %s for %.0f s", out, seconds)

    # ---- HTTP ----

    async def status(self, request: web.Request) -> web.Response:
        clips = list_clips(self.clips_dir)
        pipe = self.pipeline.status()
        return web.json_response({
            "sources": ["camera"] + [f"clip:{name}" for name in clips],
            "clips": clips,
            "model": pipe["model"],
            "engine": pipe["engine"],
            "lookahead": pipe["lookahead"],
            "camera": pipe["camera"],
            "streaming": pipe["running"],
            "source": pipe["source"],
            "stats": pipe["stats"],
            "trackerError": pipe["trackerError"],
            # null in config.json means automatic: the zone found with the weather's location (cached, no network call here).
            # A fixed zone goes in ~/smartmirror/config.local.json.
            "timezone": self.cfg.get("timezone") or await known_timezone(self.cfg),
            "version": VERSION,
        }, headers={"Cache-Control": "no-store"})

    async def weather(self, request: web.Request) -> web.Response:
        try:
            data = await get_weather(self.cfg)
        except Exception:
            log.exception("weather")
            data = {"ok": False, "reason": "bad-response"}
        return web.json_response(data, headers={"Cache-Control": "no-store"})

    async def clip_file(self, request: web.Request) -> web.StreamResponse:
        name, filename = request.match_info["name"], request.match_info["file"]
        if not CLIP_NAME.match(name) or filename not in CLIP_FILES:
            raise web.HTTPNotFound()
        path = self.clips_dir / name / filename
        if not path.is_file():
            raise web.HTTPNotFound()
        return web.FileResponse(path, headers={"Cache-Control": "no-cache"})

    async def index(self, request: web.Request) -> web.StreamResponse:
        return web.FileResponse(WEB_DIR / "index.html", headers={"Cache-Control": "no-cache"})

    def make_app(self) -> web.Application:
        app = web.Application()
        app.router.add_get("/", self.index)
        app.router.add_get("/api/status", self.status)
        app.router.add_get("/api/weather", self.weather)
        app.router.add_get("/ws/stream", self.ws_stream)
        app.router.add_get("/clips/{name}/{file}", self.clip_file)
        app.router.add_static("/", WEB_DIR, follow_symlinks=False)

        async def no_cache(request, response):
            response.headers.setdefault("Cache-Control", "no-cache")

        app.on_response_prepare.append(no_cache)

        async def on_startup(_app):
            self.loop = asyncio.get_running_loop()

        async def on_shutdown(_app):
            client = self.client
            self.client = None
            if client is not None:
                await client.ws.close(code=1001, message=b"server stopping")
            await asyncio.to_thread(self.pipeline.stop)

        app.on_startup.append(on_startup)
        app.on_shutdown.append(on_shutdown)
        return app


def main() -> None:
    parser = argparse.ArgumentParser(description="Smart mirror server")
    parser.add_argument("--lan", action="store_true", help="also listen on the network (camera stream readable by the LAN)")
    parser.add_argument("--port", type=int, default=None)
    parser.add_argument("--no-preload", action="store_true", help="do not import the tracking engine until the first client")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s", datefmt="%H:%M:%S")
    cfg = load_config()
    port = args.port or int(cfg.get("port", 8080))
    host = "0.0.0.0" if args.lan else cfg.get("host", "127.0.0.1")
    server = MirrorServer(cfg, args.lan, port)
    if not args.no_preload:
        threading.Thread(target=preload_engine, args=(cfg,), name="preload", daemon=True).start()
    log.info("listening on %s:%d", host, port)
    web.run_app(server.make_app(), host=host, port=port, print=None, handle_signals=True, shutdown_timeout=3.0,
                access_log=None)


if __name__ == "__main__":
    if hasattr(signal, "SIGPIPE"):  # Not on Windows.
        signal.signal(signal.SIGPIPE, signal.SIG_IGN)
    main()
