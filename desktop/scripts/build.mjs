// Bundles the main process, sandboxed preload and renderer into dist/.
import { build } from 'esbuild';
import { copyFile, mkdir, rm } from 'node:fs/promises';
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

await Promise.all([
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
  }),
]);

await mkdir(path.join(dist, 'renderer'), { recursive: true });
for (const file of ['index.html', 'styles.css']) {
  await copyFile(path.join(src, 'renderer', file), path.join(dist, 'renderer', file));
}
