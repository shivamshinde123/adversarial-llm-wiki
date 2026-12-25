/**
 * The Sources and Compile tab's part of the IPC contract: argument
 * validators, result and event parsers, and the plain messages shown for
 * every way a compile or a source copy can fail.
 *
 * Plain TypeScript with no Electron or DOM imports, so the same code runs in
 * the renderer, in the sandboxed preload, in the main process and under
 * `node --test`.
 *
 * Every message the renderer shows for a failure comes from the tables
 * below, chosen by the main process from the helper's error code. Helper
 * error text, stack traces and filesystem paths never reach the page.
 */
import { IpcValidationError } from './ipc-contract.ts';
import {
  boundedMessage,
  parseMode,
  parseSide,
  parseSourceFileName,
  parseTopicNameArg,
  type TopicMode,
  type WikiSide,
} from './topics-contract.ts';

/** Largest source file the helper accepts (`MAX_SOURCE_BYTES`). */
export const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
/** Most files one drop or one file dialog may add. */
export const MAX_FILES_PER_ADD = 100;
/** Longest path the preload passes to the main process. */
export const MAX_SOURCE_PATH_LENGTH = 4096;
/** Longest stance description the helper accepts (`MAX_STANCE_CHARS`). */
export const MAX_STANCE_LENGTH = 2000;
/**
 * The compiler uses only the first 12,000 characters of a side's combined
 * sources (`compiler._SOURCE_CHAR_LIMIT`). The app says so; it does not
 * change the behaviour.
 */
export const SOURCE_CHAR_LIMIT = 12_000;
/** Longest event text passed to the renderer. */
const MAX_EVENT_TEXT = 1000;
/** Longest file name shown for a rejected item. */
const MAX_DISPLAY_NAME = 200;

// -- sources ---------------------------------------------------------------------

export type SourceRejection =
  | 'directory'
  | 'symlink'
  | 'not_a_file'
  | 'extension'
  | 'name'
  | 'too_large'
  | 'not_text'
  | 'bad_url_list'
  | 'exists'
  | 'busy'
  | 'unreadable'
  | 'too_many';

export const SOURCE_REJECTIONS: readonly SourceRejection[] = Object.freeze([
  'directory',
  'symlink',
  'not_a_file',
  'extension',
  'name',
  'too_large',
  'not_text',
  'bad_url_list',
  'exists',
  'busy',
  'unreadable',
  'too_many',
]);

export const SOURCE_REJECTION_MESSAGES: Readonly<Record<SourceRejection, string>> = Object.freeze({
  directory: 'Folders cannot be added. Drop the files inside it instead.',
  symlink: 'Links and shortcuts cannot be added. Drop the file they point to instead.',
  not_a_file: 'Only ordinary files can be added.',
  extension: 'Only .md, .txt and .url files can be added.',
  name: 'This file name cannot be used. Rename the file (no leading dot, no : * ? " < > |, not a Windows device name such as CON) and try again.',
  too_large: 'This file is larger than 8 MiB.',
  not_text: 'This file is not UTF-8 text.',
  bad_url_list:
    'A .url source must list one http:// or https:// address per line (blank lines and lines starting with # are skipped). Windows Internet Shortcut files are not supported.',
  exists: 'A source with this name is already on this side. Remove it first to replace it.',
  busy: 'This topic is compiling. Add sources when the compile has finished.',
  unreadable: 'This file could not be read.',
  too_many: `At most ${MAX_FILES_PER_ADD} files can be added at once.`,
});

export interface RejectedSource {
  /** The dropped file's name, for display only. */
  readonly name: string;
  readonly reason: SourceRejection;
}

export interface AddedSource {
  readonly filename: string;
  readonly size: number;
}

export type AddSourcesResult =
  | { readonly found: true; readonly added: readonly AddedSource[]; readonly rejected: readonly RejectedSource[] }
  | { readonly found: false };

export type RemoveSourceResult =
  | { readonly found: true; readonly removed: true }
  | { readonly found: true; readonly removed: false; readonly reason: 'missing' | 'busy' }
  | { readonly found: false };

// -- compile -----------------------------------------------------------------------

export interface CompileRequest {
  readonly mode: TopicMode;
  /** Auto mode only; null uses the default stance. */
  readonly proStance: string | null;
  readonly conStance: string | null;
}

/** What happened to one side, as the helper's side outcomes say. */
export type SideOutcome = 'compiled' | 'no_sources' | 'no_search_results' | 'no_content';

export type CompileFailure =
  | 'missing_key'
  | 'invalid_key'
  | 'rate_limited'
  | 'network'
  | 'offline'
  | 'no_search_results'
  | 'no_source_content'
  | 'no_sources'
  | 'busy'
  | 'cancelled'
  | 'swap_failed'
  | 'model_error'
  | 'helper_unavailable'
  | 'helper_restarted'
  | 'not_found'
  | 'error';

export const COMPILE_FAILURES: readonly CompileFailure[] = Object.freeze([
  'missing_key',
  'invalid_key',
  'rate_limited',
  'network',
  'offline',
  'no_search_results',
  'no_source_content',
  'no_sources',
  'busy',
  'cancelled',
  'swap_failed',
  'model_error',
  'helper_unavailable',
  'helper_restarted',
  'not_found',
  'error',
]);

/** One plain sentence or two per failure. No codes beyond the HTTP status a user may search for. */
export const COMPILE_MESSAGES: Readonly<Record<CompileFailure, string>> = Object.freeze({
  missing_key: 'No API key is set. Add your OpenRouter API key in Settings, then compile again.',
  invalid_key:
    'OpenRouter rejected the API key (401). Check the key in Settings, or create a new key at openrouter.ai/keys.',
  rate_limited: "OpenRouter's rate limit was reached (429). Wait a minute, then compile again.",
  network: 'Could not reach OpenRouter. Check your internet connection, then compile again.',
  offline: 'You are offline. Compiling needs an internet connection.',
  no_search_results:
    'The web search found nothing, so no wiki was compiled. The free search service limits how often it can be used: wait a few minutes and try again, reword the stances, or use a manual topic with your own sources.',
  no_source_content:
    'The web search found pages, but none of them could be read, so no wiki was compiled. Try again later, or use a manual topic with your own sources.',
  no_sources: 'There are no source files yet. Add .md, .txt or .url files to the Pro or Con side, then compile.',
  busy: 'This topic is already being compiled, in this app or from the command line. Wait for that to finish, then try again.',
  cancelled: 'Compile cancelled.',
  swap_failed:
    'A new wiki was built but could not replace the old one, usually because a file in the wiki folder is open in another program. Close it, then compile again.',
  model_error: 'A model request through OpenRouter failed, so the compile stopped. Check the model id in Settings, or try again later.',
  helper_unavailable:
    'The background helper is not running, so the compile could not run. Restart the app; if this keeps happening, open the logs from Settings.',
  helper_restarted:
    'The background helper stopped unexpectedly during the compile. Try again; if this keeps happening, open the logs from Settings.',
  not_found: 'This topic no longer exists. It may have been renamed or deleted outside the app.',
  error: 'The compile failed. Open the logs from Settings for details.',
});

/** Shown for a side that compiled, or did not, in a compile that succeeded overall. */
export const SIDE_OUTCOME_MESSAGES: Readonly<Record<SideOutcome, string>> = Object.freeze({
  compiled: 'Compiled.',
  no_sources: 'Skipped: no source files.',
  no_search_results: 'Not compiled: the web search found nothing. Its previous wiki was kept. Try again in a few minutes.',
  no_content: 'Not compiled: none of the search results could be read. Its previous wiki was kept.',
});

export type CompileResult =
  | {
      readonly ok: true;
      readonly sides: { readonly pro: SideOutcome; readonly con: SideOutcome };
    }
  | {
      readonly ok: false;
      readonly reason: CompileFailure;
      readonly message: string;
      /**
       * Sides whose new wiki had already replaced the old one when the
       * compile stopped. Every other side keeps its previous wiki.
       */
      readonly replaced: readonly WikiSide[];
      /** Side outcomes, when the helper reported them (no search results). */
      readonly sides: { readonly pro: SideOutcome; readonly con: SideOutcome } | null;
    };

export type CancelCompileResult = { readonly cancelling: boolean };

// -- events ------------------------------------------------------------------------

export type CompileEventKind = 'stage' | 'progress' | 'warning' | 'log';

/** One step of a running compile, forwarded from the helper's job events. */
export interface CompileEvent {
  readonly topic: string;
  readonly kind: CompileEventKind;
  readonly side: WikiSide | null;
  /** Stable step name for `stage` and `progress` (`compile`, `fetch`, `done`, ...). */
  readonly name: string | null;
  /** The line the CLI would print, for `stage`, `warning` and `log`. Untrusted: may quote fetched URLs. */
  readonly message: string | null;
  readonly current: number | null;
  readonly total: number | null;
}

// -- argument validators (preload and main) ---------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exactly(args: readonly unknown[], count: number): void {
  if (args.length !== count) {
    throw new IpcValidationError(`Expected exactly ${count} argument${count === 1 ? '' : 's'}`);
  }
}

/** The path of a dropped file, as the preload resolved it. Checked again (lstat) by main. */
export function parseSourcePath(value: unknown): string {
  if (typeof value !== 'string' || value === '' || value.length > MAX_SOURCE_PATH_LENGTH || value.includes('\u0000')) {
    throw new IpcValidationError('Expected a file path');
  }
  return value;
}

export function parseAddSourcesArgs(args: readonly unknown[]): { topic: string; side: WikiSide; paths: string[] } {
  exactly(args, 3);
  const topic = parseTopicNameArg(args[0]);
  const side = parseSide(args[1]);
  const paths = args[2];
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > MAX_FILES_PER_ADD) {
    throw new IpcValidationError(`Expected 1 to ${MAX_FILES_PER_ADD} file paths`);
  }
  return { topic, side, paths: paths.map(parseSourcePath) };
}

export function parseChooseSourcesArgs(args: readonly unknown[]): { topic: string; side: WikiSide } {
  exactly(args, 2);
  return { topic: parseTopicNameArg(args[0]), side: parseSide(args[1]) };
}

export function parseRemoveSourceArgs(args: readonly unknown[]): { topic: string; side: WikiSide; filename: string } {
  exactly(args, 3);
  const topic = parseTopicNameArg(args[0]);
  const side = parseSide(args[1]);
  const filename = parseSourceFileName(args[2]);
  if (filename === null) throw new IpcValidationError('Invalid source file name');
  return { topic, side, filename };
}

/** A stance: trimmed, null when empty, at most 2,000 characters, no control characters but newlines and tabs. */
export function normalizeStance(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw new IpcValidationError('Expected a stance or null');
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if ([...trimmed].length > MAX_STANCE_LENGTH) {
    throw new IpcValidationError(`A stance is at most ${MAX_STANCE_LENGTH} characters`);
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(trimmed)) {
    throw new IpcValidationError('A stance must not contain control characters');
  }
  return trimmed;
}

export function parseCompileRequest(value: unknown): CompileRequest {
  if (!isRecord(value)) throw new IpcValidationError('Expected a compile request');
  for (const key of Object.keys(value)) {
    if (key !== 'mode' && key !== 'proStance' && key !== 'conStance') {
      throw new IpcValidationError('Unknown compile option');
    }
  }
  const mode = parseMode(value['mode']);
  const proStance = normalizeStance(value['proStance']);
  const conStance = normalizeStance(value['conStance']);
  if (mode === 'manual' && (proStance !== null || conStance !== null)) {
    throw new IpcValidationError('Stances apply to auto mode only');
  }
  return Object.freeze({ mode, proStance, conStance });
}

export function parseStartCompileArgs(args: readonly unknown[]): { topic: string; request: CompileRequest } {
  exactly(args, 2);
  return { topic: parseTopicNameArg(args[0]), request: parseCompileRequest(args[1]) };
}

export function parseCancelCompileArgs(args: readonly unknown[]): string {
  exactly(args, 1);
  return parseTopicNameArg(args[0]);
}

// -- result parsers (preload, and main for its own replies) -------------------------

function malformed(what: string): never {
  throw new IpcValidationError(`Malformed ${what}`);
}

function parseSize(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) malformed(what);
  return value;
}

/** Keeps a display name short and on one line. */
export function displayName(value: unknown): string {
  return boundedMessage(value, 'file').slice(0, MAX_DISPLAY_NAME);
}

export function parseAddSourcesResult(value: unknown): AddSourcesResult {
  if (!isRecord(value) || typeof value['found'] !== 'boolean') malformed('add-sources reply');
  if (!value['found']) return Object.freeze({ found: false });
  const added = value['added'];
  const rejected = value['rejected'];
  if (!Array.isArray(added) || !Array.isArray(rejected)) malformed('add-sources reply');
  if (added.length > MAX_FILES_PER_ADD || rejected.length > MAX_FILES_PER_ADD + 1) malformed('add-sources reply');
  return Object.freeze({
    found: true,
    added: Object.freeze(
      added.map((item) => {
        if (!isRecord(item)) malformed('added source');
        const filename = parseSourceFileName(item['filename']);
        if (filename === null) malformed('added source');
        return Object.freeze({ filename, size: parseSize(item['size'], 'added source') });
      }),
    ),
    rejected: Object.freeze(
      rejected.map((item) => {
        if (!isRecord(item)) malformed('rejected source');
        const reason = item['reason'];
        if (typeof reason !== 'string' || !(SOURCE_REJECTIONS as readonly string[]).includes(reason)) {
          malformed('rejected source');
        }
        return Object.freeze({ name: displayName(item['name']), reason: reason as SourceRejection });
      }),
    ),
  });
}

export function parseRemoveSourceResult(value: unknown): RemoveSourceResult {
  if (!isRecord(value) || typeof value['found'] !== 'boolean') malformed('remove-source reply');
  if (!value['found']) return Object.freeze({ found: false });
  if (value['removed'] === true) return Object.freeze({ found: true, removed: true });
  const reason = value['reason'];
  if (value['removed'] !== false || (reason !== 'missing' && reason !== 'busy')) malformed('remove-source reply');
  return Object.freeze({ found: true, removed: false, reason });
}

const SIDE_OUTCOMES: ReadonlySet<string> = new Set(['compiled', 'no_sources', 'no_search_results', 'no_content']);

function parseSideOutcomes(value: unknown): { pro: SideOutcome; con: SideOutcome } {
  if (!isRecord(value)) malformed('side outcomes');
  const pro = value['pro'];
  const con = value['con'];
  if (typeof pro !== 'string' || !SIDE_OUTCOMES.has(pro) || typeof con !== 'string' || !SIDE_OUTCOMES.has(con)) {
    malformed('side outcomes');
  }
  return Object.freeze({ pro: pro as SideOutcome, con: con as SideOutcome });
}

export function parseCompileResult(value: unknown): CompileResult {
  if (!isRecord(value) || typeof value['ok'] !== 'boolean') malformed('compile reply');
  if (value['ok']) return Object.freeze({ ok: true, sides: parseSideOutcomes(value['sides']) });
  const reason = value['reason'];
  if (typeof reason !== 'string' || !(COMPILE_FAILURES as readonly string[]).includes(reason)) malformed('compile reply');
  const replaced = value['replaced'];
  if (!Array.isArray(replaced) || replaced.length > 2) malformed('compile reply');
  const sides = value['sides'] === null || value['sides'] === undefined ? null : parseSideOutcomes(value['sides']);
  const failure = reason as CompileFailure;
  return Object.freeze({
    ok: false,
    reason: failure,
    message: boundedMessage(value['message'], COMPILE_MESSAGES[failure]),
    replaced: Object.freeze([...new Set(replaced.map(parseSide))]),
    sides,
  });
}

export function parseCancelCompileResult(value: unknown): CancelCompileResult {
  if (!isRecord(value) || typeof value['cancelling'] !== 'boolean') malformed('cancel reply');
  return Object.freeze({ cancelling: value['cancelling'] });
}

const EVENT_KINDS: ReadonlySet<string> = new Set(['stage', 'progress', 'warning', 'log']);
const STEP_NAME_RE = /^[a-z][a-z0-9_]{0,39}$/;

function eventText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') malformed('compile event');
  // Log blocks keep their line breaks; other control characters are dropped.
  const clean = value.replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, ' ').trim();
  return clean.length > MAX_EVENT_TEXT ? `${clean.slice(0, MAX_EVENT_TEXT - 1)}…` : clean;
}

function eventNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) malformed('compile event');
  return value;
}

/**
 * A compile event, from the main process's camelCase shape. The preload
 * checks every event before the page's listener sees it.
 */
export function parseCompileEvent(value: unknown): CompileEvent {
  if (!isRecord(value)) malformed('compile event');
  const kind = value['kind'];
  if (typeof kind !== 'string' || !EVENT_KINDS.has(kind)) malformed('compile event');
  const side = value['side'] === null || value['side'] === undefined ? null : parseSide(value['side']);
  const name = value['name'];
  if (name !== null && name !== undefined && (typeof name !== 'string' || !STEP_NAME_RE.test(name))) {
    malformed('compile event');
  }
  return Object.freeze({
    topic: parseTopicNameArg(value['topic']),
    kind: kind as CompileEventKind,
    side,
    name: typeof name === 'string' ? name : null,
    message: eventText(value['message']),
    current: eventNumber(value['current']),
    total: eventNumber(value['total']),
  });
}

/**
 * A helper job event (`{event, data}`) turned into a compile event, or null
 * for anything the contract does not describe.
 */
export function compileEventFromHelper(topic: string, event: string, data: Record<string, unknown>): CompileEvent | null {
  if (!EVENT_KINDS.has(event)) return null;
  try {
    return parseCompileEvent({
      topic,
      kind: event,
      side: data['side'] ?? null,
      name: data['name'] ?? null,
      message: data['message'] ?? null,
      current: data['current'] ?? null,
      total: data['total'] ?? null,
    });
  } catch {
    return null;
  }
}
