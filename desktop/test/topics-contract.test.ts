import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import {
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
    assert.deepEqual(parsed, { found: true, passed: false, pro: { passed: true, issues: 0 }, con: { passed: false, issues: 2 } });
    assert.deepEqual(parseLintStatus(parsed), parsed);
    assert.deepEqual(parseLintStatus({ found: false }), { found: false });
  });
});
