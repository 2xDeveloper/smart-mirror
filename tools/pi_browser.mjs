#!/usr/bin/env node
// Drives the Chromium on the Pi's display from another computer over the Chrome DevTools Protocol, through an SSH tunnel to
// the debug port start.sh opens (127.0.0.1:9222 on the Pi). No dependencies: Node 22 has fetch and WebSocket.
// The environment variable PI holds the Pi's SSH login, user@host.
//
// CLI, from the project root. Commands run in order on one connection, then the tunnel closes:
//   node tools/pi_browser.mjs nav "/?mode=tryon&source=clip:walk_across"   a path goes to the server on the Pi, a full URL as is
//   node tools/pi_browser.mjs eval "document.title"
//   node tools/pi_browser.mjs shot out.png
//   node tools/pi_browser.mjs logs 5                                       console and page errors for 5 seconds
//   node tools/pi_browser.mjs nav "/" wait 2 shot out.png eval "location.href"
//
// As a module:
//   import { connectPi } from './pi_browser.mjs';
//   const pi = await connectPi();
//   await pi.navigate('/?mode=tryon');
//   const value = await pi.evaluate('1 + 1');
//   await pi.screenshot('out.png');
//   console.log(pi.logs());
//   await pi.close();

import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const REMOTE_PORT = 9222;
const SERVER_ORIGIN = 'http://127.0.0.1:8080';

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function freePort() {
  return new Promise((done, fail) => {
    const probe = createServer();
    probe.on('error', fail);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });
}

async function openTunnel(host) {
  const localPort = await freePort();
  const child = spawn('ssh', ['-N', '-o', 'ExitOnForwardFailure=yes', '-o', 'ConnectTimeout=8',
    '-L', `${localPort}:127.0.0.1:${REMOTE_PORT}`, host], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let stderr = '';
  let exited = null;
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.on('exit', (code) => { exited = code ?? -1; });
  const close = () => { if (exited === null) child.kill(); };
  const started = Date.now();
  while (Date.now() - started < 12000) {
    if (exited !== null) throw new Error(`ssh tunnel exited (${exited}): ${stderr.trim()}`);
    try {
      const res = await fetch(`http://127.0.0.1:${localPort}/json/version`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return { localPort, close };
    } catch { /* Not up yet, or Chromium is not running. */ }
    await sleep(200);
  }
  close();
  throw new Error(`no answer from Chromium's debug port on ${host}. Is it running? ~/smartmirror/app/start.sh ${stderr.trim()}`);
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.handlers = [];
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString());
      if (msg.id && this.pending.has(msg.id)) {
        const { done, fail } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) fail(new Error(`${msg.error.message} ${msg.error.data || ''}`.trim()));
        else done(msg.result);
      } else if (msg.method) {
        for (const handler of this.handlers) handler(msg.method, msg.params);
      }
    });
  }

  send(method, params = {}, timeoutMs = 30000) {
    const id = this.nextId++;
    return new Promise((done, fail) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        fail(new Error(`CDP ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        done: (value) => { clearTimeout(timer); done(value); },
        fail: (err) => { clearTimeout(timer); fail(err); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
}

function describeArg(arg) {
  if (arg.value !== undefined) return typeof arg.value === 'string' ? arg.value : JSON.stringify(arg.value);
  return arg.description ?? arg.type;
}

export async function connectPi({ host = process.env.PI } = {}) {
  if (!host) throw new Error('Set PI to the SSH login of the Pi (user@host).');
  const tunnel = await openTunnel(host);
  try {
    const targets = await (await fetch(`http://127.0.0.1:${tunnel.localPort}/json`)).json();
    const page = targets.find((t) => t.type === 'page');
    if (!page) throw new Error('Chromium has no open page');
    const wsUrl = page.webSocketDebuggerUrl.replace(/^ws:\/\/[^/]+/, `ws://127.0.0.1:${tunnel.localPort}`);
    const ws = new WebSocket(wsUrl);
    await new Promise((done, fail) => {
      ws.addEventListener('open', done, { once: true });
      ws.addEventListener('error', () => fail(new Error('CDP socket failed')), { once: true });
    });
    const cdp = new Cdp(ws);
    const logs = [];
    cdp.handlers.push((method, params) => {
      if (method === 'Runtime.consoleAPICalled') {
        logs.push(`[${params.type}] ${params.args.map(describeArg).join(' ')}`);
      } else if (method === 'Runtime.exceptionThrown') {
        const d = params.exceptionDetails;
        logs.push(`[exception] ${d.exception?.description || d.text} ${d.url || ''}:${d.lineNumber ?? ''}`);
      } else if (method === 'Log.entryAdded') {
        logs.push(`[${params.entry.level}] ${params.entry.text} ${params.entry.url || ''}`);
      }
    });
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');

    const evaluate = async (expression, { timeoutMs = 30000 } = {}) => {
      const res = await cdp.send('Runtime.evaluate', {
        expression, awaitPromise: true, returnByValue: true, userGesture: true, timeout: timeoutMs,
      }, timeoutMs + 2000);
      if (res.exceptionDetails) {
        const d = res.exceptionDetails;
        throw new Error(`page exception: ${d.exception?.description || d.text}`);
      }
      return res.result.value;
    };

    const navigate = async (target, { timeoutMs = 20000 } = {}) => {
      const url = /^[a-z]+:/i.test(target) ? target : SERVER_ORIGIN + (target.startsWith('/') ? target : `/${target}`);
      const loaded = new Promise((done) => {
        const handler = (method) => { if (method === 'Page.loadEventFired') done(); };
        cdp.handlers.push(handler);
        setTimeout(done, timeoutMs);
      });
      const res = await cdp.send('Page.navigate', { url });
      if (res.errorText) throw new Error(`navigation failed: ${res.errorText} (${url}). Is the server running?`);
      await loaded;
      return url;
    };

    const screenshot = async (outPath) => {
      const res = await cdp.send('Page.captureScreenshot', { format: 'png' }, 30000);
      const path = resolve(outPath);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, Buffer.from(res.data, 'base64'));
      return path;
    };

    return {
      cdp,
      evaluate,
      navigate,
      screenshot,
      logs: () => logs.slice(),
      close: async () => {
        try { ws.close(); } catch { /* Already closed. */ }
        tunnel.close();
      },
    };
  } catch (err) {
    tunnel.close();
    throw err;
  }
}

async function main(argv) {
  if (!argv.length) {
    console.error('usage: node tools/pi_browser.mjs [nav <path|url>] [eval <js>] [shot <file.png>] [logs <seconds>] [wait <seconds>] ...');
    return 2;
  }
  const pi = await connectPi();
  let printed = 0;
  const printLogs = () => {
    const all = pi.logs();
    for (const line of all.slice(printed)) console.log(line);
    printed = all.length;
  };
  try {
    for (let i = 0; i < argv.length; i += 2) {
      const cmd = argv[i];
      const arg = argv[i + 1];
      if (cmd === 'nav') {
        console.log('navigated', await pi.navigate(arg));
      } else if (cmd === 'eval') {
        const value = await pi.evaluate(arg);
        console.log(typeof value === 'string' ? value : JSON.stringify(value, null, 1));
      } else if (cmd === 'shot') {
        console.log('screenshot', await pi.screenshot(arg));
      } else if (cmd === 'logs') {
        await sleep(Number(arg || 3) * 1000);
        printLogs();
      } else if (cmd === 'wait') {
        await sleep(Number(arg || 1) * 1000);
      } else {
        throw new Error(`unknown command ${cmd}`);
      }
    }
    return 0;
  } finally {
    await pi.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (err) => {
    console.error(err.message);
    process.exit(1);
  });
}
