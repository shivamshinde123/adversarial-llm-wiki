/**
 * The compile screen's whole main-process path against the real Python
 * helper: window.wiki -> IPC handlers -> CompileService -> helper over its
 * pipes, with the repository's fakes (`tests/sidecar_fakes.py`: canned
 * model output, canned or empty search results, scripted OpenRouter errors).
 * Nothing leaves the machine and no key is real.
 *
 * Covers both modes, cancel (the previous wiki stays as it was), every
 * error mapping the fakes can produce, dropped folders, symlinks and
 * unsupported files, and that the app writes the same topic folder as the
 * CLI.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { COMPILE_MESSAGES, type CompileEvent, type CompileFailure, type CompileResult } from '../src/shared/compile-contract.ts';
import type { IpcChannel } from '../src/shared/ipc-contract.ts';
import { createRendererApi, type WikiApi } from '../src/shared/renderer-api.ts';
import { CompileService } from '../src/main/compile-service.ts';
import type { DebateHandlers } from '../src/main/debate-service.ts';
import { helperEnvironment, HelperProcess } from '../src/main/helper-process.ts';
import { createIpcHandlers, type InvokeEventLike, type SettingsHandlers } from '../src/main/ipc.ts';
import { TopicsService } from '../src/main/topics-service.ts';
import { findTestPython } from './fixtures/python.ts';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const FAKES = path.join(REPO, 'tests', 'sidecar_fakes.py');
const KEY = 'sk-or-v1-FAKEKEYFORCOMPILETESTS_0123456789abcdef';
const python = findTestPython();

interface Harness {
  readonly api: WikiApi;
  readonly helper: HelperProcess;
  readonly events: CompileEvent[];
  readonly failures: unknown[];
  readonly topicsDir: string;
  readonly stop: () => Promise<void>;
}

/** Starts the helper with the fakes; `fake` sets FAKE_LLM_MODE, FAKE_LLM_DELAY and FAKE_SEARCH. */
async function harness(
  workDir: string,
  options: { fake?: Record<string, string>; key?: boolean; online?: boolean; topicsDir?: string } = {},
): Promise<Harness> {
  const topicsDir = options.topicsDir ?? path.join(workDir, 'topics');
  const env = { ...helperEnvironment(process.env, process.platform), ...options.fake };
  const helper = new HelperProcess({
    launch: { command: python!, args: ['-I', FAKES], env, cwd: workDir },
    // The key reaches the helper only in configure, as SettingsService sends it.
    configure: () => ({ topics_dir: topicsDir, ...(options.key === false ? {} : { api_key: KEY }) }),
    cancelGraceMs: 10_000,
  });
  helper.start();
  await helper.ready();
  const events: CompileEvent[] = [];
  const failures: unknown[] = [];
  const handlers = createIpcHandlers({
    getAppInfo: () => {
      throw new Error('unused');
    },
    openExternal: async () => false,
    openLogs: async () => false,
    settings: {} as SettingsHandlers,
    topics: new TopicsService({ helper: () => helper }),
    compile: new CompileService({
      helper: () => helper,
      // The app's own check passes; the helper's missing_api_key is tested by leaving the key out of configure.
      keyConfigured: async () => true,
      isOnline: () => options.online ?? true,
      sendEvent: (event) => events.push(event),
      chooseFiles: async () => null,
    }),
    debates: {} as DebateHandlers,
    trustedWebContentsIds: new Set([1]),
    onFailed: (_channel, error) => failures.push(error),
  });
  const frame = { url: 'app://wiki/index.html', origin: 'app://wiki' };
  const event: InvokeEventLike = { sender: { id: 1, mainFrame: frame }, senderFrame: frame };
  const api = createRendererApi((channel: IpcChannel, ...rest: unknown[]) => handlers.get(channel)!(event, ...rest), {
    pathForFile: (file) => (file as unknown as { path: string }).path,
  });
  return { api, helper, events, failures, topicsDir, stop: () => helper.stop() };
}

/** A dropped file, as the preload sees it: webUtils resolves its path. */
const dropped = (filePath: string) => ({ name: path.basename(filePath), path: filePath }) as unknown as File;

/** Relative path -> content of every file under a topic, lock file aside. */
function snapshot(dir: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name !== '.compile.lock') files.set(path.relative(dir, full).split(path.sep).join('/'), readFileSync(full, 'utf8'));
    }
  };
  walk(dir);
  return files;
}

function tree(dir: string): string[] {
  const entries: string[] = [];
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name === '.compile.lock') continue;
      const full = path.join(current, entry.name);
      entries.push(path.relative(dir, full).split(path.sep).join('/') + (entry.isDirectory() ? '/' : ''));
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(dir);
  return entries.sort();
}

/** Runs `adversarial-wiki compile` with the same fakes. */
function cliCompile(workDir: string, topicsDir: string, topic: string, mode: 'manual' | 'auto'): void {
  const code = [
    'import sys',
    `sys.path.insert(0, ${JSON.stringify(path.join(REPO, 'tests'))})`,
    'import sidecar_fakes',
    'sidecar_fakes.install()',
    'from adversarial_wiki.cli import cli',
    "cli(prog_name='adversarial-wiki')",
  ].join('\n');
  const result = spawnSync(
    python!,
    ['-I', '-X', 'utf8', '-c', code, 'compile', '--topic', topic, `--${mode}`, '--topics-dir', topicsDir],
    { cwd: workDir, env: { ...helperEnvironment(process.env, process.platform), OPENROUTER_API_KEY: KEY }, encoding: 'utf8', timeout: 120_000 },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
}

function assertFailure(result: CompileResult, reason: CompileFailure): string {
  assert.equal(result.ok, false, `expected ${reason}`);
  if (result.ok) return '';
  assert.equal(result.reason, reason);
  assert.ok(result.message.startsWith(COMPILE_MESSAGES[reason]), result.message);
  for (const leak of [KEY, 'sk-or-v1', 'Traceback', 'Error code', 'Bearer', os.tmpdir()]) {
    assert.equal(result.message.includes(leak), false, `${reason} message leaks ${leak}`);
  }
  return result.message;
}

const MANUAL = { mode: 'manual' as const, proStance: null, conStance: null };
const AUTO = { mode: 'auto' as const, proStance: null, conStance: null };

const SOURCES = {
  pro: { 'pro.md': 'Remote work raises productivity.\n', 'links.url': '# reading\nhttps://example.test/a\n' },
  con: { 'con-notes.txt': 'Remote work erodes collaboration.\n' },
} as const;

describe('compile screen against the real helper (fakes)', { skip: python === null ? 'no Python with adversarial_wiki found' : false, timeout: 600_000 }, () => {
  let workDir = '';
  let dropDir = '';
  before(() => {
    workDir = mkdtempSync(path.join(os.tmpdir(), 'compile-integration-'));
    dropDir = path.join(workDir, 'dropped');
    mkdirSync(dropDir);
    for (const side of ['pro', 'con'] as const) {
      for (const [name, content] of Object.entries(SOURCES[side])) writeFileSync(path.join(dropDir, name), content);
    }
    writeFileSync(path.join(dropDir, 'paper.pdf'), '%PDF-1.7');
    writeFileSync(path.join(dropDir, 'shortcut.url'), '[InternetShortcut]\r\nURL=https://example.test/\r\n');
    mkdirSync(path.join(dropDir, 'folder'));
  });
  after(() => {
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  });

  it('manual: copies checked sources, compiles with live events, and matches the CLI layout', async (t) => {
    const h = await harness(workDir);
    try {
      assert.equal((await h.api.topics.create('remote-work', 'manual')).created, true);
      const drop = [dropped(path.join(dropDir, 'pro.md')), dropped(path.join(dropDir, 'links.url')), dropped(path.join(dropDir, 'paper.pdf')),
        dropped(path.join(dropDir, 'folder')), dropped(path.join(dropDir, 'shortcut.url'))];
      let symlinked = false;
      try {
        symlinkSync(path.join(dropDir, 'pro.md'), path.join(dropDir, 'alias.md'), 'file');
        drop.push(dropped(path.join(dropDir, 'alias.md')));
        symlinked = true;
      } catch {
        t.diagnostic('symlinks unavailable here; the symlink case was skipped');
      }
      const added = await h.api.sources.add('remote-work', 'pro', drop);
      assert.equal(added.found, true);
      if (!added.found) return;
      assert.deepEqual(added.added.map((a) => a.filename), ['pro.md', 'links.url']);
      assert.deepEqual(
        added.rejected.map((r) => [r.name, r.reason]),
        [['paper.pdf', 'extension'], ['folder', 'directory'], ['shortcut.url', 'bad_url_list'], ...(symlinked ? [['alias.md', 'symlink']] : [])],
      );
      const con = await h.api.sources.add('remote-work', 'con', [dropped(path.join(dropDir, 'con-notes.txt'))]);
      assert.deepEqual(con.found && con.added, [{ filename: 'con-notes.txt', size: 34 }]);
      const again = await h.api.sources.add('remote-work', 'con', [dropped(path.join(dropDir, 'con-notes.txt'))]);
      assert.deepEqual(again.found && again.rejected, [{ name: 'con-notes.txt', reason: 'exists' }]);

      const detail = await h.api.topics.get('remote-work');
      assert.deepEqual(detail.found && detail.topic.sides.pro.sources.map((s) => s.filename), ['links.url', 'pro.md']);
      // Nothing that was refused reached raw/.
      assert.deepEqual(readdirSync(path.join(h.topicsDir, 'remote-work', 'raw', 'pro')).sort(), ['links.url', 'pro.md']);

      const result = await h.api.compile.start('remote-work', MANUAL);
      assert.deepEqual(result, { ok: true, sides: { pro: 'compiled', con: 'compiled' } });
      const stages = h.events.filter((e) => e.kind === 'stage').map((e) => [e.name, e.side]);
      assert.deepEqual(stages.filter(([name]) => name === 'done'), [['done', 'pro'], ['done', 'con']]);
      assert.ok(h.events.some((e) => e.kind === 'progress' && e.name === 'compile' && e.current === 5 && e.total === 5 && e.side === 'con'));
      assert.ok(h.events.every((e) => e.topic === 'remote-work'));
      assert.equal(JSON.stringify(h.events).includes(KEY), false);

      // Remove works once the compile is over.
      assert.deepEqual(await h.api.sources.remove('remote-work', 'pro', 'links.url'), { found: true, removed: true });
      assert.deepEqual(await h.api.sources.remove('remote-work', 'pro', 'links.url'), { found: true, removed: false, reason: 'missing' });
      assert.deepEqual(await h.api.sources.add('remote-work', 'pro', [dropped(path.join(dropDir, 'links.url'))]).then((r) => r.found && r.added.length), 1);
      assert.deepEqual(h.failures, []);
    } finally {
      await h.stop();
    }

    // The CLI, given the same files, leaves the same topic folder.
    const cliTopics = path.join(workDir, 'cli-topics');
    for (const side of ['pro', 'con'] as const) {
      const raw = path.join(cliTopics, 'remote-work', 'raw', side);
      mkdirSync(raw, { recursive: true });
      for (const [name, content] of Object.entries(SOURCES[side])) writeFileSync(path.join(raw, name), content);
    }
    cliCompile(workDir, cliTopics, 'remote-work', 'manual');
    const app = path.join(workDir, 'topics', 'remote-work');
    const cli = path.join(cliTopics, 'remote-work');
    assert.deepEqual(tree(app), tree(cli));
    const appFiles = snapshot(app);
    const cliFiles = snapshot(cli);
    for (const [file, content] of cliFiles) {
      if (file.endsWith('log.md')) continue; // holds the compile date
      assert.equal(appFiles.get(file), content, file);
    }
  });

  it('auto: compiles from the fake search with stances and matches the CLI layout', async () => {
    const h = await harness(workDir);
    try {
      const result = await h.api.compile.start('ai-rules', { mode: 'auto', proStance: 'regulation protects people', conStance: null });
      assert.deepEqual(result, { ok: true, sides: { pro: 'compiled', con: 'compiled' } });
      const names = new Set(h.events.map((e) => e.name));
      for (const name of ['queries', 'search', 'fetch', 'compile', 'done']) assert.ok(names.has(name), name);
      assert.ok(h.events.some((e) => e.kind === 'progress' && e.name === 'fetch' && e.side === 'pro'));
    } finally {
      await h.stop();
    }
    const cliTopics = path.join(workDir, 'cli-auto-topics');
    cliCompile(workDir, cliTopics, 'ai-rules', 'auto');
    const app = path.join(workDir, 'topics', 'ai-rules');
    assert.deepEqual(tree(app), tree(path.join(cliTopics, 'ai-rules')));
    assert.equal(existsSync(path.join(app, 'raw')), false);
    assert.ok(statSync(path.join(app, 'wiki', 'pro', 'sources.json')).isFile());
  });

  it('cancel leaves the previous wiki exactly as it was', async () => {
    const topicDir = path.join(workDir, 'topics', 'remote-work');
    const before = snapshot(path.join(topicDir, 'wiki'));
    assert.ok(before.has('pro/index.md') && before.has('con/index.md'));
    const h = await harness(workDir, { fake: { FAKE_LLM_DELAY: '1' } });
    try {
      const running = h.api.compile.start('remote-work', MANUAL);
      await waitFor(() => h.events.some((e) => e.kind === 'progress'));
      assert.deepEqual(await h.api.compile.cancel('remote-work'), { cancelling: true });
      const message = assertFailure(await running, 'cancelled');
      assert.match(message, /Both wikis were kept as they were\.$/);
      assert.deepEqual(snapshot(path.join(topicDir, 'wiki')), before);
      assert.deepEqual(readdirSync(path.join(topicDir, 'wiki')).sort(), ['con', 'pro'], 'no staging folder is left behind');
      // Sources can be changed again straight away.
      assert.deepEqual(await h.api.compile.cancel('remote-work'), { cancelling: false });
    } finally {
      await h.stop();
    }
  });

  it('cancel after one side finished keeps the other side as it was, and says so', async () => {
    const topicDir = path.join(workDir, 'topics', 'remote-work');
    const before = snapshot(path.join(topicDir, 'wiki'));
    const h = await harness(workDir, { fake: { FAKE_LLM_DELAY: '0.5' } });
    try {
      const running = h.api.compile.start('remote-work', MANUAL);
      await waitFor(() => h.events.some((e) => e.kind === 'stage' && e.name === 'done' && e.side === 'pro'));
      await h.api.compile.cancel('remote-work');
      const result = await running;
      const message = assertFailure(result, 'cancelled');
      assert.deepEqual(!result.ok && result.replaced, ['pro']);
      assert.match(message, /The Side A wiki had already been rebuilt; the Side B wiki was kept as it was\.$/);
      const after = snapshot(path.join(topicDir, 'wiki'));
      for (const [file, content] of before) if (file.startsWith('con/')) assert.equal(after.get(file), content, file);
      assert.deepEqual([...after.keys()].filter((f) => f.startsWith('con/')), [...before.keys()].filter((f) => f.startsWith('con/')));
    } finally {
      await h.stop();
    }
  });

  it('maps each OpenRouter and search failure to its plain message', async () => {
    const cases: Array<[Record<string, string>, CompileFailure, RegExp?]> = [
      [{ FAKE_LLM_MODE: 'auth' }, 'invalid_key'],
      [{ FAKE_LLM_MODE: 'rate' }, 'rate_limited', /wait about 7 seconds/],
      [{ FAKE_LLM_MODE: 'network' }, 'network'],
      [{ FAKE_LLM_MODE: 'timeout' }, 'network'],
      [{ FAKE_LLM_MODE: 'server' }, 'model_error'],
      [{ FAKE_SEARCH: 'empty' }, 'no_search_results'],
    ];
    for (const [fake, reason, extra] of cases) {
      const h = await harness(workDir, { fake });
      try {
        const result = await h.api.compile.start('errors', AUTO);
        const message = assertFailure(result, reason);
        if (extra) assert.match(message, extra);
        if (reason === 'no_search_results') {
          assert.deepEqual(!result.ok && result.sides, { pro: 'no_search_results', con: 'no_search_results' });
          assert.match(message, /wait a few minutes/);
        }
        assert.deepEqual(h.failures, []);
      } finally {
        await h.stop();
      }
    }
  });

  it('no key, offline, no sources and a busy topic each get their message', async () => {
    const noKey = await harness(workDir, { key: false });
    try {
      assertFailure(await noKey.api.compile.start('errors', AUTO), 'missing_key');
    } finally {
      await noKey.stop();
    }
    const offline = await harness(workDir, { online: false });
    try {
      assertFailure(await offline.api.compile.start('errors', AUTO), 'offline');
      assert.equal(offline.events.length, 0, 'nothing ran');
    } finally {
      await offline.stop();
    }
    const h = await harness(workDir, { fake: { FAKE_LLM_DELAY: '0.5' } });
    try {
      assert.equal((await h.api.topics.create('empty-manual', 'manual')).created, true);
      assertFailure(await h.api.compile.start('empty-manual', MANUAL), 'no_sources');

      // A second compile from this app is refused at once...
      const first = h.api.compile.start('remote-work', MANUAL);
      await waitFor(() => h.events.some((e) => e.topic === 'remote-work' && e.kind === 'progress'));
      assertFailure(await h.api.compile.start('Remote-Work', MANUAL), 'busy');
      const busyAdd = await h.api.sources.add('remote-work', 'pro', [dropped(path.join(dropDir, 'pro.md'))]);
      assert.deepEqual(busyAdd.found && busyAdd.rejected, [{ name: 'pro.md', reason: 'busy' }]);
      await h.api.compile.cancel('remote-work');
      assertFailure(await first, 'cancelled');

      // ...and so is one while another client of the helper (the CLI's lock, in effect) holds the topic.
      const other = await h.helper.startJob('compile.start', { topic: 'remote-work', mode: 'manual' });
      assertFailure(await h.api.compile.start('remote-work', MANUAL), 'busy');
      await h.helper.cancel(other.id);
      await other.result.catch(() => {});
      assert.deepEqual(h.failures, []);
    } finally {
      await h.stop();
    }
  });
});

async function waitFor(condition: () => boolean, timeoutMs = 60_000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
