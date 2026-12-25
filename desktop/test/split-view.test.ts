/**
 * The Both sides split view under jsdom, against the real index.html, the
 * real renderer API and the real sanitizer, with a scripted main process
 * that serves the CLI fixture topics. No model or network call is made.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { JSDOM } from 'jsdom';
import { DEBATE_MESSAGES, type DebateResult } from '../src/shared/debate-contract.ts';
import { IPC_CHANNELS, IPC_EVENT_CHANNELS, type IpcChannel } from '../src/shared/ipc-contract.ts';
import { createRendererApi } from '../src/shared/renderer-api.ts';
import type { TopicDetail, WikiSide } from '../src/shared/topics-contract.ts';
import { DEBATE_SCREEN_MESSAGES } from '../src/renderer/debate-screen.ts';
import { SPLIT_MESSAGES, SplitView } from '../src/renderer/split-view.ts';
import { createWikiRenderer, routeLinkClick } from '../src/renderer/wiki-markdown.ts';
import { materializeCliTopics } from './fixtures/cli-topics.ts';

const HTML = readFileSync(new URL('../src/renderer/index.html', import.meta.url), 'utf8');
const TOPICS = materializeCliTopics();

const settle = async () => {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

const pagesOf = (topic: string, side: WikiSide): string[] => {
  try {
    return readdirSync(path.join(TOPICS, topic, 'wiki', side)).filter((f) => f.endsWith('.md')).sort();
  } catch {
    return [];
  }
};

function topic(name: string, compiled: { pro: boolean; con: boolean } = { pro: true, con: true }): TopicDetail {
  const side = (s: WikiSide) => ({ compiled: compiled[s], pages: compiled[s] ? pagesOf(name, s) : [], sources: [] });
  return {
    name,
    mode: name === 'ai-regulation' ? 'auto' : compiled.pro || compiled.con ? 'manual' : null,
    compiled,
    lastCompiled: compiled.pro || compiled.con ? '2026-04-08T12:00:00Z' : null,
    debates: 0,
    busy: false,
    sides: { pro: side('pro'), con: side('con') },
  };
}

const ASSUMPTIONS =
  '### Wiki A assumes:\nThat most work is individual. It never asks otherwise.\n\n' +
  '### Wiki B assumes:\nThat learning only happens in person.\n\n' +
  '## Before You Decide, Answer These\n1. How much work needs unplanned talk?\n2. How many juniors join this year?\n3. What would show it works?';

function debate(overrides: Record<string, unknown> = {}) {
  return {
    debate_id: 'should-we-go-remote',
    topic: 'remote-work',
    question: 'Should we go remote?',
    status: 'open',
    created: '2026-04-08T12:00:00Z',
    updated: '2026-04-09T12:00:00Z',
    max_rounds: 10,
    rounds_remaining: 10,
    next_round: 2,
    pro_argument: 'Remote work raises output. The study shows more tasks done, see [[productivity-gains]].',
    con_argument: 'Collaboration suffers when people are apart ([[collaboration-loss]]).',
    assumptions: ASSUMPTIONS,
    latest_questions: ASSUMPTIONS,
    rounds: [],
    pro_articles: ['productivity-gains'],
    con_articles: ['collaboration-loss'],
    ...overrides,
  };
}

interface SetupOptions {
  key?: boolean;
  online?: boolean;
  debates?: unknown[];
  get?: unknown;
  elsewhere?: boolean;
}

function setup(options: SetupOptions = {}) {
  const dom = new JSDOM(HTML, { url: 'app://wiki/index.html' });
  const doc = dom.window.document;
  // The app shows home and the topic pane when a topic opens; jsdom will not focus inside a hidden one.
  doc.getElementById('home-view')!.hidden = false;
  doc.getElementById('topic-view')!.hidden = false;
  doc.getElementById('topic-detail')!.hidden = false;
  const calls: Array<[IpcChannel, unknown[]]> = [];
  const listeners = new Map<string, (payload: unknown) => void>();
  let finish: (result: unknown) => void = () => {};
  const state = {
    debates: options.debates ?? [
      { debate_id: 'should-we-go-remote', question: 'Should we go remote?', status: 'open', rounds: 0, rounds_remaining: 10, created: '2026-04-08T12:00:00Z', updated: '2026-04-09T12:00:00Z', resumable: true },
    ],
    get: options.get ?? { found: true, debate_id: 'should-we-go-remote', resumable: true, debate: debate(), output: '# Question\n\nShould we go remote?\n' },
  };
  const invoke = async (channel: IpcChannel, ...args: unknown[]): Promise<unknown> => {
    calls.push([channel, args]);
    switch (channel) {
      case IPC_CHANNELS.topicsReadPage: {
        const [name, side, page] = args as [string, WikiSide, string];
        try {
          const content = readFileSync(path.join(TOPICS, name, 'wiki', side, page), 'utf8');
          return { found: true, page: { side, name: page, content, modified: '2026-04-08T12:00:00Z' } };
        } catch {
          return { found: false };
        }
      }
      case IPC_CHANNELS.debatesList:
        return { found: true, debates: state.debates };
      case IPC_CHANNELS.debatesGet:
        return state.get;
      case IPC_CHANNELS.debatesStart:
      case IPC_CHANNELS.debatesAnswer:
        return new Promise((resolve) => (finish = resolve));
      case IPC_CHANNELS.debatesStop:
        return { stopping: true };
      default:
        throw new Error(`unexpected ${channel}`);
    }
  };
  const api = createRendererApi(invoke, {
    subscribe: (channel, handler) => {
      listeners.set(channel, handler);
      return () => {};
    },
  });
  const renderer = createWikiRenderer(dom.window as never);
  const compileOpened: number[] = [];
  const saved: string[] = [];
  const view = new SplitView({
    document: doc,
    api,
    renderer,
    online: () => options.online ?? true,
    openCompile: () => compileOpened.push(1),
    onDebateSaved: (name, d) => saved.push(`${name}:${d.debateId}:${d.rounds.length}`),
    runningElsewhere: () => options.elsewhere ?? false,
  });
  view.setKeyConfigured(options.key ?? true);
  const external: string[] = [];
  // The renderer's document-wide link routing, as renderer.ts wires it.
  doc.addEventListener('click', (event) => {
    if (!view.contains(event.target)) return;
    routeLinkClick(event, { openPage: (side, page) => void view.openClaimPage(side, page), openExternal: (url) => external.push(url) });
  });
  const $ = <T extends Element = HTMLElement>(id: string) => doc.getElementById(id) as unknown as T;
  const $$ = (selector: string) => [...doc.querySelectorAll(selector)] as HTMLElement[];
  const text = (id: string) => ($(id).textContent ?? '').replace(/\s+/g, ' ').trim();
  const click = (element: Element | null) => {
    assert.ok(element, 'element to click');
    element.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  };
  const type = (value: string) => {
    $<HTMLInputElement>('answer-input').value = value;
  };
  const submit = () => $('answer-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  const emit = (payload: unknown) => listeners.get(IPC_EVENT_CHANNELS.debateEvent)?.(payload);
  const called = (channel: IpcChannel) => calls.filter(([c]) => c === channel).map(([, a]) => a);
  return { dom, doc, view, state, calls, called, $, $$, text, click, type, submit, emit, finish: (r: unknown) => finish(r), compileOpened, saved, external };
}

const claimNames = (m: ReturnType<typeof setup>, side: WikiSide) => m.$$(`#claims-${side} .claim-name`).map((e) => e.textContent);

describe('Both sides split view', () => {
  it('renders a compiled topic and its latest debate from real fixture files', async () => {
    const m = setup();
    m.view.show(topic('remote-work'));
    await settle();
    assert.equal(m.text('split-question'), 'Should we go remote?');
    assert.equal(m.text('half-title-pro'), 'Side A, for remote-work');
    assert.equal(m.text('half-title-con'), 'Side B, against remote-work');
    // The stance is the first sentence of each side's argument.
    assert.equal(m.text('stance-pro'), 'Remote work raises output.');
    assert.equal(m.text('stance-con'), 'Collaboration suffers when people are apart (collaboration-loss).');
    // Claims come from index.md in its order; names from each page's title.
    assert.deepEqual(claimNames(m, 'pro'), ['Productivity Gains', 'Commute Savings', 'Talent Pool']);
    assert.deepEqual(claimNames(m, 'con'), ['Collaboration Loss', 'Mentoring Gaps']);
    const first = m.$$('#claims-pro .claim')[0]!;
    assert.equal(first.querySelector('.claim-point')!.textContent, 'Productivity Gains matters for the pro side.');
    assert.equal(first.querySelector('.claim-link')!.textContent, '[[productivity-gains]]');
    assert.equal(first.querySelector('.claim-link a')!.getAttribute('data-wiki-page'), 'productivity-gains.md');
    // log.md gives the source count and date.
    assert.equal(m.text('meta-pro'), '1 source, updated Apr 8, 2026');
    assert.equal(m.text('meta-con'), '1 source, updated Apr 8, 2026');
    // The card: the side's hidden assumption, then the argument sentence that cites a claim.
    assert.equal(m.text('card-eyebrow-pro'), 'Hidden assumption');
    assert.equal(m.text('card-title-pro'), 'That most work is individual.');
    assert.equal(m.text('card-text-pro'), 'The study shows more tasks done, see productivity-gains.');
    assert.equal(m.$('card-text-pro').querySelector('a.wiki-link')!.getAttribute('data-wiki-page'), 'productivity-gains.md');
    assert.equal(m.text('card-title-con'), 'That learning only happens in person.');
    // The footer: the three questions and the answer box for round 2.
    assert.equal(m.text('questions-title'), '3 questions for you');
    assert.deepEqual(m.$$('#questions-list li').map((li) => li.textContent), [
      'How much work needs unplanned talk?',
      'How many juniors join this year?',
      'What would show it works?',
    ]);
    assert.equal(m.text('answer-label'), 'Answer, or ask either side anything');
    assert.equal(m.text('answer-send'), 'Send');
    assert.equal(m.text('answer-hint'), SPLIT_MESSAGES.answerHint(2));
    assert.equal(m.$('answer-echo').hidden, true);
    assert.equal(m.$<HTMLButtonElement>('answer-send').disabled, false);
    assert.equal(m.$('footer-build').hidden, true);
  });

  it('shows per-claim source counts from auto-mode frontmatter', async () => {
    const m = setup({ debates: [] });
    m.view.show(topic('ai-regulation'));
    await settle();
    const links = m.$$('#claims-pro .claim-link').map((e) => e.textContent);
    assert.deepEqual(links, ['[[safety-standards]] · 2 sources', '[[public-trust]]']);
    assert.equal(m.text('meta-pro'), '2 sources, updated Apr 9, 2026');
    assert.equal(m.text('split-question'), 'ai-regulation');
    assert.equal(m.text('stance-pro'), SPLIT_MESSAGES.stanceFor('ai-regulation'));
    assert.equal(m.text('stance-con'), SPLIT_MESSAGES.stanceAgainst('ai-regulation'));
  });

  it('gives one side more room at a time and returns to even', async () => {
    const m = setup();
    m.view.show(topic('remote-work'));
    await settle();
    const state = () => ({
      pro: [m.$('half-pro').dataset['expanded'], m.$('expand-pro').getAttribute('aria-pressed'), m.text('expand-pro')],
      con: [m.$('half-con').dataset['expanded'], m.$('expand-con').getAttribute('aria-pressed'), m.text('expand-con')],
    });
    assert.deepEqual(state(), { pro: ['false', 'false', 'Give A more room'], con: ['false', 'false', 'Give B more room'] });
    m.click(m.$('expand-pro'));
    assert.deepEqual(state(), { pro: ['true', 'true', 'Show both evenly'], con: ['false', 'false', 'Give B more room'] });
    m.click(m.$('expand-con'));
    assert.deepEqual(state(), { pro: ['false', 'false', 'Give A more room'], con: ['true', 'true', 'Show both evenly'] });
    assert.equal(m.view.expanded, 'con');
    m.click(m.$('expand-con'));
    assert.deepEqual(state(), { pro: ['false', 'false', 'Give A more room'], con: ['false', 'false', 'Give B more room'] });
    assert.equal(m.view.expanded, null);
  });

  it('hides and shows each side’s sources on its own, keeping the header and the answer box', async () => {
    const m = setup();
    m.view.show(topic('remote-work'));
    await settle();
    const state = (side: WikiSide) => [
      m.$(`half-${side}`).dataset['collapsed'],
      m.$(`hide-sources-${side}`).getAttribute('aria-expanded'),
      m.text(`hide-sources-${side}`),
      m.$(`claims-${side}`).hidden,
      m.$(`card-${side}`).hidden,
    ];
    // Opening a topic shows both sides' sources, as before.
    assert.deepEqual(state('pro'), ['false', 'true', 'Hide sources', false, false]);
    assert.deepEqual(state('con'), ['false', 'true', 'Hide sources', false, false]);
    for (const side of ['pro', 'con'] as const) {
      const toggle = m.$<HTMLButtonElement>(`hide-sources-${side}`);
      assert.equal(toggle.tagName, 'BUTTON');
      assert.equal(toggle.type, 'button');
      assert.equal(toggle.className, 'pill-toggle');
      assert.deepEqual(toggle.getAttribute('aria-controls')!.split(' '), [`claims-${side}`, `card-${side}`]);
      for (const id of toggle.getAttribute('aria-controls')!.split(' ')) assert.ok(m.$(id), `${id} exists`);
      // The toggle sits in the pinned label row with the side's label and room toggle; the stance scrolls.
      const head = m.$(`half-head-${side}`);
      for (const id of [`half-title-${side}`, `hide-sources-${side}`, `expand-${side}`]) assert.ok(head.contains(m.$(id)), id);
      assert.equal(head.contains(m.$(`stance-${side}`)), false, 'the stance is not pinned');
      assert.equal(m.$(`half-title-${side}`).title, m.text(`half-title-${side}`), 'the label keeps its full text as a tooltip');
    }

    // Side A only: its rows and card go, its header, stance and source count stay; Side B is untouched.
    m.click(m.$('hide-sources-pro'));
    assert.deepEqual(state('pro'), ['true', 'false', 'Show sources', true, true]);
    assert.deepEqual(state('con'), ['false', 'true', 'Hide sources', false, false]);
    assert.equal(m.view.collapsed('pro'), true);
    assert.equal(m.view.collapsed('con'), false);
    assert.equal(m.text('stance-pro'), 'Remote work raises output.');
    assert.equal(m.text('half-title-pro'), 'Side A, for remote-work');
    assert.equal(m.$('meta-pro').hidden, false);
    assert.equal(m.text('meta-pro'), '1 source, updated Apr 8, 2026');
    assert.equal(m.$$('#claims-pro .claim').length, 3, 'the rows are kept, only hidden');

    // Both: the question, both headers and the answer box remain, and the box still sends.
    m.click(m.$('hide-sources-con'));
    assert.deepEqual(state('con'), ['true', 'false', 'Show sources', true, true]);
    assert.equal(m.text('split-question'), 'Should we go remote?');
    assert.equal(m.$('split-footer').hidden, false);
    assert.equal(m.$('answer-form').hidden, false);
    // Only the answer form is pinned; the questions sit in the page above it.
    assert.equal(m.$('split-footer').contains(m.$('answer-form')), false);
    assert.equal(m.$('answer-form').parentElement, m.$('split-footer').parentElement);
    assert.equal(m.$<HTMLInputElement>('answer-input').disabled, false);
    assert.equal(m.$<HTMLButtonElement>('answer-send').disabled, false);
    assert.equal(m.text('questions-title'), '3 questions for you');

    // Give more room still works while collapsed.
    m.click(m.$('expand-pro'));
    assert.equal(m.view.expanded, 'pro');
    assert.equal(m.$('half-pro').dataset['expanded'], 'true');
    m.click(m.$('expand-pro'));
    assert.equal(m.view.expanded, null);

    m.type('Most of it.');
    m.submit();
    await settle();
    assert.deepEqual(m.called(IPC_CHANNELS.debatesAnswer), [['remote-work', 'should-we-go-remote', 'Most of it.']]);
    // A stage event redraws the cards; they stay hidden while collapsed.
    m.emit({ topic: 'remote-work', kind: 'stage', name: 'followup', message: '...' });
    assert.equal(m.$('card-pro').hidden, true);
    m.finish({ ok: true, debate: debate({ rounds: [{ round: 2, answer: 'Most of it.', questions: '1. Next?' }], latest_questions: '1. Next?', next_round: 3, rounds_remaining: 9 }) });
    await settle();
    assert.deepEqual(state('pro'), ['true', 'false', 'Show sources', true, true], 'a saved round keeps the choice');

    // Showing them again brings back the same rows and the card.
    m.click(m.$('hide-sources-pro'));
    m.click(m.$('hide-sources-con'));
    assert.deepEqual(state('pro'), ['false', 'true', 'Hide sources', false, false]);
    assert.deepEqual(state('con'), ['false', 'true', 'Hide sources', false, false]);
    assert.deepEqual(claimNames(m, 'pro'), ['Productivity Gains', 'Commute Savings', 'Talent Pool']);
    assert.equal(m.text('card-title-pro'), 'That most work is individual.');
  });

  it('keeps a side collapsed while it loads, and shows sources again when another topic opens', async () => {
    const m = setup();
    m.view.show(topic('remote-work'));
    m.view.toggleSources('con');
    await settle();
    // The claims arrived while collapsed: rendered, but still hidden.
    assert.deepEqual(claimNames(m, 'con'), ['Collaboration Loss', 'Mentoring Gaps']);
    assert.equal(m.$('claims-con').hidden, true);
    assert.equal(m.$('card-con').hidden, true);
    // The same topic again (a rebuild): the choice stays.
    m.view.show({ ...topic('remote-work'), lastCompiled: '2026-04-10T12:00:00Z' });
    await settle();
    assert.equal(m.view.collapsed('con'), true);
    assert.equal(m.$('claims-con').hidden, true);
    // Another topic opens with every source showing.
    m.view.show(topic('ai-regulation'));
    await settle();
    assert.equal(m.view.collapsed('con'), false);
    assert.equal(m.$('claims-con').hidden, false);
    assert.equal(m.$('hide-sources-con').getAttribute('aria-expanded'), 'true');
    assert.equal(m.text('hide-sources-con'), 'Hide sources');
  });

  it('has no sources toggle on a side with no wiki yet', async () => {
    const m = setup({ debates: [] });
    m.view.show(topic('remote-work', { pro: true, con: false }));
    await settle();
    assert.equal(m.$('hide-sources-pro').hidden, false);
    assert.equal(m.$('hide-sources-con').hidden, true);
    assert.equal(m.$('half-empty-con').hidden, false);
  });

  it('scrolls a focused claim out from under the pinned label row and answer bar', async () => {
    const m = setup();
    m.view.show(topic('remote-work'));
    await settle();
    // jsdom has no layout: give the scroll container, the pinned parts and a claim their boxes.
    const scroller = m.$('home-view');
    scroller.style.overflowY = 'auto';
    let scrollTop = 0;
    Object.defineProperty(scroller, 'scrollTop', { get: () => scrollTop, set: (v: number) => (scrollTop = v), configurable: true });
    const box = (element: Element, top: number, bottom: number) =>
      Object.defineProperty(element, 'getBoundingClientRect', { value: () => ({ top, bottom, height: bottom - top }), configurable: true });
    box(scroller, 72, 800);
    Object.defineProperty(m.$('half-head-pro'), 'offsetHeight', { value: 68, configurable: true });
    box(m.$('answer-form'), 650, 800);
    const top = 72 + 68 + 8;
    const name = m.$$('#claims-pro .claim-name')[2]!;
    // Under the answer bar: scrolled down just past it.
    box(name, 660, 690);
    name.focus();
    assert.equal(scrollTop, 690 - (650 - 8));
    name.blur();
    // Under the label row: scrolled up just past it.
    scrollTop = 500;
    box(name, 100, 130);
    name.focus();
    assert.equal(scrollTop, 500 - (top - 100));
    name.blur();
    // Taller than the gap between them: its top is kept in view.
    scrollTop = 0;
    box(name, 400, 900);
    name.focus();
    assert.equal(scrollTop, 400 - top);
    name.blur();
    // Already clear, the label row's own controls or the answer box: nothing moves.
    scrollTop = 300;
    box(name, 300, 330);
    name.focus();
    assert.equal(scrollTop, 300);
    m.$('hide-sources-pro').focus();
    m.$('answer-input').focus();
    assert.equal(scrollTop, 300);
  });

  it('opens a claim in the reader, follows [[wiki-links]] and goes back', async () => {
    const m = setup();
    m.view.show(topic('remote-work'));
    await settle();
    const button = m.$$('#claims-pro .claim-name')[0]!;
    button.focus();
    m.click(button);
    await settle();
    assert.equal(m.$('claim-reader').hidden, false);
    assert.equal(m.$('split-view').hidden, true);
    assert.equal(m.$('claim-reader').dataset['side'], 'pro');
    assert.equal(m.text('reader-title'), 'Productivity Gains');
    assert.equal(m.text('reader-side'), 'Side A · full claim');
    assert.match(m.text('reader-content'), /Remote workers complete more tasks/);
    assert.equal(m.$('reader-content').querySelector('h1'), null, 'the title is not repeated');
    assert.deepEqual(m.view.openClaim, { side: 'pro', page: 'productivity-gains.md' });
    // A [[wiki-link]] in the page opens that claim.
    m.click(m.$('reader-content').querySelector('a[data-wiki-page="commute-savings.md"]'));
    await settle();
    assert.equal(m.text('reader-title'), 'Commute Savings');
    // Back returns to the previous claim, then to the halves with focus on the claim that opened it.
    m.click(m.$('reader-back'));
    await settle();
    assert.equal(m.text('reader-title'), 'Productivity Gains');
    m.click(m.$('reader-back'));
    await settle();
    assert.equal(m.$('claim-reader').hidden, true);
    assert.equal(m.$('split-view').hidden, false);
    assert.equal(m.view.openClaim, null);
    assert.equal(m.doc.activeElement?.textContent, 'Productivity Gains');
  });

  it('opens the claim cited in the assumption card, and the claim-row wiki link', async () => {
    const m = setup();
    m.view.show(topic('remote-work'));
    await settle();
    m.click(m.$('card-text-con').querySelector('a'));
    await settle();
    assert.deepEqual(m.view.openClaim, { side: 'con', page: 'collaboration-loss.md' });
    assert.equal(m.text('reader-title'), 'Collaboration Loss');
    m.click(m.$('reader-back'));
    await settle();
    m.click(m.$$('#claims-con .claim-link a')[1]!);
    await settle();
    assert.equal(m.text('reader-title'), 'Mentoring Gaps');
  });

  it('shows auto-mode sources in the reader as checked links only', async () => {
    const m = setup({ debates: [] });
    m.view.show(topic('ai-regulation'));
    await settle();
    m.click(m.$$('#claims-pro .claim-name')[0]!);
    await settle();
    assert.equal(m.$('reader-sources').hidden, false);
    assert.deepEqual(m.$$('#reader-sources-list a').map((a) => a.getAttribute('href')), ['https://example.org/safety-report', 'https://example.org/eu-act']);
    m.click(m.$$('#reader-sources-list a')[0]!);
    assert.deepEqual(m.external, ['https://example.org/safety-report']);
    assert.equal(m.dom.window.location.href, 'app://wiki/index.html');
  });

  it('says so when a claim page is gone', async () => {
    const m = setup();
    m.view.show(topic('remote-work'));
    await settle();
    await m.view.openClaimPage('pro', 'no-such-claim.md');
    assert.equal(m.text('reader-status'), SPLIT_MESSAGES.pageGone);
    assert.equal(m.$('reader-status').dataset['tone'], 'error');
  });

  it('sends an answer as a real clarifying round: echo, progress, then updated questions', async () => {
    const m = setup();
    m.view.show(topic('remote-work'));
    await settle();
    m.type('  About a third of our work needs whiteboards.  ');
    m.submit();
    await settle();
    assert.deepEqual(m.called(IPC_CHANNELS.debatesAnswer), [['remote-work', 'should-we-go-remote', 'About a third of our work needs whiteboards.']]);
    assert.equal(m.called(IPC_CHANNELS.debatesStart).length, 0, 'no new debate, no fake chat');
    assert.equal(m.$('answer-echo').hidden, false);
    assert.equal(m.text('answer-echo'), 'You: About a third of our work needs whiteboards.');
    assert.equal(m.text('answer-progress'), SPLIT_MESSAGES.answering);
    assert.equal(m.$<HTMLInputElement>('answer-input').value, '');
    assert.equal(m.$<HTMLInputElement>('answer-input').disabled, true);
    assert.equal(m.$<HTMLButtonElement>('answer-send').disabled, true);
    assert.equal(m.$('answer-stop').hidden, false);
    assert.equal(m.view.isRunning('remote-work'), true);
    m.emit({ topic: 'remote-work', kind: 'stage', name: 'followup', message: 'Generating follow-up questions...' });
    assert.equal(m.text('answer-progress'), 'Both sides are preparing sharper questions…');

    const after = debate({
      rounds: [{ round: 2, answer: 'About a third of our work needs whiteboards.', questions: '1. Could two office days do?\n2. Who mentors?\n3. When would you reverse it?' }],
      latest_questions: '1. Could two office days do?\n2. Who mentors?\n3. When would you reverse it?',
      next_round: 3,
      rounds_remaining: 9,
    });
    m.finish({ ok: true, debate: after });
    await settle();
    assert.equal(m.view.isRunning('remote-work'), false);
    assert.deepEqual(m.$$('#questions-list li').map((li) => li.textContent), ['Could two office days do?', 'Who mentors?', 'When would you reverse it?']);
    assert.equal(m.text('answer-echo'), 'You: About a third of our work needs whiteboards.');
    assert.equal(m.text('answer-hint'), SPLIT_MESSAGES.answerHint(3));
    assert.equal(m.text('answer-progress'), '');
    assert.equal(m.text('answer-error'), '');
    assert.equal(m.$('answer-stop').hidden, true);
    // The assumptions stay those of the debate; the Debates tab hears about the new round.
    assert.equal(m.text('card-title-pro'), 'That most work is individual.');
    assert.deepEqual(m.saved, ['remote-work:should-we-go-remote:1']);
  });

  it('keeps the text and says why when a round fails', async () => {
    const m = setup();
    m.view.show(topic('remote-work'));
    await settle();
    m.type('My answer');
    m.submit();
    await settle();
    m.finish({ ok: false, reason: 'rate_limited', message: DEBATE_MESSAGES.rate_limited } satisfies DebateResult);
    await settle();
    assert.equal(m.text('answer-error'), DEBATE_MESSAGES.rate_limited);
    assert.equal(m.$('answer-error').dataset['tone'], 'error');
    assert.equal(m.$<HTMLInputElement>('answer-input').value, 'My answer');
    assert.deepEqual(m.saved, []);
  });

  it('stops a running round through the real stop call', async () => {
    const m = setup();
    m.view.show(topic('remote-work'));
    await settle();
    m.type('An answer');
    m.submit();
    await settle();
    m.click(m.$('answer-stop'));
    await settle();
    assert.deepEqual(m.called(IPC_CHANNELS.debatesStop), [['remote-work']]);
    assert.equal(m.text('answer-progress'), SPLIT_MESSAGES.stopping);
    m.finish({ ok: false, reason: 'cancelled', message: DEBATE_MESSAGES.cancelled });
    await settle();
    assert.equal(m.text('answer-error'), DEBATE_MESSAGES.cancelled);
    assert.equal(m.$('answer-error').dataset['tone'], 'info');
  });

  it('checks the text before sending, and treats stop or exit as not sending', async () => {
    const m = setup();
    m.view.show(topic('remote-work'));
    await settle();
    m.type('   ');
    m.submit();
    await settle();
    assert.equal(m.text('answer-error'), SPLIT_MESSAGES.emptyAnswer);
    m.type(' Exit ');
    m.submit();
    await settle();
    assert.equal(m.text('answer-error'), SPLIT_MESSAGES.stopWord);
    m.type('bad\u0007text');
    m.submit();
    await settle();
    assert.equal(m.text('answer-error'), DEBATE_SCREEN_MESSAGES.controlCharacters);
    assert.equal(m.called(IPC_CHANNELS.debatesAnswer).length, 0);
  });

  it('with no debate yet: the card invites one and the box starts a real debate', async () => {
    const m = setup({ debates: [] });
    m.view.show(topic('remote-work'));
    await settle();
    assert.equal(m.text('split-question'), 'remote-work');
    assert.equal(m.text('card-title-pro'), SPLIT_MESSAGES.noDebateTitle);
    assert.equal(m.text('card-text-pro'), SPLIT_MESSAGES.noDebateText);
    assert.equal(m.text('questions-title'), SPLIT_MESSAGES.startTitle);
    assert.equal(m.text('questions-note'), SPLIT_MESSAGES.startNote);
    assert.equal(m.text('answer-label'), SPLIT_MESSAGES.askLabel);
    assert.equal(m.text('answer-send'), SPLIT_MESSAGES.start);
    assert.equal(m.text('answer-hint'), SPLIT_MESSAGES.askHint);
    m.type('Should we go remote?');
    m.submit();
    await settle();
    assert.deepEqual(m.called(IPC_CHANNELS.debatesStart), [['remote-work', 'Should we go remote?']]);
    // While it runs: the question is the heading and each card says it is debating.
    assert.equal(m.text('split-question'), 'Should we go remote?');
    assert.equal(m.text('card-title-pro'), SPLIT_MESSAGES.debatingTitle);
    assert.equal(m.text('answer-progress'), SPLIT_MESSAGES.starting);
    assert.equal(m.$('answer-echo').hidden, true, 'the question is the heading, not an echo');
    m.emit({ topic: 'remote-work', kind: 'stage', name: 'argue_con', message: 'Wiki B (Con) arguing...' });
    assert.equal(m.text('card-text-pro'), 'Side B is making its case…');
    m.finish({ ok: true, debate: debate() });
    await settle();
    assert.equal(m.text('card-title-pro'), 'That most work is individual.');
    assert.equal(m.text('questions-title'), '3 questions for you');
    assert.equal(m.text('answer-label'), SPLIT_MESSAGES.answerLabel);
    assert.deepEqual(m.saved, ['remote-work:should-we-go-remote:0']);
  });

  it('a debate at its round limit, or saved by an older version, starts a new debate instead', async () => {
    const complete = setup({ get: { found: true, debate_id: 'should-we-go-remote', resumable: true, debate: debate({ status: 'complete', rounds_remaining: 0 }), output: '' } });
    complete.view.show(topic('remote-work'));
    await settle();
    assert.equal(complete.text('answer-hint'), SPLIT_MESSAGES.completeHint(10));
    assert.equal(complete.text('answer-send'), SPLIT_MESSAGES.start);
    complete.type('A new question?');
    complete.submit();
    await settle();
    assert.deepEqual(complete.called(IPC_CHANNELS.debatesStart), [['remote-work', 'A new question?']]);

    // The layout the CLI writes (debate.py), without state.json.
    const output =
      '# Question\n\nShould we go remote?\n\n---\n\n## Wiki A Argues\n\nOutput rises.\n\n---\n\n## Wiki B Argues\n\nTeams drift.\n\n---\n\n' +
      '## Hidden Assumptions\n\n### Wiki A assumes:\nWork is solo.\n\n### Wiki B assumes:\nLearning is in person.\n\n---\n\n' +
      '## Before You Decide, Answer These\n\n1. One?\n2. Two?\n3. Three?\n';
    const legacy = setup({
      debates: [{ debate_id: 'should-we-go-remote', question: null, status: null, rounds: null, rounds_remaining: 0, created: null, updated: null, resumable: false }],
      get: { found: true, debate_id: 'should-we-go-remote', resumable: false, debate: null, output },
    });
    legacy.view.show(topic('remote-work'));
    await settle();
    assert.equal(legacy.text('split-question'), 'Should we go remote?');
    assert.equal(legacy.text('answer-hint'), SPLIT_MESSAGES.legacyHint);
    assert.equal(legacy.text('answer-send'), SPLIT_MESSAGES.start);
    assert.equal(legacy.text('stance-pro'), 'Output rises.');
    assert.equal(legacy.text('card-title-con'), 'Learning is in person.');
    assert.deepEqual(legacy.$$('#questions-list li').map((li) => li.textContent), ['One?', 'Two?', 'Three?']);
  });

  it('a topic not built yet: both halves and the footer lead to the compile flow', async () => {
    const m = setup({ debates: [] });
    m.view.show(topic('fresh-topic', { pro: false, con: false }));
    await settle();
    for (const side of ['pro', 'con'] as const) {
      assert.equal(m.$(`half-empty-${side}`).hidden, false);
      assert.equal(m.text(`stance-${side}`), SPLIT_MESSAGES.stanceMissing);
      assert.equal(m.text(`half-empty-text-${side}`), SPLIT_MESSAGES.notBuilt(side));
      assert.equal(m.$(`card-${side}`).hidden, true);
      assert.equal(m.$(`meta-${side}`).hidden, true);
      assert.equal(m.$(`claims-${side}`).hidden, true);
    }
    assert.equal(m.text('questions-title'), SPLIT_MESSAGES.buildTitle);
    assert.equal(m.$('answer-form').hidden, true);
    assert.equal(m.$('footer-build').hidden, false);
    m.click(m.$('half-build-pro'));
    m.click(m.$('half-build-con'));
    m.click(m.$('footer-build'));
    assert.equal(m.compileOpened.length, 3);
    assert.equal(m.called(IPC_CHANNELS.topicsReadPage).length, 0, 'nothing to read');
  });

  it('one side missing: that half invites a build, the other shows its claims', async () => {
    const m = setup({ debates: [] });
    m.view.show(topic('remote-work', { pro: true, con: false }));
    await settle();
    assert.deepEqual(claimNames(m, 'pro'), ['Productivity Gains', 'Commute Savings', 'Talent Pool']);
    assert.equal(m.$('half-empty-pro').hidden, true);
    assert.equal(m.$('half-empty-con').hidden, false);
    assert.equal(m.text('half-empty-text-con'), SPLIT_MESSAGES.notBuilt('con'));
    assert.equal(m.$('answer-form').hidden, true);
    assert.equal(m.text('questions-title'), SPLIT_MESSAGES.buildTitle);
  });

  it('explains why sending is off: no key, offline, a step running in the Debates tab', async () => {
    const noKey = setup({ key: false });
    noKey.view.show(topic('remote-work'));
    await settle();
    assert.equal(noKey.$<HTMLButtonElement>('answer-send').disabled, true);
    assert.equal(noKey.text('answer-progress'), DEBATE_SCREEN_MESSAGES.noKey);
    noKey.view.setOnline(false);
    assert.equal(noKey.text('answer-progress'), DEBATE_SCREEN_MESSAGES.offline);
    noKey.view.setOnline(true);
    noKey.view.setKeyConfigured(true);
    assert.equal(noKey.$<HTMLButtonElement>('answer-send').disabled, false);
    assert.equal(noKey.text('answer-progress'), '');
    // Browsing still works with no key: the claims and the latest debate show.
    assert.equal(noKey.$$('#claims-pro .claim').length, 3);

    const busy = setup({ elsewhere: true });
    busy.view.show(topic('remote-work'));
    await settle();
    assert.equal(busy.$<HTMLButtonElement>('answer-send').disabled, true);
    assert.equal(busy.text('answer-progress'), SPLIT_MESSAGES.elsewhere);
  });

  it('reloads the latest debate when the Debates tab finishes a step', async () => {
    const m = setup({ debates: [] });
    m.view.show(topic('remote-work'));
    await settle();
    assert.equal(m.text('card-title-pro'), SPLIT_MESSAGES.noDebateTitle);
    m.state.debates = [{ debate_id: 'should-we-go-remote', question: 'Should we go remote?', status: 'open', rounds: 0, rounds_remaining: 10, created: '2026-04-08T12:00:00Z', updated: '2026-04-09T12:00:00Z', resumable: true }];
    m.view.debateRunChanged('remote-work', false);
    await settle();
    assert.equal(m.text('split-question'), 'Should we go remote?');
    assert.equal(m.text('card-title-pro'), 'That most work is individual.');
  });

  it('says so in plain words when the latest debate cannot be loaded', async () => {
    const m = setup({ get: { found: false, reason: 'damaged', message: 'damaged' } });
    m.view.show(topic('remote-work'));
    await settle();
    assert.equal(m.text('split-status'), SPLIT_MESSAGES.debateFailed);
    assert.equal(m.$$('#claims-pro .claim').length, 3, 'the wikis still show');
  });

  it('keeps hostile model output inert everywhere in the view', async () => {
    const hostile = '<script>window.__pwned=1</script> <img src=x onerror="window.__pwned=1"> [x](javascript:window.__pwned=1) [f](file:///C:/x)';
    const m = setup({
      get: {
        found: true,
        debate_id: 'should-we-go-remote',
        resumable: true,
        output: '',
        debate: debate({
          question: '<b>Go remote?</b>',
          pro_argument: `${hostile} Output rises, see [[productivity-gains]] ${hostile}.`,
          con_argument: hostile,
          assumptions: `### Wiki A assumes:\n${hostile}\n\n### Wiki B assumes:\n${hostile}\n\n## Before You Decide, Answer These\n1. ${hostile}\n2. b?\n3. c?`,
        }),
      },
    });
    m.view.show(topic('remote-work'));
    await settle();
    const panel = m.$('overview-tab-panel');
    assert.equal(m.text('split-question'), '<b>Go remote?</b>');
    assert.equal(panel.querySelectorAll('script, img, iframe, b').length, 0);
    assert.match(m.text('card-title-pro'), /<script>/, 'markup shows as text');
    for (const anchor of panel.querySelectorAll('a')) {
      const href = anchor.getAttribute('href');
      assert.ok(href === '#' || href === null, `only in-app links: ${href}`);
      m.click(anchor);
    }
    await settle();
    assert.deepEqual(m.external, []);
    assert.equal((m.dom.window as unknown as Record<string, unknown>)['__pwned'], undefined);
    assert.equal(m.dom.window.location.href, 'app://wiki/index.html');
    // The reader renders the prompt-injection fixture page through the sanitizer too.
    const auto = setup({ debates: [] });
    auto.view.show(topic('ai-regulation'));
    await settle();
    await auto.view.openClaimPage('con', 'prompt-injection-test.md');
    assert.equal(auto.$('claim-reader').querySelectorAll('script, img, iframe, style').length, 0);
    assert.equal((auto.dom.window as unknown as Record<string, unknown>)['__pwned'], undefined);
  });

  it('switching topics drops a late reply for the earlier one', async () => {
    const m = setup({ debates: [] });
    m.view.show(topic('remote-work'));
    m.view.show(topic('ai-regulation'));
    await settle();
    assert.equal(m.text('half-title-pro'), 'Side A, for ai-regulation');
    assert.deepEqual(claimNames(m, 'pro'), ['Safety Standards', 'Public Trust']);
    m.view.show(null);
    assert.equal(m.text('split-question'), '');
  });
});
