"""Copies the live stream to a file, so that a session can be replayed later without the camera."""
from __future__ import annotations

import logging
import queue
import struct
import threading
import time
from pathlib import Path

log = logging.getLogger("mirror.recorder")


class StreamRecorder:
    """Writes each streamed message to a .smb file: its length as a little-endian u32, then its bytes. The file is written on
    a separate thread, so a slow SD card never stalls the event loop. Stops by itself after `seconds`."""

    def __init__(self, path: Path, seconds: float):
        self.deadline = time.monotonic() + seconds
        self.queue: queue.SimpleQueue[bytes | None] = queue.SimpleQueue()
        self.active = True
        path.parent.mkdir(parents=True, exist_ok=True)
        self.thread = threading.Thread(target=self._run, args=(path,), name="recorder", daemon=True)
        self.thread.start()

    def add(self, message: bytes) -> bool:
        """Queue one message. Returns False once the recording is over."""
        if not self.active:
            return False
        if time.monotonic() >= self.deadline:
            self.stop()
            return False
        self.queue.put(message)
        return True

    def stop(self) -> None:
        if self.active:
            self.active = False
            self.queue.put(None)

    def _run(self, path: Path) -> None:
        count = 0
        with open(path, "wb") as f:
            while True:
                message = self.queue.get()
                if message is None:
                    break
                f.write(struct.pack("<I", len(message)))
                f.write(message)
                count += 1
        log.info("recording done: %s, %d messages", path, count)
