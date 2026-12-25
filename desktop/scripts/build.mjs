// Bundles the main process, sandboxed preload and renderer into dist/, and
// writes the licenses of the npm packages bundled into the renderer to
// dist/renderer/THIRD_PARTY_NOTICES.txt (legal comments are stripped from the bundle).
import { build } from 'esbuild';
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(root, 'src');
const dist = path.join(root, 'dist');

const common = {
  bundle: true,
  legalComments: 'none',
  logLevel: 'warning',
  sourcemap: false,
  minify: false,
  absWorkingDir: root,
};

await rm(dist, { recursive: true, force: true });

const [, , rendererBuild] = await Promise.all([
  build({
    ...common,
    entryPoints: [path.join(src, 'main', 'main.ts')],
    outfile: path.join(dist, 'main', 'main.cjs'),
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    external: ['electron'],
  }),
  // Sandboxed preloads cannot require local modules, so everything is inlined.
  build({
    ...common,
    entryPoints: [path.join(src, 'preload', 'preload.ts')],
    outfile: path.join(dist, 'preload', 'preload.cjs'),
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    external: ['electron'],
  }),
  build({
    ...common,
    entryPoints: [path.join(src, 'renderer', 'renderer.ts')],
    outfile: path.join(dist, 'renderer', 'renderer.js'),
    platform: 'browser',
    format: 'iife',
    target: 'chrome140',
    metafile: true,
  }),
]);

/** Names of the node_modules packages esbuild put into a bundle. */
function bundledPackages(metafile) {
  const names = new Set();
  for (const input of Object.keys(metafile.inputs)) {
    const match = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(input.replace(/\\/g, '/'));
    if (match) names.add(match[1]);
  }
  return [...names].sort();
}

async function licenseText(name) {
  const dir = path.join(root, 'node_modules', name);
  const pkg = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'));
  const file = (await readdir(dir)).find((f) => /^(licen[cs]e|copying)([-.].*)?$/i.test(f));
  if (file === undefined) throw new Error(`No license file found for bundled package ${name}`);
  const text = (await readFile(path.join(dir, file), 'utf8')).trim();
  return `${name}@${pkg.version} (${pkg.license})\n${'-'.repeat(72)}\n${text}\n`;
}

const packages = bundledPackages(rendererBuild.metafile);
const notices = await Promise.all(packages.map(licenseText));

await mkdir(path.join(dist, 'renderer'), { recursive: true });
for (const file of ['index.html', 'styles.css']) {
  await copyFile(path.join(src, 'renderer', file), path.join(dist, 'renderer', file));
}
// The window icon (src/main/app-icon.ts); generated from assets/icon/icon.svg by `npm run icons`.
await mkdir(path.join(dist, 'icons'), { recursive: true });
await copyFile(path.join(root, 'assets', 'icon', 'icon.ico'), path.join(dist, 'icons', 'icon.ico'));
await copyFile(path.join(root, 'assets', 'icon', 'png', 'icon-256.png'), path.join(dist, 'icons', 'icon-256.png'));

await writeFile(
  path.join(dist, 'renderer', 'THIRD_PARTY_NOTICES.txt'),
  `Third-party software bundled into renderer.js\n\n${notices.join('\n')}`,
  'utf8',
);
