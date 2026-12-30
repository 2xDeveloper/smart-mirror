// Depth-only occluders: head, neck, bare forearms and hands. They write depth, no colour, so the camera image of a real
// hand or face stays visible in front of a garment.
import { Tube, ringTable, limbFrame } from './tube.js';
import { TEE_FIT } from './tee.js';

const SEG = 10;
const t = ringTable(SEG, 2);
const ARM_RINGS = 7, HEAD_RINGS = 7, NECK_RINGS = 3;
const fr = {}, lf = {};

export class Occluders {
  constructor() {
    this.arms = [new Tube(ARM_RINGS, SEG), new Tube(ARM_RINGS, SEG)];
    this.head = new Tube(HEAD_RINGS, SEG);
    this.neck = new Tube(NECK_RINGS, SEG);
    this.tubes = [this.arms[0], this.arms[1], this.head, this.neck];
  }

  build(body, fitName, hasSleeve, sleeveEnd = null) {
    const s = body.pxPerM;
    const X = body.X, Y = body.Y, Z = body.Z;
    body.spineAt(0.7, fr);
    // A forearm that is at all forward of the torso centre is forced in front of the garment shell. Tracker depth is noisy and
    // a hand vanishing under the shirt looks far worse than a hand slightly too far forward.
    const shellFront = fr.z - 0.24 * s;
    const armScale = Math.max(0.55, Math.min(1.35, body.armLearned[2] / 0.049));
    // sleeveEnd is where the top's sleeve ends on the arm chain (0..1 upper arm, 1..2 forearm, from garment.sleeveCover(fit)). A sleeve
    // that covers the forearm (long sleeves, hoodies) must not be cut: only the hand occludes.
    const longSl = !!hasSleeve && sleeveEnd != null && sleeveEnd > 1;
    const startF = hasSleeve ? (sleeveEnd != null ? Math.min(0.95, sleeveEnd) : (TEE_FIT[fitName] || TEE_FIT.regular).sleeve) + 0.03 : 0.25;
    for (let k = 0; k < 2; k++) {
      const sh = 11 + k, el = 13 + k, wr = 15 + k, pi = 17 + k, ix = 19 + k;
      const tube = this.arms[k];
      const tipx = 0.5 * (X[pi] + X[ix]), tipy = 0.5 * (Y[pi] + Y[ix]), tipz = 0.5 * (Z[pi] + Z[ix]);
      // Hand-only occluder under a long sleeve. It starts a third of the way from the wrist to the fingers, past the cuff.
      const hx0 = X[wr] + (tipx - X[wr]) * 0.35, hy0 = Y[wr] + (tipy - Y[wr]) * 0.35, hz0 = Z[wr] + (tipz - Z[wr]) * 0.35;
      const pts = longSl ? [
        [hx0, hy0, hz0, 0], [hx0, hy0, hz0, 0], [hx0, hy0, hz0, 0], [hx0, hy0, hz0, 0],
        [hx0, hy0, hz0, 0.036],
        [tipx, tipy, tipz, 0.044],
        [X[wr] + (tipx - X[wr]) * 1.5, Y[wr] + (tipy - Y[wr]) * 1.5, Z[wr] + (tipz - Z[wr]) * 1.5, 0.032],
      ] : [
        [X[sh] + (X[el] - X[sh]) * startF, Y[sh] + (Y[el] - Y[sh]) * startF, Z[sh] + (Z[el] - Z[sh]) * startF, 0.05],
        [X[sh] + (X[el] - X[sh]) * 0.85, Y[sh] + (Y[el] - Y[sh]) * 0.85, Z[sh] + (Z[el] - Z[sh]) * 0.85, 0.046],
        [X[el], Y[el], Z[el], 0.045],
        [0.5 * (X[el] + X[wr]), 0.5 * (Y[el] + Y[wr]), 0.5 * (Z[el] + Z[wr]), 0.04],
        [X[wr], Y[wr], Z[wr], 0.032],
        [tipx, tipy, tipz, 0.044],
        [X[wr] + (tipx - X[wr]) * 1.5, Y[wr] + (tipy - Y[wr]) * 1.5, Z[wr] + (tipz - Z[wr]) * 1.5, 0.032],
      ];
      for (let j = 0; j < ARM_RINGS; j++) {
        const a = pts[Math.max(0, j - 1)], b = pts[Math.min(ARM_RINGS - 1, j + 1)], p = pts[j];
        let ax = b[0] - a[0], ay = b[1] - a[1], az = b[2] - a[2];
        if (longSl && j < 4) { ax = tipx - X[wr]; ay = tipy - Y[wr]; az = tipz - Z[wr]; } // collapsed rings still need an axis
        const n = Math.hypot(ax, ay, az) || 1; ax /= n; ay /= n; az /= n;
        limbFrame(ax, ay, az, fr, lf);
        const r = p[3] * s * armScale;
        let z = p[2];
        if (z < fr.z + 0.03 * s) z = Math.min(z, shellFront);
        // fold = 1 tags arm and hand occluders for the camera check in DEPTH_FS: they cut the garment only where the camera does not
        // see the real shirt. Seen from behind with hands on the hips, the tracker can put the hands in front, and an unchecked cut
        // would show hand-shaped patches of the real shirt.
        tube.ring(j, t, p[0], p[1], z, lf.sx, lf.sy, lf.sz, lf.fx, lf.fy, lf.fz, r, r, 0, 1, 0, 1, 1);
      }
      tube.computeNormals();
    }
    // Head: ellipsoid around the ears.
    const hx = 0.5 * (X[7] + X[8]), hy = 0.5 * (Y[7] + Y[8]), hz = 0.5 * (Z[7] + Z[8]);
    let ux = hx - body.Sx, uy = hy - body.Sy, uz = hz - body.Sz;
    const un = Math.hypot(ux, uy, uz) || 1; ux /= un; uy /= un; uz /= un;
    limbFrame(-ux, -uy, -uz, fr, lf);
    const prof = [[-0.13, 0.35], [-0.1, 0.72], [-0.05, 0.95], [0.0, 1], [0.05, 0.95], [0.1, 0.72], [0.13, 0.3]];
    for (let j = 0; j < HEAD_RINGS; j++) {
      const d = prof[j][0] * s, r = prof[j][1] * 0.1 * s;
      this.head.ring(j, t, hx + ux * d, hy + uy * d, hz + uz * d, lf.sx, lf.sy, lf.sz, lf.fx, lf.fy, lf.fz, r, r * 1.1, 0, 0, 0, 1, 1);
    }
    this.head.computeNormals();
    // Neck: from just below the collar to the skull.
    // It follows the measured neck (body.neckHalf) and the spine axis up to the neckline, and is shallow front-to-back: it must hide the
    // back of the collar behind the neck but never cut the front collar, also when the head is forward of the shoulders.
    const nr = Math.max(0.042, Math.min(0.075, body.neckHalf || 0.056 * body.shoulderHalf / 0.19));
    const lenM = Math.hypot(body.Sx - body.Hx, body.Sy - body.Hy, body.Sz - body.Hz) / s || 0.5;
    for (let j = 0; j < NECK_RINGS; j++) {
      let x, y, z, rs = (nr + 0.003) / 0.951 * s, rf = rs * 0.62;
      if (j < 2) {
        body.spineAt(1 + (j === 0 ? 0 : 0.11) / lenM, fr);
        x = fr.x; y = fr.y; z = fr.z;
      } else { x = hx; y = hy; z = hz; rf = rs * 0.9; }
      this.neck.ring(j, t, x, y, z, lf.sx, lf.sy, lf.sz, lf.fx, lf.fy, lf.fz, rs, rf, 0, 0, 0, 1, 1);
    }
    this.neck.computeNormals();
  }
}
