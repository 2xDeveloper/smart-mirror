// Static dev server: the browser code runs on any computer, without a Pi or a camera. No dependencies.
// Serves web/ at /, the live demo at /demo, demo/clips and sim/clips at /clips (simulator clips) and recordings at /recordings
// (recorded streams, *.smb).
// Usage: node tools/dev_server.mjs [port]   (default 8090, binds 127.0.0.1 only)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.argv[2] || 8090);
const CLIP_DIRS = [path.join(root, 'demo', 'clips'), path.join(root, 'sim', 'clips')];
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.glsl': 'text/plain; charset=utf-8',
  '.bin': 'application/octet-stream', '.idx': 'application/octet-stream', '.mjpeg': 'application/octet-stream',
  '.smb': 'application/octet-stream', '.ktx2': 'application/octet-stream',
};

function resolve(urlPath) {
  const p = decodeURIComponent(urlPath.split('?')[0]);
  let base = path.join(root, 'web'), rel = p;
  if (p.startsWith('/clips/')) {
    rel = p.slice('/clips/'.length);
    base = CLIP_DIRS.find(dir => fs.existsSync(path.join(dir, rel.split('/')[0]))) ?? CLIP_DIRS[0];
  } else if (p.startsWith('/demo/')) { base = path.join(root, 'demo'); rel = p.slice('/demo/'.length); }
  else if (p.startsWith('/recordings/')) { base = path.join(root, 'recordings'); rel = p.slice('/recordings/'.length); }
  const full = path.resolve(base, '.' + path.sep + rel);
  if (full !== base && !full.startsWith(base + path.sep)) return null; // no path traversal
  return full;
}

http.createServer((req, res) => {
  const headers = { 'Cache-Control': 'no-store', 'Cross-Origin-Resource-Policy': 'same-origin' };
  if (req.url.startsWith('/api/weather')) {
    res.writeHead(200, { ...headers, 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: false, reason: 'dev-server' }));
  }
  if (req.url.startsWith('/api/status')) {
    const clips = CLIP_DIRS.flatMap(dir => fs.existsSync(dir) ? fs.readdirSync(dir) : []);
    res.writeHead(200, { ...headers, 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ dev: true, clips, sources: clips.map(c => 'clip:' + c), model: null, camera: { open: false } }));
  }
  let file = resolve(req.url);
  if (!file) { res.writeHead(403); return res.end('forbidden'); }
  try { if (fs.statSync(file).isDirectory()) file = path.join(file, 'index.html'); } catch {}
  fs.stat(file, (err, st) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    const range = req.headers.range && /bytes=(\d+)-(\d*)/.exec(req.headers.range);
    if (range) {
      const start = Number(range[1]);
      const end = range[2] ? Math.min(Number(range[2]), st.size - 1) : st.size - 1;
      if (start >= st.size || end < start) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
      res.writeHead(206, { ...headers, 'Content-Type': type, 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${st.size}` });
      return fs.createReadStream(file, { start, end }).pipe(res);
    }
    res.writeHead(200, { ...headers, 'Content-Type': type, 'Content-Length': st.size, 'Accept-Ranges': 'bytes' });
    fs.createReadStream(file).pipe(res);
  });
}).listen(port, '127.0.0.1', () => console.log(`dev server: http://127.0.0.1:${port}/`));
