// Weather panel. Polls /api/weather, which holds the real cache (server/weather.py). Never shows a guess: without
// data from the server the panel is a single quiet line.

import { iconNameFor, iconSvg } from './icons.js';

const URL = '/api/weather';
const POLL_OK_MS = 15 * 60 * 1000;
const RETRY_MS = [2, 5, 15].map(min => min * 60 * 1000);
const REQUEST_TIMEOUT_MS = 20000; // the server's worst case: location lookup then forecast, 8 s each
const KEEP_ON_SERVER_GONE_MS = 30 * 60 * 1000; // the local server restarting must not blank a good panel

const EMPTY_TEXT = {
  'no-location': 'Weather location not set',
  offline: 'Weather offline',
};

export function createWeather(els, { onResponse = () => {} } = {}) {
  let timer = 0;
  let failures = 0;
  let lastOkAt = 0;
  let lastJson = '';
  let controller = null;
  let running = false;

  function setState(state) {
    if (els.root.dataset.state !== state) els.root.dataset.state = state;
  }

  function dayRow(day) {
    const li = document.createElement('li');
    li.className = 'wx__day';
    const part = (cls, text) => {
      const s = document.createElement('span');
      s.className = cls;
      s.textContent = text;
      return s;
    };
    const icon = part('wx__day-icon', '');
    icon.innerHTML = iconSvg(iconNameFor(day.code));
    icon.setAttribute('role', 'img');
    icon.setAttribute('aria-label', day.text ?? '');
    li.append(part('wx__day-name', day.day), icon, part('wx__day-high', degrees(day.high)), part('wx__day-low', degrees(day.low)));
    return li;
  }

  function render(data) {
    const json = JSON.stringify(data);
    if (json === lastJson) return; // nothing to repaint
    lastJson = json;
    const { current, daily = [], location, stale, ageMin } = data;
    // Old data says so, in the place line: there is no other honest way to show it and no room for both.
    els.place.textContent = stale && ageMin >= 30 ? `Updated ${formatAge(ageMin)} ago` : location ?? '';
    els.place.classList.toggle('is-long', els.place.textContent.length > 22);
    els.temp.textContent = degrees(current.temp);
    els.icon.innerHTML = iconSvg(iconNameFor(current.code, current.isDay !== false));
    els.text.textContent = current.text ?? '';
    els.high.textContent = `H ${degrees(current.high)}`;
    els.low.textContent = `L ${degrees(current.low)}`;
    els.days.replaceChildren(...daily.slice(0, 5).map(dayRow));
    els.days.hidden = daily.length === 0;
    setState('ready');
  }

  function showEmpty(reason) {
    lastJson = '';
    els.empty.textContent = EMPTY_TEXT[reason] ?? 'Weather unavailable';
    setState('empty');
  }

  async function refresh() {
    clearTimeout(timer);
    controller = new AbortController();
    const abort = controller;
    const timeout = setTimeout(() => abort.abort(), REQUEST_TIMEOUT_MS);
    let data = null;
    let serverGone = false;
    try {
      const res = await fetch(URL, { signal: abort.signal, cache: 'no-store' });
      data = await res.json();
    } catch {
      serverGone = true;
    } finally {
      clearTimeout(timeout);
    }
    if (!running || abort !== controller) return; // stopped or superseded while waiting

    onResponse(data);
    if (data?.ok && data.current) {
      failures = 0;
      lastOkAt = Date.now();
      render(data);
      timer = setTimeout(refresh, POLL_OK_MS);
      return;
    }
    if (!(serverGone && Date.now() - lastOkAt < KEEP_ON_SERVER_GONE_MS)) showEmpty(data?.reason);
    timer = setTimeout(refresh, RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)]);
  }

  return {
    start() {
      running = true;
      const dueIn = lastOkAt ? lastOkAt + POLL_OK_MS - Date.now() : 0;
      clearTimeout(timer);
      if (dueIn > 0) timer = setTimeout(refresh, dueIn);
      else refresh();
    },
    stop() {
      running = false;
      clearTimeout(timer);
      timer = 0;
      controller?.abort();
      controller = null;
    },
  };
}

function degrees(value) {
  return `${String(value).replace('-', '−')}°`; // a true minus sign, the width of the digits
}

function formatAge(minutes) {
  return minutes < 60 ? `${minutes} min` : `${Math.round(minutes / 60)} h`;
}
