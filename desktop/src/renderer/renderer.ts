/**
 * Renderer entry. Runs sandboxed with no Node access; it reaches the main
 * process only through `window.wiki`.
 *
 * Screens: the first-run flow (workspace, then an optional key); the start
 * screen with the topic library (`library.ts`); a topic's Both sides view
 * (`split-view.ts`) and, one click from it, Both wikis (`library.ts`),
 * Sources and building (`compile-screen.ts`), Past debates
 * (`debate-screen.ts`) and Check for issues (`health-screen.ts`); and
 * Settings. The header offers All topics, Rebuild (opens Sources and
 * building) and Settings. There is no Export, because neither the app nor
 * the CLI has an export feature (decided in issue #51).
 * Every dynamic value is written with `textContent`, never as HTML; wiki
 * and debate markdown reach the page only as the sanitized fragment from
 * `wiki-markdown.ts`.
 *
 * The API key is read from a password field, the field is cleared at once,
 * and the key is handed to the main process. Nothing sends it back: the
 * page only learns whether a key is configured.
 */
import {
  isAnthropicKey,
  normalizeApiKey,
  normalizeModel,
  type KeyTestResult,
  type SettingsView,
} from '../shared/settings-contract.ts';
import type { WikiApi } from '../shared/renderer-api.ts';
import type { TopicDetail } from '../shared/topics-contract.ts';
import { CompileScreen } from './compile-screen.ts';
import { DebateScreen } from './debate-screen.ts';
import { HealthScreen } from './health-screen.ts';
import { Library, type LayoutStore } from './library.ts';
import { SplitView } from './split-view.ts';
import { createWikiRenderer, routeLinkClick } from './wiki-markdown.ts';

declare global {
  interface Window {
    readonly wiki: WikiApi;
  }
}

const GENERIC_FAILURE = 'That did not work. Open the logs from Settings for details.';
const BAD_KEY = 'That does not look like an OpenRouter API key. Keys start with "sk-or-" and contain only letters, digits, "-" and "_".';
const ANTHROPIC_KEY =
  'That is an Anthropic key. Adversarial Wiki now uses OpenRouter, and Anthropic keys no longer work: create a key at openrouter.ai/keys.';

function element<T extends HTMLElement>(id: string, type: new () => T): T {
  const found = document.getElementById(id);
  if (!(found instanceof type)) throw new Error(`Missing element #${id}`);
  return found;
}

const ui = {
  status: element('status', HTMLParagraphElement),
  openSettings: element('open-settings', HTMLButtonElement),
  headerLibrary: element('header-library', HTMLButtonElement),
  homeOpenSettings: element('home-open-settings', HTMLButtonElement),
  settingsTitle: element('settings-title', HTMLHeadingElement),
  headerRebuild: element('header-rebuild', HTMLButtonElement),
  home: element('home-view', HTMLDivElement),
  homeKeyNotice: element('home-key-notice', HTMLDivElement),
  firstRun: element('first-run-view', HTMLElement),
  firstRunWorkspace: element('first-run-workspace', HTMLElement),
  firstRunDefaultPath: element('first-run-default-path', HTMLElement),
  firstRunUseDefault: element('first-run-use-default', HTMLButtonElement),
  firstRunBrowse: element('first-run-browse', HTMLButtonElement),
  firstRunWorkspaceMessage: element('first-run-workspace-message', HTMLParagraphElement),
  firstRunKey: element('first-run-key', HTMLElement),
  firstRunStorageWarning: element('first-run-storage-warning', HTMLParagraphElement),
  firstRunKeyForm: element('first-run-key-form', HTMLFormElement),
  firstRunKeyInput: element('first-run-key-input', HTMLInputElement),
  firstRunSkip: element('first-run-skip', HTMLButtonElement),
  firstRunKeyMessage: element('first-run-key-message', HTMLParagraphElement),
  settings: element('settings-view', HTMLElement),
  settingsBack: element('settings-back', HTMLButtonElement),
  keyState: element('key-state', HTMLParagraphElement),
  storageWarning: element('storage-warning', HTMLParagraphElement),
  keyForm: element('key-form', HTMLFormElement),
  keyInputLabel: element('key-input-label', HTMLLabelElement),
  keyInput: element('key-input', HTMLInputElement),
  keySave: element('key-save', HTMLButtonElement),
  keyTest: element('key-test', HTMLButtonElement),
  keyRemove: element('key-remove', HTMLButtonElement),
  keyMessage: element('key-message', HTMLParagraphElement),
  workspacePath: element('workspace-path', HTMLElement),
  topicsPath: element('topics-path', HTMLElement),
  workspaceBrowse: element('workspace-browse', HTMLButtonElement),
  workspaceDefault: element('workspace-default', HTMLButtonElement),
  workspaceMessage: element('workspace-message', HTMLParagraphElement),
  modelForm: element('model-form', HTMLFormElement),
  modelInput: element('model-input', HTMLInputElement),
  modelDefault: element('model-default', HTMLButtonElement),
  modelMessage: element('model-message', HTMLParagraphElement),
  appVersion: element('app-version', HTMLSpanElement),
  openLogs: element('open-logs', HTMLButtonElement),
  logsMessage: element('logs-message', HTMLParagraphElement),
};

type View = 'home' | 'first-run' | 'settings';

let current: SettingsView | null = null;

/** localStorage, or null where it is unavailable; it only remembers the wiki layout. */
function layoutStore(): LayoutStore | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

// Sources and building, Past debates and Check for issues follow whichever topic the library shows.
let compileScreen: CompileScreen | null = null;
let debateScreen: DebateScreen | null = null;
let healthScreen: HealthScreen | null = null;
let splitView: SplitView | null = null;
/** The topic the library shows, for the header's Rebuild. */
let openTopic: TopicDetail | null = null;
let currentView: View | null = null;
const wikiRenderer = createWikiRenderer(window);

const library = new Library({
  document,
  api: window.wiki,
  renderer: wikiRenderer,
  storage: layoutStore(),
  onTopicShown: (topic) => {
    openTopic = topic;
    renderHeader();
    splitView?.show(topic);
    compileScreen?.show(topic);
    debateScreen?.show(topic);
    healthScreen?.show(topic);
  },
  onSectionShown: (section) => healthScreen?.setVisible(section === 'health'),
  // A topic made on the start screen opens on Sources and building. Web research
  // starts building at once when it can; otherwise the screen says what is missing.
  onCreated: async (created) => {
    library.selectSection('compile', true);
    if (created.mode !== 'auto') return;
    compileScreen?.setSideDescriptions(created.name, created.proStance, created.conStance);
    if (compileScreen !== null && compileScreen.blockedReason() === null) await compileScreen.start();
  },
});

compileScreen = new CompileScreen({
  document,
  api: window.wiki,
  online: () => navigator.onLine,
  // A finished compile changes the wikis, the mode and the sidebar: reload all of it.
  onCompiled: () => library.reload(),
  onSourcesChanged: (topic) => library.refreshTopic(topic),
  openSettings: () => openSettings(),
});
/** Rebuild and the build actions of the Both sides view open Sources and building. */
function openCompile(): void {
  library.selectSection('compile', true);
}
debateScreen = new DebateScreen({
  document,
  api: window.wiki,
  renderer: wikiRenderer,
  online: () => navigator.onLine,
  onRunChange: (topic, running) => splitView?.debateRunChanged(topic, running),
});
splitView = new SplitView({
  document,
  api: window.wiki,
  renderer: wikiRenderer,
  online: () => navigator.onLine,
  openCompile,
  onDebateSaved: (topic, debate) => debateScreen?.debateSaved(topic, debate),
  runningElsewhere: (topic) => debateScreen?.isRunning(topic) ?? false,
});
// The checks are offline and need no key, so Check for issues takes neither the online state nor the key.
healthScreen = new HealthScreen({
  document,
  api: window.wiki,
  // An issue's "Go to page" shows its page on the Both wikis screen, on that side.
  openPage: (side, page) => {
    library.selectSection('wiki', true);
    library.selectTab(side);
    void library.openPage(side, page);
  },
  onChecked: (topic, status) => library.setLintStatus(topic, status),
});
window.addEventListener('online', () => {
  compileScreen?.setOnline(true);
  debateScreen?.setOnline(true);
  splitView?.setOnline(true);
});
window.addEventListener('offline', () => {
  compileScreen?.setOnline(false);
  debateScreen?.setOnline(false);
  splitView?.setOnline(false);
});

/**
 * All topics shows while a topic (or its loading or error message) is open;
 * Rebuild only with a topic open, and it says Build for a topic never built.
 */
function renderHeader(): void {
  const topic = openTopic;
  ui.headerLibrary.hidden = currentView !== 'home' || !library.showingTopic;
  ui.headerRebuild.hidden = currentView !== 'home' || topic === null;
  ui.headerRebuild.textContent = topic !== null && !topic.compiled.pro && !topic.compiled.con ? 'Build' : 'Rebuild';
}

function show(view: View): void {
  currentView = view;
  ui.home.hidden = view !== 'home';
  ui.firstRun.hidden = view !== 'first-run';
  ui.settings.hidden = view !== 'settings';
  ui.openSettings.hidden = view !== 'home';
  renderHeader();
  // The workspace may have changed, or the CLI may have added topics.
  if (view === 'home') void library.reload();
}

function say(target: HTMLElement, text: string, tone: 'ok' | 'error' | 'info' = 'info'): void {
  target.textContent = text;
  target.dataset['tone'] = tone;
}

/** Disables the buttons while a request runs, so a double click cannot send it twice. */
async function busy<T>(buttons: readonly HTMLButtonElement[], run: () => Promise<T>): Promise<T> {
  for (const button of buttons) button.disabled = true;
  try {
    return await run();
  } finally {
    for (const button of buttons) button.disabled = false;
    render();
  }
}

function showWarning(target: HTMLParagraphElement, settings: SettingsView): void {
  target.hidden = settings.storage.warning === null;
  target.textContent = settings.storage.warning ?? '';
}

function render(): void {
  const settings = current;
  if (settings === null) return;
  ui.homeKeyNotice.hidden = settings.apiKey.configured;
  compileScreen?.setKeyConfigured(settings.apiKey.configured);
  debateScreen?.setKeyConfigured(settings.apiKey.configured);
  splitView?.setKeyConfigured(settings.apiKey.configured);
  ui.firstRunDefaultPath.textContent = settings.workspace.defaultPath;
  showWarning(ui.firstRunStorageWarning, settings);
  showWarning(ui.storageWarning, settings);

  const configured = settings.apiKey.configured;
  ui.keyState.textContent = configured
    ? settings.storage.persistent
      ? 'A key is set and saved encrypted.'
      : 'A key is set for this session only.'
    : settings.apiKey.anthropicKeyRemoved
      ? 'No key is set. The saved Anthropic key was removed: Adversarial Wiki now uses OpenRouter, so enter an OpenRouter key.'
      : 'No key is set.';
  ui.keyInputLabel.textContent = configured ? 'Replace the key' : 'API key';
  ui.keySave.textContent = configured ? 'Replace key' : 'Save key';
  ui.keyTest.disabled = !configured;
  ui.keyRemove.disabled = !configured;

  ui.workspacePath.textContent = settings.workspace.path ?? 'not chosen';
  ui.topicsPath.textContent = settings.workspace.topicsDir ?? 'not chosen';
  if (document.activeElement !== ui.modelInput) ui.modelInput.value = settings.model.value;
  ui.modelInput.placeholder = settings.model.defaultValue;
  ui.modelDefault.textContent = `Use the default (${settings.model.defaultValue})`;
  ui.modelDefault.disabled = settings.model.isDefault;
  ui.appVersion.textContent = settings.appVersion;
}

function update(settings: SettingsView): void {
  current = settings;
  render();
}

/** Reads the key, clears the field at once, and sends it. Resolves whether it was saved. */
async function submitKey(input: HTMLInputElement, message: HTMLParagraphElement): Promise<boolean> {
  const anthropic = isAnthropicKey(input.value);
  const key = normalizeApiKey(input.value);
  input.value = '';
  if (key === null) {
    say(message, anthropic ? ANTHROPIC_KEY : BAD_KEY, 'error');
    return false;
  }
  try {
    update(await window.wiki.settings.setApiKey(key));
    const persisted = current?.storage.persistent === true;
    say(message, persisted ? 'Key saved.' : 'Key set for this session only; it was not saved.', 'ok');
    return true;
  } catch {
    say(message, GENERIC_FAILURE, 'error');
    return false;
  }
}

function testMessage(result: KeyTestResult): void {
  say(ui.keyMessage, result.message, result.outcome === 'valid' ? 'ok' : 'error');
}

function wireFirstRun(): void {
  const chooseWorkspace = (choice: 'default' | 'browse') =>
    busy([ui.firstRunUseDefault, ui.firstRunBrowse], async () => {
      try {
        const result = await window.wiki.settings.chooseWorkspace(choice);
        update(result.settings);
        if (!result.changed) return;
        ui.firstRunWorkspace.hidden = true;
        ui.firstRunKey.hidden = false;
        if (result.settings.apiKey.configured) finishFirstRun();
        else ui.firstRunKeyInput.focus();
      } catch {
        say(ui.firstRunWorkspaceMessage, GENERIC_FAILURE, 'error');
      }
    });
  ui.firstRunUseDefault.addEventListener('click', () => void chooseWorkspace('default'));
  ui.firstRunBrowse.addEventListener('click', () => void chooseWorkspace('browse'));

  ui.firstRunKeyForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void busy([ui.firstRunSkip], async () => {
      if (await submitKey(ui.firstRunKeyInput, ui.firstRunKeyMessage)) finishFirstRun();
    });
  });
  ui.firstRunSkip.addEventListener('click', () => {
    ui.firstRunKeyInput.value = '';
    finishFirstRun();
  });
}

function finishFirstRun(): void {
  show('home');
}

function openSettings(): void {
  for (const message of [ui.keyMessage, ui.workspaceMessage, ui.modelMessage, ui.logsMessage]) say(message, '');
  show('settings');
  ui.settingsTitle.focus();
}

function wireSettings(): void {
  ui.headerLibrary.addEventListener('click', () => {
    library.showStart(true);
    renderHeader();
  });
  ui.headerRebuild.addEventListener('click', () => {
    if (openTopic !== null) openCompile();
  });
  ui.openSettings.addEventListener('click', openSettings);
  ui.homeOpenSettings.addEventListener('click', openSettings);
  ui.settingsBack.addEventListener('click', () => {
    ui.keyInput.value = '';
    show('home');
    ui.openSettings.focus();
  });

  const keyButtons = [ui.keySave, ui.keyTest, ui.keyRemove];
  ui.keyForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void busy(keyButtons, () => submitKey(ui.keyInput, ui.keyMessage));
  });
  ui.keyTest.addEventListener('click', () =>
    void busy(keyButtons, async () => {
      say(ui.keyMessage, 'Checking the key with OpenRouter…');
      try {
        testMessage(await window.wiki.settings.testApiKey());
      } catch {
        say(ui.keyMessage, GENERIC_FAILURE, 'error');
      }
    }),
  );
  ui.keyRemove.addEventListener('click', () =>
    void busy(keyButtons, async () => {
      try {
        update(await window.wiki.settings.removeApiKey());
        say(ui.keyMessage, 'Key removed.', 'ok');
      } catch {
        say(ui.keyMessage, GENERIC_FAILURE, 'error');
      }
    }),
  );

  const workspaceButtons = [ui.workspaceBrowse, ui.workspaceDefault];
  const chooseWorkspace = (choice: 'default' | 'browse') =>
    busy(workspaceButtons, async () => {
      try {
        const result = await window.wiki.settings.chooseWorkspace(choice);
        update(result.settings);
        if (result.changed) say(ui.workspaceMessage, 'Workspace changed.', 'ok');
      } catch {
        say(ui.workspaceMessage, GENERIC_FAILURE, 'error');
      }
    });
  ui.workspaceBrowse.addEventListener('click', () => void chooseWorkspace('browse'));
  ui.workspaceDefault.addEventListener('click', () => void chooseWorkspace('default'));

  const saveModel = (value: string | null) =>
    busy([ui.modelDefault], async () => {
      const model = normalizeModel(value);
      if (model === null) {
        say(
          ui.modelMessage,
          'An OpenRouter model id looks like anthropic/claude-opus-4.6: letters, digits and . _ : @ / -, up to 128 characters.',
          'error',
        );
        return;
      }
      try {
        update(await window.wiki.settings.setModel(model === '' ? null : model));
        ui.modelInput.value = current?.model.value ?? '';
        say(ui.modelMessage, `Model set to ${current?.model.value ?? ''}.`, 'ok');
      } catch {
        say(ui.modelMessage, GENERIC_FAILURE, 'error');
      }
    });
  ui.modelForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void saveModel(ui.modelInput.value);
  });
  ui.modelDefault.addEventListener('click', () => void saveModel(null));

  ui.openLogs.addEventListener('click', () =>
    void busy([ui.openLogs], async () => {
      try {
        const { opened } = await window.wiki.app.openLogs();
        say(ui.logsMessage, opened ? '' : 'The logs folder could not be opened.', opened ? 'info' : 'error');
      } catch {
        say(ui.logsMessage, 'The logs folder could not be opened.', 'error');
      }
    }),
  );
}

async function start(): Promise<void> {
  // No link ever navigates the window. A wiki link opens its page in the
  // app; an http(s) link goes to the main process, which asks first; any
  // other link (javascript:, file:, data:, ...) does nothing.
  document.addEventListener('click', (event) => {
    const inSplit = splitView?.contains(event.target) === true;
    routeLinkClick(event, {
      // In the Both sides view a claim or citation opens the full claim
      // there; elsewhere a citation opens the cited article on Both wikis.
      openPage: (side, page) => {
        if (inSplit) {
          void splitView?.openClaimPage(side, page);
          return;
        }
        library.selectSection('wiki', library.section !== 'wiki');
        void library.openPage(side, page);
      },
      openExternal: (url) =>
        void window.wiki.shell.openExternal(url).catch(() => say(ui.status, 'That link cannot be opened.', 'error')),
    });
  });
  // Middle-click and other buttons would try to open a new window.
  document.addEventListener('auxclick', (event) => {
    const target = event.target;
    if (target instanceof Element && target.closest('a') !== null) event.preventDefault();
  });

  wireFirstRun();
  wireSettings();

  try {
    const info = await window.wiki.app.getInfo();
    say(ui.status, `Version ${info.version} · Electron ${info.electronVersion} · ${info.platform}-${info.arch}`);
  } catch {
    say(ui.status, 'The desktop shell could not reach the main process.', 'error');
    return;
  }
  try {
    update(await window.wiki.settings.get());
  } catch {
    say(ui.status, 'The settings could not be loaded. Open the logs for details.', 'error');
    return;
  }
  show(current?.firstRun === true ? 'first-run' : 'home');
}

void start();
