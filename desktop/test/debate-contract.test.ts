import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEBATE_FAILURES,
  DEBATE_MESSAGES,
  debateEventFromHelper,
  isStopWord,
  parseAnswer,
  parseDebateEntry,
  parseDebateGetResult,
  parseDebateId,
  parseDebateResult,
  parseDebateView,
  parseQuestion,
} from '../src/shared/debate-contract.ts';
import { IPC_CHANNELS, IPC_EVENT_CHANNELS, IpcValidationError, isAllowedChannel } from '../src/shared/ipc-contract.ts';

const SNAKE = {
  debate_id: 'q-2',
  topic: 'remote-work',
  question: 'Q?',
  status: 'open',
  created: '2026-04-08T12:00:00Z',
  updated: '2026-04-08T12:05:00Z',
  max_rounds: 10,
  rounds_remaining: 9,
  next_round: 3,
  pro_argument: 'p',
  con_argument: 'c',
  assumptions: 'a',
  latest_questions: 'l',
  rounds: [{ round: 2, answer: 'yes', questions: 'l' }],
  pro_articles: ['alpha'],
  con_articles: [],
};

describe('debate contract', () => {
  it('reads the helper debate shape into the renderer shape, and back again unchanged', () => {
    const view = parseDebateView(SNAKE);
    assert.deepEqual(view, {
      debateId: 'q-2', topic: 'remote-work', question: 'Q?', status: 'open', created: '2026-04-08T12:00:00Z',
      updated: '2026-04-08T12:05:00Z', maxRounds: 10, roundsRemaining: 9, nextRound: 3, proArgument: 'p',
      conArgument: 'c', assumptions: 'a', latestQuestions: 'l', rounds: [{ round: 2, answer: 'yes', questions: 'l' }],
      proArticles: ['alpha'], conArticles: [],
    });
    assert.deepEqual(parseDebateView({ ...view }), view);
    assert.ok(Object.isFrozen(view) && Object.isFrozen(view.rounds) && Object.isFrozen(view.rounds[0]));
  });

  it('refuses debates that do not match the contract', () => {
    const bad: Array<Record<string, unknown>> = [
      { status: 'won' },
      { debate_id: '../x' },
      { debate_id: 'a/b' },
      { topic: 'CON' },
      { created: 'yesterday' },
      { rounds_remaining: 11 },
      { max_rounds: -1 },
      { pro_argument: 42 },
      { pro_argument: 'x'.repeat(1024 * 1024 + 1) },
      { rounds: [{ round: 2, answer: 1, questions: '' }] },
      { rounds: 'many' },
      { pro_articles: ['a\u0000b'] },
    ];
    for (const override of bad) {
      assert.throws(() => parseDebateView({ ...SNAKE, ...override }), IpcValidationError, JSON.stringify(override));
    }
  });

  it('checks questions, answers and debate ids as the helper does', () => {
    assert.equal(parseQuestion('  Should we?\n'), 'Should we?');
    assert.equal(parseQuestion('é'.repeat(4000)), 'é'.repeat(4000));
    assert.throws(() => parseQuestion('é'.repeat(4001)), IpcValidationError);
    assert.throws(() => parseQuestion('\u3000\n'), IpcValidationError, 'Python whitespace counts as empty');
    assert.throws(() => parseQuestion('a\u0000b'), IpcValidationError);
    assert.equal(parseAnswer('Line one\nLine two\tend'), 'Line one\nLine two\tend');
    for (const word of ['stop', ' STOP ', 'Exit', 'exit\n']) {
      assert.equal(isStopWord(word), true);
      assert.throws(() => parseAnswer(word), IpcValidationError);
    }
    assert.equal(isStopWord('stop now'), false);
    for (const id of ['q', 'q-2', 'débat', 'x'.repeat(255)]) assert.equal(parseDebateId(id), id);
    for (const id of ['', '.', '..', '../q', 'a\\b', 'C:q', ' q', 'q ', 'a\nb', 'x'.repeat(256), 7, null]) {
      assert.throws(() => parseDebateId(id), IpcValidationError, String(id));
    }
  });

  it('reads list entries, including debates saved without state.json', () => {
    assert.deepEqual(
      parseDebateEntry({ debate_id: 'old', question: null, status: null, rounds: null, rounds_remaining: 0, created: null, updated: null, resumable: false }),
      { debateId: 'old', question: null, status: null, rounds: null, roundsRemaining: 0, created: null, updated: null, resumable: false },
    );
    assert.throws(() => parseDebateEntry({ debate_id: 'old', resumable: 'yes', rounds_remaining: 0 }), IpcValidationError);
  });

  it('a get result must agree with itself', () => {
    const view = parseDebateView(SNAKE);
    const ok = parseDebateGetResult({ found: true, debateId: 'q-2', resumable: true, debate: view, output: '# Question' });
    assert.ok(ok.found);
    assert.throws(() => parseDebateGetResult({ found: true, debateId: 'q-2', resumable: false, debate: view, output: '' }), IpcValidationError);
    assert.throws(() => parseDebateGetResult({ found: true, debateId: 'other', resumable: true, debate: view, output: '' }), IpcValidationError);
    assert.throws(() => parseDebateGetResult({ found: false, reason: 'gone' }), IpcValidationError);
    const missing = parseDebateGetResult({ found: false, reason: 'damaged', message: 'Damaged.\u0000\nText' });
    assert.deepEqual(missing, { found: false, reason: 'damaged', message: 'Damaged. Text' });
  });

  it('every failure has a message, and a result message is kept to one bounded line', () => {
    for (const reason of DEBATE_FAILURES) assert.ok(DEBATE_MESSAGES[reason].length > 10, reason);
    const result = parseDebateResult({ ok: false, reason: 'busy', message: `a\n${'b'.repeat(2000)}` });
    assert.ok(!result.ok && !result.message.includes('\n') && result.message.length <= 500);
    assert.throws(() => parseDebateResult({ ok: false, reason: 'boom', message: 'x' }), IpcValidationError);
  });

  it('forwards only stage and progress events from the helper', () => {
    assert.deepEqual(debateEventFromHelper('t', 'stage', { name: 'argue_con', message: '[Call 2/3] Con side arguing...', side: null }), {
      topic: 't', kind: 'stage', name: 'argue_con', message: '[Call 2/3] Con side arguing...', current: null, total: null,
    });
    assert.deepEqual(debateEventFromHelper('t', 'progress', { name: 'debate', current: 2, total: 3, side: null }), {
      topic: 't', kind: 'progress', name: 'debate', message: null, current: 2, total: 3,
    });
    assert.equal(debateEventFromHelper('t', 'log', { message: 'Debate saved to: /home/owner/topics/t/debates/q/output.md' }), null);
    assert.equal(debateEventFromHelper('t', 'warning', { message: 'stale lock', side: null }), null);
    assert.equal(debateEventFromHelper('t', 'stage', { name: '<img src=x>', message: 'm' }), null);
    assert.equal(debateEventFromHelper('t', 'progress', { name: 'debate', current: -1, total: 3 }), null);
  });

  it('the debate event channel is not an invoke channel, and the invoke channels are allowed', () => {
    assert.equal(isAllowedChannel(IPC_EVENT_CHANNELS.debateEvent), false);
    for (const channel of [IPC_CHANNELS.debatesList, IPC_CHANNELS.debatesGet, IPC_CHANNELS.debatesStart, IPC_CHANNELS.debatesAnswer, IPC_CHANNELS.debatesStop]) {
      assert.equal(isAllowedChannel(channel), true, channel);
    }
  });
});
