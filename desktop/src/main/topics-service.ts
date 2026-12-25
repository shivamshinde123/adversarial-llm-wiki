/**
 * The topic library's logic in the main process: lists, reads and creates
 * topics through the Python helper (`topics.list`, `topics.get`,
 * `topics.create`, `wiki.read`, `lint.run`), so an existing CLI `topics/`
 * folder opens as it is, with no migration.
 *
 * Every helper reply is checked with the shared parsers before it reaches the
 * renderer, and the renderer gets only what the library and the Sources and
 * Compile tab show (page names, source file names and sizes): no filesystem
 * paths, no helper error text except the core's own messages for a rejected
 * or duplicate topic name. Every other
 * failure is thrown, and the IPC layer turns it into one generic error.
 *
 * Electron-free: `main.ts` passes in the helper.
 */
import {
  boundedMessage,
  parseLintStatus,
  parseTopicDetail,
  parseTopicList,
  parseTopicSummary,
  parseWikiPage,
  validateTopicName,
  type CreateTopicResult,
  type LintStatus,
  type PageResult,
  type TopicGetResult,
  type TopicList,
  type TopicMode,
  type WikiSide,
} from '../shared/topics-contract.ts';
import { HelperError } from './helper-process.ts';
import type { HelperClient } from './settings-service.ts';

export interface TopicsServiceOptions {
  /** The running helper, or null when there is none. */
  readonly helper: () => HelperClient | null;
  /** Main-process log. */
  readonly log?: (line: string) => void;
}

/** What the topic IPC handlers call; `TopicsService` implements it. */
export interface TopicsHandlers {
  list(): Promise<TopicList>;
  get(topic: string): Promise<TopicGetResult>;
  create(name: string, mode: TopicMode): Promise<CreateTopicResult>;
  readPage(topic: string, side: WikiSide, page: string): Promise<PageResult>;
  lint(topic: string): Promise<LintStatus>;
}

const NOT_FOUND = Object.freeze({ found: false as const });

export class TopicsService implements TopicsHandlers {
  readonly #options: TopicsServiceOptions;
  readonly #log: (line: string) => void;

  constructor(options: TopicsServiceOptions) {
    this.#options = options;
    this.#log = options.log ?? (() => {});
  }

  async list(): Promise<TopicList> {
    const list = await this.#call('topics.list', undefined, parseTopicList);
    this.#log(`topics: listed ${list.topics.length}`);
    return list;
  }

  async get(topic: string): Promise<TopicGetResult> {
    try {
      return { found: true, topic: await this.#call('topics.get', { topic }, parseTopicDetail) };
    } catch (error) {
      if (isCode(error, 'topic_not_found')) return NOT_FOUND;
      throw error;
    }
  }

  async create(name: string, mode: TopicMode): Promise<CreateTopicResult> {
    // Checked here first so a bad name never reaches the helper; the message
    // is the core's (the shared fixture keeps the two in step).
    const check = validateTopicName(name);
    if (!check.ok) return { created: false, reason: 'invalid_name', message: check.message };
    try {
      const topic = await this.#call('topics.create', { topic: check.name, mode }, parseTopicSummary);
      this.#log(`topics: created a ${mode} topic`);
      return { created: true, topic };
    } catch (error) {
      if (isCode(error, 'topic_exists')) {
        return { created: false, reason: 'exists', message: boundedMessage(error.message, 'That topic already exists.') };
      }
      if (isCode(error, 'invalid_topic_name')) {
        return { created: false, reason: 'invalid_name', message: boundedMessage(error.message, 'That name cannot be used.') };
      }
      throw error;
    }
  }

  async readPage(topic: string, side: WikiSide, page: string): Promise<PageResult> {
    try {
      const parsed = await this.#call('wiki.read', { topic, side, page }, parseWikiPage);
      // The reply must be the page that was asked for.
      if (parsed.side !== side || parsed.name !== page) throw new MalformedReplyError('wiki.read');
      return { found: true, page: parsed };
    } catch (error) {
      if (isCode(error, 'page_not_found') || isCode(error, 'topic_not_found')) return NOT_FOUND;
      throw error;
    }
  }

  async lint(topic: string): Promise<LintStatus> {
    try {
      return await this.#call('lint.run', { topic }, parseLintStatus);
    } catch (error) {
      if (isCode(error, 'topic_not_found')) return NOT_FOUND;
      throw error;
    }
  }

  /** Sends one request and checks the reply; a malformed reply is a failure, not a refused request. */
  async #call<T>(method: string, params: Record<string, unknown> | undefined, parse: (value: unknown) => T): Promise<T> {
    const helper = this.#options.helper();
    if (helper === null) throw new HelperError('helper_unavailable', 'The helper is not running.');
    let reply: unknown;
    try {
      reply = await helper.request(method, params);
    } catch (error) {
      this.#log(`topics: ${method} failed: ${error instanceof HelperError ? error.code : 'unexpected error'}`);
      throw error;
    }
    try {
      return parse(reply);
    } catch {
      this.#log(`topics: ${method} reply was malformed`);
      throw new MalformedReplyError(method);
    }
  }
}

/** The helper answered with something the contract does not allow. */
export class MalformedReplyError extends Error {
  constructor(method: string) {
    super(`The helper's ${method} reply was malformed`);
    this.name = 'MalformedReplyError';
  }
}

function isCode(error: unknown, code: string): error is HelperError {
  return error instanceof HelperError && error.code === code;
}
