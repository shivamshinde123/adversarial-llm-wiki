/**
 * CompileService with a scripted helper: source checks on real temporary
 * files, and the compile job's events, cancellation and error mapping.
 * The real helper runs in `compile-integration.test.ts`.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { COMPILE_MESSAGES, type CompileEvent, type CompileFailure } from '../src/shared/compile-contract.ts';
import { CompileService, compileFailure, keptNote, type JobHelperClient } from '../src/main/compile-service.ts';
import { HelperError, type CancelOutcome, type HelperEventHandler } from '../src/main/helper-process.ts';

interface Script {
  /** What `request` answers or throws, by method. */
  readonly request?: (method: string, params: Record<string, unknown>) => unknown;
  /** Runs a job: may emit events, then resolves or throws. */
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
      const id = `m${next}`;
      const result = (script.job ?? (async () => ({ sides: { pro: 'compiled', con: 'compiled' } })))(onEvent, params, () => cancelled);
      return { id, result };
    },
    cancel: async (id): Promise<CancelOutcome> => {
      cancels.push(id);
      cancelled = true;
      return 'stopped';
    },
  };
  return { helper, requests, cancels };
}

function service(helper: JobHelperClient | null, options: { online?: boolean; key?: boolean; chosen?: string[] | null } = {}) {
  const events: CompileEvent[] = [];
  const logs: string[] = [];
  const svc = new CompileService({
    helper: () => helper,
    keyConfigured: async () => options.key ?? true,
    isOnline: () => options.online ?? true,
    sendEvent: (event) => events.push(event),
    chooseFiles: async () => options.chosen ?? null,
    log: (line) => logs.push(line),
  });
  return { svc, events, logs };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

describe('source checks', () => {
  let dir = '';
  let canSymlink = true;
  before(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'compile-service-test-'));
    writeFileSync(path.join(dir, 'notes.md'), '# Notes\n\nRemote work raises output.\n');
    writeFileSync(path.join(dir, 'Plain.TXT'), 'plain text');
    writeFileSync(path.join(dir, 'links.url'), '# reading\nhttps://example.test/a\n');
    writeFileSync(path.join(dir, 'report.pdf'), '%PDF-1.7');
    writeFileSync(path.join(dir, 'shortcut.lnk'), 'L\u0000\u0000\u0000');
    writeFileSync(path.join(dir, 'binary.txt'), Buffer.from([0xff, 0xfe, 0x00, 0x41]));
    writeFileSync(path.join(dir, 'has-nul.txt'), 'a\u0000b');
    writeFileSync(path.join(dir, '.hidden.md'), 'hidden');
    writeFileSync(path.join(dir, 'big.md'), '');
    truncateSync(path.join(dir, 'big.md'), 8 * 1024 * 1024 + 1);
    mkdirSync(path.join(dir, 'folder.md'));
    try {
      symlinkSync(path.join(dir, 'notes.md'), path.join(dir, 'link.md'), 'file');
      symlinkSync(path.join(dir, 'folder.md'), path.join(dir, 'dirlink.md'), 'junction');
    } catch {
      canSymlink = false; // Windows without the symlink privilege
    }
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it('copies regular .md, .txt and .url files and refuses everything else', async (t) => {
    const { helper, requests } = scriptedHelper({
      request: (_method, params) => ({ size: Buffer.byteLength(String(params['content'])) }),
    });
    const { svc } = service(helper);
    const names = ['notes.md', 'Plain.TXT', 'links.url', 'report.pdf', 'shortcut.lnk', 'binary.txt', 'has-nul.txt', '.hidden.md', 'big.md', 'folder.md', 'missing.md'];
    if (canSymlink) names.push('link.md', 'dirlink.md');
    else t.diagnostic('symlinks unavailable here; the symlink cases were skipped');
    const result = await svc.addSources('remote-work', 'pro', [...names.map((n) => path.join(dir, n)), 'relative/notes.md']);
    assert.equal(result.found, true);
    if (!result.found) return;
    assert.deepEqual(result.added.map((a) => a.filename), ['notes.md', 'Plain.TXT', 'links.url']);
    const reasons = Object.fromEntries(result.rejected.map((r) => [r.name, r.reason]));
    assert.deepEqual(reasons, {
      'report.pdf': 'extension',
      'shortcut.lnk': 'extension',
      'binary.txt': 'not_text',
      'has-nul.txt': 'not_text',
      '.hidden.md': 'name',
      'big.md': 'too_large',
      'folder.md': 'directory',
      'missing.md': 'unreadable',
      ...(canSymlink ? { 'link.md': 'symlink', 'dirlink.md': 'symlink' } : {}),
      'notes.md': 'not_a_file', // the relative path
    });
    // Only the three good files reached the helper, as text, never as a path.
    assert.deepEqual(
      requests.map(([method, params]) => [method, params['filename'], params['side']]),
      [['sources.add', 'notes.md', 'pro'], ['sources.add', 'Plain.TXT', 'pro'], ['sources.add', 'links.url', 'pro']],
    );
    assert.equal(requests[0]![1]['content'], '# Notes\n\nRemote work raises output.\n');
    assert.equal(JSON.stringify(requests).includes(dir), false, 'no path is sent to the helper');
  });

  it("maps the helper's refusals to plain reasons", async () => {
    const answers: Record<string, HelperError> = {
      'notes.md': new HelperError('source_exists', "A source named 'notes.md' already exists on the pro side."),
      'links.url': new HelperError('invalid_params', 'Line 1 of the .url source is not an http:// or https:// URL.', { param: 'content' }),
      'Plain.TXT': new HelperError('topic_busy', 'busy', { topic: 'remote-work' }),
    };
    const { helper } = scriptedHelper({
      request: (_method, params) => {
        throw answers[String(params['filename'])]!;
      },
    });
    const result = await service(helper).svc.addSources('remote-work', 'pro', ['notes.md', 'links.url', 'Plain.TXT'].map((n) => path.join(dir, n)));
    assert.deepEqual(result.found && result.rejected, [
      { name: 'notes.md', reason: 'exists' },
      { name: 'links.url', reason: 'bad_url_list' },
      { name: 'Plain.TXT', reason: 'busy' },
    ]);
  });

  it('a missing topic is found: false; a helper that is down is a failure, not a refusal', async () => {
    const gone = scriptedHelper({ request: () => { throw new HelperError('topic_not_found', "Topic 'x' not found."); } });
    assert.deepEqual(await service(gone.helper).svc.addSources('x', 'pro', [path.join(dir, 'notes.md')]), { found: false });
    const down = scriptedHelper({ request: () => { throw new HelperError('helper_exited', 'stopped'); } });
    await assert.rejects(service(down.helper).svc.addSources('x', 'pro', [path.join(dir, 'notes.md')]), HelperError);
    await assert.rejects(service(null).svc.addSources('x', 'pro', [path.join(dir, 'notes.md')]), HelperError);
  });

  it('the file dialog feeds the same checks; cancelling it adds nothing', async () => {
    const { helper, requests } = scriptedHelper({ request: () => ({ size: 1 }) });
    const chosen = service(helper, { chosen: [path.join(dir, 'notes.md'), path.join(dir, 'report.pdf')] });
    const result = await chosen.svc.chooseSources('remote-work', 'con');
    assert.deepEqual(result.found && [result.added.length, result.rejected], [1, [{ name: 'report.pdf', reason: 'extension' }]]);
    assert.equal(requests[0]![1]['side'], 'con');
    assert.deepEqual(await service(helper, { chosen: null }).svc.chooseSources('remote-work', 'con'), { found: true, added: [], rejected: [] });
  });

  it('removes a source and reports a missing one', async () => {
    const { helper } = scriptedHelper({
      request: (_m, params) => {
        if (params['filename'] === 'gone.md') throw new HelperError('source_not_found', 'No source named gone.md');
        return { removed: true };
      },
    });
    const { svc } = service(helper);
    assert.deepEqual(await svc.removeSource('t', 'pro', 'notes.md'), { found: true, removed: true });
    assert.deepEqual(await svc.removeSource('t', 'pro', 'gone.md'), { found: true, removed: false, reason: 'missing' });
  });
});

describe('compile jobs', () => {
  it('forwards checked events, tracks swapped sides and returns the side outcomes', async () => {
    const { helper, requests } = scriptedHelper({
      job: async (emit) => {
        emit('stage', { name: 'compile', message: 'Compiling wiki from 1 source(s)...', side: 'pro' });
        emit('progress', { name: 'compile', current: 1, total: 5, side: 'pro' });
        emit('stage', { name: 'done', message: 'Done.', side: 'pro' });
        emit('warning', { message: 'no source files found; skipping this side.', side: 'con' });
        emit('mystery', { anything: true });
        return { topic: 't', mode: 'manual', sides: { pro: 'compiled', con: 'no_sources' }, compiled: { pro: true, con: false } };
      },
    });
    const { svc, events } = service(helper);
    const result = await svc.start('t', { mode: 'manual', proStance: null, conStance: null });
    assert.deepEqual(result, { ok: true, sides: { pro: 'compiled', con: 'no_sources' } });
    assert.deepEqual(events.map((e) => [e.topic, e.kind, e.name, e.side]), [
      ['t', 'stage', 'compile', 'pro'],
      ['t', 'progress', 'compile', 'pro'],
      ['t', 'stage', 'done', 'pro'],
      ['t', 'warning', null, 'con'],
    ]);
    // Manual compiles send no stance parameters at all.
    assert.deepEqual(requests, [['compile.start', { topic: 't', mode: 'manual' }]]);
    assert.deepEqual(svc.running, []);
  });

  it('sends auto stances as the helper names them', async () => {
    const { helper, requests } = scriptedHelper({});
    await service(helper).svc.start('t', { mode: 'auto', proStance: 'growth', conStance: null });
    assert.deepEqual(requests, [['compile.start', { topic: 't', mode: 'auto', pro_stance: 'growth', con_stance: null }]]);
  });

  it('is refused before the helper when offline, without a key, or without a helper', async () => {
    const { helper, requests } = scriptedHelper({});
    for (const [options, reason] of [
      [{ online: false }, 'offline'],
      [{ key: false }, 'missing_key'],
    ] as const) {
      const result = await service(helper, options).svc.start('t', { mode: 'auto', proStance: null, conStance: null });
      assert.equal(!result.ok && result.reason, reason);
    }
    const none = await service(null).svc.start('t', { mode: 'auto', proStance: null, conStance: null });
    assert.equal(!none.ok && none.reason, 'helper_unavailable');
    assert.deepEqual(requests, []);
  });

  it('refuses a second compile of the same topic, ignoring case, and cancels the running one', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { helper, cancels } = scriptedHelper({
      job: async (emit, _p, cancelled) => {
        emit('stage', { name: 'done', message: 'Done.', side: 'pro' });
        await gate;
        if (cancelled()) throw new HelperError('cancelled', 'Job was cancelled.');
        return { sides: { pro: 'compiled', con: 'compiled' } };
      },
    });
    const { svc } = service(helper);
    const first = svc.start('Remote Work', { mode: 'manual', proStance: null, conStance: null });
    await tick();
    const second = await svc.start('remote work', { mode: 'manual', proStance: null, conStance: null });
    assert.equal(!second.ok && second.reason, 'busy');
    assert.deepEqual(await svc.cancel('REMOTE WORK'), { cancelling: true });
    release();
    const result = await first;
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.reason, 'cancelled');
    assert.deepEqual(result.replaced, ['pro']);
    assert.equal(result.message, `${COMPILE_MESSAGES.cancelled} The Side A wiki had already been rebuilt; the Side B wiki was kept as it was.`);
    assert.deepEqual(cancels, ['m1']);
    assert.deepEqual(await svc.cancel('remote work'), { cancelling: false });
  });

  it('maps every helper error to a plain message and never passes helper text on', async () => {
    const cases: Array<[HelperError | Error, CompileFailure]> = [
      [new HelperError('missing_api_key', 'No OpenRouter API key configured.'), 'missing_key'],
      [new HelperError('invalid_api_key', 'Invalid API key: Bearer sk-or-v1-SECRET', { status: 401 }), 'invalid_key'],
      [new HelperError('rate_limited', 'rate_limit_error', { status: 429, retry_after: 7 }), 'rate_limited'],
      [new HelperError('network_error', 'Connection reset', { timeout: false }), 'network'],
      [new HelperError('no_search_results', 'The web search returned no results', { sides: { pro: 'no_search_results', con: 'no_content' } }), 'no_search_results'],
      [new HelperError('no_source_content', 'None could be fetched', { sides: { pro: 'no_content', con: 'no_content' } }), 'no_source_content'],
      [new HelperError('no_sources', 'No source files found.'), 'no_sources'],
      [new HelperError('topic_busy', "Topic 'x' is busy", { topic: 'x' }), 'busy'],
      [new HelperError('cancelled', 'Job was cancelled.'), 'cancelled'],
      [new HelperError('wiki_swap_failed', "Could not replace C:\\Users\\owner\\topics\\x\\wiki\\pro"), 'swap_failed'],
      [new HelperError('llm_error', 'Error code: 500 - upstream failure', { status: 500 }), 'model_error'],
      [new HelperError('helper_exited', 'The Python helper stopped unexpectedly'), 'helper_restarted'],
      [new HelperError('handshake_timeout', 'no hello'), 'helper_unavailable'],
      [new HelperError('internal', 'Traceback (most recent call last): File "server.py"'), 'error'],
      [new HelperError('io_error', "[Errno 28] No space left on device: '/home/owner/topics'"), 'error'],
      [new TypeError("Cannot read properties of undefined (reading 'sides')"), 'error'],
    ];
    for (const [error, reason] of cases) {
      const { helper } = scriptedHelper({ job: async () => { throw error; } });
      const result = await service(helper).svc.start('x', { mode: 'auto', proStance: null, conStance: null });
      assert.equal(result.ok, false, reason);
      if (result.ok) continue;
      assert.equal(result.reason, reason);
      assert.ok(result.message.startsWith(COMPILE_MESSAGES[reason]), reason);
      for (const leak of ['sk-or', 'Traceback', 'Errno', 'Users', 'server.py', 'Bearer', 'TypeError', 'undefined']) {
        assert.equal(result.message.includes(leak), false, `${reason}: ${leak}`);
      }
      assert.equal(compileFailure(error), reason);
    }
    const { helper } = scriptedHelper({ job: async () => { throw cases[2]![0]; } });
    const limited = await service(helper).svc.start('x', { mode: 'auto', proStance: null, conStance: null });
    assert.match(!limited.ok ? limited.message : '', /wait about 7 seconds\. Both wikis were kept as they were\.$/);
    const search = scriptedHelper({ job: async () => { throw cases[4]![0]; } });
    const none = await service(search.helper).svc.start('x', { mode: 'auto', proStance: null, conStance: null });
    assert.deepEqual(!none.ok && none.sides, { pro: 'no_search_results', con: 'no_content' });
  });

  it('a malformed result is a generic failure', async () => {
    const { helper } = scriptedHelper({ job: async () => ({ sides: { pro: 'exploded' } }) });
    const result = await service(helper).svc.start('x', { mode: 'auto', proStance: null, conStance: null });
    assert.equal(!result.ok && result.reason, 'error');
  });

  it('says which wikis a stopped compile kept', () => {
    assert.equal(keptNote(new Set()), 'Both wikis were kept as they were.');
    assert.equal(keptNote(new Set(['con'])), 'The Side B wiki had already been rebuilt; the Side A wiki was kept as it was.');
    assert.equal(keptNote(new Set(['pro', 'con'])), 'Both wikis had already been rebuilt.');
  });
});
