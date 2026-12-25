/**
 * The IPC contract between the preload bridge and the main process.
 *
 * Plain TypeScript with no Electron imports, so the same validators run in the
 * sandboxed preload, in the main process, and under `node --test`.
 */

/** Bumped whenever a channel, argument or result shape changes. */
export const IPC_CONTRACT_VERSION = 7;

export const IPC_CHANNELS = Object.freeze({
  appGetInfo: 'app:get-info',
  appOpenLogs: 'app:open-logs',
  shellOpenExternal: 'shell:open-external',
  settingsGet: 'settings:get',
  settingsSetApiKey: 'settings:set-api-key',
  settingsRemoveApiKey: 'settings:remove-api-key',
  settingsTestApiKey: 'settings:test-api-key',
  settingsChooseWorkspace: 'settings:choose-workspace',
  settingsSetModel: 'settings:set-model',
  topicsList: 'topics:list',
  topicsGet: 'topics:get',
  topicsCreate: 'topics:create',
  topicsReadPage: 'topics:read-page',
  topicsLint: 'topics:lint',
  sourcesAdd: 'sources:add',
  sourcesChoose: 'sources:choose',
  sourcesRemove: 'sources:remove',
  compileStart: 'compile:start',
  compileCancel: 'compile:cancel',
  debatesList: 'debates:list',
  debatesGet: 'debates:get',
  debatesStart: 'debates:start',
  debatesAnswer: 'debates:answer',
  debatesStop: 'debates:stop',
} as const);

/**
 * Channels the main process sends on (`webContents.send`) and the preload
 * listens to. The page never sees them: it registers a listener through
 * `window.wiki`, and the preload checks every payload first.
 */
export const IPC_EVENT_CHANNELS = Object.freeze({
  compileEvent: 'compile:event',
  debateEvent: 'debates:event',
} as const);

export type IpcEventChannel = (typeof IPC_EVENT_CHANNELS)[keyof typeof IPC_EVENT_CHANNELS];

export type IpcChannel = (typeof IPC_CHANNELS)[keyof typeof IPC_CHANNELS];

const CHANNEL_SET: ReadonlySet<string> = new Set(Object.values(IPC_CHANNELS));

export function isAllowedChannel(channel: unknown): channel is IpcChannel {
  return typeof channel === 'string' && CHANNEL_SET.has(channel);
}

/** Thrown when an IPC payload does not match the contract. */
export class IpcValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IpcValidationError';
  }
}

export interface AppInfo {
  readonly name: string;
  readonly version: string;
  readonly electronVersion: string;
  readonly platform: string;
  readonly arch: string;
  readonly packaged: boolean;
  readonly ipcContractVersion: number;
}

export interface OpenExternalResult {
  /** False when the URL was refused or the user cancelled the confirmation. */
  readonly opened: boolean;
}

/** Result of `app:open-logs`: whether the OS opened the logs folder. */
export interface OpenLogsResult {
  readonly opened: boolean;
}

/** Longest URL the shell will hand to the operating system. */
export const MAX_EXTERNAL_URL_LENGTH = 2048;

const ALLOWED_EXTERNAL_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:']);

/**
 * The scheme filter in front of `shell.openExternal`. Returns the normalized
 * URL for plain `http(s)` links with a host and no embedded credentials, and
 * null for everything else (`file:`, `javascript:`, custom handlers, UNC
 * paths, control characters, oversized input, non-strings).
 */
export function parseExternalUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_EXTERNAL_URL_LENGTH) {
    return null;
  }
  // Reject control characters and whitespace outright instead of relying on
  // the URL parser, which silently strips some of them.
  if (/[\u0000-\u0020\u007f-\u009f\\]/.test(value)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (!ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol)) {
    return null;
  }
  if (parsed.hostname === '' || parsed.username !== '' || parsed.password !== '') {
    return null;
  }
  if (parsed.href.length > MAX_EXTERNAL_URL_LENGTH) {
    return null;
  }
  return parsed.href;
}

export function parseNoArgs(args: readonly unknown[]): void {
  if (args.length !== 0) {
    throw new IpcValidationError('Expected no arguments');
  }
}

export function parseOpenExternalArgs(args: readonly unknown[]): string {
  if (args.length !== 1) {
    throw new IpcValidationError('Expected exactly one argument');
  }
  const url = parseExternalUrl(args[0]);
  if (url === null) {
    throw new IpcValidationError('Only http and https links can be opened');
  }
  return url;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validates a result before the preload hands it to the renderer. */
export function parseAppInfo(value: unknown): AppInfo {
  if (!isRecord(value)) throw new IpcValidationError('Malformed app info');
  const { name, version, electronVersion, platform, arch, packaged, ipcContractVersion } = value;
  if (
    typeof name !== 'string' ||
    typeof version !== 'string' ||
    typeof electronVersion !== 'string' ||
    typeof platform !== 'string' ||
    typeof arch !== 'string' ||
    typeof packaged !== 'boolean' ||
    typeof ipcContractVersion !== 'number'
  ) {
    throw new IpcValidationError('Malformed app info');
  }
  return Object.freeze({ name, version, electronVersion, platform, arch, packaged, ipcContractVersion });
}

export function parseOpenExternalResult(value: unknown): OpenExternalResult {
  if (!isRecord(value) || typeof value['opened'] !== 'boolean') {
    throw new IpcValidationError('Malformed open-external result');
  }
  return Object.freeze({ opened: value['opened'] });
}

export function parseOpenLogsResult(value: unknown): OpenLogsResult {
  if (!isRecord(value) || typeof value['opened'] !== 'boolean') {
    throw new IpcValidationError('Malformed open-logs result');
  }
  return Object.freeze({ opened: value['opened'] });
}
