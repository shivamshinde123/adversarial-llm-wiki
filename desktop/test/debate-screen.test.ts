/**
 * The Past debates screen under jsdom, against the real index.html, the real
 * renderer API and the real sanitizer, with a scripted main process.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { JSDOM } from 'jsdom';
import { DEBATE_MESSAGES, type DebateResult, type DebateView } from '../src/shared/debate-contract.ts';
import { IPC_CHANNELS, IPC_EVENT_CHANNELS, type IpcChannel } from '../src/shared/ipc-contract.ts';
import { createRendererApi } from '../src/shared/renderer-api.ts';
import type { TopicDetail } from '../src/shared/topics-contract.ts';
import { DEBATE_SCREEN_MESSAGES, DebateScreen, parseDebateOutput, splitAssumptions } from '../src/renderer/debate-screen.ts';
import { createWikiRenderer, routeLinkClick } from '../src/renderer/wiki-markdown.ts';

const HTML = readFileSync(new URL('../src/renderer/index.html', import.meta.url), 'utf8');

const settle = async () => {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

const ASSUMPTIONS = '### Wiki A assumes:\nGrowth matters most.\n\n### Wiki B assumes:\nRisk matters most.\n\n## Before You Decide, Answer These\n1. What is your horizon?\n2. What is your budget?\n3. Who is affected?';

function topic(name: string, compiled = true): TopicDetail {
  return {
    name,
    mode: 'manual',
    compiled: { pro: compiled, con: compiled },
    lastCompiled: compiled ? '2026-04-08T12:00:00Z' : null,
    debates: 0,
    busy: false,
    sides: {
      pro: { compiled, pages: compiled ? ['alpha-concept.md', 'index.md', 'log.md'] : [], sources: [] },
      con: { compiled, pages: compiled ? ['beta-concept.md', 'index.md', 'log.md'] : [], sources: [] },
    },
  };
}

function debate(overrides: Partial<DebateView> = {}): DebateView {
  return {
    debateId: 'should-we-go-remote',
    topic: 'remote-work',
    question: 'Should we go remote?',
    status: 'open',
    created: '2026-04-08T12:00:00Z',
    updated: '2026-04-08T12:00:00Z',
    maxRounds: 10,
    roundsRemaining: 10,
    nextRound: 2,
    proArgument: 'Remote work raises output, see [[alpha-concept]].',
    conArgument: 'Collaboration suffers, see [[beta-concept]].',
    assumptions: ASSUMPTIONS,
    latestQuestions: ASSUMPTIONS,
    rounds: [],
    proArticles: ['alpha-concept'],
    conArticles: ['beta-concept'],
    ...overrides,
  };
}

function setup(options: { key?: boolean; online?: boolean } = {}) {
  const dom = new JSDOM(HTML);
  const doc = dom.window.document;
  const calls: Array<[IpcChannel, unknown[]]> = [];
  const listeners = new Map<string, (payload: unknown) => void>();
  let finish: (result: DebateResult) => void = () => {};
  const replies: Partial<Record<IpcChannel, unknown>> = {
    [IPC_CHANNELS.debatesList]: { found: true, debates: [] },
    [IPC_CHANNELS.debatesStop]: { stopping: true },
  };
  const invoke = async (channel: IpcChannel, ...args: unknown[]): Promise<unknown> => {
    calls.push([channel, args]);
    if (channel === IPC_CHANNELS.debatesStart || channel === IPC_CHANNELS.debatesAnswer) {
      return new Promise((resolve) => (finish = resolve));
    }
    if (channel in replies) {
      const reply = replies[channel];
      return typeof reply === 'function' ? (reply as (...a: unknown[]) => unknown)(...args) : reply;
    }
    throw new Error(`unexpected ${channel}`);
  };
  const api = createRendererApi(invoke, {
    subscribe: (channel, handler) => {
      listeners.set(channel, handler);
      return () => {};
    },
  });
  const renderer = createWikiRenderer(dom.window as never);
  const screen = new DebateScreen({ document: doc, api, renderer, online: () => options.online ?? true });
  screen.setKeyConfigured(options.key ?? true);
  const $ = <T extends Element = HTMLElement>(id: string) => doc.getElementById(id) as unknown as T;
  const text = (id: string) => ($(id).textContent ?? '').replace(/\s+/g, ' ').trim();
  const emit = (payload: unknown) => listeners.get(IPC_EVENT_CHANNELS.debateEvent)?.(payload);
  const type = (id: string, value: string) => {
    ($(id) as HTMLTextAreaElement).value = value;
  };
  const submit = (id: string) => $(id).dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  const called = (channel: IpcChannel) => calls.filter(([c]) => c === channel).map(([, args]) => args);
  return { dom, doc, screen, calls, replies, called, emit, finish: (r: DebateResult) => finish(r), $, text, type, submit };
}

describe('Past debates screen', () => {
  it('explains why asking is off: not compiled, offline, no key', async () => {
    const { screen, $, text } = setup({ key: false });
    screen.show(topic('fresh', false));
    await settle();
    assert.equal($<HTMLButtonElement>('debate-ask').disabled, true);
    assert.equal(text('debate-blocked'), DEBATE_SCREEN_MESSAGES.notCompiled);
    screen.show(topic('remote-work'));
    await settle();
    assert.equal(text('debate-blocked'), DEBATE_SCREEN_MESSAGES.noKey);
    screen.setOnline(false);
    assert.equal(text('debate-blocked'), DEBATE_SCREEN_MESSAGES.offline);
    screen.setOnline(true);
    screen.setKeyConfigured(true);
    assert.equal($('debate-blocked').hidden, true);
    assert.equal($<HTMLButtonElement>('debate-ask').disabled, false);
    assert.equal(text('debate-history-status'), DEBATE_SCREEN_MESSAGES.noDebates);
  });

  it('asks a question: staged progress, then three panels and the three questions', async () => {
    const { screen, $, text, type, submit, called, emit, finish, replies, doc } = setup();
    screen.show(topic('remote-work'));
    await settle();
    type('debate-question', '  Should we go remote?\n');
    submit('debate-question-form');
    await settle();
    assert.deepEqual(called(IPC_CHANNELS.debatesStart), [['remote-work', 'Should we go remote?']]);
    assert.equal($('debate-view').hidden, false);
    assert.equal($('debate-panels').hidden, true, 'no panels before the result');
    assert.equal(text('debate-title'), 'Should we go remote?');
    assert.equal($('debate-stop').hidden, false);
    assert.equal(text('debate-stop'), 'Stop the debate');
    assert.equal($<HTMLButtonElement>('debate-ask').disabled, true);
    assert.equal(text('debate-result'), DEBATE_SCREEN_MESSAGES.starting);

    const stages = () => [...doc.querySelectorAll('#debate-stages li')].map((li) => (li as HTMLElement).dataset['status']);
    assert.deepEqual(stages(), ['pending', 'pending', 'pending', 'pending']);
    emit({ topic: 'remote-work', kind: 'stage', name: 'retrieve', message: 'Identifying relevant articles...' });
    assert.deepEqual(stages(), ['active', 'pending', 'pending', 'pending']);
    emit({ topic: 'remote-work', kind: 'stage', name: 'retrieved', message: 'Loaded 1 pro article(s), 1 con article(s).' });
    emit({ topic: 'remote-work', kind: 'stage', name: 'argue_pro', message: '[Call 1/3] Pro side arguing...' });
    assert.deepEqual(stages(), ['done', 'active', 'pending', 'pending']);
    assert.match(text('debate-stages'), /Loaded 1 pro article\(s\)/);
    emit({ topic: 'remote-work', kind: 'stage', name: 'argue_con', message: '[Call 2/3] Con side arguing...' });
    emit({ topic: 'remote-work', kind: 'stage', name: 'assumptions', message: '[Call 3/3] Surfacing hidden assumptions...' });
    assert.deepEqual(stages(), ['done', 'done', 'done', 'active']);
    emit({ topic: 'other-topic', kind: 'stage', name: 'retrieve', message: 'x' });

    replies[IPC_CHANNELS.debatesList] = {
      found: true,
      debates: [{ debateId: 'should-we-go-remote', question: 'Should we go remote?', status: 'open', rounds: 0, roundsRemaining: 10, created: '2026-04-08T12:00:00Z', updated: '2026-04-08T12:00:00Z', resumable: true }],
    };
    finish({ ok: true, debate: debate() });
    await settle();
    assert.deepEqual(stages(), ['done', 'done', 'done', 'done']);
    assert.equal($('debate-panels').hidden, false);
    assert.match(text('debate-pro'), /Remote work raises output/);
    assert.match(text('debate-con'), /Collaboration suffers/);
    assert.match(text('debate-assumptions'), /Wiki A assumes: Growth matters most\. Wiki B assumes: Risk matters most\./);
    assert.doesNotMatch(text('debate-assumptions'), /What is your horizon/, 'the questions are shown on their own');
    assert.equal(doc.querySelectorAll('#debate-latest-questions li').length, 3);
    assert.equal($('debate-answer-form').hidden, false);
    assert.equal(text('debate-answer-label'), 'Your answers (round 2 of 11)');
    assert.equal(($('debate-question') as HTMLTextAreaElement).value, '');
    assert.equal(doc.querySelectorAll('#debate-list .debate-item').length, 1);
    assert.equal(doc.querySelector('#debate-list .debate-item')?.getAttribute('aria-current'), 'true');
    // A citation opens the cited article of that side.
    const link = doc.querySelector('#debate-pro a.wiki-link')!;
    assert.equal(link.getAttribute('data-wiki-page'), 'alpha-concept.md');
    const opened: Array<[string, string]> = [];
    routeLinkClick({ target: link, preventDefault: () => {} }, { openPage: (side, page) => opened.push([side, page]), openExternal: () => {} });
    assert.deepEqual(opened, [['pro', 'alpha-concept.md']]);
  });

  it('answers a round, then a stop word ends the debate without a model call', async () => {
    const { screen, $, text, type, submit, called, finish, doc } = setup();
    screen.show(topic('remote-work'));
    await settle();
    type('debate-question', 'Should we go remote?');
    submit('debate-question-form');
    await settle();
    finish({ ok: true, debate: debate() });
    await settle();

    type('debate-answer', ' Five years. ');
    submit('debate-answer-form');
    await settle();
    assert.deepEqual(called(IPC_CHANNELS.debatesAnswer), [['remote-work', 'should-we-go-remote', 'Five years.']]);
    assert.equal(text('debate-result'), DEBATE_SCREEN_MESSAGES.answering);
    assert.equal(text('debate-stop'), 'Stop this round');
    assert.equal($<HTMLButtonElement>('debate-send').disabled, true);
    finish({
      ok: true,
      debate: debate({ nextRound: 3, roundsRemaining: 9, rounds: [{ round: 2, answer: 'Five years.', questions: '1. Deeper one?\n2. Deeper two?\n3. Deeper three?' }], latestQuestions: '1. Deeper one?\n2. Deeper two?\n3. Deeper three?' }),
    });
    await settle();
    assert.equal(text('debate-questions-title'), 'New questions based on your answers (round 2)');
    assert.match(text('debate-latest-questions'), /Deeper one\?/);
    assert.match(text('debate-rounds'), /Round 2\s*Your answers\s*Five years\./);
    assert.equal(($('debate-answer') as HTMLTextAreaElement).value, '');
    assert.equal(text('debate-answer-label'), 'Your answers (round 3 of 11)');
    assert.match(text('debate-meta'), /1 of 10 rounds answered · 9 left/);

    type('debate-answer', '  STOP ');
    submit('debate-answer-form');
    await settle();
    assert.equal(called(IPC_CHANNELS.debatesAnswer).length, 1, 'stop is not sent as an answer');
    assert.equal(called(IPC_CHANNELS.debatesStop).length, 0, 'nothing is running to stop');
    assert.equal($('debate-answer-form').hidden, true);
    assert.equal($('debate-stop').hidden, true);
    assert.equal(text('debate-result'), DEBATE_SCREEN_MESSAGES.ended);
    // The panels stay on screen.
    assert.match(text('debate-pro'), /Remote work raises output/);
    assert.ok(doc.querySelector('#debate-assumptions'));
  });

  it('Stop while a round runs asks main to stop it and keeps the typed answer', async () => {
    const { screen, $, text, type, submit, called, finish } = setup();
    screen.show(topic('remote-work'));
    await settle();
    type('debate-question', 'Q?');
    submit('debate-question-form');
    await settle();
    finish({ ok: true, debate: debate() });
    await settle();
    type('debate-answer', 'An answer worth keeping');
    submit('debate-answer-form');
    await settle();
    $('debate-stop').dispatchEvent(new (($('debate-stop').ownerDocument.defaultView as unknown as typeof globalThis).Event)('click'));
    await settle();
    assert.deepEqual(called(IPC_CHANNELS.debatesStop), [['remote-work']]);
    assert.equal(text('debate-result'), DEBATE_SCREEN_MESSAGES.stopping);
    assert.equal($<HTMLButtonElement>('debate-stop').disabled, true);
    finish({ ok: false, reason: 'cancelled', message: DEBATE_MESSAGES.cancelled });
    await settle();
    assert.equal(text('debate-result'), DEBATE_MESSAGES.cancelled);
    assert.equal(($('debate-answer') as HTMLTextAreaElement).value, 'An answer worth keeping');
    assert.equal($('debate-answer-form').hidden, false, 'the debate can take the round again');
  });

  it('a failed debate shows the plain message from main and no panels', async () => {
    const { screen, $, text, type, submit, finish } = setup();
    screen.show(topic('remote-work'));
    await settle();
    type('debate-question', 'Q?');
    submit('debate-question-form');
    await settle();
    finish({ ok: false, reason: 'invalid_key', message: DEBATE_MESSAGES.invalid_key });
    await settle();
    assert.equal(text('debate-result'), DEBATE_MESSAGES.invalid_key);
    assert.equal($('debate-view').hidden, true);
    assert.equal(($('debate-question') as HTMLTextAreaElement).value, 'Q?', 'the question is kept to try again');
  });

  it('checks typed text before sending it', async () => {
    const { screen, text, type, submit, called } = setup();
    screen.show(topic('remote-work'));
    await settle();
    type('debate-question', '   ');
    submit('debate-question-form');
    assert.equal(text('debate-result'), DEBATE_SCREEN_MESSAGES.emptyQuestion);
    type('debate-question', 'x'.repeat(4001));
    submit('debate-question-form');
    assert.equal(text('debate-result'), DEBATE_SCREEN_MESSAGES.questionTooLong);
    type('debate-question', 'bell\u0007');
    submit('debate-question-form');
    assert.equal(text('debate-result'), DEBATE_SCREEN_MESSAGES.controlCharacters);
    await settle();
    assert.equal(called(IPC_CHANNELS.debatesStart).length, 0);
  });

  it('lists past debates; reopening one resumes it from its last round', async () => {
    const { screen, $, text, replies, doc, called, type, submit } = setup();
    replies[IPC_CHANNELS.debatesList] = {
      found: true,
      debates: [
        { debateId: 'should-we-go-remote', question: 'Should we go remote?', status: 'open', rounds: 1, roundsRemaining: 9, created: '2026-04-08T12:00:00Z', updated: '2026-04-09T08:00:00Z', resumable: true },
        { debateId: 'finished', question: 'Finished?', status: 'complete', rounds: 10, roundsRemaining: 0, created: '2026-04-01T12:00:00Z', updated: '2026-04-02T08:00:00Z', resumable: true },
        { debateId: 'old-one', question: 'Old?', status: null, rounds: null, roundsRemaining: 0, created: null, updated: null, resumable: false },
      ],
    };
    const resumed = debate({ nextRound: 3, roundsRemaining: 9, rounds: [{ round: 2, answer: 'Five years.', questions: '1. Deeper one?' }], latestQuestions: '1. Deeper one?' });
    replies[IPC_CHANNELS.debatesGet] = (_topic: unknown, id: unknown) =>
      id === 'old-one'
        ? { found: true, debateId: 'old-one', resumable: false, debate: null, output: `# Question\n\nOld?\n\n*Generated: 2025-01-01*\n\n---\n\n## Wiki A Argues\n\nOld pro.\n\n---\n\n## Wiki B Argues\n\nOld con.\n\n---\n\n## Hidden Assumptions\n\n${ASSUMPTIONS}\n\n---\n\n## Sources\n\n- x\n` }
        : id === 'finished'
          ? { found: true, debateId: 'finished', resumable: true, debate: debate({ debateId: 'finished', status: 'complete', roundsRemaining: 0, nextRound: 12 }), output: '# Question' }
          : { found: true, debateId: 'should-we-go-remote', resumable: true, debate: resumed, output: '# Question\n\nShould we go remote?\n' };
    screen.show(topic('remote-work'));
    await settle();
    const items = [...doc.querySelectorAll('#debate-list .debate-item')];
    assert.deepEqual(items.map((b) => b.querySelector('.debate-item-question')!.textContent), ['Should we go remote?', 'Finished?', 'Old?']);
    assert.deepEqual(items.map((b) => b.querySelector('.debate-item-meta')!.textContent), [
      '1 round answered · 2026-04-09',
      'complete, 10 rounds · 2026-04-02',
      'older version, read only',
    ]);

    (items[0] as HTMLButtonElement).click();
    await settle();
    assert.deepEqual(called(IPC_CHANNELS.debatesGet), [['remote-work', 'should-we-go-remote']]);
    assert.equal($('debate-answer-form').hidden, false);
    assert.equal(text('debate-answer-label'), 'Your answers (round 3 of 11)');
    type('debate-answer', 'Tight budget.');
    submit('debate-answer-form');
    await settle();
    assert.deepEqual(called(IPC_CHANNELS.debatesAnswer), [['remote-work', 'should-we-go-remote', 'Tight budget.']]);
  });

  it('a finished debate and an older read-only one show all three parts and no answer box', async () => {
    const { screen, $, text, replies, doc } = setup();
    replies[IPC_CHANNELS.debatesList] = {
      found: true,
      debates: [
        { debateId: 'finished', question: 'Finished?', status: 'complete', rounds: 10, roundsRemaining: 0, created: '2026-04-01T12:00:00Z', updated: '2026-04-02T08:00:00Z', resumable: true },
        { debateId: 'old-one', question: 'Old?', status: null, rounds: null, roundsRemaining: 0, created: null, updated: null, resumable: false },
      ],
    };
    replies[IPC_CHANNELS.debatesGet] = (_topic: unknown, id: unknown) =>
      id === 'old-one'
        ? { found: true, debateId: 'old-one', resumable: false, debate: null, output: `# Question\n\nOld?\n\n*Generated: 2025-01-01*\n\n---\n\n## Wiki A Argues\n\nOld pro.\n\n---\n\n## Wiki B Argues\n\nOld con.\n\n---\n\n## Hidden Assumptions\n\n${ASSUMPTIONS}\n\n---\n\n## Sources\n\n- x\n` }
        : { found: true, debateId: 'finished', resumable: true, debate: debate({ debateId: 'finished', status: 'complete', roundsRemaining: 0, nextRound: 12 }), output: '# Question' };
    screen.show(topic('remote-work'));
    await settle();
    const items = [...doc.querySelectorAll('#debate-list .debate-item')] as HTMLButtonElement[];
    items[0]!.click();
    await settle();
    assert.equal($('debate-answer-form').hidden, true);
    assert.equal(text('debate-result'), DEBATE_SCREEN_MESSAGES.complete(10));

    items[1]!.click();
    await settle();
    assert.equal(text('debate-title'), 'Old?');
    assert.equal(text('debate-pro'), 'Old pro.');
    assert.equal(text('debate-con'), 'Old con.');
    assert.match(text('debate-assumptions'), /Wiki A assumes/);
    assert.equal(doc.querySelectorAll('#debate-latest-questions li').length, 3);
    assert.equal($('debate-answer-form').hidden, true);
    assert.equal(text('debate-result'), DEBATE_SCREEN_MESSAGES.legacy);
  });

  it('renders malicious debate text inert in every panel, the rounds, the history and output.md', async () => {
    const hostile = [
      '<script>window.__pwned = 1</script>',
      '<img src=x onerror="window.__pwned = 2">',
      '<iframe src="https://evil.example"></iframe>',
      '[click me](javascript:window.__pwned=3)',
      '[file](file:///C:/Windows/win.ini)',
      '[data](data:text/html;base64,PHNjcmlwdD4=)',
      '[settings](ms-settings:privacy)',
      '[share](\\\\evil.example\\share)',
      '![tracker](https://evil.example/pixel.png)',
      '<a href="https://evil.example" onclick="window.__pwned=4">raw</a>',
      '[[../../../etc/passwd]]',
      '<style>body{display:none}</style>',
      '<form action="https://evil.example"><input name=x></form>',
      '---\nhidden: frontmatter\n---',
    ].join('\n\n');
    const { dom, doc, screen, replies, $, text } = setup();
    replies[IPC_CHANNELS.debatesList] = {
      found: true,
      debates: [{ debateId: 'evil', question: '<img src=x onerror="window.__pwned=5">', status: 'open', rounds: 1, roundsRemaining: 9, created: '2026-04-08T12:00:00Z', updated: '2026-04-08T12:00:00Z', resumable: true }],
    };
    const evil = debate({
      debateId: 'evil',
      question: '<img src=x onerror="window.__pwned=6">',
      proArgument: `${hostile}\n\nSee [[alpha-concept]].`,
      conArgument: hostile,
      assumptions: `${hostile}\n\n## Before You Decide, Answer These\n${hostile}`,
      latestQuestions: hostile,
      rounds: [
        { round: 2, answer: '<script>window.__pwned=7</script>', questions: hostile },
        { round: 3, answer: '<b>bold?</b>', questions: hostile },
      ],
      nextRound: 4,
      roundsRemaining: 8,
    });
    replies[IPC_CHANNELS.debatesGet] = { found: true, debateId: 'evil', resumable: true, debate: evil, output: hostile };
    screen.show(topic('remote-work'));
    await settle();
    (doc.querySelector('#debate-list .debate-item') as HTMLButtonElement).click();
    await settle();
    $<HTMLDetailsElement>('debate-output').open = true;
    $('debate-output').dispatchEvent(new dom.window.Event('toggle'));
    await settle();

    const root = $('debates-tab-panel');
    // The screen's own two forms are the only forms; nothing from the debate text became an element that runs or loads.
    assert.equal(root.querySelectorAll('script, img, iframe, style, input, object, embed, form:not(#debate-question-form):not(#debate-answer-form)').length, 0);
    for (const element of root.querySelectorAll('*')) {
      for (const attribute of element.getAttributeNames()) {
        assert.equal(attribute.startsWith('on'), false, `${element.tagName} ${attribute}`);
        assert.notEqual(attribute, 'style');
        assert.notEqual(attribute, 'src');
      }
    }
    for (const anchor of root.querySelectorAll('a')) {
      const href = anchor.getAttribute('href');
      assert.ok(href === null || href === '#' || /^https?:\/\//.test(href), `unsafe href ${href}`);
      if (anchor.getAttribute('data-wiki-page') !== null) assert.equal(anchor.getAttribute('data-wiki-page'), 'alpha-concept.md');
    }
    assert.ok(root.querySelector('a.inert-link'), 'a custom-scheme link is kept as inert text');
    assert.match(text('debate-con'), /click me/, 'a javascript: link is shown as text only');
    assert.ok(root.querySelector('.wiki-link-missing'), '[[../../etc/passwd]] resolves to nothing');
    assert.ok(root.querySelector('#debate-pro a.wiki-link[data-wiki-page="alpha-concept.md"]'));
    // Raw HTML is shown as text, never parsed.
    assert.match(text('debate-con'), /<script>window\.__pwned = 1<\/script>/);
    assert.match(text('debate-con'), /hidden: frontmatter/, 'a leading --- block in model text stays visible');
    assert.equal(text('debate-title'), '<img src=x onerror="window.__pwned=6">');
    assert.match(text('debate-list'), /<img src=x onerror="window.__pwned=5">/);
    assert.match(text('debate-rounds'), /<script>window\.__pwned=7<\/script>/);
    assert.match(text('debate-rounds'), /<b>bold\?<\/b>/);
    assert.ok(text('debate-output-content').length > 0);
    assert.equal((dom.window as unknown as Record<string, unknown>)['__pwned'], undefined);
  });

  it('keeps each topic’s debate when another topic is opened meanwhile', async () => {
    const { screen, $, text, type, submit, finish, emit } = setup();
    screen.show(topic('remote-work'));
    await settle();
    type('debate-question', 'Q?');
    submit('debate-question-form');
    await settle();
    emit({ topic: 'remote-work', kind: 'stage', name: 'argue_pro', message: 'x' });
    screen.show(topic('ai-rules'));
    await settle();
    assert.equal($('debate-view').hidden, true);
    assert.equal($<HTMLButtonElement>('debate-ask').disabled, false, 'another topic can debate');
    assert.equal(screen.isRunning('remote-work'), true);
    finish({ ok: true, debate: debate() });
    await settle();
    assert.equal($('debate-view').hidden, true, 'the result does not land on the other topic');
    screen.show(topic('remote-work'));
    await settle();
    assert.equal($('debate-view').hidden, false);
    assert.match(text('debate-pro'), /Remote work raises output/);
  });
});

describe('debate output parsing', () => {
  it('splits the hidden assumptions from the three questions', () => {
    assert.deepEqual(splitAssumptions(ASSUMPTIONS), {
      assumptions: '### Wiki A assumes:\nGrowth matters most.\n\n### Wiki B assumes:\nRisk matters most.',
      questions: '1. What is your horizon?\n2. What is your budget?\n3. Who is affected?',
    });
    assert.deepEqual(splitAssumptions('No heading here.\n1. a?'), { assumptions: 'No heading here.\n1. a?', questions: null });
  });

  it('reads the three parts back out of an output.md', () => {
    const output = `# Question\r\n\r\nWhy?\r\n\r\n*Generated: 2026-04-08*\r\n\r\n---\r\n\r\n## Wiki A Argues\r\n\r\nPro text.\r\n\r\n---\r\n\r\n## Wiki B Argues\r\n\r\nCon text.\r\n\r\n---\r\n\r\n## Hidden Assumptions\r\n\r\n${ASSUMPTIONS}\r\n\r\n---\r\n\r\n## Sources\r\n\r\n- a\r\n\r\n---\r\n\r\n## Round 2\r\n\r\n### Your Answers\r\n\r\nyes\r\n`;
    const parts = parseDebateOutput(output);
    assert.equal(parts.question, 'Why?');
    assert.equal(parts.pro, 'Pro text.');
    assert.equal(parts.con, 'Con text.');
    assert.match(parts.assumptions!, /^### Wiki A assumes:/);
    assert.equal(parts.questions, '1. What is your horizon?\n2. What is your budget?\n3. Who is affected?');
    assert.deepEqual(parseDebateOutput('# Old debate\n'), { question: null, pro: null, con: null, assumptions: null, questions: null });
  });
});
