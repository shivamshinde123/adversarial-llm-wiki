/**
 * The Debates tab's whole main-process path against the real Python helper:
 * window.wiki -> IPC handlers -> DebateService -> helper over its pipes,
 * with the repository's fakes (`tests/sidecar_fakes.py`: canned model
 * output, scripted OpenRouter errors, an optional delay per model call).
 * Nothing leaves the machine and no key is real.
 *
 * Covers start, clarifying rounds, Stop (nothing is written for the step
 * that was running), history, resume after a restart (a new helper
 * process), the 10-round limit, re-asking a question (the earlier debate is
 * kept), the error mapping, and that `output.md` written through the app is
 * byte for byte what the CLI writes for the same canned responses.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEBATE_MESSAGES, type DebateEvent, type DebateFailure, type DebateResult, type DebateView } from '../src/shared/debate-contract.ts';
import type { IpcChannel } from '../src/shared/ipc-contract.ts';
import { createRendererApi, type WikiApi } from '../src/shared/renderer-api.ts';
import { CompileService } from '../src/main/compile-service.ts';
import { DebateService } from '../src/main/debate-service.ts';
import { helperEnvironment, HelperProcess } from '../src/main/helper-process.ts';
import { createIpcHandlers, type InvokeEventLike, type SettingsHandlers } from '../src/main/ipc.ts';
import { TopicsService } from '../src/main/topics-service.ts';
import { findTestPython } from './fixtures/python.ts';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const FAKES = path.join(REPO, 'tests', 'sidecar_fakes.py');
const KEY = 'sk-or-v1-FAKEKEYFORDEBATETESTS_0123456789abcdefghij';
const python = findTestPython();

const TOPIC = 'remote-work';
const QUESTION = 'Should our team go fully remote?';
const SLUG = 'should-our-team-go-fully-remote';
const ANSWERS = ['Our horizon is five years.', 'Budget is tight; people in three time zones.'];

interface Harness {
  readonly api: WikiApi;
  readonly helper: HelperProcess;
  readonly events: DebateEvent[];
  readonly failures: unknown[];
  readonly stop: () => Promise<void>;
}

/** Starts a helper with the fakes; `fake` sets FAKE_LLM_MODE and FAKE_LLM_DELAY. */
async function harness(
  topicsDir: string,
  workDir: string,
  options: { fake?: Record<string, string>; key?: boolean; online?: boolean } = {},
): Promise<Harness> {
  const env = { ...helperEnvironment(process.env, process.platform), ...options.fake };
  const helper = new HelperProcess({
    launch: { command: python!, args: ['-I', FAKES], env, cwd: workDir },
    // The key reaches the helper only in configure, as SettingsService sends it.
    configure: () => ({ topics_dir: topicsDir, ...(options.key === false ? {} : { api_key: KEY }) }),
    cancelGraceMs: 10_000,
  });
  helper.start();
  await helper.ready();
  const events: DebateEvent[] = [];
  const failures: unknown[] = [];
  const handlers = createIpcHandlers({
    getAppInfo: () => {
      throw new Error('unused');
    },
    openExternal: async () => false,
    openLogs: async () => false,
    settings: {} as SettingsHandlers,
    topics: new TopicsService({ helper: () => helper }),
    compile: new CompileService({
      helper: () => helper,
      keyConfigured: async () => true,
      isOnline: () => true,
      sendEvent: () => {},
      chooseFiles: async () => null,
    }),
    debates: new DebateService({
      helper: () => helper,
      // The app's own check passes; the helper's missing_api_key is tested by leaving the key out of configure.
      keyConfigured: async () => true,
      isOnline: () => options.online ?? true,
      sendEvent: (event) => events.push(event),
    }),
    trustedWebContentsIds: new Set([1]),
    onFailed: (_channel, error) => failures.push(error),
  });
  const frame = { url: 'app://wiki/index.html', origin: 'app://wiki' };
  const event: InvokeEventLike = { sender: { id: 1, mainFrame: frame }, senderFrame: frame };
  const api = createRendererApi((channel: IpcChannel, ...rest: unknown[]) => handlers.get(channel)!(event, ...rest));
  return { api, helper, events, failures, stop: () => helper.stop() };
}

function ok(result: DebateResult): DebateView {
  assert.equal(result.ok, true, result.ok ? '' : `${result.reason}: ${result.message}`);
  if (!result.ok) throw new Error('unreachable');
  return result.debate;
}

function assertFailure(result: DebateResult, reason: DebateFailure): void {
  assert.equal(result.ok, false, `expected ${reason}`);
  if (result.ok) return;
  assert.equal(result.reason, reason);
  assert.ok(result.message.startsWith(DEBATE_MESSAGES[reason]), result.message);
  for (const leak of [KEY, 'sk-or-v1', 'Traceback', 'Error code', os.tmpdir()]) {
    assert.equal(result.message.includes(leak), false, `${reason} message leaks ${leak}`);
  }
}

/** The three parts of a debate are all there, never fewer. */
function assertThreeParts(debate: DebateView): void {
  assert.match(debate.proArgument, /Pro argues/);
  assert.match(debate.conArgument, /Con argues/);
  assert.match(debate.assumptions, /### Wiki A assumes:[\s\S]*### Wiki B assumes:/);
  assert.match(debate.latestQuestions, /1\.[\s\S]*2\.[\s\S]*3\./);
}

function debateFiles(topicsDir: string, id: string): { output: Buffer; state: Buffer } {
  const dir = path.join(topicsDir, TOPIC, 'debates', id);
  return { output: readFileSync(path.join(dir, 'output.md')), state: readFileSync(path.join(dir, 'state.json')) };
}

/** Runs `adversarial-wiki debate` with the same fakes, answering on stdin. */
function cliDebate(workDir: string, topicsDir: string, answers: readonly string[]): void {
  const code = [
    'import sys',
    `sys.path.insert(0, ${JSON.stringify(path.join(REPO, 'tests'))})`,
    'import sidecar_fakes',
    'sidecar_fakes.install()',
    'from adversarial_wiki.cli import cli',
    "cli(prog_name='adversarial-wiki')",
  ].join('\n');
  const result = spawnSync(
    python!,
    ['-I', '-X', 'utf8', '-c', code, 'debate', '--topic', TOPIC, '--question', QUESTION, '--topics-dir', topicsDir],
    {
      cwd: workDir,
      env: { ...helperEnvironment(process.env, process.platform), OPENROUTER_API_KEY: KEY },
      input: [...answers, 'stop', ''].join('\n'),
      encoding: 'utf8',
      timeout: 120_000,
    },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
}

async function waitFor(condition: () => boolean, timeoutMs = 60_000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('debate screen against the real helper (fakes)', { skip: python === null ? 'no Python with adversarial_wiki found' : false, timeout: 600_000 }, () => {
  let workDir = '';
  let topicsDir = '';
  before(async () => {
    workDir = mkdtempSync(path.join(os.tmpdir(), 'debate-integration-'));
    topicsDir = path.join(workDir, 'topics');
    // A compiled manual topic, made through the app's own compile path.
    const h = await harness(topicsDir, workDir);
    try {
      assert.equal((await h.api.topics.create(TOPIC, 'manual')).created, true);
      await h.helper.request('sources.add', { topic: TOPIC, side: 'pro', filename: 'pro-notes.md', content: 'Remote work raises productivity.' });
      await h.helper.request('sources.add', { topic: TOPIC, side: 'con', filename: 'con-notes.md', content: 'Remote work erodes collaboration.' });
      assert.deepEqual(await h.api.compile.start(TOPIC, { mode: 'manual', proStance: null, conStance: null }), {
        ok: true,
        sides: { pro: 'compiled', con: 'compiled' },
      });
    } finally {
      await h.stop();
    }
  });
  after(() => {
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  });

  it('start: staged progress, then all three parts and three questions', async () => {
    const h = await harness(topicsDir, workDir);
    try {
      assert.deepEqual(await h.api.debates.list(TOPIC), { found: true, debates: [] });
      const debate = ok(await h.api.debates.start(TOPIC, QUESTION));
      assertThreeParts(debate);
      assert.equal(debate.debateId, SLUG);
      assert.equal(debate.question, QUESTION);
      assert.deepEqual([debate.status, debate.maxRounds, debate.roundsRemaining, debate.nextRound], ['open', 10, 10, 2]);
      assert.deepEqual(debate.proArticles, ['alpha-concept']);
      const stages = h.events.filter((e) => e.kind === 'stage').map((e) => e.name);
      assert.deepEqual(stages, ['retrieve', 'retrieved', 'argue_pro', 'argue_con', 'assumptions']);
      assert.deepEqual(h.events.filter((e) => e.kind === 'progress').map((e) => [e.current, e.total]), [[1, 3], [2, 3], [3, 3]]);
      const sent = JSON.stringify(h.events);
      assert.equal(sent.includes(KEY), false);
      assert.equal(sent.includes(topicsDir), false, 'no path reaches the window');
      assert.ok(existsSync(path.join(topicsDir, TOPIC, 'debates', SLUG, 'state.json')));
      assert.deepEqual(h.failures, []);
    } finally {
      await h.stop();
    }
  });

  it('a round appends to output.md and updates the questions', async () => {
    const h = await harness(topicsDir, workDir);
    try {
      const debate = ok(await h.api.debates.answer(TOPIC, SLUG, ANSWERS[0]!));
      assert.deepEqual(debate.rounds.map((r) => [r.round, r.answer]), [[2, ANSWERS[0]]]);
      assert.deepEqual([debate.nextRound, debate.roundsRemaining], [3, 9]);
      assert.match(debate.latestQuestions, /Deeper one\?/);
      assert.deepEqual(h.events.map((e) => e.name), ['followup']);
      const text = debateFiles(topicsDir, SLUG).output.toString('utf8');
      assert.match(text, /## Round 2\r?\n\r?\n### Your Answers\r?\n\r?\nOur horizon is five years\./);
    } finally {
      await h.stop();
    }
  });

  it('resume after a restart continues from the last round, and history lists it', async () => {
    // A new helper process stands for the app being closed and opened again.
    const h = await harness(topicsDir, workDir);
    try {
      const listed = await h.api.debates.list(TOPIC);
      assert.ok(listed.found);
      assert.deepEqual(
        listed.debates.map((d) => [d.debateId, d.question, d.status, d.rounds, d.roundsRemaining, d.resumable]),
        [[SLUG, QUESTION, 'open', 1, 9, true]],
      );
      const saved = await h.api.debates.get(TOPIC, SLUG);
      assert.ok(saved.found && saved.debate !== null);
      assert.equal(saved.debate.nextRound, 3);
      assert.match(saved.output, /^# Question\r?\n\r?\nShould our team go fully remote\?\r?\n/);
      assertThreeParts(saved.debate);

      const resumed = ok(await h.api.debates.answer(TOPIC, SLUG, ANSWERS[1]!));
      assert.deepEqual(resumed.rounds.map((r) => r.round), [2, 3]);
      assert.equal(resumed.nextRound, 4);
      const text = debateFiles(topicsDir, SLUG).output.toString('utf8');
      assert.ok(text.indexOf('## Round 2') < text.indexOf('## Round 3'));
    } finally {
      await h.stop();
    }
  });

  it('output.md written through the app is byte for byte what the CLI writes', () => {
    const cliTopics = path.join(workDir, 'cli-topics');
    mkdirSync(path.join(cliTopics, TOPIC), { recursive: true });
    cpSync(path.join(topicsDir, TOPIC, 'wiki'), path.join(cliTopics, TOPIC, 'wiki'), { recursive: true });
    cliDebate(workDir, cliTopics, ANSWERS);
    const cli = readFileSync(path.join(cliTopics, TOPIC, 'debates', SLUG, 'output.md'));
    const app = debateFiles(topicsDir, SLUG).output;
    // Only the "Generated" date may differ, if the runs straddle midnight.
    // On Windows both sides write CRLF line endings, so allow a \r before the end of the line.
    const undated = (bytes: Buffer) => Buffer.from(bytes.toString('utf8').replace(/^\*Generated: \d{4}-\d{2}-\d{2}\*(?=\r?$)/m, '*Generated: <date>*'), 'utf8');
    assert.equal(undated(app).toString('utf8'), undated(cli).toString('utf8'));
    assert.ok(undated(app).equals(undated(cli)), 'same bytes, line endings included');
    assert.match(app.toString('utf8'), /^\*Generated: \d{4}-\d{2}-\d{2}\*(?=\r?$)/m);
    // The CLI's state.json can be resumed by the app, and the other way round.
    const cliState = JSON.parse(readFileSync(path.join(cliTopics, TOPIC, 'debates', SLUG, 'state.json'), 'utf8')) as Record<string, unknown>;
    const appState = JSON.parse(debateFiles(topicsDir, SLUG).state.toString('utf8')) as Record<string, unknown>;
    const stable = (state: Record<string, unknown>) => ({ ...state, created: null, updated: null });
    assert.deepEqual(stable(appState), stable(cliState));
  });

  it('Stop during a round writes nothing; Stop during a new debate leaves no folder', async () => {
    const before = debateFiles(topicsDir, SLUG);
    const h = await harness(topicsDir, workDir, { fake: { FAKE_LLM_DELAY: '1' } });
    try {
      const round = h.api.debates.answer(TOPIC, SLUG, 'An answer that is never saved.');
      await waitFor(() => h.events.some((e) => e.name === 'followup'));
      assert.deepEqual(await h.api.debates.stop(TOPIC), { stopping: true });
      assertFailure(await round, 'cancelled');
      const after = debateFiles(topicsDir, SLUG);
      assert.ok(after.output.equals(before.output), 'output.md unchanged');
      assert.ok(after.state.equals(before.state), 'state.json unchanged');
      assert.deepEqual(await h.api.debates.stop(TOPIC), { stopping: false });

      const folders = readdirSync(path.join(topicsDir, TOPIC, 'debates')).sort();
      const start = h.api.debates.start(TOPIC, 'A question that is stopped');
      await waitFor(() => h.events.some((e) => e.name === 'argue_pro'));
      await h.api.debates.stop(TOPIC);
      assertFailure(await start, 'cancelled');
      assert.deepEqual(readdirSync(path.join(topicsDir, TOPIC, 'debates')).sort(), folders);
      assert.deepEqual(h.failures, []);
    } finally {
      await h.stop();
    }
    // The stopped debate is still resumable from where it was.
    const h2 = await harness(topicsDir, workDir);
    try {
      const saved = await h2.api.debates.get(TOPIC, SLUG);
      assert.equal(saved.found && saved.debate?.nextRound, 4);
    } finally {
      await h2.stop();
    }
  });

  it('re-asking a question starts a new debate and keeps the earlier one', async () => {
    const before = debateFiles(topicsDir, SLUG);
    const h = await harness(topicsDir, workDir);
    try {
      const again = ok(await h.api.debates.start(TOPIC, QUESTION));
      assert.equal(again.debateId, `${SLUG}-2`);
      assert.deepEqual(again.rounds, []);
      assertThreeParts(again);
      const after = debateFiles(topicsDir, SLUG);
      assert.ok(after.output.equals(before.output) && after.state.equals(before.state));
      const listed = await h.api.debates.list(TOPIC);
      assert.ok(listed.found);
      assert.deepEqual(new Set(listed.debates.map((d) => d.debateId)), new Set([SLUG, `${SLUG}-2`]));
    } finally {
      await h.stop();
    }
  });

  it('stops at the 10-round limit, as the CLI does', async () => {
    const h = await harness(topicsDir, workDir);
    try {
      let debate = ok(await h.api.debates.start(TOPIC, 'How many rounds can we take?'));
      for (let i = 0; i < 10; i += 1) debate = ok(await h.api.debates.answer(TOPIC, debate.debateId, `Answer ${i + 1}`));
      assert.deepEqual([debate.status, debate.roundsRemaining, debate.nextRound, debate.rounds.length], ['complete', 0, 12, 10]);
      assertFailure(await h.api.debates.answer(TOPIC, debate.debateId, 'One more'), 'debate_state');
      const text = readFileSync(path.join(topicsDir, TOPIC, 'debates', debate.debateId, 'output.md'), 'utf8');
      assert.ok(text.includes('## Round 11') && !text.includes('## Round 12'));
    } finally {
      await h.stop();
    }
  });

  it('a debate saved without state.json is listed and shown but not resumable', async () => {
    const legacy = path.join(topicsDir, TOPIC, 'debates', 'old-cli-debate');
    mkdirSync(legacy);
    cpSync(path.join(topicsDir, TOPIC, 'debates', SLUG, 'output.md'), path.join(legacy, 'output.md'));
    const h = await harness(topicsDir, workDir);
    try {
      const listed = await h.api.debates.list(TOPIC);
      const entry = listed.found ? listed.debates.find((d) => d.debateId === 'old-cli-debate') : undefined;
      assert.deepEqual(entry && [entry.question, entry.resumable, entry.status], [QUESTION, false, null]);
      assert.deepEqual(listed.found && listed.debates.at(-1)?.debateId, 'old-cli-debate', 'legacy debates come last');
      const shown = await h.api.debates.get(TOPIC, 'old-cli-debate');
      assert.ok(shown.found && shown.debate === null && shown.resumable === false);
      assert.match(shown.output, /## Wiki A Argues/);
      assertFailure(await h.api.debates.answer(TOPIC, 'old-cli-debate', 'yes'), 'debate_state');
      const missing = await h.api.debates.get(TOPIC, 'no-such-debate');
      assert.deepEqual(missing.found ? null : missing.reason, 'debate_not_found');
    } finally {
      await h.stop();
    }
  });

  it('maps OpenRouter failures, a missing key, an uncompiled topic and offline to their messages', async () => {
    const cases: Array<[Record<string, string>, DebateFailure, RegExp?]> = [
      [{ FAKE_LLM_MODE: 'auth' }, 'invalid_key'],
      [{ FAKE_LLM_MODE: 'rate' }, 'rate_limited', /wait about 7 seconds/],
      [{ FAKE_LLM_MODE: 'network' }, 'network'],
      [{ FAKE_LLM_MODE: 'server' }, 'model_error'],
    ];
    const folders = readdirSync(path.join(topicsDir, TOPIC, 'debates')).sort();
    for (const [fake, reason, extra] of cases) {
      const h = await harness(topicsDir, workDir, { fake });
      try {
        const result = await h.api.debates.start(TOPIC, 'Does this fail cleanly?');
        assertFailure(result, reason);
        if (extra && !result.ok) assert.match(result.message, extra);
        assertFailure(await h.api.debates.answer(TOPIC, SLUG, 'yes'), reason);
        assert.deepEqual(h.failures, []);
      } finally {
        await h.stop();
      }
    }
    assert.deepEqual(readdirSync(path.join(topicsDir, TOPIC, 'debates')).sort(), folders, 'a failed debate leaves no folder');

    const noKey = await harness(topicsDir, workDir, { key: false });
    try {
      assertFailure(await noKey.api.debates.start(TOPIC, 'q'), 'missing_key');
      assert.equal((await noKey.api.topics.create('uncompiled', 'manual')).created, true);
      assertFailure(await noKey.api.debates.start('uncompiled', 'q'), 'not_compiled');
      assertFailure(await noKey.api.debates.start('no-such-topic', 'q'), 'not_found');
      assert.deepEqual(await noKey.api.debates.list('no-such-topic'), { found: false });
    } finally {
      await noKey.stop();
    }
    const offline = await harness(topicsDir, workDir, { online: false });
    try {
      assertFailure(await offline.api.debates.start(TOPIC, 'q'), 'offline');
      assert.equal(offline.events.length, 0, 'nothing ran');
      // Past debates can still be read offline.
      assert.equal((await offline.api.debates.list(TOPIC)).found, true);
    } finally {
      await offline.stop();
    }
  });
});
