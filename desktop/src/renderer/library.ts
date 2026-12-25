/**
 * The topic library: the sidebar of topics, the New topic dialog, the
 * Wiki tab (Pro and Con side by side, or as tabs), and switching between the
 * Both sides tab (`split-view.ts`, shown first), the Wiki tab, the Sources
 * and Compile tab (`compile-screen.ts`), the Debates tab
 * (`debate-screen.ts`) and the Health tab (`health-screen.ts`).
 *
 * Every value from the helper is written with `textContent` or as an
 * attribute set through the DOM API. The only markup that reaches the page
 * is wiki markdown, and only as the sanitized fragment `WikiRenderer`
 * returns. The document is passed in, so tests drive this module under
 * jsdom with a fake `window.wiki`.
 */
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
import type { WikiRenderer } from './wiki-markdown.ts';

export type WikiLayout = 'split' | 'tabs';

/** Proposed default for the open layout decision in issue #28; the owner confirms it at merge. */
export const DEFAULT_LAYOUT: WikiLayout = 'split';
const LAYOUT_KEY = 'wiki-layout';

const SIDE_LABEL: Readonly<Record<WikiSide, string>> = { pro: 'Pro', con: 'Con' };
const MODE_LABEL: Readonly<Record<TopicMode, string>> = { manual: 'Manual', auto: 'Auto' };

export const LIBRARY_MESSAGES = Object.freeze({
  loadingTopics: 'Loading topics…',
  topicsFailed: 'The topics could not be loaded. The background helper may still be starting.',
  noTopics:
    'No topics yet. Create one with “+ New topic”, or point Settings at a workspace whose topics folder already has some.',
  chooseTopic: 'Choose a topic to read its wikis.',
  loadingTopic: 'Opening the topic…',
  topicFailed: 'This topic could not be opened.',
  topicGone: 'This topic no longer exists. It may have been renamed or deleted outside the app.',
  notCompiled: (side: WikiSide) => `The ${SIDE_LABEL[side]} wiki has not been compiled yet.`,
  loadingPage: 'Loading…',
  pageFailed: 'This page could not be loaded.',
  pageGone: 'This page does not exist in this wiki.',
  createFailed: 'The topic could not be created. Open the logs from Settings for details.',
});

/** Storage for the layout choice; `localStorage` in the app. */
export interface LayoutStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export type TopicSection = 'overview' | 'wiki' | 'compile' | 'debates' | 'health';

const SECTIONS: readonly TopicSection[] = Object.freeze(['overview', 'wiki', 'compile', 'debates', 'health']);

export interface LibraryOptions {
  readonly document: Document;
  readonly api: WikiApi;
  readonly renderer: WikiRenderer;
  readonly storage?: LayoutStore | null;
  /** Called with each topic the view shows (null when none), so the Sources and Compile tab can follow it. */
  readonly onTopicShown?: (topic: TopicDetail | null) => void;
  /** Called when the owner switches tabs, so the Health tab knows when it is open. */
  readonly onSectionShown?: (section: TopicSection) => void;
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
  #layout: WikiLayout;
  #activeTab: WikiSide = 'pro';
  #section: TopicSection = 'overview';
  readonly #onTopicShown: (topic: TopicDetail | null) => void;
  readonly #onSectionShown: (section: TopicSection) => void;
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
      topicsStatus: byId<HTMLElement>(doc, 'topics-status'),
      topicsRetry: byId<HTMLButtonElement>(doc, 'topics-retry'),
      topicList: byId<HTMLElement>(doc, 'topic-list'),
      refresh: byId<HTMLButtonElement>(doc, 'topics-refresh'),
      newTopic: byId<HTMLButtonElement>(doc, 'new-topic'),
      topicEmpty: byId<HTMLElement>(doc, 'topic-empty'),
      topicDetail: byId<HTMLElement>(doc, 'topic-detail'),
      topicTitle: byId<HTMLElement>(doc, 'topic-title'),
      topicMode: byId<HTMLElement>(doc, 'topic-mode'),
      topicCompiled: byId<HTMLElement>(doc, 'topic-compiled'),
      layoutSplit: byId<HTMLButtonElement>(doc, 'layout-split'),
      layoutTabs: byId<HTMLButtonElement>(doc, 'layout-tabs'),
      sideTabs: byId<HTMLElement>(doc, 'wiki-side-tabs'),
      panes: byId<HTMLElement>(doc, 'wiki-panes'),
      pane: { pro: pane('pro'), con: pane('con') },
      dialog: byId<HTMLDialogElement>(doc, 'new-topic-dialog'),
      dialogForm: byId<HTMLFormElement>(doc, 'new-topic-form'),
      dialogName: byId<HTMLInputElement>(doc, 'new-topic-name'),
      dialogMessage: byId<HTMLElement>(doc, 'new-topic-message'),
      dialogCreate: byId<HTMLButtonElement>(doc, 'new-topic-create'),
      dialogCancel: byId<HTMLButtonElement>(doc, 'new-topic-cancel'),
      sectionTab: {
        overview: byId<HTMLButtonElement>(doc, 'tab-overview'),
        wiki: byId<HTMLButtonElement>(doc, 'tab-wiki'),
        compile: byId<HTMLButtonElement>(doc, 'tab-compile'),
        debates: byId<HTMLButtonElement>(doc, 'tab-debates'),
        health: byId<HTMLButtonElement>(doc, 'tab-health'),
      },
      sectionPanel: {
        overview: byId<HTMLElement>(doc, 'overview-tab-panel'),
        wiki: byId<HTMLElement>(doc, 'wiki-tab-panel'),
        compile: byId<HTMLElement>(doc, 'compile-tab-panel'),
        debates: byId<HTMLElement>(doc, 'debates-tab-panel'),
        health: byId<HTMLElement>(doc, 'health-tab-panel'),
      },
    };
    const stored = this.#storage?.getItem(LAYOUT_KEY);
    this.#layout = stored === 'split' || stored === 'tabs' ? stored : DEFAULT_LAYOUT;
    this.#wire();
    this.#applyLayout();
    this.#applySection();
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
    this.#topics = topics;
    this.#lint = new Map();
    this.#say(ui.topicsStatus, topics.length === 0 ? LIBRARY_MESSAGES.noTopics : '');
    this.#renderList();
    const selected = this.#selected;
    if (selected !== null && topics.some((t) => t.name === selected)) {
      void this.openTopic(selected);
    } else if (selected !== null) {
      this.#selected = null;
      this.#showTopicMessage(LIBRARY_MESSAGES.chooseTopic);
    }
    void this.#checkLint(request);
  }

  /** Shows a check the Health tab ran on a topic's sidebar dot, so the two agree. */
  setLintStatus(name: string, status: LintStatus | 'error'): void {
    if (!this.#topics.some((t) => t.name === name)) return;
    this.#lint.set(name, status);
    this.#renderLintDot(name);
  }

  /** Runs lint for each compiled topic, one at a time, and updates its dot. */
  async #checkLint(request: number): Promise<void> {
    for (const topic of this.#topics) {
      if (request !== this.#listRequest) return;
      if (!topic.compiled.pro && !topic.compiled.con) continue;
      this.#lint.set(topic.name, 'checking');
      this.#renderLintDot(topic.name);
      let status: LintStatus | 'error';
      try {
        status = await this.#api.topics.lint(topic.name);
      } catch {
        status = 'error';
      }
      if (request !== this.#listRequest) return;
      this.#lint.set(topic.name, status);
      this.#renderLintDot(topic.name);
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

      const meta = doc.createElement('span');
      meta.className = 'topic-meta';
      meta.append(this.#modeBadge(topic.mode));
      const compiled = doc.createElement('span');
      compiled.className = 'topic-compiled';
      compiled.textContent = compiledLabel(topic.lastCompiled);
      if (topic.lastCompiled !== null) compiled.title = `Last compiled ${topic.lastCompiled} (UTC)`;
      meta.append(compiled);

      const dot = doc.createElement('span');
      dot.className = 'lint-dot';
      dot.setAttribute('role', 'img');

      button.append(dot, name, meta);
      button.addEventListener('click', () => void this.openTopic(topic.name));
      li.append(button);
      return li;
    });
    this.#ui.topicList.replaceChildren(...items);
    for (const topic of this.#topics) this.#renderLintDot(topic.name);
  }

  #renderLintDot(name: string): void {
    const dot = this.#itemFor(name)?.querySelector('.lint-dot');
    if (!dot) return;
    const topic = this.#topics.find((t) => t.name === name);
    const status = this.#lint.get(name);
    let state: string;
    let label: string;
    if (topic !== undefined && !topic.compiled.pro && !topic.compiled.con) {
      state = 'none';
      label = 'Not compiled, so not checked';
    } else if (status === undefined || status === 'checking') {
      state = 'unknown';
      label = 'Checking the wikis…';
    } else if (status === 'error' || !status.found) {
      state = 'unknown';
      label = 'The wiki check could not run';
    } else if (status.passed) {
      state = 'pass';
      label = 'Wiki check passed';
    } else {
      const issues = status.pro.issues + status.con.issues;
      state = 'fail';
      label = `Wiki check found ${issues} issue${issues === 1 ? '' : 's'}`;
    }
    dot.setAttribute('data-state', state);
    dot.setAttribute('aria-label', label);
    dot.setAttribute('title', label);
  }

  #itemFor(name: string): Element | null {
    for (const item of this.#ui.topicList.querySelectorAll('.topic-item')) {
      if ((item as HTMLElement).dataset['topic'] === name) return item;
    }
    return null;
  }

  #modeBadge(mode: TopicMode | null): HTMLElement {
    const badge = this.#doc.createElement('span');
    badge.className = 'badge';
    badge.dataset['mode'] = mode ?? 'none';
    badge.textContent = mode === null ? 'New' : MODE_LABEL[mode];
    badge.title = mode === null ? 'Never compiled' : mode === 'manual' ? 'Manual: compiled from your sources' : 'Auto: compiled from a web search';
    return badge;
  }

  // -- topic view -------------------------------------------------------------------

  /** Opens a topic in the Wiki tab: each compiled side starts at its index. */
  async openTopic(name: string): Promise<void> {
    const request = ++this.#topicRequest;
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
      if (request === this.#topicRequest) this.#showTopicMessage(LIBRARY_MESSAGES.topicFailed, 'error');
      return;
    }
    if (request !== this.#topicRequest) return;
    if (!result.found) {
      this.#detail = null;
      this.#showTopicMessage(LIBRARY_MESSAGES.topicGone, 'error');
      return;
    }
    const topic = result.topic;
    this.#detail = topic;
    const ui = this.#ui;
    ui.topicEmpty.hidden = true;
    ui.topicDetail.hidden = false;
    ui.topicTitle.textContent = topic.name;
    ui.topicMode.replaceChildren(this.#modeBadge(topic.mode));
    ui.topicCompiled.textContent = compiledLabel(topic.lastCompiled);
    this.#onTopicShown(topic);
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
      return; // The tab keeps showing what it had.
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
    this.#ui.topicMode.replaceChildren(this.#modeBadge(result.topic.mode));
    const item = this.#itemFor(name)?.querySelector('.badge');
    item?.replaceWith(this.#modeBadge(result.topic.mode));
    this.#onTopicShown(this.#detail);
  }

  #showTopicMessage(text: string, tone: 'info' | 'error' = 'info'): void {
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

  /** Shows the Both sides, Wiki, Sources and Compile, Debates or Health tab of the open topic. */
  selectSection(section: TopicSection): void {
    this.#section = section;
    this.#applySection();
    this.#onSectionShown(section);
  }

  #applySection(): void {
    for (const section of SECTIONS) {
      const active = section === this.#section;
      this.#ui.sectionTab[section].setAttribute('aria-selected', String(active));
      this.#ui.sectionTab[section].tabIndex = active ? 0 : -1;
      this.#ui.sectionPanel[section].hidden = !active;
    }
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

  // -- new topic dialog ------------------------------------------------------------------

  openNewTopicDialog(): void {
    const ui = this.#ui;
    ui.dialogForm.reset();
    ui.dialogCreate.disabled = true;
    this.#say(ui.dialogMessage, '');
    if (typeof ui.dialog.showModal === 'function') ui.dialog.showModal();
    else ui.dialog.setAttribute('open', '');
    ui.dialogName.focus();
  }

  #closeDialog(): void {
    const dialog = this.#ui.dialog;
    if (typeof dialog.close === 'function') dialog.close();
    else dialog.removeAttribute('open');
  }

  #selectedMode(): TopicMode {
    const checked = this.#ui.dialogForm.querySelector('input[name="mode"]:checked');
    return (checked as HTMLInputElement | null)?.value === 'auto' ? 'auto' : 'manual';
  }

  /** Checks the typed name with the core's rules; shows the core's message when it fails. */
  #checkDialogName(): ReturnType<typeof validateTopicName> {
    const ui = this.#ui;
    const check = validateTopicName(ui.dialogName.value);
    ui.dialogCreate.disabled = !check.ok;
    ui.dialogName.setAttribute('aria-invalid', String(!check.ok && ui.dialogName.value !== ''));
    if (ui.dialogName.value === '') this.#say(ui.dialogMessage, '');
    else this.#say(ui.dialogMessage, check.ok ? '' : check.message, check.ok ? 'info' : 'error');
    return check;
  }

  async #submitDialog(): Promise<void> {
    const ui = this.#ui;
    const check = this.#checkDialogName();
    if (!check.ok) {
      this.#say(ui.dialogMessage, check.message, 'error');
      return;
    }
    ui.dialogCreate.disabled = true;
    let result;
    try {
      result = await this.#api.topics.create(check.name, this.#selectedMode());
    } catch {
      this.#say(ui.dialogMessage, LIBRARY_MESSAGES.createFailed, 'error');
      ui.dialogCreate.disabled = false;
      return;
    }
    if (!result.created) {
      // The core's own message, word for word.
      this.#say(ui.dialogMessage, result.message, 'error');
      ui.dialogCreate.disabled = false;
      return;
    }
    this.#closeDialog();
    this.#selected = result.topic.name;
    await this.reload();
  }

  // -- wiring --------------------------------------------------------------------------

  #wire(): void {
    const ui = this.#ui;
    ui.refresh.addEventListener('click', () => void this.reload());
    ui.topicsRetry.addEventListener('click', () => void this.reload());
    ui.newTopic.addEventListener('click', () => this.openNewTopicDialog());
    SECTIONS.forEach((section, index) => {
      const tab = ui.sectionTab[section];
      tab.addEventListener('click', () => this.selectSection(section));
      tab.addEventListener('keydown', (event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        const step = event.key === 'ArrowRight' ? 1 : SECTIONS.length - 1;
        const other = SECTIONS[(index + step) % SECTIONS.length]!;
        this.selectSection(other);
        ui.sectionTab[other].focus();
      });
    });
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
    ui.dialogName.addEventListener('input', () => void this.#checkDialogName());
    ui.dialogForm.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.#submitDialog();
    });
    ui.dialogCancel.addEventListener('click', () => this.#closeDialog());
  }

  #say(target: HTMLElement, text: string, tone: 'info' | 'error' = 'info'): void {
    target.textContent = text;
    target.dataset['tone'] = tone;
  }
}

function compiledLabel(lastCompiled: string | null): string {
  return lastCompiled === null ? 'Not compiled' : `Compiled ${lastCompiled.slice(0, 10)}`;
}
