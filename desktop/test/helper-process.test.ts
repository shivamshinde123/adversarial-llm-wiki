import assert from 'node:assert/strict';
import { spawn as nodeSpawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  backoffDelay,
  DEFAULT_BACKOFF,
  helperCommand,
  helperEnvironment,
  HelperError,
  HelperProcess,
  parseHello,
  type HelperOptions,
  type HelperState,
  type SpawnFunction,
} from '../src/main/helper-process.ts';

const STUB = fileURLToPath(new URL('./fixtures/stub-helper.mjs', import.meta.url));
const KEY = 'sk-or-v1-test-0123456789abcdefghij';

const started: HelperProcess[] = [];
afterEach(async () => {
  await Promise.all(started.splice(0).map((helper) => helper.stop()));
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitFor(check: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

interface StubOptions extends Partial<HelperOptions> {
  readonly flags?: readonly string[];
  readonly parentEnv?: Record<string, string | undefined>;
}

function stub(options: StubOptions = {}): { helper: HelperProcess; states: HelperState[]; logs: string[]; spawns: Array<{ command: string; args: readonly string[]; options: Record<string, unknown> }> } {
  const states: HelperState[] = [];
  const logs: string[] = [];
  const spawns: Array<{ command: string; args: readonly string[]; options: Record<string, unknown> }> = [];
  const spawn: SpawnFunction = (command, args, spawnOptions) => {
    spawns.push({ command, args, options: spawnOptions as Record<string, unknown> });
    return nodeSpawn(command, [...args], spawnOptions);
  };
  const { flags = [], parentEnv = process.env, ...rest } = options;
  const helper = new HelperProcess({
    launch: {
      command: process.execPath,
      args: [STUB, ...flags],
      env: helperEnvironment(parentEnv, process.platform),
    },
    spawn,
    handshakeTimeoutMs: 5_000,
    backoff: { initialMs: 20, factor: 2, maxMs: 200, maxRestarts: 3, stableAfterMs: 60_000 },
    onStateChange: (state) => states.push(state),
    onLog: (line) => logs.push(line),
    ...rest,
  });
  started.push(helper);
  return { helper, states, logs, spawns };
}

describe('helper launch', () => {
  it('starts the bundled python.exe with -I -m adversarial_wiki.server when packaged', () => {
    const common = { resourcesPath: 'C:\\App\\resources', appPath: 'C:\\src\\desktop', platform: 'win32' as const, join: path.win32.join, isAbsolute: path.win32.isAbsolute };
    assert.deepEqual(helperCommand({ ...common, packaged: true }), {
      command: 'C:\\App\\resources\\python\\python.exe',
      args: ['-I', '-m', 'adversarial_wiki.server'],
    });
    // A development override is ignored by a packaged build.
    assert.equal(helperCommand({ ...common, packaged: true, devPython: 'C:\\evil\\python.exe' }).command, 'C:\\App\\resources\\python\\python.exe');
    assert.equal(helperCommand({ ...common, packaged: false }).command, 'C:\\src\\desktop\\resources\\python\\python.exe');
    assert.equal(helperCommand({ ...common, packaged: false, devPython: 'C:\\venv\\python.exe' }).command, 'C:\\venv\\python.exe');
    assert.equal(helperCommand({ ...common, packaged: false, devPython: 'python' }).command, 'C:\\src\\desktop\\resources\\python\\python.exe');
  });

  it('adds fake mode only when asked', () => {
    const common = { packaged: true, resourcesPath: '/r', appPath: '/a', platform: 'linux' as const, join: path.posix.join, isAbsolute: path.posix.isAbsolute };
    assert.deepEqual(helperCommand(common).args, ['-I', '-m', 'adversarial_wiki.server']);
    assert.deepEqual(helperCommand({ ...common, fake: true }).args, ['-I', '-m', 'adversarial_wiki.server', '--fake']);
    assert.deepEqual(helperCommand({ ...common, fake: true, fakeDelaySeconds: 0.25 }).args, ['-I', '-m', 'adversarial_wiki.server', '--fake', '--fake-delay', '0.25']);
    assert.deepEqual(helperCommand({ ...common, fake: false, fakeDelaySeconds: 1 }).args, ['-I', '-m', 'adversarial_wiki.server']);
    assert.equal(helperCommand(common).command, '/r/python/bin/python3');
  });

  it('builds the environment from an allowlist with no key, settings or Python variables', () => {
    const parent = {
      SystemRoot: 'C:\\Windows',
      TEMP: 'C:\\Temp',
      LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local',
      https_proxy: 'http://proxy:8080',
      Path: 'C:\\Python312;C:\\Windows\\System32',
      OPENROUTER_API_KEY: KEY,
      ANTHROPIC_API_KEY: 'sk-ant-api03-legacy-0123456789',
      OPENAI_BASE_URL: 'https://example.test',
      ADVERSARIAL_WIKI_MODEL: 'other-model',
      ADVERSARIAL_WIKI_TOPICS_DIR: 'C:\\topics',
      PYTHONPATH: 'C:\\evil',
      PYTHONHOME: 'C:\\evil',
      NODE_OPTIONS: '--inspect',
      ELECTRON_RUN_AS_NODE: '1',
    };
    const env = helperEnvironment(parent, 'win32');
    assert.deepEqual(env, {
      SystemRoot: 'C:\\Windows',
      TEMP: 'C:\\Temp',
      LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local',
      https_proxy: 'http://proxy:8080',
      PATH: 'C:\\Windows\\System32;C:\\Windows',
    });
    assert.doesNotMatch(JSON.stringify(env), /sk-or|sk-ant|PYTHON|OPENROUTER|ANTHROPIC|OPENAI|ADVERSARIAL/i);
    const posix = helperEnvironment({ HOME: '/home/u', OPENROUTER_API_KEY: KEY, PATH: '/opt/python/bin:/usr/bin' }, 'linux');
    assert.deepEqual(posix, { HOME: '/home/u', PATH: '/usr/bin:/bin' });
  });

  it('computes exponential backoff with a cap', () => {
    const backoff = { ...DEFAULT_BACKOFF, initialMs: 500, factor: 2, maxMs: 30_000 };
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8].map((n) => backoffDelay(n, backoff)), [500, 1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  });

  it('accepts only protocol version 1 in the handshake', () => {
    assert.deepEqual(parseHello({ protocol: 1, version: '0.1.0', fake: true }), { protocol: 1, version: '0.1.0', fake: true });
    assert.deepEqual(parseHello({ protocol: 1, version: '0.1.0' }), { protocol: 1, version: '0.1.0', fake: false });
    for (const bad of [null, [], { protocol: 2, version: 'x' }, { protocol: '1', version: 'x' }, { protocol: 1 }]) {
      assert.throws(() => parseHello(bad), (error: unknown) => error instanceof HelperError && error.code === 'incompatible_helper');
    }
  });
});

describe('helper lifecycle with a stub helper', () => {
  it('spawns without a shell, completes the handshake and answers requests', async () => {
    const { helper, spawns, logs } = stub();
    helper.start();
    const hello = await helper.ready();
    assert.deepEqual(hello, { protocol: 1, version: '0.0.0-stub', fake: false });
    assert.equal(helper.state, 'ready');
    assert.equal(spawns.length, 1);
    assert.equal(spawns[0]!.options['shell'], false);
    assert.equal(spawns[0]!.options['windowsHide'], true);
    assert.deepEqual(spawns[0]!.options['stdio'], ['pipe', 'pipe', 'pipe']);
    assert.equal(typeof helper.lastStartupMs, 'number');
    const info = (await helper.request('debug.info')) as { pid: number };
    assert.equal(info.pid, helper.pid);
    await assert.rejects(helper.request('no.such.method'), (error: unknown) => error instanceof HelperError && error.code === 'method_not_found');
    await waitFor(() => logs.some((line) => line.startsWith('stub: started pid')));
  });

  it('sends the API key only through configure on stdin, never argv or env', async () => {
    const { helper, spawns } = stub({
      parentEnv: { ...process.env, OPENROUTER_API_KEY: KEY },
      configure: () => ({ api_key: KEY, topics_dir: '/tmp/topics' }),
    });
    helper.start();
    await helper.ready();
    const info = (await helper.request('debug.info')) as { argv: string[]; env: Record<string, string>; configured: Record<string, unknown> };
    assert.equal(info.configured['api_key'], KEY);
    assert.doesNotMatch(JSON.stringify(info.argv), /sk-or/);
    assert.doesNotMatch(JSON.stringify(info.env), /sk-or/);
    assert.equal(info.env['OPENROUTER_API_KEY'], undefined);
    assert.doesNotMatch(JSON.stringify(spawns), /sk-or/);
  });

  it('delivers job events and the final result', async () => {
    const { helper } = stub();
    helper.start();
    const events: string[] = [];
    const job = await helper.startJob('job.slow', { ms: 30 }, (event, data) => events.push(`${event}:${String(data['name'])}`));
    assert.deepEqual(await job.result, { done: true });
    assert.deepEqual(events, ['stage:slow']);
  });

  it('restarts after a crash, rejects the requests in flight and replays configure', async () => {
    let configures = 0;
    const { helper, states } = stub({ configure: () => ((configures += 1), { api_key: KEY }) });
    helper.start();
    await helper.ready();
    const firstPid = helper.pid!;
    const job = await helper.startJob('job.slow', { ms: 10_000 });
    const crash = helper.request('debug.crash');
    await assert.rejects(job.result, (error: unknown) => error instanceof HelperError && error.code === 'helper_exited');
    await assert.rejects(crash, (error: unknown) => error instanceof HelperError && error.code === 'helper_exited');
    await waitFor(() => helper.state === 'ready' && helper.pid !== firstPid);
    assert.equal(isAlive(firstPid), false);
    assert.equal(helper.restarts, 1);
    assert.equal(configures, 2);
    assert.ok(states.includes('backoff'));
    const info = (await helper.request('debug.info')) as { configured: Record<string, unknown> };
    assert.equal(info.configured['api_key'], KEY);
  });

  it('backs off exponentially between failed starts', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'helper-test-'));
    try {
      const counter = path.join(dir, 'count');
      const { helper, logs } = stub({
        flags: ['--fail-starts=2', `--counter=${counter}`],
        backoff: { initialMs: 100, factor: 2, maxMs: 1_000, maxRestarts: 3, stableAfterMs: 60_000 },
      });
      const begin = Date.now();
      helper.start();
      await helper.ready();
      // Two failures: waits of 100 ms then 200 ms before the third start.
      assert.ok(Date.now() - begin >= 300, `restarted too fast: ${Date.now() - begin} ms`);
      assert.equal(helper.restarts, 2);
      assert.ok(logs.some((line) => line.includes('restarting') || line.includes('exited')));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('gives up after too many consecutive failures', async () => {
    const { helper, states } = stub({ flags: ['--exit-on-start=1'] });
    helper.start();
    await assert.rejects(helper.ready(), (error: unknown) => error instanceof HelperError && error.code === 'helper_unavailable');
    assert.equal(helper.state, 'failed');
    assert.equal(helper.restarts, 3);
    assert.equal(states.filter((s) => s === 'starting').length, 4);
    await assert.rejects(helper.request('hello'), (error: unknown) => error instanceof HelperError && error.code === 'helper_unavailable');
  });

  it('fails at once, without retries, when the runtime is missing', async () => {
    const helper = new HelperProcess({
      launch: { command: path.join(os.tmpdir(), 'no-such-dir', 'python.exe'), args: [], env: {} },
      backoff: { initialMs: 10 },
    });
    started.push(helper);
    helper.start();
    await assert.rejects(helper.ready(), (error: unknown) => error instanceof HelperError && error.code === 'helper_unavailable');
    assert.equal(helper.state, 'failed');
    assert.equal(helper.restarts, 0);
  });

  it('does not retry a helper that speaks another protocol version', async () => {
    const { helper } = stub({ flags: ['--protocol=2'] });
    helper.start();
    await assert.rejects(helper.ready(), (error: unknown) => error instanceof HelperError && error.code === 'incompatible_helper');
    assert.equal(helper.state, 'failed');
    assert.equal(helper.restarts, 0);
  });

  it('kills and retries a helper that never answers hello', async () => {
    const { helper } = stub({ flags: ['--no-hello'], handshakeTimeoutMs: 200, backoff: { initialMs: 10, maxRestarts: 1 } });
    helper.start();
    await assert.rejects(helper.ready(), (error: unknown) => error instanceof HelperError && error.code === 'helper_unavailable');
    assert.equal(helper.restarts, 1);
  });

  it('cancels a job cooperatively when the helper honours job.cancel', async () => {
    const { helper } = stub();
    helper.start();
    await helper.ready();
    const pid = helper.pid;
    const job = await helper.startJob('job.slow', { ms: 10_000 });
    const rejected = assert.rejects(job.result, (error: unknown) => error instanceof HelperError && error.code === 'cancelled');
    assert.equal(await helper.cancel(job.id), 'stopped');
    await rejected;
    assert.equal(helper.pid, pid);
    assert.equal(helper.restarts, 0);
    assert.equal(await helper.cancel(job.id), 'not_running');
  });

  it('kills and restarts the helper when a cancelled job does not stop in time', async () => {
    const { helper } = stub({ flags: ['--ignore-cancel'], cancelGraceMs: 300 });
    helper.start();
    await helper.ready();
    const firstPid = helper.pid!;
    const job = await helper.startJob('job.slow', { ms: 60_000 });
    const other = helper.request('job.slow', { ms: 60_000 }, () => {});
    const rejected = assert.rejects(job.result, (error: unknown) => error instanceof HelperError && error.code === 'cancelled');
    const otherRejected = assert.rejects(other, (error: unknown) => error instanceof HelperError && error.code === 'helper_exited');
    const begin = Date.now();
    assert.equal(await helper.cancel(job.id), 'killed');
    assert.ok(Date.now() - begin >= 280, 'killed before the grace period');
    await rejected;
    await otherRejected;
    assert.equal(isAlive(firstPid), false);
    await helper.ready();
    assert.notEqual(helper.pid, firstPid);
    assert.equal(helper.restarts, 1);
    assert.deepEqual(await (await helper.startJob('job.slow', { ms: 10 })).result, { done: true });
  });

  it('stops by closing stdin and leaves no process behind', async () => {
    const { helper, logs } = stub();
    helper.start();
    await helper.ready();
    const pid = helper.pid!;
    const pending = helper.request('job.slow', { ms: 60_000 }, () => {});
    await helper.stop();
    assert.equal(helper.state, 'stopped');
    assert.equal(isAlive(pid), false);
    assert.ok(logs.includes('stub: stdin closed'));
    await assert.rejects(pending, (error: unknown) => error instanceof HelperError && error.code === 'helper_stopped');
    await assert.rejects(helper.ready(), (error: unknown) => error instanceof HelperError && error.code === 'helper_stopped');
  });

  it('kills a helper that ignores stdin closing once the stop grace period ends', async () => {
    const { helper } = stub({ flags: ['--ignore-stdin-close'], stopGraceMs: 300 });
    helper.start();
    await helper.ready();
    const pid = helper.pid!;
    const begin = Date.now();
    await helper.stop();
    assert.ok(Date.now() - begin >= 280);
    assert.equal(isAlive(pid), false);
    assert.equal(helper.state, 'stopped');
  });

  it('does not restart after stop, even if a crash restart was pending', async () => {
    const { helper } = stub({ backoff: { initialMs: 500 } });
    helper.start();
    await helper.ready();
    void helper.request('debug.crash').catch(() => {});
    await waitFor(() => helper.state === 'backoff');
    await helper.stop();
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.equal(helper.state, 'stopped');
    assert.equal(helper.pid, undefined);
  });

  it('killNow ends the helper synchronously for process exit', async () => {
    const { helper } = stub({ flags: ['--ignore-stdin-close'] });
    helper.start();
    await helper.ready();
    const pid = helper.pid!;
    helper.killNow();
    await waitFor(() => !isAlive(pid));
  });
});
