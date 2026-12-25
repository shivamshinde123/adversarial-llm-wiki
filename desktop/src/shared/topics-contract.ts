/**
 * The topic library's part of the IPC contract: topic-name and page-name
 * rules, argument validators and result parsers.
 *
 * Plain TypeScript with no Electron or DOM imports, so the same code runs in
 * the renderer (the New topic dialog checks names as they are typed), in the
 * sandboxed preload, in the main process and under `node --test`.
 *
 * `validateTopicName` follows the core's rules and messages exactly
 * (`server._topic` and `utils._validate_topic_name`). Both are checked
 * against `test/fixtures/topic-names.json`, so the dialog rejects exactly the
 * names the helper rejects, with the helper's wording.
 */
import { IpcValidationError } from './ipc-contract.ts';

export type TopicMode = 'manual' | 'auto';
export type WikiSide = 'pro' | 'con';

export const TOPIC_MODES: readonly TopicMode[] = Object.freeze(['manual', 'auto']);
export const WIKI_SIDES: readonly WikiSide[] = Object.freeze(['pro', 'con']);

/** Longest topic name, in code points, as the helper counts it. */
export const MAX_TOPIC_NAME_LENGTH = 255;
/** Longest wiki page file name the helper accepts. */
export const MAX_PAGE_NAME_LENGTH = 200;
/** Longest page text the preload passes on (the helper refuses pages over 4 MiB). */
export const MAX_PAGE_CONTENT_LENGTH = 4 * 1024 * 1024;
/** Most topics or pages a list may hold before the reply is treated as malformed. */
const MAX_ITEMS = 10_000;
/** Longest raw name accepted over IPC before validation; longer input is refused outright. */
const MAX_RAW_NAME_LENGTH = 4096;
/** Longest helper message passed to the renderer for an expected error. */
const MAX_MESSAGE_LENGTH = 500;
/** Most lint issues one side may report before the reply is treated as malformed. */
export const MAX_LINT_ISSUES = 10_000;
/** Longest lint issue text passed on; a longer one (a huge broken link) is cut with an ellipsis. */
export const MAX_LINT_MESSAGE_LENGTH = 2000;

/** Characters Windows forbids in file names (separators are checked separately). */
const WINDOWS_FORBIDDEN_CHARS = ':*?"<>|';

/** Device names Windows reserves, matching `utils._WINDOWS_RESERVED_NAMES`. */
const WINDOWS_RESERVED_NAMES: ReadonlySet<string> = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'CONIN$',
  'CONOUT$',
  ...[...'123456789\u00b9\u00b2\u00b3'].flatMap((d) => [`COM${d}`, `LPT${d}`]),
]);

/**
 * The characters Python's `str.strip()` removes: those for which
 * `str.isspace()` is true. JavaScript's `trim()` differs (it strips U+FEFF
 * but not U+001C to U+001F or U+0085), so names are trimmed with this set.
 */
export const PY_WHITESPACE =
  '\t\n\u000b\u000c\r\u001c\u001d\u001e\u001f \u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000';
const PY_WHITESPACE_SET: ReadonlySet<string> = new Set(PY_WHITESPACE);

/** Python's `str.strip()`, with `chars` defaulting to whitespace. */
export function pyStrip(value: string, chars?: string): string {
  const strip = chars === undefined ? PY_WHITESPACE_SET : new Set(chars);
  const points = [...value];
  let start = 0;
  let end = points.length;
  while (start < end && strip.has(points[start]!)) start += 1;
  while (end > start && strip.has(points[end - 1]!)) end -= 1;
  return points.slice(start, end).join('');
}

function pyRstrip(value: string, chars: string): string {
  const strip = new Set(chars);
  const points = [...value];
  let end = points.length;
  while (end > 0 && strip.has(points[end - 1]!)) end -= 1;
  return points.slice(0, end).join('');
}

function hasControlCharacter(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0)!;
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function isReservedStem(name: string): boolean {
  const stem = pyRstrip(name.split('.', 1)[0] ?? '', ' ').toUpperCase();
  return WINDOWS_RESERVED_NAMES.has(stem);
}

export type TopicNameCheck = { readonly ok: true; readonly name: string } | { readonly ok: false; readonly message: string };

/**
 * Checks a topic name as the helper's `topics.create` does and returns the
 * name with surrounding whitespace removed, or the core's message.
 */
export function validateTopicName(value: unknown): TopicNameCheck {
  if (typeof value !== 'string') return { ok: false, message: 'topic must be a string' };
  const fail = (message: string): TopicNameCheck => ({ ok: false, message });
  if ([...value].length > MAX_TOPIC_NAME_LENGTH) return fail(`topic must be at most ${MAX_TOPIC_NAME_LENGTH} characters`);
  const topic = pyStrip(value);
  if (topic === '') return fail('topic must not be empty');
  if (topic === '.' || topic === '..') return fail("topic must not be '.' or '..'");
  if (topic.includes('/') || topic.includes('\\')) return fail('topic must not contain path separators');
  if (hasControlCharacter(topic)) return fail('topic must not contain control characters');
  const found = [...WINDOWS_FORBIDDEN_CHARS].filter((ch) => topic.includes(ch));
  if (found.length > 0) {
    return fail(
      `topic must not contain any of these characters: ${[...WINDOWS_FORBIDDEN_CHARS].join(' ')} (found: ${found.join(' ')})`,
    );
  }
  if (topic.endsWith('.') || topic.endsWith(' ')) return fail('topic must not end with a dot or a space');
  if (isReservedStem(topic)) {
    return fail(`topic '${topic}' uses a name reserved by Windows (CON, PRN, AUX, NUL, COM1-COM9, LPT1-LPT9); choose another name`);
  }
  // The core's last check (an absolute path anchor, or a name the OS would
  // normalise) cannot fail once the checks above pass.
  return { ok: true, name: topic };
}

/**
 * True for one portable file name as the helper's `_file_name_problem`
 * accepts it: at most 200 characters, no surrounding whitespace, no path
 * separator, leading dot, control character or `: * ? " < > |`, no trailing
 * dot or space, and no Windows reserved name.
 */
export function isPortableFileName(value: unknown): value is string {
  if (typeof value !== 'string' || value === '' || value !== pyStrip(value)) return false;
  if ([...value].length > MAX_PAGE_NAME_LENGTH) return false;
  if (value.includes('/') || value.includes('\\') || value === '.' || value === '..') return false;
  if (value.startsWith('.') || hasControlCharacter(value)) return false;
  if ([...WINDOWS_FORBIDDEN_CHARS].some((ch) => value.includes(ch))) return false;
  if (value.endsWith('.') || value.endsWith(' ') || isReservedStem(value)) return false;
  return true;
}

/**
 * Checks a wiki page file name as the helper's `wiki.read` does: one
 * portable file name ending in `.md`. Returns the name, or null.
 */
export function parsePageName(value: unknown): string | null {
  if (!isPortableFileName(value)) return null;
  if (!value.toLowerCase().endsWith('.md') || value.length < 4) return null;
  return value;
}

/** Source file types a manual topic takes, as the core's `SUPPORTED_SUFFIXES`. */
export const SOURCE_EXTENSIONS: readonly string[] = Object.freeze(['.md', '.txt', '.url']);

/** The extension of a file name, lower-cased, as Python's `Path.suffix` gives it; '' when none. */
export function fileExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return '';
  return name.slice(dot).toLowerCase();
}

/**
 * Checks a source file name as the helper's `sources.add` does: one
 * portable file name ending in `.md`, `.txt` or `.url`. Returns the name, or null.
 */
export function parseSourceFileName(value: unknown): string | null {
  if (!isPortableFileName(value)) return null;
  return SOURCE_EXTENSIONS.includes(fileExtension(value)) ? value : null;
}

// -- result shapes -------------------------------------------------------------

export interface SidesFlags {
  readonly pro: boolean;
  readonly con: boolean;
}

export interface TopicSummary {
  readonly name: string;
  /** `manual` when `raw/` exists, `auto` when a side has `sources.json`, null if never compiled. */
  readonly mode: TopicMode | null;
  readonly compiled: SidesFlags;
  /** UTC timestamp (`YYYY-MM-DDTHH:MM:SSZ`) of the newest `index.md`, or null. */
  readonly lastCompiled: string | null;
  readonly debates: number;
  readonly busy: boolean;
}

export interface TopicList {
  readonly topics: readonly TopicSummary[];
}

/** One manual source file in `raw/<side>/`. */
export interface SourceFile {
  readonly filename: string;
  /** Size in bytes. */
  readonly size: number;
}

export interface WikiSideInfo {
  readonly compiled: boolean;
  /** `.md` file names in `wiki/<side>/`, sorted; includes `index.md` and `log.md`. */
  readonly pages: readonly string[];
  /** Source files in `raw/<side>/` (manual mode), sorted; empty in auto mode. */
  readonly sources: readonly SourceFile[];
}

export interface TopicDetail extends TopicSummary {
  readonly sides: { readonly pro: WikiSideInfo; readonly con: WikiSideInfo };
}

export type TopicGetResult = { readonly found: true; readonly topic: TopicDetail } | { readonly found: false };

export type CreateTopicFailure = 'invalid_name' | 'exists';

export type CreateTopicResult =
  | { readonly created: true; readonly topic: TopicSummary }
  | { readonly created: false; readonly reason: CreateTopicFailure; readonly message: string };

export interface WikiPage {
  readonly side: WikiSide;
  readonly name: string;
  /** Untrusted markdown: model output grounded in fetched web pages. */
  readonly content: string;
  readonly modified: string;
}

export type PageResult = { readonly found: true; readonly page: WikiPage } | { readonly found: false };

/** One lint finding, as `adversarial-wiki lint` prints it. */
export interface LintIssue {
  /** The CLI's text for the issue. Untrusted: it quotes wiki content, so show it only as text. */
  readonly message: string;
  /**
   * The wiki page (in this side's folder) the issue was found in or is
   * about, already checked as a page name `wiki.read` accepts; null when the
   * issue is about the folder, a missing `index.md` or `sources.json`.
   */
  readonly page: string | null;
}

export interface LintSideStatus {
  readonly passed: boolean;
  /** How many issues this side has; always `details.length`. */
  readonly issues: number;
  /** The issues in the CLI's order. */
  readonly details: readonly LintIssue[];
}

export type LintStatus =
  | { readonly found: true; readonly passed: boolean; readonly pro: LintSideStatus; readonly con: LintSideStatus }
  | { readonly found: false };

// -- argument validators (preload and main) ------------------------------------

function exactly(args: readonly unknown[], count: number): void {
  if (args.length !== count) {
    throw new IpcValidationError(`Expected exactly ${count} argument${count === 1 ? '' : 's'}`);
  }
}

/** A topic name that already passes the core's rules. */
export function parseTopicNameArg(value: unknown): string {
  const check = validateTopicName(value);
  if (!check.ok) throw new IpcValidationError('Invalid topic name');
  return check.name;
}

export function parseTopicArgs(args: readonly unknown[]): string {
  exactly(args, 1);
  return parseTopicNameArg(args[0]);
}

export function parseSide(value: unknown): WikiSide {
  if (value !== 'pro' && value !== 'con') throw new IpcValidationError("Expected 'pro' or 'con'");
  return value;
}

export function parseMode(value: unknown): TopicMode {
  if (value !== 'manual' && value !== 'auto') throw new IpcValidationError("Expected 'manual' or 'auto'");
  return value;
}

/**
 * `topics:create` takes any reasonably short string as the name: a name that
 * breaks the rules is answered with a `created: false` result carrying the
 * core's message, not refused.
 */
export function parseCreateTopicArgs(args: readonly unknown[]): { name: string; mode: TopicMode } {
  exactly(args, 2);
  const [name, mode] = args;
  if (typeof name !== 'string' || name.length > MAX_RAW_NAME_LENGTH) {
    throw new IpcValidationError('Expected a topic name');
  }
  return { name, mode: parseMode(mode) };
}

export function parseReadPageArgs(args: readonly unknown[]): { topic: string; side: WikiSide; page: string } {
  exactly(args, 3);
  const topic = parseTopicNameArg(args[0]);
  const side = parseSide(args[1]);
  const page = parsePageName(args[2]);
  if (page === null) throw new IpcValidationError('Invalid page name');
  return { topic, side, page };
}

// -- result parsers (preload, and main for the helper's replies) ---------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

function malformed(what: string): never {
  throw new IpcValidationError(`Malformed ${what}`);
}

function parseFlags(value: unknown, what: string): SidesFlags {
  if (!isRecord(value) || typeof value['pro'] !== 'boolean' || typeof value['con'] !== 'boolean') malformed(what);
  return Object.freeze({ pro: value['pro'], con: value['con'] });
}

function parseTimestamp(value: unknown, what: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || !TIMESTAMP_RE.test(value)) malformed(what);
  return value;
}

function parseCount(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) malformed(what);
  return value;
}

function parseName(value: unknown, what: string): string {
  const check = validateTopicName(value);
  if (!check.ok || check.name !== value) malformed(what);
  return check.name;
}

/**
 * A topic summary, from the renderer-facing camelCase shape or the helper's
 * snake_case one (`last_compiled`).
 */
export function parseTopicSummary(value: unknown): TopicSummary {
  if (!isRecord(value)) malformed('topic');
  const mode = value['mode'];
  if (mode !== null && mode !== 'manual' && mode !== 'auto') malformed('topic mode');
  const busy = value['busy'];
  if (typeof busy !== 'boolean') malformed('topic');
  const last = 'lastCompiled' in value ? value['lastCompiled'] : value['last_compiled'];
  return Object.freeze({
    name: parseName(value['name'], 'topic name'),
    mode,
    compiled: parseFlags(value['compiled'], 'topic'),
    lastCompiled: parseTimestamp(last, 'topic timestamp'),
    debates: parseCount(value['debates'], 'topic'),
    busy,
  });
}

export function parseTopicList(value: unknown): TopicList {
  if (!isRecord(value) || !Array.isArray(value['topics']) || value['topics'].length > MAX_ITEMS) malformed('topic list');
  return Object.freeze({ topics: Object.freeze(value['topics'].map(parseTopicSummary)) });
}

function parseSourceFiles(value: unknown): readonly SourceFile[] {
  // Older replies and auto topics may have no list; that means no sources.
  if (value === undefined || value === null) return Object.freeze([]);
  if (!Array.isArray(value) || value.length > MAX_ITEMS) malformed('source list');
  const files: SourceFile[] = [];
  for (const item of value) {
    if (!isRecord(item)) malformed('source list');
    // A file the helper lists but `sources.remove` would refuse is left out.
    const filename = parseSourceFileName(item['filename']);
    if (filename === null) continue;
    files.push(Object.freeze({ filename, size: parseCount(item['size'], 'source list') }));
  }
  return Object.freeze(files);
}

function parseSideInfo(value: unknown): WikiSideInfo {
  if (!isRecord(value) || typeof value['compiled'] !== 'boolean' || !Array.isArray(value['pages'])) malformed('wiki side');
  const pages = value['pages'];
  if (pages.length > MAX_ITEMS) malformed('wiki side');
  // A file the helper lists but `wiki.read` would refuse is left out.
  const names = pages.filter((page): page is string => parsePageName(page) !== null);
  return Object.freeze({ compiled: value['compiled'], pages: Object.freeze(names), sources: parseSourceFiles(value['sources']) });
}

export function parseTopicDetail(value: unknown): TopicDetail {
  const summary = parseTopicSummary(value);
  const sides = isRecord(value) ? value['sides'] : undefined;
  if (!isRecord(sides)) malformed('topic');
  return Object.freeze({
    ...summary,
    sides: Object.freeze({ pro: parseSideInfo(sides['pro']), con: parseSideInfo(sides['con']) }),
  });
}

export function parseTopicGetResult(value: unknown): TopicGetResult {
  if (!isRecord(value) || typeof value['found'] !== 'boolean') malformed('topic reply');
  if (!value['found']) return Object.freeze({ found: false });
  return Object.freeze({ found: true, topic: parseTopicDetail(value['topic']) });
}

/** Keeps an expected-error message short and on one line for display. */
export function boundedMessage(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const oneLine = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (oneLine === '') return fallback;
  return oneLine.length > MAX_MESSAGE_LENGTH ? `${oneLine.slice(0, MAX_MESSAGE_LENGTH - 1)}…` : oneLine;
}

export function parseCreateTopicResult(value: unknown): CreateTopicResult {
  if (!isRecord(value) || typeof value['created'] !== 'boolean') malformed('create reply');
  if (value['created']) return Object.freeze({ created: true, topic: parseTopicSummary(value['topic']) });
  const reason = value['reason'];
  if (reason !== 'invalid_name' && reason !== 'exists') malformed('create reply');
  return Object.freeze({ created: false, reason, message: boundedMessage(value['message'], 'The topic could not be created.') });
}

export function parseWikiPage(value: unknown): WikiPage {
  if (!isRecord(value)) malformed('page');
  const name = parsePageName(value['name'] ?? value['page']);
  const content = value['content'];
  const modified = parseTimestamp(value['modified'], 'page');
  if (name === null || typeof content !== 'string' || content.length > MAX_PAGE_CONTENT_LENGTH || modified === null) {
    malformed('page');
  }
  return Object.freeze({ side: parseSide(value['side']), name, content, modified });
}

export function parsePageResult(value: unknown): PageResult {
  if (!isRecord(value) || typeof value['found'] !== 'boolean') malformed('page reply');
  if (!value['found']) return Object.freeze({ found: false });
  return Object.freeze({ found: true, page: parseWikiPage(value['page']) });
}

/** An issue's text on the renderer side: unchanged unless it is too long. */
function lintMessage(value: unknown): string {
  if (typeof value !== 'string') malformed('lint issue');
  return value.length > MAX_LINT_MESSAGE_LENGTH ? `${value.slice(0, MAX_LINT_MESSAGE_LENGTH - 1)}…` : value;
}

function parseLintIssue(value: unknown): LintIssue {
  if (!isRecord(value)) malformed('lint issue');
  const page = value['page'];
  if (page !== null && page !== undefined && typeof page !== 'string') malformed('lint issue');
  // A page name `wiki.read` would refuse cannot be opened, so the issue is kept without a link.
  return Object.freeze({ message: lintMessage(value['message']), page: parsePageName(page) });
}

function parseLintSide(value: unknown): LintSideStatus {
  if (!isRecord(value) || typeof value['passed'] !== 'boolean') malformed('lint side');
  const issues = value['issues'];
  const rawDetails = value['details'];
  let details: LintIssue[];
  if (Array.isArray(issues)) {
    // The helper's shape: `issues` is the CLI's text; `details` adds the pages.
    if (issues.length > MAX_LINT_ISSUES) malformed('lint side');
    if (rawDetails === undefined) {
      details = issues.map((message) => Object.freeze({ message: lintMessage(message), page: null }));
    } else {
      if (!Array.isArray(rawDetails) || rawDetails.length !== issues.length) malformed('lint side');
      details = rawDetails.map(parseLintIssue);
      issues.forEach((message, index) => {
        if (lintMessage(message) !== details[index]!.message) malformed('lint side');
      });
    }
  } else {
    // The renderer-facing shape: a count and the details.
    const count = parseCount(issues, 'lint side');
    if (!Array.isArray(rawDetails) || rawDetails.length !== count || count > MAX_LINT_ISSUES) malformed('lint side');
    details = rawDetails.map(parseLintIssue);
  }
  if (value['passed'] !== (details.length === 0)) malformed('lint side');
  return Object.freeze({ passed: value['passed'], issues: details.length, details: Object.freeze(details) });
}

/**
 * A lint status, from the renderer-facing shape or the helper's `lint.run`
 * result (whose per-side `issues` is the CLI's list of issue texts and
 * `details` the same issues with their pages). A side passes exactly when it
 * has no issues, and the topic passes exactly when both sides do.
 */
export function parseLintStatus(value: unknown): LintStatus {
  if (!isRecord(value)) malformed('lint reply');
  if (value['found'] === false) return Object.freeze({ found: false });
  const sides = isRecord(value['sides']) ? value['sides'] : value;
  if (typeof value['passed'] !== 'boolean') malformed('lint reply');
  const pro = parseLintSide(sides['pro']);
  const con = parseLintSide(sides['con']);
  if (value['passed'] !== (pro.passed && con.passed)) malformed('lint reply');
  return Object.freeze({ found: true, passed: value['passed'], pro, con });
}
