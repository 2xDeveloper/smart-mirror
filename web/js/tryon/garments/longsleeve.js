// Long-sleeve tee. The tee's torso, shoulder dome and rib collar from top.js, with full-length sleeves to the wrist
// (top.js _longSleeve: shoulder -> elbow -> wrist with blended frames, elbow and stacking folds, a snug rib cuff, kept in front of the
// shirt where the forearm crosses it). Atlas: the tee's torso layout; the sleeves start at SLEEVE_Y0 like the tee's but at
// LS_SLEEVE_SCALE px per mm, so a 63 cm sleeve fits above the hoodie-string strip (y 959).
import { Top, sleeveMm, hemMmOf } from './top.js';

export const LS_SLEEVE_SCALE = 0.33;
export const LS_CUFF_MM = 65;

// sleeve: where the sleeve ends on the arm chain (1 elbow, 2 wrist); a little past the wrist bone so it never reads as three-quarter.
export const LS_FIT = {
  slim:      { ease: 0.010, slack: 0.22, hem: -0.02, sleeve: 2.02, sleeveEase: 0.004, neck: 1.0, drape: 0.25 },
  regular:   { ease: 0.022, slack: 0.45, hem: -0.08, sleeve: 2.04, sleeveEase: 0.010, neck: 1.0, drape: 0.5 },
  relaxed:   { ease: 0.040, slack: 0.70, hem: -0.13, sleeve: 2.06, sleeveEase: 0.018, neck: 1.0, drape: 0.7 },
  oversized: { ease: 0.070, slack: 0.95, hem: -0.20, sleeve: 2.08, sleeveEase: 0.030, neck: 1.0, drape: 0.9 },
};

export const LS_STYLE = {
  name: 'longsleeve', thick: 0.003, neckline: 'crew', frontH: 0.012, hemStyle: 'plain', sleeve: 'long',
  sleeveScale: LS_SLEEVE_SCALE, bodyN: 2.2, fits: LS_FIT,
  // ring positions along the arm chain for a sleeve ending at 2.0 (scaled to the fit's end), denser at the elbow and the cuff
  longA: [0.08, 0.32, 0.56, 0.78, 0.92, 1.05, 1.2, 1.42, 1.64, 1.8, 1.9, 2.0],
  cut: [0.05, 0.037],  // loosest cloth radius on the upper arm and the forearm (m), before the person's own size
  cuffLen: 0.12, cuffR: 0.031, stack: 1,
};

export function lsHemMm(fit) { return hemMmOf(LS_FIT[fit] || LS_FIT.regular); }
export function lsSleeveEndMm(fit) { return sleeveMm((LS_FIT[fit] || LS_FIT.regular).sleeve); }

export class LongSleeve extends Top {
  constructor(item) { super(item, LS_STYLE); }
}
