/**
 * The Sources and Compile tab's logic in the main process.
 *
 * Sources: the preload hands over the paths of dropped files (or the owner
 * picks files in a main-process dialog). Each path is checked here with
 * `lstat`, so a folder, a symlink, a junction or anything but a regular
 * file is refused, as is any extension but `.md`, `.txt` and `.url`, a
 * file over 8 MiB, or a file that is not UTF-8 text. The file is then
 * opened (without following a symlink where the OS allows), checked again
 * through the open handle, read, and its text sent to the helper's
 * `sources.add`, which writes it into `raw/<side>/`. The helper never reads
 * a path the app supplies.
 *
 * Compile: `compile.start` runs as a helper job. Its events are forwarded
 * to the window as `CompileEvent`s, and the job's result or error is turned
 * into a `CompileResult` whose message comes from `COMPILE_MESSAGES`: the
 * renderer never sees helper error text or a stack trace. A compile is
 * refused before it reaches the helper when the machine is offline or no
 * API key is set.
 *
 * Electron-free: `main.ts` passes in the helper, the dialog, the
 * connectivity check and the event sink.
 */
import { constants as fsConstants } from 'node:fs';
import { lstat as fsLstat, open as fsOpen } from 'node:fs/promises';
import path from 'node:path';
import {
  COMPILE_MESSAGES,
  compileEventFromHelper,
  displayName,
  MAX_FILES_PER_ADD,
  MAX_SOURCE_BYTES,
  type AddedSource,
  type AddSourcesResult,
  type CancelCompileResult,
  type CompileEvent,
  type CompileFailure,
  type CompileRequest,
  type CompileResult,
  type RejectedSource,
  type RemoveSourceResult,
  type SideOutcome,
  type SourceRejection,
} from '../shared/compile-contract.ts';
import {
  fileExtension,
  parseSourceFileName,
  SOURCE_EXTENSIONS,
  WIKI_SIDES,
  type WikiSide,
} from '../shared/topics-contract.ts';
import { HelperError, type CancelOutcome, type HelperEventHandler } from './helper-process.ts';
import type { HelperClient } from './settings-service.ts';

/** The part of `HelperProcess` the compile screen needs. */
export interface JobHelperClient extends HelperClient {
  startJob(
    method: string,
    params: Record<string, unknown>,
    onEvent?: HelperEventHandler,
  ): Promise<{ id: string; result: Promise<unknown> }>;
  cancel(jobId: string): Promise<CancelOutcome>;
}

export interface CompileServiceOptions {
  /** The running helper, or null when there is none. */
  readonly helper: () => JobHelperClient | null;
  /** Whether an API key is configured (never the key itself). */
  readonly keyConfigured: () => Promise<boolean>;
  /** `net.isOnline()`: false when the OS knows there is no network. */
  readonly isOnline: () => boolean;
  /** Delivers one compile step to the window. */
  readonly sendEvent: (event: CompileEvent) => void;
  /** Shows a file picker for sources; resolves with absolute paths, or null when cancelled. */
  readonly chooseFiles: () => Promise<readonly string[] | null>;
  /** Main-process log. Never given file contents. */
  readonly log?: (line: string) => void;
  /** File access, replaceable in tests. */
  readonly fs?: {
    readonly lstat: typeof fsLstat;
    readonly open: typeof fsOpen;
  };
}

/** What the source and compile IPC handlers call; `CompileService` implements it. */
export interface CompileHandlers {
  addSources(topic: string, side: WikiSide, paths: readonly string[]): Promise<AddSourcesResult>;
  chooseSources(topic: string, side: WikiSide): Promise<AddSourcesResult>;
  removeSource(topic: string, side: WikiSide, filename: string): Promise<RemoveSourceResult>;
  start(topic: string, request: CompileRequest): Promise<CompileResult>;
  cancel(topic: string): Promise<CancelCompileResult>;
}

interface RunningJob {
  id: string | null;
  cancelRequested: boolean;
  readonly replaced: Set<WikiSide>;
}

const HELPER_DOWN_CODES: ReadonlySet<string> = new Set([
  'helper_unavailable',
  'helper_stopped',
  'handshake_timeout',
  'incompatible_helper',
  'shutting_down',
]);

/** Failures after which a side that had not finished keeps its previous wiki, and the message says so. */
const STOPPED_PART_WAY: ReadonlySet<CompileFailure> = new Set([
  'cancelled',
  'invalid_key',
  'rate_limited',
  'network',
  'model_error',
  'swap_failed',
  'helper_restarted',
  'missing_key',
  'error',
]);

/** The renderer's side names, used in the messages it shows. */
const SIDE_LABEL: Readonly<Record<WikiSide, string>> = { pro: 'Side A', con: 'Side B' };

/** Maps a helper error code from `compile.start` to the failure the renderer shows. */
export function compileFailure(error: unknown): CompileFailure {
  if (!(error instanceof HelperError)) return 'error';
  switch (error.code) {
    case 'missing_api_key':
      return 'missing_key';
    case 'invalid_api_key':
      return 'invalid_key';
    case 'rate_limited':
      return 'rate_limited';
    case 'network_error':
      return 'network';
    case 'no_search_results':
      return 'no_search_results';
    case 'no_source_content':
      return 'no_source_content';
    case 'no_sources':
      return 'no_sources';
    case 'topic_busy':
      return 'busy';
    case 'cancelled':
      return 'cancelled';
    case 'wiki_swap_failed':
      return 'swap_failed';
    case 'llm_error':
      return 'model_error';
    case 'topic_not_found':
      return 'not_found';
    case 'helper_exited':
      return 'helper_restarted';
    default:
      return HELPER_DOWN_CODES.has(error.code) ? 'helper_unavailable' : 'error';
  }
}

/** The sentence that says which wikis a stopped compile left as they were. */
export function keptNote(replaced: ReadonlySet<WikiSide>): string {
  const kept = WIKI_SIDES.filter((side) => !replaced.has(side));
  if (kept.length === 2) return 'Both wikis were kept as they were.';
  if (kept.length === 0) return 'Both wikis had already been rebuilt.';
  const done = WIKI_SIDES.find((side) => replaced.has(side))!;
  return `The ${SIDE_LABEL[done]} wiki had already been rebuilt; the ${SIDE_LABEL[kept[0]!]} wiki was kept as it was.`;
}

function failureMessage(reason: CompileFailure, replaced: ReadonlySet<WikiSide>, error: unknown): string {
  let message = COMPILE_MESSAGES[reason];
  if (reason === 'rate_limited' && error instanceof HelperError) {
    const wait = error.data['retry_after'];
    if (typeof wait === 'number' && Number.isFinite(wait) && wait > 0 && wait <= 3600) {
      message += ` OpenRouter asked to wait about ${Math.ceil(wait)} seconds.`;
    }
  }
  if (STOPPED_PART_WAY.has(reason)) message += ` ${keptNote(replaced)}`;
  return message;
}

const SIDE_OUTCOMES: ReadonlySet<string> = new Set(['compiled', 'no_sources', 'no_search_results', 'no_content']);

function sideOutcomes(value: unknown): { pro: SideOutcome; con: SideOutcome } | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  const pro = record['pro'];
  const con = record['con'];
  if (typeof pro !== 'string' || !SIDE_OUTCOMES.has(pro) || typeof con !== 'string' || !SIDE_OUTCOMES.has(con)) {
    return null;
  }
  return { pro: pro as SideOutcome, con: con as SideOutcome };
}

/** Thrown when the helper's reply does not match the contract. */
class MalformedCompileReply extends Error {
  constructor() {
    super("The helper's compile.start reply was malformed");
    this.name = 'MalformedCompileReply';
  }
}

/** Reads one source file after checking it; returns its text or why it was refused. */
type ReadOutcome = { readonly ok: true; readonly filename: string; readonly text: string } | { readonly ok: false; readonly reason: SourceRejection };

const UTF8 = new TextDecoder('utf-8', { fatal: true });

export class CompileService implements CompileHandlers {
  readonly #options: CompileServiceOptions;
  readonly #log: (line: string) => void;
  readonly #fs: { readonly lstat: typeof fsLstat; readonly open: typeof fsOpen };
  readonly #jobs = new Map<string, RunningJob>();

  constructor(options: CompileServiceOptions) {
    this.#options = options;
    this.#log = options.log ?? (() => {});
    this.#fs = options.fs ?? { lstat: fsLstat, open: fsOpen };
  }

  /** Topics with a compile running in this app, for tests and diagnostics. */
  get running(): readonly string[] {
    return [...this.#jobs.keys()];
  }

  // -- sources ---------------------------------------------------------------------

  async addSources(topic: string, side: WikiSide, paths: readonly string[]): Promise<AddSourcesResult> {
    const added: AddedSource[] = [];
    const rejected: RejectedSource[] = [];
    const unique = [...new Set(paths)];
    if (unique.length > MAX_FILES_PER_ADD) {
      return { found: true, added, rejected: [{ name: `${unique.length} files`, reason: 'too_many' }] };
    }
    for (const filePath of unique) {
      const name = displayName(path.basename(filePath));
      if (this.#jobs.has(jobKey(topic))) {
        rejected.push({ name, reason: 'busy' });
        continue;
      }
      const read = await this.#readSource(filePath);
      if (!read.ok) {
        rejected.push({ name, reason: read.reason });
        continue;
      }
      try {
        const reply = await this.#helper().request('sources.add', {
          topic,
          side,
          filename: read.filename,
          content: read.text,
        });
        const size = (reply as { size?: unknown } | null)?.size;
        added.push({ filename: read.filename, size: typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 ? size : 0 });
      } catch (error) {
        if (error instanceof HelperError && error.code === 'topic_not_found') return { found: false };
        const reason = sourceAddRejection(error, read.filename);
        if (reason === null) throw error;
        rejected.push({ name, reason });
      }
    }
    this.#log(`sources: added ${added.length}, refused ${rejected.length} (${rejected.map((r) => r.reason).join(', ') || 'none'})`);
    return { found: true, added, rejected };
  }

  async chooseSources(topic: string, side: WikiSide): Promise<AddSourcesResult> {
    const chosen = await this.#options.chooseFiles();
    if (chosen === null || chosen.length === 0) return { found: true, added: [], rejected: [] };
    return this.addSources(topic, side, chosen.slice(0, MAX_FILES_PER_ADD + 1));
  }

  async removeSource(topic: string, side: WikiSide, filename: string): Promise<RemoveSourceResult> {
    if (this.#jobs.has(jobKey(topic))) return { found: true, removed: false, reason: 'busy' };
    try {
      await this.#helper().request('sources.remove', { topic, side, filename });
      this.#log('sources: removed 1');
      return { found: true, removed: true };
    } catch (error) {
      if (error instanceof HelperError) {
        if (error.code === 'topic_not_found') return { found: false };
        if (error.code === 'source_not_found') return { found: true, removed: false, reason: 'missing' };
        if (error.code === 'topic_busy') return { found: true, removed: false, reason: 'busy' };
      }
      this.#log(`sources: remove failed: ${error instanceof HelperError ? error.code : 'unexpected error'}`);
      throw error;
    }
  }

  /** Every check a dropped path must pass before its text is read. */
  async #readSource(filePath: string): Promise<ReadOutcome> {
    if (!path.isAbsolute(filePath)) return { ok: false, reason: 'not_a_file' };
    let info;
    try {
      info = await this.#fs.lstat(filePath);
    } catch {
      return { ok: false, reason: 'unreadable' };
    }
    if (info.isSymbolicLink()) return { ok: false, reason: 'symlink' };
    if (info.isDirectory()) return { ok: false, reason: 'directory' };
    if (!info.isFile()) return { ok: false, reason: 'not_a_file' };
    const base = path.basename(filePath);
    if (!SOURCE_EXTENSIONS.includes(fileExtension(base))) return { ok: false, reason: 'extension' };
    const filename = parseSourceFileName(base);
    if (filename === null) return { ok: false, reason: 'name' };
    if (info.size > MAX_SOURCE_BYTES) return { ok: false, reason: 'too_large' };

    // O_NOFOLLOW closes the gap between lstat and open on POSIX; Windows has
    // no such flag, so the handle is checked against the lstat result too.
    const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
    let handle;
    try {
      handle = await this.#fs.open(filePath, fsConstants.O_RDONLY | noFollow);
    } catch (error) {
      return { ok: false, reason: (error as NodeJS.ErrnoException)?.code === 'ELOOP' ? 'symlink' : 'unreadable' };
    }
    try {
      const opened = await handle.stat();
      if (!opened.isFile()) return { ok: false, reason: 'not_a_file' };
      if (opened.ino !== 0 && info.ino !== 0 && (opened.ino !== info.ino || opened.dev !== info.dev)) {
        return { ok: false, reason: 'not_a_file' };
      }
      if (opened.size > MAX_SOURCE_BYTES) return { ok: false, reason: 'too_large' };
      const buffer = Buffer.alloc(Math.min(opened.size, MAX_SOURCE_BYTES) + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length > MAX_SOURCE_BYTES) return { ok: false, reason: 'too_large' };
      let text: string;
      try {
        text = UTF8.decode(buffer.subarray(0, length));
      } catch {
        return { ok: false, reason: 'not_text' };
      }
      if (text.includes('\u0000')) return { ok: false, reason: 'not_text' };
      return { ok: true, filename, text };
    } catch {
      return { ok: false, reason: 'unreadable' };
    } finally {
      await handle.close().catch(() => {});
    }
  }

  // -- compile -----------------------------------------------------------------------

  async start(topic: string, request: CompileRequest): Promise<CompileResult> {
    const key = jobKey(topic);
    const none = new Set<WikiSide>();
    const fail = (reason: CompileFailure, replaced: ReadonlySet<WikiSide> = none, error: unknown = null, sides: { pro: SideOutcome; con: SideOutcome } | null = null): CompileResult => {
      this.#log(`compile: ${reason}`);
      return { ok: false, reason, message: failureMessage(reason, replaced, error), replaced: [...replaced], sides };
    };
    if (this.#jobs.has(key)) return fail('busy');
    if (!this.#options.isOnline()) return fail('offline');
    if (!(await this.#options.keyConfigured())) return fail('missing_key');
    const helper = this.#options.helper();
    if (helper === null) return fail('helper_unavailable');
    // Registered before the first await on the helper, so a second click is refused.
    if (this.#jobs.has(key)) return fail('busy');
    const job: RunningJob = { id: null, cancelRequested: false, replaced: new Set() };
    this.#jobs.set(key, job);
    try {
      const onEvent: HelperEventHandler = (event, data) => {
        const forwarded = compileEventFromHelper(topic, event, data);
        if (forwarded === null) return;
        if (forwarded.kind === 'stage' && forwarded.name === 'done' && forwarded.side !== null) job.replaced.add(forwarded.side);
        try {
          this.#options.sendEvent(forwarded);
        } catch {
          // A closed window must not stop the compile.
        }
      };
      const params: Record<string, unknown> = { topic, mode: request.mode };
      if (request.mode === 'auto') {
        params['pro_stance'] = request.proStance;
        params['con_stance'] = request.conStance;
      }
      this.#log(`compile: starting a ${request.mode} compile`);
      const started = await helper.startJob('compile.start', params, onEvent);
      job.id = started.id;
      if (job.cancelRequested) this.#cancelJob(helper, started.id);
      const reply = await started.result;
      const sides = sideOutcomes((reply as { sides?: unknown } | null)?.sides);
      if (sides === null) throw new MalformedCompileReply();
      this.#log(`compile: finished (pro ${sides.pro}, con ${sides.con})`);
      return { ok: true, sides };
    } catch (error) {
      const reason = compileFailure(error);
      const sides = error instanceof HelperError ? sideOutcomes(error.data['sides']) : null;
      if (reason === 'error') this.#log(`compile: failed: ${error instanceof HelperError ? error.code : describeError(error)}`);
      return fail(reason, job.replaced, error, sides);
    } finally {
      if (this.#jobs.get(key) === job) this.#jobs.delete(key);
    }
  }

  async cancel(topic: string): Promise<CancelCompileResult> {
    const job = this.#jobs.get(jobKey(topic));
    if (job === undefined) return { cancelling: false };
    job.cancelRequested = true;
    const helper = this.#options.helper();
    if (job.id !== null && helper !== null) this.#cancelJob(helper, job.id);
    return { cancelling: true };
  }

  /** Asks the helper to cancel; it kills and restarts the helper if the job ignores it. */
  #cancelJob(helper: JobHelperClient, id: string): void {
    this.#log('compile: cancel requested');
    void helper
      .cancel(id)
      .then((outcome) => this.#log(`compile: cancel ${outcome}`))
      .catch(() => this.#log('compile: cancel failed'));
  }

  #helper(): JobHelperClient {
    const helper = this.#options.helper();
    if (helper === null) throw new HelperError('helper_unavailable', 'The helper is not running.');
    return helper;
  }
}

/** Topic names are compared ignoring case, as the helper and Windows folders do. */
function jobKey(topic: string): string {
  return topic.toLowerCase();
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.name : 'unexpected error';
}

/** Maps a `sources.add` failure to a per-file refusal, or null when it is not about the file. */
function sourceAddRejection(error: unknown, filename: string): SourceRejection | null {
  if (!(error instanceof HelperError)) return null;
  switch (error.code) {
    case 'source_exists':
      return 'exists';
    case 'topic_busy':
      return 'busy';
    case 'invalid_params': {
      const param = error.data['param'];
      if (param === 'filename') return 'name';
      if (param === 'content') return fileExtension(filename) === '.url' ? 'bad_url_list' : 'not_text';
      return null;
    }
    case 'io_error':
      return 'unreadable';
    default:
      return null;
  }
}
