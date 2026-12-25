// Electron main process for `npm run icons` (scripts/generate-icons.mjs runs it).
// Rasterizes one SVG at the requested sizes with Chromium's own SVG renderer, in
// an offscreen, sandboxed window that loads nothing but the SVG it is given, and
// writes the raw RGBA pixels of each size to a JSON file. No network access.
//
//   electron render-icons.cjs --svg=<file> --out=<file.json> --sizes=16,32,180:opaque
'use strict';
const { app, BrowserWindow, session } = require('electron');
const { readFileSync, writeFileSync } = require('node:fs');

function option(name) {
  const prefix = `--${name}=`;
  const arg = process.argv.find((a) => a.startsWith(prefix));
  if (arg === undefined) throw new Error(`--${name} is required`);
  return arg.slice(prefix.length);
}

const svg = readFileSync(option('svg'), 'utf8');
const out = option('out');
// "180:opaque" renders on white, for icons that must not be transparent (Apple touch icon).
const sizes = option('sizes')
  .split(',')
  .map((entry) => {
    const [size, flag] = entry.split(':');
    return { size: Number(size), opaque: flag === 'opaque' };
  });

app.disableHardwareAcceleration();

app
  .whenReady()
  .then(async () => {
    // Nothing may be fetched: the page is a blank data: document and the SVG a data: image.
    session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
      callback({ cancel: !details.url.startsWith('data:') });
    });
    const win = new BrowserWindow({
      show: false,
      webPreferences: { offscreen: true, sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    await win.loadURL('data:text/html,<!doctype html><title>icons</title>');
    const source = `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
    const rendered = await win.webContents.executeJavaScript(`(async () => {
      const image = new Image();
      image.src = ${JSON.stringify(source)};
      await image.decode();
      const result = [];
      for (const { size, opaque } of ${JSON.stringify(sizes)}) {
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const context = canvas.getContext('2d', { colorSpace: 'srgb' });
        if (opaque) {
          context.fillStyle = '#ffffff';
          context.fillRect(0, 0, size, size);
        }
        context.imageSmoothingQuality = 'high';
        context.drawImage(image, 0, 0, size, size);
        const pixels = context.getImageData(0, 0, size, size, { colorSpace: 'srgb' }).data;
        let binary = '';
        for (let i = 0; i < pixels.length; i += 0x8000) binary += String.fromCharCode(...pixels.subarray(i, i + 0x8000));
        result.push({ size, opaque, rgba: btoa(binary) });
      }
      return result;
    })()`);
    writeFileSync(out, JSON.stringify(rendered));
    app.exit(0);
  })
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });
