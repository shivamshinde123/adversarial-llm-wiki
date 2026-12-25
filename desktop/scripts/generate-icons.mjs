// Generates every app icon and favicon from the one source design,
// assets/icon/icon.svg, and records their hashes in assets/icon/icons.json.
//
//   npm run icons                      # regenerate and write the committed files
//   node scripts/generate-icons.mjs --preview=<dir> --svg=<file>   # PNGs of any SVG, nothing else written
//
// The SVG is rasterized by Chromium (the repo's own Electron, offscreen; on
// Linux run it under a display, for example `xvfb-run -a`), and the PNG and ICO
// files are encoded here with zlib, so no image library is needed. The outputs
// are committed: building the app never runs this script.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repo = path.resolve(desktop, '..');
const iconDir = path.join(desktop, 'assets', 'icon');
const siteDir = path.join(repo, 'site');

/** PNG sizes of the app icon; 512 is for anything that wants a large image. */
export const PNG_SIZES = [16, 24, 32, 48, 64, 128, 256, 512];
/** Images in the Windows .ico: the shell picks the nearest size; 256 is stored as PNG, the rest as BMP. */
export const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];
/** Images in the site's favicon.ico, for browsers that do not use the SVG. */
export const FAVICON_ICO_SIZES = [16, 32, 48];
export const APPLE_TOUCH_SIZE = 180;

function option(name) {
  const prefix = `--${name}=`;
  const arg = process.argv.find((a) => a.startsWith(prefix));
  return arg === undefined ? null : arg.slice(prefix.length);
}

/** Renders the SVG at each size through Electron; returns size -> RGBA pixels. */
function render(svgFile, sizes) {
  const electron = createRequire(path.join(desktop, 'package.json'))('electron');
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'icons-'));
  const out = path.join(tmp, 'pixels.json');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const args = [
    ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
    path.join(desktop, 'scripts', 'icons', 'render-icons.cjs'),
    `--svg=${svgFile}`,
    `--out=${out}`,
    `--sizes=${sizes.join(',')}`,
  ];
  const result = spawnSync(electron, args, { stdio: ['ignore', 'inherit', 'inherit'], env });
  if (result.status !== 0) throw new Error(`Rendering the icons failed (exit ${result.status})`);
  const rendered = JSON.parse(readFileSync(out, 'utf8'));
  rmSync(tmp, { recursive: true, force: true });
  return new Map(rendered.map((r) => [`${r.size}${r.opaque ? ':opaque' : ''}`, Buffer.from(r.rgba, 'base64')]));
}

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
  return Buffer.concat([head, data, crc]);
}

/** An 8-bit RGBA PNG, unfiltered rows, maximum compression: the same pixels always give the same bytes. */
export function encodePng(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const rows = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y += 1) rgba.copy(rows, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(rows, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** A 32-bit BGRA DIB as stored in an .ico: bottom-up rows, then a 1-bit mask (set where fully transparent). */
function encodeIcoBitmap(size, rgba) {
  const header = Buffer.alloc(40);
  const maskRow = Math.ceil(size / 32) * 4;
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(size, 4);
  header.writeInt32LE(size * 2, 8); // color and mask
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);
  header.writeUInt32LE(size * size * 4 + maskRow * size, 20);
  const pixels = Buffer.alloc(size * size * 4);
  const mask = Buffer.alloc(maskRow * size);
  for (let y = 0; y < size; y += 1) {
    const row = size - 1 - y;
    for (let x = 0; x < size; x += 1) {
      const from = (y * size + x) * 4;
      const to = (row * size + x) * 4;
      pixels[to] = rgba[from + 2];
      pixels[to + 1] = rgba[from + 1];
      pixels[to + 2] = rgba[from];
      pixels[to + 3] = rgba[from + 3];
      if (rgba[from + 3] === 0) mask[row * maskRow + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  return Buffer.concat([header, pixels, mask]);
}

/** A Windows .ico: 256px as PNG (as Windows itself stores it), smaller sizes as BMP for every consumer, NSIS included. */
export function encodeIco(images) {
  const data = images.map(({ size, rgba }) => (size >= 256 ? encodePng(size, rgba) : encodeIcoBitmap(size, rgba)));
  const header = Buffer.alloc(6);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  const entries = Buffer.alloc(16 * images.length);
  let offset = 6 + entries.length;
  images.forEach(({ size }, i) => {
    const e = i * 16;
    entries[e] = size >= 256 ? 0 : size;
    entries[e + 1] = size >= 256 ? 0 : size;
    entries.writeUInt16LE(1, e + 4);
    entries.writeUInt16LE(32, e + 6);
    entries.writeUInt32LE(data[i].length, e + 8);
    entries.writeUInt32LE(offset, e + 12);
    offset += data[i].length;
  });
  return Buffer.concat([header, entries, ...data]);
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
/** Hash of an output: text files (the SVG) with LF line endings, since Git for Windows may check them out with CRLF. */
const fileHash = (file, bytes) => sha256(file.endsWith('.svg') ? Buffer.from(bytes.toString('utf8').replace(/\r\n/g, '\n')) : bytes);

function main() {
  const preview = option('preview');
  if (preview !== null) {
    const svgFile = path.resolve(option('svg') ?? path.join(iconDir, 'icon.svg'));
    const pixels = render(svgFile, PNG_SIZES);
    mkdirSync(preview, { recursive: true });
    for (const size of PNG_SIZES) writeFileSync(path.join(preview, `icon-${size}.png`), encodePng(size, pixels.get(`${size}`)));
    console.log(`Wrote previews of ${svgFile} to ${preview}`);
    return;
  }

  const source = path.join(iconDir, 'icon.svg');
  const pixels = render(source, [...PNG_SIZES, `${APPLE_TOUCH_SIZE}:opaque`]);
  const image = (size) => ({ size, rgba: pixels.get(`${size}`) });
  /** Output files, relative to the repository root. */
  const files = new Map();
  for (const size of PNG_SIZES) files.set(`desktop/assets/icon/png/icon-${size}.png`, encodePng(size, pixels.get(`${size}`)));
  files.set('desktop/assets/icon/icon.ico', encodeIco(ICO_SIZES.map(image)));
  files.set('site/favicon.ico', encodeIco(FAVICON_ICO_SIZES.map(image)));
  files.set('site/apple-touch-icon.png', encodePng(APPLE_TOUCH_SIZE, pixels.get(`${APPLE_TOUCH_SIZE}:opaque`)));

  mkdirSync(path.join(iconDir, 'png'), { recursive: true });
  for (const [file, bytes] of files) writeFileSync(path.join(repo, file), bytes);
  // The site is published from site/ only, so it gets its own copy of the source.
  copyFileSync(source, path.join(siteDir, 'favicon.svg'));
  files.set('site/favicon.svg', readFileSync(source));

  const manifest = {
    note: 'Generated by `npm run icons` from desktop/assets/icon/icon.svg. Do not edit the outputs by hand.',
    source: { file: 'desktop/assets/icon/icon.svg', sha256: fileHash(source, readFileSync(source)) },
    pngSizes: PNG_SIZES,
    icoSizes: ICO_SIZES,
    faviconIcoSizes: FAVICON_ICO_SIZES,
    appleTouchSize: APPLE_TOUCH_SIZE,
    outputs: Object.fromEntries([...files].sort(([a], [b]) => a.localeCompare(b)).map(([file, bytes]) => [file, fileHash(file, bytes)])),
  };
  writeFileSync(path.join(iconDir, 'icons.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  for (const file of Object.keys(manifest.outputs)) console.log(`Wrote ${file}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
