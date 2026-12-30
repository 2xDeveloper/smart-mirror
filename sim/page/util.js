// Small deterministic helpers. Nothing in the simulator may use Math.random or a wall clock.

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function rng() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
export const lerp = (a, b, t) => a + (b - a) * t;
export const smooth = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
export const DEG = Math.PI / 180;

// Smooth 2D value noise on a tile of the given integer period.
export function makeValueNoise(rng, period) {
  const g = new Float32Array(period * period);
  for (let i = 0; i < g.length; i++) g[i] = rng();
  const at = (x, y) => g[((y % period) + period) % period * period + ((x % period) + period) % period];
  return (x, y) => {
    const xi = Math.floor(x), yi = Math.floor(y);
    const fx = x - xi, fy = y - yi;
    const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
    const a = at(xi, yi), b = at(xi + 1, yi), c = at(xi, yi + 1), d = at(xi + 1, yi + 1);
    return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
  };
}

export function fbm(noise, x, y, octaves = 4) {
  let sum = 0, amp = 0.5, f = 1, tot = 0;
  for (let i = 0; i < octaves; i++) {
    sum += noise(x * f, y * f) * amp;
    tot += amp;
    amp *= 0.5;
    f *= 2;
  }
  return sum / tot;
}

// Deterministic 1D smooth wander in about [-1, 1], used for sway and exposure drift.
export function wander(t, seed = 0) {
  return (Math.sin(t * 0.73 + seed) + 0.6 * Math.sin(t * 1.37 + seed * 2.1) + 0.3 * Math.sin(t * 2.91 + seed * 3.7)) / 1.9;
}
