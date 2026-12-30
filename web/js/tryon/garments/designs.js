// Canvas2D painters for garment design atlases. Original designs only, no logos. 1 px is about 1 mm on the torso.
import { ATLAS, SLEEVE_Y0, SLEEVE_SCALE, COLLAR_Y0, hemMm, sleeveEndMm } from './tee.js';
import { LS_SLEEVE_SCALE, LS_CUFF_MM, lsHemMm, lsSleeveEndMm } from './longsleeve.js';
import { HOODIE_SLEEVE_SCALE, hoodieHemMm, hoodieSleeveEndMm } from './hoodie.js';
import { OXFORD_SLEEVE_SCALE, oxfordHemMm, oxfordSleeveEndMm } from './oxford.js';
import { BAND_MM, STRING_Y0 } from './top.js';
import { V_SCALE, V_TOP_MM, KNEE_MM, HEM_MM, PANTS_STYLES, styleOf } from './pants.js';

function canvas() {
  const c = document.createElement('canvas');
  c.width = ATLAS; c.height = ATLAS;
  return c;
}

// ---- Garment photos and scanned fabric colour (docs/garments.md) ----
// Items may name a garment photo atlas (`photo`, same layout as these painters, made by tools/garment_capture) and a scanned fabric
// whose colour is tiled at its real size under the painted details (`albedo`). Both load in the background; until they are in,
// the painters fall back to a flat colour, and designsVersion() changes when one arrives so tryon.js repaints the atlas.
const ASSETS = new URL('../../../assets/real/', import.meta.url).href;
let version = 0;
export function designsVersion() { return version; }
const images = new Map();
function assetImage(rel) {
  if (!rel) return null;
  let e = images.get(rel);
  if (!e) {
    e = { bmp: null, ready: false, failed: false, promise: null };
    images.set(rel, e);
    e.promise = fetch(ASSETS + rel)
      .then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.blob(); })
      .then((b) => createImageBitmap(b))
      .then((bmp) => { e.bmp = bmp; e.ready = true; version++; })
      .catch((err) => { e.failed = true; console.warn('[tryon] garment image ' + rel + ' not loaded:', err && err.message); });
  }
  return e.ready ? e.bmp : null;
}
// Starts loading the images these items use; resolves when they are in (or failed), at most `ms` later.
export function preloadDesigns(items, ms = 4000) {
  const ps = [];
  for (const it of items) {
    if (!it) continue;
    for (const rel of [it.photo, it.albedo]) {
      if (!rel) continue;
      assetImage(rel);
      const e = images.get(rel);
      if (e && e.promise) ps.push(e.promise);
    }
  }
  return Promise.race([Promise.all(ps), new Promise((r) => setTimeout(r, ms))]);
}
// Fills the canvas with a fabric colour scan at its real size (tileMm across the image), tinted toward `hex` by a multiply
// (keeps every fleck and slub, moves the average to the catalog colour; `avgHex` is the scan's own average).
function fillFabric(g, bmp, tileMm, mmPerPx, hex, avgHex) {
  const p = g.createPattern(bmp, 'repeat');
  const s = tileMm / mmPerPx / bmp.width;
  if (p.setTransform) p.setTransform(new DOMMatrix([s, 0, 0, s, 0, 0]));
  g.fillStyle = p;
  g.fillRect(0, 0, ATLAS, ATLAS);
  if (hex && avgHex) {
    const a = parseInt(avgHex.slice(1), 16), b = parseInt(hex.slice(1), 16);
    const ch = (sh) => Math.max(0, Math.min(255, Math.round(255 * ((b >> sh) & 255) / Math.max(1, (a >> sh) & 255))));
    g.globalCompositeOperation = 'multiply';
    g.fillStyle = `rgb(${ch(16)},${ch(8)},${ch(0)})`;
    g.fillRect(0, 0, ATLAS, ATLAS);
    g.globalCompositeOperation = 'source-over';
  }
}
// Slow, broad unevenness of a worn garment (wash fading, dye lots): low-frequency only, knit detail comes from the fabric scan.
function wash(g, seed, amount, y0, y1) {
  const r = rng(seed);
  for (let i = 0; i < 60; i++) {
    const x = r() * ATLAS, y = y0 + r() * (y1 - y0), rad = 40 + r() * 140;
    const gr = g.createRadialGradient(x, y, 0, x, y, rad);
    const light = r() > 0.5;
    gr.addColorStop(0, light ? `rgba(255,255,255,${amount})` : `rgba(0,0,0,${amount})`);
    gr.addColorStop(1, light ? 'rgba(255,255,255,0)' : 'rgba(0,0,0,0)');
    g.fillStyle = gr;
    for (const w of [-ATLAS, 0, ATLAS]) {
      if (x + w + rad < 0 || x + w - rad > ATLAS) continue; // wraps around the back seam (u = 0 / 1)
      g.save(); g.translate(w, 0); g.fillRect(x - rad, y - rad, rad * 2, rad * 2); g.restore();
    }
  }
}
// Deterministic pseudo random so looks are repeatable.
function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }

function shade(hex, f) {
  const n = parseInt(hex.slice(1), 16);
  const r = Math.min(255, ((n >> 16) & 255) * f) | 0, g = Math.min(255, ((n >> 8) & 255) * f) | 0, b = Math.min(255, (n & 255) * f) | 0;
  return `rgb(${r},${g},${b})`;
}

// No outlines and no hard flat fills. A tee is its photo (item.photo), a fabric colour scan (item.albedo) or one colour, plus only what a
// camera 2 to 3 m away can see of the construction: the hem and sleeve turn-ups (a slightly darker double layer with a soft fold line),
// the rib collar, faint seams, slow wash unevenness. Knit texture comes from the scan in the renderer (pack.png), at its real size.
export function paintTee(item, fit) {
  const c = canvas();
  const g = c.getContext('2d');
  const base = item.id === 'breton_tee' ? '#efe9dc' : item.id === 'graphic_tee' ? '#26282e' : item.swatch;
  // Long-sleeve tee (garments/longsleeve.js): same torso layout, sleeves at their own scale, a rib cuff instead of a turn-up.
  const hoodie = item.garment === 'hoodie', shirt = item.garment === 'oxford';
  const ls = item.garment === 'longsleeve' || hoodie || shirt;
  const SC = hoodie ? HOODIE_SLEEVE_SCALE : shirt ? OXFORD_SLEEVE_SCALE : ls ? LS_SLEEVE_SCALE : SLEEVE_SCALE;
  const hem = hoodie ? hoodieHemMm(fit) : shirt ? oxfordHemMm(fit) : ls ? lsHemMm(fit) : hemMm(fit);
  const slEnd = hoodie ? hoodieSleeveEndMm(fit) : shirt ? oxfordSleeveEndMm(fit) : ls ? lsSleeveEndMm(fit) : sleeveEndMm(fit);
  const photo = ls ? null : assetImage(item.photo);
  if (photo) {
    // The photo atlas was made for the regular fit (hem 640, sleeve end 206 mm): stretch its torso and sleeve bands to this fit.
    const pHem = item.photoHem || 640, pSl = item.photoSleeve || 206;
    g.drawImage(photo, 0, 0, ATLAS, pHem + 24, 0, 0, ATLAS, hem + 24);
    const sy0 = SLEEVE_Y0, sy1 = SLEEVE_Y0 + (pSl + 10) * SLEEVE_SCALE, dy1 = SLEEVE_Y0 + (slEnd + 10) * SLEEVE_SCALE;
    g.drawImage(photo, 0, sy0, ATLAS, sy1 - sy0, 0, sy0, ATLAS, dy1 - sy0);
    g.drawImage(photo, 0, COLLAR_Y0 - 9, ATLAS, ATLAS - COLLAR_Y0 + 9, 0, COLLAR_Y0 - 9, ATLAS, ATLAS - COLLAR_Y0 + 9);
    // A flat-lay photo carries flat-lay creases (chevrons at the side seams, collar ripples) that a worn tee does not have, and at full
    // strength they read as dirt. photoMix keeps that much of the photo's own detail over the item colour.
    const mix = item.photoMix != null ? item.photoMix : 1;
    if (mix < 1) { g.globalAlpha = 1 - mix; g.fillStyle = base; g.fillRect(0, 0, ATLAS, ATLAS); g.globalAlpha = 1; }
    return c;
  }
  const alb = assetImage(item.albedo);
  if (alb) fillFabric(g, alb, item.albedoTileMm || 273, 1, base, item.albedoAvg);
  else { g.fillStyle = base; g.fillRect(0, 0, ATLAS, ATLAS); }
  const bn = parseInt(base.slice(1), 16);
  const dark = (0.299 * ((bn >> 16) & 255) + 0.587 * ((bn >> 8) & 255) + 0.114 * (bn & 255)) < 70; // dark cloth: light stitch lines
  wash(g, 31 + item.id.length, dark ? 0.035 : 0.025, 0, hem);

  if (item.id === 'breton_tee') {
    // Yarn-dyed knit stripes: knitted in, so the edges are soft and very slightly uneven, never ruler-straight paint.
    const navy = item.swatch2;
    const r = rng(5);
    const stripe = (y, h, sc) => {
      for (let x = 0; x < ATLAS; x += 8) {
        const j = (r() - 0.5) * 0.8 * sc;
        g.fillStyle = navy; g.globalAlpha = 0.92; g.fillRect(x, y + j, 8, h);
        g.globalAlpha = 0.35; g.fillRect(x, y + j - 0.8, 8, 0.8); g.fillRect(x, y + j + h, 8, 0.8);
      }
      g.globalAlpha = 1;
    };
    for (let y = 165; y < hem - 26; y += 27) stripe(y, 10, 1);
    for (let mm = 62; mm < slEnd - 16; mm += 27) stripe(SLEEVE_Y0 + mm * SC, 10 * SC, SC);
  }

  if (item.id === 'graphic_tee') paintSunsetPrint(g, 512, 262, 118, base);

  const fold = dark ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.07)';
  const under = dark ? 'rgba(0,0,0,0.16)' : 'rgba(0,0,0,0.045)';
  // Side seams: barely there (most tees are knitted as a tube or have a fine overlock seam).
  g.fillStyle = 'rgba(0,0,0,0.07)';
  for (const x of [256, 768]) g.fillRect(x - 1, 90, 2, hem - 90);
  if (shirt) {
    // Button-up (garments/oxford.js): narrow rolled hem, front placket with buttons, back yoke, chest pocket; stitching a shade darker.
    const st = 'rgba(0,0,0,0.13)', hi = 'rgba(255,255,255,0.10)';
    g.fillStyle = st; g.fillRect(0, hem - 7, ATLAS, 1.2);
    g.fillStyle = 'rgba(0,0,0,0.05)'; g.fillRect(0, hem - 6, ATLAS, 6);
    // placket: 34 mm, edge-stitched both sides, the overlap edge casts a hairline shadow
    const px0 = 512 - 17, px1 = 512 + 17;
    g.fillStyle = 'rgba(0,0,0,0.025)'; g.fillRect(px0, 0, px1 - px0, hem);
    g.fillStyle = st; g.fillRect(px0 + 3, 0, 1.2, hem - 6); g.fillRect(px1 - 4, 0, 1.2, hem - 6);
    g.fillStyle = 'rgba(0,0,0,0.20)'; g.fillRect(px1, 0, 1.5, hem - 6);
    g.fillStyle = hi; g.fillRect(px1 - 2, 0, 1.2, hem - 6);
    for (let y = 70; y < hem - 40; y += 92) {
      // a 10 mm button: a little lighter than the cloth, a darker rim, two thread holes, a soft shadow under it
      g.fillStyle = 'rgba(0,0,0,0.12)'; g.beginPath(); g.arc(512, y + 1.5, 5.6, 0, Math.PI * 2); g.fill();
      g.fillStyle = shade(base, 1.08); g.beginPath(); g.arc(512, y, 5, 0, Math.PI * 2); g.fill();
      g.strokeStyle = 'rgba(0,0,0,0.18)'; g.lineWidth = 0.8; g.stroke();
      g.fillStyle = 'rgba(0,0,0,0.25)'; g.fillRect(510, y - 0.6, 1.2, 1.2); g.fillRect(513, y - 0.6, 1.2, 1.2);
    }
    // back yoke seam (u 0.75 -> 1 -> 0.25, about 12 cm below the collar)
    g.fillStyle = st; g.fillRect(0, 128, 256, 1.2); g.fillRect(768, 128, 256, 1.2);
    g.fillStyle = 'rgba(0,0,0,0.05)'; g.fillRect(0, 129, 256, 3); g.fillRect(768, 129, 256, 3);
    // chest pocket on the wearer's left (u ~ 0.38): stitched outline, its open top edge a touch darker
    const qx0 = 0.33 * ATLAS, qx1 = 0.435 * ATLAS, qy0 = 175, qy1 = 300;
    g.strokeStyle = st; g.lineWidth = 1.2;
    g.beginPath(); g.moveTo(qx0, qy0); g.lineTo(qx0, qy1 - 10); g.lineTo((qx0 + qx1) / 2, qy1); g.lineTo(qx1, qy1 - 10); g.lineTo(qx1, qy0); g.stroke();
    g.fillStyle = 'rgba(0,0,0,0.10)'; g.fillRect(qx0, qy0, qx1 - qx0, 2);
    // collar (y COLLAR_Y0..1023): stitch along the leaf's outer edge and at the band top
    g.fillStyle = base; g.fillRect(0, COLLAR_Y0, ATLAS, ATLAS - COLLAR_Y0);
    g.fillStyle = st; g.fillRect(0, ATLAS - 9, ATLAS, 1.2); g.fillRect(0, COLLAR_Y0 + 20, ATLAS, 1.2);
    // cuffs: a stitched band with one button on the outer side (u 0.25 on the sleeve)
    const c0 = SLEEVE_Y0 + (slEnd - 62) * SC, c1 = SLEEVE_Y0 + (slEnd + 12) * SC;
    g.fillStyle = st; g.fillRect(0, c0, ATLAS, 1.2); g.fillRect(0, c1 - 6 * SC, ATLAS, 1);
    g.fillStyle = shade(base, 1.08); g.beginPath(); g.arc(0.25 * ATLAS, (c0 + c1) / 2, 4, 0, Math.PI * 2); g.fill();
    g.fillStyle = 'rgba(0,0,0,0.07)';
    for (const x of [256, 768]) g.fillRect(x - 3, 140, 1.2, hem - 150);  // flat-felled side seams: a double line
    return c;
  }
  if (!hoodie) {
    // Hem: the 22 mm turn-up is a double layer (slightly darker, a soft line where it is stitched), the fold edge catches a little light.
    g.fillStyle = under; g.fillRect(0, hem - 22, ATLAS, 22);
    g.fillStyle = fold; g.fillRect(0, hem - 23, ATLAS, 1.5); g.fillRect(0, hem - 16, ATLAS, 1.2);
    g.fillStyle = dark ? 'rgba(255,255,255,0.04)' : 'rgba(255,255,255,0.10)'; g.fillRect(0, hem - 3, ATLAS, 3);
  } else {
    // Hoodie (garments/hoodie.js): rib waistband, kangaroo pocket, drawstring cord.
    const b0 = hem - BAND_MM - 8, b1 = hem + 26;
    g.fillStyle = dark ? 'rgba(255,255,255,0.025)' : 'rgba(0,0,0,0.035)'; g.fillRect(0, b0, ATLAS, b1 - b0);
    g.fillStyle = dark ? 'rgba(255,255,255,0.03)' : 'rgba(0,0,0,0.05)';
    for (let x = 0; x < ATLAS; x += 4) g.fillRect(x, b0, 1.5, b1 - b0);
    g.fillStyle = 'rgba(0,0,0,0.12)'; g.fillRect(0, b0, ATLAS, 2);
    // Kangaroo pocket: a second layer on the front (a touch darker, its edges catch light), slanted side openings in shadow.
    const pT = b0 - 185, pB = b0 - 2, xL = 0.35 * ATLAS, xR = 0.65 * ATLAS, inL = 0.39 * ATLAS, inR = 0.61 * ATLAS;
    g.beginPath(); g.moveTo(inL, pT); g.lineTo(inR, pT); g.lineTo(xR, pT + 95); g.lineTo(xR, pB); g.lineTo(xL, pB); g.lineTo(xL, pT + 95); g.closePath();
    g.fillStyle = dark ? 'rgba(255,255,255,0.02)' : 'rgba(0,0,0,0.03)'; g.fill();
    g.strokeStyle = 'rgba(0,0,0,0.12)'; g.lineWidth = 2; g.stroke();
    g.strokeStyle = dark ? 'rgba(255,255,255,0.06)' : 'rgba(255,255,255,0.12)'; g.lineWidth = 1;
    g.beginPath(); g.moveTo(inL + 2, pT + 3); g.lineTo(inR - 2, pT + 3); g.stroke();
    // the hand openings: the slanted edges, with the shadow of the pocket mouth just inside
    g.strokeStyle = 'rgba(0,0,0,0.30)'; g.lineWidth = 4;
    for (const [x0, x1] of [[inL, xL], [inR, xR]]) { g.beginPath(); g.moveTo(x0 + (x1 > x0 ? 3 : -3), pT + 2); g.lineTo(x1, pT + 95); g.stroke(); }
    // drawstring cord strip: a flat woven cord, a shade lighter, with its twist
    g.fillStyle = shade(base, dark ? 1.35 : 0.93); g.fillRect(0, STRING_Y0, ATLAS, 9);
    g.fillStyle = 'rgba(0,0,0,0.10)'; for (let x = 0; x < ATLAS; x += 6) g.fillRect(x, STRING_Y0, 2, 9);
  }
  // Shoulder seam on the torso dome and sleeve head.
  g.fillStyle = 'rgba(0,0,0,0.07)';
  g.fillRect(0, SLEEVE_Y0 + 42 * SC, ATLAS, 1.5);
  if (ls) {
    // Rib cuff: the same yarn knitted as rib, a hair darker in the grooves, sewn on with a soft seam line.
    const c0 = SLEEVE_Y0 + (slEnd - LS_CUFF_MM) * SC, c1 = SLEEVE_Y0 + (slEnd + 12) * SC;
    g.fillStyle = dark ? 'rgba(255,255,255,0.025)' : 'rgba(0,0,0,0.035)'; g.fillRect(0, c0, ATLAS, c1 - c0);
    g.fillStyle = dark ? 'rgba(255,255,255,0.03)' : 'rgba(0,0,0,0.05)';
    for (let x = 0; x < ATLAS; x += 4) g.fillRect(x, c0, 1.5, c1 - c0);
    g.fillStyle = 'rgba(0,0,0,0.09)'; g.fillRect(0, c0, ATLAS, 1.5);
  } else {
    // Sleeve hem turn-up.
    const sh0 = SLEEVE_Y0 + (slEnd - 20) * SC;
    g.fillStyle = under; g.fillRect(0, sh0, ATLAS, 20 * SC);
    g.fillStyle = fold; g.fillRect(0, sh0 + 4 * SC, ATLAS, 1.2);
  }
  if (hoodie) {
    // Hood: plain fleece; the seam where it joins the neckline. Its lining side is darkened by the ring shading.
    g.fillStyle = base; g.fillRect(0, COLLAR_Y0, ATLAS, ATLAS - COLLAR_Y0);
    g.fillStyle = 'rgba(0,0,0,0.12)'; g.fillRect(0, COLLAR_Y0, ATLAS, 2);
    return c;
  }
  // Collar rib: the same colour knitted as rib (the ribs themselves come from shading, a touch darker in the grooves).
  const ribY = COLLAR_Y0, ribH = ATLAS - COLLAR_Y0;
  g.fillStyle = shade(item.id === 'breton_tee' ? item.swatch2 : base, dark ? 1.12 : 0.97);
  g.fillRect(0, ribY, ATLAS, ribH);
  g.fillStyle = dark ? 'rgba(255,255,255,0.035)' : 'rgba(0,0,0,0.05)';
  for (let x = 0; x < ATLAS; x += 4) g.fillRect(x, ribY, 1.5, ribH);
  // Where the rib is sewn to the body: a soft shadow line, not a drawn outline.
  g.fillStyle = 'rgba(0,0,0,0.10)';
  g.fillRect(0, ribY, ATLAS, 2);
  return c;
}

// An original screen print: low sun over stacked waves in a roundel. The art is drawn on its own layer, then the ink is broken up the
// way a washed print is: fine cracks and pin-holes where the knit shows through, a slow fade toward the edges, and colours a little
// muted by the dark shirt under the ink.
function paintSunsetPrint(g, cx, cy, R, shirt) {
  const L = document.createElement('canvas');
  L.width = ATLAS; L.height = ATLAS;
  const p = L.getContext('2d');
  paintSunsetArt(p, cx, cy, R);
  // Ink breakup: alpha holes from two scales of noise (cracks along the knit's courses, i.e. mostly horizontal, and pin-holes).
  const x0 = Math.floor(cx - R - 12), y0 = Math.floor(cy - R - 12), S = Math.ceil(2 * R + 24);
  const img = p.getImageData(x0, y0, S, S);
  const d = img.data;
  const r = rng(23);
  const cells = new Float32Array(32 * 32);
  for (let i = 0; i < cells.length; i++) cells[i] = r();
  const lat = (x, y) => {
    const fx = (x / S) * 31, fy = (y / S) * 31;
    const ix = Math.min(30, fx | 0), iy = Math.min(30, fy | 0), tx = fx - ix, ty = fy - iy;
    const a = cells[iy * 32 + ix], b = cells[iy * 32 + ix + 1], c2 = cells[(iy + 1) * 32 + ix], e = cells[(iy + 1) * 32 + ix + 1];
    return a + (b - a) * tx + (c2 - a) * ty + (a - b - c2 + e) * tx * ty;
  };
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const k = (y * S + x) * 4;
      if (d[k + 3] === 0) continue;
      const dx = x + x0 - cx, dy = y + y0 - cy;
      const rr = Math.sqrt(dx * dx + dy * dy) / R;
      // slow fade: worn more toward the rim and in big soft patches
      const wear = 0.16 * lat(x, y) + 0.12 * Math.max(0, rr - 0.6);
      // cracks: short horizontal breaks, pin-holes
      const crack = r() < 0.035 + wear * 0.25 ? 0.55 : 0;
      const pin = r() < 0.02 ? 0.4 : 0;
      const keep = Math.max(0, 1 - wear - crack - pin);
      d[k + 3] = d[k + 3] * keep;
    }
  }
  p.putImageData(img, x0, y0);
  // Mute: ink over a dark shirt never reaches the art's full brightness and saturation.
  p.globalCompositeOperation = 'source-atop';
  p.fillStyle = shirt || '#26282e';
  p.globalAlpha = 0.16;
  p.fillRect(x0, y0, S, S);
  p.globalAlpha = 1;
  p.globalCompositeOperation = 'source-over';
  // Slight ink spread into the knit (soft edges, ~0.7 mm), then onto the shirt.
  g.save();
  g.filter = 'blur(0.7px)';
  g.drawImage(L, 0, 0);
  g.restore();
}

function paintSunsetArt(g, cx, cy, R) {
  g.save();
  g.beginPath();
  g.arc(cx, cy, R, 0, Math.PI * 2);
  g.clip();
  const sky = g.createLinearGradient(0, cy - R, 0, cy + R * 0.3);
  sky.addColorStop(0, '#f6c35a');
  sky.addColorStop(0.55, '#f08a3c');
  sky.addColorStop(1, '#d9483b');
  g.fillStyle = sky;
  g.fillRect(cx - R, cy - R, R * 2, R * 2);
  // sun
  g.fillStyle = '#fbeec8';
  g.beginPath(); g.arc(cx, cy + R * 0.12, R * 0.52, 0, Math.PI * 2); g.fill();
  // sun cuts
  g.fillStyle = '#e4663a';
  for (let i = 0; i < 4; i++) g.fillRect(cx - R, cy - R * 0.02 + i * R * 0.13, R * 2, R * (0.018 + i * 0.012));
  // waves
  const cols = ['#1f4e6b', '#173b55', '#102a40', '#0b1d2e'];
  for (let w = 0; w < 4; w++) {
    const y = cy + R * (0.3 + w * 0.17);
    g.fillStyle = cols[w];
    g.beginPath();
    g.moveTo(cx - R, y);
    for (let x = -R; x <= R; x += 6) g.lineTo(cx + x, y + Math.sin((x / R) * 8 + w * 1.7) * R * 0.035);
    g.lineTo(cx + R, cy + R);
    g.lineTo(cx - R, cy + R);
    g.closePath();
    g.fill();
  }
  g.restore();
  // A thin printed rim at ink colour.
  g.strokeStyle = 'rgba(232,220,192,0.85)';
  g.lineWidth = 3;
  g.beginPath(); g.arc(cx, cy, R - 1, 0, Math.PI * 2); g.stroke();
}

// Pants atlas for the two-leg layout in pants.js. Each leg owns one 512 px wide half: x = ox + q * 512 with the same q
// on both halves (q: 0 back, .25 outer seam, .5 front crease, .625 centre front / fly, .75 inseam, .875 centre back seam, 1 back).
// y = mm * V_SCALE, mm measured from V_TOP_MM above the hip joint line. Seam-centred details (button, loops) are drawn on both halves
// so the two panels complete them where they meet.
export function paintPants(item) {
  const c = canvas();
  const g = c.getContext('2d');
  const denim = item.material === 'denim';
  const base = item.swatch;
  const fadeCol = item.swatch2 || item.swatch;
  const stitch = item.id === 'indigo_jeans' ? '#c99a5b' : denim ? '#55565e' : shade(item.swatch, 0.72);
  const st = PANTS_STYLES[styleOf(item)] || PANTS_STYLES.jeans;
  const Y = (mm) => mm * V_SCALE;
  const bandTop = Y(V_TOP_MM - st.rise * 1000), bandBot = Y(V_TOP_MM - (st.rise - st.band) * 1000);
  const crotch = Y(V_TOP_MM + st.drop * 1000), knee = Y(KNEE_MM), hem = Y(HEM_MM);
  const H = 512, X = (ox, q) => ox + q * H;
  // A photographed pair (item.photo, tools/garment_capture) is the whole design; otherwise the denim or twill colour scan (item.albedo)
  // at its real size (about 1.1 mm per atlas px) under the painted construction details.
  const photo = assetImage(item.photo);
  if (photo) { g.drawImage(photo, 0, 0, ATLAS, ATLAS); return c; }
  const alb = assetImage(item.albedo);
  if (alb) fillFabric(g, alb, item.albedoTileMm || 271, 1.1, item.albedoTint || null, item.albedoAvg);
  else { g.fillStyle = base; g.fillRect(0, 0, ATLAS, ATLAS); }
  for (const ox of [0, H]) {
    const left = ox === 0; // the wearer's left leg
    g.save();
    g.beginPath(); g.rect(ox, 0, H, ATLAS); g.clip();
    // Wear: lighter down the front of the thigh and knee, and across the seat (drawn at q and q + 1 so it wraps the back).
    if (denim) {
      fadeBlob(g, X(ox, 0.47), (crotch + knee) * 0.5, 70, (knee - crotch) * 0.6, fadeCol, 0.7);
      fadeBlob(g, X(ox, 0.47), knee, 55, 70, fadeCol, 0.4);
      fadeBlob(g, X(ox, 0.47), (knee + hem) * 0.5, 55, 120, fadeCol, 0.2);
      for (const q of [0.06, 1.06]) fadeBlob(g, X(ox, q), (bandBot + crotch) * 0.5 + 30, 90, 70, fadeCol, 0.32);
      // Whiskers: short arcs from the front crotch toward the outer hip.
      g.strokeStyle = shadeA(fadeCol, 0.3);
      g.lineWidth = 3;
      for (let i = 0; i < 4; i++) {
        const y = crotch - 18 + i * 16;
        g.beginPath(); g.moveTo(X(ox, 0.6), y); g.quadraticCurveTo(X(ox, 0.47), y + 10, X(ox, 0.36), y - 14 - i * 3); g.stroke();
      }
    } else {
      fadeBlob(g, X(ox, 0.47), (crotch + knee) * 0.5, 80, (knee - crotch) * 0.7, fadeCol, 0.3);
      // Pressed crease down the front.
      g.fillStyle = 'rgba(255,255,255,0.05)'; g.fillRect(X(ox, 0.5) - 1, bandBot + 20, 3, hem - bandBot - 40);
    }
    // Seams: outer side seam full length, inseam below the crotch, centre front and centre back seams above it.
    seam(g, X(ox, 0.25), bandBot, hem, stitch, denim);
    seam(g, X(ox, 0.75), crotch - 6, hem, stitch, denim);
    seam(g, X(ox, 0.875), bandBot, crotch + 6, stitch, denim);
    g.fillStyle = 'rgba(0,0,0,0.35)'; g.fillRect(X(ox, 0.625) - 1.5, bandBot, 3, crotch - bandBot);
    // Waistband with a stitch line at each edge, a shadow under it, and the inside facing above it (darker).
    g.fillStyle = shade(base, 0.7); g.fillRect(ox, 0, H, bandTop);
    if (alb) g.globalAlpha = 0.4; // over a scan, tint the band and loops so the weave still shows through
    g.fillStyle = shade(base, denim ? 1.12 : 1.04); g.fillRect(ox, bandTop, H, bandBot - bandTop);
    g.globalAlpha = 1;
    g.fillStyle = 'rgba(0,0,0,0.28)'; g.fillRect(ox, bandBot, H, 3);
    g.fillStyle = stitch; g.fillRect(ox, bandTop + 3, H, 1.5); g.fillRect(ox, bandBot - 4, H, 1.5);
    // Belt loops: front, side, back, and one centred on the back seam (each half draws its side of it).
    for (const q of [0.5, 0.3, 0.06, 0.875]) {
      const x = X(ox, q);
      g.globalAlpha = alb ? 0.45 : 1;
      g.fillStyle = shade(base, 1.2); g.fillRect(x - 6, bandTop - 2, 12, bandBot - bandTop + 6);
      g.globalAlpha = 1;
      g.fillStyle = 'rgba(0,0,0,0.3)'; g.fillRect(x + 6, bandTop - 2, 1.5, bandBot - bandTop + 6); g.fillRect(x - 7.5, bandTop - 2, 1.5, bandBot - bandTop + 6);
    }
    // Button at the centre front on the band (each half draws its side).
    const by = (bandTop + bandBot) * 0.5;
    g.fillStyle = denim ? '#b9a98c' : shade(base, 0.6);
    g.beginPath(); g.arc(X(ox, 0.625), by, 8, 0, Math.PI * 2); g.fill();
    g.fillStyle = 'rgba(0,0,0,0.35)';
    g.beginPath(); g.arc(X(ox, 0.625), by, 3, 0, Math.PI * 2); g.fill();
    // Fly: J stitch on the wearer's left panel only.
    if (left) {
      g.strokeStyle = stitch; g.lineWidth = 2;
      const fx = X(ox, 0.625) - 34, y1 = Math.min(crotch - 30, bandBot + 105);
      g.beginPath(); g.moveTo(fx, bandBot + 2); g.lineTo(fx, y1); g.quadraticCurveTo(fx + 4, y1 + 26, X(ox, 0.625), y1 + 32); g.stroke();
    }
    // Front pocket opening: from the band about 10 cm from the fly down to the outer seam.
    {
      const x0 = X(ox, 0.625) - 92, x1 = X(ox, 0.25), y0 = bandBot + 2, y1 = bandBot + (denim ? 84 : 110);
      g.strokeStyle = 'rgba(0,0,0,0.55)'; g.lineWidth = 3.5;
      g.beginPath(); g.moveTo(x0, y0); g.quadraticCurveTo(x0 - 10, y1 - 6, x1, y1); g.stroke();
      g.strokeStyle = stitch; g.lineWidth = 1.6;
      g.beginPath(); g.moveTo(x0 + 5, y0); g.quadraticCurveTo(x0 - 4, y1 + 2, x1, y1 + 7); g.stroke();
    }
    // Back: yoke from the centre back seam to the outer seam (wrapping past q = 1), and a patch pocket centred at q = 0.06.
    if (denim) {
      for (const w of [0, -H]) {
        g.strokeStyle = stitch; g.lineWidth = 2;
        g.beginPath(); g.moveTo(X(ox, 0.875) + w, bandBot + 44); g.lineTo(X(ox, 1.25) + w, bandBot + 14); g.stroke();
        const cx = X(ox, 1.06) + w, top = bandBot + 56;
        g.beginPath();
        g.moveTo(cx - 62, top); g.lineTo(cx + 62, top); g.lineTo(cx + 56, top + 96); g.lineTo(cx, top + 118); g.lineTo(cx - 56, top + 96); g.closePath();
        g.fillStyle = 'rgba(0,0,0,0.06)'; g.fill(); g.stroke();
      }
    } else {
      for (const w of [0, -H]) { // chinos: a jetted back pocket
        const cx = X(ox, 1.06) + w, y = bandBot + 60;
        g.fillStyle = 'rgba(0,0,0,0.45)'; g.fillRect(cx - 55, y, 110, 3);
        g.fillStyle = 'rgba(255,255,255,0.06)'; g.fillRect(cx - 55, y + 3, 110, 2);
      }
    }
    // Hem: turned-up band (slightly darker) with its stitch line, and the inside of the hem below it.
    g.fillStyle = 'rgba(0,0,0,0.16)'; g.fillRect(ox, hem - 22, H, 22);
    g.fillStyle = stitch; g.fillRect(ox, hem - 24, H, 2);
    g.fillStyle = shade(base, 0.72); g.fillRect(ox, hem, H, ATLAS - hem);
    g.restore();
  }
  return c;
}

function shadeA(hex, a) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}
function fadeBlob(g, x, y, rx, ry, col, a) {
  g.save();
  g.translate(x, y);
  g.scale(rx, ry);
  const gr = g.createRadialGradient(0, 0, 0, 0, 0, 1);
  gr.addColorStop(0, shadeA(col, a));
  gr.addColorStop(1, shadeA(col, 0));
  g.fillStyle = gr;
  g.beginPath(); g.arc(0, 0, 1, 0, Math.PI * 2); g.fill();
  g.restore();
}
function seam(g, x, y0, y1, stitch, denim) {
  g.fillStyle = 'rgba(0,0,0,0.3)';
  g.fillRect(x - 2, y0, 4, y1 - y0);
  g.fillStyle = stitch;
  g.globalAlpha = denim ? 0.75 : 0.5;
  g.fillRect(x + 5, y0, 1.5, y1 - y0);
  if (denim) g.fillRect(x - 7, y0, 1.5, y1 - y0);
  g.globalAlpha = 1;
}
