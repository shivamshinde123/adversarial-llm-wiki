import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { JSDOM } from 'jsdom';
import { createRendererApi, type WikiApi } from '../src/shared/renderer-api.ts';
import { IPC_CHANNELS, type IpcChannel } from '../src/shared/ipc-contract.ts';
import {
  validateTopicName,
  type TopicDetail,
  type TopicSummary,
  type WikiSide,
} from '../src/shared/topics-contract.ts';
import { DEFAULT_LAYOUT, Library, LIBRARY_MESSAGES, type CreatedTopic } from '../src/renderer/library.ts';
import { createWikiRenderer, routeLinkClick } from '../src/renderer/wiki-markdown.ts';
import { materializeCliTopics } from './fixtures/cli-topics.ts';

const HTML = readFileSync(new URL('../src/renderer/index.html', import.meta.url), 'utf8');
const TOPICS = materializeCliTopics();

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await flush();
}

function pagesOf(dir: string): string[] {
  try {
    return readdirSync(dir).filter((f) => f.endsWith('.md') && !f.startsWith('.')).sort();
  } catch {
    return [];
  }
}

/** Answers the topic channels from the fixture folder, as main + helper would after parsing. */
function fixtureInvoke(options: { failList?: boolean; failPage?: string; list?: TopicSummary[] } = {}) {
  const calls: Array<[IpcChannel, unknown[]]> = [];
  const created: TopicSummary[] = [];
  const summary = (name: string): TopicSummary => {
    const dir = path.join(TOPICS, name);
    const compiled = { pro: pagesOf(path.join(dir, 'wiki', 'pro')).includes('index.md'), con: pagesOf(path.join(dir, 'wiki', 'con')).includes('index.md') };
    let mode: TopicSummary['mode'] = null;
    try {
      if (statSync(path.join(dir, 'raw')).isDirectory()) mode = 'manual';
    } catch {
      mode = compiled.pro ? 'auto' : null;
    }
    return { name, mode, compiled, lastCompiled: compiled.pro ? '2026-04-09T08:00:00Z' : null, debates: 0, busy: false };
  };
  const invoke = async (channel: IpcChannel, ...args: unknown[]): Promise<unknown> => {
    calls.push([channel, args]);
    switch (channel) {
      case IPC_CHANNELS.topicsList:
        if (options.failList) throw new Error('The request could not be completed');
        if (options.list) return { topics: options.list };
        return { topics: [...readdirSync(TOPICS).sort().map(summary), ...created] };
      case IPC_CHANNELS.topicsGet: {
        const name = String(args[0]);
        const fresh = created.find((t) => t.name === name);
        if (fresh) return { found: true, topic: { ...fresh, sides: { pro: { compiled: false, pages: [] }, con: { compiled: false, pages: [] } } } };
        if (!readdirSync(TOPICS).includes(name)) return { found: false };
        const s = summary(name);
        const side = (sd: WikiSide) => ({ compiled: s.compiled[sd], pages: pagesOf(path.join(TOPICS, name, 'wiki', sd)), sources: [] });
        return { found: true, topic: { ...s, sides: { pro: side('pro'), con: side('con') } } satisfies TopicDetail };
      }
      case IPC_CHANNELS.topicsReadPage: {
        const [topic, side, page] = args as [string, WikiSide, string];
        if (page === options.failPage) throw new Error('The request could not be completed');
        try {
          const content = readFileSync(path.join(TOPICS, topic, 'wiki', side, page), 'utf8');
          return { found: true, page: { side, name: page, content, modified: '2026-04-09T08:00:00Z' } };
        } catch {
          return { found: false };
        }
      }
      case IPC_CHANNELS.topicsLint: {
        const name = String(args[0]);
        const failing = name === 'remote-work';
        const details = failing ? [{ message: 'Broken link in talent-pool.md: [[Missing Concept]]', page: 'talent-pool.md' }] : [];
        return { found: true, passed: !failing, pro: { passed: !failing, issues: details.length, details }, con: { passed: true, issues: 0, details: [] } };
      }
      case IPC_CHANNELS.topicsCreate: {
        // The main process answers rule-breaking names with the core's message.
        const check = validateTopicName(args[0]);
        if (!check.ok) return { created: false, reason: 'invalid_name', message: check.message };
        if (readdirSync(TOPICS).some((t) => t.toLowerCase() === check.name.toLowerCase())) {
          return { created: false, reason: 'exists', message: `Topic '${check.name}' already exists.` };
        }
        const topic: TopicSummary = { name: check.name, mode: null, compiled: { pro: false, con: false }, lastCompiled: null, debates: 0, busy: false };
        created.push(topic);
        return { created: true, topic };
      }
      default:
        throw new Error(`unexpected channel ${channel}`);
    }
  };
  return { calls, invoke };
}

function mount(options: Parameters<typeof fixtureInvoke>[0] = {}, storage: Map<string, string> = new Map(), shown: Array<string | null> = []) {
  const dom = new JSDOM(HTML, { url: 'app://wiki/index.html' });
  const doc = dom.window.document;
  doc.getElementById('home-view')!.hidden = false;
  const { calls, invoke } = fixtureInvoke(options);
  const api: WikiApi = createRendererApi(invoke);
  const opened: string[] = [];
  const created: CreatedTopic[] = [];
  const library = new Library({
    document: doc,
    api,
    renderer: createWikiRenderer(dom.window as never),
    storage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => void storage.set(k, v) },
    onTopicShown: (topic) => void shown.push(topic?.name ?? null),
    onCreated: (topic) => void created.push(topic),
  });
  doc.addEventListener('click', (event) => {
    routeLinkClick(event, { openPage: (side, page) => void library.openPage(side, page), openExternal: (url) => opened.push(url) });
  });
  const $ = (selector: string) => doc.querySelector(selector) as HTMLElement | null;
  const $$ = (selector: string) => [...doc.querySelectorAll(selector)] as HTMLElement[];
  const click = (element: Element | null) => {
    assert.ok(element, 'element to click');
    element.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  };
  return { dom, doc, library, calls, opened, created, $, $$, click, storage };
}

describe('topic library (renderer, jsdom)', () => {
  it('lists topics most recently built first, each with its state in plain words', async () => {
    const { library, $$ } = mount();
    await library.reload();
    await settle();
    const rows = $$('.topic-item').map((item) => [
      item.querySelector('.topic-name')?.textContent,
      item.querySelector('.topic-state')?.textContent,
      item.querySelector('.topic-state')?.getAttribute('data-check'),
    ]);
    assert.deepEqual(rows, [
      ['ai-regulation', 'From the web · Built Apr 9, 2026 · No issues found', 'pass'],
      ['remote-work', 'From your files · Built Apr 9, 2026 · 1 issue to check', 'fail'],
      ['fresh-topic', 'From your files · Not built yet', 'none'],
    ]);
    // No sidebar, dots or badges: the start screen holds the list.
    assert.equal($$('.lint-dot, .badge, .sidebar, .tab-strip, dialog').length, 0);
  });

  it('says when a topic is being built, has one side missing, or has debates', async () => {
    const list: TopicSummary[] = [
      { name: 'busy', mode: 'auto', compiled: { pro: true, con: true }, lastCompiled: '2026-05-01T08:00:00Z', debates: 0, busy: true },
      { name: 'half', mode: 'manual', compiled: { pro: true, con: false }, lastCompiled: '2026-04-30T08:00:00Z', debates: 2, busy: false },
      { name: 'new', mode: null, compiled: { pro: false, con: false }, lastCompiled: null, debates: 0, busy: false },
    ];
    const { library, $$ } = mount({ list });
    await library.reload();
    await settle();
    assert.deepEqual(
      $$('.topic-state').map((e) => e.textContent),
      ['From the web · Building now', 'From your files · Built Apr 30, 2026 · Side B not built yet · No issues found · 2 debates', 'Not built yet'],
    );
  });

  it('opens a topic at each side’s index and follows [[wiki-links]] inside the app', async () => {
    const { library, $, click, dom, calls } = mount();
    await library.reload();
    click($('.topic-item[data-topic="remote-work"]'));
    await settle();
    assert.equal($('#topic-title')?.textContent, 'remote-work');
    assert.equal(library.currentPage('pro'), 'index.md');
    assert.equal(library.currentPage('con'), 'index.md');
    assert.match($('#wiki-content-pro h1')?.textContent ?? '', /Pro Wiki Index/);

    click($('#wiki-content-pro a[data-wiki-page="talent-pool.md"]'));
    await settle();
    assert.equal(library.currentPage('pro'), 'talent-pool.md');
    assert.equal(library.currentPage('con'), 'index.md', 'the other side is untouched');
    assert.equal($('#wiki-content-pro h1')?.textContent, 'Talent Pool');
    assert.equal($('#wiki-content-pro .wiki-link-missing')?.textContent, 'Missing Concept');
    assert.equal(dom.window.location.href, 'app://wiki/index.html', 'the window never navigated');

    click($('#wiki-nav-pro .link-button'));
    await settle();
    assert.equal(library.currentPage('pro'), 'index.md');

    // productivity-gains.md says [[Commute Savings]], which resolves by slug as the core lint does.
    click($('#wiki-content-pro a[data-wiki-page="productivity-gains.md"]'));
    await settle();
    const link = $('#wiki-content-pro a[data-wiki-page="commute-savings.md"]');
    assert.equal(link?.textContent, 'Commute Savings');
    click(link);
    await settle();
    assert.equal(library.currentPage('pro'), 'commute-savings.md');
    assert.equal($('#wiki-nav-pro .crumb-current')?.textContent, 'commute-savings');
    const reads = calls.filter(([c]) => c === IPC_CHANNELS.topicsReadPage).map(([, a]) => a.join('/'));
    assert.ok(reads.includes('remote-work/pro/commute-savings.md'));
  });

  it('shows frontmatter sources as confirmed external links and keeps bad schemes as text', async () => {
    const { library, $, $$, click, opened } = mount();
    await library.reload();
    await library.openTopic('ai-regulation');
    await library.openPage('con', 'prompt-injection-test.md');
    const sources = $('#wiki-sources-con')!;
    assert.equal(sources.hidden, false);
    const items = $$('#wiki-sources-list-con li').map((li) => [li.firstElementChild?.tagName, li.textContent]);
    assert.deepEqual(items, [
      ['A', 'https://example.net/innovation-cost'],
      ['SPAN', 'javascript:alert(1)'],
      ['SPAN', 'file:///C:/Windows/win.ini'],
    ]);
    click($('#wiki-sources-list-con a'));
    assert.deepEqual(opened, ['https://example.net/innovation-cost'], 'only through the main-process opener');
    // The article body itself is inert.
    const content = $('#wiki-content-con')!;
    assert.equal(content.querySelectorAll('script, img, iframe, svg, style, form').length, 0);
    for (const el of content.querySelectorAll('*')) {
      for (const attr of el.getAttributeNames()) assert.doesNotMatch(attr, /^on|^style$|^src$/i);
    }
    for (const anchor of content.querySelectorAll('a:not([data-wiki-page])')) {
      click(anchor);
    }
    assert.deepEqual(
      opened,
      ['https://example.net/innovation-cost', 'https://evil.example/', 'https://example.com/autolink', 'https://evil.example/', 'https://evil.example/bg'],
      'only http(s) URLs reached the opener, each still subject to the confirmation in main',
    );
  });

  it('opens log.md in a collapsible panel only when asked', async () => {
    const { library, $, dom, calls } = mount();
    await library.reload();
    await library.openTopic('remote-work');
    const log = $('#wiki-log-pro') as HTMLDetailsElement;
    assert.equal(log.hidden, false);
    assert.equal(log.open, false);
    assert.equal(calls.some(([c, a]) => c === IPC_CHANNELS.topicsReadPage && a[2] === 'log.md'), false);
    log.open = true;
    log.dispatchEvent(new dom.window.Event('toggle'));
    await settle();
    assert.match($('#wiki-log-content-pro')?.textContent ?? '', /Compilation Log — remote-work \(pro\)/);
  });

  it('shows empty states for an uncompiled topic and an empty workspace', async () => {
    const { library, $ } = mount();
    await library.reload();
    await library.openTopic('fresh-topic');
    assert.equal($('#wiki-status-pro')?.textContent, LIBRARY_MESSAGES.notCompiled('pro'));
    assert.equal($('#wiki-status-con')?.textContent, LIBRARY_MESSAGES.notCompiled('con'));
    assert.equal(($('#wiki-log-pro') as HTMLElement).hidden, true);
    assert.equal($('#topic-empty')?.hidden, true);
  });

  it('shows error states with a retry for a failed list, and an error for a failed page', async () => {
    const failing = mount({ failList: true });
    await failing.library.reload();
    assert.equal(failing.$('#topics-status')?.textContent, LIBRARY_MESSAGES.topicsFailed);
    assert.equal(failing.$('#topics-status')?.dataset['tone'], 'error');
    assert.equal(failing.$('#topics-retry')?.hidden, false);

    const { library, $ } = mount({ failPage: 'index.md' });
    await library.reload();
    await library.openTopic('remote-work');
    assert.equal($('#wiki-status-pro')?.textContent, LIBRARY_MESSAGES.pageFailed);
    await library.openPage('pro', 'missing.md');
    assert.equal($('#wiki-status-pro')?.textContent, LIBRARY_MESSAGES.pageGone);
    await library.openTopic('no-such-topic');
    assert.equal($('#topic-empty')?.textContent, LIBRARY_MESSAGES.topicGone);
  });

  it('the start form rejects invalid and Windows reserved names with the core message', async () => {
    const { library, $, doc, dom, calls } = mount();
    await library.reload();
    assert.equal($('#start-view')!.hidden, false);
    assert.equal($('#start-title')!.textContent, 'What are you deciding?');
    const input = $('#new-topic-name') as HTMLInputElement;
    const message = $('#new-topic-message')!;
    const create = $('#new-topic-create') as HTMLButtonElement;
    const type = (value: string) => {
      input.value = value;
      input.dispatchEvent(new dom.window.Event('input'));
    };
    assert.equal(create.disabled, true, 'nothing to send yet');
    for (const [name, expected] of [
      ['CON', "topic 'CON' uses a name reserved by Windows (CON, PRN, AUX, NUL, COM1-COM9, LPT1-LPT9); choose another name"],
      ['lpt1.md', "topic 'lpt1.md' uses a name reserved by Windows (CON, PRN, AUX, NUL, COM1-COM9, LPT1-LPT9); choose another name"],
      ['a/b', 'topic must not contain path separators'],
      ['bad:name', 'topic must not contain any of these characters: : * ? " < > | (found: :)'],
      ['trailing.', 'topic must not end with a dot or a space'],
      ['..', "topic must not be '.' or '..'"],
      ['   ', 'topic must not be empty'],
    ] as const) {
      type(name);
      assert.equal(message.textContent, expected, name);
      assert.equal(create.disabled, true, name);
      assert.equal(input.getAttribute('aria-invalid'), 'true');
    }
    assert.equal(calls.some(([c]) => c === IPC_CHANNELS.topicsCreate), false, 'nothing was sent');

    // A duplicate passes the local rules; the reply carries the core's message.
    type('Remote-Work');
    assert.equal(create.disabled, false);
    doc.getElementById('new-topic-form')!.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await settle();
    assert.equal(message.textContent, "Topic 'Remote-Work' already exists.");
    assert.equal($('#start-view')!.hidden, false);
  });

  it('starts web research with optional sides, or a topic from your own files', async () => {
    const { library, $, doc, dom, calls, created } = mount();
    await library.reload();
    const input = $('#new-topic-name') as HTMLInputElement;
    const create = $('#new-topic-create') as HTMLButtonElement;
    const submit = async () => {
      doc.getElementById('new-topic-form')!.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
      await settle();
    };
    // Web research is the first choice, with optional side descriptions.
    assert.equal((doc.querySelector('input[name="mode"][value="auto"]') as HTMLInputElement).checked, true);
    assert.equal($('#new-topic-sides')!.hidden, false);
    assert.equal(create.textContent, LIBRARY_MESSAGES.startAuto);
    assert.equal($('#new-topic-explain')!.textContent, LIBRARY_MESSAGES.explainAuto);

    input.value = '  Space Policy ';
    input.dispatchEvent(new dom.window.Event('input'));
    ($('#new-side-pro') as HTMLInputElement).value = 'x'.repeat(2001);
    await submit();
    assert.equal($('#new-topic-message')!.textContent, LIBRARY_MESSAGES.sideTooLong);
    assert.equal(calls.some(([c]) => c === IPC_CHANNELS.topicsCreate), false);
    ($('#new-side-pro') as HTMLInputElement).value = '  it funds research  ';
    ($('#new-side-con') as HTMLInputElement).value = '   ';
    await submit();
    assert.deepEqual(calls.filter(([c]) => c === IPC_CHANNELS.topicsCreate).at(-1)?.[1], ['Space Policy', 'auto']);
    assert.deepEqual(created, [{ name: 'Space Policy', mode: 'auto', proStance: 'it funds research', conStance: null }]);
    assert.equal(library.selectedTopic, 'Space Policy');
    assert.equal(library.showingTopic, true);
    assert.equal($('#start-view')!.hidden, true);
    assert.equal($('#topic-title')!.textContent, 'Space Policy');
    assert.ok($('.topic-item[data-topic="Space Policy"][aria-current="true"]'));
    assert.equal(input.value, '', 'the form is cleared for the next topic');

    // Own files: no side descriptions (they apply to web research only).
    library.showStart();
    const manual = doc.querySelector('input[name="mode"][value="manual"]') as HTMLInputElement;
    manual.checked = true;
    manual.dispatchEvent(new dom.window.Event('change'));
    assert.equal($('#new-topic-sides')!.hidden, true);
    assert.equal(create.textContent, LIBRARY_MESSAGES.startManual);
    input.value = 'Office Plants';
    input.dispatchEvent(new dom.window.Event('input'));
    ($('#new-side-pro') as HTMLInputElement).value = 'ignored';
    await submit();
    assert.deepEqual(calls.filter(([c]) => c === IPC_CHANNELS.topicsCreate).at(-1)?.[1], ['Office Plants', 'manual']);
    assert.deepEqual(created.at(-1), { name: 'Office Plants', mode: 'manual', proStance: null, conStance: null });
  });

  it('opens each screen of a topic in one click from Both sides, with Back, and returns to all topics', async () => {
    const shown: Array<string | null> = [];
    const { library, $, click, doc, calls } = mount({}, new Map(), shown);
    await library.reload();
    await library.openTopic('remote-work');
    await settle();
    // A topic opens on the Both sides view, with plain buttons for its other screens.
    assert.equal(library.section, 'overview');
    assert.equal($('#start-view')!.hidden, true);
    assert.equal($('#topic-view')!.hidden, false);
    assert.equal($('#overview-tab-panel')!.hidden, false);
    assert.equal($('#topic-back')!.hidden, true);
    assert.deepEqual(
      [...doc.querySelectorAll('#topic-nav button')].map((b) => b.textContent),
      ['Read both wikis', 'Sources and building', 'Past debates', 'Check for issues'],
    );
    assert.equal(doc.querySelectorAll('[role="tablist"]:not(#wiki-side-tabs)').length, 0, 'no tab strip');
    for (const [button, section, title] of [
      ['#go-wiki', 'wiki', 'Both wikis'],
      ['#go-compile', 'compile', 'Sources and building'],
      ['#go-debates', 'debates', 'Past debates'],
      ['#go-health', 'health', 'Check for issues'],
    ] as const) {
      click($(button));
      assert.equal(library.section, section);
      assert.equal($(`#${section}-tab-panel`)!.hidden, false);
      assert.equal($('#overview-tab-panel')!.hidden, true);
      assert.equal($('#topic-nav')!.hidden, true);
      assert.equal($('#topic-back')!.hidden, false);
      assert.equal(doc.activeElement?.textContent, title, 'the screen heading has the focus');
      click($('#topic-back'));
      assert.equal(library.section, 'overview');
      assert.equal(doc.activeElement, $(button), 'Back returns the focus to the button that opened the screen');
    }
    // Every screen that shows both sides names them for this topic.
    assert.equal($('#wiki-heading-pro')!.textContent, 'Side A, for remote-work');
    assert.equal($('#health-heading-con')!.textContent, 'Side B, against remote-work');
    // null while the topic loads, then the topic.
    assert.deepEqual(shown, [null, 'remote-work']);

    // Opening another topic starts on its Both sides view; reopening the same one keeps the screen.
    library.selectSection('compile');
    await library.openTopic('remote-work');
    assert.equal(library.section, 'compile');
    await library.openTopic('ai-regulation');
    assert.equal(library.section, 'overview');
    await library.openTopic('remote-work');
    await settle();
    shown.length = 0;
    shown.push(null, 'remote-work');

    // Refreshing after a source change reloads only the topic's details, not its pages.
    const before = calls.filter(([channel]) => channel === IPC_CHANNELS.topicsReadPage).length;
    await library.refreshTopic('remote-work');
    assert.deepEqual(shown, [null, 'remote-work', 'remote-work']);
    assert.equal(calls.filter(([channel]) => channel === IPC_CHANNELS.topicsReadPage).length, before);
    await library.refreshTopic('another-topic');
    assert.equal(shown.length, 3, 'only the open topic is refreshed');

    // All topics closes the topic and shows the start screen again.
    library.showStart(true);
    assert.equal($('#start-view')!.hidden, false);
    assert.equal($('#topic-view')!.hidden, true);
    assert.equal(library.selectedTopic, null);
    assert.equal(library.showingTopic, false);
    assert.equal(shown.at(-1), null);
    assert.equal(doc.activeElement, $('#start-title'));
    assert.equal($('.topic-item[aria-current="true"]'), null);
  });

  it('switches between side by side and one at a time and remembers the choice', async () => {
    const storage = new Map<string, string>();
    const { library, $, click } = mount({}, storage);
    assert.equal(DEFAULT_LAYOUT, 'split');
    assert.equal(library.layout, 'split');
    assert.equal($('#wiki-side-tabs')?.hidden, true);
    click($('#layout-tabs'));
    assert.equal($('#wiki-panes')?.dataset['layout'], 'tabs');
    assert.equal($('#wiki-pane-pro')?.hidden, false);
    assert.equal($('#wiki-pane-con')?.hidden, true);
    click($('#wiki-tab-con'));
    assert.equal($('#wiki-pane-pro')?.hidden, true);
    assert.equal($('#wiki-pane-con')?.hidden, false);
    assert.equal(storage.get('wiki-layout'), 'tabs');
    assert.equal(mount({}, storage).library.layout, 'tabs');
  });

  it('works with no network: only topic channels are used, and nothing loads a URL', async () => {
    const { library, $$, calls, doc } = mount();
    await library.reload();
    await settle();
    for (const name of ['ai-regulation', 'remote-work']) {
      await library.openTopic(name);
    }
    await library.openPage('con', 'prompt-injection-test.md');
    const allowed: ReadonlySet<string> = new Set([
      IPC_CHANNELS.topicsList, IPC_CHANNELS.topicsGet, IPC_CHANNELS.topicsReadPage, IPC_CHANNELS.topicsLint,
    ]);
    assert.ok(calls.every(([c]) => allowed.has(c)), JSON.stringify(calls.map(([c]) => c)));
    assert.equal(doc.querySelectorAll('img, iframe, script[src^="http"], link[href^="http"], object, embed, video, audio').length, 0);
    assert.ok($$('.topic-item').length >= 3);
  });
});
