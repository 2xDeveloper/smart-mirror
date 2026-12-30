// Try-on UI: the slim side panel, every way of driving it (mouse, touch, keyboard, hands-free dwell), the framing guide,
// the dev overlay and its guided test recording. It talks to the engine only through the controller object that tryon.js builds.
//
// This sits on top of live video on a Pi, so the rules are:
//   update() runs every rendered frame and touches the DOM only when something really changed.
//   Cards are built once. Changing category or selection flips attributes, nothing is rebuilt.
//   Layout is read only when flagged dirty (resize, category change, list scroll), never per frame.
//   A failure in here must never take the render loop down with it.
//
// Hands-free is the risky input: a person walking, stretching or folding their arms in front of the mirror must never change
// the outfit or leave try-on. A hand counts only when it is raised (the engine reports only raised wrists), still, away from
// the body, above the waist, while the person stands still facing the mirror, and not while both hands are up. Clear and Back
// need a longer hold and then a second, visibly different confirming hold. tools/tryon_ui_test.mjs checks these rules.

const CATEGORIES = [
  { key: 'top', field: 'top', label: 'Tops', noun: 'top' },
  { key: 'bottom', field: 'bottom', label: 'Bottoms', noun: 'bottoms' },
  { key: 'shoes', field: 'shoes', label: 'Shoes', noun: 'shoes', noFit: true },
];

const FITS = [
  { key: 'slim', label: 'Slim' },
  { key: 'regular', label: 'Regular' },
  { key: 'relaxed', label: 'Relaxed' },
  { key: 'oversized', label: 'Oversized' },
];

const IDLE_HIDE_MS = 8000;
const POLL_MS = 250;           // stats, the framing guide, outfit read-back, dev overlay

// Framing guide: one quiet line, only when it helps, never for long.
const GUIDE_NOBODY_MS = 1500;  // nobody seen this long: "Move into view" (a tracker blink must not flash it)
const GUIDE_FRAMING_MS = 2500; // legs or feet cut off this long: "Step back so your legs show"
const GUIDE_CLEAR_MS = 700;    // framing fixed this long: the line goes
const GUIDE_MAX_MS = 12000;    // a line stays at most this long; it returns only after the framing changed
const GUIDE_REARM_MS = 3000;   // ...and stayed changed this long

const MIN_HAND_CONF = 0.6;
const HAND_POLL_IDLE_MS = 100; // how often to look for a hand while none is near the panel
const HAND_SMOOTH_MS = 90;
const HAND_LOST_MS = 300;      // a tracking drop-out this short does not cancel a dwell
const WAKE_MS = 250;           // a hand must stay in the panel region this long before it brings the panel back
const ARM_MS = 550;            // slide-in plus a beat: nothing can fire on a panel that is still arriving
const DWELL_MS = 1200;
const DWELL_DANGER_MS = 2000;  // Clear and Back: a longer first hold...
const CONFIRM_MS = 1000;       // ...then a second hold on the changed control ("Hold to clear")
const COOLDOWN_MS = 1000;
const RING_SHOW_MS = 120;      // a hand sweeping past a card shows only the dot, never a ring that starts and dies
const MAX_DWELL_SPEED = 0.45;  // short sides of the screen per second. Faster is a hand passing through, not choosing
const HAND_HOLD_CAP_MS = 15000; // a hand resting in the region stops counting as input after this long
const WALK_START_MPS = 0.4;    // body travel faster than this is walking: no selection
const WALK_STOP_MPS = 0.22;    // ...until it has stayed under this
const STILL_AFTER_WALK_MS = 700; // ...for this long
const MAX_FACING_DEG = 50;     // turned further than this from the mirror: no selection
const AWAY_FROM_BODY = 1.25;   // wrist at least this many shoulder half-widths from the body's centre line (not folded arms, not the face)
const ABOVE_WAIST = 0.25;      // wrist above the lowest quarter of the torso (not hands on hips)

const STORE_KEY = 'smartMirror.tryon.last.v1';

// Guided test recording (dev overlay). The seconds of the recorded steps add up to RECORD_SECONDS.
const RECORD_SECONDS = 40;
const RECORD_STEPS = [
  { title: 'Get ready', detail: 'Stand where the mirror can see all of you', ms: 5000, countdown: true },
  { title: 'Walk left and right', detail: 'Cross the room slowly, twice', ms: 10000, record: true },
  { title: 'Raise your arms', detail: 'Up, down, and out to the sides', ms: 5000 },
  { title: 'Cross your arms', detail: 'Hold them in front of your chest', ms: 5000 },
  { title: 'Hands on hips', detail: 'Hold it', ms: 5000 },
  { title: 'Turn around slowly', detail: 'All the way round, once', ms: 9000 },
  { title: 'Stand still', detail: 'Face the mirror', ms: 6000 },
  { title: 'Done', detail: '', ms: 4000, done: true },
];

const SVG_NS = 'http://www.w3.org/2000/svg';
const ICONS = {
  back: '<path d="M14.5 5.5 8 12l6.5 6.5"/>',
  clear: '<circle cx="12" cy="12" r="8"/><path d="M6.4 6.4l11.2 11.2"/>',
  hanger: '<path d="M9.6 5.3a2.45 2.45 0 1 1 3.75 2.08c-.82.5-1.35 1-1.35 1.97"/><path d="M12 9.35 3.5 15.3a1.45 1.45 0 0 0 .83 2.65h15.34a1.45 1.45 0 0 0 .83-2.65L12 9.35Z"/>',
  up: '<path d="M6 14.5 12 8.5l6 6"/>',
  down: '<path d="M6 9.5l6 6 6-6"/>',
  next: '<path d="M9.5 6l6 6-6 6"/>',
  rec: '<circle cx="12" cy="12" r="6.5" fill="currentColor" stroke="none"/>',
};

// One stylesheet per page, kept across sessions, so a second try-on has no flash of an unstyled panel.
let stylesheet = null;
function loadStylesheet() {
  if (!stylesheet) {
    stylesheet = new Promise(resolve => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = new URL('../../css/tryon.css', import.meta.url).href;
      link.onload = () => resolve();
      link.onerror = () => {
        console.error('[tryon-ui] could not load tryon.css');
        stylesheet = null;
        link.remove();
        resolve();
      };
      document.head.append(link);
    });
  }
  return stylesheet;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(className, data, label) {
  const node = el('button', className, label);
  node.type = 'button';
  Object.assign(node.dataset, data);
  return node;
}

function cardName(text) {
  const name = el('span', 'tu-name');
  name.append(el('span', 'tu-name__text', text));
  return name;
}

function icon(name) {
  return `<svg class="tu-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true">${ICONS[name]}</svg>`;
}

function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

function readStore() {
  try {
    const raw = window.localStorage?.getItem(STORE_KEY);
    const value = raw ? JSON.parse(raw) : null;
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

function writeStore(value) {
  try {
    window.localStorage?.setItem(STORE_KEY, JSON.stringify(value));
  } catch {
    // Private mode, quota, blocked storage: remembering is a convenience, never a failure.
  }
}

// ---------- Thumbnails: procedural garment drawings from swatch, swatch2, pattern and garment type ----------

function escapeAttr(value) {
  return String(value).replace(/[^#\w(),.%\s-]/g, '');
}

function hexToRgb(hex) {
  const m = /^#?([\da-f]{3}|[\da-f]{6})$/i.exec(String(hex));
  if (!m) return [136, 136, 136];
  const s = m[1].length === 3 ? [...m[1]].map(c => c + c).join('') : m[1];
  return [0, 2, 4].map(i => parseInt(s.slice(i, i + 2), 16));
}

function mix(hex, target, amount) {
  const rgb = hexToRgb(hex);
  return `rgb(${rgb.map(v => Math.round(v + (target - v) * amount)).join(',')})`;
}

function luminance(hex) {
  const [r, g, b] = hexToRgb(hex);
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

const LONG_SLEEVE_BODY = 'M36 12C40 19 60 19 64 12L77 16.5C80 17.6 82 19.5 83 22.5L91 85C91.3 87 90.3 88.4 88.4 88.7L81.6 89.7C79.7 90 78.3 89 78 87.1L74.5 43L75 86C75 88.6 73.4 90 71 90L29 90C26.6 90 25 88.6 25 86L25.5 43L22 87.1C21.7 89 20.3 90 18.4 89.7L11.6 88.7C9.7 88.4 8.7 87 9 85L17 22.5C18 19.5 20 17.6 23 16.5Z';
const HOODIE_BODY = 'M33 15C33 6 67 6 67 15L77 18C80 19 82 20.5 83 23.5L91 85C91.3 87 90.3 88.4 88.4 88.7L81.6 89.7C79.7 90 78.3 89 78 87.1L74.5 45L75 86C75 88.6 73.4 90 71 90L29 90C26.6 90 25 88.6 25 86L25.5 45L22 87.1C21.7 89 20.3 90 18.4 89.7L11.6 88.7C9.7 88.4 8.7 87 9 85L17 23.5C18 20.5 20 19 23 18Z';
const PANTS_BODY = 'M30.5 6H69.5C70.8 6 71.4 6.7 71.5 8L78.5 88.5C78.7 91 77.4 92.5 75 92.5H60C57.8 92.5 56.6 91.4 56.3 89.2L50.6 40C50.5 39 49.5 39 49.4 40L43.7 89.2C43.4 91.4 42.2 92.5 40 92.5H25C22.6 92.5 21.3 91 21.5 88.5L28.5 8C28.6 6.7 29.2 6 30.5 6Z';
const PANTS_SEAMS = 'M28 13.5H72M50 13.5V37M36 13.5C36 20 33 24 27.6 25M64 13.5C64 20 67 24 72.4 25';

// Every shape is a 100 x 100 drawing. `body` is filled with the swatch; `trim` (cuffs, soles, collars) with a shade of it.
const SHAPES = {
  tee: {
    body: 'M36 12C40 19 60 19 64 12L77 16.5C80 17.6 82.2 19.6 83.8 22.2L95.5 41.5C96.4 43 96 44.6 94.6 45.5L83.5 52.2C82 53.1 80.6 52.7 79.7 51.2L74.5 43L75 86C75 88.6 73.4 90 71 90L29 90C26.6 90 25 88.6 25 86L25.5 43L20.3 51.2C19.4 52.7 18 53.1 16.5 52.2L5.4 45.5C4 44.6 3.6 43 4.5 41.5L16.2 22.2C17.8 19.6 20 17.6 23 16.5Z',
    neck: 'M36 12C40 9.5 60 9.5 64 12C60 19 40 19 36 12Z',
    rib: 'M36 12C40 19 60 19 64 12',
    seams: 'M23 16.5C25.5 26 25.8 35 25.5 43M77 16.5C74.5 26 74.2 35 74.5 43M7.6 38.2L20.2 49.2M92.4 38.2L79.8 49.2M25.2 85.6H74.8',
  },
  longSleeve: {
    body: LONG_SLEEVE_BODY,
    neck: 'M36 12C40 9.5 60 9.5 64 12C60 19 40 19 36 12Z',
    rib: 'M36 12C40 19 60 19 64 12',
    seams: 'M23 16.5C25.5 26 25.8 35 25.5 43M77 16.5C74.5 26 74.2 35 74.5 43M9.6 81.5L22.6 83.4M90.4 81.5L77.4 83.4M25.2 85.6H74.8',
  },
  buttonUp: {
    // A shirt: long sleeves with cuffs, a pointed collar, the placket and its buttons, a curved shirt-tail hem.
    body: 'M38 11L50 15L62 11L77 16.5C80 17.6 82 19.5 83 22.5L91 85C91.3 87 90.3 88.4 88.4 88.7L81.6 89.7C79.7 90 78.3 89 78 87.1L74.5 43L75 84C75 89 71.5 91.5 66.5 90.7C60 89.6 56 91.6 50 91.6C44 91.6 40 89.6 33.5 90.7C28.5 91.5 25 89 25 84L25.5 43L22 87.1C21.7 89 20.3 90 18.4 89.7L11.6 88.7C9.7 88.4 8.7 87 9 85L17 22.5C18 19.5 20 17.6 23 16.5Z',
    neck: 'M40.5 9.6C45 8 55 8 59.5 9.6L50 15.2Z',
    trim: 'M38.2 10.6L50 15.4L46.4 24.8C42.6 21.4 39.8 17 38.2 10.6ZM61.8 10.6L50 15.4L53.6 24.8C57.4 21.4 60.2 17 61.8 10.6ZM9.4 81.7L22.5 83.6L22 87.1C21.7 89 20.3 90 18.4 89.7L11.6 88.7C9.7 88.4 8.7 87 9 85ZM90.6 81.7L77.5 83.6L78 87.1C78.3 89 79.7 90 81.6 89.7L88.4 88.7C90.3 88.4 91.3 87 91 85Z',
    seams: 'M23 16.5C25.5 26 25.8 35 25.5 43M77 16.5C74.5 26 74.2 35 74.5 43M50 15.4V91.4M53.4 22V91M57.5 36H66.5V46.5C63.5 48 60.5 48 57.5 46.5Z',
    dots: [[51.7, 30], [51.7, 44], [51.7, 58], [51.7, 72], [51.7, 85]],
  },
  hoodie: {
    body: HOODIE_BODY,
    neck: 'M38 16C38 9.5 62 9.5 62 16C60 23 40 23 38 16Z',
    rib: 'M33 15C35 27 45 30 50 31C55 30 65 27 67 15',
    trim: 'M25.2 82.4H74.8L75 86C75 88.6 73.4 90 71 90H29C26.6 90 25 88.6 25 86ZM9.6 81.5L22.6 83.4L22 87.1C21.7 89 20.3 90 18.4 89.7L11.6 88.7C9.7 88.4 8.7 87 9 85ZM90.4 81.5L77.4 83.4L78 87.1C78.3 89 79.7 90 81.6 89.7L88.4 88.7C90.3 88.4 91.3 87 91 85Z',
    seams: 'M23 18C25.5 28 25.8 37 25.5 45M77 18C74.5 28 74.2 37 74.5 45M33 82L36 64H64L67 82M46.5 31V42M53.5 31V42',
  },
  zipHoodie: {
    body: HOODIE_BODY,
    neck: 'M38 16C38 9.5 62 9.5 62 16C60 23 40 23 38 16Z',
    rib: 'M33 15C35 27 45 30 50 31C55 30 65 27 67 15',
    trim: 'M25.2 82.4H74.8L75 86C75 88.6 73.4 90 71 90H29C26.6 90 25 88.6 25 86ZM9.6 81.5L22.6 83.4L22 87.1C21.7 89 20.3 90 18.4 89.7L11.6 88.7C9.7 88.4 8.7 87 9 85ZM90.4 81.5L77.4 83.4L78 87.1C78.3 89 79.7 90 81.6 89.7L88.4 88.7C90.3 88.4 91.3 87 91 85Z',
    seams: 'M23 18C25.5 28 25.8 37 25.5 45M77 18C74.5 28 74.2 37 74.5 45M31.5 82L34.5 63H46.5M68.5 82L65.5 63H53.5M45 31V40.5M55 31V40.5',
    zip: 'M50 31V89.6',
  },
  pants: {
    body: PANTS_BODY,
    seams: `${PANTS_SEAMS}M21.9 86.6H43.9M56.1 86.6H78.1`,
  },
  cargo: {
    body: PANTS_BODY,
    trim: 'M25.6 47.5H36.2L37 63.5C34 64.6 29.2 64.6 25 63.4ZM74.4 47.5H63.8L63 63.5C66 64.6 70.8 64.6 75 63.4Z',
    seams: `${PANTS_SEAMS}M21.9 86.6H43.9M56.1 86.6H78.1M25.6 51.8H36.4M74.4 51.8H63.6`,
  },
  joggers: {
    // Tapered legs gathered into rib cuffs, a soft waistband with a drawstring.
    body: 'M30 6H70C71.3 6 72 6.7 72 8L74 31C74.6 42 73 62 70.3 85.5H56.6L53.8 60C52.8 52 51.6 45 50.6 40.5C50.4 39.6 49.6 39.6 49.4 40.5C48.4 45 47.2 52 46.2 60L43.4 85.5H29.7C27 62 25.4 42 26 31L28 8C28 6.7 28.7 6 30 6Z',
    trim: 'M27.7 6.4H72.3L72.8 14H27.2ZM29.7 85.5H43.4L43 92.6C42.9 93.4 42.3 94 41.5 94H31.6C30.8 94 30.2 93.4 30.1 92.6ZM56.6 85.5H70.3L69.9 92.6C69.8 93.4 69.2 94 68.4 94H58.5C57.7 94 57.1 93.4 57 92.6Z',
    seams: 'M48.2 14L46.8 23.5M51.8 14L53.2 23.5M35.5 14C35.5 20 33.2 24 27.4 25.4M64.5 14C64.5 20 66.8 24 72.6 25.4M50 14V37',
  },
  sneaker: {
    body: 'M9 66C8 56 8.5 47 10 39.5C10.6 37 12.4 35.9 14.8 36.1L24 36.9C27 37.1 29 36 31 34.1L35 30.5C36.8 28.9 39 29.1 40.6 30.7L55.5 45.5C58 47.9 60.8 49.3 64.2 50.1L80 53.7C87.5 55.5 92 59.5 93 65.5L93.3 68H9.2Z',
    sole: 'M8.5 67H94C95 67 95.6 67.6 95.6 68.6L95.4 72C95.2 75 93 77 90 77H13C10 77 8 75 7.8 72L7.6 68C7.6 67.4 8 67 8.5 67Z',
    seams: 'M72.5 51.8C71.8 57 72.8 62.5 76 67M10 58C16 57 21 58 25 67M42 38.4L46.6 33.8M46.2 42.6L50.8 38M50.4 46.8L55 42.2',
    collar: 'M14.8 36.1L24 36.9C27 37.1 29 36 31 34.1L35 30.5',
  },
  runner: {
    // Sportier: a raised heel on a thick two-tone midsole, a heel counter and a toe in the accent colour.
    body: 'M10.5 61C9.4 52 10 44.5 11.8 37.6C12.4 35.4 14.2 34.4 16.5 34.7L25 35.8C28 36.2 30.4 35 32.4 33L36.4 29C38.2 27.2 40.6 27.3 42.3 29L57.5 44C60.4 46.8 63.6 48.4 67.4 49.3L81.5 52.6C88.7 54.3 92.8 57.6 93.8 62L94 63.2H10.6Z',
    trim: 'M11.8 37.6C10 44.5 9.4 52 10.5 61L10.6 63.2H25.5C23 55 21.4 45 20.3 35.3L16.5 34.7C14.2 34.4 12.4 35.4 11.8 37.6ZM76 51.3L81.5 52.6C88.7 54.3 92.8 57.6 93.8 62L94 63.2H79C80.2 59 79.4 54.6 76 51.3Z',
    sole: 'M9.6 62.6H94.8C95.9 62.6 96.6 63.4 96.4 64.5L95.9 67.2C95.3 70.7 92.6 73 89 73H20C14.6 73 10.6 70.4 9.4 66.2L9 64.2C8.8 63.3 9.1 62.6 9.6 62.6Z',
    seams: 'M10 67.6H95.6M43.5 37.2L48.4 32.4M47.8 41.4L52.6 36.6M52 45.6L56.8 40.8M30 55C40 49 52 47.6 64 50.8',
    collar: 'M16.5 34.7L25 35.8C28 36.2 30.4 35 32.4 33L36.4 29',
  },
  boot: {
    // A lace-up work boot: a tall shaft, a heel block, laces up the front, a pull loop.
    body: 'M16 66V20C16 16.6 18.2 14.5 21.6 14.5H40.2C43 14.5 44.8 16.3 44.8 19.1V38.5C44.8 42 46.6 44.2 50 45.4L75.4 52.6C86.2 55.7 92.4 59.6 93.4 65.5L93.6 67H15.9Z',
    trim: 'M17.6 14.6C17 11.6 18.5 9.4 21 9.4C23.5 9.4 24.6 11.4 24.4 14.5Z',
    sole: 'M14.6 66.6H94.6C95.6 66.6 96.2 67.2 96.1 68.2L95.8 71.4C95.5 74.2 93.6 75.8 90.8 75.8H41.2L39.8 78H18.4C16.2 78 14.6 76.4 14.4 74.2L14 67.4C14 66.9 14.2 66.6 14.6 66.6Z',
    seams: 'M36.2 19.5L44.2 22.3M36.2 25.5L44.2 28.3M36.2 31.5L44.2 34.3M37 37.5L45.5 40.7M36.2 22.3L44.2 19.5M36.2 28.3L44.2 25.5M36.2 34.3L44.2 31.5M37 40.7L45.5 37.5M16.4 56.5C26 55 36 55.6 45 57.4C58 60 70 60.4 92.8 62.4',
  },
  chelsea: {
    // Sleek and laceless: a smooth shaft with an elastic side gore and a pull tab, a slim stacked heel.
    body: 'M17 67V19.5C17 16.4 19 14.4 22 14.4H38.6C41.4 14.4 43.2 16.2 43.4 19L44.8 37C45.2 41.6 47.6 44.2 52 45.6L77.6 53.4C87.4 56.4 92.6 60 93.6 65.4L93.8 67H17Z',
    trim: 'M24.6 14.4L30.2 38.5L36 14.4ZM17.6 14.5C17.2 11.2 18.6 8.8 21.2 8.8C23.8 8.8 25 11 24.6 14.4Z',
    sole: 'M15.8 66.6H94.6C95.6 66.6 96.2 67.2 96.1 68.2L95.8 70.2C95.5 72.6 93.8 74 91.4 74H33.8L32.6 77.6H19.4C17.6 77.6 16.2 76.4 16 74.6L15.4 67.4C15.4 66.9 15.5 66.6 15.8 66.6Z',
    seams: 'M24.6 14.4L30.2 38.5L36 14.4M18.2 60.4C34 58.6 54 60.2 92.4 63.6',
  },
};

// The shape for an item, from what the catalog row says about it. New rows need no change here if they name what they are.
export function shapeFor(item) {
  const text = `${item.garment ?? ''} ${item.style ?? ''} ${item.id ?? ''} ${item.name ?? ''}`.toLowerCase();
  if (item.category === 'shoes') {
    if (/chelsea/.test(text)) return 'chelsea';
    if (/boot/.test(text)) return 'boot';
    if (/runner|running|trainer/.test(text)) return 'runner';
    return 'sneaker';
  }
  if (item.category === 'bottom') {
    if (/jogger|sweatpant|track/.test(text)) return 'joggers';
    if (/cargo/.test(text)) return 'cargo';
    return 'pants';
  }
  if (/zip/.test(text)) return 'zipHoodie';
  if (/hood/.test(text)) return 'hoodie';
  if (/button|oxford|dress shirt|flannel/.test(text)) return 'buttonUp';
  if (/long|sweater|sweatshirt|crew/.test(text)) return 'longSleeve';
  return 'tee';
}

let thumbSerial = 0; // inline SVGs share one id space

export function thumbnailSvg(item) {
  const id = `tu-t${++thumbSerial}`;
  const kind = shapeFor(item);
  const shape = SHAPES[kind];
  const shoe = item.category === 'shoes';
  const base = escapeAttr(item.swatch || '#8a8a90');
  const light = luminance(base) > 0.45;
  const accent = escapeAttr(item.swatch2 || mix(base, light ? 0 : 255, 0.35));
  const ink = light ? 'rgba(0,0,0,.26)' : 'rgba(255,255,255,.2)';
  const pattern = String(item.pattern || 'solid');

  let defs = `<linearGradient id="${id}s" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".1"/><stop offset=".55" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity=".2"/></linearGradient>`;
  let overlay = '';
  let front = '';

  if (pattern === 'stripe') {
    defs += `<pattern id="${id}p" patternUnits="userSpaceOnUse" width="10" height="9.6"><rect width="10" height="3.8" fill="${accent}"/></pattern>`;
    overlay = `<path d="${shape.body}" fill="url(#${id}p)"/>`;
  } else if (pattern === 'denim' || pattern === 'twill' || pattern === 'canvas') {
    const denim = pattern === 'denim';
    const size = denim ? 2.4 : 1.8;
    const line = denim ? 'rgba(255,255,255,.13)' : (light ? 'rgba(0,0,0,.07)' : 'rgba(255,255,255,.07)');
    defs += `<pattern id="${id}p" patternUnits="userSpaceOnUse" width="${size}" height="${size}" patternTransform="rotate(45)"><rect width=".7" height="${size}" fill="${line}"/></pattern>`;
    overlay = `<path d="${shape.body}" fill="url(#${id}p)"/>`;
    if (denim) {
      // Washed-out thighs: what makes a blue rectangle read as jeans. Lighter washes fade more.
      const fade = light ? 0.32 : 0.2;
      defs += `<radialGradient id="${id}f"><stop offset="0" stop-color="#fff" stop-opacity="${fade}"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>`;
      overlay += `<ellipse cx="37" cy="44" rx="9" ry="24" fill="url(#${id}f)"/><ellipse cx="63" cy="44" rx="9" ry="24" fill="url(#${id}f)"/>`;
    }
  } else if (pattern === 'heather' || pattern === 'fleece' || pattern === 'melange') {
    const fleck = light ? 'rgba(0,0,0,.09)' : 'rgba(255,255,255,.11)';
    defs += `<pattern id="${id}p" patternUnits="userSpaceOnUse" width="3.2" height="3.2"><circle cx=".8" cy=".9" r=".45" fill="${fleck}"/><circle cx="2.4" cy="2.3" r=".35" fill="${fleck}"/></pattern>`;
    overlay = `<path d="${shape.body}" fill="url(#${id}p)"/>`;
  } else if (pattern === 'oxford') {
    defs += `<pattern id="${id}p" patternUnits="userSpaceOnUse" width="1.6" height="1.6"><rect width=".8" height=".8" fill="rgba(255,255,255,.12)"/><rect x=".8" y=".8" width=".8" height=".8" fill="rgba(255,255,255,.12)"/></pattern>`;
    overlay = `<path d="${shape.body}" fill="url(#${id}p)"/>`;
  } else if (pattern === 'print' && !shoe && item.category !== 'bottom') {
    // A plain procedural chest print: a low sun over a horizon. Original, no marks.
    defs += `<clipPath id="${id}c"><circle cx="50" cy="44" r="12.5"/></clipPath>`;
    front = `<g clip-path="url(#${id}c)" fill="${accent}"><rect x="36" y="30" width="28" height="15"/><rect x="36" y="46.5" width="28" height="2.2"/><rect x="36" y="50.2" width="28" height="1.9"/><rect x="36" y="53.6" width="28" height="1.5"/></g>`;
  }

  const shade = mix(base, light ? 0 : 255, light ? 0.14 : 0.1);
  const stitch = pattern === 'denim' ? accent : ink;
  const neck = shape.neck ? `<path d="${shape.neck}" fill="${mix(base, light ? 0 : 255, light ? 0.3 : 0.12)}"/>` : '';
  const trim = shape.trim ? `<path d="${shape.trim}" fill="${shoe ? accent : shade}"/>` : '';
  const rib = shape.rib ? `<path d="${shape.rib}" fill="none" stroke="${ink}" stroke-width="2.2" stroke-linecap="round"/>` : '';
  const zip = shape.zip ? `<path d="${shape.zip}" fill="none" stroke="${light ? 'rgba(0,0,0,.4)' : 'rgba(255,255,255,.45)'}" stroke-width="1.3"/><rect x="48.6" y="31.5" width="2.8" height="5" rx=".9" fill="${light ? 'rgba(0,0,0,.45)' : 'rgba(255,255,255,.6)'}"/>` : '';
  const dots = shape.dots ? shape.dots.map(([x, y]) => `<circle cx="${x}" cy="${y}" r="1.25" fill="${light ? 'rgba(0,0,0,.3)' : 'rgba(255,255,255,.55)'}"/>`).join('') : '';
  // Soles: a white sole on a white shoe still needs an edge; a dark shoe gets the accent.
  const soleFill = shoe ? (kind === 'boot' || kind === 'chelsea' ? mix(base, 0, 0.55) : accent) : accent;
  const sole = shape.sole ? `<path d="${shape.sole}" fill="${soleFill}" stroke="rgba(0,0,0,.25)" stroke-width=".8"/>` : '';
  const collar = shape.collar ? `<path d="${shape.collar}" fill="none" stroke="${ink}" stroke-width="3" stroke-linecap="round"/>` : '';
  const outline = light ? 'rgba(255,255,255,.2)' : 'rgba(255,255,255,.4)';

  return `<svg viewBox="0 0 100 100" aria-hidden="true"><defs>${defs}</defs>${neck}`
    + `<path d="${shape.body}" fill="${base}"/>${overlay}${front}${trim}`
    + `<path d="${shape.seams}" fill="none" stroke="${stitch}" stroke-width=".9" stroke-linecap="round" stroke-linejoin="round"/>${rib}${zip}${dots}${collar}`
    + `<path d="${shape.body}" fill="url(#${id}s)"/>`
    + `<path d="${shape.body}" fill="none" stroke="${outline}" stroke-width=".9"/>${sole}</svg>`;
}

// ---------- Filters: whatever the engine offers, in whatever shape it names them ----------

function filterList(controller) {
  if (!controller || typeof controller.setFilter !== 'function') return [];
  let raw = controller.filters ?? controller.listFilters ?? controller.getFilters;
  try {
    if (typeof raw === 'function') raw = raw.call(controller);
  } catch {
    raw = null;
  }
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const f of raw) {
    const id = typeof f === 'string' ? f : f?.id ?? f?.key ?? f?.name;
    if (id == null) continue;
    const name = typeof f === 'string' ? f : f.label ?? f.name ?? String(id);
    out.push({ id: String(id), label: name.charAt(0).toUpperCase() + name.slice(1) });
  }
  return out;
}

// ---------- Formatting for the dev overlay ----------

const num = (value, digits, unit = '') => (Number.isFinite(value) ? `${value.toFixed(digits)}${unit}` : '–');
const int = value => (Number.isFinite(value) ? Math.round(value).toLocaleString('en-US') : '–');

const DEV_ROWS = [
  { label: 'FPS', value: s => num(s.renderFps, 1) },
  { label: 'Frame', value: s => num(s.frameMs, 1, ' ms') },
  { label: 'Capture', value: s => num(s.capFps, 1, ' fps') },
  { label: 'Track', value: s => num(s.trackFps, 1, ' fps') },
  { label: 'Track time', value: s => num(s.trackMs, 1, ' ms') },
  { label: 'Hold', value: s => num(s.holdMs, 0, ' ms') },
  { label: 'Vertices', value: s => int(s.verts) },
  { label: 'Draw calls', value: s => int(s.drawCalls) },
  { label: 'Scale', value: s => num(s.renderScale, 2) },
  { label: 'Person', value: s => (s.personVisible === undefined ? '–' : s.personVisible ? 'Yes' : 'No') },
];

function sourceLabel(source) {
  if (source === 'camera') return 'Camera';
  return String(source).replace(/^clip:/, '').replace(/^rec:/, 'rec ').replace(/_/g, ' ');
}

function recordingName(date = new Date()) {
  const p = n => String(n).padStart(2, '0');
  return `test_${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}_${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

// ---------- The UI ----------

export class TryOnUI {
  constructor(containerEl, controller) {
    this._container = containerEl;
    this._c = controller ?? {};
    this._ac = new AbortController();
    this._destroyed = false;
    this._loggedError = false;

    this._catalog = Array.isArray(this._c.catalog) ? this._c.catalog : [];
    this._filters = filterList(this._c);
    this._cats = {};
    this._category = CATEGORIES[0].key;
    this._outfit = { top: undefined, bottom: undefined, shoes: undefined, fit: undefined };
    this._filter = undefined;

    this._panelState = 'open';
    this._idleMs = 0;
    this._pollMs = 0;

    // Framing guide
    this._framing = null;
    this._guideKind = '';      // what the framing says right now: '', 'nobody', 'legs', 'feet'
    this._guideKindMs = 0;     // ...for this long
    this._guideShown = '';     // the line on screen
    this._guideShownMs = 0;
    this._guideSpent = '';     // a line that ran its time and must wait for the framing to change

    this._devOpen = false;
    this._dev = null;
    this._devToken = 0;
    this._shownSource = undefined;
    this._rec = null;          // the guided recording, while it runs

    this._dirty = true;
    this._w = 1;
    this._h = 1;
    this._u = 1;
    this._box = { l: 0, t: 0, r: 0, b: 0 };
    this._targets = [];

    this._tracks = { left: null, right: null };
    this._handPollMs = HAND_POLL_IDLE_MS;
    this._activeSide = null;
    this._regionMs = 0;
    this._woke = false;
    this._armMs = 0;
    this._cooldownMs = 0;
    this._target = null;
    this._targetEl = null;
    this._dwellMs = 0;
    this._confirm = false;     // the target is a Clear or Back that passed its first hold
    this._ring = -1;
    this._handShown = false;
    this._dwellShown = false;
    this._blockShown = false;
    this._confirmShown = false;
    this._handX = NaN;
    this._handY = NaN;
    this._firedMs = 0;
    this._speed = 0;           // body travel, m/s, smoothed
    this._walking = false;
    this._stillMs = STILL_AFTER_WALK_MS;
    this._gate = '';           // why the active hand does not count right now ('' when it does)

    this._pointerX = NaN;
    this._pointerY = NaN;

    this._build();
    this._bind();
    this._restore();
    this._syncOutfit();
    this._syncFilter();

    // Hidden until its styles are in, then measured for real.
    this._root.style.visibility = 'hidden';
    loadStylesheet().then(() => {
      if (this._destroyed) return;
      this._root.style.visibility = '';
      this._dirty = true;
    });
    document.fonts?.ready?.then(() => { this._dirty = true; });
  }

  // ---------- Public ----------

  update(dtMs) {
    if (this._destroyed) return;
    try {
      this._tick(dtMs);
    } catch (err) {
      if (!this._loggedError) {
        this._loggedError = true;
        console.error('[tryon-ui] update failed:', err);
      }
    }
  }

  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    this._ac.abort();
    this._resize?.disconnect();
    this._root.remove();
  }

  // ---------- Building ----------

  _build() {
    const root = el('div', 'tu');
    root.dataset.panel = 'open';
    root.dataset.cat = this._category;

    const panel = el('aside', 'tu-panel');
    panel.setAttribute('aria-label', 'Outfit');

    const tabs = el('div', 'tu-tabs');
    tabs.setAttribute('role', 'tablist');

    const lists = el('div', 'tu-lists');
    for (const cat of CATEGORIES) {
      const tab = button('tu-tab', { action: 'tab', cat: cat.key }, cat.label);
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-selected', String(cat.key === this._category));
      tabs.append(tab);

      const list = el('div', 'tu-list');
      list.setAttribute('role', 'tabpanel');
      list.setAttribute('aria-label', cat.label);
      list.classList.toggle('is-active', cat.key === this._category);

      const options = [];
      for (const item of this._catalog) {
        if (!item || item.category !== cat.key || item.available === false) continue;
        const card = button('tu-card', { action: 'item', cat: cat.key, id: item.id });
        card.setAttribute('aria-pressed', 'false');
        const thumb = el('span', 'tu-thumb');
        thumb.innerHTML = thumbnailSvg(item);
        card.append(thumb, cardName(item.name ?? item.id));
        list.append(card);
        options.push({ id: item.id, el: card });
      }
      if (options.length) {
        const clear = button('tu-card tu-card--clear', { action: 'item', cat: cat.key, id: '' });
        clear.setAttribute('aria-pressed', 'false');
        clear.setAttribute('aria-label', `Clear ${cat.label.toLowerCase()}`);
        const thumb = el('span', 'tu-thumb');
        thumb.innerHTML = icon('clear');
        const name = cardName('Clear');
        clear.append(thumb, name);
        clear._label = name.firstChild;
        clear._labels = { normal: 'Clear', confirm: 'Hold to clear' };
        list.append(clear);
        options.push({ id: null, el: clear });
      } else {
        list.classList.add('tu-list--empty');
        list.append(el('p', 'tu-empty', 'Coming soon'));
      }

      list.addEventListener('scroll', () => { this._dirty = true; }, { passive: true, signal: this._ac.signal });
      lists.append(list);
      this._cats[cat.key] = { ...cat, tab, list, options };
    }

    this._moreUp = button('tu-more tu-more--up', { action: 'more', dir: '-1' });
    this._moreUp.innerHTML = icon('up');
    this._moreUp.setAttribute('aria-label', 'Earlier items');
    this._moreUp.hidden = true;
    this._moreDown = button('tu-more tu-more--down', { action: 'more', dir: '1' });
    this._moreDown.innerHTML = icon('down');
    this._moreDown.setAttribute('aria-label', 'More items');
    this._moreDown.hidden = true;
    lists.append(this._moreUp, this._moreDown);

    // Fit. Shoes have no fit: the box keeps its space there (so the panel does not jump) but shows nothing.
    const fitBox = el('div', 'tu-fitbox');
    const fitGroup = el('div', 'tu-fit');
    fitGroup.setAttribute('role', 'group');
    fitGroup.setAttribute('aria-label', 'Fit');
    this._fitButtons = new Map();
    for (const fit of FITS) {
      const b = button('tu-seg', { action: 'fit', fit: fit.key }, fit.label);
      b.setAttribute('aria-pressed', 'false');
      fitGroup.append(b);
      this._fitButtons.set(fit.key, b);
    }
    fitBox.append(el('p', 'tu-caption', 'Fit'), fitGroup);

    const parts = [tabs, lists, fitBox];

    // Filter: one control that steps through the engine's filters. Only if the engine has them.
    if (this._filters.length) {
      const filterBox = el('div', 'tu-filterbox');
      const filter = button('tu-filter', { action: 'filter' });
      filter.setAttribute('aria-label', 'Camera filter');
      filter.innerHTML = `<span class="tu-filter__swatch" aria-hidden="true"></span><span class="tu-filter__name"></span><span class="tu-filter__next">${icon('next')}</span>`;
      filterBox.append(el('p', 'tu-caption', 'Filter'), filter);
      this._filterBtn = filter;
      this._filterName = filter.querySelector('.tu-filter__name');
      parts.push(filterBox);
    }

    const back = button('tu-back', { action: 'back' });
    back.innerHTML = `${icon('back')}<span class="tu-back__label">Back to mirror</span>`;
    back._label = back.querySelector('.tu-back__label');
    back._labels = { normal: 'Back to mirror', confirm: 'Hold to leave' };
    parts.push(back);

    panel.append(...parts);

    const handle = button('tu-handle', { action: 'open' });
    handle.innerHTML = icon('hanger');
    handle.setAttribute('aria-label', 'Show outfits');

    const hint = el('p', 'tu-hint', '');
    hint.setAttribute('role', 'status');

    const hand = el('div', 'tu-hand');
    hand.setAttribute('aria-hidden', 'true');
    hand.innerHTML = '<svg viewBox="0 0 100 100">'
      + '<circle class="tu-hand__disc" cx="50" cy="50" r="46"/>'
      + '<circle class="tu-hand__track" cx="50" cy="50" r="40"/>'
      + '<circle class="tu-hand__progress" cx="50" cy="50" r="40" pathLength="1" transform="rotate(-90 50 50)"/>'
      + '<circle class="tu-hand__dot" cx="50" cy="50" r="10"/></svg>';

    root.append(panel, handle, hint, hand);
    this._container.append(root);

    this._root = root;
    this._panel = panel;
    this._back = back;
    this._hint = hint;
    this._hand = hand;
    this._ringEl = hand.querySelector('.tu-hand__progress');
  }

  _bind() {
    const { signal } = this._ac;
    this._root.addEventListener('click', e => this._onClick(e), { signal });
    document.addEventListener('keydown', e => this._onKey(e), { signal });
    const passive = { passive: true, capture: true, signal };
    window.addEventListener('pointermove', e => this._onPointerMove(e), passive);
    window.addEventListener('pointerdown', () => this._input(), passive);
    window.addEventListener('wheel', () => this._input(), passive);
    this._resize = new ResizeObserver(() => { this._dirty = true; });
    this._resize.observe(this._root);
  }

  // ---------- Remembering the last outfit and filter ----------

  // An outfit or filter named in the page URL wins: tests and dev links must get exactly what they ask for.
  _restore() {
    let params;
    try { params = new URLSearchParams(location.search); } catch { params = new URLSearchParams(); }
    if (['top', 'bottom', 'shoes', 'fit', 'filter', 'remember'].some(k => params.has(k))) return;
    const saved = readStore();
    if (!saved) return;
    const change = {};
    for (const cat of CATEGORIES) {
      if (!(cat.field in saved)) continue;
      const id = saved[cat.field];
      if (id === null) change[cat.field] = null;
      else if (this._catalog.some(i => i && i.id === id && i.category === cat.key && i.available !== false)) change[cat.field] = id;
    }
    if (FITS.some(f => f.key === saved.fit)) change.fit = saved.fit;
    if (Object.keys(change).length) this._call('setOutfit', change);
    if (saved.filter && this._filters.some(f => f.id === saved.filter)) this._call('setFilter', saved.filter);
  }

  _remember() {
    writeStore({ top: this._outfit.top ?? null, bottom: this._outfit.bottom ?? null, shoes: this._outfit.shoes ?? null, fit: this._outfit.fit ?? null, filter: this._filter ?? null });
  }

  // ---------- Input ----------

  _call(name, ...args) {
    try {
      return this._c[name]?.(...args);
    } catch (err) {
      console.error(`[tryon-ui] controller.${name} failed:`, err);
      return undefined;
    }
  }

  _onClick(e) {
    const target = e.target.closest?.('[data-action]');
    if (!target || !this._root.contains(target)) return;
    this._input();
    this._perform(target);
    // Mouse and touch leave no focus ring behind. A click from the keyboard (detail 0) keeps its place.
    if (e.detail > 0) target.blur();
  }

  _onKey(e) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    switch (key) {
      case 'Escape':
      case 'Backspace':
        e.preventDefault();
        this._call('exit');
        return;
      case 'ArrowLeft':
      case 'ArrowRight':
        e.preventDefault();
        if (!e.repeat) {
          this._input();
          this._stepItem(key === 'ArrowRight' ? 1 : -1);
        }
        return;
      case 'ArrowUp':
      case 'ArrowDown':
        e.preventDefault();
        if (!e.repeat) {
          this._input();
          this._stepCategory(key === 'ArrowDown' ? 1 : -1);
        }
        return;
      case 'f':
        if (!e.repeat) {
          this._input();
          this._stepFit();
        }
        return;
      case 'l':
        if (!e.repeat && this._filters.length) {
          this._input();
          this._stepFilter();
        }
        return;
      case 'h':
        if (!e.repeat) this._togglePanel();
        return;
      case 'd':
        if (!e.repeat) this._toggleDev();
        return;
      case 'Tab':
        this._input(); // the panel is inert while hidden, so tabbing has to bring it back first
        return;
      default:
    }
  }

  // Layout changes under a resting cursor fire synthetic moves, so only real travel counts as input.
  _onPointerMove(e) {
    if (e.pointerType === 'touch') return;
    const moved = Math.abs(e.screenX - this._pointerX) + Math.abs(e.screenY - this._pointerY);
    if (moved < 3) return; // false for the very first event, which has nothing to compare with
    this._pointerX = e.screenX;
    this._pointerY = e.screenY;
    this._input();
  }

  _input() {
    this._idleMs = 0;
    if (this._panelState !== 'open' && !this._rec) this._setPanel('open');
  }

  _setPanel(state) {
    if (state === this._panelState) return;
    this._panelState = state;
    this._root.dataset.panel = state;
    this._panel.inert = state !== 'open';
    if (state === 'open') {
      this._idleMs = 0;
      this._armMs = ARM_MS;
    } else {
      this._clearTarget();
    }
  }

  _togglePanel() {
    this._setPanel(this._panelState === 'open' ? 'off' : 'open');
  }

  _perform(target) {
    const data = target.dataset;
    switch (data.action) {
      case 'tab':
        this._setCategory(data.cat);
        break;
      case 'item':
        this._pick(data.cat, data.id || null);
        break;
      case 'fit':
        this._setFit(data.fit);
        break;
      case 'filter':
        this._stepFilter();
        break;
      case 'back':
        this._call('exit');
        break;
      case 'more': {
        const { list } = this._cats[this._category];
        list.scrollBy({ top: Number(data.dir) * list.clientHeight * 0.8, behavior: 'smooth' });
        break;
      }
      case 'open':
        this._setPanel('open');
        break;
      case 'source':
        this._call('setSource', data.source);
        this._renderDevSource();
        break;
      case 'dev':
        this._toggleDev();
        break;
      case 'record':
        this._startRecording();
        break;
      case 'record-cancel':
        this._endRecording();
        break;
      default:
    }
  }

  _setCategory(key) {
    if (key === this._category || !this._cats[key]) return;
    const prev = this._cats[this._category];
    const next = this._cats[key];
    prev.tab.setAttribute('aria-selected', 'false');
    prev.list.classList.remove('is-active');
    next.tab.setAttribute('aria-selected', 'true');
    next.list.classList.add('is-active');
    this._category = key;
    this._root.dataset.cat = key;
    this._dirty = true;
  }

  _stepCategory(delta) {
    const keys = CATEGORIES.map(c => c.key);
    const at = keys.indexOf(this._category);
    this._setCategory(keys[(at + delta + keys.length) % keys.length]);
  }

  _pick(catKey, id) {
    const cat = this._cats[catKey];
    if (!cat) return;
    this._call('setOutfit', { [cat.field]: id });
    this._syncOutfit();
    this._remember();
  }

  _stepItem(delta) {
    const cat = this._cats[this._category];
    const count = cat.options.length;
    if (!count) return;
    const at = cat.options.findIndex(o => o.id === this._outfit[cat.field]);
    const next = at < 0 ? (delta > 0 ? 0 : count - 1) : (at + delta + count) % count;
    this._pick(cat.key, cat.options[next].id);
    cat.options[next].el.scrollIntoView({ block: 'nearest' });
  }

  _setFit(fit) {
    this._call('setOutfit', { fit });
    this._syncOutfit();
    this._remember();
  }

  _stepFit() {
    const at = FITS.findIndex(f => f.key === this._outfit.fit);
    this._setFit(FITS[(at + 1) % FITS.length].key);
  }

  _stepFilter() {
    if (!this._filters.length) return;
    const at = this._filters.findIndex(f => f.id === this._filter);
    this._call('setFilter', this._filters[(at + 1) % this._filters.length].id);
    this._syncFilter();
    this._remember();
  }

  // The engine holds the truth. This reads it back and flips only what differs, so an outfit set from anywhere shows here.
  _syncOutfit() {
    const outfit = this._call('getOutfit') ?? {};
    for (const key of Object.keys(this._cats)) {
      const cat = this._cats[key];
      const id = outfit[cat.field] ?? null;
      if (id === this._outfit[cat.field]) continue;
      for (const option of cat.options) {
        const on = option.id === id;
        if ((option.el.getAttribute('aria-pressed') === 'true') !== on) option.el.setAttribute('aria-pressed', String(on));
      }
      this._outfit[cat.field] = id;
    }
    const fit = outfit.fit ?? null;
    if (fit !== this._outfit.fit) {
      for (const [key, b] of this._fitButtons) b.setAttribute('aria-pressed', String(key === fit));
      this._outfit.fit = fit;
    }
  }

  _syncFilter() {
    if (!this._filterBtn) return;
    const raw = this._call('getFilter');
    const id = raw == null ? (this._filters[0]?.id ?? null) : String(raw);
    if (id === this._filter) return;
    this._filter = id;
    const f = this._filters.find(x => x.id === id);
    setText(this._filterName, f ? f.label : '–');
    this._filterBtn.dataset.filter = id ?? '';
  }

  // ---------- Every frame ----------

  _tick(dtMs) {
    const dt = Math.min(Math.max(Number(dtMs) || 0, 0), 250);

    if (this._panelState === 'open') {
      this._idleMs += dt;
      if (this._idleMs >= IDLE_HIDE_MS) this._setPanel('idle');
    }

    if (this._dirty) this._measure();

    this._pollMs += dt;
    if (this._pollMs >= POLL_MS) {
      const elapsed = this._pollMs;
      this._pollMs = 0;
      this._poll(elapsed);
    }

    if (this._rec) this._tickRecording(dt);
    this._tickHands(dt);
  }

  _poll(elapsed) {
    this._syncOutfit();
    this._syncFilter();
    const stats = this._call('getStats') ?? null;
    this._tickGuide(elapsed, stats);
    if (this._devOpen) this._renderDev(stats ?? {});
  }

  // ---------- Framing guide: what the camera sees, in one quiet line ----------

  _framingKind(stats) {
    const f = this._framing;
    if (stats && stats.noSignal) return 'signal'; // no frames at all, so "Move into view" would be wrong
    if (f) {
      if (!f.person) return 'nobody';
      if (!f.shoulders) return '';
      const wearsBottom = this._outfit.bottom != null;
      const wearsShoes = this._outfit.shoes != null;
      if ((wearsBottom || wearsShoes) && (!f.hips || !f.knees)) return 'legs';
      if (wearsShoes && !f.ankles) return 'feet';
      return '';
    }
    return stats && stats.personVisible === false ? 'nobody' : '';
  }

  _tickGuide(elapsed, stats) {
    if (!this._c.getFraming) this._framing = null;
    const kind = this._rec ? '' : this._framingKind(stats);
    if (kind === this._guideKind) this._guideKindMs += elapsed;
    else {
      this._guideKind = kind;
      this._guideKindMs = 0;
    }
    // A line that ran its full time stays away until the framing has been something else for a while.
    if (this._guideSpent && kind !== this._guideSpent && this._guideKindMs >= GUIDE_REARM_MS) this._guideSpent = '';

    let want = this._guideShown;
    if (this._guideShown) {
      this._guideShownMs += elapsed;
      if (kind !== this._guideShown && this._guideKindMs >= GUIDE_CLEAR_MS) want = '';
      if (this._guideShownMs >= GUIDE_MAX_MS) {
        this._guideSpent = this._guideShown;
        want = '';
      }
    }
    if (!want && kind && kind !== this._guideSpent) {
      const need = kind === 'nobody' ? GUIDE_NOBODY_MS : GUIDE_FRAMING_MS;
      if (this._guideKindMs >= need) want = kind;
    }
    if (want !== this._guideShown) {
      this._guideShown = want;
      this._guideShownMs = 0;
      if (want) setText(this._hint, want === 'signal' ? 'Camera not connected' : want === 'nobody' ? 'Move into view' : want === 'legs' ? 'Step back so your legs show' : 'Step back so your feet show');
      this._hint.classList.toggle('is-on', Boolean(want));
    }
  }

  // ---------- Measuring: everything hit-testing needs, cached in screen pixels ----------

  _measure() {
    this._dirty = false;
    const rootBox = this._root.getBoundingClientRect();
    this._w = rootBox.width;
    this._h = rootBox.height;
    this._u = Math.min(this._w, this._h) / 100;

    // offset* ignores the slide transform. The difference from the live rect takes it out of every box below, so these
    // are the panel's open position even when it is hidden or moving.
    const panel = this._panel;
    const live = panel.getBoundingClientRect();
    const shiftX = live.left - rootBox.left - panel.offsetLeft;
    const shiftY = live.top - rootBox.top - panel.offsetTop;
    this._box = {
      l: panel.offsetLeft,
      t: panel.offsetTop,
      r: panel.offsetLeft + panel.offsetWidth,
      b: panel.offsetTop + panel.offsetHeight,
    };

    const cat = this._cats[this._category];
    const { list } = cat;
    const canUp = list.scrollTop > 1;
    const canDown = list.scrollTop + list.clientHeight < list.scrollHeight - 1;
    if (this._moreUp.hidden === canUp) this._moreUp.hidden = !canUp;
    if (this._moreDown.hidden === canDown) this._moreDown.hidden = !canDown;

    const toBox = (node, target, clip) => {
      const r = node.getBoundingClientRect();
      let top = r.top;
      let bottom = r.bottom;
      if (clip) {
        top = Math.max(top, clip.top);
        bottom = Math.min(bottom, clip.bottom);
        if (bottom - top < 8) return;
      }
      this._targets.push({
        el: node,
        action: target,
        l: r.left - rootBox.left - shiftX,
        r: r.right - rootBox.left - shiftX,
        t: top - rootBox.top - shiftY,
        b: bottom - rootBox.top - shiftY,
      });
    };

    this._targets = [];
    if (canUp) toBox(this._moreUp, 'more');
    if (canDown) toBox(this._moreDown, 'more');
    for (const key of Object.keys(this._cats)) toBox(this._cats[key].tab, 'tab');
    const listBox = list.getBoundingClientRect();
    for (const option of cat.options) toBox(option.el, 'item', listBox);
    if (!cat.noFit) for (const b of this._fitButtons.values()) toBox(b, 'fit');
    if (this._filterBtn) toBox(this._filterBtn, 'filter');
    toBox(this._back, 'back');

    // The tracked element may have moved or gone with the category.
    if (this._target) {
      const same = this._targets.find(t => t.el === this._target.el);
      if (same) this._target = same;
      else this._clearTarget();
    }
  }

  // ---------- Hands ----------

  _track(side, raw, dt) {
    const track = this._tracks[side];
    const good = raw && Number.isFinite(raw.x) && Number.isFinite(raw.y) && (raw.conf ?? 0) >= MIN_HAND_CONF;
    if (!good) {
      if (track) {
        track.lostMs += dt;
        if (track.lostMs > HAND_LOST_MS) this._tracks[side] = null;
      }
      return;
    }
    const px = raw.x * this._w;
    const py = raw.y * this._h;
    if (!track) {
      this._tracks[side] = { x: px, y: py, speed: 0, conf: raw.conf, lostMs: 0 };
      return;
    }
    const a = 1 - Math.exp(-dt / HAND_SMOOTH_MS);
    const nx = track.x + (px - track.x) * a;
    const ny = track.y + (py - track.y) * a;
    const speed = (Math.hypot(nx - track.x, ny - track.y) / Math.max(dt, 1)) * (10 / this._u); // short sides per second
    track.speed += (speed - track.speed) * Math.min(1, dt / 120);
    track.x = nx;
    track.y = ny;
    track.conf = raw.conf;
    track.lostMs = 0;
  }

  // Body travel, with hysteresis: walking starts above WALK_START_MPS and ends only after STILL_AFTER_WALK_MS under WALK_STOP_MPS.
  _readFraming(elapsed) {
    if (typeof this._c.getFraming !== 'function') { this._framing = null; return; }
    const f = this._call('getFraming') ?? null;
    this._framing = f;
    const v = f && f.person && Number.isFinite(f.speed) ? f.speed : 0;
    this._speed += (v - this._speed) * Math.min(1, elapsed / 200);
    if (this._speed > WALK_START_MPS) {
      this._walking = true;
      this._stillMs = 0;
    } else if (this._speed < WALK_STOP_MPS) {
      this._stillMs += elapsed;
      if (this._stillMs >= STILL_AFTER_WALK_MS) this._walking = false;
    } else {
      this._stillMs = 0;
    }
  }

  // The panel's own area, open to the right edge of the screen, plus a small margin so the dot shows just before arrival.
  _inRegion(track) {
    const m = this._u * 1.5;
    const box = this._box;
    return track.x >= box.l - m && track.x <= this._w + m && track.y >= box.t - m && track.y <= box.b + m;
  }

  _chooseHand() {
    const current = this._activeSide && this._tracks[this._activeSide];
    if (current && this._inRegion(current)) return;
    let best = null;
    for (const side of ['left', 'right']) {
      const track = this._tracks[side];
      if (track && this._inRegion(track) && (!best || track.conf > this._tracks[best].conf)) best = side;
    }
    if (best !== this._activeSide) {
      this._activeSide = best;
      this._regionMs = 0;
      this._woke = false;
      this._clearTarget();
    }
  }

  // Why this hand does not count as a deliberate choice right now, or '' if it does. Body checks need getFraming(); an
  // engine without it gets the hand-only checks.
  _gateFor(hand) {
    if (this._rec) return 'recording';
    if (hand.speed > MAX_DWELL_SPEED) return 'moving';
    const f = this._framing;
    if (!f) return '';
    if (!f.person) return 'person';
    if (this._walking) return 'walking';
    if (Number.isFinite(f.facing) && Math.abs(f.facing) > MAX_FACING_DEG) return 'turned';
    const hx = hand.x / this._w;
    const hy = hand.y / this._h;
    if (Number.isFinite(f.x) && Number.isFinite(f.halfW) && Math.abs(hx - f.x) < AWAY_FROM_BODY * f.halfW) return 'body';
    if (Number.isFinite(f.hipY) && Number.isFinite(f.shoulderY) && f.hipY > f.shoulderY
      && hy > f.hipY - ABOVE_WAIST * (f.hipY - f.shoulderY)) return 'low';
    // Both hands up is a stretch or a pose, not a choice.
    const other = this._tracks[this._activeSide === 'left' ? 'right' : 'left'];
    if (other && Number.isFinite(f.shoulderY) && other.y / this._h < f.shoulderY && hy < f.shoulderY) return 'both';
    return '';
  }

  _needFor(target) {
    if (this._isDanger(target)) return this._confirm ? CONFIRM_MS : DWELL_DANGER_MS;
    return DWELL_MS;
  }

  _isDanger(target) {
    return target.action === 'back' || (target.action === 'item' && !target.el.dataset.id);
  }

  _tickHands(dt) {
    if (this._rec) {
      // A guided recording asks for raised and crossed arms: hands-free is off until it ends.
      this._showHand(false);
      this._activeSide = null;
      return;
    }
    this._cooldownMs = Math.max(0, this._cooldownMs - dt);
    this._armMs = Math.max(0, this._armMs - dt);
    if (this._firedMs > 0) {
      this._firedMs -= dt;
      if (this._firedMs <= 0) this._hand.classList.remove('is-fired');
    }

    this._handPollMs += dt;
    if (this._activeSide || this._handPollMs >= HAND_POLL_IDLE_MS) {
      const elapsed = this._handPollMs;
      this._handPollMs = 0;
      this._readFraming(elapsed);
      const hands = this._call('getHands');
      this._track('left', hands?.left, elapsed);
      this._track('right', hands?.right, elapsed);
      this._chooseHand();
    }

    const hand = this._activeSide ? this._tracks[this._activeSide] : null;
    if (!hand) {
      this._showHand(false);
      return;
    }

    this._regionMs += dt;
    this._placeHand(hand.x, hand.y);
    this._showHand(true);
    const gate = this._gateFor(hand);
    this._gate = gate;

    if (this._panelState !== 'open') {
      // Walking past the mirror does not pull the panel out; a hand held there does.
      if (!this._woke && this._regionMs >= WAKE_MS && gate !== 'walking' && gate !== 'recording') {
        this._woke = true;
        this._input();
      }
      this._showBlocked(true);
      return;
    }
    this._woke = true; // already here when the panel opened some other way: leaving and coming back is what wakes it next

    if (this._regionMs < HAND_HOLD_CAP_MS && !gate) this._idleMs = 0;

    if (this._armMs > 0 || this._cooldownMs > 0) {
      this._clearTarget();
      this._showBlocked(true);
      return;
    }

    const target = this._findTarget(hand.x, hand.y);
    if (target?.el !== this._targetEl) this._setTarget(target);
    if (!target) {
      this._showBlocked(Boolean(gate));
      return;
    }

    this._target = target;
    // Progress only while every check passes; anything else drains it twice as fast as it filled.
    this._dwellMs = gate ? Math.max(0, this._dwellMs - 2 * dt) : this._dwellMs + dt;
    if (this._confirm && this._dwellMs <= 0) this._setConfirm(false);
    const need = this._needFor(target);
    this._showBlocked(Boolean(gate) && this._dwellMs <= 0);
    this._setRing(this._dwellMs / need);
    this._showRing(this._dwellMs >= RING_SHOW_MS);
    if (this._dwellMs >= need) {
      if (this._isDanger(target) && !this._confirm) {
        // First hold done: the control asks for a second one, and the ring starts again in the confirm style.
        this._setConfirm(true);
        this._dwellMs = 0;
        this._setRing(0);
      } else {
        this._fire(target);
      }
    }
  }

  _fire(target) {
    this._idleMs = 0;
    this._regionMs = 0;
    this._cooldownMs = COOLDOWN_MS;
    this._clearTarget();
    this._hand.classList.add('is-fired');
    this._firedMs = 320;
    this._perform(target.el); // last: "back" destroys this object
  }

  _isActionable(target) {
    const data = target.el.dataset;
    switch (target.action) {
      case 'tab': return data.cat !== this._category;
      case 'item': return (data.id || null) !== this._outfit[this._cats[data.cat].field];
      case 'fit': return data.fit !== this._outfit.fit;
      default: return true;
    }
  }

  _findTarget(x, y) {
    // Stickier on the way out than on the way in, so tracker noise on a card's edge cannot restart the ring.
    const current = this._target;
    if (current && this._isActionable(current)) {
      const m = this._u * 1.2;
      if (x >= current.l - m && x <= current.r + m && y >= current.t - m && y <= current.b + m) return current;
    }
    for (const target of this._targets) {
      if (x >= target.l && x <= target.r && y >= target.t && y <= target.b && this._isActionable(target)) return target;
    }
    return null;
  }

  _setTarget(target) {
    this._setConfirm(false);
    this._targetEl?.classList.remove('is-hand');
    this._target = target;
    this._targetEl = target?.el ?? null;
    this._targetEl?.classList.add('is-hand');
    this._dwellMs = 0;
    this._setRing(0);
    this._showRing(false);
  }

  // The confirm stage of Clear and Back: the control says what a second hold will do, and the ring changes colour.
  _setConfirm(on) {
    if (on === this._confirm) return;
    this._confirm = on;
    const node = this._targetEl;
    if (node) {
      node.classList.toggle('is-confirm', on);
      if (node._label && node._labels) setText(node._label, on ? node._labels.confirm : node._labels.normal);
    }
    if (on !== this._confirmShown) {
      this._confirmShown = on;
      this._hand.classList.toggle('is-confirm', on);
    }
  }

  _showRing(on) {
    if (on === this._dwellShown) return;
    this._dwellShown = on;
    this._hand.classList.toggle('is-dwell', on);
  }

  // A hand the panel sees but will not act on (walking, turned away, both arms up): a dimmed dot, no ring.
  _showBlocked(on) {
    if (on === this._blockShown) return;
    this._blockShown = on;
    this._hand.classList.toggle('is-blocked', on);
  }

  _clearTarget() {
    if (this._target || this._targetEl) this._setTarget(null);
  }

  _setRing(progress) {
    const p = Math.round(Math.min(progress, 1) * 100) / 100;
    if (p === this._ring) return;
    this._ring = p;
    this._ringEl.style.strokeDashoffset = String(1 - p);
  }

  _placeHand(x, y) {
    if (Math.abs(x - this._handX) < 0.5 && Math.abs(y - this._handY) < 0.5) return;
    this._handX = x;
    this._handY = y;
    this._hand.style.transform = `translate3d(${x.toFixed(1)}px,${y.toFixed(1)}px,0)`;
  }

  _showHand(on) {
    if (!on) {
      this._clearTarget();
      this._showBlocked(false);
    }
    if (on === this._handShown) return;
    this._handShown = on;
    this._hand.classList.toggle('is-on', on);
  }

  // ---------- Dev overlay ----------

  _toggleDev() {
    this._devOpen = !this._devOpen;
    if (this._devOpen && !this._dev) this._buildDev();
    if (this._dev) this._dev.root.hidden = !this._devOpen;
    if (this._devOpen) {
      this._renderDev(this._call('getStats') ?? {});
      this._loadSources();
    }
  }

  _buildDev() {
    const root = el('aside', 'tu-dev');
    root.setAttribute('aria-label', 'Developer overlay');
    root.hidden = true;

    const grid = el('dl', 'tu-dev__stats');
    const rows = DEV_ROWS.map(row => {
      const wrap = el('div', 'tu-dev__row');
      const value = el('dd', '', '–');
      wrap.append(el('dt', '', row.label), value);
      grid.append(wrap);
      return { value, read: row.value };
    });

    const sources = el('div', 'tu-dev__sources');

    // Guided test recording: only ever started from here, by hand. The server copies the live stream to
    // recordings/<name>.smb on the mirror (server/recorder.py).
    const record = button('tu-source tu-dev__record', { action: 'record' });
    record.innerHTML = `${icon('rec')}<span>Record test clip</span>`;
    const recordNote = el('p', 'tu-dev__note', '');

    root.append(grid, el('p', 'tu-caption', 'Source'), sources, el('p', 'tu-caption', 'Test recording'), record, recordNote);
    this._root.append(root);
    this._dev = { root, rows, sources, buttons: new Map(), record, recordNote, live: undefined };
  }

  async _loadSources() {
    const token = ++this._devToken;
    let names = [];
    try {
      names = (await this._c.listSources?.()) ?? [];
    } catch (err) {
      console.error('[tryon-ui] listSources failed:', err);
    }
    if (this._destroyed || token !== this._devToken) return;
    // The camera is always a way back, and the current source always shows, whatever the list said.
    const all = [...new Set(['camera', ...(Array.isArray(names) ? names : []), this._call('getSource')])].filter(Boolean);
    const { sources } = this._dev;
    const buttons = new Map();
    const nodes = all.map(name => {
      const b = button('tu-source', { action: 'source', source: name }, sourceLabel(name));
      b.setAttribute('aria-pressed', 'false');
      buttons.set(name, b);
      return b;
    });
    sources.replaceChildren(...nodes);
    this._dev.buttons = buttons;
    this._shownSource = undefined;
    this._renderDevSource();
  }

  _renderDev(stats) {
    for (const row of this._dev.rows) setText(row.value, row.read(stats));
    this._renderDevSource();
    const live = Boolean(this._call('isLive'));
    if (live !== this._dev.live) {
      this._dev.live = live;
      this._dev.record.disabled = !live;
      setText(this._dev.recordNote, live
        ? `${RECORD_SECONDS} s, guided on screen. Saved on the mirror in recordings/.`
        : 'Needs the live stream from the mirror server.');
    }
  }

  _renderDevSource() {
    if (!this._dev) return;
    const current = this._call('getSource');
    if (current === this._shownSource) return;
    this._dev.buttons.get(this._shownSource)?.setAttribute('aria-pressed', 'false');
    this._dev.buttons.get(current)?.setAttribute('aria-pressed', 'true');
    this._shownSource = current;
  }

  // ---------- Guided test recording ----------

  _startRecording() {
    if (this._rec || !this._call('isLive')) return;
    if (this._devOpen) this._toggleDev();
    const box = el('section', 'tu-rec');
    box.setAttribute('role', 'status');
    box.innerHTML = '<p class="tu-rec__badge"><span class="tu-rec__dot"></span><span class="tu-rec__state"></span></p>'
      + '<p class="tu-rec__title"></p><p class="tu-rec__detail"></p>'
      + '<div class="tu-rec__bar"><span class="tu-rec__fill"></span></div><p class="tu-rec__step"></p>';
    const cancel = button('tu-rec__cancel', { action: 'record-cancel' }, 'Cancel');
    box.append(cancel);
    this._root.append(box);
    this._rec = {
      box, cancel, step: -1, stepMs: 0, name: recordingName(), sent: false, failed: false,
      state: box.querySelector('.tu-rec__state'),
      title: box.querySelector('.tu-rec__title'),
      detail: box.querySelector('.tu-rec__detail'),
      fill: box.querySelector('.tu-rec__fill'),
      stepText: box.querySelector('.tu-rec__step'),
      shownPct: -1,
    };
    // The person needs to be seen whole, and no arm movement below may select anything (hands-free is off meanwhile).
    this._setPanel('off');
    this._clearTarget();
    this._nextStep();
  }

  _nextStep() {
    const rec = this._rec;
    rec.step++;
    rec.stepMs = 0;
    const step = RECORD_STEPS[rec.step];
    if (!step) {
      this._endRecording();
      return;
    }
    if (step.record && !rec.sent) {
      rec.sent = Boolean(this._call('sendCommand', { cmd: 'record', seconds: RECORD_SECONDS, name: rec.name }));
      if (!rec.sent) {
        rec.failed = true;
        rec.step = RECORD_STEPS.length - 2; // straight to "Done", which says it failed
        this._nextStep();
        return;
      }
    }
    const recorded = RECORD_STEPS.filter(s => s.record || (!s.countdown && !s.done));
    const index = recorded.indexOf(step);
    rec.box.dataset.phase = step.countdown ? 'ready' : step.done ? 'done' : 'rec';
    setText(rec.title, step.done && rec.failed ? 'Not recorded' : step.title);
    setText(rec.detail, step.done
      ? (rec.failed ? 'The mirror server did not take the command.' : `Saved as ${rec.name}`)
      : step.detail);
    setText(rec.state, step.countdown ? 'Get ready' : step.done ? (rec.failed ? 'Stopped' : 'Saved') : 'Recording');
    setText(rec.stepText, index >= 0 ? `Step ${index + 1} of ${recorded.length}` : '');
    rec.cancel.hidden = !step.countdown;
    rec.shownPct = -1;
  }

  _tickRecording(dt) {
    const rec = this._rec;
    const step = RECORD_STEPS[rec.step];
    if (!step) return;
    rec.stepMs += dt;
    if (step.countdown) {
      const left = Math.max(1, Math.ceil((step.ms - rec.stepMs) / 1000));
      setText(rec.detail, `Recording starts in ${left}`);
    }
    const pct = Math.min(100, Math.round((rec.stepMs / step.ms) * 100));
    if (pct !== rec.shownPct) {
      rec.shownPct = pct;
      rec.fill.style.transform = `scaleX(${pct / 100})`;
    }
    if (rec.stepMs >= step.ms) this._nextStep();
  }

  _endRecording() {
    const rec = this._rec;
    if (!rec) return;
    this._rec = null;
    rec.box.remove();
    this._input();
  }
}
