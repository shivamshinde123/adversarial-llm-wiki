import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { IpcValidationError } from '../src/shared/ipc-contract.ts';
import {
  MAX_LINT_ISSUES,
  MAX_LINT_MESSAGE_LENGTH,
  parseLintStatus,
  parsePageName,
  parseTopicDetail,
  parseTopicSummary,
  pyStrip,
  validateTopicName,
} from '../src/shared/topics-contract.ts';

interface NameCase {
  readonly input: string;
  readonly valid: boolean;
  readonly name?: string;
  readonly message?: string;
}

const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/topic-names.json', import.meta.url), 'utf8')) as {
  cases: NameCase[];
};

describe('topic name validation matches the core', () => {
  // tests/test_topic_name_parity.py checks the same file against the Python core.
  for (const c of FIXTURE.cases) {
    it(`${JSON.stringify(c.input).slice(0, 40)} -> ${c.valid ? 'valid' : 'invalid'}`, () => {
      const result = validateTopicName(c.input);
      if (c.valid) {
        assert.deepEqual(result, { ok: true, name: c.name });
      } else {
        assert.deepEqual(result, { ok: false, message: c.message });
      }
    });
  }

  it('covers the Windows reserved names with the core message', () => {
    for (const name of ['CON', 'nul', 'Aux.txt', 'COM1', 'lpt9.md', 'CONIN$', 'conout$']) {
      const result = validateTopicName(name);
      assert.equal(result.ok, false, name);
      assert.match(result.ok ? '' : result.message, /uses a name reserved by Windows/);
    }
    assert.equal(validateTopicName(42).ok, false);
  });

  it('strips whitespace the way Python does', () => {
    assert.equal(pyStrip('\u0085 x \u3000'), 'x');
    assert.equal(pyStrip('\ufeffx'), '\ufeffx', 'U+FEFF is not whitespace in Python');
    assert.equal(pyStrip('--a--', '-'), 'a');
  });
});

describe('page names', () => {
  it('accepts portable .md names only', () => {
    for (const ok of ['index.md', 'log.md', 'remote-pay.md', 'Ünïcode page.md', 'UPPER.MD']) {
      assert.equal(parsePageName(ok), ok, ok);
    }
    for (const bad of [
      '',
      '.md',
      '.hidden.md',
      '../index.md',
      'a/b.md',
      'a\\b.md',
      'notes.txt',
      'index.md ',
      ' index.md',
      'con.md',
      'NUL.md',
      'x?.md',
      'x:y.md',
      'tab\t.md',
      `${'x'.repeat(198)}.md`,
      'file:///C:/x.md',
      42,
      null,
    ]) {
      assert.equal(parsePageName(bad), null, JSON.stringify(bad));
    }
  });
});

describe('helper reply parsing', () => {
  const helperSummary = {
    name: 'remote-work',
    mode: 'manual',
    compiled: { pro: true, con: true },
    last_compiled: '2026-04-08T12:00:00Z',
    debates: 1,
    busy: false,
  };

  it('maps the helper summary to the renderer shape and drops paths', () => {
    const detail = parseTopicDetail({
      ...helperSummary,
      path: 'C:\\Users\\owner\\topics\\remote-work',
      sides: {
        pro: { compiled: true, pages: ['index.md', 'log.md', 'x.md', '../evil.md'], has_sources_json: false, sources: [] },
        con: { compiled: true, pages: [], has_sources_json: false, sources: [{ filename: 'a.md', size: 3 }, { filename: '../b.md', size: 1 }, { filename: 'c.pdf', size: 1 }] },
      },
    });
    assert.deepEqual(detail, {
      name: 'remote-work',
      mode: 'manual',
      compiled: { pro: true, con: true },
      lastCompiled: '2026-04-08T12:00:00Z',
      debates: 1,
      busy: false,
      sides: {
        pro: { compiled: true, pages: ['index.md', 'log.md', 'x.md'], sources: [] },
        // Source names the helper would refuse to remove are left out.
        con: { compiled: true, pages: [], sources: [{ filename: 'a.md', size: 3 }] },
      },
    });
    assert.equal(JSON.stringify(detail).includes('Users'), false);
  });

  it('treats a missing last_compiled from an older helper as unknown', () => {
    const { last_compiled: _omit, ...older } = helperSummary;
    assert.equal(parseTopicSummary(older).lastCompiled, null);
  });

  it('counts lint issues from either shape', () => {
    const helper = { topic: 't', passed: false, sides: { pro: { passed: true, issues: [] }, con: { passed: false, issues: ['a', 'b'] } } };
    const parsed = parseLintStatus(helper);
    assert.deepEqual(parsed, {
      found: true,
      passed: false,
      pro: { passed: true, issues: 0, details: [] },
      con: { passed: false, issues: 2, details: [{ message: 'a', page: null }, { message: 'b', page: null }] },
    });
    assert.deepEqual(parseLintStatus(parsed), parsed);
    assert.deepEqual(parseLintStatus({ found: false }), { found: false });
  });

  it("keeps each lint issue's text and page in the CLI's order", () => {
    const issues = ['Orphaned page: a.md (not referenced in index.md)', 'index.md is missing', 'Broken link in index.md: [[<b>x</b>]]'];
    const helper = {
      topic: 't',
      passed: false,
      sides: {
        pro: { passed: true, issues: [], details: [] },
        con: {
          passed: false,
          issues,
          details: [
            { message: issues[0], page: 'a.md' },
            { message: issues[1], page: null },
            { message: issues[2], page: 'index.md' },
          ],
        },
      },
    };
    const parsed = parseLintStatus(helper);
    assert.ok(parsed.found);
    assert.deepEqual(parsed.con.details, [
      { message: issues[0], page: 'a.md' },
      { message: issues[1], page: null },
      { message: issues[2], page: 'index.md' },
    ]);
    assert.equal(parsed.con.issues, 3);
    assert.ok(Object.isFrozen(parsed.con.details) && Object.isFrozen(parsed.con.details[0]));
    assert.deepEqual(parseLintStatus(parsed), parsed);
  });

  it('drops a lint page link the wiki reader would refuse, but keeps the issue', () => {
    for (const page of ['../secret.md', 'C:\\x.md', 'sources.json', 'CON.md', '', 'a/b.md']) {
      const side = { passed: false, issues: ['x'], details: [{ message: 'x', page }] };
      const parsed = parseLintStatus({ passed: false, sides: { pro: side, con: { passed: true, issues: [] } } });
      assert.ok(parsed.found);
      assert.deepEqual(parsed.pro.details, [{ message: 'x', page: null }], page);
    }
  });

  it('cuts a huge lint issue text to a bounded length', () => {
    const long = `Broken link in a.md: [[${'x'.repeat(5000)}]]`;
    const side = { passed: false, issues: [long], details: [{ message: long, page: 'a.md' }] };
    const parsed = parseLintStatus({ passed: false, sides: { pro: side, con: { passed: true, issues: [] } } });
    assert.ok(parsed.found);
    assert.equal(parsed.pro.details[0]!.message.length, MAX_LINT_MESSAGE_LENGTH);
    assert.ok(parsed.pro.details[0]!.message.endsWith('…'));
    assert.deepEqual(parseLintStatus(parsed), parsed);
  });

  it('refuses inconsistent or malformed lint replies', () => {
    const ok = { passed: true, issues: [] };
    const bad: unknown[] = [
      // pass/fail disagrees with the issues
      { passed: true, sides: { pro: { passed: true, issues: ['x'] }, con: ok } },
      { passed: true, sides: { pro: { passed: false, issues: [] }, con: ok } },
      { passed: false, sides: { pro: ok, con: ok } },
      { passed: true, sides: { pro: { passed: false, issues: ['x'] }, con: ok } },
      // details out of step with issues
      { passed: false, sides: { pro: { passed: false, issues: ['x'], details: [] }, con: ok } },
      { passed: false, sides: { pro: { passed: false, issues: ['x'], details: [{ message: 'y', page: null }] }, con: ok } },
      { passed: false, sides: { pro: { passed: false, issues: ['x'], details: [{ message: 'x', page: 7 }] }, con: ok } },
      { passed: false, sides: { pro: { passed: false, issues: [7] }, con: ok } },
      // renderer shape without details, or with a wrong count
      { found: true, passed: false, pro: { passed: false, issues: 1 }, con: { passed: true, issues: 0, details: [] } },
      { found: true, passed: false, pro: { passed: false, issues: 2, details: [{ message: 'x', page: null }] }, con: { passed: true, issues: 0, details: [] } },
      // too many issues
      { passed: false, sides: { pro: { passed: false, issues: Array(MAX_LINT_ISSUES + 1).fill('x') }, con: ok } },
      { passed: true, sides: { pro: ok } },
      null,
      [],
    ];
    for (const value of bad) assert.throws(() => parseLintStatus(value), IpcValidationError, JSON.stringify(value)?.slice(0, 200));
  });
});
