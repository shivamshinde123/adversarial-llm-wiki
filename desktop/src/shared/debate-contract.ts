/**
 * The Debates tab's part of the IPC contract: argument validators, result
 * and event parsers, and the plain messages shown for every way a debate or
 * a clarifying round can fail.
 *
 * Plain TypeScript with no Electron or DOM imports, so the same code runs in
 * the renderer, in the sandboxed preload, in the main process and under
 * `node --test`.
 *
 * Debate text (the arguments, the hidden assumptions, the questions and the
 * whole `output.md`) is model output grounded in fetched web pages. It is
 * passed through as untrusted strings and rendered only through the wiki
 * sanitizer. Every failure message comes from the table below, chosen by the
 * main process from the helper's error code: helper error text, stack traces
 * and filesystem paths never reach the page.
 */
import { IpcValidationError } from './ipc-contract.ts';
import { boundedMessage, parseTopicNameArg, pyStrip } from './topics-contract.ts';

/** Longest question the helper accepts (`MAX_QUESTION_CHARS`), in characters. */
export const MAX_QUESTION_LENGTH = 4000;
/** Longest answer the helper accepts (`MAX_ANSWER_CHARS`), in characters. */
export const MAX_ANSWER_LENGTH = 20_000;
/** The CLI's clarifying-round limit (`debate._MAX_ROUNDS`). */
export const DEFAULT_MAX_ROUNDS = 10;
/** Longest debate id: a 60-character slug plus a `-N` suffix, with room to spare. */
export const MAX_DEBATE_ID_LENGTH = 255;
/** Longest debate text field passed to the renderer. */
export const MAX_DEBATE_TEXT_LENGTH = 1024 * 1024;
/** Longest `output.md` passed to the renderer. */
export const MAX_OUTPUT_LENGTH = 4 * 1024 * 1024;
/** Most debates listed for one topic. */
export const MAX_DEBATES_LISTED = 2000;
/** Most rounds a debate may report (the CLI stops at 10). */
const MAX_ROUNDS_REPORTED = 100;
/** Longest event text passed to the renderer. */
const MAX_EVENT_TEXT = 500;
/** Most article slugs one side may cite. */
const MAX_ARTICLES = 200;

/**
 * Answers that end the clarifying loop in the CLI (`stop`, `exit`, any case,
 * surrounding spaces ignored). The app treats them as Stop, never as an answer.
 */
export function isStopWord(value: string): boolean {
  const word = pyStrip(value).toLowerCase();
  return word === 'stop' || word === 'exit';
}

// -- shapes ----------------------------------------------------------------------

export type DebateStatus = 'open' | 'complete';

/** One answered clarifying round, as `state.json` records it. */
export interface DebateRound {
  /** Round number; the first answered round is 2, as in `output.md`. */
  readonly round: number;
  /** Untrusted: what the owner typed. */
  readonly answer: string;
  /** Untrusted markdown: the round's follow-up questions. */
  readonly questions: string;
}

/** A debate saved with `state.json`, so it can take more rounds. */
export interface DebateView {
  readonly debateId: string;
  readonly topic: string;
  readonly question: string;
  readonly status: DebateStatus;
  readonly created: string;
  readonly updated: string;
  readonly maxRounds: number;
  readonly roundsRemaining: number;
  readonly nextRound: number;
  /** Untrusted markdown: Wiki A (Pro). */
  readonly proArgument: string;
  /** Untrusted markdown: Wiki B (Con). */
  readonly conArgument: string;
  /** Untrusted markdown: the hidden assumptions, ending with three questions. */
  readonly assumptions: string;
  /** Untrusted markdown: the questions to answer next. */
  readonly latestQuestions: string;
  readonly rounds: readonly DebateRound[];
  readonly proArticles: readonly string[];
  readonly conArticles: readonly string[];
}

/** One past debate in a topic's list. */
export interface DebateEntry {
  readonly debateId: string;
  /** Null for a debate whose `output.md` has no readable question. */
  readonly question: string | null;
  /** Null for a debate saved without `state.json` (by an older version) or with a damaged one. */
  readonly status: DebateStatus | null;
  readonly rounds: number | null;
  readonly roundsRemaining: number;
  readonly created: string | null;
  readonly updated: string | null;
  readonly resumable: boolean;
}

export type DebateListResult =
  | { readonly found: true; readonly debates: readonly DebateEntry[] }
  | { readonly found: false };

export type DebateGetFailure = 'topic_not_found' | 'debate_not_found' | 'damaged';

export type DebateGetResult =
  | {
      readonly found: true;
      readonly debateId: string;
      readonly resumable: boolean;
      /** Null for a debate saved without `state.json`. */
      readonly debate: DebateView | null;
      /** Untrusted markdown: the whole `output.md`. */
      readonly output: string;
    }
  | { readonly found: false; readonly reason: DebateGetFailure; readonly message: string };

export type DebateFailure =
  | 'missing_key'
  | 'invalid_key'
  | 'rate_limited'
  | 'network'
  | 'offline'
  | 'not_compiled'
  | 'busy'
  | 'cancelled'
  | 'debate_state'
  | 'not_found'
  | 'debate_not_found'
  | 'model_error'
  | 'helper_unavailable'
  | 'helper_restarted'
  | 'error';

export const DEBATE_FAILURES: readonly DebateFailure[] = Object.freeze([
  'missing_key',
  'invalid_key',
  'rate_limited',
  'network',
  'offline',
  'not_compiled',
  'busy',
  'cancelled',
  'debate_state',
  'not_found',
  'debate_not_found',
  'model_error',
  'helper_unavailable',
  'helper_restarted',
  'error',
]);

/** One plain sentence or two per failure. No codes beyond the HTTP status a user may search for. */
export const DEBATE_MESSAGES: Readonly<Record<DebateFailure, string>> = Object.freeze({
  missing_key: 'No API key is set. Add your OpenRouter API key in Settings, then try again.',
  invalid_key:
    'OpenRouter rejected the API key (401). Check the key in Settings, or create a new key at openrouter.ai/keys.',
  rate_limited: "OpenRouter's rate limit was reached (429). Wait a minute, then try again.",
  network: 'Could not reach OpenRouter. Check your internet connection, then try again.',
  offline: 'You are offline. Debating needs an internet connection; you can still read past debates.',
  not_compiled: 'Both wikis must be compiled before they can debate. Compile this topic first.',
  busy: 'This topic is busy: it is compiling, or a debate round is running in this app or from the command line. Wait for it to finish, then try again.',
  cancelled: 'Stopped. Nothing was saved for the step that was running.',
  debate_state:
    'This debate cannot take another round: it has reached the round limit, its saved state is damaged, or a round is running from the command line.',
  not_found: 'This topic no longer exists. It may have been renamed or deleted outside the app.',
  debate_not_found: 'This debate no longer exists. It may have been moved or deleted outside the app.',
  model_error: 'A model request through OpenRouter failed, so nothing was saved for this step. Check the model id in Settings, or try again later.',
  helper_unavailable:
    'The background helper is not running, so the debate could not run. Restart the app; if this keeps happening, open the logs from Settings.',
  helper_restarted:
    'The background helper stopped unexpectedly. Nothing was saved for the step that was running. Try again; if this keeps happening, open the logs from Settings.',
  error: 'The debate step failed. Open the logs from Settings for details.',
});

export const DEBATE_GET_MESSAGES: Readonly<Record<DebateGetFailure, string>> = Object.freeze({
  topic_not_found: DEBATE_MESSAGES.not_found,
  debate_not_found: DEBATE_MESSAGES.debate_not_found,
  damaged: "This debate's saved state (state.json) is damaged, so it cannot be shown or resumed. Its output.md is unchanged.",
});

export type DebateResult =
  | { readonly ok: true; readonly debate: DebateView }
  | { readonly ok: false; readonly reason: DebateFailure; readonly message: string };

export type StopDebateResult = { readonly stopping: boolean };

// -- events ------------------------------------------------------------------------

export type DebateEventKind = 'stage' | 'progress';

/**
 * One step of a running debate or round, forwarded from the helper's job
 * events. Only `stage` and `progress` are forwarded: `log` events repeat the
 * CLI's console output, which names the debate's folder on disk.
 */
export interface DebateEvent {
  readonly topic: string;
  readonly kind: DebateEventKind;
  /** Stable step name: `retrieve`, `retrieved`, `argue_pro`, `argue_con`, `assumptions`, `followup`, `debate`. */
  readonly name: string;
  /** The line the CLI prints for a stage. Generated by the app's own code, never model output. */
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

/** C0 controls other than tab, line feed and carriage return, plus DEL. */
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

function boundedInput(value: unknown, what: string, limit: number): string {
  if (typeof value !== 'string') throw new IpcValidationError(`Expected ${what}`);
  const trimmed = pyStrip(value);
  if (trimmed === '') throw new IpcValidationError(`${what} must not be empty`);
  if ([...trimmed].length > limit) throw new IpcValidationError(`${what} is at most ${limit} characters`);
  if (CONTROL_RE.test(trimmed)) throw new IpcValidationError(`${what} must not contain control characters`);
  return trimmed;
}

/** A question: trimmed, 1 to 4,000 characters, no control characters but newlines and tabs. */
export function parseQuestion(value: unknown): string {
  return boundedInput(value, 'A question', MAX_QUESTION_LENGTH);
}

/** An answer: trimmed, 1 to 20,000 characters, and not `stop` or `exit` (those end the debate instead). */
export function parseAnswer(value: unknown): string {
  const answer = boundedInput(value, 'An answer', MAX_ANSWER_LENGTH);
  if (isStopWord(answer)) throw new IpcValidationError('"stop" and "exit" end the debate; they are not answers');
  return answer;
}

/**
 * A debate id: one plain folder name under `debates/`, as the helper's
 * `_debate_dir` accepts it (no path separators, no `:`, not `.` or `..`, no
 * surrounding spaces), and no control characters.
 */
export function parseDebateId(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value === '' ||
    value.length > MAX_DEBATE_ID_LENGTH ||
    value !== pyStrip(value) ||
    value === '.' ||
    value === '..' ||
    /[/\\:]/.test(value) ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new IpcValidationError('Invalid debate id');
  }
  return value;
}

export function parseListDebatesArgs(args: readonly unknown[]): string {
  exactly(args, 1);
  return parseTopicNameArg(args[0]);
}

export function parseGetDebateArgs(args: readonly unknown[]): { topic: string; debateId: string } {
  exactly(args, 2);
  return { topic: parseTopicNameArg(args[0]), debateId: parseDebateId(args[1]) };
}

export function parseStartDebateArgs(args: readonly unknown[]): { topic: string; question: string } {
  exactly(args, 2);
  return { topic: parseTopicNameArg(args[0]), question: parseQuestion(args[1]) };
}

export function parseAnswerDebateArgs(args: readonly unknown[]): { topic: string; debateId: string; answer: string } {
  exactly(args, 3);
  return { topic: parseTopicNameArg(args[0]), debateId: parseDebateId(args[1]), answer: parseAnswer(args[2]) };
}

export function parseStopDebateArgs(args: readonly unknown[]): string {
  exactly(args, 1);
  return parseTopicNameArg(args[0]);
}

// -- result parsers -----------------------------------------------------------------

function malformed(what: string): never {
  throw new IpcValidationError(`Malformed ${what}`);
}

const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

function timestamp(value: unknown, what: string): string {
  if (typeof value !== 'string' || !TIMESTAMP_RE.test(value)) malformed(what);
  return value;
}

function optionalTimestamp(value: unknown, what: string): string | null {
  return value === null || value === undefined ? null : timestamp(value, what);
}

function count(value: unknown, what: string, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max) malformed(what);
  return value;
}

function text(value: unknown, what: string, max = MAX_DEBATE_TEXT_LENGTH): string {
  if (typeof value !== 'string' || value.length > max) malformed(what);
  return value;
}

function status(value: unknown, what: string): DebateStatus {
  if (value !== 'open' && value !== 'complete') malformed(what);
  return value;
}

function articles(value: unknown, what: string): readonly string[] {
  if (!Array.isArray(value) || value.length > MAX_ARTICLES) malformed(what);
  return Object.freeze(
    value.map((slug) => {
      if (typeof slug !== 'string' || slug === '' || slug.length > 200 || /[\u0000-\u001f\u007f]/.test(slug)) malformed(what);
      return slug;
    }),
  );
}

function rounds(value: unknown): readonly DebateRound[] {
  if (!Array.isArray(value) || value.length > MAX_ROUNDS_REPORTED) malformed('debate rounds');
  return Object.freeze(
    value.map((item) => {
      if (!isRecord(item)) malformed('debate round');
      return Object.freeze({
        round: count(item['round'], 'debate round', MAX_ROUNDS_REPORTED + 1),
        answer: text(item['answer'], 'debate round'),
        questions: text(item['questions'], 'debate round'),
      });
    }),
  );
}

/** Reads a field by its camelCase name (renderer-facing) or snake_case name (helper). */
function field(value: Record<string, unknown>, camel: string, snake: string): unknown {
  return camel in value ? value[camel] : value[snake];
}

/**
 * A debate, from the helper's snake_case shape (`debate.start`,
 * `debate.answer`, `debate.get`) or the renderer-facing camelCase one.
 */
export function parseDebateView(value: unknown): DebateView {
  if (!isRecord(value)) malformed('debate');
  const maxRounds = count(field(value, 'maxRounds', 'max_rounds'), 'debate', MAX_ROUNDS_REPORTED);
  const roundsRemaining = count(field(value, 'roundsRemaining', 'rounds_remaining'), 'debate', maxRounds);
  return Object.freeze({
    debateId: parseDebateIdOrMalformed(field(value, 'debateId', 'debate_id')),
    topic: parseTopicOrMalformed(value['topic']),
    question: text(value['question'], 'debate', MAX_QUESTION_LENGTH * 4),
    status: status(value['status'], 'debate'),
    created: timestamp(value['created'], 'debate'),
    updated: timestamp(value['updated'], 'debate'),
    maxRounds,
    roundsRemaining,
    nextRound: count(field(value, 'nextRound', 'next_round'), 'debate', MAX_ROUNDS_REPORTED + 2),
    proArgument: text(field(value, 'proArgument', 'pro_argument'), 'debate'),
    conArgument: text(field(value, 'conArgument', 'con_argument'), 'debate'),
    assumptions: text(value['assumptions'], 'debate'),
    latestQuestions: text(field(value, 'latestQuestions', 'latest_questions'), 'debate'),
    rounds: rounds(value['rounds']),
    proArticles: articles(field(value, 'proArticles', 'pro_articles'), 'debate'),
    conArticles: articles(field(value, 'conArticles', 'con_articles'), 'debate'),
  });
}

function parseDebateIdOrMalformed(value: unknown): string {
  try {
    return parseDebateId(value);
  } catch {
    malformed('debate id');
  }
}

function parseTopicOrMalformed(value: unknown): string {
  try {
    return parseTopicNameArg(value);
  } catch {
    malformed('debate topic');
  }
}

/** A debate list entry, from either shape. */
export function parseDebateEntry(value: unknown): DebateEntry {
  if (!isRecord(value)) malformed('debate entry');
  const resumable = value['resumable'];
  if (typeof resumable !== 'boolean') malformed('debate entry');
  const question = value['question'];
  if (question !== null && question !== undefined && typeof question !== 'string') malformed('debate entry');
  const rawStatus = value['status'];
  const roundCount = value['rounds'];
  return Object.freeze({
    debateId: parseDebateIdOrMalformed(field(value, 'debateId', 'debate_id')),
    question: typeof question === 'string' ? question.slice(0, MAX_QUESTION_LENGTH * 4) : null,
    status: rawStatus === null || rawStatus === undefined ? null : status(rawStatus, 'debate entry'),
    rounds: roundCount === null || roundCount === undefined ? null : count(roundCount, 'debate entry', MAX_ROUNDS_REPORTED),
    roundsRemaining: count(field(value, 'roundsRemaining', 'rounds_remaining'), 'debate entry', MAX_ROUNDS_REPORTED),
    created: optionalTimestamp(value['created'], 'debate entry'),
    updated: optionalTimestamp(value['updated'], 'debate entry'),
    resumable,
  });
}

export function parseDebateListResult(value: unknown): DebateListResult {
  if (!isRecord(value) || typeof value['found'] !== 'boolean') malformed('debate list');
  if (!value['found']) return Object.freeze({ found: false });
  const debates = value['debates'];
  if (!Array.isArray(debates) || debates.length > MAX_DEBATES_LISTED) malformed('debate list');
  return Object.freeze({ found: true, debates: Object.freeze(debates.map(parseDebateEntry)) });
}

const GET_FAILURES: ReadonlySet<string> = new Set(['topic_not_found', 'debate_not_found', 'damaged']);

export function parseDebateGetResult(value: unknown): DebateGetResult {
  if (!isRecord(value) || typeof value['found'] !== 'boolean') malformed('debate reply');
  if (!value['found']) {
    const reason = value['reason'];
    if (typeof reason !== 'string' || !GET_FAILURES.has(reason)) malformed('debate reply');
    const failure = reason as DebateGetFailure;
    return Object.freeze({ found: false, reason: failure, message: boundedMessage(value['message'], DEBATE_GET_MESSAGES[failure]) });
  }
  const resumable = value['resumable'];
  if (typeof resumable !== 'boolean') malformed('debate reply');
  const debate = value['debate'] === null || value['debate'] === undefined ? null : parseDebateView(value['debate']);
  if (resumable !== (debate !== null)) malformed('debate reply');
  const debateId = parseDebateIdOrMalformed(field(value, 'debateId', 'debate_id'));
  if (debate !== null && debate.debateId !== debateId) malformed('debate reply');
  return Object.freeze({ found: true, debateId, resumable, debate, output: text(value['output'], 'debate output', MAX_OUTPUT_LENGTH) });
}

export function parseDebateResult(value: unknown): DebateResult {
  if (!isRecord(value) || typeof value['ok'] !== 'boolean') malformed('debate result');
  if (value['ok']) return Object.freeze({ ok: true, debate: parseDebateView(value['debate']) });
  const reason = value['reason'];
  if (typeof reason !== 'string' || !(DEBATE_FAILURES as readonly string[]).includes(reason)) malformed('debate result');
  const failure = reason as DebateFailure;
  return Object.freeze({ ok: false, reason: failure, message: boundedMessage(value['message'], DEBATE_MESSAGES[failure]) });
}

export function parseStopDebateResult(value: unknown): StopDebateResult {
  if (!isRecord(value) || typeof value['stopping'] !== 'boolean') malformed('stop reply');
  return Object.freeze({ stopping: value['stopping'] });
}

const EVENT_KINDS: ReadonlySet<string> = new Set(['stage', 'progress']);
const STEP_NAME_RE = /^[a-z][a-z0-9_]{0,39}$/;

function eventText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') malformed('debate event');
  const clean = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (clean === '') return null;
  return clean.length > MAX_EVENT_TEXT ? `${clean.slice(0, MAX_EVENT_TEXT - 1)}…` : clean;
}

function eventNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 1000) malformed('debate event');
  return value;
}

/** A debate event, from the main process's shape. The preload checks every event before the page sees it. */
export function parseDebateEvent(value: unknown): DebateEvent {
  if (!isRecord(value)) malformed('debate event');
  const kind = value['kind'];
  if (typeof kind !== 'string' || !EVENT_KINDS.has(kind)) malformed('debate event');
  const name = value['name'];
  if (typeof name !== 'string' || !STEP_NAME_RE.test(name)) malformed('debate event');
  return Object.freeze({
    topic: parseTopicOrMalformed(value['topic']),
    kind: kind as DebateEventKind,
    name,
    message: eventText(value['message']),
    current: eventNumber(value['current']),
    total: eventNumber(value['total']),
  });
}

/**
 * A helper job event (`{event, data}`) turned into a debate event, or null
 * for anything else (including `log` and `warning`, which may name paths).
 */
export function debateEventFromHelper(topic: string, event: string, data: Record<string, unknown>): DebateEvent | null {
  if (!EVENT_KINDS.has(event)) return null;
  try {
    return parseDebateEvent({
      topic,
      kind: event,
      name: data['name'],
      message: event === 'stage' ? (data['message'] ?? null) : null,
      current: data['current'] ?? null,
      total: data['total'] ?? null,
    });
  } catch {
    return null;
  }
}
