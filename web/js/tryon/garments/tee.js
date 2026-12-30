// T-shirt. The geometry lives in top.js (torso shell, shoulder dome from the measured shoulder profile, rib collar, short sleeves);
// this file keeps the tee's fit table and the atlas constants the painters and occluders import.
import { Top, ATLAS, SLEEVE_Y0, COLLAR_Y0, DOME_LEN, sleeveMm, hemMmOf } from './top.js';

export { ATLAS, SLEEVE_Y0, COLLAR_Y0 };
export const SLEEVE_SCALE = 0.72; // atlas px per mm on the short sleeve

// sleeve: how far down the upper arm the sleeve ends (0..1). neck stays 1: the collar hugs the measured neck.
export const TEE_FIT = {
  slim:      { ease: 0.010, slack: 0.22, hem: -0.02, sleeve: 0.42, sleeveEase: 0.004, neck: 1.00, drape: 0.25 },
  regular:   { ease: 0.022, slack: 0.45, hem: -0.08, sleeve: 0.52, sleeveEase: 0.010, neck: 1.00, drape: 0.5 },
  relaxed:   { ease: 0.040, slack: 0.70, hem: -0.13, sleeve: 0.60, sleeveEase: 0.020, neck: 1.00, drape: 0.7 },
  oversized: { ease: 0.070, slack: 0.95, hem: -0.20, sleeve: 0.72, sleeveEase: 0.038, neck: 1.00, drape: 0.9 },
};
export function hemMm(fit) { return hemMmOf(TEE_FIT[fit] || TEE_FIT.regular); }
export function sleeveEndMm(fit) { return sleeveMm((TEE_FIT[fit] || TEE_FIT.regular).sleeve); }
export { DOME_LEN };

export const TEE_STYLE = {
  name: 'tee', thick: 0.003, neckline: 'crew', frontH: 0.012, hemStyle: 'plain', sleeve: 'short',
  sleeveScale: SLEEVE_SCALE, bodyN: 2.2, fits: TEE_FIT,
};

export class Tee extends Top {
  constructor(item) { super(item, TEE_STYLE); }
}
