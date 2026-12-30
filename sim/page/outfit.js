// Paints skin, a face, hair and clothes onto an untextured mannequin, using bind-pose coordinates so the paint stays glued
// to the body through skinning. Needed because Xbot is a faceless red mannequin out of the box, which is not what the
// tracker was trained on.
import * as THREE from 'three';

const c = (hex) => new THREE.Color(hex);

export const OUTFITS = {
  casual: { skin: c(0xc98f6b), shirt: c(0x3f6f7d), shirt2: c(0x3f6f7d), pants: c(0x2c3a4f), shoes: c(0xd8d6d0), sole: c(0xf2f1ee), hair: c(0x2a1c14), lip: c(0x9c5a50), stripes: 0 },
  stripes: { skin: c(0xa8704c), shirt: c(0xe2ddd2), shirt2: c(0x27304a), pants: c(0x5b5346), shoes: c(0x3a2c22), sole: c(0x1c1712), hair: c(0x15100d), lip: c(0x7f4a40), stripes: 1 },
  warm: { skin: c(0xe2b598), shirt: c(0x9a3b32), shirt2: c(0x9a3b32), pants: c(0x202226), shoes: c(0x8a8c90), sole: c(0xe8e8e8), hair: c(0x5a3a22), lip: c(0xb0645c), stripes: 0 },
};

export function makeOutfitMaterial(asset, outfit, am) {
  const info = asset.info;
  const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.82, metalness: 0 });
  const yHead = info.Head.p.y;
  let top = -Infinity;
  for (let i = 0; i < asset.vPos.length / 3; i++) top = Math.max(top, asset.vPos[i * 3 + 1]);
  const headH = top - yHead;
  const uniforms = {
    uK: { value: asset.K },
    uSkin: { value: outfit.skin }, uShirt: { value: outfit.shirt }, uShirt2: { value: outfit.shirt2 },
    uPants: { value: outfit.pants }, uShoes: { value: outfit.shoes }, uSole: { value: outfit.sole },
    uHair: { value: outfit.hair }, uLip: { value: outfit.lip },
    uStripes: { value: outfit.stripes },
    uHemY: { value: info.Hips.p.y - 0.035 },
    uNeckY: { value: info.Neck.p.y + 0.012 },
    uSleeveX: { value: info.LeftArm.p.x + (info.LeftForeArm.p.x - info.LeftArm.p.x) * 0.62 },
    uAnkleY: { value: info.LeftFoot.p.y + 0.012 },
    uHeadBase: { value: yHead },
    uHeadH: { value: headH },
    uHeadZ: { value: info.Head.p.z },
  };
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
        uniform mat4 uK; varying vec3 vBind;`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        vBind = (uK * vec4(position, 1.0)).xyz;`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
        ${OUTFIT_GLSL}`)
      .replace('#include <color_fragment>', `#include <color_fragment>
        diffuseColor.rgb = outfitColor();`);
  };
  mat.customProgramCacheKey = () => 'outfit-v1';
  return mat;
}

const OUTFIT_GLSL = /* glsl */`
  varying vec3 vBind;
  uniform vec3 uSkin, uShirt, uShirt2, uPants, uShoes, uSole, uHair, uLip;
  uniform float uStripes, uHemY, uNeckY, uSleeveX, uAnkleY, uHeadBase, uHeadH, uHeadZ;

  float hash3(vec3 p) { p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
  float vnoise(vec3 p) {
    vec3 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
    return mix(mix(mix(hash3(i), hash3(i + vec3(1,0,0)), f.x), mix(hash3(i + vec3(0,1,0)), hash3(i + vec3(1,1,0)), f.x), f.y),
               mix(mix(hash3(i + vec3(0,0,1)), hash3(i + vec3(1,0,1)), f.x), mix(hash3(i + vec3(0,1,1)), hash3(i + vec3(1,1,1)), f.x), f.y), f.z);
  }
  float ell(vec2 p, vec2 c, vec2 r) { vec2 d = (p - c) / r; return 1.0 - smoothstep(0.75, 1.15, dot(d, d)); }

  vec3 outfitColor() {
    vec3 p = vBind;
    float ax = abs(p.x);
    float rel = (p.y - uHeadBase) / uHeadH;     // 0 at the Head bone, 1 at the crown
    float zr = p.z - uHeadZ;
    float cloth = 0.92 + 0.16 * vnoise(p * 42.0) + 0.08 * vnoise(p * 7.0);
    vec3 col = uSkin * (0.97 + 0.05 * vnoise(p * 30.0));

    // Trousers below the hem, shoes below the ankle.
    if (p.y < uHemY) {
      float twill = 0.94 + 0.09 * sin((p.x + p.y) * 900.0);
      vec3 pants = uPants * cloth * twill;
      // folds and wear lighten the front of the thigh a bit, as real jeans do
      pants *= 1.0 + 0.16 * smoothstep(0.02, 0.09, p.z) * smoothstep(0.32, 0.7, p.y);
      col = pants;
    }
    if (p.y < uAnkleY) col = uShoes * (0.95 + 0.1 * vnoise(p * 60.0));
    if (p.y < 0.028) col = uSole;

    // Shirt on the torso and upper part of the arms. In the T-pose the arm runs along X.
    // Shirt: everything below the head out to the cuff, except a round neck opening, scooped lower at the front.
    float neckOpen = 0.074 * (1.0 + 0.3 * smoothstep(-0.02, 0.05, p.z - uHeadZ));
    float collarY = uNeckY - 0.03 - 0.03 * smoothstep(0.0, 0.05, p.z - uHeadZ) * (1.0 - smoothstep(0.0, neckOpen, ax));
    bool inNeck = ax < neckOpen && p.y > collarY;
    if (p.y >= uHemY && !inNeck && rel < -0.02 && ax < uSleeveX) {
      vec3 shirt = uShirt;
      if (uStripes > 0.5) shirt = mix(uShirt, uShirt2, smoothstep(0.45, 0.55, 0.5 + 0.5 * sin(p.y * 118.0)));
      col = shirt * cloth;
      // Hem and cuff shadows
      col *= 0.82 + 0.18 * smoothstep(uHemY, uHemY + 0.012, p.y);
      col *= 0.82 + 0.18 * (1.0 - smoothstep(uSleeveX - 0.012, uSleeveX, ax));
    }

    // Head: hair cap, then the face on the front of the head.
    if (rel > -0.05) {
      float hairline = mix(-0.02, 0.56, smoothstep(-0.02, 0.05, zr));
      float n = vnoise(vec3(p.x * 70.0, p.y * 18.0, p.z * 70.0));
      if (rel > hairline + 0.04 * n) {
        col = uHair * (0.75 + 0.6 * n);
      } else if (zr > 0.0) {
        vec2 f = vec2(ax, rel);
        float sx = 0.033;
        float eye = ell(f, vec2(sx, 0.335), vec2(0.0145, 0.031));
        float iris = ell(f, vec2(sx, 0.335), vec2(0.0075, 0.03));
        float brow = ell(f, vec2(sx, 0.408), vec2(0.021, 0.012));
        float lip = ell(f, vec2(0.0, 0.05), vec2(0.024, 0.025));
        float noseShade = ell(f, vec2(0.0, 0.19), vec2(0.013, 0.05));
        float socket = ell(f, vec2(sx, 0.345), vec2(0.03, 0.065));
        col *= 1.0 - 0.22 * socket;
        col *= 1.0 - 0.18 * noseShade;
        col = mix(col, uLip, lip * 0.9);
        col = mix(col, vec3(0.86, 0.84, 0.82), eye);
        col = mix(col, vec3(0.07, 0.05, 0.04), iris);
        col = mix(col, uHair * 0.8, brow);
      }
    }
    return col;
  }
`;
