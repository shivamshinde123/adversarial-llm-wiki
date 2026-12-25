/**
 * The app icon and favicons (issue #63): one hand-written SVG is the source,
 * every generated file matches the hashes `npm run icons` recorded, and the
 * .ico and PNG files are parsed here (independently of the generator) to
 * check their sizes and that they show the design. Also checks that the
 * installer, the .exe, the window and the website all use the icon.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { ICON_FILES, windowIconPath } from '../src/main/app-icon.ts';

const DESKTOP = fileURLToPath(new URL('..', import.meta.url));
const REPO = path.resolve(DESKTOP, '..');
const bytes = (file: string) => readFileSync(path.join(REPO, file));
const text = (file: string) => bytes(file).toString('utf8').replace(/\r\n/g, '\n');
const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');
/** As the generator hashes: text files (the SVG) with LF line endings, since Git for Windows may check them out with CRLF. */
const fileHash = (file: string) => sha256(file.endsWith('.svg') ? Buffer.from(text(file)) : bytes(file));

interface Manifest {
  source: { file: string; sha256: string };
  pngSizes: number[];
  icoSizes: number[];
  faviconIcoSizes: number[];
  appleTouchSize: number;
  outputs: Record<string, string>;
}
const manifest = JSON.parse(text('desktop/assets/icon/icons.json')) as Manifest;

interface Png {
  width: number;
  height: number;
  /** RGBA, row by row. */
  pixels: Buffer;
}

/** Decodes an 8-bit RGBA, non-interlaced PNG (what the generator writes), undoing every row filter. */
function decodePng(data: Buffer): Png {
  assert.equal(data.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'PNG signature');
  let offset = 8;
  let width = 0;
  let height = 0;
  const idat: Buffer[] = [];
  while (offset < data.length) {
    const length = data.readUInt32BE(offset);
    const type = data.toString('ascii', offset + 4, offset + 8);
    const body = data.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      assert.deepEqual([body[8], body[9], body[12]], [8, 6, 0], '8-bit RGBA, not interlaced');
    } else if (type === 'IDAT') idat.push(body);
    offset += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)]!;
    for (let x = 0; x < stride; x += 1) {
      const value = raw[y * (stride + 1) + 1 + x]!;
      const left = x >= 4 ? pixels[y * stride + x - 4]! : 0;
      const up = y > 0 ? pixels[(y - 1) * stride + x]! : 0;
      const upLeft = x >= 4 && y > 0 ? pixels[(y - 1) * stride + x - 4]! : 0;
      const p = left + up - upLeft;
      const paeth =
        Math.abs(p - left) <= Math.abs(p - up) && Math.abs(p - left) <= Math.abs(p - upLeft) ? left : Math.abs(p - up) <= Math.abs(p - upLeft) ? up : upLeft;
      const predictor = [0, left, up, (left + up) >> 1, paeth][filter];
      assert.notEqual(predictor, undefined, `row filter ${filter}`);
      pixels[y * stride + x] = (value + predictor!) & 0xff;
    }
  }
  return { width, height, pixels };
}

interface IcoImage {
  size: number;
  bitCount: number;
  format: 'png' | 'bmp';
  /** RGBA, top row first. */
  pixels: Buffer;
}

/** Parses a .ico: each directory entry and its image, PNG or 32-bit BMP with its AND mask. */
function parseIco(data: Buffer): IcoImage[] {
  assert.equal(data.readUInt16LE(0), 0, 'reserved');
  assert.equal(data.readUInt16LE(2), 1, 'type 1 is an icon');
  const count = data.readUInt16LE(4);
  const images: IcoImage[] = [];
  for (let i = 0; i < count; i += 1) {
    const entry = 6 + i * 16;
    const size = data[entry] === 0 ? 256 : data[entry]!;
    assert.equal(data[entry + 1] === 0 ? 256 : data[entry + 1], size, 'square');
    const bitCount = data.readUInt16LE(entry + 6);
    const length = data.readUInt32LE(entry + 8);
    const offset = data.readUInt32LE(entry + 12);
    assert.ok(offset + length <= data.length, 'image inside the file');
    const image = data.subarray(offset, offset + length);
    if (image.subarray(0, 4).toString('hex') === '89504e47') {
      const png = decodePng(image);
      assert.deepEqual([png.width, png.height], [size, size]);
      images.push({ size, bitCount, format: 'png', pixels: png.pixels });
      continue;
    }
    assert.equal(image.readUInt32LE(0), 40, 'BITMAPINFOHEADER');
    assert.equal(image.readInt32LE(4), size);
    assert.equal(image.readInt32LE(8), size * 2, 'height covers the color and mask bitmaps');
    assert.equal(image.readUInt16LE(14), 32, '32 bits per pixel');
    const maskRow = Math.ceil(size / 32) * 4;
    assert.equal(length, 40 + size * size * 4 + maskRow * size, 'color bitmap plus AND mask');
    const pixels = Buffer.alloc(size * size * 4);
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const from = 40 + ((size - 1 - y) * size + x) * 4;
        const to = (y * size + x) * 4;
        pixels[to] = image[from + 2]!;
        pixels[to + 1] = image[from + 1]!;
        pixels[to + 2] = image[from]!;
        pixels[to + 3] = image[from + 3]!;
      }
    }
    images.push({ size, bitCount, format: 'bmp', pixels });
  }
  return images;
}

const pixel = (pixels: Buffer, size: number, x: number, y: number) => {
  const i = (Math.round(y) * size + Math.round(x)) * 4;
  return [pixels[i]!, pixels[i + 1]!, pixels[i + 2]!, pixels[i + 3]!];
};
const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const near = (actual: number[], expected: number[], tolerance = 3) => expected.every((v, i) => Math.abs(actual[i]! - v) <= tolerance);

/** The design, read back from pixels: Side A gray on the left, Side B tan on the right, an ink divider and ring, clear corners. */
function assertShowsDesign(pixels: Buffer, size: number, background: 'clear' | 'white', label: string) {
  const at = (fx: number, fy: number) => pixel(pixels, size, fx * (size - 1), fy * (size - 1));
  assert.ok(near(at(0.3, 0.5), [...rgb('#F2F3F5'), 255]), `${label}: Side A gray on the left, got ${at(0.3, 0.5)}`);
  assert.ok(near(at(0.7, 0.5), [...rgb('#E3DAD0'), 255]), `${label}: Side B tan on the right, got ${at(0.7, 0.5)}`);
  assert.ok(near(at(0.5, 0.5), [...rgb('#111111'), 255], 8), `${label}: ink divider in the middle, got ${at(0.5, 0.5)}`);
  assert.ok(near(at(0.5, 0.02), [...rgb('#111111'), 255], 40), `${label}: ink ring at the top, got ${at(0.5, 0.02)}`);
  const corner = at(0, 0);
  if (background === 'clear') assert.equal(corner[3], 0, `${label}: transparent corner`);
  else assert.deepEqual(corner, [255, 255, 255, 255], `${label}: white corner`);
}

describe('app icon source', () => {
  const svg = text('desktop/assets/icon/icon.svg');

  it('is a hand-written square SVG in the app colors, with no text, images, links or scripts', () => {
    assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 256 256"/);
    const colors = new Set([...svg.matchAll(/#[0-9A-Fa-f]{3,8}\b/g)].map((m) => m[0].toUpperCase()));
    assert.deepEqual([...colors].sort(), ['#111111', '#E3DAD0', '#F2F3F5']);
    assert.doesNotMatch(svg, /<(text|image|script|foreignObject|use|style|a)\b|href|url\(|@import|data:/i);
  });

  it('is the source of every generated file: hashes match, and the site carries an identical copy', () => {
    assert.equal(manifest.source.file, 'desktop/assets/icon/icon.svg');
    assert.equal(fileHash(manifest.source.file), manifest.source.sha256, 'icon.svg changed: run `npm run icons`');
    assert.deepEqual(Object.keys(manifest.outputs).sort(), [
      'desktop/assets/icon/icon.ico',
      ...manifest.pngSizes.map((s) => `desktop/assets/icon/png/icon-${s}.png`).sort(),
      'site/apple-touch-icon.png',
      'site/favicon.ico',
      'site/favicon.svg',
    ].sort());
    for (const [file, hash] of Object.entries(manifest.outputs)) assert.equal(fileHash(file), hash, `${file} was edited by hand or not regenerated`);
    assert.equal(text('site/favicon.svg'), svg);
  });
});

describe('generated icon files', () => {
  it('has a PNG at every size, each showing the design', () => {
    assert.deepEqual(manifest.pngSizes, [16, 24, 32, 48, 64, 128, 256, 512]);
    for (const size of manifest.pngSizes) {
      const png = decodePng(bytes(`desktop/assets/icon/png/icon-${size}.png`));
      assert.deepEqual([png.width, png.height], [size, size]);
      assertShowsDesign(png.pixels, size, 'clear', `icon-${size}.png`);
    }
  });

  it('has a Windows .ico with 16 to 256 px images (256 as PNG, the rest as 32-bit BMP)', () => {
    const images = parseIco(bytes('desktop/assets/icon/icon.ico'));
    assert.deepEqual(images.map((i) => i.size), [16, 24, 32, 48, 64, 128, 256]);
    assert.deepEqual(images.map((i) => i.format), ['bmp', 'bmp', 'bmp', 'bmp', 'bmp', 'bmp', 'png']);
    for (const image of images) {
      assert.equal(image.bitCount, 32);
      assertShowsDesign(image.pixels, image.size, 'clear', `icon.ico ${image.size}px`);
    }
  });

  it('has the site favicons: a 16/32/48 .ico and an opaque 180 px Apple touch icon', () => {
    const images = parseIco(bytes('site/favicon.ico'));
    assert.deepEqual(images.map((i) => i.size), [16, 32, 48]);
    for (const image of images) assertShowsDesign(image.pixels, image.size, 'clear', `favicon.ico ${image.size}px`);
    const touch = decodePng(bytes('site/apple-touch-icon.png'));
    assert.deepEqual([touch.width, touch.height], [180, 180]);
    assertShowsDesign(touch.pixels, 180, 'white', 'apple-touch-icon.png');
    for (let i = 3; i < touch.pixels.length; i += 4) assert.equal(touch.pixels[i], 255, 'every pixel opaque');
  });
});

describe('where the icon is used', () => {
  it('electron-builder embeds it in the .exe and uses it for the installer and uninstaller', () => {
    const config = JSON.parse(text('desktop/electron-builder.json')) as Record<string, any>;
    assert.equal(config['win'].icon, 'assets/icon/icon.ico');
    assert.equal(config['win'].signAndEditExecutable, true, 'rcedit writes the icon into the .exe (no signing involved)');
    for (const key of ['installerIcon', 'uninstallerIcon', 'installerHeaderIcon']) assert.equal(config['nsis'][key], 'assets/icon/icon.ico', key);
    assert.ok(existsSync(path.join(DESKTOP, 'assets', 'icon', 'icon.ico')));
  });

  it('the window uses the .ico on Windows and a 256 px PNG elsewhere, from dist/icons', () => {
    const mainDir = path.join('C:', 'app', 'resources', 'app.asar', 'dist', 'main');
    assert.equal(windowIconPath(mainDir, 'win32'), path.join('C:', 'app', 'resources', 'app.asar', 'dist', 'icons', 'icon.ico'));
    assert.equal(windowIconPath(mainDir, 'linux'), path.join('C:', 'app', 'resources', 'app.asar', 'dist', 'icons', 'icon-256.png'));
    assert.deepEqual(ICON_FILES, { win32: 'icon.ico', other: 'icon-256.png' });
    const main = text('desktop/src/main/main.ts');
    assert.match(main, /const windowIcon = windowIconPath\(__dirname, process\.platform\);/);
    const create = /function createMainWindow\(\)[\s\S]*?\n\}/.exec(main);
    assert.ok(create);
    assert.match(create[0], /new BrowserWindow\(\{[\s\S]*icon: windowIcon,/);
  });

  it('the build copies both window icons into dist/icons, inside the packaged files', () => {
    const build = text('desktop/scripts/build.mjs');
    assert.match(build, /copyFile\(path\.join\(root, 'assets', 'icon', 'icon\.ico'\), path\.join\(dist, 'icons', 'icon\.ico'\)\)/);
    assert.match(build, /copyFile\(path\.join\(root, 'assets', 'icon', 'png', 'icon-256\.png'\), path\.join\(dist, 'icons', 'icon-256\.png'\)\)/);
    assert.deepEqual((JSON.parse(text('desktop/electron-builder.json')) as { files: string[] }).files, ['dist/**/*', 'package.json']);
  });

  it('the generator is an npm script, and the README shows the icon next to the title', () => {
    const pkg = JSON.parse(text('desktop/package.json')) as { scripts: Record<string, string> };
    assert.equal(pkg.scripts['icons'], 'node scripts/generate-icons.mjs');
    const readme = text('README.md');
    const logo = /<img src="([^"]+)" alt="[^"]+" width="72" height="72">\n\n# Adversarial Wiki\n/.exec(readme);
    assert.ok(logo, 'logo right above the title');
    assert.equal(logo[1], 'desktop/assets/icon/icon.svg');
  });
});
