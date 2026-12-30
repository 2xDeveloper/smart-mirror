// Shared helper: run the installed Chrome or Chromium headless, with the GPU, through puppeteer-core.
//   import { openBrowser } from './browser.mjs';
//   const { browser, page, consoleLines } = await openBrowser({ width: 1280, height: 720 });
//   await page.goto(url); await page.screenshot({ path: 'x.png' }); await browser.close();
// Always close the browser (try/finally) so no chrome processes are left behind.
// CHROME_PATH picks a browser that is not in one of the usual places.
import fs from 'node:fs';
import puppeteer from 'puppeteer-core';

const USUAL_PLACES = {
  win32: ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'],
  darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium'],
  linux: ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'],
};

function findChrome() {
  const found = process.env.CHROME_PATH || (USUAL_PLACES[process.platform] ?? []).find((file) => fs.existsSync(file));
  if (!found) throw new Error('Chrome not found. Set CHROME_PATH to the Chrome or Chromium to use.');
  return found;
}

const GPU_BACKEND = process.platform === 'win32' ? ['--use-angle=d3d11', '--use-gl=angle'] : [];

export async function openBrowser({ width = 1280, height = 720, dpr = 1, headless = 'new', args = [] } = {}) {
  const browser = await puppeteer.launch({
    executablePath: findChrome(),
    headless,
    defaultViewport: { width, height, deviceScaleFactor: dpr },
    args: [
      `--window-size=${width},${height}`,
      ...GPU_BACKEND, '--enable-gpu', '--ignore-gpu-blocklist', '--enable-webgl',
      '--enable-unsafe-swiftshader',
      '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--no-first-run', '--no-default-browser-check',
      ...args,
    ],
  });
  const page = await browser.newPage();
  const consoleLines = [];
  page.on('console', m => consoleLines.push(`[${m.type()}] ${m.text()}`));
  page.on('pageerror', e => consoleLines.push(`[pageerror] ${e.message}`));
  page.on('requestfailed', r => consoleLines.push(`[requestfailed] ${r.url()} ${r.failure()?.errorText}`));
  return { browser, page, consoleLines };
}
