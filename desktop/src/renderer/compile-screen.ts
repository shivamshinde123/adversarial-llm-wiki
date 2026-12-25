/**
 * The Sources and building screen: two tinted halves (Side A, Side B) to
 * drop or choose files for a topic built from the owner's files, optional
 * side descriptions for a topic built by web research, and Build with a
 * progress bar per side, Cancel (the previous wiki is kept) and every step
 * under "Show every step".
 *
 * The main process does every check that matters (a dropped item must be a
 * regular `.md`, `.txt` or `.url` file) and chooses every failure message;
 * this module only shows them. Every value is written with `textContent`.
 * Event and step text can quote fetched URLs, so it is never parsed as markup.
 *
 * A compile keeps running when another topic is opened: each topic's log,
 * progress and result are kept here and shown again when it is reopened.
 * The document is passed in, so tests drive this module under jsdom with a
 * fake `window.wiki`.
 */
import {
  SIDE_OUTCOME_MESSAGES,
  SOURCE_CHAR_LIMIT,
  SOURCE_REJECTION_MESSAGES,
  type AddSourcesResult,
  type CompileEvent,
  type CompileResult,
} from '../shared/compile-contract.ts';
import type { WikiApi } from '../shared/renderer-api.ts';
import { fileExtension, WIKI_SIDES, type TopicDetail, type TopicMode, type WikiSide } from '../shared/topics-contract.ts';

const SIDE_LABEL: Readonly<Record<WikiSide, string>> = { pro: 'Side A', con: 'Side B' };
/** Lines kept in a topic's step log; older ones are dropped. */
const MAX_LOG_LINES = 500;

/** Each `compile` step (1 to 5) as the compiler numbers them. */
const STEP_LABEL: Readonly<Record<number, string>> = {
  1: 'finding the main concepts',
  2: 'writing articles',
  3: 'writing the index',
  4: 'writing the log',
  5: 'checking for contradictions',
};

/** Each side's progress line for the core's stages before step 1; the step log keeps the core's own text. */
export const STAGE_LABEL: Readonly<Record<string, string>> = Object.freeze({
  queries: 'Choosing what to search for',
  search: 'Searching the web',
  fetch: 'Reading the pages it found',
  compile: 'Starting to build the wiki',
});

export const COMPILE_SCREEN_MESSAGES = Object.freeze({
  offline: 'You are offline, so building is off. You can still add and remove sources.',
  noKey: 'No API key is set, so building is off. Add your OpenRouter API key in Settings.',
  noSources: 'Add at least one source file to Side A or Side B to build.',
  running: 'Building… You can open other topics meanwhile.',
  cancelling: 'Cancelling at the next step. The previous wiki is kept.',
  succeeded: 'Built. Both sides now show the new wikis.',
  partly: 'Built, with one side skipped.',
  addFailed: 'The files could not be added. Open the logs from Settings for details.',
  removeFailed: 'The file could not be removed. Open the logs from Settings for details.',
  removeBusy: 'This topic is being built. Remove sources when the build has finished.',
  topicGone: 'This topic no longer exists.',
  noFilesDropped: 'Drop files from your computer: links and text dragged from a web page cannot be added.',
  startFailed: 'The build could not start. Open the logs from Settings for details.',
  modeManual: 'Built from your files: add files for each side below, then build.',
  modeAuto: 'Built by web research: the app searches the web for each side.',
  build: 'Build both sides',
  rebuild: 'Rebuild both sides',
  buildAuto: 'Search the web and build',
  truncated: (side: WikiSide, url: boolean) =>
    `The ${SIDE_LABEL[side]} files add up to more than ${SOURCE_CHAR_LIMIT.toLocaleString('en-US')} characters. ` +
    `Only the first ${SOURCE_CHAR_LIMIT.toLocaleString('en-US')} characters of a side's sources are used when building` +
    `${url ? ', including the pages its .url files list' : ''}.`,
  urlNote: 'The pages listed in .url files are downloaded when you build and count toward the 12,000-character limit.',
});

type Tone = 'info' | 'ok' | 'error';

interface SideProgress {
  /** Compile step 0..5; 0 before the side's compile starts. */
  step: number;
  articles: { current: number; total: number } | null;
  text: string;
  state: 'waiting' | 'working' | 'done' | 'skipped';
}

interface TopicState {
  running: boolean;
  cancelling: boolean;
  shown: boolean;
  log: Array<{ text: string; tone: 'info' | 'warning' }>;
  progress: Record<WikiSide, SideProgress>;
  result: { text: string; tone: Tone; details: string[] } | null;
  drop: Record<WikiSide, { text: string; tone: Tone; rejected: string[] }>;
  /** Mode chosen for a never-compiled topic. */
  chosenMode: TopicMode;
  /** Side descriptions typed for this topic's web research; kept per topic. */
  descriptions: Record<WikiSide, string>;
}

export interface CompileScreenOptions {
  readonly document: Document;
  readonly api: WikiApi;
  /** Called after a compile ends, so the library reloads the topic and its wikis. */
  readonly onCompiled?: (topic: string) => void | Promise<void>;
  /** Called after sources change, so the library refreshes the topic (its mode may change). */
  readonly onSourcesChanged?: (topic: string) => void | Promise<void>;
  /** `navigator.onLine`; defaults to online. */
  readonly online?: () => boolean;
  /** Opens Settings; offered when no API key is set. */
  readonly openSettings?: () => void;
}

function byId<T extends Element>(doc: Document, id: string): T {
  const found = doc.getElementById(id);
  if (found === null) throw new Error(`Missing element #${id}`);
  return found as unknown as T;
}

function freshProgress(): Record<WikiSide, SideProgress> {
  return {
    pro: { step: 0, articles: null, text: 'Waiting', state: 'waiting' },
    con: { step: 0, articles: null, text: 'Waiting', state: 'waiting' },
  };
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export class CompileScreen {
  readonly #doc: Document;
  readonly #api: WikiApi;
  readonly #options: CompileScreenOptions;
  readonly #ui;
  readonly #states = new Map<string, TopicState>();
  #topic: TopicDetail | null = null;
  #keyConfigured = false;
  #online: boolean;

  constructor(options: CompileScreenOptions) {
    this.#doc = options.document;
    this.#api = options.api;
    this.#options = options;
    this.#online = options.online?.() ?? true;
    const doc = this.#doc;
    const side = (s: WikiSide) => ({
      zone: byId<HTMLElement>(doc, `drop-zone-${s}`),
      choose: byId<HTMLButtonElement>(doc, `choose-${s}`),
      message: byId<HTMLElement>(doc, `drop-message-${s}`),
      rejected: byId<HTMLElement>(doc, `drop-rejected-${s}`),
      list: byId<HTMLElement>(doc, `sources-${s}`),
      empty: byId<HTMLElement>(doc, `sources-empty-${s}`),
      truncation: byId<HTMLElement>(doc, `truncation-${s}`),
      stance: byId<HTMLTextAreaElement>(doc, `side-name-${s}`),
      bar: byId<HTMLProgressElement>(doc, `progress-${s}`),
      barText: byId<HTMLElement>(doc, `progress-text-${s}`),
    });
    this.#ui = {
      modeChoice: byId<HTMLFieldSetElement>(doc, 'compile-mode-choice'),
      modeLabel: byId<HTMLElement>(doc, 'compile-mode-label'),
      manual: byId<HTMLElement>(doc, 'compile-manual'),
      auto: byId<HTMLElement>(doc, 'compile-auto'),
      start: byId<HTMLButtonElement>(doc, 'compile-start'),
      openSettings: byId<HTMLButtonElement>(doc, 'compile-open-settings'),
      cancel: byId<HTMLButtonElement>(doc, 'compile-cancel'),
      blocked: byId<HTMLElement>(doc, 'compile-blocked'),
      progress: byId<HTMLElement>(doc, 'compile-progress'),
      log: byId<HTMLElement>(doc, 'compile-log'),
      result: byId<HTMLElement>(doc, 'compile-result'),
      side: { pro: side('pro'), con: side('con') },
    };
    this.#wire();
    this.#api.compile.onEvent((event) => this.#onEvent(event));
  }

  /** The topic the tab shows; null when none is open. */
  show(topic: TopicDetail | null): void {
    this.#topic = topic;
    this.#render();
  }

  setKeyConfigured(configured: boolean): void {
    this.#keyConfigured = configured;
    this.#renderActions();
  }

  setOnline(online: boolean): void {
    this.#online = online;
    this.#renderActions();
  }

  /** Whether a compile of this topic is running, for tests and the library. */
  isRunning(topic: string): boolean {
    return this.#states.get(topic.toLowerCase())?.running ?? false;
  }

  /** Why Build is off for the shown topic, or null when it can start. */
  blockedReason(): string | null {
    const topic = this.#topic;
    if (topic === null) return null;
    const state = this.#state(topic.name);
    if (state.running) return null;
    const hasSources = WIKI_SIDES.some((side) => topic.sides[side].sources.length > 0);
    if (!this.#online) return COMPILE_SCREEN_MESSAGES.offline;
    if (!this.#keyConfigured) return COMPILE_SCREEN_MESSAGES.noKey;
    if (this.#mode() === 'manual' && !hasSources) return COMPILE_SCREEN_MESSAGES.noSources;
    return null;
  }

  /** Fills the side descriptions of a topic built by web research, as the start screen asked. */
  setSideDescriptions(topic: string, pro: string | null, con: string | null): void {
    this.#state(topic).descriptions = { pro: pro ?? '', con: con ?? '' };
    if (this.#isShown(topic)) this.#renderDescriptions(this.#state(topic));
  }

  // -- state -------------------------------------------------------------------------

  #state(topic: string): TopicState {
    const key = topic.toLowerCase();
    let state = this.#states.get(key);
    if (state === undefined) {
      state = {
        running: false,
        cancelling: false,
        shown: false,
        log: [],
        progress: freshProgress(),
        result: null,
        drop: { pro: { text: '', tone: 'info', rejected: [] }, con: { text: '', tone: 'info', rejected: [] } },
        chosenMode: 'auto',
        descriptions: { pro: '', con: '' },
      };
      this.#states.set(key, state);
    }
    return state;
  }

  #isShown(topic: string): boolean {
    return this.#topic !== null && this.#topic.name.toLowerCase() === topic.toLowerCase();
  }

  #mode(): TopicMode {
    const topic = this.#topic;
    if (topic === null) return 'auto';
    return topic.mode ?? this.#state(topic.name).chosenMode;
  }

  // -- rendering ------------------------------------------------------------------------

  #render(): void {
    const topic = this.#topic;
    const ui = this.#ui;
    if (topic === null) return;
    const state = this.#state(topic.name);
    const mode = this.#mode();
    ui.modeChoice.hidden = topic.mode !== null;
    for (const input of ui.modeChoice.querySelectorAll('input[name="compile-mode"]')) {
      (input as HTMLInputElement).checked = (input as HTMLInputElement).value === mode;
    }
    ui.modeLabel.hidden = topic.mode === null;
    ui.modeLabel.textContent = topic.mode === 'manual' ? COMPILE_SCREEN_MESSAGES.modeManual : COMPILE_SCREEN_MESSAGES.modeAuto;
    ui.manual.hidden = mode !== 'manual';
    ui.auto.hidden = mode !== 'auto';
    for (const side of WIKI_SIDES) this.#renderSources(side);
    this.#renderDescriptions(state);
    this.#renderDrop('pro', state);
    this.#renderDrop('con', state);
    this.#renderJob(state);
    this.#renderActions();
  }

  #renderDescriptions(state: TopicState): void {
    for (const side of WIKI_SIDES) this.#ui.side[side].stance.value = state.descriptions[side];
  }

  #renderSources(side: WikiSide): void {
    const doc = this.#doc;
    const ui = this.#ui.side[side];
    const sources = this.#topic?.sides[side].sources ?? [];
    ui.empty.hidden = sources.length > 0;
    ui.list.replaceChildren(
      ...sources.map((source) => {
        const li = doc.createElement('li');
        const name = doc.createElement('span');
        name.className = 'source-name';
        name.textContent = source.filename;
        const size = doc.createElement('span');
        size.className = 'source-size';
        size.textContent = formatSize(source.size);
        const remove = doc.createElement('button');
        remove.type = 'button';
        remove.className = 'link-button remove-source';
        remove.textContent = 'Remove';
        remove.setAttribute('aria-label', `Remove ${source.filename}`);
        remove.disabled = this.#topic !== null && this.#state(this.#topic.name).running;
        remove.addEventListener('click', () => void this.#remove(side, source.filename));
        li.append(name, size, remove);
        return li;
      }),
    );
    // The compiler reads "=== Source: name ===" headers plus the text; sizes are bytes, so this is close.
    const total = sources.reduce((sum, s) => sum + s.size + s.filename.length + 24, 0);
    const hasUrl = sources.some((s) => fileExtension(s.filename) === '.url');
    if (total > SOURCE_CHAR_LIMIT) {
      ui.truncation.hidden = false;
      ui.truncation.textContent = COMPILE_SCREEN_MESSAGES.truncated(side, hasUrl);
    } else if (hasUrl) {
      ui.truncation.hidden = false;
      ui.truncation.textContent = COMPILE_SCREEN_MESSAGES.urlNote;
    } else {
      ui.truncation.hidden = true;
      ui.truncation.textContent = '';
    }
  }

  #renderDrop(side: WikiSide, state: TopicState): void {
    const doc = this.#doc;
    const ui = this.#ui.side[side];
    const drop = state.drop[side];
    say(ui.message, drop.text, drop.tone);
    ui.rejected.replaceChildren(
      ...drop.rejected.map((line) => {
        const li = doc.createElement('li');
        li.textContent = line;
        return li;
      }),
    );
  }

  #renderJob(state: TopicState): void {
    const ui = this.#ui;
    const doc = this.#doc;
    ui.progress.hidden = !state.shown;
    ui.log.replaceChildren(
      ...state.log.map((entry) => {
        const li = doc.createElement('li');
        li.textContent = entry.text;
        li.dataset['tone'] = entry.tone;
        return li;
      }),
    );
    for (const side of WIKI_SIDES) this.#renderProgress(side, state);
    if (state.result === null) {
      say(ui.result, state.running ? (state.cancelling ? COMPILE_SCREEN_MESSAGES.cancelling : COMPILE_SCREEN_MESSAGES.running) : '', 'info');
    } else {
      say(ui.result, [state.result.text, ...state.result.details].join(' '), state.result.tone);
    }
  }

  #renderProgress(side: WikiSide, state: TopicState): void {
    const ui = this.#ui.side[side];
    const progress = state.progress[side];
    if (progress.state === 'working' && progress.step === 0) {
      // Searching or downloading: no step count yet, so the bar is indeterminate.
      ui.bar.removeAttribute('value');
    } else {
      ui.bar.value = progress.state === 'done' ? 5 : progress.step;
    }
    ui.bar.dataset['state'] = progress.state;
    ui.barText.textContent = progress.text;
  }

  #renderActions(): void {
    const ui = this.#ui;
    const topic = this.#topic;
    if (topic === null) return;
    const state = this.#state(topic.name);
    const mode = this.#mode();
    const blocked = this.blockedReason();
    ui.start.textContent =
      mode === 'auto' && !topic.compiled.pro && !topic.compiled.con
        ? COMPILE_SCREEN_MESSAGES.buildAuto
        : topic.compiled.pro || topic.compiled.con
          ? COMPILE_SCREEN_MESSAGES.rebuild
          : COMPILE_SCREEN_MESSAGES.build;
    ui.start.disabled = state.running || blocked !== null;
    ui.start.hidden = state.running;
    ui.cancel.hidden = !state.running;
    ui.cancel.disabled = state.cancelling;
    ui.blocked.hidden = blocked === null;
    ui.blocked.textContent = blocked ?? '';
    ui.openSettings.hidden = blocked !== COMPILE_SCREEN_MESSAGES.noKey || this.#options.openSettings === undefined;
    for (const side of WIKI_SIDES) {
      ui.side[side].choose.disabled = state.running;
      ui.side[side].stance.disabled = state.running;
      ui.side[side].zone.dataset['disabled'] = String(state.running);
    }
    for (const input of ui.modeChoice.querySelectorAll('input')) (input as HTMLInputElement).disabled = state.running;
  }

  // -- events -----------------------------------------------------------------------------

  #onEvent(event: CompileEvent): void {
    const state = this.#states.get(event.topic.toLowerCase());
    if (state === undefined || !state.running) return;
    const side = event.side;
    if (event.kind === 'progress' && side !== null) {
      const progress = state.progress[side];
      if (event.name === 'compile' && event.current !== null) {
        progress.step = Math.min(5, event.current);
        progress.state = 'working';
        progress.articles = progress.step === 2 ? progress.articles : null;
        progress.text = `Step ${progress.step} of 5: ${STEP_LABEL[progress.step] ?? 'working'}`;
      } else if (event.name === 'articles' && event.current !== null && event.total !== null) {
        progress.articles = { current: event.current, total: event.total };
        progress.text = `Step 2 of 5: wrote article ${event.current} of ${event.total}`;
      } else if (event.name === 'fetch' && event.current !== null && event.total !== null) {
        progress.state = 'working';
        progress.text = `Downloading source ${event.current} of ${event.total}`;
      }
    } else if (event.kind === 'stage') {
      if (side !== null) {
        const progress = state.progress[side];
        if (event.name === 'done') {
          progress.state = 'done';
          progress.step = 5;
          progress.text = 'Done: the new wiki has replaced the old one';
        } else {
          const label = event.name === null ? undefined : STAGE_LABEL[event.name];
          if (progress.state === 'waiting') {
            progress.state = 'working';
            progress.text = label ?? 'Working';
          } else if (progress.step === 0) {
            progress.text = label ?? progress.text;
          }
        }
      }
      if (event.message) this.#log(state, prefix(side) + event.message, 'info');
    } else if (event.kind === 'warning') {
      if (side !== null && event.message?.startsWith('no source files found')) {
        state.progress[side].state = 'skipped';
        state.progress[side].text = 'Skipped: no source files';
      }
      if (event.message) this.#log(state, `${prefix(side)}Warning: ${event.message}`, 'warning');
    } else if (event.kind === 'log' && event.message) {
      this.#log(state, event.message, 'info');
    }
    if (this.#isShown(event.topic)) {
      if (side !== null) this.#renderProgress(side, state);
      if (event.kind !== 'progress') this.#renderJob(state);
    }
  }

  #log(state: TopicState, text: string, tone: 'info' | 'warning'): void {
    state.log.push({ text, tone });
    if (state.log.length > MAX_LOG_LINES) state.log.splice(0, state.log.length - MAX_LOG_LINES);
  }

  // -- actions -----------------------------------------------------------------------------

  async start(): Promise<void> {
    const topic = this.#topic;
    if (topic === null) return;
    const state = this.#state(topic.name);
    if (state.running) return;
    const mode = this.#mode();
    // The fields show this topic's descriptions; take what is in them now.
    for (const side of WIKI_SIDES) state.descriptions[side] = this.#ui.side[side].stance.value;
    const stance = (side: WikiSide) => (mode === 'auto' ? state.descriptions[side] : null);
    state.running = true;
    state.cancelling = false;
    state.shown = true;
    state.log = [];
    state.progress = freshProgress();
    state.result = null;
    if (this.#isShown(topic.name)) this.#render();
    let result: CompileResult | null = null;
    try {
      result = await this.#api.compile.start(topic.name, { mode, proStance: stance('pro'), conStance: stance('con') });
    } catch {
      state.result = { text: COMPILE_SCREEN_MESSAGES.startFailed, tone: 'error', details: [] };
    }
    state.running = false;
    state.cancelling = false;
    if (result !== null) this.#finish(state, result);
    if (this.#isShown(topic.name)) this.#render();
    await this.#options.onCompiled?.(topic.name);
  }

  #finish(state: TopicState, result: CompileResult): void {
    if (result.ok) {
      const skipped = WIKI_SIDES.filter((side) => result.sides[side] !== 'compiled');
      for (const side of WIKI_SIDES) {
        const progress = state.progress[side];
        if (result.sides[side] === 'compiled') {
          progress.state = 'done';
          progress.step = 5;
          progress.text = 'Done: the new wiki has replaced the old one';
        } else {
          progress.state = 'skipped';
          progress.text = SIDE_OUTCOME_MESSAGES[result.sides[side]];
        }
      }
      state.result = {
        text: skipped.length === 0 ? COMPILE_SCREEN_MESSAGES.succeeded : COMPILE_SCREEN_MESSAGES.partly,
        tone: skipped.length === 0 ? 'ok' : 'info',
        details: skipped.map((side) => `${SIDE_LABEL[side]}: ${SIDE_OUTCOME_MESSAGES[result.sides[side]]}`),
      };
      return;
    }
    for (const side of WIKI_SIDES) {
      const progress = state.progress[side];
      if (progress.state !== 'done') {
        progress.state = 'skipped';
        progress.text = result.reason === 'cancelled' ? 'Cancelled: the previous wiki was kept' : 'Stopped: the previous wiki was kept';
      }
    }
    state.result = { text: result.message, tone: result.reason === 'cancelled' ? 'info' : 'error', details: [] };
  }

  async cancel(): Promise<void> {
    const topic = this.#topic;
    if (topic === null) return;
    const state = this.#state(topic.name);
    if (!state.running || state.cancelling) return;
    state.cancelling = true;
    this.#renderActions();
    this.#renderJob(state);
    try {
      await this.#api.compile.cancel(topic.name);
    } catch {
      // The compile's own result reports what happened.
    }
  }

  /** Copies dropped files into the side's raw folder. */
  async addFiles(side: WikiSide, files: ArrayLike<File>): Promise<void> {
    const topic = this.#topic;
    if (topic === null) return;
    const state = this.#state(topic.name);
    if (files.length === 0) {
      state.drop[side] = { text: COMPILE_SCREEN_MESSAGES.noFilesDropped, tone: 'error', rejected: [] };
      this.#renderDrop(side, state);
      return;
    }
    await this.#adding(topic.name, side, () => this.#api.sources.add(topic.name, side, files));
  }

  async #choose(side: WikiSide): Promise<void> {
    const topic = this.#topic;
    if (topic === null) return;
    await this.#adding(topic.name, side, () => this.#api.sources.choose(topic.name, side));
  }

  async #adding(topic: string, side: WikiSide, run: () => Promise<AddSourcesResult>): Promise<void> {
    const state = this.#state(topic);
    let result: AddSourcesResult;
    try {
      result = await run();
    } catch {
      state.drop[side] = { text: COMPILE_SCREEN_MESSAGES.addFailed, tone: 'error', rejected: [] };
      if (this.#isShown(topic)) this.#renderDrop(side, state);
      return;
    }
    if (!result.found) {
      state.drop[side] = { text: COMPILE_SCREEN_MESSAGES.topicGone, tone: 'error', rejected: [] };
      if (this.#isShown(topic)) this.#renderDrop(side, state);
      return;
    }
    const added = result.added.length;
    const refused = result.rejected.length;
    if (added === 0 && refused === 0) return; // the file dialog was cancelled
    const parts: string[] = [];
    if (added > 0) parts.push(`Added ${added} file${added === 1 ? '' : 's'}.`);
    if (refused > 0) parts.push(`${refused} file${refused === 1 ? ' was' : 's were'} not added:`);
    state.drop[side] = {
      text: parts.join(' '),
      tone: refused > 0 ? 'error' : 'ok',
      rejected: result.rejected.map((r) => `${r.name}: ${SOURCE_REJECTION_MESSAGES[r.reason]}`),
    };
    if (this.#isShown(topic)) this.#renderDrop(side, state);
    if (added > 0) await this.#options.onSourcesChanged?.(topic);
  }

  async #remove(side: WikiSide, filename: string): Promise<void> {
    const topic = this.#topic;
    if (topic === null) return;
    const state = this.#state(topic.name);
    try {
      const result = await this.#api.sources.remove(topic.name, side, filename);
      if (!result.found) state.drop[side] = { text: COMPILE_SCREEN_MESSAGES.topicGone, tone: 'error', rejected: [] };
      else if (result.removed) state.drop[side] = { text: `Removed ${filename}.`, tone: 'ok', rejected: [] };
      else if (result.reason === 'busy') state.drop[side] = { text: COMPILE_SCREEN_MESSAGES.removeBusy, tone: 'error', rejected: [] };
      else state.drop[side] = { text: `${filename} was already gone.`, tone: 'info', rejected: [] };
    } catch {
      state.drop[side] = { text: COMPILE_SCREEN_MESSAGES.removeFailed, tone: 'error', rejected: [] };
    }
    if (this.#isShown(topic.name)) this.#renderDrop(side, state);
    await this.#options.onSourcesChanged?.(topic.name);
  }

  // -- wiring ------------------------------------------------------------------------------

  #wire(): void {
    const ui = this.#ui;
    ui.start.addEventListener('click', () => void this.start());
    ui.cancel.addEventListener('click', () => void this.cancel());
    ui.openSettings.addEventListener('click', () => this.#options.openSettings?.());
    for (const input of ui.modeChoice.querySelectorAll('input[name="compile-mode"]')) {
      input.addEventListener('change', () => {
        const topic = this.#topic;
        if (topic === null) return;
        this.#state(topic.name).chosenMode = (input as HTMLInputElement).value === 'manual' ? 'manual' : 'auto';
        this.#render();
      });
    }
    for (const side of WIKI_SIDES) {
      ui.side[side].stance.addEventListener('input', () => {
        const topic = this.#topic;
        if (topic !== null) this.#state(topic.name).descriptions[side] = ui.side[side].stance.value;
      });
      const zone = ui.side[side].zone;
      ui.side[side].choose.addEventListener('click', () => void this.#choose(side));
      zone.addEventListener('dragover', (event) => {
        event.preventDefault();
        event.stopPropagation();
        const running = this.#topic !== null && this.#state(this.#topic.name).running;
        if (event.dataTransfer) event.dataTransfer.dropEffect = running ? 'none' : 'copy';
        if (!running) zone.dataset['over'] = 'true';
      });
      zone.addEventListener('dragleave', () => delete zone.dataset['over']);
      zone.addEventListener('drop', (event) => {
        event.preventDefault();
        event.stopPropagation();
        delete zone.dataset['over'];
        if (this.#topic === null || this.#state(this.#topic.name).running) return;
        void this.addFiles(side, event.dataTransfer?.files ?? []);
      });
    }
    // A drop anywhere else must not make the window try to open the file.
    this.#doc.addEventListener('dragover', (event) => {
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'none';
    });
    this.#doc.addEventListener('drop', (event) => event.preventDefault());
  }
}

function prefix(side: WikiSide | null): string {
  return side === null ? '' : `${SIDE_LABEL[side]}: `;
}

function say(target: HTMLElement, text: string, tone: Tone): void {
  target.textContent = text;
  target.dataset['tone'] = tone;
}
