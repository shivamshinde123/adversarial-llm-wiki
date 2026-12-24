import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { helperCommand, helperEnvironment, HelperProcess } from '../src/main/helper-process.ts';
import { runHelperSmoke, SMOKE_PLACEHOLDER_KEY } from '../src/main/helper-smoke.ts';

const DESKTOP = fileURLToPath(new URL('..', import.meta.url));
const STUB = fileURLToPath(new URL('./fixtures/stub-helper.mjs', import.meta.url));

/**
 * The Python that runs the real helper: ADVERSARIAL_WIKI_TEST_PYTHON, else
 * the bundled runtime (built by `npm run bundle:python`, Windows only), else
 * the repository's uv virtualenv. Each must have adversarial_wiki installed.
 */
function findPython(): string | null {
  const fromEnv = process.env['ADVERSARIAL_WIKI_TEST_PYTHON'];
  if (fromEnv) return fromEnv;
  const bundled = path.join(DESKTOP, 'resources', 'python', 'python.exe');
  if (process.platform === 'win32' && existsSync(bundled)) return bundled;
  const venv = process.platform === 'win32'
    ? path.join(DESKTOP, '..', '.venv', 'Scripts', 'python.exe')
    : path.join(DESKTOP, '..', '.venv', 'bin', 'python');
  return existsSync(venv) ? venv : null;
}

const python = findPython();

describe('helper smoke test', () => {
  it('runs compile, debate, lint, cancel, crash-restart and stop against the real helper in fake mode', { skip: python === null ? 'no Python with adversarial_wiki found' : false, timeout: 300_000 }, async () => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'helper-smoke-test-'));
    try {
      const { args } = helperCommand({
        packaged: false, resourcesPath: '', appPath: DESKTOP, platform: process.platform, devPython: python!,
        fake: true, fakeDelaySeconds: 0.2, join: path.join, isAbsolute: path.isAbsolute,
      });
      const env = helperEnvironment(process.env, process.platform);
      const report = await runHelperSmoke({
        workDir,
        packaged: false,
        createHelper: (configure) => new HelperProcess({ launch: { command: python!, args, env, cwd: workDir }, configure }),
        createDefaultHelper: () =>
          new HelperProcess({ launch: { command: python!, args: ['-I', '-m', 'adversarial_wiki.server'], env, cwd: workDir } }),
      });
      const failed = report.steps.filter((step) => !step.pass);
      assert.deepEqual(failed, [], JSON.stringify(report, null, 2));
      assert.equal(report.pass, true);
      assert.equal(typeof report.coldStartMs, 'number');
      assert.equal(typeof report.restartMs, 'number');
      assert.equal(typeof report.defaultStartMs, 'number');
      assert.equal(report.steps[0]!.name, 'default launch is not in fake mode');
      assert.doesNotMatch(JSON.stringify(report), new RegExp(SMOKE_PLACEHOLDER_KEY));
      console.log(`helper handshake: default ${report.defaultStartMs} ms, fake-mode cold start ${report.coldStartMs} ms, restart ${report.restartMs} ms (${python})`);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('reports failures without leaving the helper running', async () => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'helper-smoke-test-'));
    try {
      let created: HelperProcess | null = null;
      const report = await runHelperSmoke({
        workDir,
        packaged: false,
        restartTimeoutMs: 5_000,
        stepTimeoutMs: 10_000,
        createHelper: (configure) =>
          (created = new HelperProcess({
            launch: { command: process.execPath, args: [STUB], env: helperEnvironment(process.env, process.platform) },
            configure,
            backoff: { initialMs: 20 },
          })),
      });
      assert.equal(report.pass, false); // the stub cannot compile or run in fake mode
      assert.equal(report.steps.find((s) => s.name === 'handshake in fake mode')?.pass, false);
      assert.equal(report.steps.find((s) => s.name === 'stop leaves no helper process')?.pass, true);
      assert.equal(created!.state, 'stopped');
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});
