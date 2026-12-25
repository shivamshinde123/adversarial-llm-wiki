import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { DEFAULT_MODEL } from '../src/shared/settings-contract.ts';
import { HelperError } from '../src/main/helper-process.ts';
import { BASIC_TEXT_WARNING, KEY_FILE_NAME, KeyStore } from '../src/main/key-store.ts';
import { KEY_TEST_MESSAGES, keyTestOutcome, SettingsService, type HelperClient } from '../src/main/settings-service.ts';
import {
  defaultWorkspaceDir,
  parseStoredSettings,
  SETTINGS_FILE_NAME,
  SettingsStore,
  topicsDirFor,
} from '../src/main/settings-store.ts';
import { containsSecret, FakeSafeStorage, type FakeSafeStorageOptions } from './fixtures/fake-safe-storage.ts';

const KEY = 'sk-or-v1-FAKEKEYFORTESTS_0123456789abcdefghijklmnopqrstuv';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** Records every request; answers `configure` and `key.check` like the helper. */
class FakeHelper implements HelperClient {
  state = 'ready';
  readonly requests: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
  keyCheck: () => unknown = () => ({ valid: true, model: DEFAULT_MODEL });
  configureFails = false;

  async request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    this.requests.push({ method, params });
    if (method === 'configure') {
      if (this.configureFails) throw new HelperError('helper_exited', 'The Python helper stopped unexpectedly.');
      return {};
    }
    if (method === 'key.check') return this.keyCheck();
    throw new HelperError('method_not_found', 'Unknown method.');
  }

  configures(): Array<Record<string, unknown> | undefined> {
    return this.requests.filter((r) => r.method === 'configure').map((r) => r.params);
  }
}

interface SetupOptions {
  readonly storage?: FakeSafeStorageOptions;
  readonly platform?: NodeJS.Platform;
  readonly helper?: FakeHelper | null;
  readonly chosenFolder?: string | null;
}

function setup(options: SetupOptions = {}) {
  const userData = tempDir('wiki-userdata-');
  const documents = tempDir('wiki-documents-');
  const helper = options.helper === undefined ? new FakeHelper() : options.helper;
  const logs: string[] = [];
  const secrets: string[] = [];
  const pickerDefaults: string[] = [];
  // One "OS credential store" for every run of the app in this test.
  const safeStorage = new FakeSafeStorage(options.storage);
  const make = () =>
    new SettingsService({
      keyStore: new KeyStore({
        safeStorage,
        directory: userData,
        platform: options.platform ?? 'win32',
        log: (line) => logs.push(line),
      }),
      settingsStore: new SettingsStore({ directory: userData, log: (line) => logs.push(line) }),
      helper: () => helper,
      chooseFolder: async (defaultPath) => {
        pickerDefaults.push(defaultPath);
        return options.chosenFolder === undefined ? null : options.chosenFolder;
      },
      documentsDir: documents,
      appVersion: '0.1.0',
      log: (line) => logs.push(line),
      onSecret: (secret) => secrets.push(secret),
    });
  return { service: make(), make, helper, userData, documents, logs, secrets, pickerDefaults };
}

describe('workspace and settings file', () => {
  it('uses Documents\\Adversarial Wiki as the default workspace', () => {
    assert.equal(defaultWorkspaceDir('C:\\Users\\owner\\Documents', path.win32.join), 'C:\\Users\\owner\\Documents\\Adversarial Wiki');
  });

  it('opens an existing CLI topics folder as is, and keeps topics/ inside any other workspace', () => {
    assert.equal(topicsDirFor('C:\\src\\adversarial-llm-wiki\\topics', path.win32), 'C:\\src\\adversarial-llm-wiki\\topics');
    assert.equal(topicsDirFor('C:\\src\\adversarial-llm-wiki\\Topics', path.win32), 'C:\\src\\adversarial-llm-wiki\\Topics');
    assert.equal(topicsDirFor('C:\\src\\adversarial-llm-wiki', path.win32), 'C:\\src\\adversarial-llm-wiki\\topics');
    assert.equal(topicsDirFor('/home/owner/wiki', path.posix), '/home/owner/wiki/topics');
  });

  it('ignores malformed or unexpected settings, including any key field', () => {
    const ws = path.resolve('/ws');
    assert.deepEqual(parseStoredSettings(null), { workspaceDir: null, topicsDir: null, model: null });
    assert.deepEqual(parseStoredSettings({ workspaceDir: 'relative', topicsDir: 'x', model: 'bad model!' }), {
      workspaceDir: null,
      topicsDir: null,
      model: null,
    });
    assert.deepEqual(
      parseStoredSettings({ workspaceDir: ws, topicsDir: path.join(ws, 'topics'), model: 'test/model-x', apiKey: KEY }),
      { workspaceDir: ws, topicsDir: path.join(ws, 'topics'), model: 'test/model-x' },
    );
  });
});

describe('SettingsService: first run and workspace', () => {
  it('starts in first-run state with the default workspace offered', async () => {
    const { service, documents } = setup();
    const view = await service.view();
    assert.equal(view.firstRun, true);
    assert.equal(view.workspace.path, null);
    assert.equal(view.workspace.defaultPath, path.join(documents, 'Adversarial Wiki'));
    assert.deepEqual(view.apiKey, { configured: false, anthropicKeyRemoved: false });
    assert.deepEqual(view.model, { value: DEFAULT_MODEL, isDefault: true, defaultValue: DEFAULT_MODEL });
  });

  it('choosing the default creates it, saves it, and re-points the running helper without a restart', async () => {
    const { service, helper, documents, userData, make } = setup();
    const result = await service.chooseWorkspace('default');
    const workspace = path.join(documents, 'Adversarial Wiki');
    assert.equal(result.changed, true);
    assert.equal(result.settings.firstRun, false);
    assert.equal(result.settings.workspace.path, workspace);
    assert.equal(result.settings.workspace.topicsDir, path.join(workspace, 'topics'));
    assert.ok(existsSync(path.join(workspace, 'topics')));
    assert.deepEqual(helper!.configures(), [{ topics_dir: path.join(workspace, 'topics') }]);
    assert.ok(existsSync(path.join(userData, SETTINGS_FILE_NAME)));
    // Survives a restart of the app.
    const again = await make().view();
    assert.equal(again.workspace.topicsDir, path.join(workspace, 'topics'));
  });

  it('a folder picked in the dialog is used; a CLI topics folder is opened as is', async () => {
    const cliTopics = path.join(tempDir('wiki-cli-'), 'topics');
    const { service, helper, pickerDefaults, documents } = setup({ chosenFolder: cliTopics });
    const result = await service.chooseWorkspace('browse');
    assert.equal(result.settings.workspace.topicsDir, cliTopics);
    assert.equal(existsSync(cliTopics), false, 'a picked folder is not modified');
    assert.deepEqual(helper!.configures(), [{ topics_dir: cliTopics }]);
    assert.deepEqual(pickerDefaults, [path.join(documents, 'Adversarial Wiki')]);
  });

  it('cancelling the picker changes nothing', async () => {
    const { service, helper } = setup({ chosenFolder: null });
    const result = await service.chooseWorkspace('browse');
    assert.equal(result.changed, false);
    assert.equal(result.settings.firstRun, true);
    assert.deepEqual(helper!.requests, []);
  });

  it('a relative path from the picker is refused', async () => {
    const { service, helper } = setup({ chosenFolder: 'relative/folder' });
    await assert.rejects(service.chooseWorkspace('browse'));
    assert.deepEqual(helper!.requests, []);
  });
});

describe('SettingsService: API key', () => {
  it('setting the key saves it encrypted, configures the helper once, and returns only configured: true', async () => {
    const { service, helper, userData, secrets, logs } = setup();
    const view = await service.setApiKey(KEY);
    assert.deepEqual(view.apiKey, { configured: true, anthropicKeyRemoved: false });
    assert.equal(containsSecret(JSON.stringify(view), KEY), false);
    assert.deepEqual(helper!.configures(), [{ api_key: KEY }]);
    assert.ok(existsSync(path.join(userData, KEY_FILE_NAME)));
    assert.equal(containsSecret(readFileSync(path.join(userData, KEY_FILE_NAME)), KEY), false);
    assert.ok(secrets.length > 0 && secrets.every((secret) => secret === KEY), 'the log redactor learns the key');
    assert.equal(logs.some((line) => containsSecret(line, KEY)), false);
  });

  it('the saved key is sent in the configure parameters of every helper start', async () => {
    const { service, make } = setup();
    await service.chooseWorkspace('default');
    await service.setApiKey(KEY);
    await service.setModel('anthropic/claude-sonnet-4.6');
    const restarted = make();
    const params = await restarted.helperConfigureParams();
    assert.equal(params['api_key'], KEY);
    assert.equal(params['model'], 'anthropic/claude-sonnet-4.6');
    assert.equal(typeof params['topics_dir'], 'string');
    assert.deepEqual((await restarted.view()).apiKey, { configured: true, anthropicKeyRemoved: false });
  });

  it('removing the key deletes the encrypted blob and reconfigures the helper', async () => {
    const { service, helper, userData, make } = setup();
    await service.setApiKey(KEY);
    const view = await service.removeApiKey();
    assert.deepEqual(view.apiKey, { configured: false, anthropicKeyRemoved: false });
    assert.equal(existsSync(path.join(userData, KEY_FILE_NAME)), false);
    assert.deepEqual(helper!.configures(), [{ api_key: KEY }, { api_key: null }]);
    assert.equal((await make().helperConfigureParams())['api_key'], null);
  });

  it('on Linux basic_text the key is used for the session only, with a warning and nothing on disk', async () => {
    const { service, helper, userData, make } = setup({ storage: { backend: 'basic_text' }, platform: 'linux' });
    const view = await service.setApiKey(KEY);
    assert.deepEqual(view.apiKey, { configured: true, anthropicKeyRemoved: false });
    assert.deepEqual(view.storage, { persistent: false, warning: BASIC_TEXT_WARNING });
    assert.equal(existsSync(path.join(userData, KEY_FILE_NAME)), false);
    assert.deepEqual(helper!.configures(), [{ api_key: KEY }]);
    assert.deepEqual((await make().view()).apiKey, { configured: false, anthropicKeyRemoved: false }, 'not remembered after a restart');
  });

  it('a helper that is down gets the key at its next handshake instead', async () => {
    const helper = new FakeHelper();
    helper.state = 'backoff';
    const { service } = setup({ helper });
    await service.setApiKey(KEY);
    assert.deepEqual(helper.requests, []);
    assert.equal((await service.helperConfigureParams())['api_key'], KEY);
  });

  it('a failed configure is logged and does not fail the change', async () => {
    const helper = new FakeHelper();
    helper.configureFails = true;
    const { service, logs } = setup({ helper });
    assert.deepEqual((await service.setApiKey(KEY)).apiKey, { configured: true, anthropicKeyRemoved: false });
    assert.ok(logs.some((line) => line.includes('helper configure failed (helper_exited)')));
  });

  it('a key saved by an earlier run is loaded at start-up', async () => {
    const { service, make } = setup();
    await service.setApiKey(KEY);
    const next = make();
    assert.deepEqual((await next.view()).apiKey, { configured: true, anthropicKeyRemoved: false });
    assert.equal((await next.helperConfigureParams())['api_key'], KEY);
  });

  it('a corrupt key blob means no key, not a crash', async () => {
    const { userData, make } = setup();
    writeFileSync(path.join(userData, KEY_FILE_NAME), 'not a blob');
    assert.deepEqual((await make().view()).apiKey, { configured: false, anthropicKeyRemoved: false });
  });
});

describe('SettingsService: keys saved before the switch to OpenRouter', () => {
  const ANTHROPIC_KEY = 'sk-ant-api03-OLDFAKEKEY_0123456789abcdefghijklmnopqrstuvwx';

  /**
   * Saves a key blob the way an earlier version of the app did. The key store
   * writes whatever it is given; the service, which now refuses such keys, is
   * bypassed.
   */
  async function saveOldKey(userData: string, safeStorage: FakeSafeStorage): Promise<void> {
    await new KeyStore({ safeStorage, directory: userData, platform: 'win32' }).save(ANTHROPIC_KEY);
  }

  it('drops a saved Anthropic key at start-up, deletes it, and never sends it to the helper', async () => {
    const sharedStorage = new FakeSafeStorage();
    const helper = new FakeHelper();
    const userData = tempDir('wiki-userdata-');
    const logs: string[] = [];
    const secrets: string[] = [];
    const make = () =>
      new SettingsService({
        keyStore: new KeyStore({ safeStorage: sharedStorage, directory: userData, platform: 'win32', log: (l) => logs.push(l) }),
        settingsStore: new SettingsStore({ directory: userData, log: (l) => logs.push(l) }),
        helper: () => helper,
        chooseFolder: async () => null,
        documentsDir: tempDir('wiki-documents-'),
        appVersion: '0.1.0',
        log: (l) => logs.push(l),
        onSecret: (secret) => secrets.push(secret),
      });
    await saveOldKey(userData, sharedStorage);
    assert.ok(existsSync(path.join(userData, KEY_FILE_NAME)));

    const service = make();
    const view = await service.view();
    assert.deepEqual(view.apiKey, { configured: false, anthropicKeyRemoved: true });
    assert.equal((await service.helperConfigureParams())['api_key'], null);
    assert.equal(existsSync(path.join(userData, KEY_FILE_NAME)), false, 'the old blob is deleted');
    assert.equal((await service.testApiKey()).outcome, 'missing');
    assert.deepEqual(helper.requests, [], 'nothing was sent to the helper');
    assert.ok(secrets.includes(ANTHROPIC_KEY), 'the log redactor still learns the old key');
    assert.ok(logs.some((line) => line.includes('removed a saved Anthropic key')));
    for (const line of logs) assert.equal(containsSecret(line, ANTHROPIC_KEY), false, line);

    // A new OpenRouter key clears the notice; a restart no longer finds the old key.
    assert.deepEqual((await service.setApiKey(KEY)).apiKey, { configured: true, anthropicKeyRemoved: false });
    assert.deepEqual((await make().view()).apiKey, { configured: true, anthropicKeyRemoved: false });
  });

  it('removing the key also clears the notice', async () => {
    const sharedStorage = new FakeSafeStorage();
    const userData = tempDir('wiki-userdata-');
    const make = () =>
      new SettingsService({
        keyStore: new KeyStore({ safeStorage: sharedStorage, directory: userData, platform: 'win32' }),
        settingsStore: new SettingsStore({ directory: userData }),
        helper: () => null,
        chooseFolder: async () => null,
        documentsDir: tempDir('wiki-documents-'),
        appVersion: '0.1.0',
      });
    await saveOldKey(userData, sharedStorage);
    const service = make();
    assert.equal((await service.view()).apiKey.anthropicKeyRemoved, true);
    assert.deepEqual((await service.removeApiKey()).apiKey, { configured: false, anthropicKeyRemoved: false });
  });

  it('refuses to store or send an Anthropic key even if one gets past the IPC contract', async () => {
    const { service, helper, userData } = setup();
    await assert.rejects(service.setApiKey(ANTHROPIC_KEY));
    assert.equal(existsSync(path.join(userData, KEY_FILE_NAME)), false);
    assert.deepEqual(helper!.configures(), []);
    assert.deepEqual((await service.view()).apiKey, { configured: false, anthropicKeyRemoved: false });
  });
});

describe('SettingsService: test key', () => {
  it('maps success, 401, network, rate limit and helper failures to plain messages', async () => {
    const cases: Array<[() => unknown, string]> = [
      [() => ({ valid: true }), 'valid'],
      [() => Promise.reject(new HelperError('invalid_api_key', 'OpenRouter rejected the API key (401).', { status: 401 })), 'invalid'],
      [() => Promise.reject(new HelperError('network_error', 'Could not reach OpenRouter.')), 'network'],
      [() => Promise.reject(new HelperError('rate_limited', 'Rate limited.')), 'rate_limited'],
      [() => Promise.reject(new HelperError('helper_unavailable', 'The Python helper is not available.')), 'unavailable'],
      [() => Promise.reject(new HelperError('llm_error', `upstream failure for ${KEY} in C:\\Users\\owner`)), 'error'],
      [() => Promise.reject(new Error(`boom ${KEY}`)), 'error'],
    ];
    for (const [answer, outcome] of cases) {
      const helper = new FakeHelper();
      helper.keyCheck = answer;
      const { service, logs } = setup({ helper });
      await service.setApiKey(KEY);
      const result = await service.testApiKey();
      assert.equal(result.outcome, outcome);
      assert.equal(result.message, KEY_TEST_MESSAGES[outcome as keyof typeof KEY_TEST_MESSAGES]);
      assert.equal(containsSecret(JSON.stringify(result), KEY), false);
      assert.equal(result.message.includes('Users'), false, 'no upstream text or path');
      assert.ok(helper.requests.some((r) => r.method === 'key.check'));
      assert.equal(logs.some((line) => containsSecret(line, KEY)), false);
    }
  });

  it('says no key is set without asking the helper', async () => {
    const { service, helper } = setup();
    assert.deepEqual(await service.testApiKey(), { outcome: 'missing', message: KEY_TEST_MESSAGES.missing });
    assert.deepEqual(helper!.requests, []);
  });

  it('reports the helper as unavailable when there is none', async () => {
    const { service } = setup({ helper: null });
    await service.setApiKey(KEY);
    assert.equal((await service.testApiKey()).outcome, 'unavailable');
  });

  it('keyTestOutcome covers every helper-down code', () => {
    for (const code of ['helper_stopped', 'helper_exited', 'handshake_timeout', 'incompatible_helper', 'shutting_down']) {
      assert.equal(keyTestOutcome(new HelperError(code, 'x')), 'unavailable');
    }
    assert.equal(keyTestOutcome(new HelperError('missing_api_key', 'x')), 'missing');
  });
});

describe('SettingsService: model', () => {
  it('passes an override to the helper and keeps anthropic/claude-opus-4.6 as the default', async () => {
    const { service, helper, make } = setup();
    let view = await service.setModel('anthropic/claude-sonnet-4.6');
    assert.deepEqual(view.model, { value: 'anthropic/claude-sonnet-4.6', isDefault: false, defaultValue: 'anthropic/claude-opus-4.6' });
    view = await service.setModel(null);
    assert.deepEqual(view.model, { value: 'anthropic/claude-opus-4.6', isDefault: true, defaultValue: 'anthropic/claude-opus-4.6' });
    // Choosing the default by name is stored as "default", so a later default change applies.
    view = await service.setModel(DEFAULT_MODEL);
    assert.equal(view.model.isDefault, true);
    assert.deepEqual(helper!.configures(), [{ model: 'anthropic/claude-sonnet-4.6' }, { model: null }, { model: null }]);
    assert.equal((await make().helperConfigureParams())['model'], null);
  });
});
