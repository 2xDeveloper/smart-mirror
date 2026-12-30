// The mirror home screen: assembles clock, weather, facts and burn-in drift, and can be fully paused.
// While paused (try-on running) it owns no timers and makes no requests, so try-on gets the whole CPU budget.
// This module never touches the camera.

import { createClock, isValidTimeZone } from './clock.js';
import { createDrift } from './drift.js';
import { createFacts } from './facts.js';
import { createWeather } from './weather.js';

const $ = id => document.getElementById(id);
const ZONE_KEY = 'mirror.timeZone';
const STATUS_URL = '/api/status';
const STATUS_TIMEOUT_MS = 5000;

function readStoredZone() {
  try {
    return localStorage.getItem(ZONE_KEY) || undefined;
  } catch {
    return undefined;
  }
}

function storeZone(zone) {
  try {
    localStorage.setItem(ZONE_KEY, zone);
  } catch {
    // Private window or blocked storage: only costs a moment of OS time on the next boot.
  }
}

export function createMirror({ params = new URLSearchParams() } = {}) {
  const drift = createDrift($('stage'));

  // Which clock to show, strongest first:
  //   ?tz=Area/City pins it and ?tz=system trusts the OS.
  //   /api/status .timezone, the server's word on where this mirror is.
  //   The weather response's timezone, for when the server has no answer of its own.
  //   The last zone either of those gave, so the next boot is right from the first frame.
  //   Otherwise the browser's own zone, which on this Pi is 3 hours off.
  const zoneParam = params.get('tz');
  const pinned = zoneParam !== null;
  const firstZone = pinned ? (zoneParam === 'system' ? undefined : zoneParam) : readStoredZone();

  let markTimeKnown;
  const timeKnown = new Promise(resolve => { markTimeKnown = resolve; });
  if (pinned || firstZone) markTimeKnown();

  const clock = createClock(
    { time: $('clock-time'), suffix: $('clock-suffix'), date: $('date'), greeting: $('greeting') },
    {
      hour12: params.get('clock') !== '24',
      timeZone: firstZone,
      onMinute() {
        drift();
        askServerZone(); // does nothing once answered; only a server that is not up yet gets asked again
      },
    },
  );

  // One request per boot. A server that was not up yet is retried on the clock's own minute tick, so this adds no timer
  // of its own and stops while try-on runs.
  let serverZone;
  let statusAnswered = pinned;
  let statusRequest = null;

  async function askServerZone() {
    if (statusAnswered || statusRequest) return;
    const abort = new AbortController();
    statusRequest = abort;
    const timeout = setTimeout(() => abort.abort(), STATUS_TIMEOUT_MS);
    let zone;
    try {
      const res = await fetch(STATUS_URL, { signal: abort.signal, cache: 'no-store' });
      if (res.ok) zone = (await res.json())?.timezone;
      statusAnswered = true; // an answer with no zone in it will not grow one by asking again
    } catch {
      // Not up yet, or try-on started and cancelled the request. resume() and the minute tick ask again.
    } finally {
      clearTimeout(timeout);
      statusRequest = null;
    }
    if (isValidTimeZone(zone)) {
      serverZone = zone;
      clock.setTimeZone(zone);
      storeZone(zone);
      markTimeKnown();
    }
  }

  const weather = createWeather(
    {
      root: $('wx'),
      place: $('wx-place'),
      temp: $('wx-temp'),
      icon: $('wx-icon'),
      text: $('wx-text'),
      high: $('wx-high'),
      low: $('wx-low'),
      days: $('wx-days'),
      empty: $('wx-empty'),
    },
    {
      onResponse(data) {
        if (!pinned && !serverZone && isValidTimeZone(data?.timezone)) {
          clock.setTimeZone(data.timezone);
          storeZone(data.timezone);
        }
        markTimeKnown();
      },
    },
  );

  const factSeconds = Number(params.get('factSec')) || 45;
  const facts = createFacts($('fact'), { intervalMs: factSeconds * 1000 });

  let running = false;

  function resume() {
    if (running) return;
    running = true;
    drift();
    clock.start();
    askServerZone();
    weather.start();
    facts.start();
  }

  function pause() {
    if (!running) return;
    running = false;
    clock.stop();
    statusRequest?.abort();
    weather.stop();
    facts.stop();
  }

  // A timer can sleep through a suspended screen or a clock change; catch up as soon as the page is visible again.
  document.addEventListener('visibilitychange', () => {
    if (running && !document.hidden) { clock.start(); drift(); }
  });

  return { resume, pause, facts, timeKnown };
}
