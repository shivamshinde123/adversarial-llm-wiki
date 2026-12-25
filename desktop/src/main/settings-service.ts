/**
 * The Settings screen's logic in the main process: API key, workspace and
 * model, and keeping the Python helper configured to match.
 *
 * The key lives in this object's memory and in the encrypted blob only. It
 * goes to the helper in a `configure` request on stdin: after every helper
 * handshake (through `helperConfigureParams`, so it survives a restart) and
 * whenever it changes. Every method that answers the renderer returns a
 * `SettingsView`, which says only whether a key is configured.
 *
 * Electron-free: `main.ts` passes in the dialog, paths and helper.
 */
import { mkdir } from 'node:fs/promises';
import {
  DEFAULT_MODEL,
  isAnthropicKey,
  type KeyTestResult,
  type SettingsView,
  type WorkspaceChoice,
  type WorkspaceChoiceResult,
} from '../shared/settings-contract.ts';
import { HelperError } from './helper-process.ts';
import { describe, KeyNotPersistedError, type KeyStorageStatus, type KeyStore } from './key-store.ts';
import {
  defaultWorkspaceDir,
  EMPTY_SETTINGS,
  isUsablePath,
  topicsDirFor,
  type SettingsStore,
  type StoredSettings,
} from './settings-store.ts';

/** The part of `HelperProcess` the settings need. */
export interface HelperClient {
  /** `HelperProcess.state`; a helper that is not running or starting is configured at its next handshake. */
  readonly state?: string;
  request(method: string, params?: Record<string, unknown>): Promise<unknown>;
}

/** Helper states in which the next handshake, not a request, delivers the settings. */
const CONFIGURED_AT_NEXT_START: ReadonlySet<string> = new Set(['idle', 'backoff', 'failed', 'stopping', 'stopped']);

export interface SettingsServiceOptions {
  readonly keyStore: KeyStore;
  readonly settingsStore: SettingsStore;
  /** The running helper, or null when there is none. */
  readonly helper: () => HelperClient | null;
  /** Shows a folder picker; resolves with an absolute path, or null when cancelled. */
  readonly chooseFolder: (defaultPath: string) => Promise<string | null>;
  /** `app.getPath('documents')`. */
  readonly documentsDir: string;
  readonly appVersion: string;
  /** Main-process log. Never given the key. */
  readonly log?: (line: string) => void;
  /** Tells the log redactor about a key, as a second line of defence. */
  readonly onSecret?: (secret: string) => void;
  readonly mkdir?: (dir: string) => Promise<unknown>;
}

/** Plain messages for the Test key button. Upstream error text is never shown. */
export const KEY_TEST_MESSAGES: Readonly<Record<KeyTestResult['outcome'], string>> = Object.freeze({
  valid: 'The key works: OpenRouter accepted it.',
  invalid: 'OpenRouter rejected this key. Check that you pasted the whole key, or create a new key at openrouter.ai/keys.',
  network: 'Could not reach OpenRouter. Check your internet connection, then try again.',
  rate_limited: "OpenRouter's rate limit was reached. Wait a minute, then try again.",
  missing: 'No API key is set. Enter your key first.',
  unavailable: 'The background helper is not running, so the key could not be checked. Restart the app; if this keeps happening, open the logs.',
  error: 'The key could not be checked. Open the logs for details.',
});

const HELPER_DOWN_CODES: ReadonlySet<string> = new Set([
  'helper_unavailable',
  'helper_stopped',
  'helper_exited',
  'handshake_timeout',
  'incompatible_helper',
  'shutting_down',
]);

/** Maps a `key.check` failure to an outcome the Settings screen can show. */
export function keyTestOutcome(error: unknown): KeyTestResult['outcome'] {
  if (!(error instanceof HelperError)) return 'error';
  switch (error.code) {
    case 'invalid_api_key':
      return 'invalid';
    case 'network_error':
      return 'network';
    case 'rate_limited':
      return 'rate_limited';
    case 'missing_api_key':
      return 'missing';
    default:
      return HELPER_DOWN_CODES.has(error.code) ? 'unavailable' : 'error';
  }
}

export class SettingsService {
  readonly #options: SettingsServiceOptions;
  readonly #log: (line: string) => void;
  readonly #mkdir: (dir: string) => Promise<unknown>;
  #settings: StoredSettings = EMPTY_SETTINGS;
  #apiKey: string | null = null;
  /** A saved Anthropic-era key was found and deleted at start-up. */
  #anthropicKeyRemoved = false;
  #storage: KeyStorageStatus = { persistent: false, warning: null };
  #initialized: Promise<void> | null = null;
  /** Serializes changes, so two quick clicks cannot interleave. */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: SettingsServiceOptions) {
    this.#options = options;
    this.#log = options.log ?? (() => {});
    this.#mkdir = options.mkdir ?? ((dir) => mkdir(dir, { recursive: true }));
  }

  /** Loads settings and the saved key once. Call after the app is ready. */
  init(): Promise<void> {
    this.#initialized ??= (async () => {
      this.#settings = await this.#options.settingsStore.load();
      this.#storage = await this.#options.keyStore.status();
      let key = await this.#options.keyStore.load();
      if (key !== null && isAnthropicKey(key)) {
        // Saved before the switch to OpenRouter. It cannot work there and is
        // never sent: delete it, and let Settings ask for an OpenRouter key.
        this.#options.onSecret?.(key);
        key = null;
        this.#anthropicKeyRemoved = true;
        try {
          await this.#options.keyStore.remove();
          this.#log('settings: removed a saved Anthropic key; OpenRouter needs a new key');
        } catch (error) {
          this.#log(`settings: could not delete a saved Anthropic key: ${describe(error)}`);
        }
      }
      if (key !== null) this.#rememberKey(key);
      this.#log(
        `settings: loaded (workspace set=${this.#settings.workspaceDir !== null}, key set=${key !== null}, ` +
          `key storage persistent=${this.#storage.persistent}, model=${this.#model()})`,
      );
    })();
    return this.#initialized;
  }

  /** Parameters for the `configure` request sent after every helper handshake. */
  async helperConfigureParams(): Promise<Record<string, unknown>> {
    await this.init();
    return { api_key: this.#apiKey, model: this.#settings.model, topics_dir: this.#settings.topicsDir };
  }

  async view(): Promise<SettingsView> {
    await this.init();
    return this.#view();
  }

  setApiKey(key: string): Promise<SettingsView> {
    return this.#serialize(async () => {
      // Before anything can fail, so the log redactor already knows the key.
      this.#options.onSecret?.(key);
      // The IPC contract already refuses these; never store or send one.
      if (isAnthropicKey(key)) throw new Error('Anthropic keys are not accepted');
      let saved = false;
      if (this.#storage.persistent) {
        try {
          await this.#options.keyStore.save(key);
          saved = true;
        } catch (error) {
          if (!(error instanceof KeyNotPersistedError)) throw error;
        }
      }
      this.#rememberKey(key);
      this.#anthropicKeyRemoved = false;
      this.#log(`settings: API key set (saved encrypted=${saved})`);
      await this.#configureHelper({ api_key: key });
      return this.#view();
    });
  }

  removeApiKey(): Promise<SettingsView> {
    return this.#serialize(async () => {
      await this.#options.keyStore.remove();
      this.#apiKey = null;
      this.#anthropicKeyRemoved = false;
      this.#log('settings: API key removed');
      await this.#configureHelper({ api_key: null });
      return this.#view();
    });
  }

  async testApiKey(): Promise<KeyTestResult> {
    await this.init();
    await this.#queue.catch(() => {});
    if (this.#apiKey === null) return { outcome: 'missing', message: KEY_TEST_MESSAGES.missing };
    const helper = this.#options.helper();
    if (helper === null) return { outcome: 'unavailable', message: KEY_TEST_MESSAGES.unavailable };
    try {
      await helper.request('key.check');
      this.#log('settings: key check passed');
      return { outcome: 'valid', message: KEY_TEST_MESSAGES.valid };
    } catch (error) {
      const outcome = keyTestOutcome(error);
      this.#log(`settings: key check failed: ${error instanceof HelperError ? error.code : describe(error)}`);
      return { outcome, message: KEY_TEST_MESSAGES[outcome] };
    }
  }

  chooseWorkspace(choice: WorkspaceChoice): Promise<WorkspaceChoiceResult> {
    return this.#serialize(async () => {
      const defaultPath = this.#defaultWorkspace();
      let chosen: string | null;
      if (choice === 'default') {
        chosen = defaultPath;
      } else {
        chosen = await this.#options.chooseFolder(this.#settings.workspaceDir ?? defaultPath);
        if (chosen === null) return { changed: false, settings: this.#view() };
      }
      if (!isUsablePath(chosen)) {
        this.#log('settings: the chosen folder is not a usable absolute path');
        throw new Error('unusable workspace path');
      }
      const topicsDir = topicsDirFor(chosen);
      if (choice === 'default') await this.#mkdir(topicsDir);
      const next: StoredSettings = { ...this.#settings, workspaceDir: chosen, topicsDir };
      await this.#options.settingsStore.save(next);
      this.#settings = next;
      this.#log('settings: workspace changed');
      // Re-points the running helper; no restart.
      await this.#configureHelper({ topics_dir: topicsDir });
      return { changed: true, settings: this.#view() };
    });
  }

  setModel(model: string | null): Promise<SettingsView> {
    return this.#serialize(async () => {
      const next: StoredSettings = { ...this.#settings, model: model === DEFAULT_MODEL ? null : model };
      await this.#options.settingsStore.save(next);
      this.#settings = next;
      this.#log(`settings: model set to ${this.#model()}`);
      // null makes the helper use its default, which is DEFAULT_MODEL.
      await this.#configureHelper({ model: next.model });
      return this.#view();
    });
  }

  // -- internals --------------------------------------------------------------

  #serialize<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#queue.catch(() => {}).then(async () => {
      await this.init();
      return work();
    });
    this.#queue = run;
    return run;
  }

  #rememberKey(key: string): void {
    this.#apiKey = key;
    this.#options.onSecret?.(key);
  }

  #model(): string {
    return this.#settings.model ?? DEFAULT_MODEL;
  }

  #defaultWorkspace(): string {
    return defaultWorkspaceDir(this.#options.documentsDir);
  }

  /**
   * Sends a change to the running helper. A helper that is down gets the full
   * settings in its next handshake instead, so a failure here is only logged.
   */
  async #configureHelper(params: Record<string, unknown>): Promise<void> {
    const helper = this.#options.helper();
    if (helper === null) return;
    if (helper.state !== undefined && CONFIGURED_AT_NEXT_START.has(helper.state)) {
      this.#log(`settings: helper is ${helper.state}; the change is applied when it next starts`);
      return;
    }
    try {
      await helper.request('configure', params);
    } catch (error) {
      this.#log(
        `settings: helper configure failed (${error instanceof HelperError ? error.code : describe(error)}); ` +
          'it is applied when the helper next starts',
      );
    }
  }

  #view(): SettingsView {
    const model = this.#model();
    return {
      apiKey: { configured: this.#apiKey !== null, anthropicKeyRemoved: this.#anthropicKeyRemoved },
      storage: { persistent: this.#storage.persistent, warning: this.#storage.warning },
      workspace: {
        path: this.#settings.workspaceDir,
        topicsDir: this.#settings.topicsDir,
        defaultPath: this.#defaultWorkspace(),
      },
      model: { value: model, isDefault: this.#settings.model === null, defaultValue: DEFAULT_MODEL },
      firstRun: this.#settings.workspaceDir === null,
      appVersion: this.#options.appVersion,
    };
  }
}
