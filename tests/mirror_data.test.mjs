// Fast checks with no browser: the fun facts file, and the pure parts of the mirror UI.
// Run: node --test tests/mirror_data.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { formatDate, formatTime, greetingFor, hourIn, isValidTimeZone, msToNextMinute } from '../web/js/mirror/clock.js';
import { driftAmplitude, driftAt } from '../web/js/mirror/drift.js';
import { ICON_NAMES, iconNameFor, iconSvg } from '../web/js/mirror/icons.js';

const facts = JSON.parse(fs.readFileSync(new URL('../web/data/fun-facts.json', import.meta.url), 'utf8'));

test('at least 150 facts, each a short one-liner in a known category', () => {
  assert.ok(facts.length >= 150, `only ${facts.length} facts`);
  const categories = new Set(['Space', 'Animals', 'Human Body', 'History', 'Science', 'Nature', 'Oddities']);
  for (const f of facts) {
    assert.ok(categories.has(f.cat), `bad category: ${f.cat}`);
    assert.ok(f.text.length <= 110, `${f.text.length} chars: ${f.text}`);
    assert.ok(f.text.length >= 15, `too short: ${f.text}`);
    assert.ok(/[.!?”]$/.test(f.text), `no end punctuation: ${f.text}`);
    assert.ok(!/\n/.test(f.text), `line break: ${f.text}`);
  }
});

test('facts are unique and typographically clean', () => {
  const seen = new Set();
  for (const { text } of facts) {
    const key = text.toLowerCase();
    assert.ok(!seen.has(key), `duplicate: ${text}`);
    seen.add(key);
    assert.ok(!text.includes("'"), `straight apostrophe: ${text}`);
    assert.ok(!text.includes('"'), `straight quote: ${text}`);
    assert.ok(!text.includes('  '), `double space: ${text}`);
    assert.ok(!/\p{Extended_Pictographic}/u.test(text.replace(/[#*0-9©®™]/g, '')), `emoji: ${text}`);
    // Everything must exist in the bundled latin font subset, or it silently falls back to another font.
    for (const ch of text) {
      const c = ch.codePointAt(0);
      assert.ok(c <= 0xff || (c >= 0x2000 && c <= 0x206f), `character outside the font subset: ${ch} in ${text}`);
    }
  }
});

test('greeting follows the hour', () => {
  const at = h => greetingFor(h);
  assert.equal(at(4), 'Good night');
  assert.equal(at(5), 'Good morning');
  assert.equal(at(11), 'Good morning');
  assert.equal(at(12), 'Good afternoon');
  assert.equal(at(16), 'Good afternoon');
  assert.equal(at(17), 'Good evening');
  assert.equal(at(21), 'Good evening');
  assert.equal(at(22), 'Good night');
  assert.equal(at(0), 'Good night');
});

test('12 and 24 hour time', () => {
  const d = (h, m) => new Date(2026, 10, 6, h, m);
  assert.deepEqual(formatTime(d(0, 5)), { time: '12:05', suffix: 'AM' });
  assert.deepEqual(formatTime(d(9, 41)), { time: '9:41', suffix: 'AM' });
  assert.deepEqual(formatTime(d(12, 0)), { time: '12:00', suffix: 'PM' });
  assert.deepEqual(formatTime(d(23, 59)), { time: '11:59', suffix: 'PM' });
  assert.deepEqual(formatTime(d(7, 3), { hour12: false }), { time: '07:03', suffix: '' });
  assert.deepEqual(formatTime(d(23, 59), { hour12: false }), { time: '23:59', suffix: '' });
});

test('date is always US English, whatever the OS locale says', () => {
  assert.equal(formatDate(new Date(2026, 10, 6)), 'Friday, November 6');
  assert.equal(formatDate(new Date(2026, 8, 30)), 'Wednesday, September 30');
});

test('clock follows the time zone it is given, not the operating system', () => {
  const instant = new Date('2026-11-07T08:15:00Z');
  assert.deepEqual(formatTime(instant, { timeZone: 'America/New_York' }), { time: '3:15', suffix: 'AM' });
  assert.deepEqual(formatTime(instant, { timeZone: 'America/Los_Angeles' }), { time: '12:15', suffix: 'AM' });
  assert.deepEqual(formatTime(instant, { timeZone: 'Asia/Tokyo', hour12: false }), { time: '17:15', suffix: '' });
  assert.deepEqual(formatTime(new Date('2026-11-07T00:00:00Z'), { timeZone: 'UTC', hour12: false }), { time: '00:00', suffix: '' });
  assert.equal(hourIn(instant, 'America/Los_Angeles'), 0);
  assert.equal(hourIn(instant, 'America/New_York'), 3);
  // The date rolls over with the zone too.
  const nearMidnight = new Date('2026-11-07T07:30:00Z');
  assert.equal(formatDate(nearMidnight, 'America/Los_Angeles'), 'Friday, November 6');
  assert.equal(formatDate(nearMidnight, 'America/New_York'), 'Saturday, November 7');
  // Daylight saving is handled by the zone: 1 PM in July is UTC-7, in January UTC-8.
  assert.equal(formatTime(new Date('2026-07-01T20:00:00Z'), { timeZone: 'America/Los_Angeles' }).time, '1:00');
  assert.equal(formatTime(new Date('2026-01-15T21:00:00Z'), { timeZone: 'America/Los_Angeles' }).time, '1:00');
  assert.ok(isValidTimeZone('America/Los_Angeles'));
  assert.ok(!isValidTimeZone('Mars/Olympus_Mons'));
  assert.ok(!isValidTimeZone(''));
  assert.ok(!isValidTimeZone(null));
});

test('minute timer lands just after the boundary', () => {
  assert.equal(msToNextMinute(60000 * 5), 60015);
  assert.equal(msToNextMinute(60000 * 5 + 59990), 25);
  for (const t of [0, 1, 29999, 59999, 1794038537123]) {
    const wake = t + msToNextMinute(t);
    assert.ok(wake % 60000 < 50, `wakes ${wake % 60000} ms into the minute`);
  }
});

test('burn-in drift stays small, in whole pixels, and moves imperceptibly', () => {
  assert.equal(driftAmplitude(1024, 768), 5);
  assert.equal(driftAmplitude(1080, 1920), 6);
  assert.equal(driftAmplitude(3840, 2160), 12);
  const amp = 6;
  let last = driftAt(0, amp);
  const seen = new Set();
  for (let minute = 1; minute < 60 * 24; minute++) {
    const p = driftAt(minute, amp);
    assert.ok(Number.isInteger(p.x) && Number.isInteger(p.y));
    assert.ok(Math.abs(p.x) <= amp && Math.abs(p.y) <= amp);
    assert.ok(Math.abs(p.x - last.x) <= 2 && Math.abs(p.y - last.y) <= 2, `jump at minute ${minute}`);
    last = p;
    seen.add(`${p.x},${p.y}`);
  }
  assert.ok(seen.size > 40, `only ${seen.size} positions in a day`);
});

test('every WMO code maps to a real icon; clear skies know day from night', () => {
  const codes = [0, 1, 2, 3, 45, 48, 51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 71, 73, 75, 77, 80, 81, 82, 85, 86, 95, 96, 99];
  for (const code of codes) assert.ok(ICON_NAMES.includes(iconNameFor(code)), `code ${code}`);
  assert.equal(iconNameFor(0, true), 'sun');
  assert.equal(iconNameFor(0, false), 'moon');
  assert.equal(iconNameFor(2, false), 'partlyNight');
  assert.equal(iconNameFor(63), 'rain');
  assert.equal(iconNameFor(73), 'snow');
  assert.equal(iconNameFor(95), 'thunder');
  assert.equal(iconNameFor(1234), 'cloud', 'unknown code falls back quietly');
  for (const name of ICON_NAMES) assert.match(iconSvg(name), /^<svg class="icon" .*<\/svg>$/);
});
