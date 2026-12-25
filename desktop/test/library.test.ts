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
import { DEFAULT_LAYOUT, Library, LIBRARY_MESSAGES } from '../src/renderer/library.ts';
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
function fixtureInvoke(options: { failList?: boolean; failPage?: string } = {}) {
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
  const library = new Library({
    document: doc,
    api,
    renderer: createWikiRenderer(dom.window as never),
    storage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => void storage.set(k, v) },
    onTopicShown: (topic) => void shown.push(topic?.name ?? null),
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
  return { dom, doc, library, calls, opened, $, $$, click, storage };
}

describe('topic library (renderer, jsdom)', () => {
  it('lists CLI topics with mode badge, last compiled and lint dot', async () => {
    const { library, $$ } = mount();
    await library.reload();
    await settle();
    const rows = $$('.topic-item').map((item) => [
      item.querySelector('.topic-name')?.textContent,
      item.querySelector('.badge')?.textContent,
      item.querySelector('.topic-compiled')?.textContent,
      item.querySelector('.lint-dot')?.getAttribute('data-state'),
    ]);
    assert.deepEqual(rows, [
      ['ai-regulation', 'Auto', 'Compiled 2026-04-09', 'pass'],
      ['fresh-topic', 'Manual', 'Not compiled', 'none'],
      ['remote-work', 'Manual', 'Compiled 2026-04-09', 'fail'],
    ]);
    assert.equal($$('.lint-dot')[2]!.getAttribute('aria-label'), 'Wiki check found 1 issue');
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

  it('new-topic dialog rejects invalid and Windows reserved names with the core message', async () => {
    const { library, $, click, doc, dom, calls } = mount();
    await library.reload();
    click($('#new-topic'));
    const dialog = $('#new-topic-dialog')!;
    assert.ok(dialog.hasAttribute('open'));
    const input = $('#new-topic-name') as HTMLInputElement;
    const message = $('#new-topic-message')!;
    const create = $('#new-topic-create') as HTMLButtonElement;
    const type = (value: string) => {
      input.value = value;
      input.dispatchEvent(new dom.window.Event('input'));
    };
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
    assert.ok(dialog.hasAttribute('open'));

    type('  Space Policy ');
    (doc.querySelector('input[name="mode"][value="auto"]') as HTMLInputElement).checked = true;
    doc.getElementById('new-topic-form')!.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await settle();
    assert.equal(dialog.hasAttribute('open'), false);
    const createCall = calls.filter(([c]) => c === IPC_CHANNELS.topicsCreate).at(-1);
    assert.deepEqual(createCall?.[1], ['Space Policy', 'auto']);
    assert.equal(library.selectedTopic, 'Space Policy');
    assert.ok($('.topic-item[data-topic="Space Policy"][aria-current="true"]'));
  });

  it('switches between the Both sides, Wiki and Sources and Compile tabs and tells the tab which topic is open', async () => {
    const shown: Array<string | null> = [];
    const { library, $, click, calls } = mount({}, new Map(), shown);
    await library.reload();
    await library.openTopic('remote-work');
    await settle();
    // A topic opens on the Both sides view.
    assert.equal(library.section, 'overview');
    assert.equal($('#overview-tab-panel')!.hidden, false);
    assert.equal($('#wiki-tab-panel')!.hidden, true);
    click($('#tab-wiki'));
    assert.equal(library.section, 'wiki');
    assert.equal($('#overview-tab-panel')!.hidden, true);
    assert.equal($('#compile-tab-panel')!.hidden, true);
    click($('#tab-compile'));
    assert.equal(library.section, 'compile');
    assert.equal($('#compile-tab-panel')!.hidden, false);
    assert.equal($('#wiki-tab-panel')!.hidden, true);
    assert.equal($('#tab-compile')!.getAttribute('aria-selected'), 'true');
    assert.equal($('#tab-wiki')!.tabIndex, -1);
    // null while the topic loads, then the topic.
    assert.deepEqual(shown, [null, 'remote-work']);
    click($('#tab-debates'));
    assert.equal(library.section, 'debates');
    assert.equal($('#debates-tab-panel')!.hidden, false);
    assert.equal($('#compile-tab-panel')!.hidden, true);
    // Arrow keys move through the five tabs and wrap around.
    const key = (target: Element, k: string) => target.dispatchEvent(new (target.ownerDocument.defaultView!.KeyboardEvent)('keydown', { key: k, bubbles: true }));
    key($('#tab-debates')!, 'ArrowRight');
    assert.equal(library.section, 'health');
    key($('#tab-health')!, 'ArrowRight');
    assert.equal(library.section, 'overview');
    key($('#tab-overview')!, 'ArrowRight');
    assert.equal(library.section, 'wiki');
    key($('#tab-wiki')!, 'ArrowLeft');
    assert.equal(library.section, 'overview');
    key($('#tab-overview')!, 'ArrowLeft');
    assert.equal(library.section, 'health');
    key($('#tab-health')!, 'ArrowLeft');
    assert.equal(library.section, 'debates');
    key($('#tab-debates')!, 'ArrowLeft');
    assert.equal(library.section, 'compile');

    // Refreshing after a source change reloads only the topic's details, not its pages.
    const before = calls.filter(([channel]) => channel === IPC_CHANNELS.topicsReadPage).length;
    await library.refreshTopic('remote-work');
    assert.deepEqual(shown, [null, 'remote-work', 'remote-work']);
    assert.equal(calls.filter(([channel]) => channel === IPC_CHANNELS.topicsReadPage).length, before);
    await library.refreshTopic('another-topic');
    assert.equal(shown.length, 3, 'only the open topic is refreshed');
  });

  it('switches between side-by-side and tabs and remembers the choice', async () => {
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
