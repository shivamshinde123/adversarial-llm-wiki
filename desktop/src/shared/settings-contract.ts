/**
 * Settings shapes and validators shared by the preload, the main process and
 * the renderer. Plain TypeScript with no Electron imports.
 *
 * The API key travels in one direction only: from the password field to the
 * main process. Nothing the main process returns carries it; the renderer
 * only learns `apiKey.configured`. `parseSettingsView` rebuilds every reply
 * from the known fields, so an unexpected field can never reach the page.
 */
import { IpcValidationError } from './ipc-contract.ts';

/**
 * The model used when the owner has not chosen another: Claude Opus 4.6 by its
 * OpenRouter catalog id. Same value as `DEFAULT_MODEL` in the Python `llm.py`.
 */
export const DEFAULT_MODEL = 'anthropic/claude-opus-4.6';

/**
 * Same rule as the helper's `configure` (`docs/sidecar-protocol.md`): an
 * OpenRouter model id such as `anthropic/claude-opus-4.6`, `author/slug:variant`
 * or a `~author/slug-latest` alias.
 */
export const MODEL_PATTERN = /^[A-Za-z0-9~][A-Za-z0-9._:@/-]{0,127}$/;

/**
 * Same rule as the helper's `configure`: OpenRouter keys (`sk-or-v1-...`) are
 * letters, digits, `-` and `_`. Checked before the key leaves the page.
 */
export const API_KEY_PATTERN = /^[A-Za-z0-9_-]{20,512}$/;

/**
 * Anthropic keys start with this. The app now uses OpenRouter only, so such a
 * key is refused when typed and dropped when found in storage; it is never
 * sent anywhere.
 */
export const ANTHROPIC_KEY_PREFIX = 'sk-ant-';

/** True when a typed or stored value is an Anthropic key. */
export function isAnthropicKey(value: unknown): boolean {
  return typeof value === 'string' && value.trim().startsWith(ANTHROPIC_KEY_PREFIX);
}

/** Longest workspace path accepted (the helper's own limit). */
export const MAX_PATH_LENGTH = 4096;

export type WorkspaceChoice = 'default' | 'browse';

export type KeyTestOutcome = 'valid' | 'invalid' | 'network' | 'rate_limited' | 'missing' | 'unavailable' | 'error';

const KEY_TEST_OUTCOMES: ReadonlySet<string> = new Set<KeyTestOutcome>([
  'valid',
  'invalid',
  'network',
  'rate_limited',
  'missing',
  'unavailable',
  'error',
]);

export interface SettingsView {
  /**
   * Whether a key is set. The key itself never leaves the main process.
   * `anthropicKeyRemoved` is true when a key saved before the switch to
   * OpenRouter (an Anthropic key) was found and deleted at start-up, until
   * a new key is set or removed.
   */
  readonly apiKey: { readonly configured: boolean; readonly anthropicKeyRemoved: boolean };
  /**
   * Whether a key can be saved encrypted on this machine. When it cannot
   * (no OS-backed encryption, or Linux's `basic_text` store), a key is kept
   * in memory for this session only and `warning` says so.
   */
  readonly storage: { readonly persistent: boolean; readonly warning: string | null };
  readonly workspace: {
    /** The folder the owner chose, or null before the first run is finished. */
    readonly path: string | null;
    /** Where the topics live: `<workspace>/topics`, or the chosen CLI `topics` folder itself. */
    readonly topicsDir: string | null;
    /** The default offered on first run (`Documents\Adversarial Wiki`). */
    readonly defaultPath: string;
  };
  readonly model: { readonly value: string; readonly isDefault: boolean; readonly defaultValue: string };
  /** True until a workspace has been chosen. */
  readonly firstRun: boolean;
  readonly appVersion: string;
}

export interface WorkspaceChoiceResult {
  /** False when the owner cancelled the folder picker. */
  readonly changed: boolean;
  readonly settings: SettingsView;
}

export interface KeyTestResult {
  readonly outcome: KeyTestOutcome;
  /** Plain text for the owner; never upstream error text. */
  readonly message: string;
}

/** Trims a typed or pasted key; returns null unless it is a well-formed key that is not an Anthropic key. */
export function normalizeApiKey(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const key = value.trim();
  return API_KEY_PATTERN.test(key) && !isAnthropicKey(key) ? key : null;
}

/** Trims a model id; '' means "use the default". Returns null when malformed. */
export function normalizeModel(value: unknown): string | null {
  if (value === null) return '';
  if (typeof value !== 'string') return null;
  const model = value.trim();
  if (model === '') return '';
  return MODEL_PATTERN.test(model) ? model : null;
}

export function parseSetApiKeyArgs(args: readonly unknown[]): string {
  if (args.length !== 1) throw new IpcValidationError('Expected exactly one argument');
  const key = normalizeApiKey(args[0]);
  // The message never includes the value.
  if (key === null) throw new IpcValidationError('Malformed API key');
  return key;
}

/** Returns the model id, or null to go back to the default. */
export function parseSetModelArgs(args: readonly unknown[]): string | null {
  if (args.length !== 1) throw new IpcValidationError('Expected exactly one argument');
  const model = normalizeModel(args[0]);
  if (model === null) throw new IpcValidationError('Malformed model id');
  return model === '' ? null : model;
}

export function parseChooseWorkspaceArgs(args: readonly unknown[]): WorkspaceChoice {
  if (args.length !== 1 || (args[0] !== 'default' && args[0] !== 'browse')) {
    throw new IpcValidationError("Expected 'default' or 'browse'");
  }
  return args[0];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const isStringOrNull = (value: unknown): value is string | null => value === null || typeof value === 'string';

/** Validates a settings reply and copies only the known fields. */
export function parseSettingsView(value: unknown): SettingsView {
  const fail = (): never => {
    throw new IpcValidationError('Malformed settings');
  };
  if (!isRecord(value)) return fail();
  const { apiKey, storage, workspace, model, firstRun, appVersion } = value;
  if (
    !isRecord(apiKey) ||
    typeof apiKey['configured'] !== 'boolean' ||
    typeof apiKey['anthropicKeyRemoved'] !== 'boolean'
  ) {
    return fail();
  }
  if (!isRecord(storage) || typeof storage['persistent'] !== 'boolean' || !isStringOrNull(storage['warning'])) return fail();
  if (
    !isRecord(workspace) ||
    !isStringOrNull(workspace['path']) ||
    !isStringOrNull(workspace['topicsDir']) ||
    typeof workspace['defaultPath'] !== 'string'
  ) {
    return fail();
  }
  if (
    !isRecord(model) ||
    typeof model['value'] !== 'string' ||
    typeof model['isDefault'] !== 'boolean' ||
    typeof model['defaultValue'] !== 'string'
  ) {
    return fail();
  }
  if (typeof firstRun !== 'boolean' || typeof appVersion !== 'string') return fail();
  return Object.freeze({
    apiKey: Object.freeze({ configured: apiKey['configured'], anthropicKeyRemoved: apiKey['anthropicKeyRemoved'] }),
    storage: Object.freeze({ persistent: storage['persistent'], warning: storage['warning'] }),
    workspace: Object.freeze({
      path: workspace['path'],
      topicsDir: workspace['topicsDir'],
      defaultPath: workspace['defaultPath'],
    }),
    model: Object.freeze({ value: model['value'], isDefault: model['isDefault'], defaultValue: model['defaultValue'] }),
    firstRun,
    appVersion,
  });
}

export function parseWorkspaceChoiceResult(value: unknown): WorkspaceChoiceResult {
  if (!isRecord(value) || typeof value['changed'] !== 'boolean') {
    throw new IpcValidationError('Malformed workspace result');
  }
  return Object.freeze({ changed: value['changed'], settings: parseSettingsView(value['settings']) });
}

export function parseKeyTestResult(value: unknown): KeyTestResult {
  if (
    !isRecord(value) ||
    typeof value['outcome'] !== 'string' ||
    !KEY_TEST_OUTCOMES.has(value['outcome']) ||
    typeof value['message'] !== 'string'
  ) {
    throw new IpcValidationError('Malformed key test result');
  }
  return Object.freeze({ outcome: value['outcome'] as KeyTestOutcome, message: value['message'] });
}
