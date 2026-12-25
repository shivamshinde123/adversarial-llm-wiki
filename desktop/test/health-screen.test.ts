/**
 * The Check for issues screen under jsdom, with the library it sits in and a fake
 * `window.wiki` that answers from the lint fixture topics. Lint replies are
 * the helper's `lint.run` shape built from `lint-expected.json`, the list the
 * Python suite checks against `adversarial-wiki lint` on the same fixtures,
 * and they pass through the same renderer API parsers as in the app.
 *
 * `health-integration.test.ts` runs the same screen against the real helper.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { JSDOM } from 'jsdom';
import { IPC_CHANNELS, type IpcChannel } from '../src/shared/ipc-contract.ts';
import { createRendererApi } from '../src/shared/renderer-api.ts';
import { parseLintStatus, type TopicSummary, type WikiSide } from '../src/shared/topics-contract.ts';
import { HEALTH_MESSAGES, HealthScreen } from '../src/renderer/health-screen.ts';
import { Library } from '../src/renderer/library.ts';
import { createWikiRenderer } from '../src/renderer/wiki-markdown.ts';
import { materializeLintTopics } from './fixtures/cli-topics.ts';

const HTML = readFileSync(new URL('../src/renderer/index.html', import.meta.url), 'utf8');
const TOPICS = materializeLintTopics();

interface ExpectedIssue {
  readonly message: string;
  readonly page: string | null;
}
type Expected = Record<string, Record<WikiSide, ExpectedIssue[]>>;
const EXPECTED = JSON.parse(readFileSync(new URL('./fixtures/lint-expected.json', import.meta.url), 'utf8')) as Expected;

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await flush();
}

function pagesOf(dir: string): string[] {
  try {
    return readdirSync(dir).filter((f) => f.endsWith('.md')).sort();
  } catch {
    return [];
  }
}

/** The helper's lint.run reply for a topic, from the expected list. */
function helperLint(topic: string) {
  const sides = EXPECTED[topic]!;
  const side = (s: WikiSide) => ({ passed: sides[s].length === 0, issues: sides[s].map((i) => i.message), details: sides[s] });
  return { topic, passed: sides.pro.length === 0 && sides.con.length === 0, sides: { pro: side('pro'), con: side('con') } };
}

interface MountOptions {
  /** Makes topics:lint fail as the IPC layer does for a failed handler. */
  readonly failLint?: boolean;
  /** Topics whose lint reply says the topic is gone. */
  readonly goneLint?: ReadonlySet<string>;
  /** Holds lint replies until `release()` is called. */
  readonly holdLint?: boolean;
}

function mount(options: MountOptions = {}) {
  const dom = new JSDOM(HTML, { url: 'app://wiki/index.html' });
  const doc = dom.window.document;
  doc.getElementById('home-view')!.hidden = false;
  const calls: Array<[IpcChannel, unknown[]]> = [];
  const held: Array<() => void> = [];
  const summary = (name: string): TopicSummary => {
    const dir = path.join(TOPICS, name);
    const compiled = { pro: pagesOf(path.join(dir, 'wiki', 'pro')).includes('index.md'), con: pagesOf(path.join(dir, 'wiki', 'con')).includes('index.md') };
    let mode: TopicSummary['mode'] = 'auto';
    try {
      if (statSync(path.join(dir, 'raw')).isDirectory()) mode = 'manual';
    } catch {
      // auto
    }
    return { name, mode, compiled, lastCompiled: '2026-05-03T08:00:00Z', debates: 0, busy: false };
  };
  const invoke = async (channel: IpcChannel, ...args: unknown[]): Promise<unknown> => {
    calls.push([channel, args]);
    switch (channel) {
      case IPC_CHANNELS.topicsList:
        return { topics: readdirSync(TOPICS).sort().map(summary) };
      case IPC_CHANNELS.topicsGet: {
        const name = String(args[0]);
        const s = summary(name);
        const side = (sd: WikiSide) => {
          const pages = pagesOf(path.join(TOPICS, name, 'wiki', sd));
          return { compiled: pages.includes('index.md'), pages, sources: [] };
        };
        return { found: true, topic: { ...s, sides: { pro: side('pro'), con: side('con') } } };
      }
      case IPC_CHANNELS.topicsReadPage: {
        const [topic, side, page] = args as [string, WikiSide, string];
        try {
          const content = readFileSync(path.join(TOPICS, topic, 'wiki', side, page), 'utf8');
          return { found: true, page: { side, name: page, content, modified: '2026-05-03T08:00:00Z' } };
        } catch {
          return { found: false };
        }
      }
      case IPC_CHANNELS.topicsLint: {
        const topic = String(args[0]);
        if (options.holdLint) await new Promise<void>((resolve) => held.push(resolve));
        if (options.failLint) throw new Error('The request could not be completed');
        if (options.goneLint?.has(topic)) return { found: false };
        // The main process passes the parsed reply on; parse it as it does.
        return parseLintStatus(helperLint(topic));
      }
      default:
        // Lint needs no key and no network: nothing else may be asked.
        throw new Error(`unexpected channel ${channel}`);
    }
  };
  const api = createRendererApi(invoke);
  const renderer = createWikiRenderer(dom.window as never);
  let health: HealthScreen | null = null;
  const library = new Library({
    document: doc,
    api,
    renderer,
    onTopicShown: (topic) => health?.show(topic),
    onSectionShown: (section) => health?.setVisible(section === 'health'),
  });
  health = new HealthScreen({
    document: doc,
    api,
    openPage: (side, page) => {
      library.selectSection('wiki', true);
      library.selectTab(side);
      void library.openPage(side, page);
    },
    onChecked: (topic, status) => library.setLintStatus(topic, status),
  });
  const $ = (selector: string) => doc.querySelector(selector) as HTMLElement | null;
  const $$ = (selector: string) => [...doc.querySelectorAll(selector)] as HTMLElement[];
  const click = (element: Element | null) => {
    assert.ok(element, 'element to click');
    element.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  };
  const lintCalls = () => calls.filter(([channel]) => channel === IPC_CHANNELS.topicsLint).length;
  const release = () => {
    for (const resolve of held.splice(0)) resolve();
  };
  return { dom, doc, library, health: health!, calls, lintCalls, release, $, $$, click };
}

async function openHealth(m: ReturnType<typeof mount>, topic: string): Promise<void> {
  await m.library.reload();
  await settle();
  await m.library.openTopic(topic);
  m.click(m.$('#go-health'));
  await settle();
}

function shownIssues(m: ReturnType<typeof mount>, side: WikiSide): string[] {
  return m.$$(`#health-issues-${side} .health-issue-text`).map((e) => e.textContent ?? '');
}

describe('Health tab (renderer, jsdom)', () => {
  it('is one click from Both sides, under a plain label, with Back returning there', async () => {
    const m = mount();
    await m.library.reload();
    await m.library.openTopic('lint-clean');
    await settle();
    const go = m.$('#go-health') as HTMLButtonElement;
    assert.equal(go.textContent, 'Check for issues');
    assert.equal(m.$('#topic-nav')!.hidden, false);
    m.click(go);
    assert.equal(m.library.section, 'health');
    assert.equal(m.$('#health-tab-panel')!.hidden, false);
    assert.equal(m.$('#health-title')!.textContent, 'Check for issues');
    assert.equal(m.doc.activeElement, m.$('#health-title'), 'the screen heading takes the focus');
    assert.equal(m.$('#topic-nav')!.hidden, true);
    m.click(m.$('#topic-back'));
    assert.equal(m.library.section, 'overview');
    assert.equal(m.doc.activeElement, go, 'back on Both sides, the button that opened the screen has the focus');
  });

  for (const topic of Object.keys(EXPECTED)) {
    it(`shows pass or fail per side and every issue in the CLI's words and order: ${topic}`, async () => {
      const m = mount();
      await openHealth(m, topic);
      const expected = EXPECTED[topic]!;
      const total = expected.pro.length + expected.con.length;
      assert.equal(m.$('#health-sides')!.hidden, false);
      assert.equal(m.$('#health-status')!.textContent, total === 0 ? HEALTH_MESSAGES.passed : HEALTH_MESSAGES.failed(total));
      for (const side of ['pro', 'con'] as const) {
        const issues = expected[side];
        assert.equal(m.$(`#health-side-${side}`)!.getAttribute('data-state'), issues.length === 0 ? 'pass' : 'fail');
        assert.equal(
          m.$(`#health-verdict-${side}`)!.textContent,
          issues.length === 0 ? HEALTH_MESSAGES.sidePassed : HEALTH_MESSAGES.sideFailed(issues.length),
        );
        assert.deepEqual(shownIssues(m, side), issues.map((i) => i.message));
        // Exactly the issues about an existing page have a Go to page button for that page.
        const buttons = m.$$(`#health-issues-${side} .health-issue`).map((li) => li.querySelector('button')?.dataset['page'] ?? null);
        assert.deepEqual(buttons, issues.map((i) => i.page));
      }
      // The topic's entry in the library follows the check.
      const state = m.$$('.topic-item').find((b) => b.dataset['topic'] === topic)!.querySelector('.topic-state')!;
      assert.equal(state.getAttribute('data-check'), total === 0 ? 'pass' : 'fail');
      assert.match(state.textContent ?? '', total === 0 ? /No issues found/ : new RegExp(`${total} issues? to check`));
    });
  }

  it("opens an issue's page on the Both wikis screen, on that issue's side", async () => {
    const m = mount();
    m.library.setLayout('tabs');
    await openHealth(m, 'lint-manual');
    const open = m.$$('#health-issues-con .health-open').find((b) => b.dataset['page'] === 'hidden-costs.md');
    assert.equal(open?.textContent, 'Go to page');
    assert.equal(open?.getAttribute('aria-label'), 'Go to hidden-costs in Side B');
    m.click(open!);
    await settle();
    assert.equal(m.library.section, 'wiki');
    assert.equal(m.$('#wiki-tab-panel')!.hidden, false);
    assert.equal(m.$('#wiki-pane-con')!.hidden, false, 'the Con side is the tab shown');
    assert.equal(m.library.currentPage('con'), 'hidden-costs.md');
    assert.match(m.$('#wiki-content-con')!.textContent ?? '', /Hidden Costs/);

    m.click(m.$('#topic-back'));
    m.click(m.$('#go-health'));
    await settle();
    m.click(m.$$('#health-issues-pro .health-open').find((b) => b.dataset['page'] === 'orphan-notes.md')!);
    await settle();
    assert.equal(m.library.currentPage('pro'), 'orphan-notes.md');
    assert.equal(m.$('#wiki-pane-pro')!.hidden, false);
  });

  it('works with no API key and offline: it asks for nothing but the topic, its pages and lint', async () => {
    const m = mount();
    await openHealth(m, 'lint-auto');
    m.click(m.$('#health-run'));
    await settle();
    const allowed = new Set<IpcChannel>([IPC_CHANNELS.topicsList, IPC_CHANNELS.topicsGet, IPC_CHANNELS.topicsReadPage, IPC_CHANNELS.topicsLint]);
    assert.deepEqual(m.calls.filter(([channel]) => !allowed.has(channel)), []);
    assert.equal(m.$('#health-status')!.textContent, HEALTH_MESSAGES.failed(4));
  });

  it('writes issue text as text only, never as markup', async () => {
    const m = mount();
    await openHealth(m, 'lint-manual');
    const panel = m.$('#health-tab-panel')!;
    assert.equal(panel.querySelector('img, script, a'), null);
    assert.ok(shownIssues(m, 'pro').includes('Broken link in retention-gains.md: [[<img src=x onerror=alert(1)>]]'));
  });

  it('checks when the screen is opened, again on Check again, and not while another screen is shown', async () => {
    const m = mount();
    await m.library.reload();
    await settle();
    const before = m.lintCalls();
    await m.library.openTopic('lint-clean');
    await settle();
    assert.equal(m.lintCalls(), before, 'no check while Both sides is shown');
    m.click(m.$('#go-health'));
    await settle();
    assert.equal(m.lintCalls(), before + 1);
    // Leaving and coming back shows the same result without asking again.
    m.click(m.$('#topic-back'));
    m.click(m.$('#go-wiki'));
    m.click(m.$('#topic-back'));
    m.click(m.$('#go-health'));
    await settle();
    assert.equal(m.lintCalls(), before + 1);
    m.click(m.$('#health-run'));
    await settle();
    assert.equal(m.lintCalls(), before + 2);
    // Another topic opens on Both sides, so it is checked when the screen is opened again.
    await m.library.openTopic('lint-empty');
    await settle();
    assert.equal(m.library.section, 'overview');
    assert.equal(m.lintCalls(), before + 2);
    m.click(m.$('#go-health'));
    await settle();
    assert.equal(m.lintCalls(), before + 3);
    assert.deepEqual(shownIssues(m, 'con'), ['wiki/con/ does not exist']);
  });

  it("drops a late reply for a topic that is no longer shown", async () => {
    const m = mount({ holdLint: true });
    await m.library.reload();
    m.release();
    await settle();
    m.release();
    await settle();
    await m.library.openTopic('lint-manual');
    m.click(m.$('#go-health'));
    await settle();
    assert.equal(m.$('#health-status')!.textContent, HEALTH_MESSAGES.checking);
    assert.equal((m.$('#health-run') as HTMLButtonElement).disabled, true);
    await m.library.openTopic('lint-clean');
    await settle();
    m.click(m.$('#go-health'));
    await settle();
    m.release();
    await settle();
    assert.equal(m.$('#health-status')!.textContent, HEALTH_MESSAGES.passed);
    assert.deepEqual(shownIssues(m, 'pro'), []);
    assert.equal((m.$('#health-run') as HTMLButtonElement).disabled, false);
  });

  it('says when the check could not run, and when the topic is gone', async () => {
    const failing = mount({ failLint: true });
    await openHealth(failing, 'lint-manual');
    assert.equal(failing.$('#health-status')!.textContent, HEALTH_MESSAGES.failedToRun);
    assert.equal(failing.$('#health-status')!.dataset['tone'], 'error');
    assert.equal(failing.$('#health-sides')!.hidden, true);
    assert.equal((failing.$('#health-run') as HTMLButtonElement).disabled, false, 'it can be tried again');

    const gone = mount({ goneLint: new Set(['lint-auto']) });
    await openHealth(gone, 'lint-auto');
    assert.equal(gone.$('#health-status')!.textContent, HEALTH_MESSAGES.topicGone);
    assert.equal(gone.$('#health-sides')!.hidden, true);
  });

  it('clears when no topic is shown', async () => {
    const m = mount();
    await openHealth(m, 'lint-manual');
    m.health.show(null);
    assert.equal(m.$('#health-sides')!.hidden, true);
    assert.equal(m.$('#health-status')!.textContent, '');
    assert.equal((m.$('#health-run') as HTMLButtonElement).disabled, true);
    assert.equal(m.$$('.health-issue').length, 0);
  });
});
