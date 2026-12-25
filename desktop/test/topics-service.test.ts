import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { IpcValidationError, type IpcChannel } from '../src/shared/ipc-contract.ts';
import { createRendererApi, type WikiApi } from '../src/shared/renderer-api.ts';
import { HelperError, helperCommand, helperEnvironment, HelperProcess } from '../src/main/helper-process.ts';
import type { CompileHandlers } from '../src/main/compile-service.ts';
import type { DebateHandlers } from '../src/main/debate-service.ts';
import { createIpcHandlers, type InvokeEventLike, type SettingsHandlers } from '../src/main/ipc.ts';
import type { HelperClient } from '../src/main/settings-service.ts';
import { MalformedReplyError, TopicsService } from '../src/main/topics-service.ts';
import { copyCliTopics } from './fixtures/cli-topics.ts';
import { findTestPython } from './fixtures/python.ts';

const DESKTOP = fileURLToPath(new URL('..', import.meta.url));

/** Answers each method from a table; a function value may throw. */
class FakeHelper implements HelperClient {
  readonly requests: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
  readonly replies: Record<string, unknown>;
  constructor(replies: Record<string, unknown>) {
    this.replies = replies;
  }

  async request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    this.requests.push({ method, params });
    const reply = this.replies[method];
    if (typeof reply === 'function') return (reply as (p: unknown) => unknown)(params);
    if (reply === undefined) throw new HelperError('method_not_found', 'Unknown method.');
    return reply;
  }
}

const fail = (code: string, message = 'detail C:\\Users\\owner\\topics', data: Record<string, unknown> = {}) => () => {
  throw new HelperError(code, message, data);
};

describe('TopicsService (fake helper)', () => {
  it('fails when no helper is running', async () => {
    const service = new TopicsService({ helper: () => null });
    await assert.rejects(service.list(), (error: unknown) => error instanceof HelperError && error.code === 'helper_unavailable');
  });

  it('maps not-found errors to found: false', async () => {
    const helper = new FakeHelper({
      'topics.get': fail('topic_not_found'),
      'wiki.read': fail('page_not_found'),
      'lint.run': fail('topic_not_found'),
    });
    const service = new TopicsService({ helper: () => helper });
    assert.deepEqual(await service.get('gone'), { found: false });
    assert.deepEqual(await service.readPage('t', 'pro', 'gone.md'), { found: false });
    assert.deepEqual(await service.lint('gone'), { found: false });
  });

  it('rejects a bad name with the core message without asking the helper', async () => {
    const helper = new FakeHelper({});
    const service = new TopicsService({ helper: () => helper });
    const result = await service.create('LPT1', 'manual');
    assert.deepEqual(result, {
      created: false,
      reason: 'invalid_name',
      message: "topic 'LPT1' uses a name reserved by Windows (CON, PRN, AUX, NUL, COM1-COM9, LPT1-LPT9); choose another name",
    });
    assert.deepEqual(helper.requests, []);
  });

  it('passes the core message for a duplicate topic and sends the trimmed name', async () => {
    const helper = new FakeHelper({ 'topics.create': fail('topic_exists', "Topic 'Remote Work' already exists.", { topic: 'Remote Work' }) });
    const service = new TopicsService({ helper: () => helper });
    assert.deepEqual(await service.create('  remote work ', 'auto'), {
      created: false,
      reason: 'exists',
      message: "Topic 'Remote Work' already exists.",
    });
    assert.deepEqual(helper.requests, [{ method: 'topics.create', params: { topic: 'remote work', mode: 'auto' } }]);
  });

  it('treats a malformed or mismatched reply as a failure', async () => {
    const helper = new FakeHelper({
      'topics.list': { topics: [{ name: '../x', mode: null, compiled: { pro: false, con: false }, debates: 0, busy: false }] },
      'wiki.read': { topic: 't', side: 'con', page: 'index.md', content: '', modified: '2026-04-08T12:00:00Z' },
    });
    const service = new TopicsService({ helper: () => helper });
    await assert.rejects(service.list(), MalformedReplyError);
    await assert.rejects(service.readPage('t', 'pro', 'index.md'), MalformedReplyError);
  });

  it('rethrows other helper errors, which the IPC layer turns into one generic error', async () => {
    const helper = new FakeHelper({ 'topics.list': fail('io_error', "A file operation failed: [Errno 13] 'C:\\Users\\owner'") });
    const logs: string[] = [];
    const service = new TopicsService({ helper: () => helper, log: (line) => logs.push(line) });
    await assert.rejects(service.list(), HelperError);
    assert.deepEqual(logs, ['topics: topics.list failed: io_error']);
  });
});

const python = findTestPython();

/** The whole path the renderer uses: window.wiki -> IPC handlers -> TopicsService -> helper over pipes. */
describe('topic library against the real helper (fake mode)', { skip: python === null ? 'no Python with adversarial_wiki found' : false, timeout: 120_000 }, () => {
  let workDir = '';
  let helper: HelperProcess;
  let api: WikiApi;
  const failures: unknown[] = [];

  before(async () => {
    workDir = mkdtempSync(path.join(os.tmpdir(), 'topics-service-test-'));
    const topicsDir = path.join(workDir, 'topics');
    // An existing CLI topics folder, opened as it is.
    copyCliTopics(topicsDir);
    const { args } = helperCommand({
      packaged: false, resourcesPath: '', appPath: DESKTOP, platform: process.platform, devPython: python!,
      fake: true, join: path.join, isAbsolute: path.isAbsolute,
    });
    helper = new HelperProcess({
      launch: { command: python!, args, env: helperEnvironment(process.env, process.platform), cwd: workDir },
      configure: () => ({ topics_dir: topicsDir }),
    });
    helper.start();
    await helper.ready();
    const handlers = createIpcHandlers({
      getAppInfo: () => { throw new Error('unused'); },
      openExternal: async () => false,
      openLogs: async () => false,
      settings: {} as SettingsHandlers,
      topics: new TopicsService({ helper: () => helper }),
      compile: {} as CompileHandlers,
      debates: {} as DebateHandlers,
      trustedWebContentsIds: new Set([1]),
      onFailed: (_channel, error) => failures.push(error),
    });
    const frame = { url: 'app://wiki/index.html', origin: 'app://wiki' };
    const event: InvokeEventLike = { sender: { id: 1, mainFrame: frame }, senderFrame: frame };
    api = createRendererApi((channel: IpcChannel, ...rest: unknown[]) => handlers.get(channel)!(event, ...rest));
  });

  after(async () => {
    await helper?.stop();
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  });

  it('topics.list shows manual, auto and never-compiled CLI topics', async () => {
    const { topics } = await api.topics.list();
    assert.deepEqual(
      topics.map((t) => [t.name, t.mode, t.compiled.pro && t.compiled.con, t.lastCompiled !== null, t.debates]),
      [
        ['ai-regulation', 'auto', true, true, 0],
        ['fresh-topic', 'manual', false, false, 0],
        ['remote-work', 'manual', true, true, 1],
      ],
    );
  });

  it('topics.get lists each side’s pages; a missing topic is found: false', async () => {
    const result = await api.topics.get('remote-work');
    assert.equal(result.found, true);
    if (!result.found) return;
    assert.deepEqual(result.topic.sides.pro.pages, ['commute-savings.md', 'index.md', 'log.md', 'productivity-gains.md', 'talent-pool.md']);
    assert.deepEqual(result.topic.sides.con.pages, ['collaboration-loss.md', 'index.md', 'log.md', 'mentoring-gaps.md']);
    assert.deepEqual(await api.topics.get('no-such-topic'), { found: false });
  });

  it('readPage returns the untrusted markdown as data', async () => {
    const index = await api.topics.readPage('remote-work', 'pro', 'index.md');
    assert.equal(index.found, true);
    assert.match(index.found ? index.page.content : '', /^# remote-work — Pro Wiki Index/);
    const evil = await api.topics.readPage('ai-regulation', 'con', 'prompt-injection-test.md');
    assert.match(evil.found ? evil.page.content : '', /<script>/);
    assert.deepEqual(await api.topics.readPage('remote-work', 'pro', 'missing.md'), { found: false });
    await assert.rejects(api.topics.readPage('remote-work', 'pro', '../../../ai-regulation/wiki/pro/index.md'), IpcValidationError);
  });

  it('topics.create makes a topic, refuses duplicates and reserved names with the core message', async () => {
    const created = await api.topics.create('  Space Policy ', 'auto');
    assert.deepEqual(created, {
      created: true,
      topic: { name: 'Space Policy', mode: null, compiled: { pro: false, con: false }, lastCompiled: null, debates: 0, busy: false },
    });
    assert.ok(existsSync(path.join(workDir, 'topics', 'Space Policy', 'wiki', 'pro')));
    assert.deepEqual(await api.topics.create('space policy', 'manual'), {
      created: false,
      reason: 'exists',
      message: "Topic 'Space Policy' already exists.",
    });
    const reserved = await api.topics.create('com1.notes', 'manual');
    assert.equal(reserved.created, false);
    assert.match(reserved.created ? '' : reserved.message, /reserved by Windows/);
    const names = (await api.topics.list()).topics.map((t) => t.name);
    assert.deepEqual(names, ['ai-regulation', 'fresh-topic', 'remote-work', 'Space Policy']);
  });

  it('lint reports each side, offline', async () => {
    const lint = await api.topics.lint('remote-work');
    // talent-pool.md links to [[Missing Concept]], which has no page.
    assert.deepEqual(lint, {
      found: true,
      passed: false,
      pro: { passed: false, issues: 1, details: [{ message: 'Broken link in talent-pool.md: [[Missing Concept]]', page: 'talent-pool.md' }] },
      con: { passed: true, issues: 0, details: [] },
    });
    assert.deepEqual(await api.topics.lint('no-such-topic'), { found: false });
  });

  it('reported no handler failures', () => {
    assert.deepEqual(failures, []);
  });
});
