/**
 * The Check for issues screen: runs the offline wiki checks (`lint.run`,
 * the same checks as the command line's lint) for the open topic and shows
 * the result per side in two tinted halves, with every issue in the core's
 * words and order. An issue about a page that exists has a "Go to page"
 * button that shows the page on the Both wikis screen.
 *
 * The checks make no model or network call, so the tab works offline and
 * with no API key: nothing here looks at either.
 *
 * Issue texts quote wiki content (a broken link's text is whatever a model
 * wrote), so they are written with `textContent` only, never as HTML or
 * markdown. The document is passed in, so tests drive this module under
 * jsdom with a fake `window.wiki`.
 */
import type { WikiApi } from '../shared/renderer-api.ts';
import {
  WIKI_SIDES,
  type LintIssue,
  type LintSideStatus,
  type LintStatus,
  type TopicDetail,
  type WikiSide,
} from '../shared/topics-contract.ts';

const SIDE_LABEL: Readonly<Record<WikiSide, string>> = { pro: 'Side A', con: 'Side B' };

const plural = (count: number): string => `${count} issue${count === 1 ? '' : 's'}`;

export const HEALTH_MESSAGES = Object.freeze({
  checking: 'Checking both wikis…',
  passed: 'No issues: both wikis passed every check.',
  failed: (count: number) => `Found ${plural(count)} to look at.`,
  sidePassed: 'No issues found.',
  sideFailed: (count: number) => `${plural(count)} found.`,
  failedToRun: 'The check could not run. Open the logs from Settings for details.',
  topicGone: 'This topic no longer exists. It may have been renamed or deleted outside the app.',
});

export interface HealthScreenOptions {
  readonly document: Document;
  readonly api: WikiApi;
  /** Shows a page of a side's wiki on the Both wikis screen. */
  readonly openPage: (side: WikiSide, page: string) => void;
  /** Called with each finished check, so the sidebar's dot can follow it. */
  readonly onChecked?: (topic: string, status: LintStatus | 'error') => void;
}

function byId<T extends Element>(doc: Document, id: string): T {
  const found = doc.getElementById(id);
  if (found === null) throw new Error(`Missing element #${id}`);
  return found as unknown as T;
}

export class HealthScreen {
  readonly #doc: Document;
  readonly #api: WikiApi;
  readonly #openPage: (side: WikiSide, page: string) => void;
  readonly #onChecked: (topic: string, status: LintStatus | 'error') => void;
  readonly #ui;

  #topic: TopicDetail | null = null;
  #visible = false;
  /** The shown result is out of date (another topic, or the wikis may have changed). */
  #stale = true;
  /** Bumped on every check and topic change, so a late reply for an old one is dropped. */
  #request = 0;

  constructor(options: HealthScreenOptions) {
    this.#doc = options.document;
    this.#api = options.api;
    this.#openPage = options.openPage;
    this.#onChecked = options.onChecked ?? (() => {});
    const doc = this.#doc;
    const side = (s: WikiSide) => ({
      root: byId<HTMLElement>(doc, `health-side-${s}`),
      verdict: byId<HTMLElement>(doc, `health-verdict-${s}`),
      issues: byId<HTMLElement>(doc, `health-issues-${s}`),
    });
    this.#ui = {
      run: byId<HTMLButtonElement>(doc, 'health-run'),
      status: byId<HTMLElement>(doc, 'health-status'),
      sides: byId<HTMLElement>(doc, 'health-sides'),
      side: { pro: side('pro'), con: side('con') },
    };
    this.#ui.run.disabled = true;
    this.#ui.run.addEventListener('click', () => void this.run());
    this.#clear();
  }

  /** The topic the library shows (null when none). A new or reloaded topic is checked again when the tab is open. */
  show(topic: TopicDetail | null): void {
    if (topic?.name !== this.#topic?.name) {
      this.#request += 1;
      this.#clear();
    }
    this.#topic = topic;
    this.#stale = true;
    this.#ui.run.disabled = topic === null;
    if (this.#visible && topic !== null) void this.run();
  }

  /** The screen was opened or left; opening it checks the topic if the shown result is out of date. */
  setVisible(visible: boolean): void {
    this.#visible = visible;
    if (visible && this.#stale && this.#topic !== null) void this.run();
  }

  /** Runs the checks for the open topic and shows the result. */
  async run(): Promise<void> {
    const topic = this.#topic;
    if (topic === null) return;
    const request = ++this.#request;
    const ui = this.#ui;
    this.#stale = false;
    ui.run.disabled = true;
    ui.sides.setAttribute('aria-busy', 'true');
    this.#say(HEALTH_MESSAGES.checking);
    let status: LintStatus;
    try {
      status = await this.#api.topics.lint(topic.name);
    } catch {
      if (request !== this.#request) return;
      this.#finish();
      ui.sides.hidden = true;
      this.#say(HEALTH_MESSAGES.failedToRun, 'error');
      this.#onChecked(topic.name, 'error');
      return;
    }
    if (request !== this.#request) return;
    this.#finish();
    this.#onChecked(topic.name, status);
    if (!status.found) {
      ui.sides.hidden = true;
      this.#say(HEALTH_MESSAGES.topicGone, 'error');
      return;
    }
    const total = status.pro.issues + status.con.issues;
    this.#say(status.passed ? HEALTH_MESSAGES.passed : HEALTH_MESSAGES.failed(total), status.passed ? 'ok' : 'error');
    for (const side of WIKI_SIDES) this.#renderSide(topic, side, status[side]);
    ui.sides.hidden = false;
  }

  #finish(): void {
    this.#ui.run.disabled = this.#topic === null;
    this.#ui.sides.removeAttribute('aria-busy');
  }

  #clear(): void {
    const ui = this.#ui;
    ui.sides.hidden = true;
    ui.sides.removeAttribute('aria-busy');
    for (const side of WIKI_SIDES) {
      ui.side[side].root.removeAttribute('data-state');
      ui.side[side].verdict.textContent = '';
      ui.side[side].issues.replaceChildren();
    }
    this.#say('');
  }

  #renderSide(topic: TopicDetail, side: WikiSide, result: LintSideStatus): void {
    const view = this.#ui.side[side];
    view.root.setAttribute('data-state', result.passed ? 'pass' : 'fail');
    view.verdict.textContent = result.passed ? HEALTH_MESSAGES.sidePassed : HEALTH_MESSAGES.sideFailed(result.issues);
    const pages = topic.sides[side].pages;
    view.issues.replaceChildren(...result.details.map((issue) => this.#issueItem(side, issue, pages)));
  }

  #issueItem(side: WikiSide, issue: LintIssue, pages: readonly string[]): HTMLElement {
    const doc = this.#doc;
    const li = doc.createElement('li');
    li.className = 'health-issue';
    const text = doc.createElement('span');
    text.className = 'health-issue-text';
    text.textContent = issue.message;
    li.append(text);
    const page = issue.page;
    if (page !== null && pages.includes(page)) {
      const open = doc.createElement('button');
      open.type = 'button';
      open.className = 'pill-toggle health-open';
      open.dataset['side'] = side;
      open.dataset['page'] = page;
      open.textContent = 'Go to page';
      open.setAttribute('aria-label', `Go to ${page.replace(/\.md$/i, '')} in ${SIDE_LABEL[side]}`);
      open.addEventListener('click', () => this.#openPage(side, page));
      li.append(open);
    }
    return li;
  }

  #say(text: string, tone: 'info' | 'ok' | 'error' = 'info'): void {
    this.#ui.status.textContent = text;
    this.#ui.status.dataset['tone'] = tone;
  }
}
