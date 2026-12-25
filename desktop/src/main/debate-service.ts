/**
 * The Debates tab's logic in the main process.
 *
 * `debate.start` (the three-call debate) and `debate.answer` (one clarifying
 * round) run as helper jobs. Their `stage` and `progress` events are
 * forwarded to the window as `DebateEvent`s; `log` and `warning` events are
 * not, because they repeat CLI console lines that name folders on disk. A
 * job's result or error becomes a `DebateResult` whose message comes from
 * `DEBATE_MESSAGES`: the renderer never sees helper error text or a stack
 * trace. A debate or a round is refused before it reaches the helper when
 * the machine is offline or no API key is set.
 *
 * Stop cancels the running job: the helper stops at its next checkpoint and
 * writes nothing for that step, so `output.md` and `state.json` stay as they
 * were and the debate can be resumed later, after a restart too, from the
 * list of past debates (`debate.list`, `debate.get`).
 *
 * Electron-free: `main.ts` passes in the helper, the connectivity check and
 * the event sink.
 */
import {
  DEBATE_GET_MESSAGES,
  DEBATE_MESSAGES,
  debateEventFromHelper,
  parseDebateEntry,
  parseDebateId,
  parseDebateView,
  MAX_DEBATES_LISTED,
  MAX_OUTPUT_LENGTH,
  type DebateEntry,
  type DebateEvent,
  type DebateFailure,
  type DebateGetResult,
  type DebateListResult,
  type DebateResult,
  type DebateView,
  type StopDebateResult,
} from '../shared/debate-contract.ts';
import { HelperError, type HelperEventHandler } from './helper-process.ts';
import type { JobHelperClient } from './compile-service.ts';

export interface DebateServiceOptions {
  /** The running helper, or null when there is none. */
  readonly helper: () => JobHelperClient | null;
  /** Whether an API key is configured (never the key itself). */
  readonly keyConfigured: () => Promise<boolean>;
  /** `net.isOnline()`: false when the OS knows there is no network. */
  readonly isOnline: () => boolean;
  /** Delivers one debate step to the window. */
  readonly sendEvent: (event: DebateEvent) => void;
  /** Main-process log. Never given debate text. */
  readonly log?: (line: string) => void;
}

/** What the debate IPC handlers call; `DebateService` implements it. */
export interface DebateHandlers {
  list(topic: string): Promise<DebateListResult>;
  get(topic: string, debateId: string): Promise<DebateGetResult>;
  start(topic: string, question: string): Promise<DebateResult>;
  answer(topic: string, debateId: string, answer: string): Promise<DebateResult>;
  stop(topic: string): Promise<StopDebateResult>;
}

interface RunningJob {
  id: string | null;
  stopRequested: boolean;
}

const HELPER_DOWN_CODES: ReadonlySet<string> = new Set([
  'helper_unavailable',
  'helper_stopped',
  'handshake_timeout',
  'incompatible_helper',
  'shutting_down',
]);

/** Maps a helper error code from `debate.start` or `debate.answer` to the failure the renderer shows. */
export function debateFailure(error: unknown): DebateFailure {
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
    case 'llm_error':
      return 'model_error';
    case 'wiki_not_compiled':
      return 'not_compiled';
    case 'topic_busy':
      return 'busy';
    case 'cancelled':
      return 'cancelled';
    case 'debate_state':
      return 'debate_state';
    case 'topic_not_found':
      return 'not_found';
    case 'debate_not_found':
      return 'debate_not_found';
    case 'helper_exited':
      return 'helper_restarted';
    default:
      return HELPER_DOWN_CODES.has(error.code) ? 'helper_unavailable' : 'error';
  }
}

function failureMessage(reason: DebateFailure, error: unknown): string {
  let message = DEBATE_MESSAGES[reason];
  if (reason === 'rate_limited' && error instanceof HelperError) {
    const wait = error.data['retry_after'];
    if (typeof wait === 'number' && Number.isFinite(wait) && wait > 0 && wait <= 3600) {
      message += ` OpenRouter asked to wait about ${Math.ceil(wait)} seconds.`;
    }
  }
  return message;
}

/** Thrown when the helper's reply does not match the contract. */
class MalformedDebateReply extends Error {
  constructor(method: string) {
    super(`The helper's ${method} reply was malformed`);
    this.name = 'MalformedDebateReply';
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export class DebateService implements DebateHandlers {
  readonly #options: DebateServiceOptions;
  readonly #log: (line: string) => void;
  readonly #jobs = new Map<string, RunningJob>();

  constructor(options: DebateServiceOptions) {
    this.#options = options;
    this.#log = options.log ?? (() => {});
  }

  /** Topics with a debate step running in this app, for tests and diagnostics. */
  get running(): readonly string[] {
    return [...this.#jobs.keys()];
  }

  // -- history -----------------------------------------------------------------------

  async list(topic: string): Promise<DebateListResult> {
    let reply: unknown;
    try {
      reply = await this.#helper().request('debate.list', { topic });
    } catch (error) {
      if (error instanceof HelperError && error.code === 'topic_not_found') return { found: false };
      throw error;
    }
    const debates = record(reply)?.['debates'];
    if (!Array.isArray(debates)) throw new MalformedDebateReply('debate.list');
    const entries: DebateEntry[] = [];
    for (const item of debates.slice(0, MAX_DEBATES_LISTED)) {
      try {
        entries.push(parseDebateEntry(item));
      } catch {
        // A folder whose name or state cannot be shown is left out of the list.
        this.#log('debates: skipped an entry the app cannot show');
      }
    }
    // Newest first; debates saved by an older version (no timestamps) last, by id.
    entries.sort((a, b) => {
      if (a.updated !== b.updated) {
        if (a.updated === null) return 1;
        if (b.updated === null) return -1;
        return a.updated < b.updated ? 1 : -1;
      }
      return a.debateId < b.debateId ? -1 : a.debateId > b.debateId ? 1 : 0;
    });
    return { found: true, debates: entries };
  }

  async get(topic: string, debateId: string): Promise<DebateGetResult> {
    let reply: unknown;
    try {
      reply = await this.#helper().request('debate.get', { topic, debate_id: debateId });
    } catch (error) {
      if (error instanceof HelperError) {
        if (error.code === 'topic_not_found') return notFound('topic_not_found');
        if (error.code === 'debate_not_found') return notFound('debate_not_found');
        if (error.code === 'debate_state') return notFound('damaged');
      }
      throw error;
    }
    const value = record(reply);
    const output = value?.['output'];
    const resumable = value?.['resumable'];
    if (value === null || typeof output !== 'string' || typeof resumable !== 'boolean') {
      throw new MalformedDebateReply('debate.get');
    }
    let debate: DebateView | null = null;
    if (value['debate'] !== null && value['debate'] !== undefined) {
      try {
        debate = parseDebateView(value['debate']);
      } catch {
        this.#log('debates: a saved debate state did not match the contract');
        return notFound('damaged');
      }
    }
    let savedId: string;
    try {
      savedId = parseDebateId(value['debate_id']);
    } catch {
      throw new MalformedDebateReply('debate.get');
    }
    if (debate !== null && debate.debateId !== savedId) throw new MalformedDebateReply('debate.get');
    return {
      found: true,
      debateId: savedId,
      resumable: debate !== null,
      debate,
      // A huge output.md is cut rather than refused; the file itself is untouched.
      output: output.length > MAX_OUTPUT_LENGTH ? output.slice(0, MAX_OUTPUT_LENGTH) : output,
    };
  }

  // -- jobs ----------------------------------------------------------------------------

  start(topic: string, question: string): Promise<DebateResult> {
    return this.#run(topic, 'debate.start', { topic, question });
  }

  answer(topic: string, debateId: string, answer: string): Promise<DebateResult> {
    return this.#run(topic, 'debate.answer', { topic, debate_id: debateId, answer });
  }

  async #run(topic: string, method: 'debate.start' | 'debate.answer', params: Record<string, unknown>): Promise<DebateResult> {
    const key = jobKey(topic);
    const fail = (reason: DebateFailure, error: unknown = null): DebateResult => {
      this.#log(`${method}: ${reason}`);
      return { ok: false, reason, message: failureMessage(reason, error) };
    };
    if (this.#jobs.has(key)) return fail('busy');
    if (!this.#options.isOnline()) return fail('offline');
    if (!(await this.#options.keyConfigured())) return fail('missing_key');
    const helper = this.#options.helper();
    if (helper === null) return fail('helper_unavailable');
    // Registered before the first await on the helper, so a second click is refused.
    if (this.#jobs.has(key)) return fail('busy');
    const job: RunningJob = { id: null, stopRequested: false };
    this.#jobs.set(key, job);
    try {
      const onEvent: HelperEventHandler = (event, data) => {
        const forwarded = debateEventFromHelper(topic, event, data);
        if (forwarded === null) return;
        try {
          this.#options.sendEvent(forwarded);
        } catch {
          // A closed window must not stop the debate.
        }
      };
      this.#log(`${method}: starting`);
      const started = await helper.startJob(method, params, onEvent);
      job.id = started.id;
      if (job.stopRequested) this.#cancelJob(helper, started.id);
      const reply = await started.result;
      let debate: DebateView;
      try {
        debate = parseDebateView(record(reply)?.['debate']);
      } catch {
        throw new MalformedDebateReply(method);
      }
      this.#log(`${method}: finished (${debate.rounds.length} answered round(s), ${debate.status})`);
      return { ok: true, debate };
    } catch (error) {
      const reason = debateFailure(error);
      if (reason === 'error') this.#log(`${method}: failed: ${error instanceof HelperError ? error.code : describeError(error)}`);
      return fail(reason, error);
    } finally {
      if (this.#jobs.get(key) === job) this.#jobs.delete(key);
    }
  }

  async stop(topic: string): Promise<StopDebateResult> {
    const job = this.#jobs.get(jobKey(topic));
    if (job === undefined) return { stopping: false };
    job.stopRequested = true;
    const helper = this.#options.helper();
    if (job.id !== null && helper !== null) this.#cancelJob(helper, job.id);
    return { stopping: true };
  }

  /** Asks the helper to cancel; it kills and restarts the helper if the job ignores it. */
  #cancelJob(helper: JobHelperClient, id: string): void {
    this.#log('debate: stop requested');
    void helper
      .cancel(id)
      .then((outcome) => this.#log(`debate: stop ${outcome}`))
      .catch(() => this.#log('debate: stop failed'));
  }

  #helper(): JobHelperClient {
    const helper = this.#options.helper();
    if (helper === null) throw new HelperError('helper_unavailable', 'The helper is not running.');
    return helper;
  }
}

function notFound(reason: 'topic_not_found' | 'debate_not_found' | 'damaged'): DebateGetResult {
  return { found: false, reason, message: DEBATE_GET_MESSAGES[reason] };
}

/** Topic names are compared ignoring case, as the helper and Windows folders do. */
function jobKey(topic: string): string {
  return topic.toLowerCase();
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.name : 'unexpected error';
}
