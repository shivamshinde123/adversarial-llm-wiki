import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { IPC_CHANNELS, IPC_EVENT_CHANNELS, IpcValidationError, type IpcChannel } from '../src/shared/ipc-contract.ts';
import { createRendererApi } from '../src/shared/renderer-api.ts';
import { DEFAULT_MODEL } from '../src/shared/settings-contract.ts';

const KEY = 'sk-or-v1-FAKEKEYFORTESTS_0123456789abcdefghijklmnopqrstuv';

const VIEW = {
  apiKey: { configured: true, anthropicKeyRemoved: false },
  storage: { persistent: true, warning: null },
  workspace: { path: 'C:\\ws', topicsDir: 'C:\\ws\\topics', defaultPath: 'C:\\Docs\\Adversarial Wiki' },
  model: { value: DEFAULT_MODEL, isDefault: true, defaultValue: DEFAULT_MODEL },
  firstRun: false,
  appVersion: '0.1.0',
};

function recorder(reply: unknown) {
  const calls: Array<{ channel: IpcChannel; args: unknown[] }> = [];
  const invoke = async (channel: IpcChannel, ...args: unknown[]) => {
    calls.push({ channel, args });
    return reply;
  };
  return { calls, invoke };
}

describe('window.wiki API', () => {
  it('is a minimal, deeply frozen object', () => {
    const api = createRendererApi(recorder(null).invoke);
    assert.deepEqual(Object.keys(api), ['app', 'shell', 'settings', 'topics', 'sources', 'compile', 'debates']);
    assert.deepEqual(Object.keys(api.app), ['getInfo', 'openLogs']);
    assert.deepEqual(Object.keys(api.shell), ['openExternal']);
    assert.deepEqual(Object.keys(api.settings), ['get', 'setApiKey', 'removeApiKey', 'testApiKey', 'chooseWorkspace', 'setModel']);
    assert.deepEqual(Object.keys(api.topics), ['list', 'get', 'create', 'readPage', 'lint']);
    assert.deepEqual(Object.keys(api.sources), ['add', 'choose', 'remove']);
    assert.deepEqual(Object.keys(api.compile), ['start', 'cancel', 'onEvent']);
    assert.deepEqual(Object.keys(api.debates), ['list', 'get', 'start', 'answer', 'stop', 'onEvent']);
    assert.equal(
      Object.isFrozen(api) && Object.isFrozen(api.app) && Object.isFrozen(api.shell) && Object.isFrozen(api.settings) &&
        Object.isFrozen(api.topics) && Object.isFrozen(api.sources) && Object.isFrozen(api.compile) &&
        Object.isFrozen(api.debates),
      true,
    );
  });

  it('getInfo calls only its channel and validates the reply', async () => {
    const good = recorder({
      name: 'Adversarial Wiki',
      version: '0.1.0',
      electronVersion: '45.8.2',
      platform: 'win32',
      arch: 'x64',
      packaged: false,
      ipcContractVersion: 1,
    });
    const info = await createRendererApi(good.invoke).app.getInfo();
    assert.equal(info.name, 'Adversarial Wiki');
    assert.deepEqual(good.calls, [{ channel: IPC_CHANNELS.appGetInfo, args: [] }]);

    const bad = recorder({ name: 1 });
    await assert.rejects(createRendererApi(bad.invoke).app.getInfo(), IpcValidationError);
  });

  it('openExternal refuses non-http(s) links before any IPC is sent', async () => {
    const r = recorder({ opened: true });
    const api = createRendererApi(r.invoke);
    await assert.rejects(api.shell.openExternal('javascript:alert(1)'), IpcValidationError);
    await assert.rejects(api.shell.openExternal(42 as unknown as string), IpcValidationError);
    assert.equal(r.calls.length, 0);
    assert.deepEqual(await api.shell.openExternal('https://example.com/x'), { opened: true });
    assert.deepEqual(r.calls, [{ channel: IPC_CHANNELS.shellOpenExternal, args: ['https://example.com/x'] }]);
  });
});

describe('window.wiki.settings', () => {
  it('drops any field the contract does not know, so a key can never reach the page', async () => {
    const leaky = recorder({ ...VIEW, apiKey: { configured: true, anthropicKeyRemoved: false, key: KEY }, apiKeyValue: KEY });
    const view = await createRendererApi(leaky.invoke).settings.get();
    assert.equal(JSON.stringify(view).includes(KEY), false);
    assert.deepEqual(Object.keys(view.apiKey), ['configured', 'anthropicKeyRemoved']);
    assert.deepEqual(Object.keys(view).sort(), ['apiKey', 'appVersion', 'firstRun', 'model', 'storage', 'workspace']);
    assert.equal(Object.isFrozen(view) && Object.isFrozen(view.apiKey), true);
  });

  it('rejects a malformed settings reply', async () => {
    for (const reply of [null, {}, { ...VIEW, apiKey: { configured: 'yes' } }, { ...VIEW, firstRun: 1 }]) {
      await assert.rejects(createRendererApi(recorder(reply).invoke).settings.get(), IpcValidationError);
    }
  });

  it('setApiKey trims the key, checks it, and sends it only on its own channel', async () => {
    const r = recorder(VIEW);
    const api = createRendererApi(r.invoke);
    for (const bad of ['', 'short', `${KEY} x`, 7 as unknown as string]) {
      await assert.rejects(api.settings.setApiKey(bad), (error: Error) => {
        assert.ok(error instanceof IpcValidationError);
        assert.equal(error.message.includes(KEY), false);
        return true;
      });
    }
    assert.equal(r.calls.length, 0);
    await api.settings.setApiKey(`  ${KEY}\n`);
    assert.deepEqual(r.calls, [{ channel: IPC_CHANNELS.settingsSetApiKey, args: [KEY] }]);
  });

  it('the other settings calls use their channels and validate replies', async () => {
    const r = recorder(VIEW);
    const api = createRendererApi(r.invoke);
    await api.settings.removeApiKey();
    await api.settings.setModel('  anthropic/claude-sonnet-4.6 ');
    await api.settings.setModel('');
    await api.settings.setModel(null);
    await assert.rejects(api.settings.setModel('bad model'), IpcValidationError);
    await assert.rejects(api.settings.chooseWorkspace('C:\\x' as never), IpcValidationError);
    assert.deepEqual(r.calls, [
      { channel: IPC_CHANNELS.settingsRemoveApiKey, args: [] },
      { channel: IPC_CHANNELS.settingsSetModel, args: ['anthropic/claude-sonnet-4.6'] },
      { channel: IPC_CHANNELS.settingsSetModel, args: [null] },
      { channel: IPC_CHANNELS.settingsSetModel, args: [null] },
    ]);

    const ws = recorder({ changed: true, settings: VIEW });
    assert.equal((await createRendererApi(ws.invoke).settings.chooseWorkspace('browse')).changed, true);
    assert.deepEqual(ws.calls, [{ channel: IPC_CHANNELS.settingsChooseWorkspace, args: ['browse'] }]);

    const test = recorder({ outcome: 'invalid', message: 'OpenRouter rejected this key.' });
    assert.equal((await createRendererApi(test.invoke).settings.testApiKey()).outcome, 'invalid');
    await assert.rejects(createRendererApi(recorder({ outcome: 'hacked', message: '' }).invoke).settings.testApiKey(), IpcValidationError);

    const logs = recorder({ opened: true });
    assert.deepEqual(await createRendererApi(logs.invoke).app.openLogs(), { opened: true });
    assert.deepEqual(logs.calls, [{ channel: IPC_CHANNELS.appOpenLogs, args: [] }]);
  });
});

describe('window.wiki.topics', () => {
  const SUMMARY = {
    name: 'remote-work',
    mode: 'auto',
    compiled: { pro: true, con: false },
    lastCompiled: '2026-04-08T12:00:00Z',
    debates: 2,
    busy: false,
  };

  it('uses one channel per call and checks every argument before sending', async () => {
    const { calls, invoke } = recorder({ found: false });
    const api = createRendererApi(invoke);
    await api.topics.get(' remote-work ');
    await api.topics.readPage('remote-work', 'con', 'remote-pay.md');
    await api.topics.lint('remote-work');
    assert.deepEqual(calls, [
      { channel: IPC_CHANNELS.topicsGet, args: ['remote-work'] },
      { channel: IPC_CHANNELS.topicsReadPage, args: ['remote-work', 'con', 'remote-pay.md'] },
      { channel: IPC_CHANNELS.topicsLint, args: ['remote-work'] },
    ]);
    for (const attempt of [
      () => api.topics.get('../escape'),
      () => api.topics.readPage('remote-work', 'pro', '../../etc/passwd.md'),
      () => api.topics.readPage('remote-work', 'pro', 'file:///C:/x.md'),
      () => api.topics.readPage('remote-work', 'middle' as never, 'index.md'),
      () => api.topics.create('ok', 'both' as never),
      () => api.topics.create(42 as never, 'manual'),
    ]) {
      await assert.rejects(attempt(), IpcValidationError);
    }
    assert.equal(calls.length, 3, 'nothing else was sent');
  });

  it('keeps only the fields the library shows', async () => {
    const extra = { ...SUMMARY, path: 'C:\\Users\\owner\\topics\\remote-work', api_key: KEY };
    const list = await createRendererApi(recorder({ topics: [extra], topics_dir: 'C:\\x' }).invoke).topics.list();
    assert.deepEqual(list, { topics: [SUMMARY] });
    assert.equal(JSON.stringify(list).includes('Users'), false);
  });

  it('rejects malformed replies', async () => {
    const bad = [
      { topics: [{ ...SUMMARY, name: '../escape' }] },
      { topics: [{ ...SUMMARY, mode: 'semi' }] },
      { topics: [{ ...SUMMARY, lastCompiled: 'yesterday' }] },
      { topics: 'all' },
    ];
    for (const reply of bad) {
      await assert.rejects(createRendererApi(recorder(reply).invoke).topics.list(), IpcValidationError);
    }
    const page = { found: true, page: { side: 'pro', name: '../x.md', content: '', modified: '2026-04-08T12:00:00Z' } };
    await assert.rejects(createRendererApi(recorder(page).invoke).topics.readPage('t', 'pro', 'index.md'), IpcValidationError);
  });

  it('passes a create failure through with its message', async () => {
    const reply = { created: false, reason: 'invalid_name', message: 'topic must not be empty' };
    const result = await createRendererApi(recorder(reply).invoke).topics.create('', 'manual');
    assert.deepEqual(result, reply);
  });
});

describe('window.wiki.sources and window.wiki.compile', () => {
  const fakeFile = (name: string) => ({ name }) as unknown as File;

  it('sends only the paths the preload resolved, and refuses files with none', async () => {
    const rec = recorder({ found: true, added: [{ filename: 'a.md', size: 3 }], rejected: [{ name: 'dir', reason: 'directory' }] });
    const paths: Record<string, string> = { 'a.md': 'C:\\Users\\owner\\a.md', dir: 'C:\\Users\\owner\\dir' };
    const api = createRendererApi(rec.invoke, { pathForFile: (file) => paths[file.name] ?? '' });
    const result = await api.sources.add('remote-work', 'pro', [fakeFile('a.md'), fakeFile('made-by-script.md'), fakeFile('dir')]);
    assert.deepEqual(rec.calls, [
      { channel: IPC_CHANNELS.sourcesAdd, args: ['remote-work', 'pro', ['C:\\Users\\owner\\a.md', 'C:\\Users\\owner\\dir']] },
    ]);
    assert.deepEqual(result, {
      found: true,
      added: [{ filename: 'a.md', size: 3 }],
      rejected: [{ name: 'made-by-script.md', reason: 'not_a_file' }, { name: 'dir', reason: 'directory' }],
    });
  });

  it('sends nothing when no file has a path, or when too many are dropped', async () => {
    const rec = recorder(null);
    const api = createRendererApi(rec.invoke, {
      pathForFile: () => {
        throw new TypeError('not a File');
      },
    });
    const none = await api.sources.add('remote-work', 'pro', [fakeFile('x.md')]);
    assert.deepEqual(none, { found: true, added: [], rejected: [{ name: 'x.md', reason: 'not_a_file' }] });
    const many = await api.sources.add('remote-work', 'pro', Array.from({ length: 101 }, (_, i) => fakeFile(`${i}.md`)));
    assert.equal(many.found && many.rejected[0]?.reason, 'too_many');
    await assert.rejects(api.sources.add('remote-work', 'pro', []), IpcValidationError);
    await assert.rejects(api.sources.add('../x', 'pro', [fakeFile('a.md')]), IpcValidationError);
    assert.deepEqual(rec.calls, []);
  });

  it('remove, choose, start and cancel check their arguments and use one channel each', async () => {
    const rec = recorder({ found: true, removed: true });
    const api = createRendererApi(rec.invoke);
    await api.sources.remove('remote-work', 'con', 'links.url');
    await assert.rejects(api.sources.remove('remote-work', 'con', '../links.url'), IpcValidationError);
    await assert.rejects(api.compile.start('remote-work', { mode: 'manual', proStance: 'x', conStance: null }), IpcValidationError);
    assert.deepEqual(rec.calls, [{ channel: IPC_CHANNELS.sourcesRemove, args: ['remote-work', 'con', 'links.url'] }]);

    const start = recorder({ ok: false, reason: 'missing_key', message: 'No API key is set.', replaced: [], sides: null });
    const result = await createRendererApi(start.invoke).compile.start('remote-work', { mode: 'auto', proStance: ' a ', conStance: null });
    assert.deepEqual(start.calls, [{ channel: IPC_CHANNELS.compileStart, args: ['remote-work', { mode: 'auto', proStance: 'a', conStance: null }] }]);
    assert.equal(result.ok, false);

    const cancel = recorder({ cancelling: true });
    assert.deepEqual(await createRendererApi(cancel.invoke).compile.cancel('remote-work'), { cancelling: true });
    assert.deepEqual(cancel.calls, [{ channel: IPC_CHANNELS.compileCancel, args: ['remote-work'] }]);
  });

  it('onEvent passes on checked events only, and unsubscribes', () => {
    const handlers: Array<(payload: unknown) => void> = [];
    let unsubscribed = 0;
    const api = createRendererApi(recorder(null).invoke, {
      subscribe: (channel, handler) => {
        assert.equal(channel, IPC_EVENT_CHANNELS.compileEvent);
        handlers.push(handler);
        return () => void (unsubscribed += 1);
      },
    });
    const seen: unknown[] = [];
    const stop = api.compile.onEvent((event) => seen.push(event));
    handlers[0]!({ topic: 't', kind: 'stage', side: 'pro', name: 'compile', message: 'Compiling wiki from 1 source(s)...' });
    handlers[0]!({ topic: 't', kind: 'eval', side: null });
    handlers[0]!('not an object');
    assert.equal(seen.length, 1);
    stop();
    stop();
    handlers[0]!({ topic: 't', kind: 'log', message: 'late' });
    assert.equal(seen.length, 1);
    assert.equal(unsubscribed, 1);
    assert.throws(() => api.compile.onEvent('nope' as never), IpcValidationError);
  });

  it('debates: each method checks its arguments and reply and uses one channel', async () => {
    const debate = {
      debateId: 'q', topic: 'remote-work', question: 'Q?', status: 'open', created: '2026-04-08T12:00:00Z',
      updated: '2026-04-08T12:00:00Z', maxRounds: 10, roundsRemaining: 10, nextRound: 2, proArgument: 'p',
      conArgument: 'c', assumptions: 'a', latestQuestions: 'a', rounds: [], proArticles: [], conArticles: [],
    };
    const start = recorder({ ok: true, debate });
    const api = createRendererApi(start.invoke);
    const result = await api.debates.start(' remote-work', '  Q?  ');
    assert.equal(result.ok && result.debate.debateId, 'q');
    await assert.rejects(api.debates.start('remote-work', '  '), IpcValidationError);
    await assert.rejects(api.debates.answer('remote-work', 'q', 'Stop'), IpcValidationError);
    await assert.rejects(api.debates.answer('remote-work', '../q', 'yes'), IpcValidationError);
    await api.debates.answer('remote-work', 'q', ' yes ');
    assert.deepEqual(start.calls, [
      { channel: IPC_CHANNELS.debatesStart, args: ['remote-work', 'Q?'] },
      { channel: IPC_CHANNELS.debatesAnswer, args: ['remote-work', 'q', 'yes'] },
    ]);

    // A reply that does not match the contract never reaches the page.
    const bad = recorder({ ok: true, debate: { ...debate, status: 'won' } });
    await assert.rejects(createRendererApi(bad.invoke).debates.start('remote-work', 'Q?'), IpcValidationError);
    const leaky = recorder({ ok: false, reason: 'error\u0000', message: 'x' });
    await assert.rejects(createRendererApi(leaky.invoke).debates.start('remote-work', 'Q?'), IpcValidationError);

    const list = recorder({ found: true, debates: [{ debateId: 'q', question: null, status: null, rounds: null, roundsRemaining: 0, created: null, updated: null, resumable: false }] });
    assert.equal((await createRendererApi(list.invoke).debates.list('remote-work')).found, true);
    assert.deepEqual(list.calls, [{ channel: IPC_CHANNELS.debatesList, args: ['remote-work'] }]);

    const get = recorder({ found: true, debateId: 'q', resumable: true, debate, output: '# Question' });
    await createRendererApi(get.invoke).debates.get('remote-work', 'q');
    assert.deepEqual(get.calls, [{ channel: IPC_CHANNELS.debatesGet, args: ['remote-work', 'q'] }]);
    const mismatch = recorder({ found: true, debateId: 'other', resumable: true, debate, output: '' });
    await assert.rejects(createRendererApi(mismatch.invoke).debates.get('remote-work', 'other'), IpcValidationError);

    const stop = recorder({ stopping: true });
    assert.deepEqual(await createRendererApi(stop.invoke).debates.stop('remote-work'), { stopping: true });
    assert.deepEqual(stop.calls, [{ channel: IPC_CHANNELS.debatesStop, args: ['remote-work'] }]);
  });

  it('debates.onEvent listens on its own channel and drops malformed events', () => {
    const handlers = new Map<string, (payload: unknown) => void>();
    const api = createRendererApi(recorder(null).invoke, {
      subscribe: (channel, handler) => {
        handlers.set(channel, handler);
        return () => {};
      },
    });
    const seen: unknown[] = [];
    api.debates.onEvent((event) => seen.push(event));
    const handler = handlers.get(IPC_EVENT_CHANNELS.debateEvent)!;
    assert.ok(handler);
    handler({ topic: 't', kind: 'stage', name: 'argue_pro', message: '[Call 1/3] Pro side arguing...' });
    handler({ topic: 't', kind: 'log', name: 'x', message: 'Debate saved to: C:\\Users\\owner' });
    handler({ topic: 't', kind: 'stage', name: '<img src=x>' });
    handler({ topic: '../t', kind: 'progress', name: 'debate', current: 1, total: 3 });
    assert.deepEqual(seen, [{ topic: 't', kind: 'stage', name: 'argue_pro', message: '[Call 1/3] Pro side arguing...', current: null, total: null }]);
  });
});
