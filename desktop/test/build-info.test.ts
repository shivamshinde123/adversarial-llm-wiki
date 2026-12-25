import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const script = fileURLToPath(new URL('../scripts/write-build-info.mjs', import.meta.url));
const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

/** Runs the script with only the variables given, so the runner's own CI variables cannot leak in. */
const runScript = (releaseDir: string, env: Record<string, string>) =>
  run(process.execPath, [script, '--release', releaseDir], { env: { PATH: process.env['PATH'] ?? '', ...env } });

describe('write-build-info.mjs', () => {
  let dir: string;
  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'build-info-test-'));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('writes SHA256SUMS and build-info.json for the one installer', async () => {
    const release = path.join(dir, 'release');
    const manifestDir = path.join(release, 'win-unpacked', 'resources', 'python');
    await mkdir(manifestDir, { recursive: true });
    const installerBytes = Buffer.from('not really an installer');
    await writeFile(path.join(release, 'adversarial-wiki-0.1.0-win-x64-setup.exe'), installerBytes);
    // Other files electron-builder may leave behind are not the installer.
    await writeFile(path.join(release, '__uninstaller-nsis-adversarial-wiki-desktop.exe'), 'x');
    await writeFile(path.join(release, 'builder-debug.yml'), 'x');
    await writeFile(
      path.join(manifestDir, 'bundle-manifest.json'),
      JSON.stringify({ python: '3.12.10', packages: { a: {}, b: {} }, files: 12, bytes: 3456, bytecode: 'pyc' }),
    );
    const summary = path.join(dir, 'summary.md');
    const head = 'a'.repeat(40);

    await runScript(release, {
      BUILD_HEAD_SHA: head,
      GITHUB_SHA: 'b'.repeat(40),
      BUILD_NPM_VERSION: '11.0.0',
      BUILD_UV_VERSION: '0.14.0',
      GITHUB_STEP_SUMMARY: summary,
    });

    const hash = sha256(installerBytes);
    assert.equal(await readFile(path.join(release, 'SHA256SUMS'), 'utf8'), `${hash}  adversarial-wiki-0.1.0-win-x64-setup.exe\n`);

    const info = JSON.parse(await readFile(path.join(release, 'build-info.json'), 'utf8'));
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(info.installer, 'adversarial-wiki-0.1.0-win-x64-setup.exe');
    assert.equal(info.installerSha256, hash);
    assert.equal(info.commit, head);
    assert.equal(info.workflowCommit, 'b'.repeat(40));
    assert.equal(info.version, pkg.version);
    assert.equal(info.license, 'MIT');
    assert.equal(info.signed, false);
    assert.equal(info.autoUpdate, false);
    assert.equal(info.publishing, 'disabled');
    assert.equal(info.versions.app, pkg.version);
    assert.equal(info.versions.node, process.versions.node);
    assert.equal(info.versions.npm, '11.0.0');
    assert.equal(info.versions.uv, '0.14.0');
    assert.equal(info.versions.electron, pkg.devDependencies.electron);
    assert.equal(info.versions.electronBuilder, pkg.devDependencies['electron-builder']);
    assert.equal(info.versions.python, '3.12.10');
    assert.deepEqual(info.pythonBundle, { distributions: 2, files: 12, bytes: 3456, bytecode: 'pyc' });
    assert.match(info.lockfiles.packageLockSha256, /^[0-9a-f]{64}$/);
    assert.match(info.lockfiles.uvLockSha256, /^[0-9a-f]{64}$/);

    const text = await readFile(summary, 'utf8');
    assert.match(text, /## Windows installer/);
    assert.ok(text.includes(hash));
    assert.match(text, /\| Signed \| No/);
  });

  it('fails unless exactly one installer is present', async () => {
    const empty = path.join(dir, 'empty');
    await mkdir(empty);
    await assert.rejects(runScript(empty, {}), /Expected exactly one \*-setup\.exe/);

    const two = path.join(dir, 'two');
    await mkdir(two);
    await writeFile(path.join(two, 'a-setup.exe'), 'a');
    await writeFile(path.join(two, 'b-setup.exe'), 'b');
    await assert.rejects(runScript(two, {}), /found 2: a-setup\.exe, b-setup\.exe/);
  });
});
