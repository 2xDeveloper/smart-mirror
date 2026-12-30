// Behaviour checks for the try-on UI against a mocked controller, in headless Chrome: keyboard, mouse click, touch,
// hands-free dwell (and the ways it must NOT fire), auto-hide, dev overlay, hint, layout at each size, DOM quiet per frame,
// clean destroy, and the mirror clock's time zone from /api/status.
//   node tools/tryon_ui_test.mjs
// Exit code 0 only if every check passed. Starts and stops its own dev server (port 8092) and browser.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openBrowser } from './browser.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.UI_PORT || 8092);
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));

const results = [];
function check(ok, name, detail = '') {
  results.push({ ok, name });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  [${detail}]` : ''}`);
}

const server = spawn(process.execPath, [path.join(root, 'tools', 'dev_server.mjs'), String(PORT)], { stdio: 'ignore' });
await sleep(400);
const { browser, page, consoleLines } = await openBrowser({ width: 1024, height: 768 });

const open = async (w = 1024, h = 768, query = '') => {
  await page.setViewport({ width: w, height: h, deviceScaleFactor: 1 });
  await page.goto(`${BASE}/tryon-ui-test.html${query}`, { waitUntil: 'networkidle0' });
  await page.waitForFunction(() => window.__test?.ready);
  await page.evaluate(() => document.fonts.ready);
  await sleep(200);
};
const state = fn => page.evaluate(fn);
const calls = () => page.evaluate(() => window.__test.state.calls.map(c => JSON.stringify(c)));
const clearCalls = () => page.evaluate(() => { window.__test.state.calls.length = 0; });
const outfit = () => page.evaluate(() => window.__test.state.outfit);
const panelState = () => page.evaluate(() => document.querySelector('.tu').dataset.panel);
const pressedCards = () => page.evaluate(() => [...document.querySelectorAll('.tu-list.is-active .tu-card[aria-pressed="true"]')].map(c => c.dataset.id));
const activeTab = () => page.evaluate(() => document.querySelector('.tu-tab[aria-selected="true"]').textContent);
const centerOf = sel => page.evaluate(s => {
  const r = document.querySelector(s).getBoundingClientRect();
  return { x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2, nx: (r.left + r.right) / 2 / innerWidth, ny: (r.top + r.bottom) / 2 / innerHeight };
}, sel);
const setHand = (side, pos, conf = 0.95) => page.evaluate((s, p, c) => {
  window.__test.state.hands[s] = p ? { x: p.nx, y: p.ny, conf: c } : null;
}, side, pos, conf);
const noHands = () => page.evaluate(() => { window.__test.state.hands = { left: null, right: null }; });

try {
  // ---------- Keyboard ----------
  await open();
  check(JSON.stringify(await pressedCards()) === '["white_tee"]', 'starting outfit from getOutfit() is shown selected');
  await page.keyboard.press('ArrowRight');
  check((await outfit()).top === 'black_tee', 'Right moves to the next top');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  check((await outfit()).top === null, 'Left wraps to Clear (no garment)', JSON.stringify((await outfit()).top));
  check(JSON.stringify(await pressedCards()) === '[""]', 'and Clear shows selected');
  await page.keyboard.press('ArrowDown');
  check(await activeTab() === 'Bottoms', 'Down moves to Bottoms');
  await page.keyboard.press('ArrowRight');
  check((await outfit()).bottom === 'black_jeans', 'Right changes the bottom, not the top');
  await page.keyboard.press('ArrowDown');
  check(await activeTab() === 'Shoes', 'Down moves to Shoes');
  await clearCalls();
  await page.keyboard.press('ArrowRight');
  check((await calls()).length === 0, 'an empty category ignores Left and Right');
  check(await page.evaluate(() => document.querySelector('.tu-list.is-active .tu-empty')?.textContent) === 'Coming soon', 'empty Shoes says Coming soon');
  check(await page.evaluate(() => document.querySelectorAll('.tu-list.is-active .tu-card').length) === 0, 'and offers no cards');
  await page.keyboard.press('ArrowDown');
  check(await activeTab() === 'Tops', 'Down wraps back to Tops');
  await page.keyboard.press('ArrowUp');
  check(await activeTab() === 'Shoes', 'Up wraps to Shoes');
  await page.keyboard.press('ArrowDown');

  const fits = [];
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press('f');
    fits.push((await outfit()).fit);
  }
  check(fits.join() === 'relaxed,oversized,slim,regular', 'F cycles the fit', fits.join());

  await page.keyboard.press('h');
  check(await panelState() === 'off', 'H hides the panel');
  await sleep(450);
  check(await page.evaluate(() => {
    const p = document.querySelector('.tu-panel');
    return getComputedStyle(p).visibility === 'hidden' && p.getBoundingClientRect().left >= innerWidth;
  }), 'hidden means off screen and not painted');
  check(await page.evaluate(() => getComputedStyle(document.querySelector('.tu-handle')).visibility) === 'hidden', 'H leaves nothing on screen, not even the handle');
  await page.keyboard.press('h');
  check(await panelState() === 'open', 'H brings it back');

  await page.keyboard.press('d');
  await sleep(350);
  check(await page.evaluate(() => {
    const d = document.querySelector('.tu-dev');
    return d && !d.hidden && d.getBoundingClientRect().width > 0;
  }), 'D shows the dev overlay');
  const devText = await page.evaluate(() => document.querySelector('.tu-dev').innerText);
  for (const want of ['30.0', '21.4 ms', '29.8 fps', '23.5 fps', '42.1 ms', '61 ms', '12,840', '9', '1.00']) {
    check(devText.includes(want), `dev overlay shows ${want}`);
  }
  const sourceButtons = await page.evaluate(() => [...document.querySelectorAll('.tu-source[data-source]')].map(b => b.dataset.source));
  check(JSON.stringify(sourceButtons) === JSON.stringify(await state(() => window.__test.sources)), 'source list has the camera plus every clip', `${sourceButtons.length} sources`);
  await page.click('.tu-source[data-source="clip:arms"]');
  check(await state(() => window.__test.state.source) === 'clip:arms', 'clicking a source calls setSource');
  await sleep(50);
  check(await page.evaluate(() => document.querySelector('.tu-source[aria-pressed="true"]').dataset.source) === 'clip:arms', 'and it shows as the current one');
  await page.click('.tu-source[data-source="camera"]');
  check(await state(() => window.__test.state.source) === 'camera', 'and back to the camera');
  await page.keyboard.press('d');
  check(await page.evaluate(() => document.querySelector('.tu-dev').hidden), 'D hides it again');

  await page.keyboard.press('Backspace');
  check(await state(() => window.__test.state.exits) === 1, 'Backspace exits');
  await page.keyboard.press('Escape');
  check(await state(() => window.__test.state.exits) === 2, 'Esc exits');
  await clearCalls();
  await page.keyboard.down('Control');
  await page.keyboard.press('f');
  await page.keyboard.up('Control');
  check((await calls()).length === 0, 'Ctrl+F is left to the browser');

  // ---------- Mouse ----------
  await open();
  let p = await centerOf('.tu-card[data-id="grey_tee"]');
  await page.mouse.click(p.x, p.y);
  check((await outfit()).top === 'grey_tee', 'clicking a card selects it');
  check(JSON.stringify(await pressedCards()) === '["grey_tee"]', 'and moves the selected state');
  check(await page.evaluate(() => document.activeElement === document.body), 'a mouse click leaves no focus behind');
  p = await centerOf('.tu-tab[data-cat="bottom"]');
  await page.mouse.click(p.x, p.y);
  check(await activeTab() === 'Bottoms', 'clicking a tab changes category');
  p = await centerOf('.tu-list.is-active .tu-card--clear');
  await page.mouse.click(p.x, p.y);
  check((await outfit()).bottom === null, 'Clear per category removes that garment only', JSON.stringify(await outfit()));
  p = await centerOf('.tu-seg[data-fit="oversized"]');
  await page.mouse.click(p.x, p.y);
  check((await outfit()).fit === 'oversized', 'clicking a fit sets it');
  p = await centerOf('.tu-back');
  await page.mouse.click(p.x, p.y);
  check(await state(() => window.__test.state.exits) === 1, 'Back to mirror exits');

  // ---------- Touch ----------
  await open();
  await page.setViewport({ width: 1024, height: 768, hasTouch: true });
  await sleep(150);
  p = await centerOf('.tu-card[data-id="black_tee"]');
  await page.touchscreen.tap(p.x, p.y);
  await sleep(100);
  check((await outfit()).top === 'black_tee', 'tapping a card selects it');

  // ---------- Dwell: fires when it should ----------
  await open();
  await sleep(700); // past the arming time of the first panel, if any
  await clearCalls();
  p = await centerOf('.tu-card[data-id="breton_tee"]');
  await setHand('right', p);
  await sleep(700);
  check((await calls()).length === 0, 'dwell has not fired at 0.7 s');
  check(await page.evaluate(() => document.querySelector('.tu-hand').classList.contains('is-dwell')), 'the progress ring is showing');
  const offset = await page.evaluate(() => parseFloat(getComputedStyle(document.querySelector('.tu-hand__progress')).strokeDashoffset));
  check(offset > 0.2 && offset < 0.8, 'and is part way round', offset.toFixed(2));
  const dot = await page.evaluate(() => document.querySelector('.tu-hand').style.transform);
  check(dot.includes(`${p.x.toFixed(0)}`.slice(0, 3)), 'hand dot sits at the hand position', dot);
  await sleep(800);
  check((await outfit()).top === 'breton_tee', 'dwell selects the card after about 1.2 s', (await calls()).join());
  check((await calls()).length === 1, 'exactly one selection');
  await sleep(1600);
  check((await calls()).length === 1, 'staying on the selected card does not fire again');
  await noHands();

  // Timing, measured: how long from hand arrival to selection.
  await sleep(200);
  await clearCalls();
  p = await centerOf('.tu-card[data-id="graphic_tee"]');
  const t0 = Date.now();
  await setHand('left', p);
  await page.waitForFunction(() => window.__test.state.outfit.top === 'graphic_tee', { timeout: 4000 });
  const firedAfter = Date.now() - t0;
  check(firedAfter > 1050 && firedAfter < 1500, 'dwell time measured', `${firedAfter} ms`);

  // Cooldown: hopping straight to another card must not fire inside the cooldown, and must still fire after it.
  p = await centerOf('.tu-card[data-id="white_tee"]');
  await setHand('left', p);
  await sleep(1400);
  check((await outfit()).top !== 'white_tee', 'cooldown holds off the next selection', (await outfit()).top);
  await sleep(1100);
  check((await outfit()).top === 'white_tee', 'and it fires once the cooldown has passed');
  await noHands();

  // A tab and a fit button work the same way. Back takes longer.
  await sleep(1100);
  p = await centerOf('.tu-tab[data-cat="bottom"]');
  await setHand('right', p);
  await sleep(1500);
  check(await activeTab() === 'Bottoms', 'dwell works on a category tab');
  await noHands();
  await sleep(1100);
  p = await centerOf('.tu-seg[data-fit="slim"]');
  await setHand('right', p);
  await sleep(1500);
  check((await outfit()).fit === 'slim', 'dwell works on a fit button');
  await noHands();
  await sleep(1100);
  p = await centerOf('.tu-back');
  await setHand('right', p);
  await sleep(1400);
  check(await state(() => window.__test.state.exits) === 0, 'Back does not fire at the normal dwell time');
  // Back and Clear are a two-stage hold (ui.js DWELL_DANGER_MS, then CONFIRM_MS on the changed control), so that a hand
  // passing by can never clear the outfit or leave try-on.
  await sleep(700);
  check(await state(() => window.__test.state.exits) === 0, 'Back has not fired after the first hold (it asks for a second)');
  await sleep(1300);
  check(await state(() => window.__test.state.exits) === 1, 'Back fires after the confirm hold');
  await noHands();

  // ---------- Dwell: must not fire ----------
  await open();
  await sleep(700);
  await clearCalls();
  p = await centerOf('.tu-card[data-id="breton_tee"]');
  await setHand('right', p, 0.3);
  await sleep(1600);
  check((await calls()).length === 0, 'a low confidence wrist does nothing');
  check(!(await page.evaluate(() => document.querySelector('.tu-hand').classList.contains('is-on'))), 'and draws no dot');
  await noHands();

  await page.evaluate(() => { window.__test.state.hands.right = { x: 0.4, y: 0.5, conf: 0.99 }; });
  await sleep(1600);
  check((await calls()).length === 0, 'a wrist outside the panel area does nothing');
  check(!(await page.evaluate(() => document.querySelector('.tu-hand').classList.contains('is-on'))), 'and draws no dot over the body');
  await noHands();

  // A hand travelling across the cards: never slow enough.
  const a = await centerOf('.tu-card[data-id="white_tee"]');
  const b = await centerOf('.tu-card[data-id="black_tee"]');
  const moving = await page.evaluateHandle((n1, n2) => {
    let t = 0;
    const timer = setInterval(() => {
      t += 0.05;
      const k = (Math.sin(t * 3) + 1) / 2;
      window.__test.state.hands.right = { x: n1.nx + (n2.nx - n1.nx) * k, y: n1.ny + 0.2 * k, conf: 0.95 };
    }, 33);
    return { stop() { clearInterval(timer); } };
  }, a, b);
  await sleep(2500);
  await moving.evaluate(m => m.stop());
  check((await calls()).length === 0, 'a hand moving through the panel does not fire', (await calls()).join());
  await noHands();

  // Two hands: one in the panel, one away.
  await sleep(100);
  await page.evaluate(() => { window.__test.state.hands.left = { x: 0.2, y: 0.5, conf: 0.99 }; });
  p = await centerOf('.tu-card[data-id="grey_tee"]');
  await setHand('right', p, 0.9);
  await sleep(1500);
  check((await outfit()).top === 'grey_tee', 'with both hands up, the one in the panel is the one used');
  await noHands();

  // A short tracking drop-out does not cancel a dwell, a long one does.
  await sleep(1100);
  await clearCalls();
  p = await centerOf('.tu-card[data-id="white_tee"]');
  await setHand('right', p);
  await sleep(600);
  await setHand('right', null);
  await sleep(120);
  await setHand('right', p);
  await sleep(750);
  check((await outfit()).top === 'white_tee', 'a 120 ms tracking drop-out does not cancel a dwell');
  await noHands();
  await sleep(1100);
  await clearCalls();
  p = await centerOf('.tu-card[data-id="black_tee"]');
  await setHand('right', p);
  await sleep(600);
  await setHand('right', null);
  await sleep(600);
  await setHand('right', p);
  await sleep(600);
  check((await calls()).length === 0, 'losing the hand for 600 ms starts the dwell over');
  await noHands();

  // ---------- Dwell: only for someone who stands still, faces the mirror and holds a hand out to the side ----------
  const GATES = [
    ['walking', { speed: 0.9 }],
    ['turned away from the mirror', { facing: 70 }],
    ['hand in front of the body', { x: p => p.nx }],
    ['hand below the waist', { shoulderY: p => p.ny - 0.3, hipY: p => p.ny }],
    ['nobody in the picture', { person: false }],
  ];
  for (const [name, change] of GATES) {
    await open(1024, 768, '?framing=1');
    await sleep(700);
    await clearCalls();
    p = await centerOf('.tu-card[data-id="black_tee"]');
    const applied = Object.fromEntries(Object.entries(change).map(([k, v]) => [k, typeof v === 'function' ? v(p) : v]));
    await page.evaluate(c => Object.assign(window.__test.state.framing, c), applied);
    await sleep(500);
    await setHand('right', p);
    await sleep(1700);
    check((await calls()).length === 0, `no selection: ${name}`, (await calls()).join());
    await noHands();
  }
  await open(1024, 768, '?framing=1');
  await sleep(700);
  await clearCalls();
  p = await centerOf('.tu-card[data-id="black_tee"]');
  await page.evaluate(n => { window.__test.state.framing.shoulderY = n; }, p.ny + 0.1);
  await setHand('right', p);
  await setHand('left', { nx: 0.2, ny: p.ny });
  await sleep(1700);
  check((await calls()).length === 0, 'no selection: both hands raised above the shoulders', (await calls()).join());
  await setHand('left', null);
  await sleep(2200);
  check((await outfit()).top === 'black_tee', 'and the same hand selects once the other one is down');
  await noHands();

  // ---------- Auto-hide ----------
  await open();
  await page.waitForFunction(() => document.querySelector('.tu').dataset.panel === 'idle', { timeout: 12000 });
  const hiddenAfter = await page.evaluate(() => performance.now() - window.__test.bornAt);
  check(hiddenAfter > 7800 && hiddenAfter < 8600, 'panel auto-hides after about 8 s', `${Math.round(hiddenAfter)} ms after the UI appeared`);
  await sleep(400);
  check(await page.evaluate(() => getComputedStyle(document.querySelector('.tu-handle')).visibility) === 'visible', 'the handle shows where it went');
  await page.keyboard.press('ArrowRight');
  check(await panelState() === 'open', 'a key brings it back');
  await page.keyboard.press('ArrowLeft');

  await page.evaluate(() => document.querySelector('.tu').dataset.panel);
  await page.keyboard.press('h');
  await sleep(100);
  await page.mouse.move(100, 100);
  await page.mouse.move(200, 200);
  check(await panelState() === 'open', 'moving the mouse brings it back');

  await page.keyboard.press('h');
  await sleep(450);
  await page.mouse.click(300, 300);
  check(await panelState() === 'open', 'a click anywhere brings it back');

  await page.keyboard.press('h');
  await sleep(450);
  await clearCalls();
  check(await panelState() === 'off', 'hidden for the hand test');
  p = await page.evaluate(() => {
    const box = document.querySelector('.tu-panel');
    return { nx: (box.offsetLeft + box.offsetWidth / 2) / innerWidth, ny: (box.offsetTop + box.offsetHeight / 2) / innerHeight };
  });
  await setHand('right', p);
  await sleep(450);
  check(await panelState() === 'open', 'a hand entering the panel region brings it back');
  check((await calls()).length === 0, 'without selecting anything on the way in');
  await noHands();

  // A hand resting in the region must not hold the panel open forever or keep waking it.
  await open();
  p = await centerOf('.tu-card[data-id="white_tee"]');
  await setHand('right', p); // over the already selected card, so nothing to fire
  await sleep(9000);
  check(await panelState() === 'open', 'a hand in the region holds the panel open past 8 s');
  await noHands();

  // ---------- Hint ----------
  await open();
  const hintOn = () => page.evaluate(() => document.querySelector('.tu-hint').classList.contains('is-on'));
  check(!(await hintOn()), 'no hint while a person is visible');
  await page.evaluate(() => { window.__test.state.stats.personVisible = false; });
  await sleep(700);
  check(!(await hintOn()), 'a short tracker blink does not flash the hint');
  await sleep(1400);
  check(await hintOn(), 'hint shows when nobody has been seen for a moment');
  // The line goes GUIDE_CLEAR_MS (700) after the person is back, and the UI polls 4 times a second.
  check(await page.evaluate(() => document.querySelector('.tu-hint').textContent) === 'Move into view', 'with the exact wording');
  await page.evaluate(() => { window.__test.state.stats.personVisible = true; });
  await sleep(1100);
  check(!(await hintOn()), 'and goes as soon as a person is back');

  // ---------- Layout at each size ----------
  for (const [w, h] of [[1024, 768], [1920, 1080], [1080, 1920], [1366, 768], [800, 480]]) {
    await open(w, h, '?shoes=1');
    const lay = await page.evaluate(() => {
      const p = document.querySelector('.tu-panel').getBoundingClientRect();
      const inside = [...document.querySelectorAll('.tu-tab, .tu-seg, .tu-back, .tu-list.is-active .tu-card')].every(n => {
        const r = n.getBoundingClientRect();
        return r.left >= p.left - 0.5 && r.right <= p.right + 0.5 && r.top >= p.top - 0.5 && r.bottom <= p.bottom + 0.5;
      });
      const clipped = [...document.querySelectorAll('.tu-tab, .tu-seg, .tu-back span, .tu-name')].filter(n => n.scrollWidth > n.clientWidth + 1).map(n => n.textContent);
      return {
        left: p.left, right: p.right, top: p.top, bottom: p.bottom, inside, clipped,
        widthShare: p.width / innerWidth, offRight: innerWidth - p.right,
        hOverflow: document.documentElement.scrollWidth > innerWidth,
      };
    });
    check(lay.inside && lay.top >= 0 && lay.bottom <= h && lay.right <= w, `${w}x${h}: everything inside the panel, panel on screen`, `panel ${Math.round(lay.left)}..${Math.round(lay.right)} x ${Math.round(lay.top)}..${Math.round(lay.bottom)}`);
    check(lay.widthShare <= 0.28, `${w}x${h}: panel takes no more than 28% of the width`, `${(lay.widthShare * 100).toFixed(1)}%`);
    check(lay.clipped.length === 0, `${w}x${h}: no label clipped`, lay.clipped.join(', '));
    check(!lay.hOverflow, `${w}x${h}: no horizontal scroll`);
  }

  // ---------- The engine's real catalog, with its longer names ----------
  await open(1024, 768, '?catalog=real');
  const realCards = await page.evaluate(() => {
    const p = document.querySelector('.tu-panel').getBoundingClientRect();
    const heights = new Set([...document.querySelectorAll('.tu-list.is-active .tu-card')].map(c => Math.round(c.getBoundingClientRect().height)));
    const cut = [...document.querySelectorAll('.tu-name__text')].filter(n => n.scrollHeight > n.clientHeight + 1 || n.scrollWidth > n.clientWidth + 1).map(n => n.textContent);
    return { count: document.querySelectorAll('.tu-card:not(.tu-card--clear)').length, heights: [...heights], top: p.top, bottom: p.bottom, cut };
  });
  const realCount = (await import(new URL('../web/js/tryon/catalog.js', import.meta.url))).catalog.filter((i) => i.available !== false).length;
  check(realCards.count === realCount, `real catalog: all ${realCount} items get a card`, String(realCards.count));
  check(realCards.heights.length === 1, 'real catalog: cards all the same height', realCards.heights.join());
  check(realCards.cut.length === 0, 'real catalog: no name cut off at 1024x768', realCards.cut.join(', '));
  check(realCards.top >= 0 && realCards.bottom <= 768, 'real catalog: panel fits 1024x768', `${Math.round(realCards.top)}..${Math.round(realCards.bottom)}`);

  // ---------- Overflowing list: hands-free needs a way down ----------
  await open(1024, 768, '?many=1&shoes=1');
  await sleep(100);
  check(await page.evaluate(() => !document.querySelector('.tu-more--down').hidden), 'an overflowing list shows a More control');
  const before = await page.evaluate(() => document.querySelector('.tu-list.is-active').scrollTop);
  p = await centerOf('.tu-more--down');
  await sleep(600);
  await setHand('right', p);
  await sleep(2000);
  const after = await page.evaluate(() => document.querySelector('.tu-list.is-active').scrollTop);
  check(after > before, 'and a hand can scroll with it', `${before} -> ${after}`);
  await noHands();

  // ---------- Quiet: update() touches nothing when nothing changes ----------
  await open();
  await page.keyboard.press('d');
  await sleep(600);
  await page.evaluate(() => {
    window.__mut = 0;
    window.__mo = new MutationObserver(m => { window.__mut += m.length; });
    window.__mo.observe(document.querySelector('.tu'), { subtree: true, childList: true, attributes: true, characterData: true });
    window.__layoutReads = 0;
  });
  await page.evaluate(() => {
    window.__rects = 0;
    const real = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function () { window.__rects++; return real.call(this); };
    window.__restoreRects = () => { Element.prototype.getBoundingClientRect = real; };
  });
  const t1 = await page.evaluate(() => window.__test.timing());
  await sleep(2000);
  const t2 = await page.evaluate(() => window.__test.timing());
  const mutations = await page.evaluate(() => { window.__mo.disconnect(); return window.__mut; });
  const idleRects = await page.evaluate(() => window.__rects);
  check(idleRects === 0, 'no layout reads while idle', `${idleRects} getBoundingClientRect calls`);
  const frames = t2.frames - t1.frames;
  check(mutations === 0, 'no DOM writes at all over 2 s of idle frames with the dev overlay open', `${mutations} mutations in ${frames} frames`);
  const perFrame = (t2.updateTotal - t1.updateTotal) / frames;
  check(perFrame < 0.2, 'update() cost per frame (PC, idle)', `${perFrame.toFixed(4)} ms, ${frames} frames`);
  const reads = await page.evaluate(() => window.__test.state.statsReads);
  check(reads < 40, 'stats are polled, not read every frame', `${reads} reads`);

  // DOM writes during a dwell are limited to the ring and the dot.
  await sleep(100);
  await page.evaluate(() => {
    window.__targets = {};
    window.__mo2 = new MutationObserver(list => {
      for (const m of list) {
        const key = m.target.className?.baseVal ?? m.target.className ?? m.target.nodeName;
        window.__targets[key] = (window.__targets[key] ?? 0) + 1;
      }
    });
    window.__mo2.observe(document.querySelector('.tu'), { subtree: true, childList: true, attributes: true, characterData: true });
  });
  p = await centerOf('.tu-card[data-id="black_tee"]');
  await page.evaluate(() => { window.__rects = 0; }); // the line above is the test's own read
  await setHand('right', p);
  await sleep(800);
  const dwellTargets = await page.evaluate(() => { window.__mo2.disconnect(); return window.__targets; });
  const dwellRects = await page.evaluate(() => { const n = window.__rects; window.__restoreRects(); return n; });
  check(dwellRects === 0, 'no layout reads during a dwell either', `${dwellRects} calls`);
  const handled = Object.keys(dwellTargets).filter(k => !/tu-hand|tu-card/.test(k));
  check(handled.length === 0, 'during a dwell only the hand, ring and target card change', JSON.stringify(dwellTargets));
  await noHands();

  // ---------- Destroy ----------
  await open();
  await page.keyboard.press('d');
  await page.evaluate(() => { window.__test.destroy(); });
  check(await page.evaluate(() => document.querySelector('.tu') === null), 'destroy() removes everything');
  await clearCalls();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Escape');
  check((await calls()).length === 0 && await state(() => window.__test.state.exits) === 0, 'and all its listeners');
  await page.evaluate(() => { window.__test.ui?.destroy(); });
  await page.evaluate(() => { window.__test.recreate(); });
  await sleep(200);
  check(await page.evaluate(() => document.querySelectorAll('.tu').length) === 1, 'a second session can start on the same page');
  check(await page.evaluate(() => document.querySelectorAll('link[href*="tryon.css"]').length) === 1, 'with one stylesheet, not two');

  // ---------- A broken engine must not throw into the render loop ----------
  const survived = await page.evaluate(() => {
    const t = window.__test;
    const realStats = t.controller.getStats;
    const realHands = t.controller.getHands;
    t.controller.getStats = () => { throw new Error('boom'); };
    t.controller.getHands = () => { throw new Error('boom'); };
    let threw = false;
    try { for (let i = 0; i < 5; i++) t.ui.update(300); } catch { threw = true; }
    t.controller.getStats = realStats;
    t.controller.getHands = realHands;
    return !threw;
  });
  check(survived, 'an engine that throws does not break update()');

  // ---------- Inside the real app shell, with a stand-in for tryon.js that follows the contract ----------
  const STUB = `
    import { TryOnUI } from '/js/tryon/ui.js';
    let ui = null, raf = 0, canvas = null;
    export async function start(container, { onExit }) {
      canvas = document.createElement('canvas');
      canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;background:#123';
      container.append(canvas);
      const outfit = { top: 'white_tee', bottom: null, shoes: null, fit: 'regular' };
      ui = new TryOnUI(container, {
        catalog: [
          { id: 'white_tee', name: 'White tee', category: 'top', swatch: '#eee', pattern: 'solid', available: true },
          { id: 'indigo_jeans', name: 'Indigo jeans', category: 'bottom', swatch: '#234', pattern: 'denim', available: true },
        ],
        getOutfit: () => ({ ...outfit }),
        setOutfit: c => Object.assign(outfit, c),
        getStats: () => ({ personVisible: true }),
        getSource: () => 'camera',
        setSource() {},
        listSources: async () => [],
        getHands: () => ({ left: null, right: null }),
        exit: () => onExit(),
      });
      let last = performance.now();
      const loop = now => { ui?.update(now - last); last = now; raf = requestAnimationFrame(loop); };
      raf = requestAnimationFrame(loop);
    }
    export function stop() {
      cancelAnimationFrame(raf);
      ui?.destroy();
      ui = null;
      canvas?.remove();
    }
  `;
  const shell = await browser.newPage();
  await shell.setViewport({ width: 1024, height: 768 });
  const shellErrors = [];
  shell.on('pageerror', e => shellErrors.push(e.message));
  await shell.setRequestInterception(true);
  shell.on('request', req => {
    if (req.url().includes('/js/tryon/tryon.js')) req.respond({ status: 200, contentType: 'text/javascript', body: STUB });
    else req.continue();
  });
  await shell.goto(`${BASE}/`, { waitUntil: 'networkidle0' });
  await shell.keyboard.press('t');
  await shell.waitForSelector('.tu-panel', { timeout: 3000 });
  await sleep(500);
  const inShell = await shell.evaluate(() => {
    const p = document.querySelector('.tu-panel').getBoundingClientRect();
    const r = document.getElementById('tryon-root').getBoundingClientRect();
    const canvas = document.querySelector('#tryon-root canvas');
    const hit = document.elementFromPoint((p.left + p.right) / 2, p.top + 30);
    const center = document.elementFromPoint(r.width / 2, r.height / 2);
    return {
      styled: getComputedStyle(document.querySelector('.tu-panel')).position === 'absolute',
      onRight: p.right <= r.right && p.left > r.width * 0.7,
      panelOnTop: Boolean(hit?.closest('.tu-panel')),
      canvasTakesTheRest: center === canvas,
    };
  });
  check(inShell.styled && inShell.onRight, 'real shell: panel is styled and on the right', JSON.stringify(inShell));
  check(inShell.panelOnTop, 'real shell: panel sits above the canvas');
  check(inShell.canvasTakesTheRest, 'real shell: the UI does not block the canvas outside its controls');
  await shell.keyboard.press('Escape');
  await sleep(450);
  check(await shell.evaluate(() => window.__mirrorApp.mode) === 'mirror' && await shell.evaluate(() => document.querySelector('.tu') === null), 'real shell: Esc returns to the mirror and the UI is gone');
  await shell.keyboard.press('t');
  await shell.waitForSelector('.tu-panel', { timeout: 3000 });
  await sleep(300);
  await shell.keyboard.press('Backspace');
  await sleep(450);
  check(await shell.evaluate(() => window.__mirrorApp.mode) === 'mirror', 'real shell: Backspace returns too');
  await shell.keyboard.press('t');
  await shell.waitForSelector('.tu-back', { timeout: 3000 });
  await sleep(300);
  await shell.click('.tu-back');
  await sleep(450);
  check(await shell.evaluate(() => window.__mirrorApp.mode === 'mirror' && document.querySelector('.tu') === null), 'real shell: Back to mirror returns too');
  check(shellErrors.length === 0, 'real shell: no page errors', shellErrors.join(' | '));
  await shell.close();

  // ---------- The clock ----------
  const clockPage = await browser.newPage();
  await clockPage.setViewport({ width: 1024, height: 768 });
  await clockPage.emulateTimezone('America/New_York');
  let statusBody = { timezone: 'America/Los_Angeles' };
  let statusMode = 'ok';
  let statusHits = 0;
  await clockPage.setRequestInterception(true);
  clockPage.on('request', req => {
    if (req.url().endsWith('/api/status')) {
      statusHits++;
      if (statusMode === 'fail') req.abort();
      else req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(statusBody) });
    } else if (req.url().endsWith('/api/weather')) {
      req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: false, reason: 'offline' }) });
    } else req.continue();
  });
  const fix = iso => clockPage.evaluateOnNewDocument(target => {
    const Real = Date;
    const offset = new Real(target).getTime() - Real.now();
    window.Date = class extends Real {
      constructor(...a) { if (a.length) super(...a); else super(Real.now() + offset); }
      static now() { return Real.now() + offset; }
    };
  }, iso);
  const shown = () => clockPage.evaluate(() => ({
    time: document.getElementById('clock-time').textContent,
    suffix: document.getElementById('clock-suffix').textContent,
    date: document.getElementById('date').textContent,
    greeting: document.getElementById('greeting').textContent,
  }));
  // 08:30 UTC on Nov 7: 03:30 Saturday in New York, 00:30 Saturday in LA. 06:30 UTC is 01:30 in NY Saturday, 22:30 Friday in LA.
  await fix('2026-11-07T06:30:00Z');
  await clockPage.goto(`${BASE}/`, { waitUntil: 'networkidle0' });
  await sleep(200);
  let c = await shown();
  check(c.time === '10:30' && c.suffix === 'PM', 'clock uses /api/status timezone, not the OS (browser set to New York)', `${c.time} ${c.suffix}`);
  check(c.date === 'Friday, November 6', 'date uses it too, across the day line', c.date);
  check(c.greeting === 'Good night', 'greeting uses it too', c.greeting);
  check(statusHits === 1, 'one status request', `${statusHits}`);

  // Fallback when the field is missing: browser zone. Fresh storage so no remembered zone hides the case.
  await clockPage.evaluate(() => localStorage.clear());
  statusBody = { sources: [] };
  await clockPage.reload({ waitUntil: 'networkidle0' });
  await sleep(200);
  c = await shown();
  check(c.time === '1:30' && c.suffix === 'AM', 'no timezone in /api/status falls back to the browser zone', `${c.time} ${c.suffix}`);
  check(c.date === 'Saturday, November 7', 'and the date follows', c.date);

  await clockPage.evaluate(() => localStorage.clear());
  statusMode = 'fail';
  await clockPage.reload({ waitUntil: 'networkidle0' });
  await sleep(200);
  c = await shown();
  check(c.time === '1:30' && c.suffix === 'AM', 'failed /api/status falls back to the browser zone', `${c.time} ${c.suffix}`);

  // Date rollover at midnight in the server's zone, while running.
  await clockPage.close();
  const rollPage = await browser.newPage();
  await rollPage.setViewport({ width: 1024, height: 768 });
  await rollPage.emulateTimezone('America/New_York');
  await rollPage.setRequestInterception(true);
  rollPage.on('request', req => {
    if (req.url().endsWith('/api/status')) req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ timezone: 'America/Los_Angeles' }) });
    else if (req.url().endsWith('/api/weather')) req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: false, reason: 'offline' }) });
    else req.continue();
  });
  // 07:59:57 UTC on Nov 7 is 23:59:57 Friday in LA, and 02:59:57 Saturday in New York.
  await rollPage.evaluateOnNewDocument(target => {
    const Real = Date;
    const offset = new Real(target).getTime() - Real.now();
    window.Date = class extends Real {
      constructor(...a) { if (a.length) super(...a); else super(Real.now() + offset); }
      static now() { return Real.now() + offset; }
    };
  }, '2026-11-07T07:59:57Z');
  await rollPage.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
  await rollPage.waitForFunction(() => document.getElementById('date').textContent === 'Friday, November 6', { timeout: 2500 });
  const beforeRoll = await rollPage.evaluate(() => document.getElementById('clock-time').textContent + ' ' + document.getElementById('clock-suffix').textContent);
  await sleep(4000);
  const afterRoll = await rollPage.evaluate(() => [document.getElementById('clock-time').textContent + ' ' + document.getElementById('clock-suffix').textContent, document.getElementById('date').textContent, document.getElementById('greeting').textContent]);
  check(beforeRoll === '11:59 PM' && afterRoll[0] === '12:00 AM' && afterRoll[1] === 'Saturday, November 7' && afterRoll[2] === 'Good night', 'clock, date and greeting roll over at midnight in that zone', `${beforeRoll} -> ${afterRoll.join(', ')}`);
  await rollPage.evaluate(() => localStorage.clear());
  await rollPage.close();

  const problems = consoleLines.filter(l => /\[error\]|pageerror|requestfailed/.test(l) && !/boom/.test(l));
  check(problems.length === 0, 'no unexpected console errors', problems.slice(0, 4).join(' | '));

  const failed = results.filter(r => !r.ok);
  console.log(`\n${results.length - failed.length} of ${results.length} checks passed`);
  process.exitCode = failed.length ? 1 : 0;
} finally {
  await browser.close();
  server.kill();
}
