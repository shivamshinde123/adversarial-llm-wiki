/**
 * The README / latest-build screenshot harness. Electron itself is not run
 * here (CI runs the harness in the Windows installer workflow); these tests
 * check that the example topic it serves is generic, complete and parses the
 * way the split view needs, and that the harness uses the app's real
 * renderer, preload, protocol handler and hardening.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { parseIndexClaims, parseLogMeta, parseSideAssumptions, citedSentence } from '../src/renderer/split-data.ts';
import { parseDebateGetResult } from '../src/shared/debate-contract.ts';

const read = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const FIXTURE = '../scripts/screenshot/example-topic/';
const SIDES = { pro: 'wiki/pro/', con: 'wiki/con-side/' } as const;
const debate = JSON.parse(read(`${FIXTURE}debate.json`)) as Record<string, unknown> & {
  proArgument: string;
  conArgument: string;
  assumptions: string;
};

describe('screenshot example topic', () => {
  for (const [side, dir] of Object.entries(SIDES)) {
    it(`lists three claims on the ${side} side, each with a page, and a log`, () => {
      const claims = parseIndexClaims(read(`${FIXTURE}${dir}index.md`));
      assert.equal(claims.length, 3);
      const files = readdirSync(new URL(`${FIXTURE}${dir}`, import.meta.url));
      for (const claim of claims) assert.ok(files.includes(`${claim.target}.md`), claim.target);
      assert.deepEqual(parseLogMeta(read(`${FIXTURE}${dir}log.md`)), { sources: 3, date: '2026-01-15' });
    });
  }

  it('has a debate with both arguments citing their own pages and both hidden assumptions', () => {
    const pages = (dir: string) => readdirSync(new URL(`${FIXTURE}${dir}`, import.meta.url));
    assert.ok(citedSentence(debate.proArgument, pages(SIDES.pro)));
    assert.ok(citedSentence(debate.conArgument, pages(SIDES.con)));
    const assumptions = parseSideAssumptions(debate.assumptions);
    assert.ok(assumptions.pro && assumptions.con);
    // The shape the harness serves passes the app's own reply check.
    const reply = parseDebateGetResult({
      found: true,
      debateId: debate['debateId'],
      resumable: true,
      output: '',
      debate: { ...debate, topic: 'example-four-day-week', status: 'open', maxRounds: 10, roundsRemaining: 10, nextRound: 2, rounds: [] },
    });
    assert.equal(reply.found, true);
  });

  it('is marked as example data and contains no links, numbers presented as findings, or keys', () => {
    assert.match(read(`${FIXTURE}README.md`), /Generic example data/);
    const all = [
      ...Object.values(SIDES).flatMap((dir) =>
        readdirSync(new URL(`${FIXTURE}${dir}`, import.meta.url)).map((f) => read(`${FIXTURE}${dir}${f}`)),
      ),
      JSON.stringify(debate),
    ].join('\n');
    assert.doesNotMatch(all, /https?:\/\/|\d+\s?%|sk-or-|sk-ant-/);
  });
});

describe('screenshot harness', () => {
  it('renders the real bundle through the app protocol, hardening and preload, with only IPC faked', () => {
    const harness = read('../scripts/screenshot/harness-main.ts');
    for (const used of ['createRendererProtocolHandler', 'hardenSession', 'hardenWebContents', 'secureWebPreferences', 'RENDERER_ENTRY_URL', "'dist', 'preload', 'preload.cjs'", "'dist', 'renderer'"]) {
      assert.ok(harness.includes(used), used);
    }
    // Every channel is answered by the fake, and anything unexpected fails the run.
    assert.match(harness, /for \(const channel of Object\.values\(IPC_CHANNELS\)\)/);
    assert.match(harness, /blocked request/);
    assert.match(harness, /app\.exit\(problems\.length === 0 \? 0 : 1\)/);
    assert.doesNotMatch(harness, /net\.request|fetch\(|https?:\/\//);
  });

  it('checks the rendered split view at the minimum and default window sizes (issue #61)', () => {
    const harness = read('../scripts/screenshot/harness-main.ts');
    assert.match(harness, /await checkLayout\(win, cdp\)/);
    for (const size of ['[800, 560]', '[1200, 800]', '[1366, 720]', '[700, 800]']) assert.ok(harness.includes(size), size);
    // A long topic: 15 claims a side and 7 questions.
    assert.match(harness, /LONG_CLAIMS = 15;/);
    assert.match(harness, /LONG_QUESTIONS = 7;/);
    assert.match(harness, /MIN_BAND_SHARE = 0\.4;/);
    for (const check of ['Input.dispatchKeyEvent', 'hidden behind', 'Back from a claim page', 'horizontal overflow']) assert.ok(harness.includes(check), check);
  });

  it('keeps the Chromium sandbox except on Linux, and needs the built app', () => {
    const script = read('../scripts/capture-screenshot.mjs');
    assert.match(script, /process\.platform === 'linux' \? \['--no-sandbox'\] : \[\]/);
    assert.match(script, /run npm run build first/);
  });
});
