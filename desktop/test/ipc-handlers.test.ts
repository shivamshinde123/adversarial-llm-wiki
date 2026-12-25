import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { IPC_CHANNELS, type AppInfo, type IpcChannel } from '../src/shared/ipc-contract.ts';
import { DEFAULT_MODEL, type SettingsView } from '../src/shared/settings-contract.ts';
import {
  IPC_FAILED_MESSAGE,
  IPC_REJECTED_MESSAGE,
  IpcFailedError,
  IpcRejectedError,
  createIpcHandlers,
  registerIpcHandlers,
  type InvokeEventLike,
  type SettingsHandlers,
} from '../src/main/ipc.ts';
import type { TopicsHandlers } from '../src/main/topics-service.ts';
import type { CompileHandlers } from '../src/main/compile-service.ts';
import type { DebateHandlers } from '../src/main/debate-service.ts';
import type { TopicSummary } from '../src/shared/topics-contract.ts';

const TRUSTED_ID = 7;
const APP_INFO: AppInfo = {
  name: 'Adversarial Wiki',
  version: '0.1.0',
  electronVersion: '45.8.2',
  platform: 'win32',
  arch: 'x64',
  packaged: true,
  ipcContractVersion: 2,
};

const KEY = 'sk-or-v1-FAKEKEYFORTESTS_0123456789abcdefghijklmnopqrstuv';

const VIEW: SettingsView = {
  apiKey: { configured: false, anthropicKeyRemoved: false },
  storage: { persistent: true, warning: null },
  workspace: { path: null, topicsDir: null, defaultPath: 'C:\\Users\\owner\\Documents\\Adversarial Wiki' },
  model: { value: DEFAULT_MODEL, isDefault: true, defaultValue: DEFAULT_MODEL },
  firstRun: true,
  appVersion: '0.1.0',
};

/** Records every call; `fail` makes every method throw an error full of detail. */
function fakeSettings(calls: Array<[string, unknown]>, fail = false): SettingsHandlers {
  const detail = () =>
    Object.assign(new Error(`EPERM: operation not permitted, open 'C:\\Users\\owner\\AppData\\api-key.bin' (DPAPI) ${KEY}`), {
      code: 'EPERM',
    });
  const run = async <T>(name: string, arg: unknown, value: T): Promise<T> => {
    calls.push([name, arg]);
    if (fail) throw detail();
    return value;
  };
  return {
    view: () => run('view', undefined, VIEW),
    setApiKey: (key) => run('setApiKey', key, { ...VIEW, apiKey: { configured: true, anthropicKeyRemoved: false } }),
    removeApiKey: () => run('removeApiKey', undefined, VIEW),
    testApiKey: () => run('testApiKey', undefined, { outcome: 'valid' as const, message: 'ok' }),
    chooseWorkspace: (choice) => run('chooseWorkspace', choice, { changed: true, settings: VIEW }),
    setModel: (model) => run('setModel', model, VIEW),
  };
}

const SUMMARY: TopicSummary = {
  name: 'remote-work',
  mode: 'manual',
  compiled: { pro: true, con: true },
  lastCompiled: '2026-04-08T12:00:00Z',
  debates: 0,
  busy: false,
};

/** Records every call; `fail` makes every method throw an error full of detail. */
function fakeTopics(calls: Array<[string, unknown]>, fail = false): TopicsHandlers {
  const run = async <T>(name: string, arg: unknown, value: T): Promise<T> => {
    calls.push([name, arg]);
    if (fail) throw new Error("ENOENT: no such file, open 'C:\\Users\\owner\\topics\\remote-work\\wiki\\pro\\index.md'");
    return value;
  };
  return {
    list: () => run('list', undefined, { topics: [SUMMARY] }),
    get: (topic) => run('get', topic, { found: false as const }),
    create: (name, mode) => run('create', [name, mode], { created: true as const, topic: SUMMARY }),
    readPage: (topic, side, page) => run('readPage', [topic, side, page], { found: false as const }),
    lint: (topic) => run('lint', topic, { found: false as const }),
  };
}

/** Records every call; `fail` makes every method throw an error full of detail. */
function fakeCompile(calls: Array<[string, unknown]>, fail = false): CompileHandlers {
  const run = async <T>(name: string, arg: unknown, value: T): Promise<T> => {
    calls.push([name, arg]);
    if (fail) throw new Error("EACCES: permission denied, open 'C:\\Users\\owner\\Desktop\\notes.md'");
    return value;
  };
  const none = { found: true as const, added: [], rejected: [] };
  return {
    addSources: (topic, side, paths) => run('addSources', [topic, side, paths], none),
    chooseSources: (topic, side) => run('chooseSources', [topic, side], none),
    removeSource: (topic, side, filename) => run('removeSource', [topic, side, filename], { found: true as const, removed: true as const }),
    start: (topic, request) => run('start', [topic, request], { ok: true as const, sides: { pro: 'compiled' as const, con: 'compiled' as const } }),
    cancel: (topic) => run('cancel', topic, { cancelling: true }),
  };
}

const DEBATE = {
  debateId: 'should-we-go-remote',
  topic: 'remote-work',
  question: 'Should we go remote?',
  status: 'open' as const,
  created: '2026-04-08T12:00:00Z',
  updated: '2026-04-08T12:00:00Z',
  maxRounds: 10,
  roundsRemaining: 10,
  nextRound: 2,
  proArgument: 'p',
  conArgument: 'c',
  assumptions: 'a',
  latestQuestions: 'q',
  rounds: [],
  proArticles: [],
  conArticles: [],
};

/** Records every call; `fail` makes every method throw an error full of detail. */
function fakeDebates(calls: Array<[string, unknown]>, fail = false): DebateHandlers {
  const run = async <T>(name: string, arg: unknown, value: T): Promise<T> => {
    calls.push([name, arg]);
    if (fail) throw new Error("EPERM: operation not permitted, open 'C:\\Users\\owner\\topics\\remote-work\\debates\\x\\state.json'");
    return value;
  };
  return {
    list: (topic) => run('list', topic, { found: true as const, debates: [] }),
    get: (topic, id) => run('get', [topic, id], { found: false as const, reason: 'debate_not_found' as const, message: 'gone' }),
    start: (topic, question) => run('start', [topic, question], { ok: true as const, debate: DEBATE }),
    answer: (topic, id, answer) => run('answer', [topic, id, answer], { ok: true as const, debate: DEBATE }),
    stop: (topic) => run('stop', topic, { stopping: false }),
  };
}

interface FrameSpec {
  readonly url: string;
  readonly origin: string;
}

function event(options: { id?: number; frame?: FrameSpec | null; subFrame?: boolean } = {}): InvokeEventLike {
  const frame = options.frame === undefined ? { url: 'app://wiki/index.html', origin: 'app://wiki' } : options.frame;
  const mainFrame = options.subFrame === true ? { url: 'app://wiki/index.html', origin: 'app://wiki' } : frame;
  return { sender: { id: options.id ?? TRUSTED_ID, mainFrame }, senderFrame: frame };
}

function setup(options: { fail?: boolean } = {}) {
  const rejected: Array<{ channel: IpcChannel; reason: string }> = [];
  const failed: Array<{ channel: IpcChannel; error: unknown }> = [];
  const opened: string[] = [];
  const settingsCalls: Array<[string, unknown]> = [];
  const topicsCalls: Array<[string, unknown]> = [];
  const compileCalls: Array<[string, unknown]> = [];
  const debateCalls: Array<[string, unknown]> = [];
  let logsOpened = 0;
  const handlers = createIpcHandlers({
    getAppInfo: () => APP_INFO,
    openExternal: async (url) => {
      opened.push(url);
      return true;
    },
    openLogs: async () => {
      logsOpened += 1;
      if (options.fail) throw new Error('ENOENT: C:\\Users\\owner\\AppData\\Roaming\\logs');
      return true;
    },
    settings: fakeSettings(settingsCalls, options.fail),
    topics: fakeTopics(topicsCalls, options.fail),
    compile: fakeCompile(compileCalls, options.fail),
    debates: fakeDebates(debateCalls, options.fail),
    trustedWebContentsIds: new Set([TRUSTED_ID]),
    onRejected: (channel, reason) => rejected.push({ channel, reason }),
    onFailed: (channel, error) => failed.push({ channel, error }),
  });
  const call = (channel: IpcChannel, e: InvokeEventLike, ...args: unknown[]) => handlers.get(channel)!(e, ...args);
  return { handlers, call, rejected, failed, opened, settingsCalls, topicsCalls, compileCalls, debateCalls, logsOpened: () => logsOpened };
}

const isRejection = (error: unknown) =>
  error instanceof IpcRejectedError && error.message === IPC_REJECTED_MESSAGE;

describe('IPC sender origin checks', () => {
  it('registers a handler for every declared channel and nothing else', () => {
    const { handlers } = setup();
    assert.deepEqual([...handlers.keys()].sort(), Object.values(IPC_CHANNELS).sort());
    const registered: string[] = [];
    registerIpcHandlers({ handle: (channel: string) => void registered.push(channel) } as never, handlers);
    assert.deepEqual(registered.sort(), Object.values(IPC_CHANNELS).sort());
  });

  it('answers the bundled renderer in a trusted window', async () => {
    const { call } = setup();
    assert.deepEqual(await call(IPC_CHANNELS.appGetInfo, event()), APP_INFO);
  });

  const untrusted: Array<[string, InvokeEventLike]> = [
    ['remote https origin', event({ frame: { url: 'https://evil.example/index.html', origin: 'https://evil.example' } })],
    ['file:// page', event({ frame: { url: 'file:///C:/Users/x/index.html', origin: 'file://' } })],
    ['look-alike app host', event({ frame: { url: 'app://wiki.evil/index.html', origin: 'app://wiki.evil' } })],
    ['app URL with a port', event({ frame: { url: 'app://wiki:8080/index.html', origin: 'app://wiki:8080' } })],
    ['data: URL with opaque origin', event({ frame: { url: 'data:text/html,hi', origin: 'null' } })],
    ['mismatched origin and URL', event({ frame: { url: 'app://wiki/index.html', origin: 'https://evil.example' } })],
    ['about:blank', event({ frame: { url: 'about:blank', origin: 'null' } })],
    ['sub-frame of a trusted window', event({ subFrame: true })],
    ['window the shell did not create', event({ id: 99 })],
    ['destroyed or missing frame', event({ frame: null })],
  ];

  for (const [name, e] of untrusted) {
    it(`rejects IPC from an unexpected origin: ${name}`, async () => {
      const { call, rejected, opened, settingsCalls, topicsCalls, logsOpened } = setup();
      for (const channel of Object.values(IPC_CHANNELS)) {
        await assert.rejects(call(channel, e, 'https://example.com/'), isRejection);
      }
      assert.equal(opened.length, 0);
      assert.deepEqual(settingsCalls, []);
      assert.deepEqual(topicsCalls, []);
      assert.equal(logsOpened(), 0);
      assert.deepEqual(
        rejected.map((r) => r.reason),
        Object.values(IPC_CHANNELS).map(() => 'untrusted sender'),
      );
    });
  }
});

describe('IPC parameter validation', () => {
  it('app:get-info takes no arguments', async () => {
    const { call, rejected } = setup();
    await assert.rejects(call(IPC_CHANNELS.appGetInfo, event(), 'extra'), isRejection);
    assert.equal(rejected[0]?.reason, 'Expected no arguments');
  });

  it('shell:open-external opens only validated http(s) URLs', async () => {
    const { call, opened, rejected } = setup();
    assert.deepEqual(await call(IPC_CHANNELS.shellOpenExternal, event(), 'https://example.com/page'), { opened: true });
    for (const bad of [[], ['javascript:alert(1)'], ['file:///C:/x.exe'], [123], ['https://a.example', 'b']]) {
      await assert.rejects(call(IPC_CHANNELS.shellOpenExternal, event(), ...bad), isRejection);
    }
    assert.deepEqual(opened, ['https://example.com/page']);
    assert.equal(rejected.length, 5);
  });

  it('does not leak internal error details for validation failures', async () => {
    const { call } = setup();
    await assert.rejects(call(IPC_CHANNELS.shellOpenExternal, event(), 'file:///secret'), (error: Error) => {
      assert.equal(error.message, IPC_REJECTED_MESSAGE);
      assert.equal(error.message.includes('secret'), false);
      return true;
    });
  });
});

describe('settings IPC', () => {
  it('passes validated arguments through', async () => {
    const { call, settingsCalls } = setup();
    await call(IPC_CHANNELS.settingsGet, event());
    await call(IPC_CHANNELS.settingsSetApiKey, event(), `  ${KEY}\n`);
    await call(IPC_CHANNELS.settingsRemoveApiKey, event());
    await call(IPC_CHANNELS.settingsTestApiKey, event());
    await call(IPC_CHANNELS.settingsChooseWorkspace, event(), 'default');
    await call(IPC_CHANNELS.settingsChooseWorkspace, event(), 'browse');
    await call(IPC_CHANNELS.settingsSetModel, event(), 'anthropic/claude-sonnet-4.6');
    await call(IPC_CHANNELS.settingsSetModel, event(), null);
    await call(IPC_CHANNELS.settingsSetModel, event(), '  ');
    assert.deepEqual(settingsCalls, [
      ['view', undefined],
      ['setApiKey', KEY],
      ['removeApiKey', undefined],
      ['testApiKey', undefined],
      ['chooseWorkspace', 'default'],
      ['chooseWorkspace', 'browse'],
      ['setModel', 'anthropic/claude-sonnet-4.6'],
      ['setModel', null],
      ['setModel', null],
    ]);
  });

  it('refuses malformed arguments without echoing them', async () => {
    const { call, rejected, settingsCalls } = setup();
    const bad: Array<[IpcChannel, unknown[]]> = [
      [IPC_CHANNELS.settingsGet, ['extra']],
      [IPC_CHANNELS.settingsSetApiKey, []],
      [IPC_CHANNELS.settingsSetApiKey, [`${KEY} with spaces`]],
      [IPC_CHANNELS.settingsSetApiKey, ['short']],
      [IPC_CHANNELS.settingsSetApiKey, [{ key: KEY }]],
      [IPC_CHANNELS.settingsSetApiKey, [KEY, KEY]],
      [IPC_CHANNELS.settingsRemoveApiKey, [KEY]],
      [IPC_CHANNELS.settingsTestApiKey, [KEY]],
      [IPC_CHANNELS.settingsChooseWorkspace, ['C:\\Windows']],
      [IPC_CHANNELS.settingsChooseWorkspace, []],
      [IPC_CHANNELS.settingsSetModel, ['model with spaces']],
      [IPC_CHANNELS.settingsSetModel, [42]],
      [IPC_CHANNELS.settingsSetModel, []],
      [IPC_CHANNELS.appOpenLogs, ['C:\\Windows']],
    ];
    for (const [channel, args] of bad) {
      await assert.rejects(call(channel, event(), ...args), isRejection, `${channel} ${JSON.stringify(args)}`);
    }
    assert.deepEqual(settingsCalls, []);
    assert.equal(rejected.length, bad.length);
    assert.equal(rejected.some((r) => r.reason.includes(KEY)), false, 'rejection reasons never hold the key');
  });

  it('a failing handler gives the renderer one generic error and keeps the detail in main', async () => {
    const { call, failed, rejected } = setup({ fail: true });
    const calls: Array<[IpcChannel, unknown[]]> = [
      [IPC_CHANNELS.settingsGet, []],
      [IPC_CHANNELS.settingsSetApiKey, [KEY]],
      [IPC_CHANNELS.settingsRemoveApiKey, []],
      [IPC_CHANNELS.settingsTestApiKey, []],
      [IPC_CHANNELS.settingsChooseWorkspace, ['browse']],
      [IPC_CHANNELS.settingsSetModel, ['test/model-x']],
      [IPC_CHANNELS.appOpenLogs, []],
      [IPC_CHANNELS.topicsList, []],
      [IPC_CHANNELS.topicsGet, ['remote-work']],
      [IPC_CHANNELS.topicsCreate, ['remote-work', 'auto']],
      [IPC_CHANNELS.topicsReadPage, ['remote-work', 'pro', 'index.md']],
      [IPC_CHANNELS.topicsLint, ['remote-work']],
      [IPC_CHANNELS.sourcesAdd, ['remote-work', 'pro', ['C:\\Users\\owner\\notes.md']]],
      [IPC_CHANNELS.sourcesChoose, ['remote-work', 'con']],
      [IPC_CHANNELS.sourcesRemove, ['remote-work', 'con', 'notes.md']],
      [IPC_CHANNELS.compileStart, ['remote-work', { mode: 'manual', proStance: null, conStance: null }]],
      [IPC_CHANNELS.compileCancel, ['remote-work']],
      [IPC_CHANNELS.debatesList, ['remote-work']],
      [IPC_CHANNELS.debatesGet, ['remote-work', 'should-we-go-remote']],
      [IPC_CHANNELS.debatesStart, ['remote-work', 'Should we go remote?']],
      [IPC_CHANNELS.debatesAnswer, ['remote-work', 'should-we-go-remote', 'Yes.']],
      [IPC_CHANNELS.debatesStop, ['remote-work']],
    ];
    for (const [channel, args] of calls) {
      await assert.rejects(call(channel, event(), ...args), (error: Error) => {
        assert.ok(error instanceof IpcFailedError);
        assert.equal(error.message, IPC_FAILED_MESSAGE);
        assert.deepEqual(Object.keys(error), ['name'], 'no extra fields such as code or path');
        for (const leak of ['Users', 'AppData', 'DPAPI', 'EPERM', 'ENOENT', KEY, 'at ']) {
          assert.equal(error.message.includes(leak), false, leak);
        }
        return true;
      });
    }
    assert.equal(rejected.length, 0);
    assert.deepEqual(
      failed.map((f) => f.channel),
      calls.map(([channel]) => channel),
    );
    assert.ok(failed.every((f) => f.error instanceof Error && f.error.message.length > 0), 'main keeps the detail');
  });

  it('a throwing failure logger does not change the generic error', async () => {
    const handlers = createIpcHandlers({
      getAppInfo: () => APP_INFO,
      openExternal: async () => true,
      openLogs: async () => {
        throw new Error('detail');
      },
      settings: fakeSettings([], true),
      topics: fakeTopics([], true),
      compile: fakeCompile([], true),
      debates: fakeDebates([], true),
      trustedWebContentsIds: new Set([TRUSTED_ID]),
      onFailed: () => {
        throw new Error('logger broke');
      },
    });
    await assert.rejects(handlers.get(IPC_CHANNELS.appOpenLogs)!(event()), IpcFailedError);
  });

  it('app:open-logs reports whether the folder opened', async () => {
    const { call, logsOpened } = setup();
    assert.deepEqual(await call(IPC_CHANNELS.appOpenLogs, event()), { opened: true });
    assert.equal(logsOpened(), 1);
  });
});

describe('topic library IPC', () => {
  it('passes checked arguments to the topics service', async () => {
    const { call, topicsCalls, rejected } = setup();
    assert.deepEqual(await call(IPC_CHANNELS.topicsList, event()), { topics: [SUMMARY] });
    await call(IPC_CHANNELS.topicsGet, event(), '  remote-work ');
    await call(IPC_CHANNELS.topicsCreate, event(), 'CON', 'manual');
    await call(IPC_CHANNELS.topicsReadPage, event(), 'remote-work', 'con', 'remote-pay.md');
    await call(IPC_CHANNELS.topicsLint, event(), 'remote-work');
    assert.deepEqual(topicsCalls, [
      ['list', undefined],
      ['get', 'remote-work'],
      // A rule-breaking name reaches the service, which answers with the core's message.
      ['create', ['CON', 'manual']],
      ['readPage', ['remote-work', 'con', 'remote-pay.md']],
      ['lint', 'remote-work'],
    ]);
    assert.equal(rejected.length, 0);
  });

  it('refuses unsafe topic names, pages, sides and modes before the service sees them', async () => {
    const { call, rejected, topicsCalls } = setup();
    const bad: Array<[IpcChannel, unknown[]]> = [
      [IPC_CHANNELS.topicsList, ['extra']],
      [IPC_CHANNELS.topicsGet, []],
      [IPC_CHANNELS.topicsGet, ['../escape']],
      [IPC_CHANNELS.topicsGet, ['CON']],
      [IPC_CHANNELS.topicsGet, [42]],
      [IPC_CHANNELS.topicsGet, ['a', 'b']],
      [IPC_CHANNELS.topicsCreate, ['ok']],
      [IPC_CHANNELS.topicsCreate, ['ok', 'semi-auto']],
      [IPC_CHANNELS.topicsCreate, [{ name: 'ok' }, 'manual']],
      [IPC_CHANNELS.topicsCreate, ['x'.repeat(5000), 'manual']],
      [IPC_CHANNELS.topicsReadPage, ['remote-work', 'pro', '../../secret.md']],
      [IPC_CHANNELS.topicsReadPage, ['remote-work', 'pro', 'C:\\Windows\\win.ini']],
      [IPC_CHANNELS.topicsReadPage, ['remote-work', 'pro', 'notes.txt']],
      [IPC_CHANNELS.topicsReadPage, ['remote-work', 'pro', '.hidden.md']],
      [IPC_CHANNELS.topicsReadPage, ['remote-work', 'pro', 'nul.md']],
      [IPC_CHANNELS.topicsReadPage, ['remote-work', 'both', 'index.md']],
      [IPC_CHANNELS.topicsReadPage, ['../x', 'pro', 'index.md']],
      [IPC_CHANNELS.topicsReadPage, ['remote-work', 'pro']],
      [IPC_CHANNELS.topicsLint, ['a/b']],
    ];
    for (const [channel, args] of bad) {
      await assert.rejects(call(channel, event(), ...args), isRejection, `${channel} ${JSON.stringify(args).slice(0, 80)}`);
    }
    assert.deepEqual(topicsCalls, []);
    assert.equal(rejected.length, bad.length);
  });
});

describe('sources and compile IPC', () => {
  it('passes checked arguments to the compile service', async () => {
    const { call, compileCalls, rejected } = setup();
    await call(IPC_CHANNELS.sourcesAdd, event(), ' remote-work', 'pro', ['C:\\Users\\owner\\a.md', '/home/owner/b.txt']);
    await call(IPC_CHANNELS.sourcesChoose, event(), 'remote-work', 'con');
    await call(IPC_CHANNELS.sourcesRemove, event(), 'remote-work', 'con', 'links.URL');
    await call(IPC_CHANNELS.compileStart, event(), 'remote-work', { mode: 'auto', proStance: '  it helps ', conStance: '' });
    await call(IPC_CHANNELS.compileStart, event(), 'remote-work', { mode: 'manual' });
    await call(IPC_CHANNELS.compileCancel, event(), 'remote-work');
    assert.deepEqual(compileCalls, [
      ['addSources', ['remote-work', 'pro', ['C:\\Users\\owner\\a.md', '/home/owner/b.txt']]],
      ['chooseSources', ['remote-work', 'con']],
      ['removeSource', ['remote-work', 'con', 'links.URL']],
      ['start', ['remote-work', { mode: 'auto', proStance: 'it helps', conStance: null }]],
      ['start', ['remote-work', { mode: 'manual', proStance: null, conStance: null }]],
      ['cancel', 'remote-work'],
    ]);
    assert.equal(rejected.length, 0);
  });

  it('refuses malformed source and compile requests before the service sees them', async () => {
    const { call, rejected, compileCalls } = setup();
    const bad: Array<[IpcChannel, unknown[]]> = [
      [IPC_CHANNELS.sourcesAdd, ['remote-work', 'pro']],
      [IPC_CHANNELS.sourcesAdd, ['remote-work', 'pro', []]],
      [IPC_CHANNELS.sourcesAdd, ['remote-work', 'pro', 'C:\\a.md']],
      [IPC_CHANNELS.sourcesAdd, ['remote-work', 'pro', [42]]],
      [IPC_CHANNELS.sourcesAdd, ['remote-work', 'pro', ['']]],
      [IPC_CHANNELS.sourcesAdd, ['remote-work', 'pro', ['a\u0000.md']]],
      [IPC_CHANNELS.sourcesAdd, ['remote-work', 'pro', ['x'.repeat(5000)]]],
      [IPC_CHANNELS.sourcesAdd, ['remote-work', 'pro', Array.from({ length: 101 }, (_, i) => `/f${i}.md`)]],
      [IPC_CHANNELS.sourcesAdd, ['../x', 'pro', ['/a.md']]],
      [IPC_CHANNELS.sourcesAdd, ['remote-work', 'both', ['/a.md']]],
      [IPC_CHANNELS.sourcesChoose, ['remote-work']],
      [IPC_CHANNELS.sourcesChoose, ['remote-work', 'pro', '/etc']],
      [IPC_CHANNELS.sourcesRemove, ['remote-work', 'pro', '../secret.md']],
      [IPC_CHANNELS.sourcesRemove, ['remote-work', 'pro', 'notes.pdf']],
      [IPC_CHANNELS.sourcesRemove, ['remote-work', 'pro', '.env.md']],
      [IPC_CHANNELS.sourcesRemove, ['remote-work', 'pro', 'aux.txt']],
      [IPC_CHANNELS.compileStart, ['remote-work']],
      [IPC_CHANNELS.compileStart, ['remote-work', 'manual']],
      [IPC_CHANNELS.compileStart, ['remote-work', { mode: 'semi' }]],
      [IPC_CHANNELS.compileStart, ['remote-work', { mode: 'manual', proStance: 'stances are auto only' }]],
      [IPC_CHANNELS.compileStart, ['remote-work', { mode: 'auto', proStance: 'x'.repeat(2001) }]],
      [IPC_CHANNELS.compileStart, ['remote-work', { mode: 'auto', proStance: 42 }]],
      [IPC_CHANNELS.compileStart, ['remote-work', { mode: 'auto', topicsDir: '/etc' }]],
      [IPC_CHANNELS.compileStart, ['CON', { mode: 'auto' }]],
      [IPC_CHANNELS.compileCancel, []],
      [IPC_CHANNELS.compileCancel, ['a/b']],
    ];
    for (const [channel, args] of bad) {
      await assert.rejects(call(channel, event(), ...args), isRejection, `${channel} ${JSON.stringify(args).slice(0, 80)}`);
    }
    assert.deepEqual(compileCalls, []);
    assert.equal(rejected.length, bad.length);
  });
});

describe('debates IPC', () => {
  it('passes checked arguments to the debate service', async () => {
    const { call, debateCalls, rejected } = setup();
    await call(IPC_CHANNELS.debatesList, event(), ' remote-work ');
    await call(IPC_CHANNELS.debatesGet, event(), 'remote-work', 'should-we-go-remote-2');
    await call(IPC_CHANNELS.debatesStart, event(), 'remote-work', '  Should we go remote?\n ');
    await call(IPC_CHANNELS.debatesAnswer, event(), 'remote-work', 'should-we-go-remote', ' Mostly yes.\nBut not always. ');
    await call(IPC_CHANNELS.debatesStop, event(), 'remote-work');
    assert.deepEqual(debateCalls, [
      ['list', 'remote-work'],
      ['get', ['remote-work', 'should-we-go-remote-2']],
      ['start', ['remote-work', 'Should we go remote?']],
      ['answer', ['remote-work', 'should-we-go-remote', 'Mostly yes.\nBut not always.']],
      ['stop', 'remote-work'],
    ]);
    assert.equal(rejected.length, 0);
  });

  it('refuses malformed debate requests before the service sees them', async () => {
    const { call, rejected, debateCalls } = setup();
    const bad: Array<[IpcChannel, unknown[]]> = [
      [IPC_CHANNELS.debatesList, []],
      [IPC_CHANNELS.debatesList, ['../x']],
      [IPC_CHANNELS.debatesGet, ['remote-work']],
      [IPC_CHANNELS.debatesGet, ['remote-work', '../state']],
      [IPC_CHANNELS.debatesGet, ['remote-work', '..']],
      [IPC_CHANNELS.debatesGet, ['remote-work', 'a\\b']],
      [IPC_CHANNELS.debatesGet, ['remote-work', 'C:x']],
      [IPC_CHANNELS.debatesGet, ['remote-work', ' padded ']],
      [IPC_CHANNELS.debatesGet, ['remote-work', 'x'.repeat(256)]],
      [IPC_CHANNELS.debatesGet, ['remote-work', 42]],
      [IPC_CHANNELS.debatesStart, ['remote-work']],
      [IPC_CHANNELS.debatesStart, ['remote-work', '   ']],
      [IPC_CHANNELS.debatesStart, ['remote-work', 'x'.repeat(4001)]],
      [IPC_CHANNELS.debatesStart, ['remote-work', 'bell\u0007']],
      [IPC_CHANNELS.debatesStart, ['remote-work', { question: 'q' }]],
      [IPC_CHANNELS.debatesStart, ['CON', 'q']],
      [IPC_CHANNELS.debatesAnswer, ['remote-work', 'd']],
      [IPC_CHANNELS.debatesAnswer, ['remote-work', 'd', '']],
      [IPC_CHANNELS.debatesAnswer, ['remote-work', 'd', ' STOP ']],
      [IPC_CHANNELS.debatesAnswer, ['remote-work', 'd', 'exit']],
      [IPC_CHANNELS.debatesAnswer, ['remote-work', 'd', 'x'.repeat(20_001)]],
      [IPC_CHANNELS.debatesAnswer, ['remote-work', '../d', 'yes']],
      [IPC_CHANNELS.debatesStop, []],
      [IPC_CHANNELS.debatesStop, ['a/b']],
    ];
    for (const [channel, args] of bad) {
      await assert.rejects(call(channel, event(), ...args), isRejection, `${channel} ${JSON.stringify(args).slice(0, 80)}`);
    }
    assert.deepEqual(debateCalls, []);
    assert.equal(rejected.length, bad.length);
  });

  it('refuses debate requests from an untrusted sender', async () => {
    const { call, debateCalls } = setup();
    const untrusted = event({ frame: { url: 'https://evil.example/', origin: 'https://evil.example' } });
    await assert.rejects(call(IPC_CHANNELS.debatesStart, untrusted, 'remote-work', 'q'), isRejection);
    await assert.rejects(call(IPC_CHANNELS.debatesList, event({ id: 99 }), 'remote-work'), isRejection);
    await assert.rejects(call(IPC_CHANNELS.debatesGet, event({ subFrame: true }), 'remote-work', 'd'), isRejection);
    assert.deepEqual(debateCalls, []);
  });
});
