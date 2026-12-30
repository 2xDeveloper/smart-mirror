// Behaviour checks for the home screen and the app shell in headless Chrome. A stand-in try-on module is injected through
// request interception, so the shell's contract is tested on its own.
//   node tools/mirror_verify.mjs     exits non-zero if anything fails
// Screenshots go to SHOTS_DIR, by default smart-mirror-shots in the system's temp folder.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openBrowser } from './browser.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = process.env.SHOTS_DIR || path.join(os.tmpdir(), 'smart-mirror-shots');
fs.mkdirSync(outDir, { recursive: true });
const PORT = 8192;
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// The module under test records every call on window.__tryon. Behaviour comes from ?fake= so one source covers all cases.
const FAKE_MODULE = `
window.__tryon = window.__tryon || { starts: 0, stops: 0, opts: null, container: null, finished: 0 };
const log = window.__tryon;
const wait = ms => new Promise(r => setTimeout(r, ms));
export async function start(container, opts) {
  log.starts++; log.opts = opts; log.container = container;
  const how = new URLSearchParams(location.search).get('fake') || window.__fakeHow;
  if (how === 'throw') throw new Error('boom from fake module');
  if (how === 'slow') await wait(800);
  const canvas = document.createElement('canvas');
  canvas.id = 'fake-canvas';
  container.append(canvas);
  log.finished++;
}
export function stop() {
  log.stops++;
}
`;

function intercept(page, moduleBody) {
  return page.setRequestInterception(true).then(() => {
    page.on('request', req => {
      const url = req.url();
      if (url.includes('/js/tryon/tryon.js')) {
        if (moduleBody === null) req.respond({ status: 404, contentType: 'text/plain', body: 'not found' });
        else if (moduleBody === 'late') setTimeout(() => req.respond({ status: 200, contentType: 'text/javascript', body: FAKE_MODULE }), 600);
        else req.respond({ status: 200, contentType: 'text/javascript', body: moduleBody });
      } else req.continue();
    });
  });
}

const results = [];
function check(ok, label, extra = '') {
  results.push({ ok, label });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${extra ? '  (' + extra + ')' : ''}`);
}

const state = page => page.evaluate(() => ({
  mode: window.__mirrorApp.mode,
  htmlMode: document.documentElement.dataset.mode,
  layerHidden: document.getElementById('tryon').hidden,
  statusHidden: document.getElementById('tryon-status').hidden,
  error: document.getElementById('tryon').dataset.error || null,
  title: document.getElementById('tryon-title').textContent,
  log: window.__tryon ? { starts: window.__tryon.starts, stops: window.__tryon.stops, finished: window.__tryon.finished } : null,
  rootKids: document.getElementById('tryon-root').childElementCount,
  url: location.search,
}));

async function fresh(browser, { w = 1280, h = 720, query = '', module = FAKE_MODULE } = {}) {
  const page = await browser.newPage();
  await page.setViewport({ width: w, height: h });
  page.__errors = [];
  page.on('pageerror', e => page.__errors.push(e.message));
  await intercept(page, module);
  await page.evaluateOnNewDocument(() => {
    window.__gum = 0;
    window.__wsOpened = [];
    const NativeWS = window.WebSocket;
    window.WebSocket = class extends NativeWS { constructor(...a) { window.__wsOpened.push(a[0]); super(...a); } };
    if (navigator.mediaDevices) navigator.mediaDevices.getUserMedia = async () => { window.__gum++; throw new Error('blocked by test'); };
  });
  await page.goto(`${BASE}/${query}`, { waitUntil: 'networkidle0' });
  await page.waitForFunction(() => 'ready' in document.documentElement.dataset);
  return page;
}

const server = spawn(process.execPath, [path.join(root, 'tools', 'dev_server.mjs'), String(PORT)], { stdio: 'ignore' });
await sleep(500);
const { browser } = await openBrowser({ width: 1280, height: 720 });
try {
  // ---------- Mirror mode touches nothing it should not ----------
  {
    const consoleLines = [];
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 720 });
    page.on('console', m => consoleLines.push(`[${m.type()}] ${m.text()}`));
    page.on('pageerror', e => consoleLines.push(`[pageerror] ${e.message}`));
    await page.evaluateOnNewDocument(() => {
      window.__gum = 0;
      window.__wsOpened = [];
      const NativeWS = window.WebSocket;
      window.WebSocket = class extends NativeWS { constructor(...a) { window.__wsOpened.push(a[0]); super(...a); } };
      if (navigator.mediaDevices) navigator.mediaDevices.getUserMedia = async () => { window.__gum++; throw new Error('blocked by test'); };
    });
    await page.goto(`${BASE}/`, { waitUntil: 'networkidle0' });
    await sleep(1800);
    check(consoleLines.length === 0, 'clean boot: nothing at all in the console', consoleLines.join(' | '));
    const s = await state(page);
    const probe = await page.evaluate(() => ({
      gum: window.__gum, ws: window.__wsOpened.length,
      resources: performance.getEntriesByType('resource').map(r => new URL(r.name).pathname),
    }));
    check(s.mode === 'mirror' && s.layerHidden, 'boots into mirror mode with the try-on layer hidden');
    check(probe.gum === 0, 'mirror mode never calls getUserMedia');
    check(probe.ws === 0, 'mirror mode opens no WebSocket');
    check(!probe.resources.some(p => p.includes('/js/tryon/')), 'try-on module is not even downloaded in mirror mode');
    const origins = await page.evaluate(() => [...new Set(performance.getEntriesByType('resource').map(r => new URL(r.name).origin))]);
    check(origins.length === 1 && origins[0] === BASE, 'no external requests', origins.join(' '));
    const fontState = await page.evaluate(() => ({
      families: [...document.fonts].filter(f => f.status === 'loaded').map(f => f.family),
      clock: getComputedStyle(document.getElementById('clock')).fontFamily,
    }));
    check(fontState.families.includes('Inter') && fontState.clock.startsWith('Inter'), 'bundled Inter is what renders');

    // Pointer: hidden until the mouse moves, hidden again after 3 s.
    const cursor = () => page.evaluate(() => document.documentElement.dataset.cursor ?? 'visible');
    const c0 = await cursor();
    await page.mouse.move(300, 300);
    await page.mouse.move(310, 310);
    await sleep(100);
    const c1 = await cursor();
    await sleep(3200);
    const c2 = await cursor();
    check(c0 === 'hidden' && c1 === 'visible' && c2 === 'hidden', 'mouse pointer hidden until moved, and again when idle', `${c0}, ${c1}, ${c2}`);

    // Keyboard focus ring exists and looks right; a mouse click leaves none behind.
    await page.keyboard.press('Tab');
    await sleep(100);
    const ring = await page.evaluate(() => { const c = getComputedStyle(document.activeElement); return [document.activeElement.id, c.outlineStyle, c.outlineWidth]; });
    check(ring[0] === 'try-on' && ring[1] === 'solid', 'Tab reaches Try On with a visible focus ring', ring.join(' '));
    await page.screenshot({ path: path.join(outDir, 'mirror_focus_ring.png'), clip: { x: 900, y: 560, width: 380, height: 160 } });
    await page.close();
  }

  // ---------- T key, Esc ----------
  {
    const page = await fresh(browser, { query: '?source=clip:walk_across&debug=1' });
    await page.keyboard.press('t');
    await sleep(200);
    let s = await state(page);
    check(s.mode === 'tryon' && s.log?.starts === 1 && s.log.finished === 1, 'T starts try-on');
    const opts = await page.evaluate(() => {
      const o = window.__tryon.opts;
      return {
        keys: Object.keys(o).sort(),
        onExit: typeof o.onExit,
        viaGet: o.params.get('source'),
        viaProp: o.params.source,
        isUSP: o.params instanceof URLSearchParams,
        debug: o.params.get('debug'),
        container: window.__tryon.container.id,
      };
    });
    check(opts.onExit === 'function' && opts.container === 'tryon-root', 'start(containerEl, {onExit, ...})');
    check(opts.viaGet === 'clip:walk_across' && opts.viaProp === 'clip:walk_across' && opts.debug === '1' && opts.isUSP, 'location.search params reach opts.params', JSON.stringify(opts.keys));

    await page.keyboard.press('t');
    await sleep(100);
    s = await state(page);
    check(s.log.starts === 1, 'T does nothing while try-on is running');

    await page.keyboard.press('Escape');
    await sleep(60);
    s = await state(page);
    check(s.mode === 'mirror' && s.log.stops >= 1, 'Esc returns to mirror and calls stop()');
    await sleep(450);
    s = await state(page);
    check(s.layerHidden && s.rootKids === 0, 'layer hidden and leftover DOM removed after the fade');
    const clock = await page.evaluate(() => document.getElementById('clock-time').textContent);
    check(/^\d{1,2}:\d{2}$/.test(clock), 'mirror is alive again after return', clock);

    await page.keyboard.press('T');
    await sleep(200);
    s = await state(page);
    check(s.mode === 'tryon' && s.log.starts === 2, 'can enter again (capital T too); module start() called a second time');
    await page.keyboard.press('Escape');
    await sleep(450);
    await page.close();
  }

  // ---------- Control, Ctrl+T ignored ----------
  {
    const page = await fresh(browser);
    await page.keyboard.down('Control');
    await page.keyboard.press('t');
    await page.keyboard.up('Control');
    await sleep(100);
    check((await state(page)).mode === 'mirror', 'Ctrl+T does not start try-on');
    await page.click('#try-on');
    await sleep(200);
    const s = await state(page);
    check(s.mode === 'tryon' && s.log?.finished === 1, 'clicking Try On starts try-on');
    await page.evaluate(() => window.__tryon.opts.onExit());
    await sleep(60);
    const after = await state(page);
    check(after.mode === 'mirror' && after.log.stops === 1, 'module calling onExit() returns to mirror; stop() called exactly once');
    await page.evaluate(() => window.__tryon.opts.onExit());
    await sleep(60);
    const again = await state(page);
    check(again.mode === 'mirror' && again.log.stops === 1, 'a stale onExit() after leaving is harmless');
    await page.close();
  }

  // ---------- ?mode=tryon ----------
  {
    const page = await fresh(browser, { query: '?mode=tryon&source=clip:arms' });
    await sleep(150);
    let s = await state(page);
    check(s.mode === 'tryon' && s.log?.finished === 1, '?mode=tryon opens try-on at start');
    const visibleMirror = await page.evaluate(() => getComputedStyle(document.getElementById('mirror')).visibility);
    await sleep(400);
    const visibleMirrorLater = await page.evaluate(() => getComputedStyle(document.getElementById('mirror')).visibility);
    check(visibleMirrorLater === 'hidden', 'mirror page is hidden behind try-on', `${visibleMirror} -> ${visibleMirrorLater}`);
    await page.keyboard.press('Escape');
    await sleep(100);
    s = await state(page);
    const left = new URLSearchParams(s.url);
    check(s.mode === 'mirror' && !left.has('mode') && left.get('source') === 'clip:arms', 'leaving drops mode=tryon from the URL so a reload cannot reopen the camera, other params stay', s.url);
    await page.close();
  }

  // ---------- Module missing ----------
  {
    const page = await fresh(browser, { module: null });
    await page.keyboard.press('t');
    await page.waitForFunction(() => document.getElementById('tryon').dataset.error);
    await sleep(500);
    let s = await state(page);
    check(s.mode === 'tryon' && !s.statusHidden && s.error, 'missing module shows a message instead of throwing', s.title);
    await page.screenshot({ path: path.join(outDir, 'mirror_tryon_unavailable.png') });
    check(page.__errors.length === 0, 'no uncaught page errors when the module is missing', page.__errors.join('; '));
    await page.keyboard.press('Escape');
    await sleep(450);
    s = await state(page);
    check(s.mode === 'mirror' && s.layerHidden, 'Esc leaves the error state');
    await page.click('#try-on');
    await page.waitForFunction(() => document.getElementById('tryon').dataset.error);
    await page.click('#tryon-back');
    await sleep(450);
    s = await state(page);
    check(s.mode === 'mirror' && s.layerHidden, 'Back button leaves the error state');
    await page.close();
  }

  // ---------- Module appears after a failed attempt (a deploy finishing, say) ----------
  {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 720 });
    let available = false;
    await page.setRequestInterception(true);
    page.on('request', req => {
      if (req.url().includes('/js/tryon/tryon.js')) {
        if (available) req.respond({ status: 200, contentType: 'text/javascript', body: FAKE_MODULE });
        else req.respond({ status: 404, body: 'nope' });
      } else req.continue();
    });
    await page.goto(`${BASE}/`, { waitUntil: 'networkidle0' });
    await page.keyboard.press('t');
    await page.waitForFunction(() => document.getElementById('tryon').dataset.error);
    await page.keyboard.press('Escape');
    await sleep(100);
    available = true;
    await page.keyboard.press('t');
    await sleep(300);
    const s = await state(page);
    check(s.mode === 'tryon' && !s.error && s.log?.finished === 1, 'a retry works once the module exists, without a page reload');
    await page.close();
  }

  // ---------- start() throws ----------
  {
    const page = await fresh(browser, { query: '?fake=throw' });
    await page.keyboard.press('t');
    await page.waitForFunction(() => document.getElementById('tryon').dataset.error);
    await sleep(450);
    const s = await state(page);
    check(s.error && s.log.stops === 1 && s.mode === 'tryon', 'start() rejecting shows a message and still calls stop()', s.title);
    await page.screenshot({ path: path.join(outDir, 'mirror_tryon_failed.png') });
    await page.close();
  }

  // ---------- Esc races ----------
  {
    const page = await fresh(browser, { module: 'late' });
    await page.keyboard.press('t');
    await sleep(100);
    await page.keyboard.press('Escape');
    await sleep(900);
    const s = await state(page);
    check(s.mode === 'mirror' && s.log === null || (s.log && s.log.starts === 0), 'Esc while the module is still downloading: start() never runs');
    await page.close();
  }
  {
    const page = await fresh(browser, { query: '?fake=slow' });
    await page.keyboard.press('t');
    await sleep(500);
    let s = await state(page);
    check(s.log?.starts === 1 && s.log.finished === 0, 'slow start() in progress');
    const loadingUi = await page.evaluate(() => {
      const shown = id => getComputedStyle(document.getElementById(id)).display !== 'none';
      return { spinner: shown('tryon-spinner'), back: shown('tryon-back'), status: shown('tryon-status') };
    });
    check(loadingUi.status && loadingUi.spinner && !loadingUi.back, 'loading shows only the spinner, no Back button yet', JSON.stringify(loadingUi));
    await page.screenshot({ path: path.join(outDir, 'mirror_tryon_loading.png') });
    await page.keyboard.press('Escape');
    await sleep(100);
    s = await state(page);
    check(s.mode === 'mirror' && s.log.stops === 1, 'Esc during start() calls stop() immediately');
    await sleep(1000);
    s = await state(page);
    check(s.log.finished === 1 && s.log.stops === 2 && s.mode === 'mirror', 'and stop() again once start() settles, so nothing is left running');
    await page.close();
  }

  // ---------- T, Esc, T faster than start() can finish: the first session's late stop() must not kill the second ----------
  {
    const page = await fresh(browser, { query: '?fake=slow' });
    await page.keyboard.press('t');
    await sleep(100);
    await page.keyboard.press('Escape');
    await sleep(80);
    await page.keyboard.press('t');
    await sleep(350);
    let s = await state(page);
    check(s.mode === 'tryon' && s.log.starts === 1, 'second start() waits for the first to settle', JSON.stringify(s.log));
    await sleep(1500);
    s = await state(page);
    check(s.mode === 'tryon' && s.log.starts === 2 && s.log.finished === 2 && s.log.stops === 2 && s.rootKids >= 1 && s.statusHidden, 'second session runs and stays running', JSON.stringify(s.log));
    await page.keyboard.press('Escape');
    await sleep(100);
    s = await state(page);
    check(s.mode === 'mirror' && s.log.stops === 3, 'and leaves cleanly', JSON.stringify(s.log));
    await page.close();
  }

  // ---------- start() that never finishes must not trap a touch user ----------
  {
    const hang = FAKE_MODULE.replace("if (how === 'slow') await wait(800);", 'await new Promise(() => {});');
    const page = await fresh(browser, { module: hang });
    await page.keyboard.press('t');
    await sleep(1000);
    const backShown = () => page.evaluate(() => getComputedStyle(document.getElementById('tryon-back')).display !== 'none');
    const early = await backShown();
    await sleep(6000);
    const late = await backShown();
    check(!early && late, 'a hanging start() offers Back after a few seconds', `${early} -> ${late}`);
    await page.click('#tryon-back');
    await sleep(450);
    const s = await state(page);
    check(s.mode === 'mirror' && s.layerHidden && s.log.stops === 1, 'and Back gets out, calling stop()');
    await page.close();
  }

  // ---------- Timers really stop while try-on runs ----------
  {
    const page = await fresh(browser, { query: '?factSec=1' });
    await sleep(300);
    const before = await page.evaluate(() => document.querySelector('.fact__slide.is-on .fact__text').textContent);
    await sleep(1300);
    const rotated = await page.evaluate(() => document.querySelector('.fact__slide.is-on .fact__text').textContent);
    check(before !== rotated, 'facts rotate at ?factSec=1');
    await page.keyboard.press('t');
    await sleep(200);
    const paused = await page.evaluate(() => document.querySelector('.fact__slide.is-on .fact__text').textContent);
    await sleep(2300);
    const stillPaused = await page.evaluate(() => document.querySelector('.fact__slide.is-on .fact__text').textContent);
    check(paused === stillPaused, 'fact rotation is stopped while try-on runs');
    await page.keyboard.press('Escape');
    await sleep(1400);
    const resumed = await page.evaluate(() => document.querySelector('.fact__slide.is-on .fact__text').textContent);
    check(resumed !== stillPaused, 'and resumes after return');
    await page.close();
  }

  // ---------- Crossfade keeps layout still ----------
  {
    const page = await fresh(browser, { w: 1024, h: 768 });
    await sleep(1800);
    const rect = () => page.evaluate(() => {
      const r = document.getElementById('try-on').getBoundingClientRect();
      const f = document.querySelector('.fact__slide.is-on').getBoundingClientRect();
      return { pill: [r.left, r.top], factBottom: f.bottom };
    });
    const a = await rect();
    const ops = [];
    await page.evaluate(() => window.__mirrorApp.mirror.facts.next());
    for (let i = 0; i < 6; i++) {
      await sleep(250);
      ops.push(await page.evaluate(() => [...document.querySelectorAll('.fact__slide')].map(s => +getComputedStyle(s).opacity.slice(0, 4))));
      if (i === 1) await page.screenshot({ path: path.join(outDir, 'mirror_crossfade_midpoint.png') });
    }
    const b = await rect();
    check(JSON.stringify(a) === JSON.stringify(b), 'crossfade moves nothing');
    const sums = ops.map(o => o[0] + o[1]);
    check(sums.some(s => s < 1.05) && ops.at(-1).includes(1), 'old fact fades, new fact arrives', JSON.stringify(ops));
    await page.close();
  }

  // ---------- Weather states from real responses ----------
  {
    const page = await browser.newPage();
    await page.setViewport({ width: 1024, height: 768 });
    let body = { ok: false, reason: 'offline' };
    await page.setRequestInterception(true);
    page.on('request', req => {
      if (req.url().endsWith('/api/weather')) req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      else req.continue();
    });
    await page.goto(`${BASE}/`, { waitUntil: 'networkidle0' });
    await sleep(100);
    const wx = () => page.evaluate(() => ({ state: document.getElementById('wx').dataset.state, empty: document.getElementById('wx-empty').textContent, temp: document.getElementById('wx-temp').textContent, place: document.getElementById('wx-place').textContent }));
    let s = await wx();
    check(s.state === 'empty' && s.empty === 'Weather offline' && !/\d/.test(s.empty), 'offline: quiet empty state, no numbers', s.empty);
    await page.close();

    const page2 = await browser.newPage();
    await page2.setViewport({ width: 1024, height: 768 });
    await page2.setRequestInterception(true);
    const stale = { ok: true, stale: true, ageMin: 95, location: 'Portland, OR', units: 'F', current: { temp: 51, code: 0, text: 'Clear', high: 74, low: 44, isDay: false }, daily: [] };
    page2.on('request', req => {
      if (req.url().endsWith('/api/weather')) req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(stale) });
      else req.continue();
    });
    await page2.goto(`${BASE}/`, { waitUntil: 'networkidle0' });
    await sleep(200);
    const w2 = await page2.evaluate(() => ({ place: document.getElementById('wx-place').textContent, moon: document.getElementById('wx-icon').innerHTML.includes('A8.6'), daysHidden: document.getElementById('wx-days').hidden }));
    check(w2.place === 'Updated 2 h ago', 'stale data says how old it is', w2.place);
    check(w2.moon, 'clear at night draws the moon, not the sun');
    check(w2.daysHidden, 'no forecast rows: the empty list is hidden');
    await page2.close();
  }

  // ---------- The clock follows the location's time zone, not the OS ----------
  {
    const expectIn = zone => new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', minute: '2-digit', hourCycle: 'h12' }).format(new Date()).replace(/\s?[AP]M/i, '');
    const zoneMock = (page, body, delay = 0) => page.setRequestInterception(true).then(() => page.on('request', req => {
      if (req.url().endsWith('/api/weather')) setTimeout(() => req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }), delay);
      else req.continue();
    }));
    const clockText = page => page.evaluate(() => document.getElementById('clock-time').textContent);

    const page = await browser.newPage();
    await page.setViewport({ width: 1024, height: 768 });
    await zoneMock(page, { ok: false, reason: 'offline', timezone: 'Asia/Tokyo' });
    await page.goto(`${BASE}/`, { waitUntil: 'networkidle0' });
    await sleep(200);
    let shown = await clockText(page);
    check(shown === expectIn('Asia/Tokyo'), 'time zone from the server sets the clock, even with no weather', `${shown}, OS says ${expectIn(Intl.DateTimeFormat().resolvedOptions().timeZone)}`);
    const stored = await page.evaluate(() => localStorage.getItem('mirror.timeZone'));
    check(stored === 'Asia/Tokyo', 'and is remembered for the next boot');
    await page.close();

    // Same browser profile, weather is slow now: the remembered zone must be on screen from the first frame.
    const page2 = await browser.newPage();
    await page2.setViewport({ width: 1024, height: 768 });
    await zoneMock(page2, { ok: false, reason: 'offline' }, 3000);
    await page2.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
    await sleep(250);
    shown = await clockText(page2);
    check(shown === expectIn('Asia/Tokyo'), 'next boot shows the remembered zone before any weather arrives', shown);
    await page2.evaluate(() => localStorage.removeItem('mirror.timeZone'));
    await page2.close();

    const page3 = await browser.newPage();
    await page3.setViewport({ width: 1024, height: 768 });
    await zoneMock(page3, { ok: false, reason: 'offline', timezone: 'Mars/Olympus_Mons' });
    await page3.goto(`${BASE}/`, { waitUntil: 'networkidle0' });
    await sleep(200);
    shown = await clockText(page3);
    check(shown === expectIn(Intl.DateTimeFormat().resolvedOptions().timeZone), 'a nonsense zone is ignored', shown);
    await page3.evaluate(() => localStorage.removeItem('mirror.timeZone'));
    await page3.close();

    const page4 = await browser.newPage();
    await page4.setViewport({ width: 1024, height: 768 });
    await zoneMock(page4, { ok: false, reason: 'offline', timezone: 'Asia/Tokyo' });
    await page4.goto(`${BASE}/?tz=system`, { waitUntil: 'networkidle0' });
    await sleep(200);
    shown = await clockText(page4);
    check(shown === expectIn(Intl.DateTimeFormat().resolvedOptions().timeZone), '?tz=system trusts the OS', shown);
    await page4.goto(`${BASE}/?tz=Europe/Paris`, { waitUntil: 'networkidle0' });
    await sleep(200);
    shown = await clockText(page4);
    check(shown === expectIn('Europe/Paris'), '?tz=Europe/Paris pins the zone', shown);
    await page4.goto(`${BASE}/?clock=24&tz=UTC`, { waitUntil: 'networkidle0' });
    await sleep(200);
    const twentyFour = await page4.evaluate(() => [document.getElementById('clock-time').textContent, document.getElementById('clock-suffix').textContent]);
    check(/^\d\d:\d\d$/.test(twentyFour[0]) && twentyFour[1] === '', '?clock=24 shows 24 hour time with no AM/PM', twentyFour[0]);
    await page4.evaluate(() => localStorage.clear());
    await page4.close();
  }

  const failed = results.filter(r => !r.ok);
  console.log(`\n${results.length - failed.length} of ${results.length} checks passed`);
  process.exitCode = failed.length ? 1 : 0;
} finally {
  await browser.close();
  server.kill();
}
