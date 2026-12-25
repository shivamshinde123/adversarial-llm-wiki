/**
 * The Past debates screen: the list of past debates, which reopens a debate
 * and carries it on, also after the app was restarted; a question box with
 * staged progress; the result as Side A and Side B in two tinted halves and
 * what each side takes for granted below, plus the clarifying questions; an
 * answer box that adds rounds up to the core's limit; and Stop.
 *
 * All debate text is model output grounded in fetched web pages, so it
 * reaches the page only as the sanitized fragment `WikiRenderer.renderBody`
 * returns (markdown-it with `html: false`, then DOMPurify). Everything else
 * (the question in the list, the owner's own answers, messages) is written
 * with `textContent`. `[[wiki-links]]` in an argument resolve against that
 * side's pages and open on the Both wikis screen; every other link is inert or goes
 * through the main process's confirmation.
 *
 * A debate step keeps running when another topic is opened: each topic's
 * state is kept here and shown again when it is reopened. The document and
 * the renderer are passed in, so tests drive this module under jsdom with a
 * fake `window.wiki`.
 *
 * Token-by-token streaming of the arguments is not in v1: the helper's stage
 * events drive the progress list, and each part appears when its call ends.
 */
import {
  isStopWord,
  MAX_ANSWER_LENGTH,
  MAX_QUESTION_LENGTH,
  type DebateEntry,
  type DebateEvent,
  type DebateResult,
  type DebateView,
} from '../shared/debate-contract.ts';
import type { WikiApi } from '../shared/renderer-api.ts';
import { pyStrip, type TopicDetail, type WikiSide } from '../shared/topics-contract.ts';
import type { WikiRenderer } from './wiki-markdown.ts';

export const DEBATE_SCREEN_MESSAGES = Object.freeze({
  offline: 'You are offline, so debating is off. You can still read past debates.',
  noKey: 'No API key is set, so debating is off. Add your OpenRouter API key in Settings. You can still read past debates.',
  notCompiled: 'Both sides need a wiki before they can debate. Build them from Sources and building.',
  starting: 'Debating… Each side makes its case, then the app looks for what both take for granted. You can open other topics meanwhile.',
  answering: 'Both sides are preparing sharper questions…',
  stopping: 'Stopping at the next step…',
  ended: 'Debate stopped. It is saved: open it from Your debates to carry on, also after restarting the app.',
  complete: (max: number) =>
    `This debate has used all ${max} rounds of questions. Ask the question again to start a new debate.`,
  legacy:
    'This debate was saved by an older version, so it can be read but cannot take more rounds. Ask the question again to start a new debate.',
  emptyQuestion: 'Type a question first.',
  questionTooLong: `A question is at most ${MAX_QUESTION_LENGTH.toLocaleString('en-US')} characters.`,
  emptyAnswer: 'Type your answers first, or press Stop to end the debate.',
  answerTooLong: `An answer is at most ${MAX_ANSWER_LENGTH.toLocaleString('en-US')} characters.`,
  controlCharacters: 'Remove the control characters from the text and try again.',
  noDebates: 'No debates yet. Ask a question to start one.',
  historyFailed: 'The past debates could not be loaded. Open the logs from Settings for details.',
  openFailed: 'That debate could not be opened. Open the logs from Settings for details.',
  requestFailed: 'The request could not be sent. Open the logs from Settings for details.',
  topicGone: 'This topic no longer exists.',
  emptyPart: 'This part of the debate is empty.',
  missingPart: 'This part could not be found; open “The whole debate as text” below to read all of it.',
  questionsInPanel: 'The clarifying questions are at the end of the Hidden assumptions panel.',
  outputFailed: 'The debate text could not be loaded.',
});

type Tone = 'info' | 'ok' | 'error';
type StageStatus = 'pending' | 'active' | 'done';

interface Stage {
  readonly key: string;
  readonly label: string;
  status: StageStatus;
  detail: string;
}

/** A debate shown in the tab: saved with state (resumable), or an older one with only output.md. */
type Current =
  | { readonly kind: 'saved'; debate: DebateView; output: string | null }
  | { readonly kind: 'legacy'; readonly debateId: string; readonly question: string | null; readonly output: string };

interface TopicState {
  history: readonly DebateEntry[] | null;
  historyMessage: { text: string; tone: Tone } | null;
  current: Current | null;
  running: 'start' | 'answer' | null;
  /** The question of a debate that is starting, shown as its title. */
  pendingQuestion: string | null;
  stopping: boolean;
  /** The owner ended the clarifying loop; the debate stays saved and can be reopened. */
  ended: boolean;
  stages: Stage[];
  result: { text: string; tone: Tone } | null;
  drafts: { question: string; answer: string };
  /** Bumped when the shown debate changes, so a late reply cannot replace a newer choice. */
  generation: number;
}

export interface DebateScreenOptions {
  readonly document: Document;
  readonly api: WikiApi;
  readonly renderer: WikiRenderer;
  /** `navigator.onLine`; defaults to online. */
  readonly online?: () => boolean;
  /** Called when a debate step of a topic starts (true) and ends (false), so the Both sides view can follow. */
  readonly onRunChange?: (topic: string, running: boolean) => void;
}

function byId<T extends Element>(doc: Document, id: string): T {
  const found = doc.getElementById(id);
  if (found === null) throw new Error(`Missing element #${id}`);
  return found as unknown as T;
}

function startStages(): Stage[] {
  return [
    { key: 'retrieve', label: 'Retrieving the relevant articles from each wiki', status: 'pending', detail: '' },
    { key: 'argue_pro', label: 'Side A makes its case', status: 'pending', detail: '' },
    { key: 'argue_con', label: 'Side B makes its case', status: 'pending', detail: '' },
    { key: 'assumptions', label: 'Finding what each side takes for granted, and questions for you', status: 'pending', detail: '' },
  ];
}

function roundStages(round: number): Stage[] {
  return [{ key: 'followup', label: `Round ${round}: preparing sharper questions`, status: 'pending', detail: '' }];
}

/** Which stage each helper stage event starts; `retrieved` finishes the first. */
const STAGE_FOR_EVENT: Readonly<Record<string, string>> = {
  retrieve: 'retrieve',
  argue_pro: 'argue_pro',
  argue_con: 'argue_con',
  assumptions: 'assumptions',
  followup: 'followup',
};

/**
 * Splits the hidden-assumptions text at its "Before You Decide" heading:
 * the part above is the assumptions panel, the part below the three
 * questions. Null questions when the model left the heading out.
 */
export function splitAssumptions(text: string): { assumptions: string; questions: string | null } {
  const normalized = text.replace(/\r\n?/g, '\n');
  const match = /^#{1,6}[ \t]*Before You Decide\b[^\n]*$/im.exec(normalized);
  if (match === null) return { assumptions: normalized, questions: null };
  return {
    assumptions: normalized.slice(0, match.index).trimEnd(),
    questions: normalized.slice(match.index + match[0].length).trim(),
  };
}

export interface OutputSections {
  readonly question: string | null;
  readonly pro: string | null;
  readonly con: string | null;
  readonly assumptions: string | null;
  readonly questions: string | null;
}

/**
 * Reads the three parts of a debate back out of an `output.md` written by
 * the CLI or the app (`# Question`, `## Wiki A Argues`, `## Wiki B Argues`,
 * `## Hidden Assumptions`, sections separated by `---`). Used for debates
 * saved without `state.json`. A part that is not there is null.
 */
export function parseDebateOutput(output: string): OutputSections {
  const text = output.replace(/\r\n?/g, '\n');
  const headings = [...text.matchAll(/^(#{1,2})[ \t]+(.+?)[ \t]*$/gm)];
  const sections = new Map<string, string>();
  let question: string | null = null;
  headings.forEach((match, i) => {
    const start = match.index! + match[0].length;
    const end = i + 1 < headings.length ? headings[i + 1]!.index! : text.length;
    const body = text
      .slice(start, end)
      .replace(/\n-{3,}\s*$/, '')
      .trim();
    const title = match[2]!;
    if (match[1] === '#' && title === 'Question' && question === null) {
      question = body.split('\n\n')[0]?.trim() || null;
    } else if (match[1] === '##' && !sections.has(title)) {
      sections.set(title, body);
    }
  });
  const questionsKey = [...sections.keys()].find((key) => /^Before You Decide\b/i.test(key));
  return {
    question,
    pro: sections.get('Wiki A Argues') ?? null,
    con: sections.get('Wiki B Argues') ?? null,
    assumptions: sections.get('Hidden Assumptions') ?? null,
    questions: questionsKey === undefined ? null : sections.get(questionsKey)!,
  };
}

/** Why a typed text cannot be sent, or null when it can. Mirrors the contract's checks for a clear message. */
function textProblem(value: string, limit: number, empty: string, tooLong: string): string | null {
  const trimmed = pyStrip(value);
  if (trimmed === '') return empty;
  if ([...trimmed].length > limit) return tooLong;
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(trimmed)) return DEBATE_SCREEN_MESSAGES.controlCharacters;
  return null;
}

export class DebateScreen {
  readonly #doc: Document;
  readonly #api: WikiApi;
  readonly #renderer: WikiRenderer;
  readonly #ui;
  readonly #states = new Map<string, TopicState>();
  #topic: TopicDetail | null = null;
  #keyConfigured = false;
  #online: boolean;
  readonly #onRunChange: (topic: string, running: boolean) => void;

  constructor(options: DebateScreenOptions) {
    this.#doc = options.document;
    this.#api = options.api;
    this.#renderer = options.renderer;
    this.#online = options.online?.() ?? true;
    this.#onRunChange = options.onRunChange ?? (() => {});
    const doc = this.#doc;
    this.#ui = {
      newDebate: byId<HTMLButtonElement>(doc, 'debate-new'),
      historyStatus: byId<HTMLElement>(doc, 'debate-history-status'),
      list: byId<HTMLElement>(doc, 'debate-list'),
      questionForm: byId<HTMLFormElement>(doc, 'debate-question-form'),
      question: byId<HTMLTextAreaElement>(doc, 'debate-question'),
      ask: byId<HTMLButtonElement>(doc, 'debate-ask'),
      blocked: byId<HTMLElement>(doc, 'debate-blocked'),
      view: byId<HTMLElement>(doc, 'debate-view'),
      title: byId<HTMLElement>(doc, 'debate-title'),
      meta: byId<HTMLElement>(doc, 'debate-meta'),
      stop: byId<HTMLButtonElement>(doc, 'debate-stop'),
      stages: byId<HTMLElement>(doc, 'debate-stages'),
      panels: byId<HTMLElement>(doc, 'debate-panels'),
      pro: byId<HTMLElement>(doc, 'debate-pro'),
      con: byId<HTMLElement>(doc, 'debate-con'),
      assumptions: byId<HTMLElement>(doc, 'debate-assumptions'),
      rounds: byId<HTMLElement>(doc, 'debate-rounds'),
      questions: byId<HTMLElement>(doc, 'debate-questions'),
      questionsTitle: byId<HTMLElement>(doc, 'debate-questions-title'),
      latestQuestions: byId<HTMLElement>(doc, 'debate-latest-questions'),
      answerForm: byId<HTMLFormElement>(doc, 'debate-answer-form'),
      answerLabel: byId<HTMLElement>(doc, 'debate-answer-label'),
      answer: byId<HTMLTextAreaElement>(doc, 'debate-answer'),
      send: byId<HTMLButtonElement>(doc, 'debate-send'),
      output: byId<HTMLDetailsElement>(doc, 'debate-output'),
      outputContent: byId<HTMLElement>(doc, 'debate-output-content'),
      result: byId<HTMLElement>(doc, 'debate-result'),
    };
    this.#wire();
    this.#api.debates.onEvent((event) => this.#onEvent(event));
  }

  /** The topic the tab shows; null when none is open. Loads its past debates when it changes. */
  show(topic: TopicDetail | null): void {
    const previous = this.#topic;
    if (previous !== null) this.#saveDrafts(previous.name);
    this.#topic = topic;
    if (topic === null) return;
    const changed = previous === null || previous.name.toLowerCase() !== topic.name.toLowerCase();
    const state = this.#state(topic.name);
    if (changed) {
      this.#ui.question.value = state.drafts.question;
      this.#ui.answer.value = state.drafts.answer;
    }
    this.#render();
    if (changed || state.history === null) void this.loadHistory(topic.name);
  }

  setKeyConfigured(configured: boolean): void {
    this.#keyConfigured = configured;
    this.#renderActions();
  }

  setOnline(online: boolean): void {
    this.#online = online;
    this.#renderActions();
  }

  /** Whether a debate step of this topic is running on this screen. */
  isRunning(topic: string): boolean {
    return this.#states.get(topic.toLowerCase())?.running != null;
  }

  /**
   * A debate saved elsewhere in the app (the Both sides view): reloads the
   * list, and shows the new state if this screen has that debate open and idle.
   */
  debateSaved(topic: string, debate: DebateView): void {
    const state = this.#states.get(topic.toLowerCase());
    if (state === undefined) return;
    const current = state.current;
    if (state.running === null && current?.kind === 'saved' && current.debate.debateId === debate.debateId) {
      state.current = { kind: 'saved', debate, output: null };
      state.ended = false;
      state.stages = [];
      state.result = debate.status === 'complete' ? { text: DEBATE_SCREEN_MESSAGES.complete(debate.maxRounds), tone: 'info' } : null;
      if (this.#isShown(topic)) this.#render();
    }
    void this.loadHistory(topic);
  }

  // -- state -------------------------------------------------------------------------

  #state(topic: string): TopicState {
    const key = topic.toLowerCase();
    let state = this.#states.get(key);
    if (state === undefined) {
      state = {
        history: null,
        historyMessage: null,
        current: null,
        running: null,
        pendingQuestion: null,
        stopping: false,
        ended: false,
        stages: [],
        result: null,
        drafts: { question: '', answer: '' },
        generation: 0,
      };
      this.#states.set(key, state);
    }
    return state;
  }

  #isShown(topic: string): boolean {
    return this.#topic !== null && this.#topic.name.toLowerCase() === topic.toLowerCase();
  }

  #saveDrafts(topic: string): void {
    const state = this.#state(topic);
    state.drafts = { question: this.#ui.question.value, answer: this.#ui.answer.value };
  }

  #canAnswer(state: TopicState): boolean {
    const current = state.current;
    return current !== null && current.kind === 'saved' && current.debate.status === 'open' && current.debate.roundsRemaining > 0 && !state.ended;
  }

  // -- history ------------------------------------------------------------------------

  async loadHistory(topic: string): Promise<void> {
    const state = this.#state(topic);
    try {
      const result = await this.#api.debates.list(topic);
      if (!result.found) {
        state.history = [];
        state.historyMessage = { text: DEBATE_SCREEN_MESSAGES.topicGone, tone: 'error' };
      } else {
        state.history = result.debates;
        state.historyMessage = result.debates.length === 0 ? { text: DEBATE_SCREEN_MESSAGES.noDebates, tone: 'info' } : null;
      }
    } catch {
      state.historyMessage = { text: DEBATE_SCREEN_MESSAGES.historyFailed, tone: 'error' };
    }
    if (this.#isShown(topic)) this.#renderHistory(state);
  }

  /** Opens a past debate; a saved one can take more rounds. */
  async open(debateId: string): Promise<void> {
    const topic = this.#topic;
    if (topic === null) return;
    const state = this.#state(topic.name);
    if (state.running !== null) return;
    const generation = ++state.generation;
    let result;
    try {
      result = await this.#api.debates.get(topic.name, debateId);
    } catch {
      if (generation !== state.generation) return;
      state.result = { text: DEBATE_SCREEN_MESSAGES.openFailed, tone: 'error' };
      if (this.#isShown(topic.name)) this.#render();
      return;
    }
    if (generation !== state.generation) return;
    state.ended = false;
    state.stages = [];
    if (!result.found) {
      state.result = { text: result.message, tone: 'error' };
      if (result.reason === 'debate_not_found') void this.loadHistory(topic.name);
    } else if (result.debate === null) {
      const entry = state.history?.find((d) => d.debateId === result.debateId);
      state.current = { kind: 'legacy', debateId: result.debateId, question: entry?.question ?? null, output: result.output };
      state.result = { text: DEBATE_SCREEN_MESSAGES.legacy, tone: 'info' };
    } else {
      state.current = { kind: 'saved', debate: result.debate, output: result.output };
      state.result = result.debate.status === 'complete' ? { text: DEBATE_SCREEN_MESSAGES.complete(result.debate.maxRounds), tone: 'info' } : null;
      this.#ui.answer.value = '';
    }
    if (this.#isShown(topic.name)) {
      this.#ui.output.open = false;
      this.#render();
    }
  }

  /** Clears the view so a new question can be asked. */
  newDebate(): void {
    const topic = this.#topic;
    if (topic === null) return;
    const state = this.#state(topic.name);
    if (state.running !== null) return;
    state.generation += 1;
    state.current = null;
    state.ended = false;
    state.stages = [];
    state.result = null;
    this.#render();
    this.#ui.question.focus?.();
  }

  // -- actions -------------------------------------------------------------------------

  async ask(): Promise<void> {
    const topic = this.#topic;
    if (topic === null) return;
    const state = this.#state(topic.name);
    if (state.running !== null) return;
    const text = this.#ui.question.value;
    const problem = textProblem(text, MAX_QUESTION_LENGTH, DEBATE_SCREEN_MESSAGES.emptyQuestion, DEBATE_SCREEN_MESSAGES.questionTooLong);
    if (problem !== null) {
      state.result = { text: problem, tone: 'error' };
      this.#renderResult(state);
      return;
    }
    const question = pyStrip(text);
    state.generation += 1;
    state.running = 'start';
    state.stopping = false;
    state.ended = false;
    state.current = null;
    state.pendingQuestion = question;
    state.stages = startStages();
    state.result = null;
    this.#render();
    this.#onRunChange(topic.name, true);
    let result: DebateResult | null = null;
    try {
      result = await this.#api.debates.start(topic.name, question);
    } catch {
      state.result = { text: DEBATE_SCREEN_MESSAGES.requestFailed, tone: 'error' };
    }
    state.running = null;
    this.#onRunChange(topic.name, false);
    state.stopping = false;
    state.pendingQuestion = null;
    if (result !== null) {
      if (result.ok) {
        for (const stage of state.stages) stage.status = 'done';
        state.current = { kind: 'saved', debate: result.debate, output: null };
        state.result = null;
        state.drafts.question = '';
        if (this.#isShown(topic.name)) this.#ui.question.value = '';
      } else {
        state.result = { text: result.message, tone: result.reason === 'cancelled' ? 'info' : 'error' };
      }
    }
    if (this.#isShown(topic.name)) this.#render();
    if (result?.ok) await this.loadHistory(topic.name);
  }

  async answer(): Promise<void> {
    const topic = this.#topic;
    if (topic === null) return;
    const state = this.#state(topic.name);
    const current = state.current;
    if (state.running !== null || current === null || current.kind !== 'saved' || !this.#canAnswer(state)) return;
    const text = this.#ui.answer.value;
    // The CLI's loop ends on "stop" or "exit"; so does the app's.
    if (isStopWord(text)) {
      this.#ui.answer.value = '';
      await this.stop();
      return;
    }
    const problem = textProblem(text, MAX_ANSWER_LENGTH, DEBATE_SCREEN_MESSAGES.emptyAnswer, DEBATE_SCREEN_MESSAGES.answerTooLong);
    if (problem !== null) {
      state.result = { text: problem, tone: 'error' };
      this.#renderResult(state);
      return;
    }
    const debateId = current.debate.debateId;
    state.running = 'answer';
    state.stopping = false;
    state.stages = roundStages(current.debate.nextRound);
    state.result = null;
    this.#render();
    this.#onRunChange(topic.name, true);
    let result: DebateResult | null = null;
    try {
      result = await this.#api.debates.answer(topic.name, debateId, pyStrip(text));
    } catch {
      state.result = { text: DEBATE_SCREEN_MESSAGES.requestFailed, tone: 'error' };
    }
    state.running = null;
    this.#onRunChange(topic.name, false);
    state.stopping = false;
    if (result !== null) {
      if (result.ok) {
        for (const stage of state.stages) stage.status = 'done';
        if (state.current?.kind === 'saved' && state.current.debate.debateId === debateId) {
          state.current = { kind: 'saved', debate: result.debate, output: null };
        }
        state.result = result.debate.status === 'complete' ? { text: DEBATE_SCREEN_MESSAGES.complete(result.debate.maxRounds), tone: 'info' } : null;
        state.drafts.answer = '';
        if (this.#isShown(topic.name)) this.#ui.answer.value = '';
      } else {
        // The typed answer stays in the box, so nothing is lost.
        state.result = { text: result.message, tone: result.reason === 'cancelled' ? 'info' : 'error' };
      }
    }
    if (this.#isShown(topic.name)) {
      this.#ui.output.open = false;
      this.#render();
    }
    if (result?.ok) await this.loadHistory(topic.name);
  }

  /** Stops the running step (nothing is saved for it), or ends the clarifying loop of the open debate. */
  async stop(): Promise<void> {
    const topic = this.#topic;
    if (topic === null) return;
    const state = this.#state(topic.name);
    if (state.running !== null) {
      if (state.stopping) return;
      state.stopping = true;
      this.#renderActions();
      this.#renderResult(state);
      try {
        await this.#api.debates.stop(topic.name);
      } catch {
        // The step's own result reports what happened.
      }
      return;
    }
    if (!this.#canAnswer(state)) return;
    state.ended = true;
    state.result = { text: DEBATE_SCREEN_MESSAGES.ended, tone: 'info' };
    this.#render();
  }

  async #loadOutput(): Promise<void> {
    const topic = this.#topic;
    if (topic === null) return;
    const state = this.#state(topic.name);
    const current = state.current;
    if (current === null || current.kind !== 'saved' || current.output !== null) return;
    const generation = state.generation;
    try {
      const result = await this.#api.debates.get(topic.name, current.debate.debateId);
      if (generation !== state.generation || state.current !== current) return;
      current.output = result.found ? result.output : DEBATE_SCREEN_MESSAGES.outputFailed;
    } catch {
      if (state.current !== current) return;
      current.output = DEBATE_SCREEN_MESSAGES.outputFailed;
    }
    if (this.#isShown(topic.name)) this.#renderOutput(state);
  }

  // -- events --------------------------------------------------------------------------

  #onEvent(event: DebateEvent): void {
    const state = this.#states.get(event.topic.toLowerCase());
    if (state === undefined || state.running === null || event.kind !== 'stage') return;
    if (event.name === 'retrieved') {
      const first = state.stages[0];
      if (first !== undefined && first.key === 'retrieve') {
        first.status = 'done';
        first.detail = event.message ?? '';
      }
    } else {
      const key = STAGE_FOR_EVENT[event.name];
      const index = state.stages.findIndex((stage) => stage.key === key);
      if (index === -1) return;
      state.stages.forEach((stage, i) => {
        if (i < index) stage.status = 'done';
        else if (i === index) stage.status = 'active';
      });
    }
    if (this.#isShown(event.topic)) this.#renderStages(state);
  }

  // -- rendering ------------------------------------------------------------------------

  #render(): void {
    const topic = this.#topic;
    if (topic === null) return;
    const state = this.#state(topic.name);
    this.#renderHistory(state);
    this.#renderDebate(state);
    this.#renderStages(state);
    this.#renderActions();
    this.#renderResult(state);
  }

  #renderHistory(state: TopicState): void {
    const doc = this.#doc;
    const ui = this.#ui;
    const message = state.history === null && state.historyMessage === null ? { text: 'Loading…', tone: 'info' as Tone } : state.historyMessage;
    say(ui.historyStatus, message?.text ?? '', message?.tone ?? 'info');
    const currentId = state.current === null ? null : state.current.kind === 'saved' ? state.current.debate.debateId : state.current.debateId;
    ui.list.replaceChildren(
      ...(state.history ?? []).map((entry) => {
        const li = doc.createElement('li');
        const button = doc.createElement('button');
        button.type = 'button';
        button.className = 'debate-item';
        button.dataset['debateId'] = entry.debateId;
        if (entry.debateId === currentId) button.setAttribute('aria-current', 'true');
        button.disabled = state.running !== null;
        const question = doc.createElement('span');
        question.className = 'debate-item-question';
        question.textContent = entry.question ?? entry.debateId;
        const meta = doc.createElement('span');
        meta.className = 'debate-item-meta';
        meta.textContent = entryMeta(entry);
        button.append(question, meta);
        button.addEventListener('click', () => void this.open(entry.debateId));
        li.append(button);
        return li;
      }),
    );
  }

  #renderDebate(state: TopicState): void {
    const ui = this.#ui;
    const current = state.current;
    const pages = (side: WikiSide) => this.#topic?.sides[side].pages ?? [];
    ui.view.hidden = current === null && state.running !== 'start';
    if (current === null) {
      ui.title.textContent = state.pendingQuestion ?? '';
      ui.meta.textContent = '';
      ui.panels.hidden = true;
      ui.questions.hidden = true;
      ui.rounds.replaceChildren();
      ui.answerForm.hidden = true;
      ui.output.hidden = true;
      return;
    }
    ui.panels.hidden = false;
    ui.output.hidden = false;
    if (current.kind === 'legacy') {
      const parts = parseDebateOutput(current.output);
      ui.title.textContent = current.question ?? parts.question ?? current.debateId;
      ui.meta.textContent = 'Saved by an older version: it can be read, not continued.';
      this.#markdown(ui.pro, parts.pro, pages('pro'));
      this.#markdown(ui.con, parts.con, pages('con'));
      this.#markdown(ui.assumptions, parts.assumptions, []);
      ui.questions.hidden = false;
      ui.questionsTitle.textContent = 'Before you decide, answer these';
      if (parts.questions !== null) this.#markdown(ui.latestQuestions, parts.questions, []);
      else this.#note(ui.latestQuestions, DEBATE_SCREEN_MESSAGES.questionsInPanel);
      ui.rounds.replaceChildren();
      ui.answerForm.hidden = true;
      this.#renderOutput(state);
      return;
    }
    const debate = current.debate;
    ui.title.textContent = debate.question;
    const answered = debate.rounds.length;
    ui.meta.textContent = [
      `Started ${debate.created.slice(0, 10)}`,
      answered === 0 ? 'no answers yet' : `${answered} of ${debate.maxRounds} rounds answered`,
      debate.status === 'complete' ? 'complete' : `${debate.roundsRemaining} left`,
    ].join(' · ');
    const split = splitAssumptions(debate.assumptions);
    this.#markdown(ui.pro, debate.proArgument, pages('pro'));
    this.#markdown(ui.con, debate.conArgument, pages('con'));
    this.#markdown(ui.assumptions, split.assumptions, []);
    this.#renderRounds(debate);
    ui.questions.hidden = false;
    if (answered === 0) {
      ui.questionsTitle.textContent = 'Before you decide, answer these';
      if (split.questions !== null) this.#markdown(ui.latestQuestions, split.questions, []);
      else this.#note(ui.latestQuestions, DEBATE_SCREEN_MESSAGES.questionsInPanel);
    } else {
      ui.questionsTitle.textContent = `New questions based on your answers (round ${debate.rounds[answered - 1]!.round})`;
      this.#markdown(ui.latestQuestions, debate.latestQuestions, []);
    }
    ui.answerForm.hidden = !this.#canAnswer(state);
    ui.answerLabel.textContent = `Your answers (round ${debate.nextRound} of ${debate.maxRounds + 1})`;
    this.#renderOutput(state);
  }

  /** Every answered round but the last: the owner's answer as text, then the questions it led to. */
  #renderRounds(debate: DebateView): void {
    const doc = this.#doc;
    const rounds = debate.rounds;
    this.#ui.rounds.replaceChildren(
      ...rounds.map((round, i) => {
        const li = doc.createElement('li');
        li.className = 'debate-round';
        const heading = doc.createElement('h5');
        heading.textContent = `Round ${round.round}`;
        const label = doc.createElement('p');
        label.className = 'debate-round-label';
        label.textContent = 'Your answers';
        const answer = doc.createElement('p');
        answer.className = 'debate-round-answer';
        answer.textContent = round.answer;
        li.append(heading, label, answer);
        // The latest round's questions are shown below, above the answer box.
        if (i < rounds.length - 1) {
          const questions = doc.createElement('div');
          questions.className = 'markdown';
          this.#markdown(questions, round.questions, []);
          const questionsLabel = doc.createElement('p');
          questionsLabel.className = 'debate-round-label';
          questionsLabel.textContent = 'New questions based on your answers';
          li.append(questionsLabel, questions);
        }
        return li;
      }),
    );
  }

  #renderOutput(state: TopicState): void {
    const current = state.current;
    const ui = this.#ui;
    if (current === null) {
      ui.outputContent.replaceChildren();
      return;
    }
    const output = current.output;
    if (output === null) {
      this.#note(ui.outputContent, 'Loading…');
      if (ui.output.open) void this.#loadOutput();
      return;
    }
    this.#markdown(ui.outputContent, output, []);
  }

  #renderStages(state: TopicState): void {
    const doc = this.#doc;
    const ui = this.#ui;
    ui.stages.hidden = state.stages.length === 0;
    ui.stages.replaceChildren(
      ...state.stages.map((stage) => {
        const li = doc.createElement('li');
        li.dataset['status'] = stage.status;
        li.textContent = stage.detail === '' ? stage.label : `${stage.label}: ${stage.detail}`;
        if (stage.status === 'active') li.setAttribute('aria-current', 'step');
        return li;
      }),
    );
  }

  #renderActions(): void {
    const ui = this.#ui;
    const topic = this.#topic;
    if (topic === null) return;
    const state = this.#state(topic.name);
    const compiled = topic.compiled.pro && topic.compiled.con;
    let blocked: string | null = null;
    if (state.running === null) {
      if (!compiled) blocked = DEBATE_SCREEN_MESSAGES.notCompiled;
      else if (!this.#online) blocked = DEBATE_SCREEN_MESSAGES.offline;
      else if (!this.#keyConfigured) blocked = DEBATE_SCREEN_MESSAGES.noKey;
    }
    const idle = state.running === null;
    ui.ask.disabled = !idle || blocked !== null;
    ui.question.disabled = !idle;
    ui.newDebate.disabled = !idle;
    ui.send.disabled = !idle || blocked !== null;
    ui.answer.disabled = !idle;
    ui.blocked.hidden = blocked === null;
    ui.blocked.textContent = blocked ?? '';
    ui.stop.hidden = idle && !this.#canAnswer(state);
    ui.stop.disabled = state.stopping;
    ui.stop.textContent = idle ? 'Stop' : state.running === 'start' ? 'Stop the debate' : 'Stop this round';
    for (const button of ui.list.querySelectorAll('button')) (button as HTMLButtonElement).disabled = !idle;
  }

  #renderResult(state: TopicState): void {
    const ui = this.#ui;
    if (state.running !== null) {
      const text = state.stopping ? DEBATE_SCREEN_MESSAGES.stopping : state.running === 'start' ? DEBATE_SCREEN_MESSAGES.starting : DEBATE_SCREEN_MESSAGES.answering;
      say(ui.result, text, 'info');
      return;
    }
    say(ui.result, state.result?.text ?? '', state.result?.tone ?? 'info');
  }

  /** Untrusted markdown, sanitized; a missing or empty part says so, so every panel always shows. */
  #markdown(target: HTMLElement, markdown: string | null, pages: readonly string[]): void {
    if (markdown === null) {
      this.#note(target, DEBATE_SCREEN_MESSAGES.missingPart);
      return;
    }
    if (markdown.trim() === '') {
      this.#note(target, DEBATE_SCREEN_MESSAGES.emptyPart);
      return;
    }
    target.replaceChildren(this.#renderer.renderBody(markdown, pages));
  }

  #note(target: HTMLElement, text: string): void {
    const p = this.#doc.createElement('p');
    p.className = 'hint';
    p.textContent = text;
    target.replaceChildren(p);
  }

  // -- wiring ------------------------------------------------------------------------------

  #wire(): void {
    const ui = this.#ui;
    ui.questionForm.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.ask();
    });
    ui.answerForm.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.answer();
    });
    // Ctrl+Enter sends; Enter alone adds a line, since answers often span several.
    for (const [box, run] of [[ui.question, () => this.ask()], [ui.answer, () => this.answer()]] as const) {
      box.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
          event.preventDefault();
          void run();
        }
      });
    }
    ui.stop.addEventListener('click', () => void this.stop());
    ui.newDebate.addEventListener('click', () => this.newDebate());
    ui.output.addEventListener('toggle', () => {
      if (ui.output.open) void this.#loadOutput();
    });
  }
}

function entryMeta(entry: DebateEntry): string {
  const parts: string[] = [];
  if (!entry.resumable) parts.push('older version, read only');
  else if (entry.status === 'complete') parts.push(`complete, ${entry.rounds ?? 0} rounds`);
  else parts.push(entry.rounds === 0 ? 'no answers yet' : `${entry.rounds ?? 0} round${entry.rounds === 1 ? '' : 's'} answered`);
  if (entry.updated !== null) parts.push(entry.updated.slice(0, 10));
  return parts.join(' · ');
}

function say(target: HTMLElement, text: string, tone: Tone): void {
  target.textContent = text;
  target.dataset['tone'] = tone;
}

