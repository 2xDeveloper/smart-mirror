// Tube: a grid of rings stitched into a closed shell. u = 0.5 is front centre, u = 0 back centre, u = 0.25 the person's left.
// Pooled arrays, no per-frame allocation.

export const STRIDE = 12; // x y z, nx ny nz, u v, fold drape ao fade

// Perspective on ring offsets only. Ring centres sit on tracked joints, which already carry perspective. Vertices in front of or behind the
// centre shift toward or away from the principal point, so hems and cuffs below eye level curve like real ellipses instead of flat lines.
let pCx = 640, pCy = 360, pInvF = 0;
export function setPerspective(cx, cy, focalPx) { pCx = cx; pCy = cy; pInvF = focalPx > 0 ? 1 / focalPx : 0; }

const tables = new Map();
// Superellipse cross-section: exponent n = 2 is an ellipse, larger is boxier.
export function ringTable(segs, n = 2) {
  const key = segs + ':' + n;
  let t = tables.get(key);
  if (t) return t;
  const c = new Float32Array(segs + 1), s = new Float32Array(segs + 1), front = new Float32Array(segs + 1);
  const e = 2 / n;
  for (let i = 0; i <= segs; i++) {
    const a = (i / segs) * Math.PI * 2 - Math.PI / 2;
    const ca = Math.cos(a), sa = Math.sin(a);
    c[i] = Math.sign(ca) * Math.pow(Math.abs(ca), e);
    s[i] = Math.sign(sa) * Math.pow(Math.abs(sa), e);
    front[i] = sa > 0 ? sa * sa : 0;
  }
  t = { c, s, front };
  tables.set(key, t);
  return t;
}

export class Tube {
  constructor(rings, segs, { uFlip = false, rect = [0, 0, 1, 1] } = {}) {
    this.rings = rings;
    this.segs = segs;
    this.nv = rings * (segs + 1);
    this.P = new Float32Array(this.nv * 3);
    this.N = new Float32Array(this.nv * 3);
    this.ringV = new Float32Array(rings);
    this.ringFold = new Float32Array(rings);
    this.ringDrape = new Float32Array(rings);
    this.ringAo = new Float32Array(rings);
    this.ringFade = new Float32Array(rings);
    this.cx = new Float32Array(rings); this.cy = new Float32Array(rings); this.cz = new Float32Array(rings);
    this.uFlip = uFlip;
    this.rect = rect;
    this.aoU = null; // optional Float32Array(rings * (segs+1)) per-vertex AO multiplier
  }

  // Writes ring j. A, B are semi-axes in px along (sx,sy,sz) and (fx,fy,fz). drop: px added along (dropx,dropy,dropz), weighted by frontness.
  ring(j, table, x, y, z, sx, sy, sz, fx, fy, fz, A, B, v, fold, drape, ao, fade, drop = 0, ux = 0, uy = 0, uz = 0, flatFront = 0) {
    const P = this.P, c = table.c, s = table.s, fr = table.front;
    let p = j * (this.segs + 1) * 3;
    for (let i = 0; i <= this.segs; i++) {
      const ac = A * c[i];
      let bs = B * s[i];
      if (flatFront && s[i] > 0) bs *= 1 - flatFront * fr[i];
      const d = drop * fr[i];
      const oz = sz * ac + fz * bs + uz * d;
      const k = oz * pInvF;
      const qx = x + sx * ac + fx * bs + ux * d, qy = y + sy * ac + fy * bs + uy * d;
      P[p++] = qx - (qx - pCx) * k;
      P[p++] = qy - (qy - pCy) * k;
      P[p++] = z + oz;
    }
    this.cx[j] = x; this.cy[j] = y; this.cz[j] = z;
    this.ringV[j] = v; this.ringFold[j] = fold; this.ringDrape[j] = drape; this.ringAo[j] = ao; this.ringFade[j] = fade;
  }

  // Normals by central differences over the grid; wrap around the seam; oriented outward from the ring centres.
  computeNormals() {
    const P = this.P, N = this.N, segs = this.segs, rings = this.rings, row = segs + 1;
    let sign = 1;
    {
      // orientation test on a middle ring at u = 0.25
      const j = rings >> 1, i = segs >> 2;
      const n = this._rawNormal(j, i);
      const p = (j * row + i) * 3;
      const ox = P[p] - this.cx[j], oy = P[p + 1] - this.cy[j], oz = P[p + 2] - this.cz[j];
      sign = n[0] * ox + n[1] * oy + n[2] * oz >= 0 ? 1 : -1;
    }
    for (let j = 0; j < rings; j++) {
      for (let i = 0; i <= segs; i++) {
        const iw = i === segs ? 0 : i;
        const n = this._rawNormal(j, iw);
        const q = (j * row + i) * 3;
        N[q] = n[0] * sign; N[q + 1] = n[1] * sign; N[q + 2] = n[2] * sign;
      }
    }
  }

  _rawNormal(j, i) {
    const P = this.P, row = this.segs + 1, segs = this.segs, rings = this.rings;
    const i0 = i === 0 ? segs - 1 : i - 1, i1 = i === segs ? 1 : i + 1;
    const j0 = j === 0 ? 0 : j - 1, j1 = j === rings - 1 ? j : j + 1;
    const a = (j * row + i0) * 3, b = (j * row + i1) * 3, c = (j0 * row + i) * 3, d = (j1 * row + i) * 3;
    const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2];
    const vx = P[d] - P[c], vy = P[d + 1] - P[c + 1], vz = P[d + 2] - P[c + 2];
    let nx = vy * uz - vz * uy, ny = vz * ux - vx * uz, nz = vx * uy - vy * ux;
    const l = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
    _n[0] = nx / l; _n[1] = ny / l; _n[2] = nz / l;
    return _n;
  }

  writeTo(vbo, vOffset) {
    const P = this.P, N = this.N, segs = this.segs, rings = this.rings, row = segs + 1;
    const [u0, v0, u1, v1] = this.rect;
    let o = vOffset * STRIDE;
    const flip = this.uFlip;
    const aoU = this.aoU;
    for (let j = 0; j < rings; j++) {
      const v = v0 + (v1 - v0) * this.ringV[j];
      const fold = this.ringFold[j], drape = this.ringDrape[j], ao = this.ringAo[j], fade = this.ringFade[j];
      for (let i = 0; i < row; i++) {
        const q = (j * row + i) * 3;
        const uu = i / segs;
        vbo[o++] = P[q]; vbo[o++] = P[q + 1]; vbo[o++] = P[q + 2];
        vbo[o++] = N[q]; vbo[o++] = N[q + 1]; vbo[o++] = N[q + 2];
        vbo[o++] = u0 + (u1 - u0) * (flip ? 1 - uu : uu);
        vbo[o++] = v;
        vbo[o++] = fold; vbo[o++] = drape;
        vbo[o++] = aoU ? ao * aoU[j * row + i] : ao;
        vbo[o++] = fade;
      }
    }
    return vOffset + this.nv;
  }

  // Index quads for this tube into idx at position iOffset, with vertices starting at vBase.
  writeIndices(idx, iOffset, vBase) {
    const row = this.segs + 1;
    let o = iOffset;
    for (let j = 0; j < this.rings - 1; j++) {
      for (let i = 0; i < this.segs; i++) {
        const a = vBase + j * row + i, b = a + 1, c = a + row, d = c + 1;
        idx[o++] = a; idx[o++] = c; idx[o++] = b;
        idx[o++] = b; idx[o++] = c; idx[o++] = d;
      }
    }
    return o;
  }

  get indexCount() { return (this.rings - 1) * this.segs * 6; }
}

const _n = new Float32Array(3);

// Build a stable frame around a limb axis. Writes to out. (ax,ay,az) points ALONG the limb, from body outward.
// Limb "up" is -axis. side is perpendicular to up and to the reference front, so u = 0.5 stays on the body's front.
export function limbFrame(ax, ay, az, f, out) {
  const ux = -ax, uy = -ay, uz = -az;
  // side = up x front
  let sx = uy * f.fz - uz * f.fy, sy = uz * f.fx - ux * f.fz, sz = ux * f.fy - uy * f.fx;
  let n = Math.hypot(sx, sy, sz);
  if (n < 0.25) {
    // limb is nearly along the front axis: use the body's side axis instead
    const d = f.sx * ux + f.sy * uy + f.sz * uz;
    sx = f.sx - ux * d; sy = f.sy - uy * d; sz = f.sz - uz * d;
    n = Math.hypot(sx, sy, sz) || 1;
  }
  sx /= n; sy /= n; sz /= n;
  // front = side x up
  out.sx = sx; out.sy = sy; out.sz = sz;
  out.fx = sy * uz - sz * uy; out.fy = sz * ux - sx * uz; out.fz = sx * uy - sy * ux;
  return out;
}
