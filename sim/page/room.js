// A believable bedroom: wood floor, plaster walls, window, bed, dresser, door, plant, lamp. All geometry and
// textures are procedural and seeded, so every render of the room is identical. No external images.
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { mulberry32, makeValueNoise, fbm, clamp } from './util.js';

export const ROOM = { xMin: -3.4, xMax: 3.4, zBack: -2.6, zFront: 5.0, height: 2.7 };

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return [c, c.getContext('2d')];
}

function asTexture(canvas, { srgb = true, repeat = null, clampEdges = false } = {}) {
  const t = new THREE.CanvasTexture(canvas);
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.wrapS = t.wrapT = clampEdges ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
  t.anisotropy = 16;
  if (repeat) t.repeat.set(repeat[0], repeat[1]);
  return t;
}

function rgb(r, g, b, a = 1) { return `rgba(${r | 0},${g | 0},${b | 0},${a})`; }

function woodFloorTextures() {
  const size = 2048, metres = 2.8, pxm = size / metres;
  const [cc, c] = makeCanvas(size, size);
  const [rc, r] = makeCanvas(size, size);
  const rng = mulberry32(1201);
  const plankW = Math.round(0.135 * pxm);
  const cols = Math.ceil(size / plankW);
  r.fillStyle = '#7a7a7a'; r.fillRect(0, 0, size, size);
  for (let i = 0; i < cols; i++) {
    const x = i * plankW;
    let y = -Math.floor(rng() * size * 0.5);
    while (y < size) {
      const len = Math.round((0.9 + rng() * 0.9) * pxm);
      const base = 0.82 + rng() * 0.36;
      const hueShift = rng() * 10 - 5;
      const R = (128 + hueShift) * base, G = (97 + hueShift * 0.5) * base, B = 70 * base;
      c.fillStyle = rgb(R, G, B);
      c.fillRect(x, y, plankW, len);
      // long wavering grain lines
      c.save();
      c.beginPath(); c.rect(x, y, plankW, len); c.clip();
      const lines = 34;
      const wob = rng() * 7;
      for (let k = 0; k < lines; k++) {
        const gx = x + rng() * plankW;
        const dark = rng() < 0.72;
        const a = 0.025 + rng() * 0.07;
        c.strokeStyle = dark ? rgb(50, 30, 16, a) : rgb(214, 170, 120, a * 0.8);
        c.lineWidth = 0.6 + rng() * 2.1;
        c.beginPath();
        const f = 0.004 + rng() * 0.006, ph = rng() * 6.28;
        for (let yy = y; yy <= y + len; yy += 12) {
          const px = gx + Math.sin(yy * f + ph) * wob + Math.sin(yy * f * 3.1 + ph) * wob * 0.3;
          if (yy === y) c.moveTo(px, yy); else c.lineTo(px, yy);
        }
        c.stroke();
      }
      if (rng() < 0.22) { // an occasional knot
        const kx = x + plankW * (0.25 + rng() * 0.5), ky = y + len * (0.2 + rng() * 0.6);
        for (let k = 5; k > 0; k--) {
          c.strokeStyle = rgb(44, 26, 14, 0.15);
          c.lineWidth = 1.4;
          c.beginPath(); c.ellipse(kx, ky, k * 2.1, k * 4.8, 0, 0, 6.3); c.stroke();
        }
      }
      c.restore();
      // seams and roughness
      c.fillStyle = 'rgba(25,14,8,0.8)';
      c.fillRect(x, y + len - 2, plankW, 2);
      r.fillStyle = rgb(0, 0, 0, 0);
      const rv = 96 + rng() * 38;
      r.fillStyle = rgb(rv, rv, rv);
      r.fillRect(x, y, plankW, len);
      y += len;
    }
    c.fillStyle = 'rgba(25,14,8,0.8)';
    c.fillRect(x, 0, 2, size);
    r.fillStyle = 'rgb(200,200,200)';
    r.fillRect(x, 0, 2, size);
  }
  return { map: cc, roughness: rc };
}

// One wall's colour map: plaster mottling plus painted-in corner darkening, a cheap stand-in for ambient occlusion.
function wallTexture(wM, hM, base, seed, opts = {}) {
  const pxm = 170;
  const w = Math.round(wM * pxm), h = Math.round(hM * pxm);
  const [cc, c] = makeCanvas(w, h);
  c.fillStyle = base; c.fillRect(0, 0, w, h);
  const rng = mulberry32(seed);
  const noise = makeValueNoise(rng, 64);
  const img = c.getImageData(0, 0, w, h), d = img.data;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const n = (fbm(noise, x * 0.21, y * 0.21, 3) - 0.5) * 3.2 + (fbm(noise, x * 0.012, y * 0.012, 3) - 0.5) * 6 + (rng() - 0.5) * 1.6;
      const i = (y * w + x) * 4;
      d[i] = clamp(d[i] + n, 0, 255); d[i + 1] = clamp(d[i + 1] + n, 0, 255); d[i + 2] = clamp(d[i + 2] + n, 0, 255);
    }
  }
  c.putImageData(img, 0, 0);
  const ao = (x0, y0, x1, y1, strength) => {
    const g = c.createLinearGradient(x0, y0, x1, y1);
    g.addColorStop(0, `rgba(20,14,10,${strength})`);
    g.addColorStop(1, 'rgba(20,14,10,0)');
    c.fillStyle = g; c.fillRect(0, 0, w, h);
  };
  const r = 0.55 * pxm;
  ao(0, h, 0, h - r * 0.9, 0.34);  // floor
  ao(0, 0, 0, r * 0.7, 0.24);      // ceiling
  ao(0, 0, r, 0, opts.aoLeft ?? 0.28);
  ao(w, 0, w - r, 0, opts.aoRight ?? 0.28);
  return cc;
}

function fabricTexture(size, base, weave, seed) {
  const [cc, c] = makeCanvas(size, size);
  c.fillStyle = base; c.fillRect(0, 0, size, size);
  const rng = mulberry32(seed);
  const img = c.getImageData(0, 0, size, size), d = img.data;
  const noise = makeValueNoise(rng, 32);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const thread = (Math.sin(x * weave) * Math.sin(y * weave)) * 5;
      const n = (rng() - 0.5) * 8 + thread + (fbm(noise, x * 0.03, y * 0.03, 3) - 0.5) * 16;
      const i = (y * size + x) * 4;
      d[i] = clamp(d[i] + n, 0, 255); d[i + 1] = clamp(d[i + 1] + n, 0, 255); d[i + 2] = clamp(d[i + 2] + n, 0, 255);
    }
  }
  c.putImageData(img, 0, 0);
  return cc;
}

function furnitureWoodTexture(baseR, baseG, baseB, seed) {
  const [cc, c] = makeCanvas(512, 512);
  const rng = mulberry32(seed);
  c.fillStyle = rgb(baseR, baseG, baseB); c.fillRect(0, 0, 512, 512);
  for (let i = 0; i < 240; i++) {
    const y = rng() * 512, a = 0.02 + rng() * 0.07;
    c.strokeStyle = rng() < 0.75 ? rgb(baseR * 0.45, baseG * 0.4, baseB * 0.35, a) : rgb(baseR * 1.3, baseG * 1.3, baseB * 1.25, a * 0.7);
    c.lineWidth = 0.5 + rng() * 2.2;
    c.beginPath();
    const f = 0.008 + rng() * 0.01, ph = rng() * 6.28, amp = 2 + rng() * 6;
    for (let x = 0; x <= 512; x += 8) {
      const py = y + Math.sin(x * f + ph) * amp;
      if (x === 0) c.moveTo(x, py); else c.lineTo(x, py);
    }
    c.stroke();
  }
  return cc;
}

function artCanvas(seed, palette) {
  const [cc, c] = makeCanvas(512, 680);
  const rng = mulberry32(seed);
  c.fillStyle = palette[0]; c.fillRect(0, 0, 512, 680);
  for (let i = 0; i < 7; i++) {
    c.fillStyle = palette[1 + (i % (palette.length - 1))];
    c.globalAlpha = 0.5 + rng() * 0.4;
    c.beginPath();
    const x = rng() * 512, y = rng() * 680;
    c.ellipse(x, y, 40 + rng() * 170, 30 + rng() * 130, rng() * 3, 0, 6.3);
    c.fill();
  }
  c.globalAlpha = 1;
  return cc;
}

function skyCanvas() {
  const [cc, c] = makeCanvas(512, 512);
  const g = c.createLinearGradient(0, 0, 0, 512);
  g.addColorStop(0, '#dfeaf6'); g.addColorStop(0.6, '#f4f6f6'); g.addColorStop(1, '#d7ded2');
  c.fillStyle = g; c.fillRect(0, 0, 512, 512);
  const rng = mulberry32(44);
  c.filter = 'blur(10px)';
  for (let i = 0; i < 60; i++) {
    const x = rng() * 512, y = 300 + rng() * 240, r = 16 + rng() * 42, v = 96 + rng() * 60;
    c.fillStyle = rgb(v * 0.75, v, v * 0.66, 0.5);
    c.beginPath(); c.arc(x, y, r, 0, 6.3); c.fill();
  }
  c.filter = 'none';
  return cc;
}

function lumpyGeometry(w, h, d, seed, bump) {
  const g = new RoundedBoxGeometry(w, h, d, 8, Math.min(h, d, w) * 0.28);
  // Displace along the normal direction using seeded smooth noise so soft furnishings look lumpy rather than machined.
  const rng = mulberry32(seed);
  const noise = makeValueNoise(rng, 64);
  const pos = g.attributes.position, nor = g.attributes.normal;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const n = fbm(noise, x * 3.1 + 11 + y * 2.1, z * 3.1 + 5, 3) - 0.5;
    const k = n * bump;
    pos.setXYZ(i, x + nor.getX(i) * k, y + nor.getY(i) * k, z + nor.getZ(i) * k);
  }
  g.computeVertexNormals();
  return g;
}

// A soft furnishing built from a dense box with wrinkles, used for the duvet.
function duvetGeometry(w, h, d, seed) {
  const g = new THREE.BoxGeometry(w, h, d, 96, 6, 110);
  const rng = mulberry32(seed);
  const noise = makeValueNoise(rng, 64);
  const pos = g.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    let x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const u = x / (w / 2), v = z / (d / 2);
    // round off the upper edges and let the sides drape
    const edge = Math.max(Math.abs(u), Math.abs(v));
    if (y > 0) y -= Math.pow(Math.max(0, edge - 0.82) / 0.18, 2) * h * 0.55;
    const n = fbm(noise, x * 1.7 + 3, z * 1.7 + 8, 4) - 0.5;
    const n2 = fbm(noise, x * 6 + 1, z * 2.3 + 2, 3) - 0.5;
    y += (y > 0 ? 1 : 0.4) * (n * 0.09 + n2 * 0.028);
    x += (fbm(noise, y * 4 + 17, z * 4, 2) - 0.5) * 0.02 * Math.abs(u);
    pos.setXYZ(i, x, y, z);
  }
  g.computeVertexNormals();
  return g;
}

function curtainGeometry(w, h, seed) {
  const g = new THREE.PlaneGeometry(w, h, 90, 8);
  const pos = g.attributes.position;
  const rng = mulberry32(seed);
  const ph = rng() * 6;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i);
    const v = (y + h / 2) / h;
    const z = Math.sin(x * 34 + ph) * 0.033 + Math.sin(x * 13 + ph * 2) * 0.02 + (1 - v) * Math.sin(x * 21 + ph) * 0.012;
    pos.setXYZ(i, x, y, z);
  }
  g.computeVertexNormals();
  return g;
}

export function buildRoom(scene) {
  const group = new THREE.Group();
  scene.add(group);
  const add = (geo, mat, x, y, z, { ry = 0, rx = 0, rz = 0, cast = true, receive = true } = {}) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y, z);
    m.rotation.set(rx, ry, rz);
    m.castShadow = cast; m.receiveShadow = receive;
    group.add(m);
    return m;
  };
  const box = (w, h, d, mat, x, y, z, opts) => add(new THREE.BoxGeometry(w, h, d), mat, x, y, z, opts);
  const rbox = (w, h, d, r, mat, x, y, z, opts) => add(new RoundedBoxGeometry(w, h, d, 4, r), mat, x, y, z, opts);
  const std = (o) => new THREE.MeshStandardMaterial({ roughness: 0.85, metalness: 0, ...o });

  const { xMin, xMax, zBack, zFront, height } = ROOM;
  const roomW = xMax - xMin, roomD = zFront - zBack;

  // Floor
  const wood = woodFloorTextures();
  const floorMat = std({
    map: asTexture(wood.map, { repeat: [roomW / 2.8, roomD / 2.8] }),
    roughnessMap: asTexture(wood.roughness, { srgb: false, repeat: [roomW / 2.8, roomD / 2.8] }),
    roughness: 1.0,
  });
  const floor = add(new THREE.PlaneGeometry(roomW, roomD), floorMat, 0, 0, (zBack + zFront) / 2, { rx: -Math.PI / 2, cast: false });
  floor.name = 'floor';

  // Walls with painted-in corner darkening
  const wallBase = '#cfc7ba', wallAccent = '#b6bdb9';
  const backTex = asTexture(wallTexture(roomW, height, wallAccent, 301), { clampEdges: true });
  const leftTex = asTexture(wallTexture(roomD, height, wallBase, 302, { aoLeft: 0.06, aoRight: 0.3 }), { clampEdges: true });
  const rightTex = asTexture(wallTexture(roomD, height, wallBase, 303, { aoLeft: 0.3, aoRight: 0.06 }), { clampEdges: true });
  const frontTex = asTexture(wallTexture(roomW, height, wallBase, 304), { clampEdges: true });
  const wallMat = (map) => std({ map, roughness: 0.93 });
  add(new THREE.PlaneGeometry(roomW, height), wallMat(backTex), 0, height / 2, zBack, { cast: false });
  add(new THREE.PlaneGeometry(roomD, height), wallMat(leftTex), xMin, height / 2, (zBack + zFront) / 2, { ry: Math.PI / 2, cast: false });
  add(new THREE.PlaneGeometry(roomD, height), wallMat(rightTex), xMax, height / 2, (zBack + zFront) / 2, { ry: -Math.PI / 2, cast: false });
  add(new THREE.PlaneGeometry(roomW, height), wallMat(frontTex), 0, height / 2, zFront, { ry: Math.PI, cast: false });
  const ceilTex = asTexture(wallTexture(roomW, roomD, '#d8d4cc', 305), { clampEdges: true });
  add(new THREE.PlaneGeometry(roomW, roomD), std({ map: ceilTex, roughness: 0.95 }), 0, height, (zBack + zFront) / 2, { rx: Math.PI / 2, cast: false });

  // Baseboards
  const trim = std({ color: 0xe6e2da, roughness: 0.6 });
  box(roomW, 0.11, 0.018, trim, 0, 0.055, zBack + 0.009, { cast: false });
  box(0.018, 0.11, roomD, trim, xMin + 0.009, 0.055, (zBack + zFront) / 2, { cast: false });
  box(0.018, 0.11, roomD, trim, xMax - 0.009, 0.055, (zBack + zFront) / 2, { cast: false });

  // Rug in front of the bed, under where the person mostly stands
  const rugTex = (() => {
    const [cc, c] = makeCanvas(1024, 1024);
    c.fillStyle = '#7f7468'; c.fillRect(0, 0, 1024, 1024);
    c.strokeStyle = '#a79c8a'; c.lineWidth = 16; c.strokeRect(46, 46, 932, 932);
    c.strokeStyle = '#5f564d'; c.lineWidth = 7; c.strokeRect(84, 84, 856, 856);
    const rng = mulberry32(77);
    for (let i = 0; i < 90; i++) {
      c.strokeStyle = rng() < 0.5 ? 'rgba(170,158,140,0.2)' : 'rgba(70,62,54,0.2)';
      c.lineWidth = 3;
      const x = 120 + rng() * 784, y = 120 + rng() * 784, s = 18 + rng() * 26;
      c.beginPath(); c.moveTo(x - s, y); c.lineTo(x, y - s); c.lineTo(x + s, y); c.lineTo(x, y + s); c.closePath(); c.stroke();
    }
    const img = c.getImageData(0, 0, 1024, 1024), d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      const n = (rng() - 0.5) * 26;
      d[i] = clamp(d[i] + n, 0, 255); d[i + 1] = clamp(d[i + 1] + n, 0, 255); d[i + 2] = clamp(d[i + 2] + n, 0, 255);
    }
    c.putImageData(img, 0, 0);
    return asTexture(cc, { clampEdges: true });
  })();
  add(new THREE.BoxGeometry(3.3, 0.012, 2.6), std({ map: rugTex, roughness: 1 }), -0.1, 0.006, 0.15, { cast: false });

  // Visible window on the left wall, far part of the room. Bright sky, frame, sill, curtains.
  const skyTex = asTexture(skyCanvas(), { clampEdges: true });
  const skyMat = new THREE.MeshBasicMaterial({ map: skyTex, color: new THREE.Color(3.2, 3.2, 3.2) }); // HDR: blows out like a real window
  const win = { z: -1.45, y: 1.55, w: 1.5, h: 1.45 };
  add(new THREE.PlaneGeometry(win.w, win.h), skyMat, xMin + 0.012, win.y, win.z, { ry: Math.PI / 2, cast: false, receive: false });
  const frameMat = std({ color: 0xf0ede6, roughness: 0.55 });
  const fx = xMin + 0.03;
  box(0.06, 0.05, win.w + 0.1, frameMat, fx, win.y + win.h / 2 + 0.025, win.z, { cast: false });
  box(0.06, 0.05, win.w + 0.1, frameMat, fx, win.y - win.h / 2 - 0.025, win.z, { cast: false });
  box(0.06, win.h, 0.05, frameMat, fx, win.y, win.z - win.w / 2 - 0.025, { cast: false });
  box(0.06, win.h, 0.05, frameMat, fx, win.y, win.z + win.w / 2 + 0.025, { cast: false });
  box(0.05, win.h, 0.035, frameMat, fx, win.y, win.z, { cast: false });
  box(0.05, 0.035, win.w, frameMat, fx, win.y + 0.15, win.z, { cast: false });
  box(0.15, 0.03, win.w + 0.24, frameMat, xMin + 0.08, win.y - win.h / 2 - 0.06, win.z, { cast: false });

  const curtainTex = asTexture(fabricTexture(512, '#d8cfbf', 1.4, 61), { repeat: [2, 4] });
  const curtainMat = std({ map: curtainTex, roughness: 0.95, side: THREE.DoubleSide, emissive: 0x57504a, emissiveIntensity: 0.35 });
  const cW = 0.5, cH = 2.25;
  add(curtainGeometry(cW, cH, 5), curtainMat, xMin + 0.09, cH / 2 + 0.17, win.z - win.w / 2 - 0.2, { ry: Math.PI / 2 });
  add(curtainGeometry(cW, cH, 6), curtainMat, xMin + 0.09, cH / 2 + 0.17, win.z + win.w / 2 + 0.2, { ry: Math.PI / 2 });
  const rod = add(new THREE.CylinderGeometry(0.012, 0.012, win.w + 1.1, 12), std({ color: 0x2a2826, roughness: 0.4, metalness: 0.6 }), xMin + 0.09, 2.44, win.z, { rx: Math.PI / 2, cast: false });
  rod.name = 'rod';

  // Bed in the far right corner, head at the back wall
  const bedW = 1.62, bedL = 2.05, bedX = xMax - bedW / 2 - 0.08, bedZ = zBack + bedL / 2 + 0.07;
  const frameWood = std({ map: asTexture(furnitureWoodTexture(96, 66, 42, 81)), roughness: 0.6 });
  rbox(bedW + 0.06, 0.26, bedL + 0.04, 0.012, frameWood, bedX, 0.17, bedZ);
  const headboardMat = std({ map: asTexture(fabricTexture(512, '#6c7178', 2.2, 62), { repeat: [2, 1] }), roughness: 0.97 });
  rbox(bedW + 0.12, 1.08, 0.08, 0.03, headboardMat, bedX, 0.56, zBack + 0.05);
  const mattress = std({ map: asTexture(fabricTexture(512, '#d9d6cf', 1.1, 63)), roughness: 0.95 });
  rbox(bedW, 0.16, bedL - 0.06, 0.05, mattress, bedX, 0.37, bedZ + 0.02);
  const duvetMat = std({ map: asTexture(fabricTexture(1024, '#7d8a97', 1.6, 64), { repeat: [2, 2] }), roughness: 0.96 });
  add(duvetGeometry(bedW + 0.1, 0.17, bedL * 0.74, 7), duvetMat, bedX, 0.5, bedZ + bedL * 0.135);
  const pillowMat = std({ map: asTexture(fabricTexture(512, '#e6e2d9', 1.5, 65)), roughness: 0.97 });
  const pillowMat2 = std({ map: asTexture(fabricTexture(512, '#a68a6d', 1.9, 66)), roughness: 0.98 });
  add(lumpyGeometry(0.66, 0.2, 0.42, 21, 0.07), pillowMat, bedX - 0.38, 0.56, zBack + 0.36, { rx: -0.45 });
  add(lumpyGeometry(0.66, 0.2, 0.42, 22, 0.07), pillowMat, bedX + 0.38, 0.56, zBack + 0.36, { rx: -0.42, ry: 0.05 });
  add(lumpyGeometry(0.42, 0.16, 0.32, 23, 0.06), pillowMat2, bedX - 0.1, 0.64, zBack + 0.52, { rx: -0.65, rz: 0.1 });
  const throwTex = (() => {
    const [cc, c] = makeCanvas(512, 512);
    c.fillStyle = '#b9a58c'; c.fillRect(0, 0, 512, 512);
    for (let i = 0; i < 16; i++) { c.fillStyle = i % 2 ? '#a58f75' : '#c7b69f'; c.fillRect(0, i * 32, 512, 16); }
    return asTexture(cc);
  })();
  add(duvetGeometry(bedW + 0.14, 0.05, 0.62, 9), std({ map: throwTex, roughness: 0.98 }), bedX, 0.615, bedZ + bedL * 0.33);

  // Nightstand and warm lamp between bed and dresser
  const nsWood = std({ map: asTexture(furnitureWoodTexture(120, 84, 54, 82)), roughness: 0.58 });
  const nsX = bedX - bedW / 2 - 0.32, nsZ = zBack + 0.28;
  rbox(0.48, 0.52, 0.42, 0.012, nsWood, nsX, 0.26, nsZ);
  rbox(0.42, 0.19, 0.02, 0.006, nsWood, nsX, 0.38, nsZ + 0.215, { cast: false });
  rbox(0.42, 0.19, 0.02, 0.006, nsWood, nsX, 0.16, nsZ + 0.215, { cast: false });
  const knob = std({ color: 0xb0a080, roughness: 0.35, metalness: 0.7 });
  add(new THREE.SphereGeometry(0.012, 12, 8), knob, nsX, 0.38, nsZ + 0.232, { cast: false });
  add(new THREE.SphereGeometry(0.012, 12, 8), knob, nsX, 0.16, nsZ + 0.232, { cast: false });
  add(new THREE.CylinderGeometry(0.07, 0.085, 0.03, 24), std({ color: 0x3a3430, roughness: 0.4 }), nsX, 0.535, nsZ);
  add(new THREE.CylinderGeometry(0.018, 0.022, 0.26, 16), std({ color: 0x8c7b64, roughness: 0.35, metalness: 0.5 }), nsX, 0.67, nsZ);
  const shadeMat = new THREE.MeshStandardMaterial({ color: 0xf7ead4, roughness: 1, emissive: 0xffc27a, emissiveIntensity: 2.0, side: THREE.DoubleSide });
  add(new THREE.CylinderGeometry(0.1, 0.15, 0.2, 32, 1, true), shadeMat, nsX, 0.88, nsZ, { cast: false, receive: false });

  // Low dresser on the back wall, with a few things on top
  const drW = 1.5, drX = -0.85, drD = 0.46, drH = 0.86, drZ = zBack + drD / 2 + 0.02;
  const drWood = std({ map: asTexture(furnitureWoodTexture(146, 116, 84, 83)), roughness: 0.55 });
  rbox(drW, drH, drD, 0.012, drWood, drX, drH / 2, drZ);
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 2; col++) {
      const dx = drX + (col - 0.5) * (drW / 2);
      const dy = 0.17 + row * 0.26;
      rbox(drW / 2 - 0.03, 0.235, 0.02, 0.006, drWood, dx, dy, drZ + drD / 2 + 0.006, { cast: false });
      add(new THREE.CylinderGeometry(0.008, 0.008, 0.11, 10), knob, dx, dy, drZ + drD / 2 + 0.03, { rz: Math.PI / 2, cast: false });
    }
  }
  // Books, a tray, a small plant pot on top
  const bookColors = [0x5a6b75, 0x8a4f3d, 0xc7b58c, 0x37474f, 0x6d5a4b];
  const brng = mulberry32(91);
  let bookX = drX - 0.58;
  for (let i = 0; i < 9; i++) {
    const t = 0.024 + brng() * 0.024, h2 = 0.17 + brng() * 0.07;
    box(t, h2, 0.14, std({ color: bookColors[i % bookColors.length], roughness: 0.75 }), bookX + t / 2, drH + h2 / 2, drZ - 0.03);
    bookX += t + 0.002;
  }
  rbox(0.26, 0.018, 0.17, 0.005, std({ color: 0x2f2b28, roughness: 0.35 }), drX + 0.08, drH + 0.009, drZ + 0.03);
  add(new THREE.CylinderGeometry(0.035, 0.035, 0.1, 18), std({ color: 0xdedad2, roughness: 0.5 }), drX + 0.03, drH + 0.068, drZ + 0.03);
  add(new THREE.SphereGeometry(0.03, 16, 10), std({ color: 0x7a5a3c, roughness: 0.4 }), drX + 0.14, drH + 0.048, drZ + 0.03);
  add(new THREE.CylinderGeometry(0.055, 0.045, 0.1, 18), std({ color: 0xb35e3a, roughness: 0.8 }), drX + 0.55, drH + 0.05, drZ);
  const leafMat = std({ color: 0x3e6b3a, roughness: 0.6, side: THREE.DoubleSide });
  const lrng = mulberry32(92);
  for (let i = 0; i < 9; i++) {
    const a = lrng() * 6.28, l = 0.11 + lrng() * 0.09;
    const leaf = new THREE.ConeGeometry(0.018, l, 6);
    add(leaf, leafMat, drX + 0.55 + Math.cos(a) * l * 0.3, drH + 0.1 + l * 0.45, drZ + Math.sin(a) * l * 0.3, { rx: Math.sin(a) * 0.5, rz: -Math.cos(a) * 0.5 });
  }

  // Framed prints above the dresser
  const frameDark = std({ color: 0x28241f, roughness: 0.5 });
  const artA = asTexture(artCanvas(11, ['#d9d1c0', '#b86a44', '#44606f', '#d3a84f']), { clampEdges: true });
  const artB = asTexture(artCanvas(12, ['#c9d0cc', '#35454e', '#8e9f8b', '#c98b5a']), { clampEdges: true });
  box(0.56, 0.74, 0.022, frameDark, drX - 0.36, 1.58, zBack + 0.012);
  add(new THREE.PlaneGeometry(0.5, 0.68), std({ map: artA, roughness: 0.7 }), drX - 0.36, 1.58, zBack + 0.0245, { cast: false });
  box(0.42, 0.56, 0.022, frameDark, drX + 0.28, 1.5, zBack + 0.012);
  add(new THREE.PlaneGeometry(0.36, 0.5), std({ map: artB, roughness: 0.7 }), drX + 0.28, 1.5, zBack + 0.0245, { cast: false });

  // Door on the back wall, left end
  const doorMat = std({ color: 0xe9e5dd, roughness: 0.5 });
  const doorX = -2.65, doorW = 0.86, doorH = 2.04;
  box(doorW + 0.12, doorH + 0.07, 0.022, trim, doorX, (doorH + 0.07) / 2, zBack + 0.011, { cast: false });
  box(doorW, doorH, 0.03, doorMat, doorX, doorH / 2, zBack + 0.02, { cast: false });
  for (const [py, ph] of [[0.5, 0.72], [1.46, 0.9]]) {
    box(doorW - 0.26, ph, 0.008, std({ color: 0xdedad1, roughness: 0.55 }), doorX, py, zBack + 0.037, { cast: false });
  }
  add(new THREE.SphereGeometry(0.03, 16, 12), std({ color: 0x4a4641, roughness: 0.3, metalness: 0.8 }), doorX + 0.34, 1.0, zBack + 0.07, { cast: false });

  // Light switch and an outlet: the small things that make a wall look lived in
  box(0.075, 0.115, 0.008, frameMat, doorX + 0.68, 1.2, zBack + 0.005, { cast: false });
  box(0.07, 0.11, 0.008, frameMat, 0.35, 0.3, zBack + 0.005, { cast: false });

  // Potted floor plant in the corner by the window
  const px = xMin + 0.42, pz = zBack + 0.42;
  add(new THREE.CylinderGeometry(0.17, 0.13, 0.32, 24), std({ color: 0x9a948a, roughness: 0.85 }), px, 0.16, pz);
  const prng = mulberry32(93);
  for (let i = 0; i < 26; i++) {
    const a = prng() * 6.28, l = 0.35 + prng() * 0.65, tilt = 0.15 + prng() * 0.6;
    const g = new THREE.ConeGeometry(0.035, l, 5);
    const m = add(g, std({ color: 0x35603a, roughness: 0.55, side: THREE.DoubleSide }), px + Math.cos(a) * tilt * l * 0.5, 0.32 + l * 0.48 * Math.cos(tilt), pz + Math.sin(a) * tilt * l * 0.5, {});
    m.rotation.set(Math.sin(a) * tilt, 0, -Math.cos(a) * tilt);
    m.scale.z = 0.25;
  }

  // A flush ceiling light, off during the day clip look
  add(new THREE.CylinderGeometry(0.16, 0.18, 0.05, 28), std({ color: 0xf0efeb, roughness: 0.4, emissive: 0xfff4e0, emissiveIntensity: 0.6 }), 0, height - 0.025, -0.4, { cast: false, receive: false });

  // ---- Lights: deliberately uneven, like a real bedroom ----
  const lights = {};
  // Off-screen window on the left wall, in front of the person: the key light. Spot with strong falloff so brightness
  // really changes as they walk across the room.
  const key = new THREE.SpotLight(0xf3f4ff, 62, 16, 1.02, 1, 1.8);
  key.position.set(xMin + 0.1, 1.85, 2.4);
  key.target.position.set(0.8, 0.95, -0.2);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  key.shadow.camera.near = 0.3; key.shadow.camera.far = 14;
  key.shadow.radius = 7; key.shadow.bias = -0.0006; key.shadow.normalBias = 0.02;
  scene.add(key, key.target);
  lights.key = key;
  // The visible window, weaker, from behind and to the side: gives rim light and a floor sheen.
  const rim = new THREE.SpotLight(0xe9f0ff, 13, 12, 1.1, 1, 1.7);
  rim.position.set(xMin + 0.1, 1.6, win.z);
  rim.target.position.set(1.2, 0.8, 0.4);
  scene.add(rim, rim.target);
  lights.rim = rim;
  // Warm bedside lamp
  const lamp = new THREE.PointLight(0xffb878, 2.1, 9, 1.9);
  lamp.position.set(nsX, 0.92, nsZ + 0.05);
  scene.add(lamp);
  lights.lamp = lamp;
  // Soft overhead: mainly gives the contact shadow under the feet.
  // It stands in for a diffuser about 40 cm across, so its shadow is very soft and never fully dark.
  const over = new THREE.SpotLight(0xfff6ea, 10, 8, 1.25, 1, 1.6);
  over.position.set(0, height - 0.05, 0.4);
  over.target.position.set(0, 0, 0.4);
  over.castShadow = true;
  over.shadow.mapSize.set(2048, 2048);
  over.shadow.camera.near = 0.2; over.shadow.camera.far = 5;
  over.shadow.radius = 26; over.shadow.bias = -0.0008; over.shadow.normalBias = 0.02;
  over.shadow.intensity = 0.55;
  scene.add(over, over.target);
  lights.over = over;

  return { group, lights, floor, skyMat, shadeMat };
}

// Contact shadows: dark radial decals on the floor, moved under the feet and body every sub-frame.
export function makeContactShadows(scene) {
  const [cc, c] = makeCanvas(256, 256);
  const g = c.createRadialGradient(128, 128, 0, 128, 128, 128);
  g.addColorStop(0, 'rgba(0,0,0,0.85)');
  g.addColorStop(0.5, 'rgba(0,0,0,0.4)');
  g.addColorStop(1, 'rgba(0,0,0,0)');
  c.fillStyle = g; c.fillRect(0, 0, 256, 256);
  const tex = new THREE.CanvasTexture(cc);
  const mk = (sx, sz, opacity) => {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ map: tex, transparent: true, opacity, depthWrite: false, color: 0x000000 }));
    m.rotation.x = -Math.PI / 2;
    m.scale.set(sx, sz, 1);
    m.renderOrder = 2;
    m.position.y = 0.0135;
    scene.add(m);
    return m;
  };
  return { body: mk(0.95, 0.75, 0.42), footL: mk(0.34, 0.42, 0.62), footR: mk(0.34, 0.42, 0.62) };
}
