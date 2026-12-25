/**
 * The "Both sides" topic view in the split-screen format the owner chose
 * on 2026-12-25 (issue #51): the question as a huge heading, Side A (for)
 * and Side B (against) as two tinted halves, and a footer with the latest
 * debate's clarifying questions and an answer box.
 *
 * Everything shown comes from the topic's own files through the existing
 * `window.wiki` API; nothing new crosses IPC:
 *
 * - claim rows: the `## [[slug]]` entries of each side's `index.md` (the
 *   index summary gives the one-line point), with each claim page read for
 *   its title and, in auto topics, its frontmatter sources;
 * - "N sources, updated <date>": the side's `log.md`, which the compiler
 *   writes in both modes;
 * - the stance sentence, the assumption card and the questions: the latest
 *   debate (`debates.list`, newest first, then `debates.get`);
 * - the answer box: a real clarifying round (`debates.answer`) when the
 *   latest debate can take one, otherwise a new debate (`debates.start`).
 *   There is no free-form chat in the engine, and the box says so.
 *
 * Each half's sources (its claim rows and assumption card) can be hidden
 * on their own (issue #61), leaving the side's header, the question and
 * the answer box. Each side's label-and-toggles row and the answer box are
 * sticky in CSS, so they stay on screen while the claims scroll; a focused
 * control is scrolled out from under them.
 *
 * Wiki and debate text is untrusted model output. Plain text is written
 * with `textContent`; the only markup is the sanitized fragment from
 * `wiki-markdown.ts` (a claim page, and the cited sentence in the card).
 * The document is passed in, so tests drive this module under jsdom.
 */
import {
  isStopWord,
  MAX_ANSWER_LENGTH,
  MAX_QUESTION_LENGTH,
  type DebateEvent,
  type DebateResult,
  type DebateView,
} from '../shared/debate-contract.ts';
import { parseExternalUrl } from '../shared/ipc-contract.ts';
import type { WikiApi } from '../shared/renderer-api.ts';
import { parsePageName, pyStrip, WIKI_SIDES, type TopicDetail, type WikiSide } from '../shared/topics-contract.ts';
import { DEBATE_SCREEN_MESSAGES, parseDebateOutput, splitAssumptions, type OutputSections } from './debate-screen.ts';
import {
  citedSentence,
  formatDate,
  indexDate,
  leadSentence,
  nameFromSlug,
  pageBody,
  pageTitle,
  parseIndexClaims,
  parseLogMeta,
  parseQuestions,
  parseSideAssumptions,
  firstSentence,
  plainText,
  sourcesLabel,
} from './split-data.ts';
import { resolveWikiLink, splitFrontmatter, type WikiRenderer } from './wiki-markdown.ts';

/** Most claim pages read per side to show their titles; more are listed by their slug. */
export const MAX_CLAIM_PAGES = 40;

const LETTER: Readonly<Record<WikiSide, string>> = { pro: 'A', con: 'B' };

export const SPLIT_MESSAGES = Object.freeze({
  sideTitle: (side: WikiSide, topic: string) => `Side ${LETTER[side]}, ${side === 'pro' ? 'for' : 'against'} ${topic}`,
  expand: (side: WikiSide) => `Give ${LETTER[side]} more room`,
  even: 'Show both evenly',
  hideSources: 'Hide sources',
  showSources: 'Show sources',
  loading: 'Loading…',
  stanceFor: (topic: string) => `The case for ${topic}.`,
  stanceAgainst: (topic: string) => `The case against ${topic}.`,
  stanceMissing: 'Nothing here yet.',
  notBuilt: (side: WikiSide) =>
    `Side ${LETTER[side]} has no wiki yet. Add sources for it, or let the app search the web, then build it.`,
  sideFailed: 'This side could not be loaded. Open the topic again, or use Check for issues.',
  noClaims: 'This side’s index lists no claims yet. Rebuild the topic to fill it.',
  build: 'Add sources and build',
  cardEyebrow: 'Hidden assumption',
  noDebateTitle: 'No debate yet',
  noDebateText: 'Ask both sides a question below. The debate shows what each side takes for granted.',
  debatingTitle: 'Debating…',
  assumptionMissing: 'The debate did not name an assumption for this side.',
  groundedIn: 'Grounded in',
  debateFailed: 'The latest debate could not be loaded. Open Past debates to see the others.',
  questionsTitle: (count: number) => `${count} question${count === 1 ? '' : 's'} for you`,
  questionsUnnumbered: 'Questions for you',
  startTitle: 'Start a debate',
  startNote: 'Ask a question and each side argues its case from its own wiki. Then you get three questions to answer before you decide.',
  buildTitle: 'Build both sides first',
  buildNote: 'A debate needs both wikis. Add sources for each side, or let the app search the web, then build.',
  answerLabel: 'Answer, or ask either side anything',
  askLabel: 'Ask both sides a question',
  answerHint: (round: number) =>
    `Saved as your answer for round ${round}, together with anything you ask. Both sides then come back with sharper questions. It is not a chat.`,
  askHint: 'Starts a new debate. Each side argues from its own wiki; this takes three model calls.',
  completeHint: (max: number) => `This debate has used all ${max} rounds. What you send now starts a new debate.`,
  legacyHint: 'The latest debate was saved by an older version and cannot take answers. What you send starts a new debate.',
  send: 'Send',
  start: 'Start debate',
  stop: 'Stop',
  you: (text: string) => `You: ${text}`,
  starting: 'Starting the debate…',
  answering: 'Sending your answer…',
  stopping: 'Stopping at the next step…',
  elsewhere: 'A debate step for this topic is running in Past debates. Wait for it to finish.',
  stopWord: 'Nothing was sent. The debate stays saved; answer whenever you are ready.',
  emptyAnswer: 'Type an answer or a question first.',
  answerTooLong: `An answer is at most ${MAX_ANSWER_LENGTH.toLocaleString('en-US')} characters.`,
  questionTooLong: `A question is at most ${MAX_QUESTION_LENGTH.toLocaleString('en-US')} characters.`,
  requestFailed: DEBATE_SCREEN_MESSAGES.requestFailed,
  pageFailed: 'This claim could not be loaded.',
  pageGone: 'This claim is not in this wiki any more. Rebuild the topic, or use Check for issues.',
  readerSide: (side: WikiSide) => `Side ${LETTER[side]} · full claim`,
  sourcesMeta: (count: number | null, date: string | null) =>
    [count === null ? null : sourcesLabel(count), date === null ? null : `updated ${formatDate(date)}`]
      .filter((part): part is string => part !== null)
      .join(', '),
});

/** Plain words for each step of a running debate, from the helper's stage names. */
const STAGE_TEXT: Readonly<Record<string, string>> = {
  retrieve: 'Finding the relevant claims on each side…',
  retrieved: 'Finding the relevant claims on each side…',
  argue_pro: 'Side A is making its case…',
  argue_con: 'Side B is making its case…',
  assumptions: 'Looking for what each side takes for granted…',
  followup: 'Both sides are preparing sharper questions…',
};

type Tone = 'info' | 'ok' | 'error';

interface Claim {
  readonly page: string;
  name: string;
  point: string;
  sources: number | null;
}

type SideLoad =
  | { readonly kind: 'loading' }
  | { readonly kind: 'missing' }
  | { readonly kind: 'error' }
  | { readonly kind: 'ready'; readonly claims: Claim[]; readonly sources: number | null; readonly updated: string | null };

type Latest =
  | { readonly kind: 'loading' }
  | { readonly kind: 'none' }
  | { readonly kind: 'error' }
  | { readonly kind: 'saved'; readonly debate: DebateView }
  | { readonly kind: 'legacy'; readonly question: string | null; readonly parts: OutputSections };

interface Run {
  readonly mode: 'start' | 'answer';
  readonly text: string;
  stage: string;
  stopping: boolean;
}

interface TopicData {
  readonly topic: TopicDetail;
  readonly signature: string;
  readonly sides: Record<WikiSide, SideLoad>;
  latest: Latest;
}

/** What one side of the debate says, read from a saved debate or an older output.md. */
interface DebateSide {
  readonly argument: string | null;
  readonly assumption: string | null;
  readonly articles: readonly string[];
}

export interface SplitViewOptions {
  readonly document: Document;
  readonly api: WikiApi;
  readonly renderer: WikiRenderer;
  /** `navigator.onLine`; defaults to online. */
  readonly online?: () => boolean;
  /** Opens Sources and building (Rebuild, and the build actions of the empty states). */
  readonly openCompile: () => void;
  /** Called after this view saved a debate or a round, so Past debates can refresh its list. */
  readonly onDebateSaved?: (topic: string, debate: DebateView) => void;
  /** Whether Past debates is running a debate step of this topic. */
  readonly runningElsewhere?: (topic: string) => boolean;
}

function byId<T extends Element>(doc: Document, id: string): T {
  const found = doc.getElementById(id);
  if (found === null) throw new Error(`Missing element #${id}`);
  return found as unknown as T;
}

function signature(topic: TopicDetail): string {
  return JSON.stringify([topic.name, topic.lastCompiled, topic.mode, topic.sides.pro.pages, topic.sides.con.pages]);
}

function say(target: HTMLElement, text: string, tone: Tone = 'info'): void {
  target.textContent = text;
  target.dataset['tone'] = tone;
}

export class SplitView {
  readonly #doc: Document;
  readonly #api: WikiApi;
  readonly #renderer: WikiRenderer;
  readonly #openCompile: () => void;
  readonly #onDebateSaved: (topic: string, debate: DebateView) => void;
  readonly #runningElsewhere: (topic: string) => boolean;
  readonly #ui;
  #data: TopicData | null = null;
  #generation = 0;
  #expanded: WikiSide | null = null;
  /** Sides whose sources (claim rows and assumption card) are hidden; both show when a topic opens. */
  readonly #collapsed: Record<WikiSide, boolean> = { pro: false, con: false };
  #keyConfigured = false;
  #online: boolean;
  /** Running debate steps by topic (lower case), so a step keeps going while another topic is open. */
  readonly #runs = new Map<string, Run>();
  /** The last result message per topic (lower case). */
  readonly #results = new Map<string, { text: string; tone: Tone }>();
  /** The claim pages opened, most recent last; empty when the halves show. */
  #reader: Array<{ side: WikiSide; page: string }> = [];
  #readerRequest = 0;
  /** The control that opened the first claim page, focused again on the way back. */
  #returnFocus: { side: WikiSide; page: string } | null = null;

  constructor(options: SplitViewOptions) {
    this.#doc = options.document;
    this.#api = options.api;
    this.#renderer = options.renderer;
    this.#openCompile = options.openCompile;
    this.#onDebateSaved = options.onDebateSaved ?? (() => {});
    this.#runningElsewhere = options.runningElsewhere ?? (() => false);
    this.#online = options.online?.() ?? true;
    const doc = this.#doc;
    const half = (side: WikiSide) => ({
      root: byId<HTMLElement>(doc, `half-${side}`),
      head: byId<HTMLElement>(doc, `half-head-${side}`),
      title: byId<HTMLElement>(doc, `half-title-${side}`),
      expand: byId<HTMLButtonElement>(doc, `expand-${side}`),
      sources: byId<HTMLButtonElement>(doc, `hide-sources-${side}`),
      stance: byId<HTMLElement>(doc, `stance-${side}`),
      status: byId<HTMLElement>(doc, `half-status-${side}`),
      empty: byId<HTMLElement>(doc, `half-empty-${side}`),
      emptyText: byId<HTMLElement>(doc, `half-empty-text-${side}`),
      build: byId<HTMLButtonElement>(doc, `half-build-${side}`),
      claims: byId<HTMLElement>(doc, `claims-${side}`),
      card: byId<HTMLElement>(doc, `card-${side}`),
      cardEyebrow: byId<HTMLElement>(doc, `card-eyebrow-${side}`),
      cardTitle: byId<HTMLElement>(doc, `card-title-${side}`),
      cardText: byId<HTMLElement>(doc, `card-text-${side}`),
      meta: byId<HTMLElement>(doc, `meta-${side}`),
    });
    this.#ui = {
      split: byId<HTMLElement>(doc, 'split-view'),
      question: byId<HTMLElement>(doc, 'split-question'),
      status: byId<HTMLElement>(doc, 'split-status'),
      half: { pro: half('pro'), con: half('con') },
      questionsTitle: byId<HTMLElement>(doc, 'questions-title'),
      questionsList: byId<HTMLOListElement>(doc, 'questions-list'),
      questionsMarkdown: byId<HTMLElement>(doc, 'questions-markdown'),
      questionsNote: byId<HTMLElement>(doc, 'questions-note'),
      footerBuild: byId<HTMLButtonElement>(doc, 'footer-build'),
      form: byId<HTMLFormElement>(doc, 'answer-form'),
      label: byId<HTMLElement>(doc, 'answer-label'),
      echo: byId<HTMLElement>(doc, 'answer-echo'),
      input: byId<HTMLInputElement>(doc, 'answer-input'),
      send: byId<HTMLButtonElement>(doc, 'answer-send'),
      stop: byId<HTMLButtonElement>(doc, 'answer-stop'),
      hint: byId<HTMLElement>(doc, 'answer-hint'),
      progress: byId<HTMLElement>(doc, 'answer-progress'),
      error: byId<HTMLElement>(doc, 'answer-error'),
      reader: byId<HTMLElement>(doc, 'claim-reader'),
      readerBack: byId<HTMLButtonElement>(doc, 'reader-back'),
      readerSide: byId<HTMLElement>(doc, 'reader-side'),
      readerTitle: byId<HTMLElement>(doc, 'reader-title'),
      readerStatus: byId<HTMLElement>(doc, 'reader-status'),
      readerContent: byId<HTMLElement>(doc, 'reader-content'),
      readerSources: byId<HTMLElement>(doc, 'reader-sources'),
      readerSourcesList: byId<HTMLElement>(doc, 'reader-sources-list'),
    };
    this.#wire();
    this.#api.debates.onEvent((event) => this.#onEvent(event));
  }

  // -- public API ------------------------------------------------------------------

  /** Whether an element is part of this view, so link clicks in it open claims here. */
  contains(target: unknown): boolean {
    const node = target as Node | null;
    return node !== null && typeof node === 'object' && 'nodeType' in node && this.#ui.split.parentElement!.contains(node);
  }

  /** The side that has more room, or null when both are even. */
  get expanded(): WikiSide | null {
    return this.#expanded;
  }

  /** Whether a side's sources (claim rows and assumption card) are hidden. */
  collapsed(side: WikiSide): boolean {
    return this.#collapsed[side];
  }

  /** The claim page the reader shows, or null when the halves show. */
  get openClaim(): { side: WikiSide; page: string } | null {
    return this.#reader.at(-1) ?? null;
  }

  /** Whether this view is running a debate step of the topic. */
  isRunning(topic: string): boolean {
    return this.#runs.has(topic.toLowerCase());
  }

  /** Shows a topic (null for none). Reloads its wikis and latest debate when they may have changed. */
  show(topic: TopicDetail | null): void {
    const previous = this.#data;
    if (topic === null) {
      this.#generation += 1;
      this.#data = null;
      this.#closeReader(false);
      this.#render();
      return;
    }
    const sig = signature(topic);
    if (previous !== null && previous.signature === sig) {
      // The same wikis (a source file was added or removed): keep what was loaded.
      this.#data = { ...previous, topic };
      this.#render();
      return;
    }
    if (previous === null || previous.topic.name.toLowerCase() !== topic.name.toLowerCase()) {
      this.#closeReader(false);
      this.#expanded = null;
      for (const side of WIKI_SIDES) this.#collapsed[side] = false;
      this.#ui.input.value = '';
    }
    const generation = ++this.#generation;
    const data: TopicData = {
      topic,
      signature: sig,
      sides: { pro: { kind: 'loading' }, con: { kind: 'loading' } },
      latest: { kind: 'loading' },
    };
    this.#data = data;
    this.#render();
    for (const side of WIKI_SIDES) void this.#loadSide(data, side, generation);
    void this.#loadLatest(data, generation);
  }

  /**
   * The Debates tab started (true) or finished (false) a debate step of a
   * topic: the answer box waits while it runs, and the latest debate is
   * reloaded when it ends.
   */
  debateRunChanged(topic: string, running: boolean): void {
    const data = this.#data;
    if (data === null || data.topic.name.toLowerCase() !== topic.toLowerCase()) return;
    if (running) this.#renderFooter();
    else void this.#loadLatest(data, this.#generation);
  }

  setKeyConfigured(configured: boolean): void {
    this.#keyConfigured = configured;
    this.#renderFooter();
  }

  setOnline(online: boolean): void {
    this.#online = online;
    this.#renderFooter();
  }

  /** Gives one side more room, or shows both evenly again when that side already has it. */
  toggleExpanded(side: WikiSide): void {
    this.#expanded = this.#expanded === side ? null : side;
    this.#renderExpanded();
  }

  /** Hides one side's sources, or shows them again; the other side keeps its own state. */
  toggleSources(side: WikiSide): void {
    this.#collapsed[side] = !this.#collapsed[side];
    this.#renderVisibility(side);
  }

  /** Opens a claim page of one side in the reader; Back returns to the previous page or the halves. */
  async openClaimPage(side: WikiSide, page: string): Promise<void> {
    const data = this.#data;
    if (data === null || parsePageName(page) === null) return;
    if (this.#reader.length === 0) this.#returnFocus = { side, page };
    const top = this.#reader.at(-1);
    if (top === undefined || top.side !== side || top.page !== page) this.#reader.push({ side, page });
    await this.#showReaderPage();
  }

  /** Goes back one claim page, or to the halves after the first. */
  async back(): Promise<void> {
    this.#reader.pop();
    if (this.#reader.length === 0) {
      this.#closeReader(true);
      return;
    }
    await this.#showReaderPage();
  }

  /** Sends the answer box: a clarifying round of the latest debate when it can take one, else a new debate. */
  async send(): Promise<void> {
    const data = this.#data;
    if (data === null) return;
    const topic = data.topic.name;
    const key = topic.toLowerCase();
    if (this.#runs.has(key) || this.#blocked(data) !== null) return;
    const ui = this.#ui;
    const text = ui.input.value;
    const answerable = this.#answerable(data.latest);
    if (answerable !== null && isStopWord(text)) {
      ui.input.value = '';
      this.#results.set(key, { text: SPLIT_MESSAGES.stopWord, tone: 'info' });
      this.#renderFooter();
      return;
    }
    const problem = textProblem(text, answerable === null ? MAX_QUESTION_LENGTH : MAX_ANSWER_LENGTH, answerable === null);
    if (problem !== null) {
      this.#results.set(key, { text: problem, tone: 'error' });
      this.#renderFooter();
      return;
    }
    const clean = pyStrip(text);
    const run: Run = {
      mode: answerable === null ? 'start' : 'answer',
      text: clean,
      stage: answerable === null ? SPLIT_MESSAGES.starting : SPLIT_MESSAGES.answering,
      stopping: false,
    };
    this.#runs.set(key, run);
    this.#results.delete(key);
    ui.input.value = '';
    this.#render();
    let result: DebateResult | null = null;
    try {
      result =
        answerable === null
          ? await this.#api.debates.start(topic, clean)
          : await this.#api.debates.answer(topic, answerable.debateId, clean);
    } catch {
      this.#results.set(key, { text: SPLIT_MESSAGES.requestFailed, tone: 'error' });
    }
    this.#runs.delete(key);
    const shown = this.#isShown(topic);
    if (result !== null && result.ok) {
      if (shown && this.#data !== null) this.#data.latest = { kind: 'saved', debate: result.debate };
      this.#results.delete(key);
      this.#onDebateSaved(topic, result.debate);
    } else if (result !== null) {
      this.#results.set(key, { text: result.message, tone: result.reason === 'cancelled' ? 'info' : 'error' });
    }
    if (result === null || !result.ok) {
      // Nothing is lost: the text goes back into the box if it is still empty.
      if (shown && ui.input.value === '') ui.input.value = clean;
    }
    if (shown) this.#render();
  }

  /** Asks the running step of the shown topic to stop; nothing is saved for it. */
  async stop(): Promise<void> {
    const data = this.#data;
    if (data === null) return;
    const run = this.#runs.get(data.topic.name.toLowerCase());
    if (run === undefined || run.stopping) return;
    run.stopping = true;
    this.#renderFooter();
    try {
      await this.#api.debates.stop(data.topic.name);
    } catch {
      // The step's own result says what happened.
    }
  }

  // -- loading ------------------------------------------------------------------------

  #isShown(topic: string): boolean {
    return this.#data !== null && this.#data.topic.name.toLowerCase() === topic.toLowerCase();
  }

  #current(data: TopicData, generation: number): boolean {
    return this.#data === data && this.#generation === generation;
  }

  async #loadSide(data: TopicData, side: WikiSide, generation: number): Promise<void> {
    const topic = data.topic;
    const info = topic.sides[side];
    if (!info.compiled) {
      data.sides[side] = { kind: 'missing' };
      if (this.#current(data, generation)) this.#renderHalf(side);
      return;
    }
    const read = async (page: string) => {
      try {
        const result = await this.#api.topics.readPage(topic.name, side, page);
        return result.found ? result.page.content : null;
      } catch {
        return null;
      }
    };
    const [index, log] = await Promise.all([read('index.md'), info.pages.includes('log.md') ? read('log.md') : Promise.resolve(null)]);
    if (!this.#current(data, generation)) return;
    if (index === null) {
      data.sides[side] = { kind: 'error' };
      this.#renderHalf(side);
      return;
    }
    const claims: Claim[] = [];
    const seen = new Set<string>();
    for (const entry of parseIndexClaims(index)) {
      const page = resolveWikiLink(entry.target, info.pages);
      if (page === null || page === 'index.md' || page === 'log.md' || seen.has(page)) continue;
      seen.add(page);
      claims.push({ page, name: nameFromSlug(page), point: firstSentence(plainText(entry.summary)), sources: null });
    }
    const meta = log === null ? { sources: null, date: null } : parseLogMeta(log);
    const manualSources = topic.mode === 'manual' && info.sources.length > 0 ? info.sources.length : null;
    data.sides[side] = {
      kind: 'ready',
      claims,
      sources: meta.sources ?? manualSources,
      updated: meta.date ?? indexDate(index) ?? topic.lastCompiled,
    };
    this.#renderHalf(side);
    // Each claim page gives the claim its title, a point when the index has none, and its sources.
    await Promise.all(
      claims.slice(0, MAX_CLAIM_PAGES).map(async (claim) => {
        const content = await read(claim.page);
        if (content === null) return;
        claim.name = pageTitle(content) ?? claim.name;
        if (claim.point === '') claim.point = leadSentence(pageBody(content));
        const sources = splitFrontmatter(content).frontmatter?.sources.length ?? 0;
        claim.sources = sources > 0 ? sources : null;
      }),
    );
    if (this.#current(data, generation)) this.#renderHalf(side);
  }

  async #loadLatest(data: TopicData, generation: number): Promise<void> {
    const topic = data.topic.name;
    let latest: Latest;
    try {
      const list = await this.#api.debates.list(topic);
      const entry = list.found ? list.debates[0] : undefined;
      if (entry === undefined) {
        latest = { kind: 'none' };
      } else {
        const got = await this.#api.debates.get(topic, entry.debateId);
        if (!got.found) latest = { kind: 'error' };
        else if (got.debate !== null) latest = { kind: 'saved', debate: got.debate };
        else latest = { kind: 'legacy', question: entry.question, parts: parseDebateOutput(got.output) };
      }
    } catch {
      latest = { kind: 'error' };
    }
    if (!this.#current(data, generation)) return;
    data.latest = latest;
    this.#render();
  }

  // -- debate parts ---------------------------------------------------------------------

  /** The latest debate when it can take another clarifying round. */
  #answerable(latest: Latest): DebateView | null {
    if (latest.kind !== 'saved') return null;
    const debate = latest.debate;
    return debate.status === 'open' && debate.roundsRemaining > 0 ? debate : null;
  }

  #debateSide(latest: Latest, side: WikiSide): DebateSide | null {
    if (latest.kind === 'saved') {
      const debate = latest.debate;
      const assumptions = parseSideAssumptions(splitAssumptions(debate.assumptions).assumptions);
      return {
        argument: side === 'pro' ? debate.proArgument : debate.conArgument,
        assumption: assumptions[side],
        articles: side === 'pro' ? debate.proArticles : debate.conArticles,
      };
    }
    if (latest.kind === 'legacy') {
      const parts = latest.parts;
      const assumptions = parts.assumptions === null ? { pro: null, con: null } : parseSideAssumptions(parts.assumptions);
      return { argument: side === 'pro' ? parts.pro : parts.con, assumption: assumptions[side], articles: [] };
    }
    return null;
  }

  /** The clarifying questions to answer next, as markdown; null when there is no debate. */
  #questionsMarkdown(latest: Latest): string | null {
    if (latest.kind === 'saved') {
      const debate = latest.debate;
      return debate.rounds.length === 0 ? (splitAssumptions(debate.assumptions).questions ?? null) : debate.latestQuestions;
    }
    if (latest.kind === 'legacy') return latest.parts.questions;
    return null;
  }

  #question(data: TopicData): string {
    const run = this.#runs.get(data.topic.name.toLowerCase());
    if (run?.mode === 'start') return run.text;
    const latest = data.latest;
    if (latest.kind === 'saved') return latest.debate.question;
    if (latest.kind === 'legacy') return latest.question ?? latest.parts.question ?? data.topic.name;
    return data.topic.name;
  }

  /** Why the answer box cannot send, or null when it can. */
  #blocked(data: TopicData): string | null {
    const topic = data.topic;
    if (!topic.compiled.pro || !topic.compiled.con) return DEBATE_SCREEN_MESSAGES.notCompiled;
    if (!this.#online) return DEBATE_SCREEN_MESSAGES.offline;
    if (!this.#keyConfigured) return DEBATE_SCREEN_MESSAGES.noKey;
    if (this.#runningElsewhere(topic.name)) return SPLIT_MESSAGES.elsewhere;
    return null;
  }

  // -- events --------------------------------------------------------------------------

  #onEvent(event: DebateEvent): void {
    const run = this.#runs.get(event.topic.toLowerCase());
    if (run === undefined || event.kind !== 'stage') return;
    const text = STAGE_TEXT[event.name];
    if (text === undefined) return;
    run.stage = text;
    if (this.#isShown(event.topic)) {
      this.#renderFooter();
      for (const side of WIKI_SIDES) this.#renderCard(side);
    }
  }

  // -- rendering ------------------------------------------------------------------------

  #render(): void {
    const data = this.#data;
    const ui = this.#ui;
    if (data === null) {
      ui.question.textContent = '';
      return;
    }
    ui.question.textContent = this.#question(data);
    say(ui.status, data.latest.kind === 'error' ? SPLIT_MESSAGES.debateFailed : '', data.latest.kind === 'error' ? 'error' : 'info');
    for (const side of WIKI_SIDES) this.#renderHalf(side);
    this.#renderExpanded();
    this.#renderFooter();
  }

  #renderExpanded(): void {
    for (const side of WIKI_SIDES) {
      const half = this.#ui.half[side];
      const active = this.#expanded === side;
      half.root.dataset['expanded'] = String(active);
      half.expand.setAttribute('aria-pressed', String(active));
      half.expand.textContent = active ? SPLIT_MESSAGES.even : SPLIT_MESSAGES.expand(side);
    }
  }

  #renderHalf(side: WikiSide): void {
    const data = this.#data;
    if (data === null) return;
    const half = this.#ui.half[side];
    const load = data.sides[side];
    const topic = data.topic.name;
    half.title.textContent = SPLIT_MESSAGES.sideTitle(side, topic);
    // The pinned row keeps the label to one line; a long topic name is cut with an ellipsis, so the full one is a tooltip.
    half.title.title = half.title.textContent;
    half.empty.hidden = load.kind !== 'missing';
    half.meta.hidden = load.kind !== 'ready';
    this.#renderVisibility(side);
    if (load.kind === 'missing') {
      half.stance.textContent = SPLIT_MESSAGES.stanceMissing;
      half.emptyText.textContent = SPLIT_MESSAGES.notBuilt(side);
      say(half.status, '');
      half.claims.replaceChildren();
      return;
    }
    const debateSide = this.#debateSide(data.latest, side);
    const lead = debateSide?.argument ? leadSentence(debateSide.argument) : '';
    half.stance.textContent = lead !== '' ? lead : side === 'pro' ? SPLIT_MESSAGES.stanceFor(topic) : SPLIT_MESSAGES.stanceAgainst(topic);
    if (load.kind === 'loading') {
      say(half.status, SPLIT_MESSAGES.loading);
      half.claims.replaceChildren();
    } else if (load.kind === 'error') {
      say(half.status, SPLIT_MESSAGES.sideFailed, 'error');
      half.claims.replaceChildren();
    } else {
      say(half.status, load.claims.length === 0 ? SPLIT_MESSAGES.noClaims : '');
      half.claims.replaceChildren(...load.claims.map((claim) => this.#claimRow(side, claim)));
      half.meta.textContent = SPLIT_MESSAGES.sourcesMeta(load.sources, load.updated);
      half.meta.hidden = half.meta.textContent === '';
    }
    this.#renderCard(side);
  }

  /** Shows or hides a side's claim rows and card, and sets its sources toggle to match. */
  #renderVisibility(side: WikiSide): void {
    const half = this.#ui.half[side];
    const collapsed = this.#collapsed[side];
    const load = this.#data?.sides[side] ?? null;
    half.root.dataset['collapsed'] = String(collapsed);
    half.claims.hidden = collapsed || load?.kind !== 'ready';
    half.card.hidden = collapsed || load === null || load.kind === 'missing';
    // A side with no wiki yet has nothing to hide: its build invitation shows instead.
    half.sources.hidden = load?.kind === 'missing';
    half.sources.setAttribute('aria-expanded', String(!collapsed));
    half.sources.textContent = collapsed ? SPLIT_MESSAGES.showSources : SPLIT_MESSAGES.hideSources;
  }

  #claimRow(side: WikiSide, claim: Claim): HTMLElement {
    const doc = this.#doc;
    const li = doc.createElement('li');
    li.className = 'claim';
    li.dataset['page'] = claim.page;
    const text = doc.createElement('div');
    text.className = 'claim-text';
    const name = doc.createElement('button');
    name.type = 'button';
    name.className = 'claim-name';
    name.textContent = claim.name;
    name.addEventListener('click', () => void this.openClaimPage(side, claim.page));
    text.append(name);
    if (claim.point !== '') {
      const point = doc.createElement('p');
      point.className = 'claim-point';
      point.textContent = claim.point;
      text.append(point);
    }
    const link = doc.createElement('span');
    link.className = 'claim-link';
    const anchor = doc.createElement('a');
    anchor.href = '#';
    anchor.className = 'wiki-link';
    anchor.setAttribute('data-wiki-page', claim.page);
    anchor.textContent = `[[${claim.page.replace(/\.md$/i, '')}]]`;
    link.append(anchor);
    if (claim.sources !== null) link.append(` · ${sourcesLabel(claim.sources)}`);
    li.append(text, link);
    return li;
  }

  #renderCard(side: WikiSide): void {
    const data = this.#data;
    if (data === null) return;
    const half = this.#ui.half[side];
    const run = this.#runs.get(data.topic.name.toLowerCase());
    half.cardEyebrow.textContent = SPLIT_MESSAGES.cardEyebrow;
    if (run?.mode === 'start') {
      half.cardTitle.textContent = SPLIT_MESSAGES.debatingTitle;
      half.cardText.replaceChildren(this.#paragraph(run.stage));
      return;
    }
    const latest = data.latest;
    if (latest.kind === 'loading') {
      half.cardTitle.textContent = SPLIT_MESSAGES.loading;
      half.cardText.replaceChildren();
      return;
    }
    const debateSide = this.#debateSide(latest, side);
    if (debateSide === null) {
      half.cardTitle.textContent = SPLIT_MESSAGES.noDebateTitle;
      half.cardText.replaceChildren(this.#paragraph(SPLIT_MESSAGES.noDebateText));
      return;
    }
    const assumption = debateSide.assumption === null ? '' : leadSentence(debateSide.assumption);
    half.cardTitle.textContent = assumption === '' ? SPLIT_MESSAGES.assumptionMissing : assumption;
    const pages = data.topic.sides[side].pages;
    const argument = debateSide.argument ?? '';
    const cited = citedSentence(argument, pages);
    if (cited !== null) {
      half.cardText.replaceChildren(this.#renderer.renderBody(cited, pages));
      return;
    }
    // No sentence links a claim: the argument's first sentence, then the first article it was built on.
    const parts: Node[] = [];
    const lead = leadSentence(argument);
    if (lead !== '') parts.push(this.#paragraph(lead));
    const article = debateSide.articles.map((slug) => resolveWikiLink(slug, pages)).find((page) => page !== null);
    if (article !== undefined && article !== null) {
      const p = this.#doc.createElement('p');
      const anchor = this.#doc.createElement('a');
      anchor.href = '#';
      anchor.className = 'wiki-link';
      anchor.setAttribute('data-wiki-page', article);
      anchor.textContent = `[[${article.replace(/\.md$/i, '')}]]`;
      p.append(`${SPLIT_MESSAGES.groundedIn} `, anchor);
      parts.push(p);
    }
    half.cardText.replaceChildren(...parts);
  }

  #renderFooter(): void {
    const data = this.#data;
    const ui = this.#ui;
    if (data === null) return;
    const key = data.topic.name.toLowerCase();
    const run = this.#runs.get(key);
    const latest = data.latest;
    const compiled = data.topic.compiled.pro && data.topic.compiled.con;

    // Left: the questions, or what to do first.
    const markdown = this.#questionsMarkdown(latest);
    const questions = markdown === null ? [] : parseQuestions(markdown);
    ui.footerBuild.hidden = compiled;
    ui.questionsList.hidden = questions.length === 0;
    ui.questionsMarkdown.hidden = true;
    ui.questionsNote.hidden = false;
    if (!compiled) {
      ui.questionsTitle.textContent = SPLIT_MESSAGES.buildTitle;
      ui.questionsList.replaceChildren();
      ui.questionsNote.textContent = SPLIT_MESSAGES.buildNote;
    } else if (markdown === null || (questions.length === 0 && markdown.trim() === '')) {
      ui.questionsTitle.textContent = SPLIT_MESSAGES.startTitle;
      ui.questionsList.replaceChildren();
      ui.questionsNote.textContent = latest.kind === 'loading' ? SPLIT_MESSAGES.loading : SPLIT_MESSAGES.startNote;
    } else if (questions.length === 0) {
      ui.questionsTitle.textContent = SPLIT_MESSAGES.questionsUnnumbered;
      ui.questionsList.replaceChildren();
      ui.questionsMarkdown.hidden = false;
      ui.questionsMarkdown.replaceChildren(this.#renderer.renderBody(markdown, []));
      ui.questionsNote.hidden = true;
    } else {
      ui.questionsTitle.textContent = SPLIT_MESSAGES.questionsTitle(questions.length);
      ui.questionsList.replaceChildren(
        ...questions.map((question) => {
          const li = this.#doc.createElement('li');
          li.textContent = question;
          return li;
        }),
      );
      ui.questionsNote.hidden = true;
    }

    // Right: the answer box.
    ui.form.hidden = !compiled;
    const answerable = this.#answerable(latest);
    ui.label.textContent = answerable !== null ? SPLIT_MESSAGES.answerLabel : SPLIT_MESSAGES.askLabel;
    ui.send.textContent = answerable !== null ? SPLIT_MESSAGES.send : SPLIT_MESSAGES.start;
    ui.hint.textContent =
      answerable !== null
        ? SPLIT_MESSAGES.answerHint(answerable.nextRound)
        : latest.kind === 'saved'
          ? SPLIT_MESSAGES.completeHint(latest.debate.maxRounds)
          : latest.kind === 'legacy'
            ? SPLIT_MESSAGES.legacyHint
            : SPLIT_MESSAGES.askHint;
    const lastAnswer = latest.kind === 'saved' ? latest.debate.rounds.at(-1)?.answer ?? null : null;
    const echo = run !== undefined && run.mode === 'answer' ? run.text : run === undefined ? lastAnswer : null;
    ui.echo.hidden = echo === null;
    ui.echo.textContent = echo === null ? '' : SPLIT_MESSAGES.you(echo);

    const blocked = run === undefined ? this.#blocked(data) : null;
    const idle = run === undefined;
    ui.input.disabled = !idle;
    ui.send.disabled = !idle || blocked !== null || latest.kind === 'loading';
    ui.stop.hidden = idle;
    ui.stop.disabled = run?.stopping === true;
    ui.stop.textContent = SPLIT_MESSAGES.stop;
    // Progress and the reason sending is off go to the status line; a failed step goes to the alert.
    if (run !== undefined) say(ui.progress, run.stopping ? SPLIT_MESSAGES.stopping : run.stage);
    else say(ui.progress, blocked ?? '');
    const result = this.#results.get(key);
    say(ui.error, idle ? (result?.text ?? '') : '', result?.tone ?? 'info');
  }

  // -- claim reader --------------------------------------------------------------------

  async #showReaderPage(): Promise<void> {
    const data = this.#data;
    const top = this.#reader.at(-1);
    if (data === null || top === undefined) return;
    const ui = this.#ui;
    const { side, page } = top;
    const request = ++this.#readerRequest;
    ui.split.hidden = true;
    ui.reader.hidden = false;
    ui.reader.dataset['side'] = side;
    ui.readerSide.textContent = SPLIT_MESSAGES.readerSide(side);
    ui.readerTitle.textContent = this.#claimName(data, side, page);
    ui.readerContent.replaceChildren();
    ui.readerSources.hidden = true;
    say(ui.readerStatus, SPLIT_MESSAGES.loading);
    ui.readerTitle.focus?.({ preventScroll: false });
    let content: string | null = null;
    let message: string | null = null;
    try {
      const result = await this.#api.topics.readPage(data.topic.name, side, page);
      if (result.found) content = result.page.content;
      else message = SPLIT_MESSAGES.pageGone;
    } catch {
      message = SPLIT_MESSAGES.pageFailed;
    }
    if (request !== this.#readerRequest || this.#data !== data) return;
    if (content === null) {
      say(ui.readerStatus, message ?? SPLIT_MESSAGES.pageFailed, 'error');
      return;
    }
    say(ui.readerStatus, '');
    ui.readerTitle.textContent = pageTitle(content) ?? this.#claimName(data, side, page);
    const pages = data.topic.sides[side].pages;
    ui.readerContent.replaceChildren(this.#renderer.renderBody(pageBody(content), pages));
    this.#renderSources(splitFrontmatter(content).frontmatter?.sources ?? []);
  }

  #claimName(data: TopicData, side: WikiSide, page: string): string {
    const load = data.sides[side];
    const claim = load.kind === 'ready' ? load.claims.find((c) => c.page === page) : undefined;
    return claim?.name ?? nameFromSlug(page);
  }

  /** Frontmatter sources as links; anything but an http(s) URL is shown as text only. */
  #renderSources(sources: readonly string[]): void {
    const doc = this.#doc;
    const ui = this.#ui;
    ui.readerSources.hidden = sources.length === 0;
    ui.readerSourcesList.replaceChildren(
      ...sources.map((source) => {
        const li = doc.createElement('li');
        const url = parseExternalUrl(source);
        if (url === null) {
          const text = doc.createElement('span');
          text.className = 'inert-link';
          text.textContent = source;
          text.title = 'Not a web link, so it cannot be opened.';
          li.append(text);
        } else {
          const link = doc.createElement('a');
          link.className = 'external-link';
          link.href = url;
          link.textContent = url;
          link.title = url;
          li.append(link);
        }
        return li;
      }),
    );
  }

  #closeReader(restoreFocus: boolean): void {
    const ui = this.#ui;
    this.#readerRequest += 1;
    this.#reader = [];
    ui.reader.hidden = true;
    ui.split.hidden = false;
    ui.readerContent.replaceChildren();
    const target = this.#returnFocus;
    this.#returnFocus = null;
    if (!restoreFocus || target === null) return;
    const row = [...this.#ui.half[target.side].claims.querySelectorAll('.claim')].find(
      (item) => (item as HTMLElement).dataset['page'] === target.page,
    );
    const button = row?.querySelector('.claim-name') as HTMLButtonElement | null | undefined;
    button?.focus?.();
  }

  /**
   * Keeps a focused control of the view clear of the pinned side header and answer box: when
   * either covers it, the scroll container moves just enough to show it. The header's pinned
   * extent is its own height from the top of the scroll container, whether or not it is
   * pinned at this moment, so a control is cleared before the header reaches it too.
   */
  #keepFocusVisible(target: HTMLElement): void {
    const ui = this.#ui;
    if (ui.form.contains(target)) return;
    const half = WIKI_SIDES.map((side) => ui.half[side]).find((h) => h.root.contains(target));
    if (half?.head.contains(target)) return;
    const scroller = scrollParent(ui.split);
    if (scroller === null) return;
    const view = scroller.getBoundingClientRect();
    const top = view.top + (half === undefined ? 0 : half.head.offsetHeight);
    const bottom = ui.form.hidden ? view.bottom : Math.min(view.bottom, ui.form.getBoundingClientRect().top);
    const box = target.getBoundingClientRect();
    const margin = 8;
    if (box.top < top + margin) {
      scroller.scrollTop -= top + margin - box.top;
    } else if (box.bottom > bottom - margin) {
      // Down far enough to show the bottom edge, but never so far that the top goes under the header.
      scroller.scrollTop += Math.min(box.bottom - (bottom - margin), box.top - (top + margin));
    }
  }

  #paragraph(text: string): HTMLElement {
    const p = this.#doc.createElement('p');
    p.textContent = text;
    return p;
  }

  // -- wiring --------------------------------------------------------------------------

  #wire(): void {
    const ui = this.#ui;
    for (const side of WIKI_SIDES) {
      ui.half[side].expand.addEventListener('click', () => this.toggleExpanded(side));
      ui.half[side].sources.addEventListener('click', () => this.toggleSources(side));
      ui.half[side].build.addEventListener('click', () => this.#openCompile());
    }
    ui.footerBuild.addEventListener('click', () => this.#openCompile());
    ui.split.addEventListener('focusin', (event) => {
      const target = event.target as HTMLElement;
      this.#keepFocusVisible(target);
      // The browser may scroll the focused control into view after this event: check again once it has.
      this.#doc.defaultView?.requestAnimationFrame?.(() => {
        if (this.#doc.activeElement === target) this.#keepFocusVisible(target);
      });
    });
    ui.form.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.send();
    });
    ui.stop.addEventListener('click', () => void this.stop());
    ui.readerBack.addEventListener('click', () => void this.back());
  }
}

/** The nearest ancestor that scrolls (the topic view's #home-view in the app), or null. */
function scrollParent(element: HTMLElement): HTMLElement | null {
  const view = element.ownerDocument.defaultView;
  if (view === null) return null;
  for (let node = element.parentElement; node !== null; node = node.parentElement) {
    if (/auto|scroll/.test(view.getComputedStyle(node).overflowY)) return node;
  }
  return null;
}

/** Why a typed text cannot be sent, or null when it can. Mirrors the contract's checks for a clear message. */
function textProblem(value: string, limit: number, question: boolean): string | null {
  const trimmed = pyStrip(value);
  if (trimmed === '') return SPLIT_MESSAGES.emptyAnswer;
  if ([...trimmed].length > limit) return question ? SPLIT_MESSAGES.questionTooLong : SPLIT_MESSAGES.answerTooLong;
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(trimmed)) return DEBATE_SCREEN_MESSAGES.controlCharacters;
  return null;
}
