/**
 * The topic library and the screens of a topic.
 *
 * With no topic open, the start screen shows: "What are you deciding?" as
 * a huge heading, a form that creates a topic (by web research or from the
 * owner's own files, with optional side descriptions for web research), and
 * the list of topics with each one's state in plain words. Opening a topic
 * shows its Both sides view (`split-view.ts`); from there plain text
 * buttons open the topic's other screens, each with a Back button: Both
 * wikis (here: Side A and Side B side by side, or one at a time), Sources
 * and building (`compile-screen.ts`), Past debates (`debate-screen.ts`) and
 * Check for issues (`health-screen.ts`).
 *
 * Every value from the helper is written with `textContent` or as an
 * attribute set through the DOM API. The only markup that reaches the page
 * is wiki markdown, and only as the sanitized fragment `WikiRenderer`
 * returns. The document is passed in, so tests drive this module under
 * jsdom with a fake `window.wiki`.
 */
import { MAX_STANCE_LENGTH } from '../shared/compile-contract.ts';
import { parseExternalUrl } from '../shared/ipc-contract.ts';
import type { WikiApi } from '../shared/renderer-api.ts';
import {
  validateTopicName,
  WIKI_SIDES,
  type LintStatus,
  type TopicDetail,
  type TopicMode,
  type TopicSummary,
  type WikiSide,
} from '../shared/topics-contract.ts';
import { formatDate } from './split-data.ts';
import type { WikiRenderer } from './wiki-markdown.ts';

export type WikiLayout = 'split' | 'tabs';

/** Proposed default for the open layout decision in issue #28; the owner confirms it at merge. */
export const DEFAULT_LAYOUT: WikiLayout = 'split';
const LAYOUT_KEY = 'wiki-layout';

const LETTER: Readonly<Record<WikiSide, string>> = { pro: 'A', con: 'B' };

/** Where a topic's arguments come from, in plain words. */
export const MODE_LABEL: Readonly<Record<TopicMode, string>> = { manual: 'From your files', auto: 'From the web' };

export const LIBRARY_MESSAGES = Object.freeze({
  loadingTopics: 'Loading your topics…',
  topicsFailed: 'Your topics could not be loaded. The background helper may still be starting.',
  noTopics:
    'No topics yet. Name a decision above to start one, or choose a folder in Settings whose topics folder already has some.',
  loadingTopic: 'Opening the topic…',
  topicFailed: 'This topic could not be opened.',
  topicGone: 'This topic no longer exists. It may have been renamed or deleted outside the app.',
  notCompiled: (side: WikiSide) => `Side ${LETTER[side]} has no wiki yet. Build it from Sources and building.`,
  loadingPage: 'Loading…',
  pageFailed: 'This page could not be loaded.',
  pageGone: 'This page does not exist in this wiki.',
  createFailed: 'The topic could not be created. Open the logs from Settings for details.',
  sideTooLong: `A side description is at most ${MAX_STANCE_LENGTH.toLocaleString('en-US')} characters.`,
  sideControl: 'Remove the control characters from the side description and try again.',
  startAuto: 'Start research',
  startManual: 'Create and add files',
  explainAuto:
    'The app searches the web for each side and builds two wikis from what it reads, using model calls on your OpenRouter key. Building starts as soon as you press Start research. Leave the sides empty to argue for and against the name.',
  explainManual: 'You add files for each side next, then build the two wikis from them.',
  notBuilt: 'Not built yet',
  building: 'Building now',
  sideMissing: (side: WikiSide) => `Side ${LETTER[side]} not built yet`,
  built: (date: string) => `Built ${formatDate(date)}`,
  debates: (count: number) => `${count} debate${count === 1 ? '' : 's'}`,
  checking: 'Checking for issues…',
  checkFailed: 'Could not be checked',
  checkPassed: 'No issues found',
  checkFailedIssues: (count: number) => `${count} issue${count === 1 ? '' : 's'} to check`,
});

/** Storage for the layout choice; `localStorage` in the app. */
export interface LayoutStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export type TopicSection = 'overview' | 'wiki' | 'compile' | 'debates' | 'health';

const SECTIONS: readonly TopicSection[] = Object.freeze(['overview', 'wiki', 'compile', 'debates', 'health']);

/** What the start form asked for, after the topic was created. */
export interface CreatedTopic {
  readonly name: string;
  readonly mode: TopicMode;
  /** The side descriptions for web research; null when left empty, always null for own files. */
  readonly proStance: string | null;
  readonly conStance: string | null;
}

export interface LibraryOptions {
  readonly document: Document;
  readonly api: WikiApi;
  readonly renderer: WikiRenderer;
  readonly storage?: LayoutStore | null;
  /** Called with each topic the view shows (null when none), so the other screens can follow it. */
  readonly onTopicShown?: (topic: TopicDetail | null) => void;
  /** Called when another screen of the topic is shown, so Check for issues knows when it is open. */
  readonly onSectionShown?: (section: TopicSection) => void;
  /** Called after the start form created a topic and the topic is open. */
  readonly onCreated?: (created: CreatedTopic) => void | Promise<void>;
}

interface PaneState {
  /** Bumped on every navigation, so a late reply for an old page is dropped. */
  request: number;
  page: string | null;
  logLoaded: boolean;
}

function byId<T extends Element>(doc: Document, id: string): T {
  const found = doc.getElementById(id);
  if (found === null) throw new Error(`Missing element #${id}`);
  return found as unknown as T;
}

/** A side description as the compile contract takes it: trimmed, null when empty. */
function sideDescription(value: string): { ok: true; value: string | null } | { ok: false; message: string } {
  const trimmed = value.trim();
  if (trimmed === '') return { ok: true, value: null };
  if ([...trimmed].length > MAX_STANCE_LENGTH) return { ok: false, message: LIBRARY_MESSAGES.sideTooLong };
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(trimmed)) return { ok: false, message: LIBRARY_MESSAGES.sideControl };
  return { ok: true, value: trimmed };
}

export class Library {
  readonly #doc: Document;
  readonly #api: WikiApi;
  readonly #renderer: WikiRenderer;
  readonly #storage: LayoutStore | null;
  readonly #ui;

  #topics: readonly TopicSummary[] = [];
  #lint = new Map<string, LintStatus | 'checking' | 'error'>();
  #selected: string | null = null;
  #detail: TopicDetail | null = null;
  #listRequest = 0;
  #topicRequest = 0;
  /** The open of the selected topic that the last reload started. */
  #opening: Promise<void> = Promise.resolve();
  #layout: WikiLayout;
  #activeTab: WikiSide = 'pro';
  #section: TopicSection = 'overview';
  readonly #onTopicShown: (topic: TopicDetail | null) => void;
  readonly #onSectionShown: (section: TopicSection) => void;
  readonly #onCreated: (created: CreatedTopic) => void | Promise<void>;
  readonly #panes: Record<WikiSide, PaneState> = {
    pro: { request: 0, page: null, logLoaded: false },
    con: { request: 0, page: null, logLoaded: false },
  };

  constructor(options: LibraryOptions) {
    this.#doc = options.document;
    this.#api = options.api;
    this.#renderer = options.renderer;
    this.#storage = options.storage ?? null;
    this.#onTopicShown = options.onTopicShown ?? (() => {});
    this.#onSectionShown = options.onSectionShown ?? (() => {});
    this.#onCreated = options.onCreated ?? (() => {});
    const doc = this.#doc;
    const pane = (side: WikiSide) => ({
      root: byId<HTMLElement>(doc, `wiki-pane-${side}`),
      nav: byId<HTMLElement>(doc, `wiki-nav-${side}`),
      status: byId<HTMLElement>(doc, `wiki-status-${side}`),
      content: byId<HTMLElement>(doc, `wiki-content-${side}`),
      sources: byId<HTMLElement>(doc, `wiki-sources-${side}`),
      sourcesList: byId<HTMLElement>(doc, `wiki-sources-list-${side}`),
      log: byId<HTMLDetailsElement>(doc, `wiki-log-${side}`),
      logContent: byId<HTMLElement>(doc, `wiki-log-content-${side}`),
      tab: byId<HTMLButtonElement>(doc, `wiki-tab-${side}`),
    });
    this.#ui = {
      start: byId<HTMLElement>(doc, 'start-view'),
      startTitle: byId<HTMLElement>(doc, 'start-title'),
      topicView: byId<HTMLElement>(doc, 'topic-view'),
      topicsStatus: byId<HTMLElement>(doc, 'topics-status'),
      topicsRetry: byId<HTMLButtonElement>(doc, 'topics-retry'),
      topicList: byId<HTMLElement>(doc, 'topic-list'),
      refresh: byId<HTMLButtonElement>(doc, 'topics-refresh'),
      topicEmpty: byId<HTMLElement>(doc, 'topic-empty'),
      topicDetail: byId<HTMLElement>(doc, 'topic-detail'),
      topicTitle: byId<HTMLElement>(doc, 'topic-title'),
      topicMode: byId<HTMLElement>(doc, 'topic-mode'),
      topicCompiled: byId<HTMLElement>(doc, 'topic-compiled'),
      topicBack: byId<HTMLButtonElement>(doc, 'topic-back'),
      topicNav: byId<HTMLElement>(doc, 'topic-nav'),
      layoutSplit: byId<HTMLButtonElement>(doc, 'layout-split'),
      layoutTabs: byId<HTMLButtonElement>(doc, 'layout-tabs'),
      sideTabs: byId<HTMLElement>(doc, 'wiki-side-tabs'),
      panes: byId<HTMLElement>(doc, 'wiki-panes'),
      pane: { pro: pane('pro'), con: pane('con') },
      form: byId<HTMLFormElement>(doc, 'new-topic-form'),
      name: byId<HTMLInputElement>(doc, 'new-topic-name'),
      message: byId<HTMLElement>(doc, 'new-topic-message'),
      sides: byId<HTMLElement>(doc, 'new-topic-sides'),
      sideInput: { pro: byId<HTMLInputElement>(doc, 'new-side-pro'), con: byId<HTMLInputElement>(doc, 'new-side-con') },
      explain: byId<HTMLElement>(doc, 'new-topic-explain'),
      create: byId<HTMLButtonElement>(doc, 'new-topic-create'),
      /** The button that opens each screen, from the Both sides view. */
      go: {
        wiki: byId<HTMLButtonElement>(doc, 'go-wiki'),
        compile: byId<HTMLButtonElement>(doc, 'go-compile'),
        debates: byId<HTMLButtonElement>(doc, 'go-debates'),
        health: byId<HTMLButtonElement>(doc, 'go-health'),
      } as Readonly<Record<Exclude<TopicSection, 'overview'>, HTMLButtonElement>>,
      sectionPanel: {
        overview: byId<HTMLElement>(doc, 'overview-tab-panel'),
        wiki: byId<HTMLElement>(doc, 'wiki-tab-panel'),
        compile: byId<HTMLElement>(doc, 'compile-tab-panel'),
        debates: byId<HTMLElement>(doc, 'debates-tab-panel'),
        health: byId<HTMLElement>(doc, 'health-tab-panel'),
      },
      sectionTitle: {
        overview: byId<HTMLElement>(doc, 'split-question'),
        wiki: byId<HTMLElement>(doc, 'wiki-title'),
        compile: byId<HTMLElement>(doc, 'compile-title'),
        debates: byId<HTMLElement>(doc, 'debates-title'),
        health: byId<HTMLElement>(doc, 'health-title'),
      },
    };
    const stored = this.#storage?.getItem(LAYOUT_KEY);
    this.#layout = stored === 'split' || stored === 'tabs' ? stored : DEFAULT_LAYOUT;
    this.#wire();
    this.#applyLayout();
    this.#applySection();
    this.#renderStartMode();
  }

  get section(): TopicSection {
    return this.#section;
  }

  get layout(): WikiLayout {
    return this.#layout;
  }

  get selectedTopic(): string | null {
    return this.#selected;
  }

  /** Whether a topic (or its loading or error message) shows, rather than the start screen. */
  get showingTopic(): boolean {
    return !this.#ui.topicView.hidden;
  }

  /** The page each side shows, for tests and diagnostics. */
  currentPage(side: WikiSide): string | null {
    return this.#panes[side].page;
  }

  // -- topic list ---------------------------------------------------------------

  /** Reloads the topic list, then the open topic. Resolves when the list is shown. */
  async reload(): Promise<void> {
    const request = ++this.#listRequest;
    const ui = this.#ui;
    this.#say(ui.topicsStatus, LIBRARY_MESSAGES.loadingTopics);
    ui.topicsRetry.hidden = true;
    let topics: readonly TopicSummary[];
    try {
      topics = (await this.#api.topics.list()).topics;
    } catch {
      if (request !== this.#listRequest) return;
      this.#topics = [];
      this.#renderList();
      this.#say(ui.topicsStatus, LIBRARY_MESSAGES.topicsFailed, 'error');
      ui.topicsRetry.hidden = false;
      return;
    }
    if (request !== this.#listRequest) return;
    this.#topics = recentFirst(topics);
    this.#lint = new Map();
    this.#say(ui.topicsStatus, topics.length === 0 ? LIBRARY_MESSAGES.noTopics : '');
    this.#renderList();
    const selected = this.#selected;
    if (selected !== null && topics.some((t) => t.name === selected)) {
      this.#opening = this.openTopic(selected);
    } else if (selected !== null) {
      this.showStart();
    }
    void this.#checkLint(request);
  }

  /** Shows a check the Check for issues screen ran in the topic's list entry, so the two agree. */
  setLintStatus(name: string, status: LintStatus | 'error'): void {
    if (!this.#topics.some((t) => t.name === name)) return;
    this.#lint.set(name, status);
    this.#renderState(name);
  }

  /** Runs the offline checks for each built topic, one at a time, and updates its entry. */
  async #checkLint(request: number): Promise<void> {
    for (const topic of this.#topics) {
      if (request !== this.#listRequest) return;
      if (!topic.compiled.pro && !topic.compiled.con) continue;
      this.#lint.set(topic.name, 'checking');
      this.#renderState(topic.name);
      let status: LintStatus | 'error';
      try {
        status = await this.#api.topics.lint(topic.name);
      } catch {
        status = 'error';
      }
      if (request !== this.#listRequest) return;
      this.#lint.set(topic.name, status);
      this.#renderState(topic.name);
    }
  }

  #renderList(): void {
    const doc = this.#doc;
    const items = this.#topics.map((topic) => {
      const li = doc.createElement('li');
      const button = doc.createElement('button');
      button.type = 'button';
      button.className = 'topic-item';
      button.dataset['topic'] = topic.name;
      if (topic.name === this.#selected) button.setAttribute('aria-current', 'true');

      const name = doc.createElement('span');
      name.className = 'topic-name';
      name.textContent = topic.name;

      const state = doc.createElement('span');
      state.className = 'topic-state';

      button.append(name, state);
      button.addEventListener('click', () => void this.openTopic(topic.name, true));
      li.append(button);
      return li;
    });
    this.#ui.topicList.replaceChildren(...items);
    for (const topic of this.#topics) this.#renderState(topic.name);
  }

  /** One line per topic: where its arguments come from, when it was built, its debates and its check. */
  #renderState(name: string): void {
    const state = this.#itemFor(name)?.querySelector('.topic-state');
    const topic = this.#topics.find((t) => t.name === name);
    if (!state || topic === undefined) return;
    const parts: string[] = [];
    if (topic.mode !== null) parts.push(MODE_LABEL[topic.mode]);
    let check: string;
    if (topic.busy) {
      parts.push(LIBRARY_MESSAGES.building);
      check = 'busy';
    } else if (!topic.compiled.pro && !topic.compiled.con) {
      parts.push(LIBRARY_MESSAGES.notBuilt);
      check = 'none';
    } else {
      if (topic.lastCompiled !== null) parts.push(LIBRARY_MESSAGES.built(topic.lastCompiled));
      for (const side of WIKI_SIDES) if (!topic.compiled[side]) parts.push(LIBRARY_MESSAGES.sideMissing(side));
      const status = this.#lint.get(name);
      if (status === undefined || status === 'checking') {
        check = 'unknown';
        parts.push(LIBRARY_MESSAGES.checking);
      } else if (status === 'error' || !status.found) {
        check = 'unknown';
        parts.push(LIBRARY_MESSAGES.checkFailed);
      } else if (status.passed) {
        check = 'pass';
        parts.push(LIBRARY_MESSAGES.checkPassed);
      } else {
        check = 'fail';
        parts.push(LIBRARY_MESSAGES.checkFailedIssues(status.pro.issues + status.con.issues));
      }
    }
    if (topic.debates > 0) parts.push(LIBRARY_MESSAGES.debates(topic.debates));
    state.textContent = parts.join(' · ');
    state.setAttribute('data-check', check);
  }

  #itemFor(name: string): Element | null {
    for (const item of this.#ui.topicList.querySelectorAll('.topic-item')) {
      if ((item as HTMLElement).dataset['topic'] === name) return item;
    }
    return null;
  }

  // -- start screen and topic view -------------------------------------------------

  /** Closes the open topic and shows the start screen with the topic list. */
  showStart(focus = false): void {
    this.#topicRequest += 1;
    this.#selected = null;
    this.#detail = null;
    for (const item of this.#ui.topicList.querySelectorAll('.topic-item')) item.removeAttribute('aria-current');
    this.#ui.topicView.hidden = true;
    this.#ui.start.hidden = false;
    this.#onTopicShown(null);
    if (focus) this.#ui.startTitle.focus?.();
  }

  /**
   * Opens a topic on its Both sides view; the Both wikis screen starts each built side at its index.
   * With `focus`, keyboard focus moves to the topic's heading, or to the message when it cannot open.
   */
  async openTopic(name: string, focus = false): Promise<void> {
    const request = ++this.#topicRequest;
    // Another topic starts on Both sides; reopening the same one (after a build) keeps the screen.
    if ((this.#selected !== name || this.#ui.topicView.hidden) && this.#section !== 'overview') this.selectSection('overview');
    this.#selected = name;
    for (const item of this.#ui.topicList.querySelectorAll('.topic-item')) {
      const current = (item as HTMLElement).dataset['topic'] === name;
      if (current) item.setAttribute('aria-current', 'true');
      else item.removeAttribute('aria-current');
    }
    this.#showTopicMessage(LIBRARY_MESSAGES.loadingTopic);
    let result;
    try {
      result = await this.#api.topics.get(name);
    } catch {
      if (request === this.#topicRequest) {
        this.#showTopicMessage(LIBRARY_MESSAGES.topicFailed, 'error');
        if (focus) this.#ui.topicEmpty.focus?.();
      }
      return;
    }
    if (request !== this.#topicRequest) return;
    if (!result.found) {
      this.#detail = null;
      this.#showTopicMessage(LIBRARY_MESSAGES.topicGone, 'error');
      if (focus) this.#ui.topicEmpty.focus?.();
      return;
    }
    const topic = result.topic;
    this.#detail = topic;
    const ui = this.#ui;
    ui.topicEmpty.hidden = true;
    ui.topicDetail.hidden = false;
    ui.topicTitle.textContent = topic.name;
    ui.topicMode.textContent = topic.mode === null ? '' : MODE_LABEL[topic.mode];
    ui.topicCompiled.textContent = topic.lastCompiled === null ? LIBRARY_MESSAGES.notBuilt : LIBRARY_MESSAGES.built(topic.lastCompiled);
    this.#renderSideTitles(topic.name);
    this.#onTopicShown(topic);
    if (focus) this.#ui.sectionTitle[this.#section].focus?.({ preventScroll: true });
    await Promise.all(WIKI_SIDES.map((side) => this.#openSide(side)));
  }

  /**
   * Reloads the open topic's details (its mode and source files) without
   * reopening its wikis. Used after sources are added or removed.
   */
  async refreshTopic(name: string): Promise<void> {
    if (this.#selected !== name || this.#detail === null) return;
    const request = this.#topicRequest;
    let result;
    try {
      result = await this.#api.topics.get(name);
    } catch {
      return; // The screen keeps showing what it had.
    }
    if (request !== this.#topicRequest || this.#selected !== name) return;
    if (!result.found) {
      this.#detail = null;
      this.#showTopicMessage(LIBRARY_MESSAGES.topicGone, 'error');
      return;
    }
    const previous = this.#detail;
    // Pages are unchanged by a source edit; keep the ones the panes were opened with.
    this.#detail = previous === null ? result.topic : { ...result.topic, sides: { pro: { ...result.topic.sides.pro, pages: previous.sides.pro.pages }, con: { ...result.topic.sides.con, pages: previous.sides.con.pages } } };
    this.#ui.topicMode.textContent = result.topic.mode === null ? '' : MODE_LABEL[result.topic.mode];
    this.#onTopicShown(this.#detail);
  }

  /** "Side A, for <topic>" and "Side B, against <topic>" on every screen that shows both sides. */
  #renderSideTitles(topic: string): void {
    for (const element of this.#doc.querySelectorAll('[data-side-title]')) {
      const side = element.getAttribute('data-side-title') === 'con' ? 'con' : 'pro';
      element.textContent = `Side ${LETTER[side]}, ${side === 'pro' ? 'for' : 'against'} ${topic}`;
    }
  }

  #showTopicMessage(text: string, tone: 'info' | 'error' = 'info'): void {
    this.#ui.start.hidden = true;
    this.#ui.topicView.hidden = false;
    this.#ui.topicDetail.hidden = true;
    this.#ui.topicEmpty.hidden = false;
    this.#say(this.#ui.topicEmpty, text, tone);
    this.#onTopicShown(null);
  }

  async #openSide(side: WikiSide): Promise<void> {
    const pane = this.#ui.pane[side];
    const state = this.#panes[side];
    const info = this.#detail?.sides[side];
    state.page = null;
    state.logLoaded = false;
    pane.log.open = false;
    pane.logContent.replaceChildren();
    pane.log.hidden = !(info?.pages.includes('log.md') ?? false);
    if (!info?.compiled) {
      state.request += 1;
      pane.nav.replaceChildren();
      pane.content.replaceChildren();
      pane.sources.hidden = true;
      this.#say(pane.status, LIBRARY_MESSAGES.notCompiled(side));
      return;
    }
    await this.openPage(side, 'index.md');
  }

  /** Shows one page of a side's wiki; wiki links and the Index button call this. */
  async openPage(side: WikiSide, page: string): Promise<void> {
    const topic = this.#detail;
    if (topic === null) return;
    const pane = this.#ui.pane[side];
    const state = this.#panes[side];
    const request = ++state.request;
    const pages = topic.sides[side].pages;
    this.#say(pane.status, LIBRARY_MESSAGES.loadingPage);
    pane.root.setAttribute('aria-busy', 'true');
    let result;
    try {
      result = await this.#api.topics.readPage(topic.name, side, page);
    } catch {
      if (request !== state.request) return;
      this.#pageError(side, LIBRARY_MESSAGES.pageFailed);
      return;
    } finally {
      if (request === state.request) pane.root.removeAttribute('aria-busy');
    }
    if (request !== state.request || this.#detail !== topic) return;
    if (!result.found) {
      this.#pageError(side, LIBRARY_MESSAGES.pageGone);
      return;
    }
    const rendered = this.#renderer.render(result.page.content, pages);
    state.page = page;
    this.#say(pane.status, '');
    pane.content.replaceChildren(rendered.fragment);
    pane.content.scrollTop = 0;
    this.#renderNav(side, page);
    this.#renderSources(side, rendered.frontmatter?.sources ?? []);
    if (this.#layout === 'tabs' && side === this.#activeTab) pane.content.focus?.({ preventScroll: true });
  }

  #pageError(side: WikiSide, text: string): void {
    const pane = this.#ui.pane[side];
    pane.content.replaceChildren();
    pane.sources.hidden = true;
    this.#renderNav(side, this.#panes[side].page ?? 'index.md');
    this.#say(pane.status, text, 'error');
  }

  #renderNav(side: WikiSide, page: string): void {
    const doc = this.#doc;
    const nav = this.#ui.pane[side].nav;
    const parts: Node[] = [];
    if (page !== 'index.md') {
      const back = doc.createElement('button');
      back.type = 'button';
      back.className = 'link-button';
      back.textContent = 'Index';
      back.addEventListener('click', () => void this.openPage(side, 'index.md'));
      const sep = doc.createElement('span');
      sep.className = 'crumb-sep';
      sep.textContent = '›';
      sep.setAttribute('aria-hidden', 'true');
      parts.push(back, sep);
    }
    const current = doc.createElement('span');
    current.className = 'crumb-current';
    current.textContent = page === 'index.md' ? 'Index' : page.replace(/\.md$/i, '');
    parts.push(current);
    nav.replaceChildren(...parts);
  }

  /** Frontmatter sources as links; anything but an http(s) URL is shown as text only. */
  #renderSources(side: WikiSide, sources: readonly string[]): void {
    const doc = this.#doc;
    const pane = this.#ui.pane[side];
    pane.sources.hidden = sources.length === 0;
    pane.sourcesList.replaceChildren(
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

  async #loadLog(side: WikiSide): Promise<void> {
    const topic = this.#detail;
    const state = this.#panes[side];
    const pane = this.#ui.pane[side];
    if (topic === null || state.logLoaded) return;
    state.logLoaded = true;
    pane.logContent.replaceChildren(this.#text(LIBRARY_MESSAGES.loadingPage));
    try {
      const result = await this.#api.topics.readPage(topic.name, side, 'log.md');
      if (this.#detail !== topic) return;
      if (!result.found) {
        pane.logContent.replaceChildren(this.#text(LIBRARY_MESSAGES.pageGone));
        return;
      }
      pane.logContent.replaceChildren(this.#renderer.render(result.page.content, topic.sides[side].pages).fragment);
    } catch {
      state.logLoaded = false;
      if (this.#detail === topic) pane.logContent.replaceChildren(this.#text(LIBRARY_MESSAGES.pageFailed));
    }
  }

  #text(value: string): HTMLElement {
    const p = this.#doc.createElement('p');
    p.className = 'status';
    p.textContent = value;
    return p;
  }

  // -- layout --------------------------------------------------------------------------

  setLayout(layout: WikiLayout): void {
    this.#layout = layout;
    try {
      this.#storage?.setItem(LAYOUT_KEY, layout);
    } catch {
      // Storage is a convenience; the choice still applies to this session.
    }
    this.#applyLayout();
  }

  selectTab(side: WikiSide): void {
    this.#activeTab = side;
    this.#applyLayout();
  }

  /**
   * Shows one screen of the open topic: Both sides, Both wikis, Sources and
   * building, Past debates or Check for issues. With `focus`, the new
   * screen's heading takes the focus; back on Both sides, the button that
   * opened the screen does.
   */
  selectSection(section: TopicSection, focus = false): void {
    const previous = this.#section;
    this.#setSection(section);
    this.#onSectionShown(section);
    if (!focus) return;
    if (section === 'overview' && previous !== 'overview') this.#ui.go[previous].focus?.();
    else this.#ui.sectionTitle[section].focus?.({ preventScroll: true });
  }

  #setSection(section: TopicSection): void {
    this.#section = section;
    this.#applySection();
  }

  #applySection(): void {
    for (const section of SECTIONS) this.#ui.sectionPanel[section].hidden = section !== this.#section;
    const overview = this.#section === 'overview';
    this.#ui.topicNav.hidden = !overview;
    this.#ui.topicBack.hidden = overview;
  }

  #applyLayout(): void {
    const ui = this.#ui;
    const tabs = this.#layout === 'tabs';
    ui.panes.dataset['layout'] = this.#layout;
    ui.sideTabs.hidden = !tabs;
    ui.layoutSplit.setAttribute('aria-pressed', String(!tabs));
    ui.layoutTabs.setAttribute('aria-pressed', String(tabs));
    for (const side of WIKI_SIDES) {
      const pane = ui.pane[side];
      const active = side === this.#activeTab;
      pane.root.hidden = tabs && !active;
      pane.tab.setAttribute('aria-selected', String(active));
      pane.tab.tabIndex = active ? 0 : -1;
    }
  }

  // -- start form ----------------------------------------------------------------------

  #selectedMode(): TopicMode {
    const checked = this.#ui.form.querySelector('input[name="mode"]:checked');
    return (checked as HTMLInputElement | null)?.value === 'manual' ? 'manual' : 'auto';
  }

  /** Side descriptions apply to web research only; the button and the explanation follow the choice. */
  #renderStartMode(): void {
    const ui = this.#ui;
    const auto = this.#selectedMode() === 'auto';
    ui.sides.hidden = !auto;
    ui.create.textContent = auto ? LIBRARY_MESSAGES.startAuto : LIBRARY_MESSAGES.startManual;
    ui.explain.textContent = auto ? LIBRARY_MESSAGES.explainAuto : LIBRARY_MESSAGES.explainManual;
  }

  /** Checks the typed name with the core's rules; shows the core's message when it fails. */
  #checkName(): ReturnType<typeof validateTopicName> {
    const ui = this.#ui;
    const check = validateTopicName(ui.name.value);
    ui.create.disabled = !check.ok;
    ui.name.setAttribute('aria-invalid', String(!check.ok && ui.name.value !== ''));
    if (ui.name.value === '') this.#say(ui.message, '');
    else this.#say(ui.message, check.ok ? '' : check.message, check.ok ? 'info' : 'error');
    return check;
  }

  async #submit(): Promise<void> {
    const ui = this.#ui;
    const check = this.#checkName();
    if (!check.ok) {
      this.#say(ui.message, check.message, 'error');
      return;
    }
    const mode = this.#selectedMode();
    const stances = { pro: sideDescription(ui.sideInput.pro.value), con: sideDescription(ui.sideInput.con.value) };
    for (const side of WIKI_SIDES) {
      const stance = stances[side];
      if (mode === 'auto' && !stance.ok) {
        this.#say(ui.message, stance.message, 'error');
        ui.sideInput[side].focus?.();
        return;
      }
    }
    const stance = (side: WikiSide) => {
      const value = stances[side];
      return mode === 'auto' && value.ok ? value.value : null;
    };
    ui.create.disabled = true;
    let result;
    try {
      result = await this.#api.topics.create(check.name, mode);
    } catch {
      this.#say(ui.message, LIBRARY_MESSAGES.createFailed, 'error');
      ui.create.disabled = false;
      return;
    }
    if (!result.created) {
      // The core's own message, word for word.
      this.#say(ui.message, result.message, 'error');
      ui.create.disabled = false;
      return;
    }
    const created: CreatedTopic = { name: result.topic.name, mode, proStance: stance('pro'), conStance: stance('con') };
    ui.form.reset();
    this.#checkName();
    this.#renderStartMode();
    this.#selected = created.name;
    await this.reload();
    await this.#opening;
    if (this.#selected === created.name && this.#detail !== null) await this.#onCreated(created);
  }

  // -- wiring --------------------------------------------------------------------------

  #wire(): void {
    const ui = this.#ui;
    ui.refresh.addEventListener('click', () => void this.reload());
    ui.topicsRetry.addEventListener('click', () => void this.reload());
    for (const section of ['wiki', 'compile', 'debates', 'health'] as const) {
      ui.go[section].addEventListener('click', () => this.selectSection(section, true));
    }
    ui.topicBack.addEventListener('click', () => this.selectSection('overview', true));
    ui.layoutSplit.addEventListener('click', () => this.setLayout('split'));
    ui.layoutTabs.addEventListener('click', () => this.setLayout('tabs'));
    for (const side of WIKI_SIDES) {
      const pane = ui.pane[side];
      pane.tab.addEventListener('click', () => this.selectTab(side));
      pane.tab.addEventListener('keydown', (event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        const other: WikiSide = side === 'pro' ? 'con' : 'pro';
        this.selectTab(other);
        ui.pane[other].tab.focus();
      });
      pane.log.addEventListener('toggle', () => {
        if (pane.log.open) void this.#loadLog(side);
      });
    }
    ui.name.addEventListener('input', () => void this.#checkName());
    for (const input of ui.form.querySelectorAll('input[name="mode"]')) {
      input.addEventListener('change', () => this.#renderStartMode());
    }
    ui.form.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.#submit();
    });
  }

  #say(target: HTMLElement, text: string, tone: 'info' | 'error' = 'info'): void {
    target.textContent = text;
    target.dataset['tone'] = tone;
  }
}

/** Most recently built first; topics never built follow, by name. */
function recentFirst(topics: readonly TopicSummary[]): TopicSummary[] {
  return [...topics].sort((a, b) => {
    if (a.lastCompiled !== b.lastCompiled) {
      if (a.lastCompiled === null) return 1;
      if (b.lastCompiled === null) return -1;
      return a.lastCompiled < b.lastCompiled ? 1 : -1;
    }
    return a.name.localeCompare(b.name);
  });
}
