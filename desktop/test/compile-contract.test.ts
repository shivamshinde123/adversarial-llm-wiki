import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  COMPILE_FAILURES,
  COMPILE_MESSAGES,
  compileEventFromHelper,
  normalizeStance,
  parseAddSourcesResult,
  parseCompileEvent,
  parseCompileRequest,
  parseCompileResult,
  parseRemoveSourceResult,
  SOURCE_REJECTION_MESSAGES,
  SOURCE_REJECTIONS,
} from '../src/shared/compile-contract.ts';
import { IPC_CHANNELS, IPC_EVENT_CHANNELS, IpcValidationError, isAllowedChannel } from '../src/shared/ipc-contract.ts';
import { fileExtension, parseSourceFileName } from '../src/shared/topics-contract.ts';

describe('source file names', () => {
  it('accepts what the helper accepts and nothing else', () => {
    for (const ok of ['notes.md', 'Notes.MD', 'a.txt', 'links.url', 'report 2026.md', 'café.txt', 'a..md']) {
      assert.equal(parseSourceFileName(ok), ok, ok);
    }
    for (const bad of [
      'notes.pdf', 'notes', '.env.md', '.md', 'a/b.md', 'a\\b.md', '../x.md', 'CON.md', 'aux.txt', 'nul.url',
      'a:b.md', 'a?.md', 'trailing.md ', ' leading.md', 'x.md.', `${'a'.repeat(198)}.md`, 'tab\t.md', 42, null,
    ]) {
      assert.equal(parseSourceFileName(bad), null, String(bad));
    }
  });

  it('takes the extension as Path.suffix does', () => {
    assert.equal(fileExtension('a.MD'), '.md');
    assert.equal(fileExtension('archive.tar.txt'), '.txt');
    assert.equal(fileExtension('.hidden'), '');
    assert.equal(fileExtension('noext'), '');
    assert.equal(fileExtension('dot.'), '');
  });
});

describe('compile requests', () => {
  it('trims stances, turns empty ones into null, and keeps them to auto mode', () => {
    assert.deepEqual(parseCompileRequest({ mode: 'auto', proStance: '  growth first \n', conStance: '' }), {
      mode: 'auto', proStance: 'growth first', conStance: null,
    });
    assert.deepEqual(parseCompileRequest({ mode: 'manual' }), { mode: 'manual', proStance: null, conStance: null });
    assert.equal(normalizeStance('line one\nline two\ttab'), 'line one\nline two\ttab');
    for (const bad of [
      { mode: 'manual', proStance: 'x' },
      { mode: 'auto', proStance: 'x'.repeat(2001) },
      { mode: 'auto', conStance: 'bell\u0007' },
      { mode: 'auto', extra: true },
      { mode: 'both' },
      'auto',
      null,
    ]) {
      assert.throws(() => parseCompileRequest(bad), IpcValidationError, JSON.stringify(bad));
    }
  });
});

describe('result parsers', () => {
  it('keep only known fields and reasons', () => {
    const parsed = parseAddSourcesResult({
      found: true,
      added: [{ filename: 'a.md', size: 3, path: 'C:\\Users\\owner\\a.md' }],
      rejected: [{ name: 'folder\nname', reason: 'directory', detail: 'EISDIR' }],
    });
    assert.deepEqual(parsed, { found: true, added: [{ filename: 'a.md', size: 3 }], rejected: [{ name: 'folder name', reason: 'directory' }] });
    assert.throws(() => parseAddSourcesResult({ found: true, added: [], rejected: [{ name: 'x', reason: 'EISDIR' }] }), IpcValidationError);
    assert.throws(() => parseAddSourcesResult({ found: true, added: [{ filename: '../a.md', size: 1 }], rejected: [] }), IpcValidationError);
    assert.deepEqual(parseRemoveSourceResult({ found: true, removed: false, reason: 'busy' }), { found: true, removed: false, reason: 'busy' });
    assert.throws(() => parseRemoveSourceResult({ found: true, removed: false, reason: 'EPERM' }), IpcValidationError);
  });

  it('a compile failure keeps a bounded one-line message and the sides that were replaced', () => {
    const parsed = parseCompileResult({
      ok: false, reason: 'cancelled', message: `Compile cancelled.\nTraceback ${'x'.repeat(900)}`, replaced: ['pro', 'pro'], sides: null,
      stack: 'Error: at server.py:12',
    });
    assert.equal(parsed.ok, false);
    if (parsed.ok) return;
    assert.equal(parsed.reason, 'cancelled');
    assert.ok(parsed.message.length <= 500 && !parsed.message.includes('\n'));
    assert.deepEqual(parsed.replaced, ['pro']);
    assert.equal('stack' in parsed, false);
    assert.throws(() => parseCompileResult({ ok: false, reason: 'internal', message: 'x', replaced: [] }), IpcValidationError);
    assert.throws(() => parseCompileResult({ ok: true, sides: { pro: 'compiled', con: 'exploded' } }), IpcValidationError);
  });

  it('every failure and refusal has a plain message', () => {
    for (const reason of COMPILE_FAILURES) {
      const message = COMPILE_MESSAGES[reason];
      assert.ok(message.length > 10, reason);
      assert.doesNotMatch(message, /Traceback|Error:|_error|exception|stack/i, reason);
    }
    for (const reason of SOURCE_REJECTIONS) assert.ok(SOURCE_REJECTION_MESSAGES[reason].length > 10, reason);
  });
});

describe('compile events', () => {
  it('maps helper job events and drops anything else', () => {
    assert.deepEqual(compileEventFromHelper('t', 'progress', { name: 'compile', current: 2, total: 5, side: 'pro' }), {
      topic: 't', kind: 'progress', side: 'pro', name: 'compile', message: null, current: 2, total: 5,
    });
    assert.deepEqual(compileEventFromHelper('t', 'warning', { message: 'could not fetch https://x.test/\u0000a', side: 'con' }), {
      topic: 't', kind: 'warning', side: 'con', name: null, message: 'could not fetch https://x.test/ a', current: null, total: null,
    });
    assert.equal(compileEventFromHelper('t', 'result', {}), null);
    assert.equal(compileEventFromHelper('t', 'progress', { name: 'compile', current: -1, total: 5, side: 'pro' }), null);
    assert.equal(compileEventFromHelper('t', 'stage', { name: '<img src=x>', message: 'm', side: null }), null);
    assert.equal(compileEventFromHelper('t', 'stage', { name: 'done', message: 'Done.', side: 'both' }), null);
    const long = parseCompileEvent({ topic: 't', kind: 'log', message: 'x'.repeat(5000) });
    assert.ok(long.message!.length <= 1000);
    assert.throws(() => parseCompileEvent({ topic: '../t', kind: 'log' }), IpcValidationError);
  });

  it('the event channel is not an invoke channel', () => {
    assert.equal(isAllowedChannel(IPC_EVENT_CHANNELS.compileEvent), false);
    for (const channel of [IPC_CHANNELS.sourcesAdd, IPC_CHANNELS.sourcesChoose, IPC_CHANNELS.sourcesRemove, IPC_CHANNELS.compileStart, IPC_CHANNELS.compileCancel]) {
      assert.equal(isAllowedChannel(channel), true, channel);
    }
  });
});
