// All GLSL. WebGL2, plain RGBA8 targets, no extensions.
// Lighting is done in linear light with a gamma-2 approximation (x*x in, sqrt out): cheap on the Pi's V3D, close to the camera's curve.
//
// Per-pixel cost (counted from the code):
//   garment FS: 7 texture fetches (design, real fabric scan, fold, fold height, camera x3), ~150 ALU ops (incl. 2 log2, 2 tanh, 1 exp2 for
//   the transfer). Runs only on garment pixels. Garment VS: 6 probe texelFetch + 4 arm-shadow segments per vertex (~5k vertices).
//   composite FS: camera 1 + mask 1 + layer 4 + contact-shadow 1 = 7 fetches; +2 (velocity) only on frames with motion.
//   velocity pass: garment geometry again into a 1/4 x 1/4 target (1/16 of the pixels), 0 texture fetches. Skipped when nothing moves.
//   probe pass: 8 x 1 pixels; the white-patch texel loops 2 x 48 fetches once per frame.

export const GARMENT_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
layout(location=1) in vec3 aNor;
layout(location=2) in vec2 aUV;
layout(location=3) in vec4 aX;
uniform vec4 uProj;
uniform float uZScale;
uniform float uZBias;
uniform vec2 uCamSize;
uniform vec4 uCamXf;   // rotated-frame uv -> texture uv: mat2
uniform vec2 uCamOff;
uniform sampler2D uProbe;
uniform vec4 uAxis;    // body centre line in camera px: hip centre (xy), shoulder centre (zw)
uniform vec2 uHalfW;   // torso half-width in camera px at the hips (x) and the shoulders (y)
uniform vec4 uZone;    // front of the real torso, where real prints sit: ellipse centre (xy), radii (zw) in camera px; z = 0 off
uniform vec3 uExpo;    // white-patch reflectance, room reflectance, exposure gain
uniform vec4 uArmSeg[4];  // forearm and hand segments in camera px (x0, y0, x1, y1)
uniform vec4 uArmInf[4];  // z (camera px, -z toward the camera), radius (px), weight (0 = off), unused
out vec3 vN;
out vec2 vUV;
out vec2 vCam;
out vec4 vX;
out vec2 vOcc;         // body occlusion (1 = open), print-zone weight (1 = inside)
flat out vec3 vE;      // light falling on a white surface, linear rgb, in the camera's exposure and white balance
flat out vec3 vL;      // key light direction (camera space: x right, y down, -z toward the camera)
flat out vec3 vRefK;   // chromaticity of the real shirt's sides (light probes 2, 3, 5, 6): its base colour, where prints rarely are
const vec3 LW = vec3(0.299, 0.587, 0.114);
void main() {
  vec2 p = aPos.xy * uProj.xy + uProj.zw;
  gl_Position = vec4(p, clamp((aPos.z - uZBias) * uZScale, -0.99, 0.99), 1.0);
  // The real torso's sides (probes 2, 3 at shoulder height, 5, 6 at the waist): the shirt's base colour, and the key light's balance.
  vec3 q2 = texelFetch(uProbe, ivec2(2, 0), 0).rgb, q3 = texelFetch(uProbe, ivec2(3, 0), 0).rgb;
  vec3 q5 = texelFetch(uProbe, ivec2(5, 0), 0).rgb, q6 = texelFetch(uProbe, ivec2(6, 0), 0).rgb;
  {
    vec3 sd = q2 * q2 + q3 * q3 + q5 * q5 + q6 * q6;
    vRefK = sd / (sd.r + sd.g + sd.b + 0.004);
  }
  vN = aNor;
  vUV = aUV;
  vX = aX;
  vec2 c = aPos.xy / uCamSize;
  vCam = mat2(uCamXf.xy, uCamXf.zw) * c + uCamOff;

  // Exposure and white balance: a white garment is as bright and as tinted as the brightest real surfaces
  // (white patch, robust percentile from the probe pass), never darker than the room average implies.
  vec3 room = texelFetch(uProbe, ivec2(0, 0), 0).rgb;
  vec3 wp = texelFetch(uProbe, ivec2(4, 0), 0).rgb;
  room *= room; wp *= wp;
  float roomY = dot(room, LW) + 1e-4, wpY = dot(wp, LW) + 1e-4;
  // White balance from the white patch (ceiling, sheets, doors), barely from the room average, which is mostly the person's own skin
  // and clothes and would tint a virtual white tee pink.
  vec3 tint = mix(wp / wpY, room / roomY, 0.12);
  tint = clamp(mix(vec3(1.0), tint, 0.85), 0.6, 1.6);
  float level = clamp(max(wpY / uExpo.x, roomY / uExpo.y) * uExpo.z, 0.04, 1.5);
  vE = tint * level;

  // Key light: left/right balance from both sides of the real torso at shoulder and waist height.
  float lS = dot(q2, LW), rS = dot(q3, LW);
  float lW = dot(q5, LW), rW = dot(q6, LW);
  float bal = clamp(((rS + rW) - (lS + lW)) / (lS + lW + rS + rW + 0.06), -0.5, 0.5);
  vL = normalize(vec3(bal * 1.5, -0.42, -0.9));

  // Body occlusion: surfaces that face the body's centre line from close by (inner thighs, crotch, inner sleeves, armpits)
  // receive less room light. Analytic, per vertex.
  vec2 hip = uAxis.xy, sho = uAxis.zw;
  vec2 ax = sho - hip;
  float al = length(ax) + 1e-3;
  vec2 ad = ax / al;
  float t = dot(aPos.xy - hip, ad) / al;
  vec2 toAx = hip + ad * (t * al) - aPos.xy;
  float dist = length(toAx) + 1e-3;
  float hw = max(mix(uHalfW.x, uHalfW.y, clamp(t, 0.0, 1.0)), 1.0);
  float facing = dot(aNor.xy, toAx / dist);
  float nearLeg = 1.0 - smoothstep(0.25, 0.95, dist / hw);
  float nearArm = 1.0 - smoothstep(0.05, 0.55, (dist - hw) / hw);
  float near = mix(nearLeg, nearArm, smoothstep(-0.08, 0.12, t));
  float occ = 1.0 - 0.42 * smoothstep(0.1, 0.7, facing) * near * step(1.0, uHalfW.x);
  // Real arms in front of the garment shade it (crossed arms, hands on the belly): soft occlusion around each forearm and hand that is in
  // front of this vertex, a little below it (room light comes from above). Without it a tee looks pasted on behind the arms.
  for (int i = 0; i < 4; i++) {
    vec4 inf = uArmInf[i];
    if (inf.z <= 0.0) continue;
    vec2 sa = uArmSeg[i].xy + vec2(0.0, inf.y * 0.6), sb = uArmSeg[i].zw + vec2(0.0, inf.y * 0.6);
    vec2 ab = sb - sa;
    float hh = clamp(dot(aPos.xy - sa, ab) / max(dot(ab, ab), 1.0), 0.0, 1.0);
    float dd = length(aPos.xy - sa - ab * hh);
    float nearA = 1.0 - smoothstep(inf.y * 0.7, inf.y * 3.2, dd);
    float front = smoothstep(inf.y * 0.4, inf.y * 1.6, aPos.z - inf.x);
    occ *= 1.0 - 0.42 * nearA * front * inf.z;
  }
  vec2 zd = (aPos.xy - uZone.xy) / max(uZone.zw, vec2(1.0));
  float zone = uZone.z > 0.0 ? 1.0 - smoothstep(0.55, 1.0, length(zd)) : 0.0;
  vOcc = vec2(occ, zone);
}`;

export const GARMENT_FS = `#version 300 es
precision highp float;
in vec3 vN;
in vec2 vUV;
in vec2 vCam;
in vec4 vX;  // fold, drape, ao, fade
in vec2 vOcc;
flat in vec3 vE;
flat in vec3 vL;
flat in vec3 vRefK;
uniform float uTopFalloff;  // overhead-light falloff down a top's torso (0 = off)
uniform sampler2D uCam;
uniform sampler2D uDesign;
uniform sampler2D uFabric;
uniform sampler2D uFold;
uniform sampler2D uFoldH;
uniform vec4 uMat;   // transfer, fabric normal, sheen, mottle
uniform vec4 uMat2;  // wrap, specular, gloss, fuzz
uniform vec2 uTex;   // fabric tiling, fold tiling
uniform float uFoldQ;
uniform float uBlackLift;
uniform vec3 uLod;   // camera LODs: ~1 cm, ~5 cm, ~20 cm on the body
uniform vec4 uTune;  // fine fold limit, mid fold limit, chroma gate, design LOD bias
uniform vec2 uInner; // inside-of-garment light, highlight shoulder start
out vec4 o;
const vec3 LW = vec3(0.299, 0.587, 0.114);
void main() {
  float fade = vX.w;
  if (fade < 0.004) discard;
  vec3 N = normalize(vN);
  // Outer face has its normal pointing toward the camera (-z). Otherwise we are looking at the inside of the shell.
  float inner = step(0.0, N.z);
  if (inner > 0.5) N = -N;
  float ndv = clamp(-N.z, 0.0, 1.0);

  // Design atlas, slightly softened like the camera would see a print; to linear light.
  vec3 alb = texture(uDesign, vUV, uTune.w).rgb;
  alb *= alb;
  vec4 fab = texture(uFabric, vUV * uTex.x);
  vec4 fold = texture(uFold, vUV * uTex.y);
  vec2 fh = texture(uFoldH, vUV * uTex.y).rg - 0.5;

  // Perturb the normal with fabric and fold maps. Tangent frame approximated from the normal.
  // Drape stays weak: strong streaks read as fur, while a real tee drapes in a few broad soft folds.
  // A negative fold attribute marks cloth whose back face is meant to be seen lit (a hood's lining), not a dark opening.
  float foldS = abs(vX.x);
  vec2 d = (fab.rg - 0.5) * uMat.y + uFoldQ * ((fold.rg - 0.5) * foldS * 1.0 + (fold.ba - 0.5) * vX.y * 0.55);
  vec3 T = normalize(cross(vec3(0.0, 1.0, 0.0), N) + vec3(1e-4, 0.0, 0.0));
  vec3 B = cross(N, T);
  vec3 Np = normalize(N + T * d.x + B * d.y);

  // Soft wrap light from the estimated key, plus sky-over-floor ambient. Normalized: a surface facing the camera = 1.
  float w = uMat2.x;
  float ndl = dot(Np, vL);
  float dif = max(0.0, (ndl + w) / (1.0 + w));
  // A soft sky term: with a stronger one the shoulders get much brighter than the chest and read as a lit cape.
  float amb = mix(0.62, 0.98, 0.5 - 0.5 * Np.y);
  float nrm = 0.4 * 0.8 + 0.66 * max(0.0, (-vL.z + w) / (1.0 + w));
  float lit = (0.4 * amb + 0.66 * dif) / nrm;
  // Folds read as light and dark even under a frontal light; valleys get less light (cavity), crests a touch more.
  lit *= 1.0 + (d.x * vL.x - d.y * vL.y) * 0.35;
  lit *= clamp(1.0 + uFoldQ * (fh.x * foldS * 0.6 + fh.y * vX.y * 0.45), 0.6, 1.12);
  // Volume: the sides of a tube turn away from the room.
  lit *= mix(0.68, 1.0, smoothstep(0.0, 0.55, ndv));
  lit *= vX.z * vOcc.x;

  // Luminance transfer: real folds and shadows from the camera image, in linear light, at two scales.
  // Only shading passes: a change of chromaticity (prints, skin against a sleeve) or a big step (print outlines) is rejected,
  // and the front of the real torso (where prints sit) passes less of the mid scale.
  vec3 c0 = textureLod(uCam, vCam, uLod.x).rgb;
  vec3 c1 = textureLod(uCam, vCam, uLod.y).rgb;
  vec3 c2 = textureLod(uCam, vCam, uLod.z).rgb;
  c0 *= c0; c1 *= c1; c2 *= c2;
  float y0 = dot(c0, LW) + 0.003, y1 = dot(c1, LW) + 0.003, y2 = dot(c2, LW) + 0.003;
  vec3 k0 = c0 / (c0.r + c0.g + c0.b + 0.004);
  vec3 k1 = c1 / (c1.r + c1.g + c1.b + 0.004);
  vec3 k2 = c2 / (c2.r + c2.g + c2.b + 0.004);
  // Mean-preserving, in stops: a soft symmetric limit (tanh), so a noisy ratio cannot darken more than it brightens and turn a white
  // tee grey and blotchy. Reliability gate: over dark cloth (y1 low) the ratio is sensor noise and JPEG blocks, not folds.
  float l01 = log2(y0 / y1), l12 = log2(y1 / y2);
  float rel = smoothstep(0.010, 0.045, y1);
  // Step gates: real folds on a worn tee are within about +-0.3 stops at these scales; prints and logos are steps of a stop or more,
  // and their soft edges sit in between, so the window is narrow (a wide one draws a ghost outline of a real print on the virtual tee).
  float g01 = (1.0 - smoothstep(uTune.z, uTune.z * 2.5, length(k0 - k1))) * (1.0 - smoothstep(0.12, 0.35, abs(l01))) * rel;
  float g12 = (1.0 - smoothstep(uTune.z, uTune.z * 2.5, length(k1 - k2))) * (1.0 - smoothstep(0.15, 0.45, abs(l12))) * rel;
  // Prints leak mostly through their edges at the fine scale: also reject fine detail whose colour differs from the 20 cm colour around
  // it (a print or logo on the real shirt), and nearly all of it in the front-of-torso print zone.
  g01 *= (1.0 - smoothstep(uTune.z, uTune.z * 2.5, length(k0 - k2))) * (1.0 - 0.9 * vOcc.y);
  g12 *= 1.0 - 0.85 * vOcc.y;
  // And only where the real cloth has the shirt's own base colour (its sides): a print's colour, and the 20 cm halo around a print
  // that mixes it in, fail this, so neither shows through as a ghost or a light / dark outline.
  float base1 = 1.0 - smoothstep(0.035, 0.08, length(k1 - vRefK)), base2 = 1.0 - smoothstep(0.035, 0.08, length(k2 - vRefK));
  g01 *= base1 * base2;
  g12 *= base1 * base2;
  float e = uTune.x * tanh(l01 / uTune.x) * g01 + uTune.y * tanh(l12 / uTune.y) * g12;
  lit *= exp2(uMat.x * e);
  // Overhead room light on a torso: on camera a real tee is about 20% darker (sRGB) at the belly than at the chest, and a virtual tee
  // without that drop looks computer-made. The camera picture cannot supply it at this scale (the neighbourhood mixes in the face above
  // and the pants below), so it is a fixed falloff down the tops atlas, from the upper chest (70 mm below the neck seam) to the belly.
  if (vUV.y < 0.72) lit *= 1.0 - uTopFalloff * smoothstep(0.07, 0.5, vUV.y);

  float mottle = 1.0 + (fab.b - 0.5) * uMat.w;
  vec3 col = alb * mottle * vE * lit;
  // Camera veil: no cloth is truly black on a webcam. Black items get more (worn black cotton and denim).
  col += vE * (0.006 + 0.012 * uBlackLift) * (0.5 + 0.5 * dif) * vX.z;
  // Sheen and fuzz at grazing angles (denim, fleece, suede); a soft highlight for leather and rubber.
  float gr = 1.0 - ndv;
  col += vE * (uMat.z * gr * gr * gr + uMat2.w * gr * gr * (0.4 + 0.6 * dif)) * vX.z;
  if (uMat2.y > 0.0) {
    vec3 H = normalize(vL + vec3(0.0, 0.0, -1.0));
    col += vE * (uMat2.y * pow(max(dot(Np, H), 0.0), uMat2.z)) * vX.z * vOcc.x;
  }
  if (inner > 0.5) col *= vX.x < 0.0 ? 0.82 : uInner.x;
  col = sqrt(col);
  // Highlights roll off like the camera's instead of clipping.
  col -= max(col - uInner.y, 0.0) * 0.55;
  // A garment at partial confidence still reads as cloth, not as a ghost: alpha rises faster than the fade.
  float a = smoothstep(0.0, 0.7, fade);
  o = vec4(col * a, a);
}`;

// Occluders (depth only). Arm and hand occluders (aX.x = 1) are checked against the camera: a fragment whose camera pixel looks like
// the real shirt is not a visible hand or forearm (tracker depth is unreliable, worst from behind), so it does not cut the garment.
// The shirt's colour is the closest-agreeing pair of the four torso-side light probes (2, 3, 5, 6): a hand resting on one or two
// probes is outvoted. If no pair agrees (multi-colour shirt, probes off the body) the check is off and every occluder cuts, as before.
export const DEPTH_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
layout(location=3) in vec4 aX;
uniform vec4 uProj;
uniform float uZScale;
uniform vec2 uCamSize;
uniform vec4 uCamXf;
uniform vec2 uCamOff;
uniform sampler2D uProbe;
uniform float uChk;
uniform float uSkinOk;   // 1 once probe 7 holds the face's skin colour
out vec2 vCam;
flat out vec4 vRef;   // rgb: the real shirt's colour (camera values), a: 1 = check this fragment
flat out vec4 vSkin;  // rgb: skin colour from the face, a: 1 = usable (seen, and clearly different from the shirt)
const vec3 LW = vec3(0.299, 0.587, 0.114);
float cd(vec3 a, vec3 b) {
  vec3 ca = a / (a.r + a.g + a.b + 0.03), cb = b / (b.r + b.g + b.b + 0.03);
  return length(ca - cb) * 10.0 + abs(log((dot(a, LW) + 0.02) / (dot(b, LW) + 0.02)));
}
void main() {
  vec2 p = aPos.xy * uProj.xy + uProj.zw;
  gl_Position = vec4(p, clamp(aPos.z * uZScale, -0.99, 0.99), 1.0);
  vCam = mat2(uCamXf.xy, uCamXf.zw) * (aPos.xy / uCamSize) + uCamOff;
  vRef = vec4(0.0);
  vSkin = vec4(0.0);
  if (aX.x > 0.5 && uChk > 0.5) {
    vec3 q[4];
    q[0] = texelFetch(uProbe, ivec2(2, 0), 0).rgb; q[1] = texelFetch(uProbe, ivec2(3, 0), 0).rgb;
    q[2] = texelFetch(uProbe, ivec2(5, 0), 0).rgb; q[3] = texelFetch(uProbe, ivec2(6, 0), 0).rgb;
    float best = 1e3; vec3 ref = vec3(0.0);
    for (int i = 0; i < 3; i++) for (int j = i + 1; j < 4; j++) {
      float d = cd(q[i], q[j]);
      if (d < best) { best = d; ref = 0.5 * (q[i] + q[j]); }
    }
    if (best < 0.5) vRef = vec4(ref, 1.0);
    vec3 sk = texelFetch(uProbe, ivec2(7, 0), 0).rgb;
    if (best < 0.5 && uSkinOk > 0.5 && cd(sk, ref) > 0.6) vSkin = vec4(sk, 1.0);
  }
}`;
// Hem contact shadow: alpha comes from the fade attribute.
export const SHADOW_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
layout(location=3) in vec4 aX;
uniform vec4 uProj;
uniform float uZScale;
uniform float uZBias;
out float vA;
void main() {
  vec2 p = aPos.xy * uProj.xy + uProj.zw;
  gl_Position = vec4(p, clamp((aPos.z - uZBias) * uZScale, -0.99, 0.99), 1.0);
  vA = aX.w;
}`;
export const SHADOW_FS = `#version 300 es
precision mediump float;
in float vA;
out vec4 o;
void main() { o = vec4(0.0, 0.0, 0.0, vA); }`;

export const DEPTH_FS = `#version 300 es
precision mediump float;
uniform sampler2D uCam;
in vec2 vCam;
flat in vec4 vRef;
flat in vec4 vSkin;
out vec4 o;
const vec3 LW = vec3(0.299, 0.587, 0.114);
float cd(vec3 a, vec3 b) {
  vec3 ca = a / (a.r + a.g + a.b + 0.03), cb = b / (b.r + b.g + b.b + 0.03);
  return length(ca - cb) * 12.0 + abs(log((dot(a, LW) + 0.02) / (dot(b, LW) + 0.02)));
}
void main() {
  if (vRef.a > 0.5) {
    vec3 c = textureLod(uCam, vCam, 1.0).rgb, r = vRef.rgb;
    if (vSkin.a > 0.5) {
      // With a skin reference: cut only where the camera sees skin, and something more like skin than like the shirt. This also
      // drops prints and logos on the real shirt under a hand the tracker put in front (seen from behind).
      float dK = cd(c, vSkin.rgb);
      if (dK > 1.0 || dK > cd(c, r)) discard;
    } else {
      vec3 cc = c / (c.r + c.g + c.b + 0.03), cr = r / (r.r + r.g + r.b + 0.03);
      // Same chromaticity and within ~1.5x of the shirt's brightness (its folds and shading): this is shirt, not skin. Skin vs a
      // brown tee differs mostly in brightness (2-3x), skin vs a white tee in chromaticity, skin vs a black tee in both.
      if (length(cc - cr) < 0.035 && abs(log((dot(c, LW) + 0.02) / (dot(r, LW) + 0.02))) < 0.4) discard;
    }
  }
  o = vec4(0.0);
}`;

// Velocity pass: screen-space motion of each garment vertex since the previous camera frame, premultiplied by coverage,
// into a small target. The composite blurs the garment along it, like the camera's shutter blurs a moving arm.
export const VEL_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
layout(location=3) in vec4 aX;
layout(location=4) in vec2 aPrev;
uniform vec4 uProj;
uniform float uZScale;
uniform float uZBias;
uniform float uMotionK;  // blur length per frame of motion (shutter time / frame interval)
out vec3 vV;
void main() {
  vec2 p = aPos.xy * uProj.xy + uProj.zw;
  gl_Position = vec4(p, clamp((aPos.z - uZBias) * uZScale, -0.99, 0.99), 1.0);
  vV = vec3((aPos.xy - aPrev) * uProj.xy * (0.5 * uMotionK), aX.w);
}`;
export const VEL_FS = `#version 300 es
precision highp float;
in vec3 vV;
uniform float uVelRange;
out vec4 o;
void main() {
  float a = smoothstep(0.0, 0.7, vV.z);
  if (a < 0.004) discard;
  vec2 e = clamp(vV.xy / uVelRange, -1.0, 1.0) * 0.5 + 0.5;
  o = vec4(e * a, 0.0, a);
}`;

export const FS_TRI_VS = `#version 300 es
precision highp float;
out vec2 vNdc;
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  vNdc = p * 2.0 - 1.0;
  gl_Position = vec4(vNdc, 0.0, 1.0);
}`;

// Writes 8x1 probe texels, blended over time, no CPU readback:
// 0 room average, 1 chest, 2 torso image-left (shoulder height), 3 torso image-right (shoulder height),
// 4 white patch (robust bright percentile of the whole picture), 5 torso image-left (waist), 6 torso image-right (waist),
// 7 skin: the nose, finer, with its own blend (uBlend7 = 0 freezes it while the face is not seen; used by DEPTH_FS).
export const PROBE_FS = `#version 300 es
precision highp float;
uniform sampler2D uCam;
uniform vec2 uPts[8];
uniform float uBlend;
uniform float uBlend7;
out vec4 o;
const vec3 LW = vec3(0.299, 0.587, 0.114);
vec2 gridPt(int k) { return vec2(float(k % 8) + 0.5, float(k / 8) + 0.5) / vec2(8.0, 6.0); }
void main() {
  int i = int(gl_FragCoord.x);
  if (i == 4) {
    // The 4th brightest of 48 coarse samples (~92nd percentile), then the mean colour of samples near that level,
    // excluding clipped lamps and windows.
    float ys[48];
    for (int k = 0; k < 48; k++) ys[k] = dot(textureLod(uCam, gridPt(k), 4.5).rgb, LW);
    float lo = 0.0, hi = 1.0;
    for (int it = 0; it < 7; it++) {
      float m = 0.5 * (lo + hi);
      int n = 0;
      for (int k = 0; k < 48; k++) n += ys[k] > m ? 1 : 0;
      if (n >= 4) lo = m; else hi = m;
    }
    vec3 acc = vec3(0.0);
    float cnt = 0.0;
    for (int k = 0; k < 48; k++) {
      if (ys[k] >= lo - 0.08 && ys[k] < 0.97) { acc += textureLod(uCam, gridPt(k), 4.5).rgb; cnt += 1.0; }
    }
    o = vec4(cnt > 0.0 ? acc / cnt : vec3(lo), uBlend);
    return;
  }
  float lod = i == 0 ? 12.0 : (i == 7 ? 2.5 : 4.8);
  o = vec4(textureLod(uCam, uPts[i], lod).rgb, i == 7 ? uBlend7 : uBlend);
}`;

export const COMPOSITE_FS = `#version 300 es
precision highp float;
in vec2 vNdc;
uniform sampler2D uCam;
uniform sampler2D uLayer;
uniform sampler2D uMask;
uniform sampler2D uVel;
uniform vec2 uCover;   // sx, sy
uniform float uMirror;
uniform vec4 uCamXf;
uniform vec2 uCamOff;
uniform vec2 uTexel;   // 1 / layer size
uniform float uHasMask;
uniform float uFrame;
uniform float uSoft;
uniform float uMotion;   // 1 when the velocity target holds motion for this frame
uniform float uVelRange; // uv per unit of encoded velocity
uniform vec3 uGrain;     // sigma on the garment, extra sigma on dark garment, sigma on the whole picture (film)
uniform mat3 uGrade;     // filter colour matrix
uniform vec4 uCurve;     // contrast, pivot, black lift, saturation
uniform float uVig;      // vignette
out vec4 o;
const vec3 LW = vec3(0.299, 0.587, 0.114);
float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233)) + uFrame) * 43758.5453); }
void main() {
  vec2 rot = vec2(vNdc.x * uMirror * uCover.x, -vNdc.y * uCover.y) * 0.5 + 0.5;
  vec2 cuv = mat2(uCamXf.xy, uCamXf.zw) * rot + uCamOff;
  vec3 bg = texture(uCam, cuv).rgb;
  vec2 uv = vNdc * 0.5 + 0.5;
  // Camera match. Moving garment: box blur along its own screen motion, as long as the shutter smears a real arm.
  // Still garment: a small 4-tap soften, the lens and ISP softness of this camera (measured: 10-90% edge rise ~1.5 px).
  vec2 mv = vec2(0.0);
  if (uMotion > 0.5) {
    vec4 v0 = textureLod(uVel, uv, 0.0);
    vec4 v2 = textureLod(uVel, uv, 2.0);
    vec4 vs = v0.a > 0.5 ? v0 : v2;
    if (vs.a > 0.01) mv = (vs.rg / vs.a - 0.5) * (2.0 * uVelRange);
  }
  float ml = length(mv / uTexel);
  vec4 g;
  if (ml > 1.5) {
    float lod = clamp(log2(ml * 0.25) - 0.3, 0.0, 3.0);
    g = (textureLod(uLayer, uv - mv * 0.375, lod) + textureLod(uLayer, uv - mv * 0.125, lod)
       + textureLod(uLayer, uv + mv * 0.125, lod) + textureLod(uLayer, uv + mv * 0.375, lod)) * 0.25;
  } else {
    vec2 e = uTexel * uSoft;
    g = (texture(uLayer, uv + vec2(e.x, e.y)) + texture(uLayer, uv + vec2(-e.x, e.y))
       + texture(uLayer, uv + vec2(e.x, -e.y)) + texture(uLayer, uv + vec2(-e.x, -e.y))) * 0.25;
  }
  // Contact shadow: blurred garment alpha, only on the person, never on the far wall.
  float sh = textureLod(uLayer, uv + vec2(0.0, uTexel.y * 3.0), 3.2).a;
  float person = uHasMask > 0.5 ? smoothstep(0.35, 0.75, texture(uMask, rot).r) : 0.0;
  bg *= 1.0 - 0.34 * sh * person * (1.0 - g.a);
  vec3 c = bg * (1.0 - g.a) + g.rgb;
  // Sensor grain on the garment matched to this camera (luma noise ~1% in mid-tones, more in darks), so it is not cleaner than the video.
  float gy = dot(g.rgb, LW) / max(g.a, 0.004);
  float sig = uGrain.x + uGrain.y * (1.0 - smoothstep(0.05, 0.4, gy));
  c += (hash(gl_FragCoord.xy) - 0.5) * 3.46 * (sig * g.a + uGrain.z);
  // Picture filter over everything (camera and garments alike).
  c = uGrade * c;
  c = mix(vec3(dot(c, LW)), c, uCurve.w);
  c = (c - uCurve.y) * uCurve.x + uCurve.y;
  c += uCurve.z * (1.0 - c);
  float r2 = dot(vNdc, vNdc) * 0.5;
  c *= 1.0 - uVig * r2 * r2;
  o = vec4(clamp(c, 0.0, 1.0), 1.0);
}`;
