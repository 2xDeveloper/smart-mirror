"""Plain script test for server/weather.py. No internet needed: talks to a small local aiohttp server.
Run: python tests/test_weather.py    Exits non-zero on the first failure."""

import asyncio
import importlib.util
import json
import sys
import tempfile
import time
from pathlib import Path

from aiohttp import web

MODULE = Path(__file__).resolve().parents[1] / "server" / "weather.py"
spec = importlib.util.spec_from_file_location("weather_under_test", MODULE)
weather = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = weather
spec.loader.exec_module(weather)

FORECAST = {
    "timezone": "America/Los_Angeles",
    "current": {"time": "2026-11-06T19:15", "temperature_2m": 63.6, "weather_code": 2, "is_day": 0},
    "daily": {
        "time": ["2026-11-06", "2026-11-07", "2026-11-08", "2026-11-09", "2026-11-10", "2026-11-11"],
        "weather_code": [2, 0, 3, 63, 95, 71],
        "temperature_2m_max": [68.4, 71, 66, 59, 58, 33.5],
        "temperature_2m_min": [52.2, 54, 53, 49, 47, -0.4],
    },
}
IPAPI = {"latitude": 37.77, "longitude": -122.42, "city": "San Francisco", "region_code": "CA", "country_name": "United States", "timezone": "America/Chicago"}


class Fake:
    """A local stand-in for Open-Meteo and ipapi, with a controllable mode."""

    def __init__(self):
        self.mode = "ok"
        self.forecast_calls = 0
        self.locate_calls = 0
        self.last_query = {}

    async def forecast(self, request):
        self.forecast_calls += 1
        self.last_query = dict(request.query)
        if self.mode == "http500":
            return web.Response(status=500, text="boom")
        if self.mode == "garbage":
            return web.Response(text="<html>not json</html>", content_type="text/html")
        if self.mode == "partial":
            return web.json_response({"current": {"time": "2026-11-06T19:15"}})
        if self.mode == "hang":
            await asyncio.sleep(5)
        return web.json_response(FORECAST)

    async def locate(self, request):
        self.locate_calls += 1
        if self.mode == "locate-refused":
            return web.json_response({"error": True, "reason": "RateLimited"}, status=429)
        return web.json_response(IPAPI)


class Clock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


def reset(temp_dir):
    weather._state = weather._State()
    weather.LOCATION_FILE = Path(temp_dir) / "location-cache.json"
    if weather.LOCATION_FILE.exists():
        weather.LOCATION_FILE.unlink()


def check(condition, label):
    print(("ok   " if condition else "FAIL ") + label)
    if not condition:
        raise SystemExit(1)


FIXED = {"weather": {"lat": 37.77, "lon": -122.42, "label": "Test Town, CA", "units": "fahrenheit"}}


async def main():
    fake = Fake()
    app = web.Application()
    app.router.add_get("/forecast", fake.forecast)
    app.router.add_get("/json", fake.locate)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    port = site._server.sockets[0].getsockname()[1]
    weather.FORECAST_URL = f"http://127.0.0.1:{port}/forecast"
    weather.LOCATE_URL = f"http://127.0.0.1:{port}/json"
    clock = Clock()
    weather._monotonic = clock

    with tempfile.TemporaryDirectory() as temp_dir:
        # --- Shape of a good answer
        reset(temp_dir)
        fake.mode = "ok"
        r = await weather.get_weather(FIXED)
        check(r["ok"] is True and r["location"] == "Test Town, CA" and r["units"] == "F", "good answer: ok, location, units")
        check(r["current"] == {"temp": 64, "code": 2, "text": "Partly cloudy", "high": 68, "low": 52, "isDay": False}, "current block")
        check([d["day"] for d in r["daily"]] == ["Sat", "Sun", "Mon", "Tue", "Wed"], "forecast starts tomorrow, 5 days, local weekday names")
        check(r["daily"][4] == {"day": "Wed", "code": 71, "text": "Light snow", "high": 34, "low": 0}, "forecast row, rounded, no negative zero")
        check("stale" not in r, "fresh answer has no stale mark")
        check(r["timezone"] == "America/Los_Angeles", "time zone comes with the forecast")
        check(fake.last_query.get("temperature_unit") == "fahrenheit" and fake.last_query.get("timezone") == "auto", "request parameters")
        json.dumps(r)

        # --- 15 minute cache, and callers cannot damage it
        calls = fake.forecast_calls
        r["current"]["temp"] = 999
        r2 = await weather.get_weather(FIXED)
        check(fake.forecast_calls == calls and r2["current"]["temp"] == 64, "second call served from cache, untouched by caller's edits")
        clock.now += weather.CACHE_TTL_S + 1
        await weather.get_weather(FIXED)
        check(fake.forecast_calls == calls + 1, "refetches after 15 minutes")

        # --- Different units is a different cache entry
        calls = fake.forecast_calls
        metric = {"weather": {**FIXED["weather"], "units": "celsius"}}
        r = await weather.get_weather(metric)
        check(fake.forecast_calls == calls + 1 and r["units"] == "C" and fake.last_query["temperature_unit"] == "celsius", "celsius is requested and cached separately")

        # --- Network failure serves stale, marked
        clock.now += weather.CACHE_TTL_S + 1
        fake.mode = "http500"
        r = await weather.get_weather(FIXED)
        check(r["ok"] is True and r.get("stale") is True and r["ageMin"] >= 15, f"HTTP 500 serves stale (ageMin {r.get('ageMin')})")
        calls = fake.forecast_calls
        started = time.perf_counter()
        r = await weather.get_weather(FIXED)
        check(fake.forecast_calls == calls and r.get("stale") is True and time.perf_counter() - started < 0.05, "no network retry for 60 s, instant stale answer")
        clock.now += weather.RETRY_AFTER_FAILURE_S + 1
        fake.mode = "ok"
        r = await weather.get_weather(FIXED)
        check("stale" not in r, "recovers when the network returns")

        # --- Too old is no answer at all
        reset(temp_dir)
        fake.mode = "ok"
        await weather.get_weather(FIXED)
        fake.mode = "http500"
        clock.now += weather.STALE_LIMIT_S + 1
        r = await weather.get_weather(FIXED)
        check(r == {"ok": False, "reason": "offline", "timezone": "America/Los_Angeles"}, "older than the stale limit becomes ok:false, never fake current weather, and still tells the time zone")

        # --- Bad responses
        for mode in ("garbage", "partial"):
            reset(temp_dir)
            fake.mode = mode
            r = await weather.get_weather(FIXED)
            check(r == {"ok": False, "reason": "bad-response"}, f"{mode} response is handled")

        # --- Timeout
        reset(temp_dir)
        fake.mode = "hang"
        original_timeout = weather.TIMEOUT
        weather.TIMEOUT = weather.aiohttp.ClientTimeout(total=0.25)
        started = time.perf_counter()
        r = await weather.get_weather(FIXED)
        elapsed = time.perf_counter() - started
        weather.TIMEOUT = original_timeout
        check(r == {"ok": False, "reason": "offline"} and elapsed < 1.5, f"timeout handled in {elapsed:.2f} s")

        # --- Nothing listening at all
        reset(temp_dir)
        fake.mode = "ok"
        real_url = weather.FORECAST_URL
        weather.FORECAST_URL = "http://127.0.0.1:9/forecast"
        r = await weather.get_weather(FIXED)
        weather.FORECAST_URL = real_url
        check(r == {"ok": False, "reason": "offline"}, "connection refused handled")

        # --- No location
        reset(temp_dir)
        r = await weather.get_weather({"weather": {"lat": None, "lon": None, "autoLocate": False}})
        check(r == {"ok": False, "reason": "no-location"}, "no coordinates and autoLocate off: no-location")

        # --- Auto location: looked up once, kept in memory and on disk
        reset(temp_dir)
        fake.mode = "ok"
        auto = {"weather": {"lat": None, "lon": None, "label": None, "units": "fahrenheit", "autoLocate": True}}
        r = await weather.get_weather(auto)
        check(r["ok"] and r["location"] == "San Francisco, CA" and fake.locate_calls == 1, "auto location finds City, ST")
        check(json.loads(weather.LOCATION_FILE.read_text("utf-8"))["label"] == "San Francisco, CA", "location saved to the json file")
        await weather.get_weather(auto)
        check(fake.locate_calls == 1, "not looked up again while running")
        weather._state = weather._State()  # a restart: memory is gone, the file is not
        r = await weather.get_weather(auto)
        check(fake.locate_calls == 1 and r["location"] == "San Francisco, CA", "not looked up again after a restart")

        # --- Offline from the start: weather is unknown but the clock can still be right
        weather._state = weather._State()
        fake.mode = "http500"
        r = await weather.get_weather(auto)
        check(r == {"ok": False, "reason": "offline", "timezone": "America/Chicago"}, "offline with a saved location still reports its time zone")
        fake.mode = "ok"
        clock.now += weather.RETRY_AFTER_FAILURE_S + 1

        # --- A time zone in the config beats everything
        r = await weather.get_weather({"weather": {**auto["weather"], "timezone": "Asia/Tokyo"}})
        check(r["ok"] and r["timezone"] == "Asia/Tokyo", "configured time zone wins")

        # --- A label in the config overrides the looked up name
        r = await weather.get_weather({"weather": {**auto["weather"], "label": "Home"}})
        check(r["location"] == "Home", "label overrides the city name")

        # --- Fixed coordinates never call the IP service
        reset(temp_dir)
        calls = fake.locate_calls
        await weather.get_weather(FIXED)
        check(fake.locate_calls == calls, "fixed coordinates do not touch the IP lookup")

        # --- Refused lookup backs off
        reset(temp_dir)
        fake.mode = "locate-refused"
        calls = fake.locate_calls
        r = await weather.get_weather(auto)
        check(r == {"ok": False, "reason": "no-location"} and fake.locate_calls == calls + 1, "refused lookup gives no-location")
        await weather.get_weather(auto)
        check(fake.locate_calls == calls + 1, "and is not retried on every call")
        clock.now += weather.LOCATE_RETRY_S + 1
        fake.mode = "ok"
        r = await weather.get_weather(auto)
        check(r["ok"] and fake.locate_calls == calls + 2, "retried after the back-off")

        # --- Corrupt location file is ignored
        reset(temp_dir)
        weather.LOCATION_FILE.write_text("{not json", encoding="utf-8")
        fake.mode = "ok"
        calls = fake.locate_calls
        r = await weather.get_weather(auto)
        check(r["ok"] and fake.locate_calls == calls + 1, "corrupt location file is ignored and replaced")

        # --- Concurrent callers share one refresh
        reset(temp_dir)
        calls = fake.forecast_calls
        results = await asyncio.gather(*(weather.get_weather(FIXED) for _ in range(8)))
        check(all(r["ok"] for r in results) and fake.forecast_calls == calls + 1, "8 concurrent calls, 1 network request")

    await runner.cleanup()
    print("all weather tests passed")


asyncio.run(main())
