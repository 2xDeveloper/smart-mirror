// The clips this simulator renders. Character, shape and motion for each, in one place.
// Durations are in seconds at 30 fps. A frame costs about 106 KB of JPEG (132 KB in evening light) plus 57.6 KB of labels, so
// one second of clip is about 4.9 MB and the whole list is about 1 GB.

const XBOT = { character: 'Xbot', idleClip: 'idle', walkClip: 'walk', outfit: 'casual' };
const RPM = { character: 'readyplayer.me', clipSource: 'Xbot', idleClip: 'idle', walkClip: 'walk' };
const MICHELLE = { character: 'Michelle', clipSource: 'Xbot', idleClip: 'idle', walkClip: 'walk' };

export const CLIPS = [
  // One clip per kind of motion, on the most human looking character.
  { name: 'walk_across', ...RPM, bodyShape: 'average', motion: 'walk_across', seconds: 15 },
  { name: 'walk_toward', ...RPM, bodyShape: 'average', motion: 'walk_toward', seconds: 15 },
  { name: 'turn_around', ...RPM, bodyShape: 'average', motion: 'turn_around', seconds: 15 },
  { name: 'arms', ...RPM, bodyShape: 'average', motion: 'arms', seconds: 22, armSpeed: 25 / 22 },
  { name: 'squat_bend', ...RPM, bodyShape: 'average', motion: 'squat_bend', seconds: 20 },
  { name: 'idle_front', ...RPM, bodyShape: 'average', motion: 'idle_front', seconds: 15 },
  // Body shape and character variety.
  { name: 'slim_walk', ...MICHELLE, bodyShape: 'slim', motion: 'walk_across', seconds: 15 },
  { name: 'heavy_walk', ...RPM, bodyShape: 'heavy', motion: 'walk_across', seconds: 15 },
  { name: 'tall_walk', ...XBOT, outfit: 'stripes', bodyShape: 'tall', motion: 'walk_toward', seconds: 15 },
  { name: 'short_walk', ...MICHELLE, bodyShape: 'short', motion: 'walk_across', seconds: 15 },
  { name: 'heavy_arms', ...RPM, bodyShape: 'heavy', motion: 'arms', seconds: 15, armSpeed: 25 / 15 },
  // Stops and turns to face the mirror: T-shirt and jeans, then the same routine in a dim room with long exposure.
  { name: 'walk_stop', ...XBOT, bodyShape: 'average', motion: 'walk_stop', seconds: 15 },
  { name: 'evening_walk', ...RPM, bodyShape: 'average', motion: 'walk_stop', seconds: 15, lighting: 'evening' },
];

// The clip of the live demo (demo/clips). The person is left out of the picture, because the character models may not be shared: one
// picture of the empty room for all frames, and the labels packed.
export const DEMO_CLIP = { name: 'show_outfit', ...XBOT, bodyShape: 'average', motion: 'show_outfit', seconds: 19, person: false };
