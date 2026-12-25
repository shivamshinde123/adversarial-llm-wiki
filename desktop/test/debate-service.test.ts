/**
 * DebateService with a scripted helper: history (list and get), the debate
 * and round jobs' events, Stop, the pre-checks and the error mapping. The
 * real helper runs in `debate-integration.test.ts`.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEBATE_GET_MESSAGES,
  DEBATE_MESSAGES,
  type DebateEvent,
  type DebateFailure,
} from '../src/shared/debate-contract.ts';
import type { JobHelperClient } from '../src/main/compile-service.ts';
import { DebateService, debateFailure } from '../src/main/debate-service.ts';
import { HelperError, type CancelOutcome, type HelperEventHandler } from '../src/main/helper-process.ts';

/** A debate as the helper sends it (snake_case). */
function helperDebate(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    debate_id: 'should-we-go-remote',
    topic: 'remote-work',
    question: 'Should we go remote?',
    status: 'open',
    created: '2026-04-08T12:00:00Z',
    updated: '2026-04-08T12:00:00Z',
    max_rounds: 10,
    rounds_remaining: 10,
    next_round: 2,
    pro_argument: 'Pro argues from [[alpha-concept]].',
    con_argument: 'Con argues from [[alpha-concept]].',
    assumptions: '### Wiki A assumes:\nGrowth.\n\n1. One?\n2. Two?\n3. Three?',
    latest_questions: '### Wiki A assumes:\nGrowth.\n\n1. One?\n2. Two?\n3. Three?',
    rounds: [],
    pro_articles: ['alpha-concept'],
    con_articles: ['alpha-concept'],
    ...overrides,
  };
}

interface Script {
  readonly request?: (method: string, params: Record<string, unknown>) => unknown;
  readonly job?: (emit: HelperEventHandler, params: Record<string, unknown>, cancelled: () => boolean) => Promise<unknown>;
}

function scriptedHelper(script: Script) {
  const requests: Array<[string, Record<string, unknown>]> = [];
  const cancels: string[] = [];
  let cancelled = false;
  let next = 0;
  const helper: JobHelperClient = {
    state: 'ready',
    request: async (method, params = {}) => {
      requests.push([method, params]);
      return script.request ? script.request(method, params) : {};
    },
    startJob: async (method, params, onEvent = () => {}) => {
      requests.push([method, params]);
      next += 1;
      const result = (script.job ?? (async () => ({ debate: helperDebate() })))(onEvent, params, () => cancelled);
      return { id: `d${next}`, result };
    },
    cancel: async (id): Promise<CancelOutcome> => {
      cancels.push(id);
      cancelled = true;
      return 'stopped';
    },
  };
  return { helper, requests, cancels };
}

function service(helper: JobHelperClient | null, options: { online?: boolean; key?: boolean } = {}) {
  const events: DebateEvent[] = [];
  const logs: string[] = [];
  const svc = new DebateService({
    helper: () => helper,
    keyConfigured: async () => options.key ?? true,
    isOnline: () => options.online ?? true,
    sendEvent: (event) => events.push(event),
    log: (line) => logs.push(line),
  });
  return { svc, events, logs };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

describe('debate jobs', () => {
  it('start runs debate.start, forwards stage and progress events only, and returns the debate', async () => {
    const { helper, requests } = scriptedHelper({
      job: async (emit) => {
        emit('stage', { name: 'retrieve', message: 'Identifying relevant articles...', side: null });
        emit('stage', { name: 'argue_pro', message: '[Call 1/3] Pro side arguing...', side: null });
        emit('progress', { name: 'debate', current: 1, total: 3, side: null });
        emit('log', { message: 'Debate saved to: C:\\Users\\owner\\topics\\remote-work\\debates\\x\\output.md' });
        emit('warning', { message: 'stale lock C:\\Users\\owner\\x taken over', side: null });
        emit('stage', { name: '<script>', message: 'x', side: null });
        return { debate: helperDebate() };
      },
    });
    const { svc, events } = service(helper);
    const result = await svc.start('remote-work', 'Should we go remote?');
    assert.equal(result.ok, true);
    assert.equal(result.ok && result.debate.debateId, 'should-we-go-remote');
    assert.equal(result.ok && result.debate.proArgument, 'Pro argues from [[alpha-concept]].');
    assert.deepEqual(requests, [['debate.start', { topic: 'remote-work', question: 'Should we go remote?' }]]);
    assert.deepEqual(
      events.map((e) => [e.kind, e.name]),
      [['stage', 'retrieve'], ['stage', 'argue_pro'], ['progress', 'debate']],
    );
    assert.equal(JSON.stringify(events).includes('Users'), false, 'no path reaches the window');
    assert.deepEqual(svc.running, []);
  });

  it('answer runs debate.answer with the debate id', async () => {
    const { helper, requests } = scriptedHelper({
      job: async (emit) => {
        emit('stage', { name: 'followup', message: '[Round 2] Generating follow-up questions...', side: null });
        return { debate: helperDebate({ next_round: 3, rounds_remaining: 9, rounds: [{ round: 2, answer: 'Yes.', questions: '1. a?' }], latest_questions: '1. a?' }) };
      },
    });
    const { svc, events } = service(helper);
    const result = await svc.answer('remote-work', 'should-we-go-remote', 'Yes.');
    assert.ok(result.ok);
    assert.deepEqual(result.debate.rounds, [{ round: 2, answer: 'Yes.', questions: '1. a?' }]);
    assert.equal(result.debate.nextRound, 3);
    assert.deepEqual(requests, [['debate.answer', { topic: 'remote-work', debate_id: 'should-we-go-remote', answer: 'Yes.' }]]);
    assert.deepEqual(events.map((e) => e.name), ['followup']);
  });

  it('stop cancels the running job and reports a cancelled step', async () => {
    let release: () => void = () => {};
    const { helper, cancels } = scriptedHelper({
      job: async (_emit, _params, cancelled) => {
        await new Promise<void>((resolve) => (release = resolve));
        if (cancelled()) throw new HelperError('cancelled', 'Job cancelled.');
        return { debate: helperDebate() };
      },
    });
    const { svc } = service(helper);
    const running = svc.start('remote-work', 'Q?');
    await tick();
    assert.deepEqual(svc.running, ['remote-work']);
    assert.deepEqual(await svc.stop('Remote-Work'), { stopping: true });
    await tick();
    release();
    const result = await running;
    assert.deepEqual(result, { ok: false, reason: 'cancelled', message: DEBATE_MESSAGES.cancelled });
    assert.deepEqual(cancels, ['d1']);
    assert.deepEqual(await svc.stop('remote-work'), { stopping: false }, 'nothing left to stop');
  });

  it('a second step on the same topic is refused at once, ignoring case', async () => {
    let release: () => void = () => {};
    const { helper, requests } = scriptedHelper({
      job: async () => {
        await new Promise<void>((resolve) => (release = resolve));
        return { debate: helperDebate() };
      },
    });
    const { svc } = service(helper);
    const first = svc.start('remote-work', 'Q?');
    await tick();
    const second = await svc.answer('REMOTE-WORK', 'should-we-go-remote', 'yes');
    assert.deepEqual(second, { ok: false, reason: 'busy', message: DEBATE_MESSAGES.busy });
    release();
    assert.equal((await first).ok, true);
    assert.equal(requests.length, 1);
  });

  it('offline, no key and no helper are refused before the helper is asked', async () => {
    const { helper, requests } = scriptedHelper({});
    const offline = await service(helper, { online: false }).svc.start('t', 'q');
    assert.deepEqual(offline, { ok: false, reason: 'offline', message: DEBATE_MESSAGES.offline });
    const noKey = await service(helper, { key: false }).svc.answer('t', 'd', 'a');
    assert.deepEqual(noKey, { ok: false, reason: 'missing_key', message: DEBATE_MESSAGES.missing_key });
    const noHelper = await service(null).svc.start('t', 'q');
    assert.deepEqual(noHelper, { ok: false, reason: 'helper_unavailable', message: DEBATE_MESSAGES.helper_unavailable });
    assert.deepEqual(requests, []);
  });

  it('maps every helper error code to a plain message that never echoes the helper', async () => {
    const cases: Array<[string, DebateFailure, Record<string, unknown>?]> = [
      ['missing_api_key', 'missing_key'],
      ['invalid_api_key', 'invalid_key'],
      ['rate_limited', 'rate_limited', { retry_after: 7 }],
      ['network_error', 'network'],
      ['llm_error', 'model_error'],
      ['wiki_not_compiled', 'not_compiled'],
      ['topic_busy', 'busy'],
      ['cancelled', 'cancelled'],
      ['debate_state', 'debate_state'],
      ['topic_not_found', 'not_found'],
      ['debate_not_found', 'debate_not_found'],
      ['helper_exited', 'helper_restarted'],
      ['helper_stopped', 'helper_unavailable'],
      ['shutting_down', 'helper_unavailable'],
      ['internal', 'error'],
      ['io_error', 'error'],
    ];
    for (const [code, reason, data] of cases) {
      const { helper } = scriptedHelper({
        job: async () => {
          throw new HelperError(code, `upstream text with C:\\Users\\owner and sk-ant-api03-SECRET (${code})`, data);
        },
      });
      const result = await service(helper).svc.start('remote-work', 'Q?');
      assert.equal(result.ok, false);
      if (result.ok) continue;
      assert.equal(result.reason, reason, code);
      assert.ok(result.message.startsWith(DEBATE_MESSAGES[reason]), code);
      assert.equal(result.message.includes('Users'), false);
      assert.equal(result.message.includes('sk-ant'), false);
      if (code === 'rate_limited') assert.match(result.message, /wait about 7 seconds/);
    }
    assert.equal(debateFailure(new Error('plain')), 'error');
  });

  it('a malformed debate reply is an error, not a crash', async () => {
    for (const reply of [null, {}, { debate: helperDebate({ status: 'won' }) }, { debate: helperDebate({ debate_id: '../x' }) }]) {
      const { helper } = scriptedHelper({ job: async () => reply });
      const { svc, logs } = service(helper);
      const result = await svc.start('remote-work', 'Q?');
      assert.deepEqual(result, { ok: false, reason: 'error', message: DEBATE_MESSAGES.error });
      assert.ok(logs.some((line) => line.includes('MalformedDebateReply')));
    }
  });

  it('a throwing event sink does not stop the debate', async () => {
    const { helper } = scriptedHelper({
      job: async (emit) => {
        emit('stage', { name: 'retrieve', message: 'm', side: null });
        return { debate: helperDebate() };
      },
    });
    const svc = new DebateService({
      helper: () => helper,
      keyConfigured: async () => true,
      isOnline: () => true,
      sendEvent: () => {
        throw new Error('window closed');
      },
    });
    assert.equal((await svc.start('remote-work', 'Q?')).ok, true);
  });
});

describe('debate history', () => {
  it('lists debates newest first, legacy ones last, and leaves out entries it cannot show', async () => {
    const { helper, requests } = scriptedHelper({
      request: () => ({
        topic: 'remote-work',
        debates: [
          { debate_id: 'a-old', question: 'Old?', status: 'open', rounds: 1, rounds_remaining: 9, created: '2026-01-01T00:00:00Z', updated: '2026-01-02T00:00:00Z', resumable: true },
          { debate_id: 'legacy', question: 'Legacy?', status: null, rounds: null, rounds_remaining: 0, created: null, updated: null, resumable: false },
          { debate_id: 'b-new', question: 'New?', status: 'complete', rounds: 10, rounds_remaining: 0, created: '2026-03-01T00:00:00Z', updated: '2026-03-05T00:00:00Z', resumable: true },
          { debate_id: '../escape', question: 'x', status: null, rounds: null, rounds_remaining: 0, created: null, updated: null, resumable: false },
        ],
      }),
    });
    const result = await service(helper).svc.list('remote-work');
    assert.ok(result.found);
    assert.deepEqual(result.debates.map((d) => d.debateId), ['b-new', 'a-old', 'legacy']);
    assert.deepEqual(result.debates[2], {
      debateId: 'legacy', question: 'Legacy?', status: null, rounds: null, roundsRemaining: 0, created: null, updated: null, resumable: false,
    });
    assert.deepEqual(requests, [['debate.list', { topic: 'remote-work' }]]);
  });

  it('list of a missing topic is not found', async () => {
    const { helper } = scriptedHelper({
      request: () => {
        throw new HelperError('topic_not_found', 'Topic not found: C:\\Users\\owner');
      },
    });
    assert.deepEqual(await service(helper).svc.list('gone'), { found: false });
  });

  it('get returns the saved debate and its output.md; a legacy debate has no state', async () => {
    const replies: Record<string, unknown> = {
      'should-we-go-remote': { topic: 'remote-work', debate_id: 'should-we-go-remote', resumable: true, debate: helperDebate(), output: '# Question\n' },
      legacy: { topic: 'remote-work', debate_id: 'legacy', resumable: false, debate: null, output: '# Question\n\nOld?\n' },
    };
    const { helper, requests } = scriptedHelper({ request: (_method, params) => replies[params['debate_id'] as string] });
    const { svc } = service(helper);
    const saved = await svc.get('remote-work', 'should-we-go-remote');
    assert.ok(saved.found && saved.debate !== null);
    assert.equal(saved.debate.question, 'Should we go remote?');
    assert.equal(saved.output, '# Question\n');
    const legacy = await svc.get('remote-work', 'legacy');
    assert.deepEqual(legacy, { found: true, debateId: 'legacy', resumable: false, debate: null, output: '# Question\n\nOld?\n' });
    assert.deepEqual(requests.map(([method, params]) => [method, params['debate_id']]), [['debate.get', 'should-we-go-remote'], ['debate.get', 'legacy']]);
  });

  it('get maps missing and damaged debates to plain messages', async () => {
    const codes: Array<[string, 'topic_not_found' | 'debate_not_found' | 'damaged']> = [
      ['topic_not_found', 'topic_not_found'],
      ['debate_not_found', 'debate_not_found'],
      ['debate_state', 'damaged'],
    ];
    for (const [code, reason] of codes) {
      const { helper } = scriptedHelper({
        request: () => {
          throw new HelperError(code, 'detail with C:\\Users\\owner');
        },
      });
      assert.deepEqual(await service(helper).svc.get('remote-work', 'x'), { found: false, reason, message: DEBATE_GET_MESSAGES[reason] });
    }
    // A state the contract cannot show counts as damaged too.
    const { helper } = scriptedHelper({
      request: () => ({ debate_id: 'x', resumable: true, debate: helperDebate({ debate_id: 'x', rounds: 'many' }), output: '' }),
    });
    assert.deepEqual(await service(helper).svc.get('remote-work', 'x'), { found: false, reason: 'damaged', message: DEBATE_GET_MESSAGES.damaged });
  });

  it('get with no helper throws, which the IPC guard turns into its generic error', async () => {
    await assert.rejects(service(null).svc.get('remote-work', 'x'), HelperError);
    await assert.rejects(service(null).svc.list('remote-work'), HelperError);
  });
});
