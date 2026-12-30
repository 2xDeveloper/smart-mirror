// Pure parsing of the stream protocol (docs/architecture.md, "Stream protocol"). No DOM, so node --test can import it.

const textDecoder = new TextDecoder();
export const POSE_FLOATS = 33 * 8;

// Parses one binary message. Pose floats and mask are copied/viewed; `jpeg` is a Uint8Array view into buf.
export function parseMessage(buf) {
  const dv = new DataView(buf);
  const headerLen = dv.getUint32(0, true);
  const header = JSON.parse(textDecoder.decode(new Uint8Array(buf, 4, headerLen)));
  let off = 4 + headerLen;
  let pose = null;
  if (header.hasPose) {
    const raw = new Float32Array(buf, off, POSE_FLOATS);
    pose = splitPose(raw);
    off += POSE_FLOATS * 4;
  }
  let mask = null;
  if (header.maskW > 0 && header.maskH > 0) {
    const n = header.maskW * header.maskH;
    mask = { w: header.maskW, h: header.maskH, data: new Uint8Array(buf, off, n) };
    off += n;
  }
  const jpeg = new Uint8Array(buf, off);
  return { header, pose, mask, jpeg };
}

// raw: 33 * [x,y,z,vis,pres,wx,wy,wz] -> {lm: Float32Array(165), world: Float32Array(99)}
export function splitPose(raw) {
  const lm = new Float32Array(165);
  const world = new Float32Array(99);
  for (let i = 0; i < 33; i++) {
    const r = i * 8, a = i * 5, b = i * 3;
    lm[a] = raw[r]; lm[a + 1] = raw[r + 1]; lm[a + 2] = raw[r + 2]; lm[a + 3] = raw[r + 3]; lm[a + 4] = raw[r + 4];
    world[b] = raw[r + 5]; world[b + 1] = raw[r + 6]; world[b + 2] = raw[r + 7];
  }
  return { lm, world };
}

// Builds a message per the protocol, for tests and fake sources.
export function buildMessage(header, rawPose, maskBytes, jpegBytes) {
  const enc = new TextEncoder();
  let h = enc.encode(JSON.stringify(header));
  const pad = (4 - ((4 + h.length) % 4)) % 4;
  if (pad) h = enc.encode(JSON.stringify(header) + ' '.repeat(pad));
  const total = 4 + h.length + (rawPose ? POSE_FLOATS * 4 : 0) + (maskBytes ? maskBytes.length : 0) + (jpegBytes ? jpegBytes.length : 0);
  const out = new Uint8Array(total);
  new DataView(out.buffer).setUint32(0, h.length, true);
  out.set(h, 4);
  let off = 4 + h.length;
  if (rawPose) { out.set(new Uint8Array(rawPose.buffer, rawPose.byteOffset, POSE_FLOATS * 4), off); off += POSE_FLOATS * 4; }
  if (maskBytes) { out.set(maskBytes, off); off += maskBytes.length; }
  if (jpegBytes) out.set(jpegBytes, off);
  return out.buffer;
}

// Walks a recorded .smb file (repeated u32 LE length + message) and returns byte offsets of each message.
export function indexRecording(buf) {
  const dv = new DataView(buf);
  const offs = [];
  let p = 0;
  while (p + 4 <= buf.byteLength) {
    const len = dv.getUint32(p, true);
    if (p + 4 + len > buf.byteLength) break;
    offs.push({ start: p + 4, len });
    p += 4 + len;
  }
  return offs;
}
