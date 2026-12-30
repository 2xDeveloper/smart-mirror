// App shell: two modes, "mirror" and "tryon".
//
// Try-on is loaded on demand and is a separate module with this contract:
//
//   /js/tryon/tryon.js
//     export async function start(containerEl, { onExit, params })
//       containerEl  an empty full-screen element the module owns until stop()
//       onExit()     the module calls this when the user asks to leave; the shell then calls stop()
//       params       URLSearchParams of location.search; also readable as plain properties (params.source)
//     export function stop()
//       must release the camera and be safe to call more than once, including while start() is still running
//
// The camera is only ever touched inside that module, so mirror mode cannot open it.

import { createMirror } from './mirror/mirror.js';

const TRYON_MODULE = '/js/tryon/tryon.js';
const MODE_FADE_MS = 320; // --duration-mode in tokens.css
const SPINNER_DELAY_MS = 350;
const BACK_OFFER_DELAY_MS = 6000; // a touch user with no keyboard needs a way out if starting ever hangs
const ERROR_AUTO_RETURN_MS = 12000;
const CURSOR_IDLE_MS = 3000;

const html = document.documentElement;
const $ = id => document.getElementById(id);
const layer = $('tryon');
const root = $('tryon-root');
const statusBox = $('tryon-status');
const statusTitle = $('tryon-title');
const statusDetail = $('tryon-detail');
const spinner = $('tryon-spinner');
const backButton = $('tryon-back');

const initialParams = new URLSearchParams(location.search);
const mirror = createMirror({ params: initialParams });

let mode = 'mirror';
let session = 0;        // bumped on every enter and exit; async work from an older session must do nothing
let activeModule = null;
let importFailed = false;
let settling = Promise.resolve(); // the running start(), never rejects
let statusTimer = 0;
let fadeTimer = 0;

function tryOnParams() {
  const params = new URLSearchParams(location.search);
  for (const [key, value] of params) if (!(key in params)) params[key] = value;
  return params;
}

function safeStop(mod) {
  try {
    mod?.stop?.();
  } catch (err) {
    console.error('[app] try-on stop() failed:', err);
  }
}

function showStatus({ title = '', detail = '', spin = false, back = false }) {
  statusTitle.textContent = title;
  statusDetail.textContent = detail;
  spinner.toggleAttribute('hidden', !spin);
  backButton.hidden = !back;
  statusBox.hidden = false;
}

function hideStatus() {
  clearTimeout(statusTimer);
  statusBox.hidden = true;
}

function failTryOn(title, detail, err) {
  console.error(`[app] ${title}:`, err);
  layer.dataset.error = title;
  showStatus({ title, detail, back: true });
  clearTimeout(statusTimer);
  statusTimer = setTimeout(exitTryOn, ERROR_AUTO_RETURN_MS); // a hands-free mirror must never stay stuck on a message
}

async function enterTryOn() {
  if (mode !== 'mirror') return;
  const mine = ++session;
  mode = 'tryon';

  mirror.pause();
  clearTimeout(fadeTimer);
  delete layer.dataset.error;
  root.replaceChildren(); // in case the last session is still inside its fade-out
  layer.hidden = false;
  layer.getBoundingClientRect(); // commit opacity 0 so the fade below runs
  html.dataset.mode = 'tryon';

  hideStatus();
  statusTimer = setTimeout(() => {
    showStatus({ spin: true });
    statusTimer = setTimeout(() => showStatus({ spin: true, back: true }), BACK_OFFER_DELAY_MS);
  }, SPINNER_DELAY_MS);

  let mod;
  try {
    // A failed import stays cached for the life of the page, so a retry needs a different URL.
    mod = await import(importFailed ? `${TRYON_MODULE}?retry=${Date.now()}` : TRYON_MODULE);
    importFailed = false;
    if (typeof mod.start !== 'function') throw new Error('try-on module does not export start()');
  } catch (err) {
    importFailed = true;
    if (mine === session) failTryOn('Try On isn’t available', 'The try-on module could not be loaded.', err);
    return;
  }
  await settling; // a quick Esc then T: the old start() must finish, and get its late stop(), before this session begins
  if (mine !== session) return; // left before it finished loading

  activeModule = mod;
  let startError = null;
  const run = (async () => {
    try {
      await mod.start(root, {
        onExit: () => { if (mine === session) exitTryOn(); },
        params: tryOnParams(),
      });
    } catch (err) {
      startError = err;
    }
    if (mine !== session) safeStop(mod); // left while it was starting
  })();
  settling = run;
  await run;
  if (mine !== session) return;

  if (startError) {
    safeStop(mod);
    activeModule = null;
    root.replaceChildren();
    failTryOn('Try On couldn’t start', 'Please try again in a moment.', startError);
    return;
  }
  hideStatus();
}

function exitTryOn() {
  if (mode !== 'tryon') return;
  session++;
  mode = 'mirror';

  hideStatus();
  safeStop(activeModule);
  activeModule = null;

  // So a reload lands on the mirror: the camera must only come on when someone asks for it.
  const url = new URL(location.href);
  if (url.searchParams.has('mode')) {
    url.searchParams.delete('mode');
    history.replaceState(null, '', url);
  }

  mirror.resume();
  html.dataset.mode = 'mirror';
  clearTimeout(fadeTimer);
  fadeTimer = setTimeout(() => {
    if (mode !== 'mirror') return;
    layer.hidden = true;
    root.replaceChildren(); // whatever the module left behind, including any GL canvas
  }, MODE_FADE_MS);
}

// ---------- Input ----------

document.addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    exitTryOn();
    return;
  }
  if (mode !== 'mirror' || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === 't' || e.key === 'T') enterTryOn();
});

$('try-on').addEventListener('click', e => {
  e.currentTarget.blur();
  enterTryOn();
});
backButton.addEventListener('click', exitTryOn);

// Leaving the page also has to let go of the camera right away.
addEventListener('pagehide', () => safeStop(activeModule));

// ---------- Pointer: hidden until the mouse actually moves ----------

let cursorTimer = 0;
html.dataset.cursor = 'hidden';
addEventListener('pointermove', e => {
  if (e.pointerType !== 'mouse') return;
  if (html.dataset.cursor) delete html.dataset.cursor;
  clearTimeout(cursorTimer);
  cursorTimer = setTimeout(() => { html.dataset.cursor = 'hidden'; }, CURSOR_IDLE_MS);
}, { passive: true });

// ---------- Boot ----------

function markReady() {
  html.dataset.ready = '';
}
// Fade in once the type is loaded and the right time zone is known, but never keep the mirror dark for long.
Promise.race([
  Promise.all([document.fonts.ready, mirror.timeKnown]),
  new Promise(resolve => setTimeout(resolve, 1500)),
]).then(markReady);

if (initialParams.get('mode') === 'tryon') enterTryOn();
else mirror.resume();

// Handle for automated tests. Nothing in the product uses it.
window.__mirrorApp = {
  get mode() { return mode; },
  enterTryOn,
  exitTryOn,
  mirror,
};
