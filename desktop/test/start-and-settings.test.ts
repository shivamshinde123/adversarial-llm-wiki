/**
 * The first-run flow, the Settings screen and the start screen's way into
 * a new topic, in the real renderer bundle under jsdom with a scripted main
 * process. Only made-up keys are used and nothing reaches OpenRouter: Test
 * key and the build are answered by the script.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { IPC_CHANNELS, IPC_CONTRACT_VERSION, type IpcChannel } from '../src/shared/ipc-contract.ts';
import { createRendererApi } from '../src/shared/renderer-api.ts';
import { DEFAULT_MODEL, type SettingsView } from '../src/shared/settings-contract.ts';

const DESKTOP = fileURLToPath(new URL('..', import.meta.url));
const HTML = readFileSync(path.join(DESKTOP, 'src', 'renderer', 'index.html'), 'utf8');
/** A made-up key in OpenRouter's shape; it is never sent anywhere. */
const FAKE_KEY = 'sk-or-v1-FAKEKEYFORSTARTSCREENTESTS_0123456789abcdef';

let code: Promise<string> | null = null;
function bundle(): Promise<string> {
  code ??= build({
    entryPoints: [path.join(DESKTOP, 'src', 'renderer', 'renderer.ts')],
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    target: 'chrome140',
    logLevel: 'silent',
    absWorkingDir: DESKTOP,
  }).then((result) => result.outputFiles[0]!.text);
  return code;
}

const settle = async () => {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

function view(overrides: { configured?: boolean; firstRun?: boolean; model?: string; path?: string | null } = {}): SettingsView {
  const model = overrides.model ?? DEFAULT_MODEL;
  const ws = overrides.path === undefined ? 'C:\\ws' : overrides.path;
  return {
    apiKey: { configured: overrides.configured ?? false, anthropicKeyRemoved: false },
    storage: { persistent: true, warning: null },
    workspace: { path: ws, topicsDir: ws === null ? null : `${ws}\\topics`, defaultPath: 'C:\\Docs\\Adversarial Wiki' },
    model: { value: model, isDefault: model === DEFAULT_MODEL, defaultValue: DEFAULT_MODEL },
    firstRun: overrides.firstRun ?? false,
    appVersion: '0.1.0',
  };
}

async function boot(initial: SettingsView) {
  const dom = new JSDOM(HTML.replace(/<script src="renderer\.js" defer><\/script>/, ''), { url: 'app://wiki/index.html', runScripts: 'outside-only' });
  const win = dom.window as unknown as Record<string, unknown> & typeof dom.window;
  const calls: Array<[IpcChannel, unknown[]]> = [];
  let settings = initial;
  // Topics made on the start screen. A manual topic has its raw folder at once; an auto one has no mode until built.
  const created: Array<{ name: string; mode: 'manual' | 'auto' }> = [];
  const summary = (t: { name: string; mode: 'manual' | 'auto' }) => ({
    name: t.name, mode: t.mode === 'manual' ? 'manual' : null, compiled: { pro: false, con: false }, lastCompiled: null, debates: 0, busy: false,
  });
  const invoke = async (channel: IpcChannel, ...args: unknown[]): Promise<unknown> => {
    calls.push([channel, args]);
    switch (channel) {
      case IPC_CHANNELS.appGetInfo:
        return { name: 'Adversarial Wiki', version: '0.1.0', electronVersion: '45.8.2', platform: 'win32', arch: 'x64', packaged: true, ipcContractVersion: IPC_CONTRACT_VERSION };
      case IPC_CHANNELS.settingsGet:
        return settings;
      case IPC_CHANNELS.settingsChooseWorkspace:
        settings = { ...view({ configured: settings.apiKey.configured, path: args[0] === 'default' ? 'C:\\Docs\\Adversarial Wiki' : 'D:\\Topics' }), firstRun: false };
        return { changed: true, settings };
      case IPC_CHANNELS.settingsSetApiKey:
        settings = { ...settings, apiKey: { configured: true, anthropicKeyRemoved: false } };
        return settings;
      case IPC_CHANNELS.settingsRemoveApiKey:
        settings = { ...settings, apiKey: { configured: false, anthropicKeyRemoved: false } };
        return settings;
      case IPC_CHANNELS.settingsTestApiKey:
        return { outcome: 'valid', message: 'The key works.' };
      case IPC_CHANNELS.settingsSetModel:
        settings = view({ configured: settings.apiKey.configured, model: (args[0] as string | null) ?? DEFAULT_MODEL });
        return settings;
      case IPC_CHANNELS.appOpenLogs:
        return { opened: true };
      case IPC_CHANNELS.topicsList:
        return { topics: created.map(summary) };
      case IPC_CHANNELS.topicsCreate: {
        const [name, mode] = args as [string, 'manual' | 'auto'];
        created.push({ name, mode });
        return { created: true, topic: summary({ name, mode }) };
      }
      case IPC_CHANNELS.topicsGet: {
        const topic = created.find((t) => t.name === args[0]);
        if (topic === undefined) return { found: false };
        const side = { compiled: false, pages: [], sources: [] };
        return { found: true, topic: { ...summary(topic), sides: { pro: side, con: side } } };
      }
      case IPC_CHANNELS.debatesList:
        return { found: true, debates: [] };
      case IPC_CHANNELS.compileStart:
        // The build is only asked for here; it never finishes in this test.
        return new Promise(() => {});
      default:
        throw new Error(`unexpected channel ${channel}`);
    }
  };
  Object.defineProperty(win, 'wiki', { value: createRendererApi(invoke), writable: false });
  const errors: unknown[] = [];
  win.addEventListener('error', (event) => errors.push(event.error));
  win.eval(await bundle());
  await settle();
  const doc = win.document;
  const $ = <T extends HTMLElement = HTMLElement>(id: string) => doc.getElementById(id) as T;
  const click = async (id: string) => {
    $(id).dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }));
    await settle();
  };
  const submit = async (id: string) => {
    $(id).dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }));
    await settle();
  };
  const sent = (channel: IpcChannel) => calls.filter(([c]) => c === channel).map(([, a]) => a);
  return { doc, win, $, click, submit, sent, errors };
}

describe('first run, Settings and the start screen (renderer bundle, jsdom)', () => {
  it('first run: chooses the workspace, refuses a malformed key, saves a key and opens the start screen', async () => {
    const { doc, $, click, submit, sent, errors } = await boot(view({ firstRun: true, path: null }));
    assert.equal($('first-run-view').hidden, false);
    assert.equal($('home-view').hidden, true);
    assert.equal($('first-run-title').textContent, 'Welcome');
    assert.equal($('first-run-default-path').textContent, 'C:\\Docs\\Adversarial Wiki');
    for (const id of ['header-library', 'header-rebuild', 'open-settings']) assert.equal($(id).hidden, true, id);

    await click('first-run-use-default');
    assert.deepEqual(sent(IPC_CHANNELS.settingsChooseWorkspace), [['default']]);
    assert.equal($('first-run-workspace').hidden, true);
    assert.equal($('first-run-key').hidden, false);

    // A malformed key is refused in the page, and the field is cleared at once.
    $<HTMLInputElement>('first-run-key-input').value = 'not-a-key';
    await submit('first-run-key-form');
    assert.match($('first-run-key-message').textContent ?? '', /does not look like an OpenRouter API key/);
    assert.equal($<HTMLInputElement>('first-run-key-input').value, '');
    assert.deepEqual(sent(IPC_CHANNELS.settingsSetApiKey), []);

    $<HTMLInputElement>('first-run-key-input').value = `  ${FAKE_KEY}  `;
    await submit('first-run-key-form');
    assert.deepEqual(sent(IPC_CHANNELS.settingsSetApiKey), [[FAKE_KEY]]);
    assert.equal($('first-run-view').hidden, true);
    assert.equal($('home-view').hidden, false);
    assert.equal($('start-view').hidden, false);
    assert.equal(doc.body.textContent?.includes(FAKE_KEY), false, 'the key is never shown');
    assert.deepEqual(errors, []);
  });

  it('first run: the key can be skipped, and browsing works without one', async () => {
    const { $, click } = await boot(view({ firstRun: true, path: null }));
    await click('first-run-browse');
    await click('first-run-skip');
    assert.equal($('home-view').hidden, false);
    assert.equal($('home-key-notice').hidden, false);
  });

  it('Settings: tests, replaces and removes the key, changes the workspace and the model, and opens the logs', async () => {
    const { doc, $, click, submit, sent, errors } = await boot(view({ configured: true }));
    await click('open-settings');
    assert.equal($('settings-view').hidden, false);
    assert.equal($('home-view').hidden, true);
    assert.equal(doc.activeElement, $('settings-title'));
    assert.equal($('key-state').textContent, 'A key is set and saved encrypted.');
    assert.equal($('key-save').textContent, 'Replace key');

    await click('key-test');
    assert.equal(sent(IPC_CHANNELS.settingsTestApiKey).length, 1);
    assert.equal($('key-message').textContent, 'The key works.');
    assert.equal($('key-message').dataset['tone'], 'ok');

    $<HTMLInputElement>('key-input').value = 'sk-ant-api03-made-up';
    await submit('key-form');
    assert.match($('key-message').textContent ?? '', /Anthropic key/);
    assert.deepEqual(sent(IPC_CHANNELS.settingsSetApiKey), []);
    $<HTMLInputElement>('key-input').value = FAKE_KEY;
    await submit('key-form');
    assert.deepEqual(sent(IPC_CHANNELS.settingsSetApiKey), [[FAKE_KEY]]);
    assert.equal($('key-message').textContent, 'Key saved.');

    await click('key-remove');
    assert.equal($('key-state').textContent, 'No key is set.');
    assert.equal($<HTMLButtonElement>('key-test').disabled, true);
    assert.equal($<HTMLButtonElement>('key-remove').disabled, true);

    await click('workspace-browse');
    assert.deepEqual(sent(IPC_CHANNELS.settingsChooseWorkspace), [['browse']]);
    assert.equal($('workspace-path').textContent, 'D:\\Topics');
    assert.equal($('workspace-message').textContent, 'Workspace changed.');

    $<HTMLInputElement>('model-input').value = 'not a model';
    await submit('model-form');
    assert.match($('model-message').textContent ?? '', /OpenRouter model id looks like/);
    $<HTMLInputElement>('model-input').value = 'openai/gpt-5';
    await submit('model-form');
    assert.deepEqual(sent(IPC_CHANNELS.settingsSetModel), [['openai/gpt-5']]);
    assert.equal($('model-message').textContent, 'Model set to openai/gpt-5.');
    assert.equal($<HTMLButtonElement>('model-default').disabled, false);
    await click('model-default');
    assert.deepEqual(sent(IPC_CHANNELS.settingsSetModel).at(-1), [null]);
    assert.equal($<HTMLButtonElement>('model-default').disabled, true);

    await click('open-logs');
    assert.equal(sent(IPC_CHANNELS.appOpenLogs).length, 1);

    await click('settings-back');
    assert.equal($('settings-view').hidden, true);
    assert.equal($('home-view').hidden, false);
    assert.equal(doc.body.textContent?.includes(FAKE_KEY), false, 'the key is never shown');
    assert.deepEqual(errors, []);
  });

  it('start screen: web research with a key opens Sources and building and starts the build with the sides', async () => {
    const { doc, win, $, submit, sent, errors } = await boot(view({ configured: true }));
    $<HTMLInputElement>('new-topic-name').value = 'Four-day week';
    $('new-topic-name').dispatchEvent(new win.Event('input'));
    $<HTMLInputElement>('new-side-con').value = 'it squeezes the same work into less time';
    await submit('new-topic-form');
    assert.deepEqual(sent(IPC_CHANNELS.topicsCreate), [['Four-day week', 'auto']]);
    assert.equal($('compile-tab-panel').hidden, false);
    assert.equal(doc.activeElement, $('compile-title'));
    assert.deepEqual(sent(IPC_CHANNELS.compileStart), [['Four-day week', { mode: 'auto', proStance: null, conStance: 'it squeezes the same work into less time' }]]);
    assert.equal($('compile-progress').hidden, false);
    assert.equal($('compile-cancel').hidden, false);
    assert.equal($('header-library').hidden, false);
    assert.deepEqual(errors, []);
  });

  it('start screen: with no key it creates the topic but does not build, and offers Settings', async () => {
    const { $, win, submit, sent, click } = await boot(view({ configured: false }));
    $<HTMLInputElement>('new-topic-name').value = 'Office plants';
    $('new-topic-name').dispatchEvent(new win.Event('input'));
    await submit('new-topic-form');
    assert.equal($('compile-tab-panel').hidden, false);
    assert.deepEqual(sent(IPC_CHANNELS.compileStart), []);
    assert.match($('compile-blocked').textContent ?? '', /No API key is set/);
    await click('compile-open-settings');
    assert.equal($('settings-view').hidden, false);
  });

  it('start screen: own files opens Sources and building to add files, without building', async () => {
    const { $, win, submit, sent, doc } = await boot(view({ configured: true }));
    const manual = doc.querySelector('input[name="mode"][value="manual"]') as HTMLInputElement;
    manual.checked = true;
    manual.dispatchEvent(new win.Event('change'));
    $<HTMLInputElement>('new-topic-name').value = 'Team offsite';
    $('new-topic-name').dispatchEvent(new win.Event('input'));
    await submit('new-topic-form');
    assert.deepEqual(sent(IPC_CHANNELS.topicsCreate), [['Team offsite', 'manual']]);
    assert.equal($('compile-tab-panel').hidden, false);
    assert.equal($('compile-manual').hidden, false);
    assert.deepEqual(sent(IPC_CHANNELS.compileStart), []);
    assert.match($('compile-blocked').textContent ?? '', /Add at least one source file/);
  });

  it('Your topics: opening a topic moves keyboard focus to its question', async () => {
    const { $, win, submit, doc } = await boot(view({ configured: true }));
    const manual = doc.querySelector('input[name="mode"][value="manual"]') as HTMLInputElement;
    manual.checked = true;
    manual.dispatchEvent(new win.Event('change'));
    $<HTMLInputElement>('new-topic-name').value = 'Team offsite';
    $('new-topic-name').dispatchEvent(new win.Event('input'));
    await submit('new-topic-form');
    $('header-library').click();
    await settle();
    assert.equal($('home-view').hidden, false);
    const item = doc.querySelector('.topic-item[data-topic="Team offsite"]') as HTMLButtonElement;
    item.focus();
    item.click();
    await settle();
    assert.equal($('topic-view').hidden, false);
    assert.equal(doc.activeElement, $('split-question'));
  });
});
