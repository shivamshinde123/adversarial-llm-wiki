// Captures the README / latest-build screenshot: the real app's Both sides
// view for a generic example topic (scripts/screenshot/example-topic), in a
// hidden Electron window. Needs `npm run build` first (it renders dist/) and
// the Electron binary (`npx install-electron`). No model or network call.
//
//   node scripts/capture-screenshot.mjs --out=release/adversarial-wiki-split-screen.png
//
// On Linux run it under a display, for example `xvfb-run -a`; there it also
// passes --no-sandbox, since the downloaded Electron's chrome-sandbox is not
// setuid. Windows and macOS keep Chromium's sandbox.
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
for (const built of ['dist/renderer/index.html', 'dist/renderer/renderer.js', 'dist/preload/preload.cjs']) {
  if (!existsSync(path.join(root, built))) throw new Error(`${built} is missing: run npm run build first`);
}

const harness = path.join(root, 'dist-screenshot', 'harness-main.cjs');
await build({
  entryPoints: [path.join(root, 'scripts', 'screenshot', 'harness-main.ts')],
  outfile: harness,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  external: ['electron'],
  logLevel: 'warning',
  absWorkingDir: root,
});

const electron = createRequire(import.meta.url)('electron');
if (typeof electron !== 'string' || !existsSync(electron)) {
  throw new Error('The Electron binary is not installed: run npx install-electron');
}
const args = [
  ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
  harness,
  `--desktop-root=${root}`,
  ...process.argv.slice(2),
];
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const result = spawnSync(electron, args, { stdio: 'inherit', env });
process.exit(result.status ?? 1);
