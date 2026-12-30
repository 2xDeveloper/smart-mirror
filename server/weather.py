"""Current weather and a short forecast for the mirror home screen, from Open-Meteo (no API key).

The one export:

    async def get_weather(config: dict) -> dict

config["weather"] (every key optional):
    {"lat": null, "lon": null, "label": null, "units": "fahrenheit", "autoLocate": true, "timezone": null}
    lat, lon    Fixed location. When null and autoLocate is true, a rough location is looked up once from the
                public IP (ipapi.co) and kept in memory and in location-cache.json beside this file.
    label       Name to display, overrides the looked up city. With fixed lat/lon and no label, location is null.
    units       "fahrenheit" or "celsius".
    timezone    IANA name. Normally leave null: it then comes with the location.

Returns one of:
    {"ok": True, "location": "City, ST" | None, "units": "F" | "C", "timezone": "America/Los_Angeles" | None,
     "current": {"temp", "code", "text", "high", "low", "isDay"},
     "daily": [{"day": "Sat", "code", "text", "high", "low"}, ...],  # starts tomorrow; today's range is in current
     "stale": True, "ageMin": 40}                                    # the last two only when serving old data
    {"ok": False, "reason": "no-location" | "offline" | "bad-response", "timezone": "..."}  # timezone only when known

The browser clock uses timezone instead of the operating system's, which on a Pi is often wrong and takes root to change.
Temperatures are whole numbers. code is the WMO weather code. Weather is cached for 15 minutes per location. If a
refresh fails, the last good answer is served, marked stale, for up to 6 hours; after that the answer is ok: False,
because very old weather shown as current is fake data. A failed refresh does not hang later callers: the next
network attempt waits 60 seconds and until then callers get an instant answer.

Run it by itself: python server/weather.py [lat lon]
"""

from __future__ import annotations

import asyncio
import copy
import json
import logging
import os
import sys
import time
from dataclasses import dataclass
from datetime import date
from pathlib import Path
from typing import Any

import aiohttp

log = logging.getLogger("mirror.weather")

FORECAST_URL = "https://api.open-meteo.com/v1/forecast"
LOCATE_URL = "https://ipapi.co/json/"
LOCATION_FILE = Path(__file__).resolve().with_name("location-cache.json")

CACHE_TTL_S = 15 * 60
STALE_LIMIT_S = 6 * 60 * 60
RETRY_AFTER_FAILURE_S = 60
LOCATE_RETRY_S = 15 * 60
LOCATION_MAX_AGE_S = 30 * 24 * 60 * 60  # so a mirror that moved house corrects itself; a failed refresh keeps the old one
FORECAST_DAYS = 5
TIMEOUT = aiohttp.ClientTimeout(total=8, connect=4)
HEADERS = {"User-Agent": "SmartMirror/1.0", "Accept": "application/json"}

_NETWORK_ERRORS = (aiohttp.ClientError, asyncio.TimeoutError, OSError)
_DATA_ERRORS = (ValueError, KeyError, TypeError, IndexError, AttributeError)

_WEEKDAYS = ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")

# WMO interpretation codes. Short on purpose: these sit in a narrow column.
_WMO_TEXT = {
    0: "Clear",
    1: "Mostly clear",
    2: "Partly cloudy",
    3: "Cloudy",
    45: "Fog",
    48: "Freezing fog",
    51: "Light drizzle",
    53: "Drizzle",
    55: "Heavy drizzle",
    56: "Freezing drizzle",
    57: "Freezing drizzle",
    61: "Light rain",
    63: "Rain",
    65: "Heavy rain",
    66: "Freezing rain",
    67: "Freezing rain",
    71: "Light snow",
    73: "Snow",
    75: "Heavy snow",
    77: "Snow grains",
    80: "Light showers",
    81: "Showers",
    82: "Heavy showers",
    85: "Snow showers",
    86: "Snow showers",
    95: "Thunderstorm",
    96: "Hailstorm",
    99: "Hailstorm",
}


@dataclass
class _Entry:
    payload: dict[str, Any]
    fetched_at: float  # monotonic


class _State:
    def __init__(self) -> None:
        self.weather: dict[tuple, _Entry] = {}
        self.location: dict[str, Any] | None = None
        self.location_file_read = False
        self.next_fetch_at = 0.0
        self.next_locate_at = 0.0
        self.lock: asyncio.Lock | None = None
        self.lock_loop: asyncio.AbstractEventLoop | None = None

    def get_lock(self) -> asyncio.Lock:
        loop = asyncio.get_running_loop()
        if self.lock is None or self.lock_loop is not loop:
            self.lock, self.lock_loop = asyncio.Lock(), loop
        return self.lock


_state = _State()
_monotonic = time.monotonic  # replaced by tests


async def _fetch_json(url: str, params: dict[str, Any] | None = None) -> Any:
    async with aiohttp.ClientSession(timeout=TIMEOUT, headers=HEADERS) as session:
        async with session.get(url, params=params) as response:
            if response.status != 200:
                raise aiohttp.ClientResponseError(
                    response.request_info, response.history, status=response.status, message="unexpected status"
                )
            return await response.json(content_type=None)


# ---------- Location ----------


def _number(value: Any, low: float, high: float) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if low <= number <= high else None


def _parse_ipapi(data: Any) -> dict[str, Any]:
    if data.get("error"):
        raise ValueError(f"ipapi refused: {data.get('reason')}")
    lat = _number(data.get("latitude"), -90, 90)
    lon = _number(data.get("longitude"), -180, 180)
    if lat is None or lon is None:
        raise ValueError("ipapi gave no coordinates")
    city, region = data.get("city"), data.get("region_code") or ""
    if city and region.isalpha() and len(region) <= 3:
        label = f"{city}, {region}"
    elif city and data.get("country_name"):
        label = f"{city}, {data['country_name']}"
    else:
        label = city or data.get("region") or None
    zone = data.get("timezone")
    return {
        "lat": lat,
        "lon": lon,
        "label": label,
        "timezone": zone if isinstance(zone, str) and zone else None,
        "source": "ipapi.co",
        "fetchedAt": int(time.time()),
    }


def _read_location_file() -> dict[str, Any] | None:
    try:
        data = json.loads(LOCATION_FILE.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    except (OSError, ValueError) as exc:
        log.warning("ignoring unreadable %s: %s", LOCATION_FILE.name, exc)
        return None
    if _number(data.get("lat"), -90, 90) is None or _number(data.get("lon"), -180, 180) is None:
        return None
    return data


def _write_location_file(location: dict[str, Any]) -> None:
    temp = LOCATION_FILE.with_suffix(".tmp")
    try:
        temp.write_text(json.dumps(location, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(temp, LOCATION_FILE)
    except OSError as exc:
        log.warning("could not save %s: %s", LOCATION_FILE.name, exc)  # still cached in memory


async def _auto_location() -> dict[str, Any] | None:
    st = _state
    if not st.location_file_read:
        st.location_file_read = True
        st.location = await asyncio.to_thread(_read_location_file)  # the server's event loop also carries live video

    if st.location and time.time() - st.location.get("fetchedAt", 0) < LOCATION_MAX_AGE_S:
        return st.location
    if _monotonic() < st.next_locate_at:
        return st.location

    try:
        found = _parse_ipapi(await _fetch_json(LOCATE_URL))
    except _NETWORK_ERRORS + _DATA_ERRORS as exc:
        st.next_locate_at = _monotonic() + LOCATE_RETRY_S
        log.warning("location lookup failed: %s", str(exc) or type(exc).__name__)
        return st.location
    st.location = found
    await asyncio.to_thread(_write_location_file, found)
    return found


async def _resolve_place(cfg: dict[str, Any]) -> dict[str, Any] | None:
    lat = _number(cfg.get("lat"), -90, 90)
    lon = _number(cfg.get("lon"), -180, 180)
    label = cfg.get("label") or None
    zone = cfg.get("timezone") or None
    if lat is not None and lon is not None:
        return {"lat": lat, "lon": lon, "label": label, "timezone": zone}
    if not cfg.get("autoLocate", True):
        return None
    found = await _auto_location()
    if found is None:
        return None
    return {"lat": found["lat"], "lon": found["lon"], "label": label or found.get("label"), "timezone": zone or found.get("timezone")}


# ---------- Weather ----------


def _whole(value: Any) -> int:
    return int(round(float(value)))


def _condition(code: Any) -> tuple[int, str]:
    number = int(code)
    return number, _WMO_TEXT.get(number, "Unknown")


def _shape(raw: Any, units: str) -> dict[str, Any]:
    """Open-Meteo's response to the contract above. Anything missing raises and counts as a bad response."""
    now = raw["current"]
    days = raw["daily"]
    dates, codes, highs, lows = days["time"], days["weather_code"], days["temperature_2m_max"], days["temperature_2m_min"]
    today_text = str(now["time"])[:10]  # local to the location, because the request says timezone=auto
    today = dates.index(today_text) if today_text in dates else 0

    code, text = _condition(now["weather_code"])
    current = {
        "temp": _whole(now["temperature_2m"]),
        "code": code,
        "text": text,
        "high": _whole(highs[today]),
        "low": _whole(lows[today]),
        "isDay": bool(now.get("is_day", 1)),
    }
    daily = []
    for i in range(today + 1, min(today + 1 + FORECAST_DAYS, len(dates))):
        day_code, day_text = _condition(codes[i])
        daily.append(
            {
                "day": _WEEKDAYS[date.fromisoformat(dates[i]).weekday()],
                "code": day_code,
                "text": day_text,
                "high": _whole(highs[i]),
                "low": _whole(lows[i]),
            }
        )
    return {"units": "C" if units == "celsius" else "F", "timezone": raw.get("timezone"), "current": current, "daily": daily}


def _present(entry: _Entry, place: dict[str, Any], stale: bool) -> dict[str, Any]:
    result: dict[str, Any] = {"ok": True, "location": place.get("label"), **copy.deepcopy(entry.payload)}
    if place.get("timezone"):
        result["timezone"] = place["timezone"]
    if stale:
        result["stale"] = True
        result["ageMin"] = int((_monotonic() - entry.fetched_at) // 60)
    return result


async def _weather_for(place: dict[str, Any], units: str) -> dict[str, Any]:
    st = _state
    key = (round(place["lat"], 3), round(place["lon"], 3), units)
    entry = st.weather.get(key)
    if entry and _monotonic() - entry.fetched_at < CACHE_TTL_S:
        return _present(entry, place, stale=False)

    reason = "offline"
    if _monotonic() >= st.next_fetch_at:
        params = {
            "latitude": place["lat"],
            "longitude": place["lon"],
            "current": "temperature_2m,weather_code,is_day",
            "daily": "weather_code,temperature_2m_max,temperature_2m_min",
            "temperature_unit": units,
            "timezone": "auto",
            "forecast_days": FORECAST_DAYS + 1,
        }
        try:
            payload = _shape(await _fetch_json(FORECAST_URL, params), units)
        except _NETWORK_ERRORS as exc:
            st.next_fetch_at = _monotonic() + RETRY_AFTER_FAILURE_S
            log.warning("weather fetch failed: %s", str(exc) or type(exc).__name__)
        except _DATA_ERRORS as exc:
            st.next_fetch_at = _monotonic() + RETRY_AFTER_FAILURE_S
            reason = "bad-response"
            log.warning("weather response not understood: %r", exc)
        else:
            st.next_fetch_at = 0.0
            entry = _Entry(payload, _monotonic())
            st.weather[key] = entry
            return _present(entry, place, stale=False)

    if entry and _monotonic() - entry.fetched_at <= STALE_LIMIT_S:
        return _present(entry, place, stale=True)
    failure: dict[str, Any] = {"ok": False, "reason": reason}
    zone = place.get("timezone") or (entry.payload.get("timezone") if entry else None)
    if zone:
        failure["timezone"] = zone
    return failure


async def get_weather(config: dict) -> dict:
    """See the module docstring. Never raises for network or data problems."""
    cfg = (config or {}).get("weather") or {}
    units = "celsius" if str(cfg.get("units", "fahrenheit")).lower().startswith("c") else "fahrenheit"
    async with _state.get_lock():  # one network refresh at a time; other callers then reuse its result
        place = await _resolve_place(cfg)
        if place is None:
            return {"ok": False, "reason": "no-location"}
        return await _weather_for(place, units)


async def known_timezone(config: dict) -> str | None:
    """The mirror's IANA zone with no network call, for /api/status when the top-level config "timezone" is null:
    the weather settings' own timezone, else the zone that came with the auto location (memory or location-cache.json, only
    when no fixed lat/lon is set), else the zone of the last weather answer. None until one is known; the home page's
    weather call then finds it and its response carries it too."""
    cfg = (config or {}).get("weather") or {}
    if isinstance(cfg.get("timezone"), str) and cfg["timezone"]:
        return cfg["timezone"]
    st = _state
    fixed = _number(cfg.get("lat"), -90, 90) is not None and _number(cfg.get("lon"), -180, 180) is not None
    if not fixed and cfg.get("autoLocate", True):
        location = st.location
        if location is None and not st.location_file_read:
            location = await asyncio.to_thread(_read_location_file)  # read only; _auto_location owns the state
        if location and isinstance(location.get("timezone"), str) and location["timezone"]:
            return location["timezone"]
    for entry in list(st.weather.values()):
        zone = entry.payload.get("timezone")
        if isinstance(zone, str) and zone:
            return zone
    return None


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    settings: dict[str, Any] = {"autoLocate": True, "lat": None, "lon": None, "label": None}
    if len(sys.argv) == 3:
        settings.update(lat=float(sys.argv[1]), lon=float(sys.argv[2]), autoLocate=False)
    started = time.perf_counter()
    answer = asyncio.run(get_weather({"weather": settings}))
    print(json.dumps(answer, indent=2, ensure_ascii=False))
    print(f"took {(time.perf_counter() - started) * 1000:.0f} ms", file=sys.stderr)
