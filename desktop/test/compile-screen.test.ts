/**
 * The Sources and building screen under jsdom, against the real index.html and
 * the real renderer API with a scripted main process.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { JSDOM } from 'jsdom';
import { COMPILE_MESSAGES, SOURCE_REJECTION_MESSAGES, type CompileResult } from '../src/shared/compile-contract.ts';
import { IPC_CHANNELS, type IpcChannel } from '../src/shared/ipc-contract.ts';
import { createRendererApi } from '../src/shared/renderer-api.ts';
import type { SourceFile, TopicDetail } from '../src/shared/topics-contract.ts';
import { COMPILE_SCREEN_MESSAGES, CompileScreen, STAGE_LABEL } from '../src/renderer/compile-screen.ts';

const HTML = readFileSync(new URL('../src/renderer/index.html', import.meta.url), 'utf8');

const settle = async () => {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

function topic(name: string, mode: TopicDetail['mode'], sources: { pro?: SourceFile[]; con?: SourceFile[] } = {}): TopicDetail {
  return {
    name,
    mode,
    compiled: { pro: false, con: false },
    lastCompiled: null,
    debates: 0,
    busy: false,
    sides: {
      pro: { compiled: false, pages: [], sources: sources.pro ?? [] },
      con: { compiled: false, pages: [], sources: sources.con ?? [] },
    },
  };
}

function setup() {
  const dom = new JSDOM(HTML);
  const doc = dom.window.document;
  const calls: Array<[IpcChannel, unknown[]]> = [];
  let emit: (payload: unknown) => void = () => {};
  let finish: (result: CompileResult) => void = () => {};
  const replies: Partial<Record<IpcChannel, unknown>> = {};
  const invoke = async (channel: IpcChannel, ...args: unknown[]): Promise<unknown> => {
    calls.push([channel, args]);
    if (channel === IPC_CHANNELS.compileStart) return new Promise((resolve) => (finish = resolve));
    if (channel in replies) return replies[channel];
    throw new Error(`unexpected ${channel}`);
  };
  const api = createRendererApi(invoke, {
    pathForFile: (file) => `C:\\Users\\owner\\${file.name}`,
    subscribe: (_channel, handler) => {
      emit = handler;
      return () => {};
    },
  });
  const compiled: string[] = [];
  const changed: string[] = [];
  const settingsOpened: boolean[] = [];
  const screen = new CompileScreen({
    document: doc,
    api,
    onCompiled: (name) => void compiled.push(name),
    onSourcesChanged: (name) => void changed.push(name),
    openSettings: () => void settingsOpened.push(true),
  });
  screen.setKeyConfigured(true);
  const $ = <T extends Element = HTMLElement>(id: string) => doc.getElementById(id) as unknown as T;
  const text = (id: string) => ($(id).textContent ?? '').trim();
  const drop = (side: 'pro' | 'con', files: Array<{ name: string }>) => {
    const event = new dom.window.Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: { files } });
    $(`drop-zone-${side}`).dispatchEvent(event);
    return event;
  };
  return { dom, doc, screen, calls, replies, emit: (p: unknown) => emit(p), finish: (r: CompileResult) => finish(r), compiled, changed, settingsOpened, $, text, drop };
}

describe('Sources and building screen', () => {
  it('lists manual sources with remove buttons and explains why Build is off', async () => {
    const { screen, $, text, doc, settingsOpened } = setup();
    screen.show(topic('remote-work', 'manual'));
    assert.equal($('compile-manual').hidden, false);
    assert.equal($('compile-auto').hidden, true);
    assert.equal($<HTMLButtonElement>('compile-start').disabled, true);
    assert.equal(text('compile-blocked'), COMPILE_SCREEN_MESSAGES.noSources);

    screen.show(topic('remote-work', 'manual', { pro: [{ filename: 'notes.md', size: 2048 }] }));
    assert.equal($<HTMLButtonElement>('compile-start').disabled, false);
    assert.equal($('compile-blocked').hidden, true);
    const items = [...doc.querySelectorAll('#sources-pro li')];
    assert.equal(items.length, 1);
    assert.equal(items[0]!.querySelector('.source-name')!.textContent, 'notes.md');
    assert.equal(items[0]!.querySelector('.source-size')!.textContent, '2.0 KB');
    assert.equal(items[0]!.querySelector('button')!.getAttribute('aria-label'), 'Remove notes.md');

    assert.equal($('compile-open-settings').hidden, true);
    screen.setKeyConfigured(false);
    assert.equal($<HTMLButtonElement>('compile-start').disabled, true);
    assert.equal(text('compile-blocked'), COMPILE_SCREEN_MESSAGES.noKey);
    assert.equal(screen.blockedReason(), COMPILE_SCREEN_MESSAGES.noKey);
    // With no key, the screen offers the way to add one.
    assert.equal($('compile-open-settings').hidden, false);
    $<HTMLButtonElement>('compile-open-settings').click();
    assert.deepEqual(settingsOpened, [true]);
    screen.setKeyConfigured(true);
    screen.setOnline(false);
    assert.equal($<HTMLButtonElement>('compile-start').disabled, true);
    assert.equal(text('compile-blocked'), COMPILE_SCREEN_MESSAGES.offline);
    assert.equal($('compile-open-settings').hidden, true);
    screen.setOnline(true);
    assert.equal(screen.blockedReason(), null);
    // Sources can still be added offline.
    assert.equal($<HTMLButtonElement>('choose-pro').disabled, false);
  });

  it('notes the 12,000-character limit when a side has more, and that .url pages count', () => {
    const { screen, $, text } = setup();
    screen.show(topic('t', 'manual', { pro: [{ filename: 'a.md', size: 9000 }, { filename: 'b.md', size: 4000 }], con: [{ filename: 'l.url', size: 40 }] }));
    assert.equal($('truncation-pro').hidden, false);
    assert.match(text('truncation-pro'), /more than 12,000 characters/);
    assert.equal(text('truncation-con'), COMPILE_SCREEN_MESSAGES.urlNote);
  });

  it('a drop sends the files to main and lists the ones refused with a plain reason', async () => {
    const { dom, screen, calls, replies, drop, doc, text, changed } = setup();
    screen.show(topic('remote-work', 'manual'));
    replies[IPC_CHANNELS.sourcesAdd] = {
      found: true,
      added: [{ filename: 'notes.md', size: 10 }],
      rejected: [{ name: 'folder', reason: 'directory' }, { name: '<img src=x onerror=alert(1)>.pdf', reason: 'extension' }],
    };
    const event = drop('pro', [{ name: 'notes.md' }, { name: 'folder' }, { name: '<img src=x onerror=alert(1)>.pdf' }]);
    assert.equal(event.defaultPrevented, true);
    await settle();
    assert.deepEqual(calls[0], [IPC_CHANNELS.sourcesAdd, ['remote-work', 'pro', ['C:\\Users\\owner\\notes.md', 'C:\\Users\\owner\\folder', 'C:\\Users\\owner\\<img src=x onerror=alert(1)>.pdf']]]);
    assert.equal(text('drop-message-pro'), 'Added 1 file. 2 files were not added:');
    const refused = [...doc.querySelectorAll('#drop-rejected-pro li')].map((li) => li.textContent);
    assert.deepEqual(refused, [`folder: ${SOURCE_REJECTION_MESSAGES.directory}`, `<img src=x onerror=alert(1)>.pdf: ${SOURCE_REJECTION_MESSAGES.extension}`]);
    assert.equal(doc.querySelector('img'), null, 'names are text, never markup');
    assert.deepEqual(changed, ['remote-work']);

    drop('con', []);
    await settle();
    assert.equal(text('drop-message-con'), COMPILE_SCREEN_MESSAGES.noFilesDropped);
    // A drop outside the zones never lets the window open the file.
    const stray = new dom.window.Event('drop', { cancelable: true });
    doc.dispatchEvent(stray);
    assert.equal(stray.defaultPrevented, true);
  });

  it('removes a source and asks the library to refresh', async () => {
    const { screen, calls, replies, doc, text, changed } = setup();
    screen.show(topic('t', 'manual', { con: [{ filename: 'x.txt', size: 1 }] }));
    replies[IPC_CHANNELS.sourcesRemove] = { found: true, removed: true };
    (doc.querySelector('#sources-con button') as HTMLButtonElement).click();
    await settle();
    assert.deepEqual(calls.at(-1), [IPC_CHANNELS.sourcesRemove, ['t', 'con', 'x.txt']]);
    assert.equal(text('drop-message-con'), 'Removed x.txt.');
    assert.deepEqual(changed, ['t']);
  });

  it('shows a live step log and per-side progress, cancels, and reports what was kept', async () => {
    const { screen, calls, replies, emit, finish, $, text, doc, compiled } = setup();
    screen.show(topic('remote-work', 'manual', { pro: [{ filename: 'a.md', size: 10 }] }));
    $<HTMLButtonElement>('compile-start').click();
    await settle();
    assert.deepEqual(calls[0], [IPC_CHANNELS.compileStart, ['remote-work', { mode: 'manual', proStance: null, conStance: null }]]);
    assert.equal($('compile-start').hidden, true);
    assert.equal($('compile-cancel').hidden, false);
    assert.equal($('compile-progress').hidden, false);
    assert.equal(text('compile-result'), COMPILE_SCREEN_MESSAGES.running);
    assert.equal($<HTMLButtonElement>('choose-pro').disabled, true);

    emit({ topic: 'remote-work', kind: 'stage', side: 'pro', name: 'compile', message: 'Compiling wiki from 1 source(s)...' });
    // The side's progress line names the stage plainly; the step log keeps the core's text.
    assert.equal(text('progress-text-pro'), STAGE_LABEL['compile']);
    emit({ topic: 'remote-work', kind: 'progress', side: 'pro', name: 'compile', current: 2, total: 5 });
    emit({ topic: 'remote-work', kind: 'progress', side: 'pro', name: 'articles', current: 1, total: 3 });
    emit({ topic: 'remote-work', kind: 'warning', side: 'con', message: 'could not fetch https://evil.test/<script>alert(1)</script>' });
    emit({ topic: 'other-topic', kind: 'stage', side: 'pro', name: 'compile', message: 'not for this topic' });
    assert.equal($<HTMLProgressElement>('progress-pro').value, 2);
    assert.equal(text('progress-text-pro'), 'Step 2 of 5: wrote article 1 of 3');
    const log = [...doc.querySelectorAll('#compile-log li')].map((li) => li.textContent);
    assert.deepEqual(log, ['Side A: Compiling wiki from 1 source(s)...', 'Side B: Warning: could not fetch https://evil.test/<script>alert(1)</script>']);
    assert.equal(doc.querySelector('#compile-log script'), null);

    emit({ topic: 'remote-work', kind: 'stage', side: 'pro', name: 'done', message: 'Done.' });
    assert.equal($<HTMLProgressElement>('progress-pro').value, 5);
    replies[IPC_CHANNELS.compileCancel] = { cancelling: true };
    $<HTMLButtonElement>('compile-cancel').click();
    await settle();
    assert.deepEqual(calls.at(-1), [IPC_CHANNELS.compileCancel, ['remote-work']]);
    assert.equal(text('compile-result'), COMPILE_SCREEN_MESSAGES.cancelling);
    assert.equal($<HTMLButtonElement>('compile-cancel').disabled, true);

    const message = `${COMPILE_MESSAGES.cancelled} The Side A wiki had already been rebuilt; the Side B wiki was kept as it was.`;
    finish({ ok: false, reason: 'cancelled', message, replaced: ['pro'], sides: null } as CompileResult);
    await settle();
    assert.equal(text('compile-result'), message);
    assert.equal($('compile-result').dataset['tone'], 'info');
    assert.equal(text('progress-text-con'), 'Cancelled: the previous wiki was kept');
    assert.equal($('compile-start').hidden, false);
    assert.deepEqual(compiled, ['remote-work']);
  });

  it('auto mode sends the stances and shows the zero-results message', async () => {
    const { screen, calls, finish, $, text } = setup();
    screen.show(topic('ai-rules', 'auto'));
    assert.equal($('compile-auto').hidden, false);
    assert.equal($('compile-manual').hidden, true);
    assert.equal($('side-name-pro').tagName, 'TEXTAREA');
    $<HTMLTextAreaElement>('side-name-pro').value = '  regulation protects people ';
    $<HTMLButtonElement>('compile-start').click();
    await settle();
    assert.deepEqual(calls[0], [IPC_CHANNELS.compileStart, ['ai-rules', { mode: 'auto', proStance: 'regulation protects people', conStance: null }]]);
    finish({ ok: false, reason: 'no_search_results', message: COMPILE_MESSAGES.no_search_results, replaced: [], sides: { pro: 'no_search_results', con: 'no_search_results' } } as CompileResult);
    await settle();
    assert.equal(text('compile-result'), COMPILE_MESSAGES.no_search_results);
    assert.equal($('compile-result').dataset['tone'], 'error');
  });

  it('names Build in plain words and fills the side descriptions the start screen asked for', async () => {
    const { screen, calls, $, text } = setup();
    screen.show(topic('fresh', 'manual', { pro: [{ filename: 'a.md', size: 1 }] }));
    assert.equal(text('compile-start'), COMPILE_SCREEN_MESSAGES.build);
    screen.show({ ...topic('built', 'manual', { pro: [{ filename: 'a.md', size: 1 }] }), compiled: { pro: true, con: false } });
    assert.equal(text('compile-start'), COMPILE_SCREEN_MESSAGES.rebuild);
    screen.show(topic('web', 'auto'));
    assert.equal(text('compile-start'), COMPILE_SCREEN_MESSAGES.buildAuto);
    screen.setSideDescriptions('web', 'it saves commuting time', null);
    assert.equal($<HTMLTextAreaElement>('side-name-pro').value, 'it saves commuting time');
    assert.equal($<HTMLTextAreaElement>('side-name-con').value, '');
    // The scripted compile never ends in this test; only the request matters.
    void screen.start();
    await settle();
    assert.deepEqual(calls[0], [IPC_CHANNELS.compileStart, ['web', { mode: 'auto', proStance: 'it saves commuting time', conStance: null }]]);
  });

  it('keeps side descriptions with the topic they were typed for', async () => {
    const { screen, calls, $ } = setup();
    screen.show(topic('first', 'auto'));
    const pro = $<HTMLTextAreaElement>('side-name-pro');
    pro.value = 'cities should ban cars';
    pro.dispatchEvent(new pro.ownerDocument.defaultView!.Event('input'));
    screen.show(topic('second', 'auto'));
    assert.equal(pro.value, '');
    void screen.start();
    await settle();
    assert.deepEqual(calls.at(-1), [IPC_CHANNELS.compileStart, ['second', { mode: 'auto', proStance: null, conStance: null }]]);
    screen.show(topic('first', 'auto'));
    assert.equal(pro.value, 'cities should ban cars');
    // Filled for a topic that is not shown, the fields stay as they are until it is.
    screen.setSideDescriptions('third', 'a', 'b');
    assert.equal(pro.value, 'cities should ban cars');
    screen.show(topic('third', 'auto'));
    assert.equal(pro.value, 'a');
    assert.equal($<HTMLTextAreaElement>('side-name-con').value, 'b');
  });

  it('a partial success names the side that was skipped', async () => {
    const { screen, finish, $, text } = setup();
    screen.show(topic('t', 'manual', { pro: [{ filename: 'a.md', size: 1 }] }));
    $<HTMLButtonElement>('compile-start').click();
    await settle();
    finish({ ok: true, sides: { pro: 'compiled', con: 'no_sources' } });
    await settle();
    assert.match(text('compile-result'), /^Built, with one side skipped\. Side B: Skipped: no source files\.$/);
  });

  it('a never-compiled topic offers both modes, and a running compile survives switching topics', async () => {
    const { dom, screen, emit, $, doc, text } = setup();
    screen.show(topic('fresh', null));
    assert.equal($('compile-mode-choice').hidden, false);
    assert.equal($('compile-auto').hidden, false);
    const manual = doc.querySelector('input[name="compile-mode"][value="manual"]') as HTMLInputElement;
    manual.checked = true;
    manual.dispatchEvent(new dom.window.Event('change'));
    assert.equal($('compile-manual').hidden, false);

    screen.show(topic('busy-one', 'auto'));
    $<HTMLButtonElement>('compile-start').click();
    await settle();
    emit({ topic: 'busy-one', kind: 'stage', side: 'pro', name: 'queries', message: 'Generating search queries...' });
    screen.show(topic('fresh', null));
    assert.equal($('compile-start').hidden, false, 'another topic can still compile');
    assert.equal(doc.querySelectorAll('#compile-log li').length, 0);
    assert.equal($('compile-manual').hidden, false, 'the chosen mode is remembered');
    screen.show(topic('busy-one', 'auto'));
    assert.equal($('compile-cancel').hidden, false);
    assert.deepEqual([...doc.querySelectorAll('#compile-log li')].map((li) => li.textContent), ['Side A: Generating search queries...']);
    assert.equal(text('progress-text-pro'), STAGE_LABEL['queries']);
    assert.equal(screen.isRunning('BUSY-ONE'), true);
  });
});
