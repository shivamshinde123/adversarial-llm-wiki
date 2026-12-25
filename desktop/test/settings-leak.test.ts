/**
 * End to end: the settings IPC handlers, the settings service, the encrypted
 * key store, the log file and a real helper child process (the stub helper)
 * wired together as `main.ts` wires them. It walks through set, test,
 * replace, remove, workspace and model changes and a helper crash, then
 * scans everything that could leak the key: every IPC reply and error the
 * renderer would get, every file under `userData` (settings, blob, logs),
 * and the helper's argv and environment. Only made-up keys are used.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { IPC_CHANNELS, type IpcChannel } from '../src/shared/ipc-contract.ts';
import { parseKeyTestResult, parseSettingsView, parseWorkspaceChoiceResult } from '../src/shared/settings-contract.ts';
import { helperEnvironment, HelperProcess } from '../src/main/helper-process.ts';
import { createIpcHandlers, IPC_FAILED_MESSAGE, IPC_REJECTED_MESSAGE, type InvokeEventLike } from '../src/main/ipc.ts';
import { KEY_FILE_NAME, KeyStore } from '../src/main/key-store.ts';
import { createFileLogger } from '../src/main/logger.ts';
import { SettingsService } from '../src/main/settings-service.ts';
import { TopicsService } from '../src/main/topics-service.ts';
import { CompileService } from '../src/main/compile-service.ts';
import { DebateService } from '../src/main/debate-service.ts';
import { SettingsStore } from '../src/main/settings-store.ts';
import { containsSecret, FakeSafeStorage, type FakeSafeStorageOptions } from './fixtures/fake-safe-storage.ts';

const STUB = fileURLToPath(new URL('./fixtures/stub-helper.mjs', import.meta.url));

// Made-up keys in the right format; the stub helper decides key.check by the words in them.
const GOOD = 'sk-or-v1-GOODFAKEKEY_0123456789abcdefghijklmnopqrstuvwxyz';
const REJECTED = 'sk-or-v1-reject-FAKEKEY_0123456789abcdefghijklmnopqrst';
const OFFLINE = 'sk-or-v1-offline-FAKEKEY_0123456789abcdefghijklmnopqrs';
const BOOM = 'sk-or-v1-boom-FAKEKEY_0123456789abcdefghijklmnopqrstuvw';
const MALFORMED = 'sk-or-v1 MALFORMED key with spaces 0123456789';
const ENV_KEY = 'sk-or-v1-ENVIRONMENTKEY_0123456789abcdefghijklmnopqrstu';
const ALL_KEYS = [GOOD, REJECTED, OFFLINE, BOOM, ENV_KEY];

const TRUSTED_ID = 3;
const frame = { url: 'app://wiki/index.html', origin: 'app://wiki' };
const trusted: InvokeEventLike = { sender: { id: TRUSTED_ID, mainFrame: frame }, senderFrame: frame };

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function filesUnder(directory: string): string[] {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
}

function world(storage: FakeSafeStorageOptions = {}, platform: NodeJS.Platform = 'win32') {
  const root = mkdtempSync(path.join(os.tmpdir(), 'wiki-leak-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const userData = path.join(root, 'userData');
  const documents = path.join(root, 'Documents');
  const cliTopics = path.join(root, 'cli-checkout', 'topics');
  const logger = createFileLogger({ directory: path.join(userData, 'logs') });
  const safeStorage = new FakeSafeStorage(storage);

  let service!: SettingsService;
  const helper = new HelperProcess({
    launch: {
      command: process.execPath,
      args: [STUB],
      // A key in the app's own environment must not be inherited.
      env: helperEnvironment({ ...process.env, OPENROUTER_API_KEY: ENV_KEY }, process.platform),
    },
    handshakeTimeoutMs: 10_000,
    backoff: { initialMs: 20, factor: 2, maxMs: 200, maxRestarts: 3, stableAfterMs: 60_000 },
    configure: () => service.helperConfigureParams(),
    onLog: (line) => logger.info(`[helper] ${line}`),
    onStateChange: (state, detail) => logger.info(`[helper] ${state}: ${detail}`),
  });
  cleanups.push(() => helper.stop());

  service = new SettingsService({
    keyStore: new KeyStore({ safeStorage, directory: userData, platform, log: logger.info }),
    settingsStore: new SettingsStore({ directory: userData, log: logger.info }),
    helper: () => helper,
    chooseFolder: async () => cliTopics,
    documentsDir: documents,
    appVersion: '0.1.0',
    log: logger.info,
    onSecret: (secret) => logger.addSecret(secret),
  });

  const handlers = createIpcHandlers({
    getAppInfo: () => ({
      name: 'Adversarial Wiki',
      version: '0.1.0',
      electronVersion: 'test',
      platform: process.platform,
      arch: process.arch,
      packaged: false,
      ipcContractVersion: 2,
    }),
    openExternal: async () => false,
    openLogs: async () => true,
    settings: service,
    topics: new TopicsService({ helper: () => helper, log: logger.info }),
    compile: new CompileService({
      helper: () => helper,
      keyConfigured: async () => (await service.view()).apiKey.configured,
      isOnline: () => true,
      sendEvent: () => {},
      chooseFiles: async () => null,
      log: logger.info,
    }),
    debates: new DebateService({
      helper: () => helper,
      keyConfigured: async () => (await service.view()).apiKey.configured,
      isOnline: () => true,
      sendEvent: () => {},
      log: logger.info,
    }),
    trustedWebContentsIds: new Set([TRUSTED_ID]),
    onRejected: (channel, reason) => logger.warn(`[ipc] rejected ${channel}: ${reason}`),
    onFailed: (channel, error) => logger.error(`[ipc] ${channel} failed: ${String(error)}`),
  });

  /** Everything the renderer receives, as JSON text. */
  const toRenderer: string[] = [];
  const invoke = async (channel: IpcChannel, ...args: unknown[]): Promise<unknown> => {
    try {
      const result = await handlers.get(channel)!(trusted, ...args);
      toRenderer.push(JSON.stringify(result));
      return result;
    } catch (error) {
      const e = error as Error;
      toRenderer.push(JSON.stringify({ ...e, name: e.name, message: e.message, stack: e.stack }));
      throw error;
    }
  };

  const debugInfo = async () =>
    (await helper.request('debug.info')) as {
      pid: number;
      argv: string[];
      env: Record<string, string>;
      configured: Record<string, unknown>;
    };

  return { userData, documents, cliTopics, helper, service, invoke, toRenderer, debugInfo, logger, safeStorage };
}

describe('settings end to end: the key never leaks', () => {
  it('walks through every settings action with a real helper process and scans for the key', async () => {
    const w = world();
    w.helper.start();
    await w.helper.ready();
    const firstPid = (await w.debugInfo()).pid;

    // First run: default workspace, then the key.
    let view = parseSettingsView(await w.invoke(IPC_CHANNELS.settingsGet));
    assert.equal(view.firstRun, true);
    const chosen = parseWorkspaceChoiceResult(await w.invoke(IPC_CHANNELS.settingsChooseWorkspace, 'default'));
    const defaultTopics = path.join(w.documents, 'Adversarial Wiki', 'topics');
    assert.equal(chosen.settings.workspace.topicsDir, defaultTopics);
    assert.equal((await w.debugInfo()).configured['topics_dir'], defaultTopics);

    view = parseSettingsView(await w.invoke(IPC_CHANNELS.settingsSetApiKey, GOOD));
    assert.deepEqual(view.apiKey, { configured: true, anthropicKeyRemoved: false });
    let info = await w.debugInfo();
    assert.equal(info.configured['api_key'], GOOD, 'the helper received the key on stdin');
    assert.equal(info.pid, firstPid, 'no restart was needed');

    // Test key: success, 401, network, and an upstream error that echoes the key and a path.
    const outcomes: string[] = [];
    for (const key of [GOOD, REJECTED, OFFLINE, BOOM]) {
      await w.invoke(IPC_CHANNELS.settingsSetApiKey, key);
      const result = parseKeyTestResult(await w.invoke(IPC_CHANNELS.settingsTestApiKey));
      outcomes.push(result.outcome);
      assert.equal(result.message.includes('Users'), false);
    }
    assert.deepEqual(outcomes, ['valid', 'invalid', 'network', 'error']);

    // Workspace change re-points the running helper without a restart.
    await w.invoke(IPC_CHANNELS.settingsSetApiKey, GOOD);
    const browsed = parseWorkspaceChoiceResult(await w.invoke(IPC_CHANNELS.settingsChooseWorkspace, 'browse'));
    assert.equal(browsed.settings.workspace.topicsDir, w.cliTopics);
    info = await w.debugInfo();
    assert.equal(info.configured['topics_dir'], w.cliTopics);
    assert.equal(info.pid, firstPid);
    assert.equal(w.helper.restarts, 0);

    // Model override, then back to the default.
    await w.invoke(IPC_CHANNELS.settingsSetModel, 'anthropic/claude-sonnet-4.6');
    assert.equal((await w.debugInfo()).configured['model'], 'anthropic/claude-sonnet-4.6');

    // A crashed helper comes back with every setting, including the key, from the configure callback.
    w.helper.request('debug.crash').catch(() => {});
    const deadline = Date.now() + 10_000;
    const restarts = (): number => w.helper.restarts;
    while (!(w.helper.state === 'ready' && restarts() === 1)) {
      if (Date.now() > deadline) throw new Error(`helper did not restart (state ${w.helper.state})`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    info = await w.debugInfo();
    assert.notEqual(info.pid, firstPid);
    assert.deepEqual(
      { api_key: info.configured['api_key'], model: info.configured['model'], topics_dir: info.configured['topics_dir'] },
      { api_key: GOOD, model: 'anthropic/claude-sonnet-4.6', topics_dir: w.cliTopics },
    );
    await w.invoke(IPC_CHANNELS.settingsSetModel, null);
    assert.equal((await w.debugInfo()).configured['model'], null);

    // A malformed key and bad arguments are refused with the generic error.
    await assert.rejects(w.invoke(IPC_CHANNELS.settingsSetApiKey, MALFORMED), { message: IPC_REJECTED_MESSAGE });
    await assert.rejects(w.invoke(IPC_CHANNELS.settingsChooseWorkspace, w.cliTopics), { message: IPC_REJECTED_MESSAGE });

    // Remove: the blob goes, the helper is reconfigured, and a test says no key.
    assert.ok(filesUnder(w.userData).includes(path.join(w.userData, KEY_FILE_NAME)));
    view = parseSettingsView(await w.invoke(IPC_CHANNELS.settingsRemoveApiKey));
    assert.deepEqual(view.apiKey, { configured: false, anthropicKeyRemoved: false });
    assert.equal(filesUnder(w.userData).includes(path.join(w.userData, KEY_FILE_NAME)), false);
    assert.equal((await w.debugInfo()).configured['api_key'], null);
    assert.equal(parseKeyTestResult(await w.invoke(IPC_CHANNELS.settingsTestApiKey)).outcome, 'missing');

    // The helper's argv and environment never held a key.
    info = await w.debugInfo();
    await w.helper.stop();
    const launch = JSON.stringify(w.helper.launch);
    for (const key of ALL_KEYS) {
      assert.equal(containsSecret(launch, key), false, 'launch description');
      assert.equal(containsSecret(JSON.stringify(info.argv), key), false, 'helper argv');
      assert.equal(containsSecret(JSON.stringify(info.env), key), false, 'helper environment');
    }
    assert.equal(Object.keys(info.env).some((name) => /OPENROUTER|ANTHROPIC/i.test(name)), false);

    // Nothing the renderer received holds a key.
    assert.ok(w.toRenderer.length >= 15);
    for (const payload of w.toRenderer) {
      for (const key of [...ALL_KEYS, MALFORMED]) assert.equal(containsSecret(payload, key), false, payload);
      assert.equal(payload.includes('api_key'), false, payload);
    }

    // No file under userData (settings, logs) holds a key in any encoding.
    const files = filesUnder(w.userData);
    assert.ok(files.some((file) => file.endsWith('main.log')));
    assert.ok(files.some((file) => file.endsWith('settings.json')));
    for (const file of files) {
      const data = readFileSync(file);
      for (const key of [...ALL_KEYS, MALFORMED]) assert.equal(containsSecret(data, key), false, `${file}`);
    }
    // The log does record what happened, without the key.
    const log = readFileSync(path.join(w.userData, 'logs', 'main.log'), 'utf8');
    assert.match(log, /settings: API key set \(saved encrypted=true\)/);
    assert.match(log, /settings: key check failed: invalid_api_key/);
    assert.match(log, /\[ipc\] rejected settings:set-api-key: Malformed API key/);
  });

  it('on Linux basic_text: a visible warning, the key works for the session, and nothing is stored', async () => {
    const w = world({ backend: 'basic_text' }, 'linux');
    w.helper.start();
    await w.helper.ready();
    const view = parseSettingsView(await w.invoke(IPC_CHANNELS.settingsSetApiKey, GOOD));
    assert.equal(view.storage.persistent, false);
    assert.match(view.storage.warning ?? '', /basic_text/);
    assert.deepEqual(view.apiKey, { configured: true, anthropicKeyRemoved: false });
    assert.equal((await w.debugInfo()).configured['api_key'], GOOD);
    assert.equal(parseKeyTestResult(await w.invoke(IPC_CHANNELS.settingsTestApiKey)).outcome, 'valid');
    await w.helper.stop();
    const files = filesUnder(w.userData);
    assert.equal(files.includes(path.join(w.userData, KEY_FILE_NAME)), false);
    for (const file of files) assert.equal(containsSecret(readFileSync(file), GOOD), false, file);
  });

  it('an Anthropic key saved before the switch to OpenRouter never reaches the helper, the page or the log', async () => {
    const OLD = 'sk-ant-api03-OLDFAKEKEY_0123456789abcdefghijklmnopqrstuvwxyz';
    const w = world();
    // An earlier version of the app saved this key; write its blob directly.
    await new KeyStore({ safeStorage: w.safeStorage, directory: w.userData, platform: 'win32' }).save(OLD);
    w.helper.start();
    await w.helper.ready();
    let view = parseSettingsView(await w.invoke(IPC_CHANNELS.settingsGet));
    assert.deepEqual(view.apiKey, { configured: false, anthropicKeyRemoved: true });
    assert.equal((await w.debugInfo()).configured['api_key'], null, 'the helper was configured with no key');
    assert.equal(filesUnder(w.userData).includes(path.join(w.userData, KEY_FILE_NAME)), false, 'the old blob is gone');
    assert.equal(parseKeyTestResult(await w.invoke(IPC_CHANNELS.settingsTestApiKey)).outcome, 'missing');

    // Typing an Anthropic key is refused before it reaches the service.
    await assert.rejects(w.invoke(IPC_CHANNELS.settingsSetApiKey, OLD), { message: IPC_REJECTED_MESSAGE });
    view = parseSettingsView(await w.invoke(IPC_CHANNELS.settingsSetApiKey, GOOD));
    assert.deepEqual(view.apiKey, { configured: true, anthropicKeyRemoved: false });

    const info = await w.debugInfo();
    await w.helper.stop();
    assert.equal(containsSecret(JSON.stringify(info), OLD), false, 'helper argv, env and configure');
    for (const payload of w.toRenderer) assert.equal(containsSecret(payload, OLD), false, payload);
    for (const file of filesUnder(w.userData)) assert.equal(containsSecret(readFileSync(file), OLD), false, file);
    const log = readFileSync(path.join(w.userData, 'logs', 'main.log'), 'utf8');
    assert.match(log, /settings: removed a saved Anthropic key/);
  });

  it('a failing settings handler gives the renderer only the generic error', async () => {
    const w = world({ failEncrypt: true });
    // No helper start needed: encryption fails before the helper is involved.
    await assert.rejects(w.invoke(IPC_CHANNELS.settingsSetApiKey, GOOD), (error: Error) => {
      assert.equal(error.message, IPC_FAILED_MESSAGE);
      return true;
    });
    const last = w.toRenderer.at(-1) ?? '';
    for (const leak of ['Users', 'AppData', 'encryption failed', GOOD]) assert.equal(last.includes(leak), false, leak);
    const log = readFileSync(path.join(w.userData, 'logs', 'main.log'), 'utf8');
    assert.match(log, /\[ipc\] settings:set-api-key failed/);
    assert.equal(containsSecret(log, GOOD), false, 'the redactor caught the key in the error text');
  });
});
