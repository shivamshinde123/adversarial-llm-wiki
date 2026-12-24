import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

const readText = async (file: string) =>
  (await readFile(new URL(`../${file}`, import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
const readJson = async (file: string) => JSON.parse(await readText(file)) as Record<string, any>;

describe('electron-builder configuration', () => {
  it('builds only a Windows x64 NSIS installer, with publishing disabled', async () => {
    const config = await readJson('electron-builder.json');
    assert.equal(config['publish'], null);
    assert.deepEqual(config['win'].target, [{ target: 'nsis', arch: ['x64'] }]);
    assert.equal(config['asar'], true);
    assert.deepEqual(config['files'], ['dist/**/*', 'package.json']);
    assert.equal(config['mac'], undefined);
  });

  it('ships the bundled Python runtime outside the ASAR, at resources/python', async () => {
    const config = await readJson('electron-builder.json');
    assert.deepEqual(config['extraResources'], [{ from: 'resources/python', to: 'python', filter: ['**/*'] }]);
    assert.equal(config['asarUnpack'], undefined);
  });

  it('installs per user without elevation', async () => {
    const config = await readJson('electron-builder.json');
    assert.equal(config['win'].requestedExecutionLevel, 'asInvoker');
    assert.equal(config['nsis'].oneClick, true);
    assert.equal(config['nsis'].perMachine, false);
    assert.equal(config['nsis'].allowElevation, false);
  });

  it('configures no signing, certificates or auto-update', async () => {
    const config = await readJson('electron-builder.json');
    for (const key of ['cscLink', 'cscKeyPassword', 'certificateFile', 'certificatePassword', 'certificateSubjectName', 'azureSignOptions', 'signtoolOptions', 'sign']) {
      assert.equal(key in config['win'], false, key);
      assert.equal(key in config, false, key);
    }
    const text = await readText('electron-builder.json');
    assert.doesNotMatch(text, /electron-updater|"provider"/);
  });

  it('sets every fuse required by the security baseline', async () => {
    assert.deepEqual((await readJson('electron-builder.json'))['electronFuses'], {
      runAsNode: false,
      enableCookieEncryption: true,
      enableNodeOptionsEnvironmentVariable: false,
      enableNodeCliInspectArguments: false,
      enableEmbeddedAsarIntegrityValidation: true,
      onlyLoadAppFromAsar: true,
      loadBrowserProcessSpecificV8Snapshot: false,
      grantFileProtocolExtraPrivileges: false,
    });
  });
});

describe('package and toolchain', () => {
  it('pins Electron 45 and every dev dependency to an exact version', async () => {
    const pkg = await readJson('package.json');
    assert.match(pkg['devDependencies'].electron, /^45\.\d+\.\d+$/);
    for (const [name, version] of Object.entries<string>(pkg['devDependencies'])) {
      assert.match(version, /^\d+\.\d+\.\d+$/, `${name}@${version}`);
    }
  });

  it('ships no runtime npm dependencies', async () => {
    const pkg = await readJson('package.json');
    // Everything the app runs is bundled by esbuild; a runtime dependency needs a license and audit review.
    assert.equal(pkg['dependencies'], undefined);
  });

  it('keeps the MIT license and the bundled entry point', async () => {
    const pkg = await readJson('package.json');
    assert.equal(pkg['license'], 'MIT');
    assert.equal(pkg['main'], 'dist/main/main.cjs');
    assert.equal(pkg['private'], true);
  });

  it('matches the Node version in .nvmrc', async () => {
    const nvmrc = (await readText('.nvmrc')).trim();
    const pkg = await readJson('package.json');
    assert.match(nvmrc, /^24\.\d+\.\d+$/);
    assert.equal(pkg['engines'].node.startsWith(`>=${nvmrc}`), true);
  });
});
