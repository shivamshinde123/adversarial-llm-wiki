// Reads the fuse wire from a packaged Electron executable and fails unless
// every fuse matches the values electron-builder.json asks for.
//
// Usage: node scripts/verify-fuses.mjs [path-to-packaged-executable]
// Without an argument it looks in release/win-unpacked and release/linux-unpacked.
import { FuseState, FuseV1Options, getCurrentFuseWire } from '@electron/fuses';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const config = JSON.parse(readFileSync(path.join(root, 'electron-builder.json'), 'utf8'));
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));

function findExecutable() {
  const candidates = [
    path.join(root, 'release', 'win-unpacked', `${config.productName}.exe`),
    path.join(root, 'release', 'linux-unpacked', pkg.name),
  ];
  return candidates.find((candidate) => existsSync(candidate));
}

const executable = process.argv[2] ? path.resolve(process.argv[2]) : findExecutable();
if (!executable || !existsSync(executable)) {
  console.error('No packaged executable found. Run `npm run package:dir` first or pass its path.');
  process.exit(2);
}

// electron-builder config key -> FuseV1Options name.
const names = {
  runAsNode: 'RunAsNode',
  enableCookieEncryption: 'EnableCookieEncryption',
  enableNodeOptionsEnvironmentVariable: 'EnableNodeOptionsEnvironmentVariable',
  enableNodeCliInspectArguments: 'EnableNodeCliInspectArguments',
  enableEmbeddedAsarIntegrityValidation: 'EnableEmbeddedAsarIntegrityValidation',
  onlyLoadAppFromAsar: 'OnlyLoadAppFromAsar',
  loadBrowserProcessSpecificV8Snapshot: 'LoadBrowserProcessSpecificV8Snapshot',
  grantFileProtocolExtraPrivileges: 'GrantFileProtocolExtraPrivileges',
};

const stateName = (state) => Object.keys(FuseState).find((key) => FuseState[key] === state) ?? `unknown(${state})`;

const wire = await getCurrentFuseWire(executable);
const rows = [];
let ok = true;
for (const [key, expected] of Object.entries(config.electronFuses)) {
  const option = FuseV1Options[names[key]];
  if (option === undefined) {
    console.error(`Unknown fuse in electron-builder.json: ${key}`);
    ok = false;
    continue;
  }
  const actual = wire[option];
  const want = expected ? FuseState.ENABLE : FuseState.DISABLE;
  const pass = actual === want;
  ok &&= pass;
  rows.push({ fuse: names[key], expected: stateName(want), actual: stateName(actual), pass });
}

const resources = path.join(path.dirname(executable), 'resources');
const asar = path.join(resources, 'app.asar');
const asarOk = existsSync(asar) && statSync(asar).isFile() && !existsSync(path.join(resources, 'app'));
ok &&= asarOk;

console.log(`Executable: ${executable}`);
console.table(rows);
console.log(`resources/app.asar present and no unpacked resources/app: ${asarOk}`);
console.log(ok ? 'Fuse check passed.' : 'Fuse check FAILED.');
process.exit(ok ? 0 : 1);
