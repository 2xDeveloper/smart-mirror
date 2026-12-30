// Procedural tiling maps, 256x256, made on first use (a new material costs one map, tens of ms on a Pi).
// Fabric map: RG normal offsets, B mottle (low-frequency unevenness), A 255. Fold maps: RG wrinkle gradients (run across the limb),
// BA drape gradients (run along it); a second map holds the matching heights (R wrinkle, G drape, 0.5 = flat) for fold cavities.

function tileNoise(period, seed) {
  // Value noise lattice with wraparound.
  const n = period[0] * period[1];
  const lat = new Float32Array(n);
  let s = seed >>> 0;
  for (let i = 0; i < n; i++) { s = (s * 1664525 + 1013904223) >>> 0; lat[i] = s / 4294967296; }
  const px = period[0], py = period[1];
  return (u, v) => {
    const x = u * px, y = v * py;
    const ix = x | 0, iy = y | 0;
    let fx = x - ix, fy = y - iy;
    fx = fx * fx * (3 - 2 * fx); fy = fy * fy * (3 - 2 * fy);
    const x1 = (ix + 1) % px, y1 = (iy + 1) % py, x0 = ix % px, y0 = iy % py;
    const a = lat[y0 * px + x0], b = lat[y0 * px + x1], c = lat[y1 * px + x0], d = lat[y1 * px + x1];
    return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy;
  };
}

// Tiling cellular noise: distance to the nearest of n jittered points on a wrapped grid (leather pebbles).
function tileCells(cells, seed) {
  const pts = new Float32Array(cells * cells * 2);
  let s = seed >>> 0;
  const r = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
  for (let i = 0; i < cells * cells; i++) { pts[i * 2] = r(); pts[i * 2 + 1] = r(); }
  return (u, v) => {
    const x = u * cells, y = v * cells;
    const ix = Math.floor(x), iy = Math.floor(y);
    let best = 9;
    for (let oy = -1; oy <= 1; oy++) for (let ox = -1; ox <= 1; ox++) {
      const cx = ix + ox, cy = iy + oy;
      const wx = ((cx % cells) + cells) % cells, wy = ((cy % cells) + cells) % cells;
      const k = (wy * cells + wx) * 2;
      const dx = cx + pts[k] - x, dy = cy + pts[k + 1] - y;
      const d = dx * dx + dy * dy;
      if (d < best) best = d;
    }
    return Math.sqrt(best);
  };
}

function heightsToBytes(h, S, strength, out, offset, stride) {
  for (let y = 0; y < S; y++) {
    const y0 = ((y + S - 1) % S) * S, y1 = ((y + 1) % S) * S, yy = y * S;
    for (let x = 0; x < S; x++) {
      const x0 = (x + S - 1) % S, x1 = (x + 1) % S;
      const dx = (h[yy + x1] - h[yy + x0]) * strength;
      const dy = (h[y1 + x] - h[y0 + x]) * strength;
      const p = (yy + x) * stride + offset;
      out[p] = Math.max(0, Math.min(255, 127.5 + dx * 127.5));
      out[p + 1] = Math.max(0, Math.min(255, 127.5 + dy * 127.5));
    }
  }
}

const S = 256;
let shared = null;
function noises() {
  if (!shared) {
    shared = {
      mottleA: tileNoise([24, 24], 91), mottleB: tileNoise([64, 96], 7), slub: tileNoise([6, 128], 13),
      fine: tileNoise([128, 128], 3), fuzzA: tileNoise([96, 96], 41), fuzzB: tileNoise([32, 32], 43),
      cells: tileCells(40, 77), cellsB: tileCells(90, 78),
    };
  }
  return shared;
}

// Fabric recipes: height(x, y, u, v) and mottle(u, v) (0..1), plus normal strength.
const RECIPES = {
  // Cotton knit (jersey): fine, almost invisible at camera scale, soft unevenness.
  cotton: (n) => ({
    h: (x, y, u, v) => Math.sin((x * Math.PI * 2) / 4) * Math.sin((y * Math.PI * 2) / 4) * 0.5 + (n.fine(u, v) - 0.5),
    m: (u, v) => 0.5 * n.mottleA(u, v) + 0.5 * n.mottleB(u, v), k: 0.8,
  }),
  // Denim: diagonal twill lines, slubby vertical threads, mottled wear.
  denim: (n) => ({
    h: (x, y, u, v) => Math.sin(((x + y) * Math.PI * 2) / 4) * 0.6 + (n.slub(u, v) - 0.5) * 0.8 + (n.fine(u, v) - 0.5) * 0.4,
    m: (u, v, x, y) => 0.45 * n.mottleA(u, v) + 0.25 * n.slub(u, v) + 0.2 * n.mottleB(u, v) + 0.1 * (Math.sin(((x + y) * Math.PI * 2) / 4) * 0.5 + 0.5), k: 1,
  }),
  // Cotton twill (chinos, cargo): finer diagonal, quieter.
  twill: (n) => ({
    h: (x, y, u, v) => Math.sin(((x + y) * Math.PI * 2) / 3.2) * 0.5 + (n.fine(u, v) - 0.5) * 0.4,
    m: (u, v) => 0.6 * n.mottleA(u, v) + 0.4 * n.mottleB(u, v), k: 0.8,
  }),
  // Canvas: plain over-under weave with slubs.
  canvas: (n) => ({
    h: (x, y, u, v) => Math.sin((x * Math.PI * 2) / 4) * 0.45 + Math.sin((y * Math.PI * 2) / 4) * 0.45 + (n.slub(u, v) - 0.5) * 0.5,
    m: (u, v) => 0.5 * n.mottleA(u, v) + 0.5 * n.slub(u, v), k: 0.9,
  }),
  // Oxford: 2x2 basket weave and two-tone flecks.
  oxford: (n) => ({
    h: (x, y, u, v) => (((x >> 1) + (y >> 1)) & 1 ? Math.sin((x * Math.PI) / 2) : Math.sin((y * Math.PI) / 2)) * 0.4 + (n.fine(u, v) - 0.5) * 0.5,
    m: (u, v) => 0.4 * n.mottleB(u, v) + 0.6 * n.fine(u, v), k: 0.6,
  }),
  // Fleece / brushed back: soft, low fuzz, faint pilling.
  fleece: (n) => ({
    h: (x, y, u, v) => (n.fuzzA(u, v) - 0.5) * 0.9 + (n.fuzzB(u, v) - 0.5) * 0.5,
    m: (u, v) => 0.55 * n.mottleA(u, v) + 0.45 * n.fuzzB(u, v), k: 0.5,
  }),
  // Rib knit (cuffs, hems, collars, knits): vertical ribs.
  rib: (n) => ({
    h: (x, y, u, v) => Math.sin((x * Math.PI * 2) / 5) * 0.8 + (n.fine(u, v) - 0.5) * 0.3,
    m: (u, v) => 0.5 * n.mottleA(u, v) + 0.5 * n.mottleB(u, v), k: 1,
  }),
  // Leather: pebble grain from a cellular pattern.
  leather: (n) => ({
    h: (x, y, u, v) => -0.8 * Math.min(1, n.cells(u, v) * 1.6) - 0.3 * Math.min(1, n.cellsB(u, v) * 1.8),
    m: (u, v) => 0.6 * n.mottleA(u, v) + 0.4 * n.mottleB(u, v), k: 1.4,
  }),
  // Engineered mesh (runners): diamond open weave, holes read darker.
  mesh: () => ({
    h: (x, y) => { const a = Math.abs(((x + y) % 8) - 4) / 4, b = Math.abs(((x - y + 256) % 8) - 4) / 4; return Math.min(a, b) * 1.6 - 0.8; },
    m: (u, v, x, y) => { const a = Math.abs(((x + y) % 8) - 4) / 4, b = Math.abs(((x - y + 256) % 8) - 4) / 4; return 0.3 + 0.7 * Math.min(1, Math.min(a, b) * 2.2); }, k: 0.7,
  }),
  // Rubber soles: nearly smooth.
  rubber: (n) => ({
    h: (x, y, u, v) => (n.fine(u, v) - 0.5) * 0.3,
    m: (u, v) => 0.5 + 0.2 * (n.mottleA(u, v) - 0.5), k: 0.5,
  }),
};

// One fabric map by name (see RECIPES). Unknown names get cotton.
export function makeFabricMap(name) {
  const n = noises();
  const rec = (RECIPES[name] || RECIPES.cotton)(n);
  const out = new Uint8Array(S * S * 4);
  const h = new Float32Array(S * S);
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const u = x / S, v = y / S;
    h[y * S + x] = rec.h(x, y, u, v);
    out[(y * S + x) * 4 + 2] = 255 * Math.max(0, Math.min(1, rec.m(u, v, x, y)));
    out[(y * S + x) * 4 + 3] = 255;
  }
  heightsToBytes(h, S, rec.k, out, 0, 4);
  return { size: S, data: out };
}

// Fold maps: gradients (RG wrinkles, BA drape) and heights (R wrinkles, G drape).
export function makeFoldMaps() {
  const out = new Uint8Array(S * S * 4);
  const hgt = new Uint8Array(S * S * 4);
  const h = new Float32Array(S * S);
  // Wrinkles: long in u, short in v, so they run across the limb like compression creases.
  const a = tileNoise([5, 14], 21), b = tileNoise([9, 26], 22), a2 = tileNoise([3, 9], 25);
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const u = x / S, v = y / S;
    // A slanted domain warp keeps them from looking like stripes.
    const w = a2(u, v);
    const vv = (v + w * 0.12 + 1) % 1;
    const val = a(u, vv) * 0.7 + b(u, vv) * 0.3;
    h[y * S + x] = val;
    hgt[(y * S + x) * 4] = 255 * Math.max(0, Math.min(1, 0.5 + (val - 0.5) * 1.6));
  }
  heightsToBytes(h, S, 4.5, out, 0, 4);
  // Drape: long in v, short in u, so they hang down along the body.
  const c = tileNoise([11, 3], 31), d = tileNoise([19, 5], 32), c2 = tileNoise([4, 3], 35);
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const u = x / S, v = y / S;
    const w = c2(u, v);
    const uu = (u + w * 0.1 + 1) % 1;
    const val = c(uu, v) * 0.7 + d(uu, v) * 0.3;
    h[y * S + x] = val;
    hgt[(y * S + x) * 4 + 1] = 255 * Math.max(0, Math.min(1, 0.5 + (val - 0.5) * 1.6));
    hgt[(y * S + x) * 4 + 3] = 255;
  }
  heightsToBytes(h, S, 5.5, out, 2, 4);
  return { size: S, data: out, heights: hgt };
}

// Fold layout for tops: where a worn tee really creases, in the tops atlas (1 px ~ 1 mm; u = 0.5 front centre, 0.25 / 0.75 the side
// seams; y = mm from the neck seam, armpit ~ y 190, sleeves from y 744, see garments/top.js). Tiled noise reads as fur or as nothing,
// while a tee's folds are few and in known places: diagonals fanning from each armpit across the chest and the back, a few long soft
// drape folds from the chest to the hem, short compression folds at the waist sides, and creases on the sleeve's underside.
// Same channel layout as makeFoldMaps (RG wrinkle gradients, BA drape gradients; heights R wrinkle, G drape), sampled once (no tiling).
export function makeTopFoldMap(S2 = 512) {
  const sc = S2 / 1024;                 // texels per atlas px
  const hw = new Float32Array(S2 * S2); // wrinkle heights
  const hd = new Float32Array(S2 * S2); // drape heights
  // Adds a fold ridge along a quadratic path (atlas px), cosine cross-section of half-width w, amplitude a, tapering at both ends.
  const ridge = (h, x0, y0, xc, yc, x1, y1, w, a) => {
    const n = 48;
    let px = x0, py = y0;
    for (let i = 1; i <= n; i++) {
      const t = i / n, m = 1 - t;
      const qx = m * m * x0 + 2 * m * t * xc + t * t * x1, qy = m * m * y0 + 2 * m * t * yc + t * t * y1;
      const taper = Math.sin(Math.PI * Math.min(1, Math.max(0, t))) ** 0.7;
      stamp(h, (px + qx) / 2, (py + qy) / 2, qx - px, qy - py, w, a * taper);
      px = qx; py = qy;
    }
  };
  // One segment: a capsule of cosine profile around the segment centre, perpendicular falloff (wraps around u).
  const stamp = (h, cx, cy, dx, dy, w, a) => {
    const len = Math.hypot(dx, dy) || 1, ux = dx / len, uy = dy / len;
    const R = w + len;
    const x0 = Math.floor((cx - R) * sc), x1 = Math.ceil((cx + R) * sc), y0 = Math.max(0, Math.floor((cy - R) * sc)), y1 = Math.min(S2 - 1, Math.ceil((cy + R) * sc));
    for (let ty = y0; ty <= y1; ty++) for (let tx = x0; tx <= x1; tx++) {
      const X = tx / sc - cx, Y = ty / sc - cy;
      const along = X * ux + Y * uy, across = -X * uy + Y * ux;
      if (Math.abs(along) > len * 0.5 + w * 0.3 || Math.abs(across) > w) continue;
      const q = across / w;
      const v = Math.cos(1.5 * Math.PI * q) * (1 - q * q); // a crest with a shallow valley on each side
      const k = ty * S2 + (((tx % S2) + S2) % S2);
      if (Math.abs(v * a) > Math.abs(h[k])) h[k] = v * a; // strongest wins: overlapping stamps of one fold do not pile up
    }
  };
  let s = 97;
  const r = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
  for (const side of [0.25, 0.75]) {
    const dir = side < 0.5 ? 1 : -1; // toward the front centre (u = 0.5) from this side seam
    const X = (u) => u * 1024;
    // Armpit fans: front and back, 4 folds each, from just below the armpit toward the chest / shoulder blade and down.
    for (const face of [1, -1]) {
      for (let i = 0; i < 4; i++) {
        const ang = 0.15 + i * 0.22 + (r() - 0.5) * 0.08;
        const L = 110 + r() * 70;
        const sx = X(side) + face * dir * (8 + i * 6), sy = 175 + i * 10;
        const ex = sx + face * dir * Math.cos(ang) * L, ey = sy + Math.sin(ang) * L * 0.9;
        ridge(hw, sx, sy, (sx + ex) / 2 + face * dir * 10, (sy + ey) / 2 - 8, ex, ey, 11 + r() * 6, 0.9 - i * 0.12);
      }
    }
    // Waist side compression: short near-horizontal folds across the side seam.
    for (let i = 0; i < 4; i++) {
      const y = 400 + i * 38 + r() * 14;
      const sx = X(side) - 55, ex = X(side) + 55;
      ridge(hw, sx, y + (r() - 0.5) * 12, X(side), y - 10, ex, y + (r() - 0.5) * 12, 9 + r() * 4, 0.55);
    }
    // Sleeve underside creases (sleeve region from y 744; underarm at u = 0.75 on the sleeve atlas).
    for (let i = 0; i < 3; i++) {
      const y = 760 + i * 20;
      ridge(hw, X(0.62) + i * 8, y, X(0.75), y + 12, X(0.88) - i * 8, y, 7, 0.6);
    }
  }
  // Drape: long soft folds hanging from the chest to the hem, front and back, slightly wavy.
  for (const u of [0.07, 0.15, 0.36, 0.43, 0.57, 0.64, 0.85, 0.93]) {
    const x = u * 1024 + (r() - 0.5) * 20;
    ridge(hd, x, 300 + r() * 60, x + (r() - 0.5) * 30, 480, x + (r() - 0.5) * 24, 690, 20 + r() * 10, 0.7 + r() * 0.3);
  }
  const out = new Uint8Array(S2 * S2 * 4), hgt = new Uint8Array(S2 * S2 * 4);
  heightsToBytes(hw, S2, 1.6, out, 0, 4);
  heightsToBytes(hd, S2, 3.0, out, 2, 4);
  for (let i = 0; i < S2 * S2; i++) {
    hgt[i * 4] = 255 * Math.max(0, Math.min(1, 0.5 + hw[i] * 0.5));
    hgt[i * 4 + 1] = 255 * Math.max(0, Math.min(1, 0.5 + hd[i] * 0.5));
    hgt[i * 4 + 3] = 255;
  }
  return { size: S2, data: out, heights: hgt };
}
