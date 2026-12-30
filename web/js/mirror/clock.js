// Clock, date and greeting. Wakes once a minute, right after the minute changes, and writes the DOM only if text changed.
// The formatting functions have no DOM dependency so tests can call them directly.
//
// Everything takes an explicit time zone. The Pi's own zone cannot be trusted or fixed from here (changing it needs root,
// and the unit this was built on was set to New York while sitting in California), so mirror.js passes the zone from
// /api/status, or from the weather response, once it is known. No zone means the operating system's.

const LOCALE = 'en-US'; // the whole UI is English for now; must not follow the OS locale (a stock Pi image reports en-GB)

const formatters = new Map();

function formattersFor(timeZone) {
  let f = formatters.get(timeZone);
  if (!f) {
    f = {
      date: new Intl.DateTimeFormat(LOCALE, { timeZone, weekday: 'long', month: 'long', day: 'numeric' }),
      time: new Intl.DateTimeFormat(LOCALE, { timeZone, hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }),
    };
    formatters.set(timeZone, f);
  }
  return f;
}

export function isValidTimeZone(timeZone) {
  if (typeof timeZone !== 'string' || !timeZone) return false;
  try {
    formattersFor(timeZone);
    return true;
  } catch {
    return false;
  }
}

function hourMinute(date, timeZone) {
  let hour = 0;
  let minute = 0;
  for (const part of formattersFor(timeZone).time.formatToParts(date)) {
    if (part.type === 'hour') hour = Number(part.value);
    else if (part.type === 'minute') minute = Number(part.value);
  }
  return { hour: hour % 24, minute };
}

export function greetingFor(hour) {
  if (hour >= 5 && hour < 12) return 'Good morning';
  if (hour >= 12 && hour < 17) return 'Good afternoon';
  if (hour >= 17 && hour < 22) return 'Good evening';
  return 'Good night';
}

export function hourIn(date, timeZone) {
  return hourMinute(date, timeZone).hour;
}

export function formatTime(date, { hour12 = true, timeZone } = {}) {
  const { hour: h, minute } = hourMinute(date, timeZone);
  const mm = String(minute).padStart(2, '0');
  if (!hour12) return { time: `${String(h).padStart(2, '0')}:${mm}`, suffix: '' };
  return { time: `${h % 12 || 12}:${mm}`, suffix: h < 12 ? 'AM' : 'PM' };
}

export function formatDate(date, timeZone) {
  return formattersFor(timeZone).date.format(date);
}

export function msToNextMinute(nowMs) {
  return 60000 - (nowMs % 60000) + 15; // 15 ms past the boundary so a slightly early timer cannot read the old minute
}

function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

export function createClock({ time, suffix, date, greeting }, { hour12 = true, timeZone, onMinute = () => {} } = {}) {
  let timer = 0;
  let zone = isValidTimeZone(timeZone) ? timeZone : undefined;

  function render() {
    const now = new Date();
    const t = formatTime(now, { hour12, timeZone: zone });
    setText(time, t.time);
    setText(suffix, t.suffix);
    setText(date, formatDate(now, zone));
    setText(greeting, greetingFor(hourIn(now, zone)));
  }

  function schedule() {
    timer = setTimeout(() => {
      render();
      onMinute();
      schedule();
    }, msToNextMinute(Date.now()));
  }

  return {
    start() {
      clearTimeout(timer);
      render();
      schedule();
    },
    stop() {
      clearTimeout(timer);
      timer = 0;
    },
    setTimeZone(next) {
      if (next === zone || !isValidTimeZone(next)) return;
      zone = next;
      if (timer) render();
    },
  };
}
