/**
 * Boots the real renderer bundle (esbuild, as `scripts/build.mjs` builds it)
 * in jsdom against the real index.html, with a fake `window.wiki` that
 * serves the CLI-shaped fixture topics. Catches wiring mistakes the unit
 * tests cannot: a missing element id, a module that throws at load, links
 * that navigate.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { IPC_CONTRACT_VERSION, IPC_CHANNELS, type IpcChannel } from '../src/shared/ipc-contract.ts';
import { createRendererApi } from '../src/shared/renderer-api.ts';
import { DEFAULT_MODEL } from '../src/shared/settings-contract.ts';
import { materializeCliTopics } from './fixtures/cli-topics.ts';

const DESKTOP = fileURLToPath(new URL('..', import.meta.url));
const TOPICS = materializeCliTopics();
const HTML = readFileSync(path.join(DESKTOP, 'src', 'renderer', 'index.html'), 'utf8');

async function bundle(): Promise<string> {
  const result = await build({
    entryPoints: [path.join(DESKTOP, 'src', 'renderer', 'renderer.ts')],
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    target: 'chrome140',
    logLevel: 'silent',
    absWorkingDir: DESKTOP,
  });
  return result.outputFiles[0]!.text;
}

const settle = async () => {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

function fakeInvoke(external: string[]) {
  const pages = (topic: string, side: string) =>
    readdirSync(path.join(TOPICS, topic, 'wiki', side)).filter((f) => f.endsWith('.md')).sort();
  return async (channel: IpcChannel, ...args: unknown[]): Promise<unknown> => {
    switch (channel) {
      case IPC_CHANNELS.appGetInfo:
        return { name: 'Adversarial Wiki', version: '0.1.0', electronVersion: '45.8.2', platform: 'win32', arch: 'x64', packaged: true, ipcContractVersion: IPC_CONTRACT_VERSION };
      case IPC_CHANNELS.settingsGet:
        return {
          apiKey: { configured: false, anthropicKeyRemoved: false },
          storage: { persistent: true, warning: null },
          workspace: { path: 'C:\\ws', topicsDir: 'C:\\ws\\topics', defaultPath: 'C:\\Docs\\Adversarial Wiki' },
          model: { value: DEFAULT_MODEL, isDefault: true, defaultValue: DEFAULT_MODEL },
          firstRun: false,
          appVersion: '0.1.0',
        };
      case IPC_CHANNELS.topicsList:
        return {
          topics: ['remote-work'].map((name) => ({
            name, mode: 'manual', compiled: { pro: true, con: true }, lastCompiled: '2026-04-08T12:00:00Z', debates: 1, busy: false,
          })),
        };
      case IPC_CHANNELS.topicsGet:
        return {
          found: true,
          topic: {
            name: 'remote-work', mode: 'manual', compiled: { pro: true, con: true }, lastCompiled: '2026-04-08T12:00:00Z', debates: 1, busy: false,
            sides: { pro: { compiled: true, pages: pages('remote-work', 'pro') }, con: { compiled: true, pages: pages('remote-work', 'con') } },
          },
        };
      case IPC_CHANNELS.topicsReadPage: {
        const [topic, side, page] = args as [string, string, string];
        const content = readFileSync(path.join(TOPICS, topic, 'wiki', side, page), 'utf8');
        // Every page also carries hostile markup, as a prompt-injected page would.
        const hostile = '\n\n<script>window.__pwned=1</script> <img src=x onerror="window.__pwned=1"> [x](javascript:window.__pwned=1) [f](file:///C:/x) [w](https://example.org/w)\n';
        return { found: true, page: { side, name: page, content: content + hostile, modified: '2026-04-08T12:00:00Z' } };
      }
      case IPC_CHANNELS.topicsLint: {
        // A broken link's text is whatever a model wrote, so the issue text can carry markup.
        const details = [
          { message: 'Broken link in talent-pool.md: [[<img src=x onerror="window.__pwned=1">]]', page: 'talent-pool.md' },
          { message: 'index.md is missing', page: null },
        ];
        return { found: true, passed: false, pro: { passed: false, issues: 2, details }, con: { passed: true, issues: 0, details: [] } };
      }
      case IPC_CHANNELS.debatesList:
        return {
          found: true,
          debates: [
            { debateId: 'hostile', question: '<img src=x onerror="window.__pwned=1">', status: 'open', rounds: 0, roundsRemaining: 10, created: '2026-04-08T12:00:00Z', updated: '2026-04-09T12:00:00Z', resumable: true },
            // The fixture's own debate, written by an older CLI without state.json.
            { debateId: 'should-we-go-remote', question: null, status: null, rounds: null, roundsRemaining: 0, created: null, updated: null, resumable: false },
          ],
        };
      case IPC_CHANNELS.debatesGet: {
        const [topic, id] = args as [string, string];
        const output = readFileSync(path.join(TOPICS, topic, 'debates', 'should-we-go-remote', 'output.md'), 'utf8');
        if (id !== 'hostile') return { found: true, debateId: id, resumable: false, debate: null, output };
        const hostile = '<script>window.__pwned=1</script> <img src=x onerror="window.__pwned=1"> [x](javascript:window.__pwned=1) [w](https://example.org/d)';
        return {
          found: true,
          debateId: 'hostile',
          resumable: true,
          output: hostile,
          debate: {
            debateId: 'hostile', topic, question: '<b>Go remote?</b>', status: 'open', created: '2026-04-08T12:00:00Z', updated: '2026-04-09T12:00:00Z',
            maxRounds: 10, roundsRemaining: 10, nextRound: 2, proArgument: `Output rises, see [[productivity-gains]]. ${hostile}`,
            conArgument: `Mentoring suffers, see [[mentoring-gaps]]. ${hostile}`, assumptions: `### Wiki A assumes:\n${hostile}\n\n## Before You Decide, Answer These\n1. a?\n2. b?\n3. c?`,
            latestQuestions: '1. a?\n2. b?\n3. c?', rounds: [], proArticles: ['productivity-gains'], conArticles: ['mentoring-gaps'],
          },
        };
      }
      case IPC_CHANNELS.shellOpenExternal:
        external.push(String(args[0]));
        return { opened: false };
      default:
        throw new Error(`unexpected channel ${channel}`);
    }
  };
}

describe('renderer bundle boots in a page', () => {
  it('shows the library, opens a topic on both sides, follows wiki links and keeps hostile content inert', async () => {
    const code = await bundle();
    const dom = new JSDOM(HTML.replace(/<script src="renderer\.js" defer><\/script>/, ''), {
      url: 'app://wiki/index.html',
      runScripts: 'outside-only',
    });
    const win = dom.window as unknown as Record<string, unknown> & typeof dom.window;
    const external: string[] = [];
    Object.defineProperty(win, 'wiki', { value: createRendererApi(fakeInvoke(external)), writable: false });
    const errors: unknown[] = [];
    win.addEventListener('error', (event) => errors.push(event.error));
    win.eval(code);
    await settle();

    const doc = win.document;
    assert.deepEqual(errors, []);
    assert.match(doc.getElementById('status')!.textContent ?? '', /^Version 0\.1\.0/);
    assert.equal(doc.getElementById('home-view')!.hidden, false);
    assert.equal(doc.getElementById('home-key-notice')!.hidden, false, 'no key: browsing still works');
    // The start screen: the question first, the topic list below; no sidebar, no tabs.
    assert.equal(doc.getElementById('start-view')!.hidden, false);
    assert.equal(doc.getElementById('topic-view')!.hidden, true);
    assert.equal(doc.getElementById('start-title')!.textContent, 'What are you deciding?');
    assert.equal((doc.getElementById('header-library') as HTMLButtonElement).hidden, true);
    assert.equal((doc.getElementById('header-rebuild') as HTMLButtonElement).hidden, true);
    assert.equal((doc.getElementById('open-settings') as HTMLButtonElement).hidden, false);

    const click = (element: Element | null) => {
      assert.ok(element);
      element.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }));
    };
    click(doc.querySelector('.topic-item[data-topic="remote-work"]'));
    await settle();

    // A topic opens on Both sides: the newest debate's question, each side's claims, the questions.
    assert.equal(doc.getElementById('start-view')!.hidden, true);
    assert.equal(doc.getElementById('overview-tab-panel')!.hidden, false);
    assert.equal(doc.getElementById('topic-nav')!.hidden, false);
    assert.equal((doc.getElementById('header-library') as HTMLButtonElement).hidden, false);
    assert.equal(doc.getElementById('wiki-tab-panel')!.hidden, true);
    assert.equal(doc.getElementById('split-question')!.textContent, '<b>Go remote?</b>');
    assert.equal(doc.querySelectorAll('#claims-pro .claim').length, 3);
    assert.equal(doc.querySelectorAll('#questions-list li').length, 3);
    const overview = doc.getElementById('overview-tab-panel')!;
    assert.equal(overview.querySelectorAll('script, img, iframe, b').length, 0);
    // No key: the answer box says why it is off. The header offers Rebuild and Settings, no Export.
    assert.equal((doc.getElementById('answer-send') as HTMLButtonElement).disabled, true);
    assert.match(doc.getElementById('answer-progress')!.textContent ?? '', /No API key is set/);
    const rebuild = doc.getElementById('header-rebuild') as HTMLButtonElement;
    assert.equal(rebuild.hidden, false);
    assert.equal(rebuild.textContent, 'Rebuild');
    const visibleButtons = [...doc.querySelectorAll('button')].filter((b) => !b.closest('[hidden]') && !b.hidden);
    assert.equal(visibleButtons.filter((b) => /export/i.test(b.textContent ?? '')).length, 0);
    // A citation in a card opens the claim in place, not the Wiki tab; Back returns.
    click(doc.querySelector('#card-text-pro a[data-wiki-page="productivity-gains.md"]'));
    await settle();
    assert.equal(doc.getElementById('claim-reader')!.hidden, false);
    assert.equal(doc.getElementById('overview-tab-panel')!.hidden, false);
    assert.equal(doc.getElementById('reader-title')!.textContent, 'Productivity Gains');
    assert.equal(doc.querySelectorAll('#claim-reader script, #claim-reader img').length, 0);
    for (const anchor of doc.querySelectorAll('#claim-reader a:not([data-wiki-page])')) click(anchor);
    assert.deepEqual([...new Set(external)], ['https://example.org/w'], 'only the http(s) link reached main');
    external.length = 0;
    click(doc.getElementById('reader-back'));
    await settle();
    assert.equal(doc.getElementById('claim-reader')!.hidden, true);
    assert.equal(doc.getElementById('split-view')!.hidden, false);
    assert.equal(win['__pwned'], undefined);
    assert.match(doc.querySelector('#wiki-content-pro h1')?.textContent ?? '', /Pro Wiki Index/);
    click(doc.querySelector('#wiki-content-con a[data-wiki-page="mentoring-gaps.md"]'));
    await settle();
    assert.equal(doc.querySelector('#wiki-content-con h1')?.textContent, 'Mentoring Gaps');

    for (const anchor of doc.querySelectorAll('#wiki-panes a:not([data-wiki-page])')) click(anchor);
    assert.deepEqual([...new Set(external)], ['https://example.org/w'], 'only the http(s) link reached main');
    assert.equal(win.location.href, 'app://wiki/index.html');
    assert.equal(win['__pwned'], undefined);
    assert.equal(doc.querySelectorAll('#wiki-panes script, #wiki-panes img').length, 0);

    // Rebuild in the header opens Sources and building, which follows the open topic;
    // with no key, Build is off, says why and offers Settings.
    click(rebuild);
    assert.equal(doc.getElementById('compile-tab-panel')!.hidden, false);
    assert.equal(doc.getElementById('wiki-tab-panel')!.hidden, true);
    assert.equal(doc.activeElement, doc.getElementById('compile-title'));
    assert.equal(doc.getElementById('compile-manual')!.hidden, false);
    assert.equal((doc.getElementById('compile-start') as HTMLButtonElement).disabled, true);
    assert.match(doc.getElementById('compile-blocked')!.textContent ?? '', /No API key is set/);
    assert.equal(doc.getElementById('compile-open-settings')!.hidden, false);
    click(doc.getElementById('topic-back'));
    click(doc.getElementById('go-wiki'));
    assert.equal(doc.getElementById('wiki-tab-panel')!.hidden, false);

    // Past debates lists the debates; with no key, asking is off and says why.
    click(doc.getElementById('topic-back'));
    click(doc.getElementById('go-debates'));
    await settle();
    assert.equal(doc.getElementById('debates-tab-panel')!.hidden, false);
    assert.equal(doc.getElementById('wiki-tab-panel')!.hidden, true);
    assert.equal((doc.getElementById('debate-ask') as HTMLButtonElement).disabled, true);
    assert.match(doc.getElementById('debate-blocked')!.textContent ?? '', /No API key is set/);
    const items = [...doc.querySelectorAll('#debate-list .debate-item')];
    assert.equal(items.length, 2);
    assert.equal(items[0]!.querySelector('.debate-item-question')!.textContent, '<img src=x onerror="window.__pwned=1">');
    click(items[1]!);
    await settle();
    assert.match(doc.getElementById('debate-result')!.textContent ?? '', /older version/);
    click(items[0]!);
    await settle();
    const panel = doc.getElementById('debates-tab-panel')!;
    assert.equal(doc.getElementById('debate-title')!.textContent, '<b>Go remote?</b>');
    assert.equal(panel.querySelectorAll('script, img, iframe').length, 0);
    for (const anchor of panel.querySelectorAll('a:not([data-wiki-page])')) click(anchor);
    assert.deepEqual([...new Set(external)], ['https://example.org/w', 'https://example.org/d'], 'only http(s) links reached main');
    assert.equal(win['__pwned'], undefined);
    assert.equal(win.location.href, 'app://wiki/index.html');
    // A citation in Side B's argument opens that article on Both wikis.
    click(doc.querySelector('#debate-con a[data-wiki-page="mentoring-gaps.md"]'));
    await settle();
    assert.equal(doc.getElementById('wiki-tab-panel')!.hidden, false);
    assert.equal(doc.getElementById('debates-tab-panel')!.hidden, true);
    assert.equal(doc.querySelector('#wiki-content-con h1')?.textContent, 'Mentoring Gaps');

    // Check for issues runs the offline checks with no key set and links each issue to its page.
    click(doc.getElementById('topic-back'));
    click(doc.getElementById('go-health'));
    await settle();
    assert.equal(doc.getElementById('health-tab-panel')!.hidden, false);
    assert.equal(doc.getElementById('health-status')!.textContent, 'Found 2 issues to look at.');
    assert.equal(doc.getElementById('health-verdict-pro')!.textContent, '2 issues found.');
    assert.equal(doc.getElementById('health-verdict-con')!.textContent, 'No issues found.');
    const healthPanel = doc.getElementById('health-tab-panel')!;
    assert.deepEqual(
      [...healthPanel.querySelectorAll('.health-issue-text')].map((e) => e.textContent),
      ['Broken link in talent-pool.md: [[<img src=x onerror="window.__pwned=1">]]', 'index.md is missing'],
    );
    assert.equal(healthPanel.querySelectorAll('script, img, a').length, 0);
    assert.equal(doc.getElementById('health-heading-pro')!.textContent, 'Side A, for remote-work');
    const opens = [...healthPanel.querySelectorAll('.health-open')];
    assert.equal(opens.length, 1);
    click(opens[0]!);
    await settle();
    assert.equal(doc.getElementById('wiki-tab-panel')!.hidden, false);
    assert.equal(doc.getElementById('health-tab-panel')!.hidden, true);
    assert.equal(doc.querySelector('#wiki-content-pro h1')?.textContent, 'Talent Pool');
    assert.equal(win['__pwned'], undefined);

    // Settings is one click from the header; Back returns to the topic.
    click(doc.getElementById('open-settings'));
    assert.equal(doc.getElementById('settings-view')!.hidden, false);
    assert.equal(doc.getElementById('home-view')!.hidden, true);
    assert.equal(doc.activeElement, doc.getElementById('settings-title'));
    for (const id of ['header-library', 'header-rebuild', 'open-settings']) {
      assert.equal((doc.getElementById(id) as HTMLButtonElement).hidden, true, `${id} is hidden in Settings`);
    }
    click(doc.getElementById('settings-back'));
    await settle();
    assert.equal(doc.getElementById('home-view')!.hidden, false);
    assert.equal(doc.getElementById('topic-view')!.hidden, false);

    // All topics closes the topic and shows the start screen with the list.
    click(doc.getElementById('header-library'));
    assert.equal(doc.getElementById('start-view')!.hidden, false);
    assert.equal(doc.getElementById('topic-view')!.hidden, true);
    assert.equal((doc.getElementById('header-library') as HTMLButtonElement).hidden, true);
    assert.equal((doc.getElementById('header-rebuild') as HTMLButtonElement).hidden, true);
    assert.equal(doc.activeElement, doc.getElementById('start-title'));
    // The key notice opens Settings too.
    click(doc.getElementById('home-open-settings'));
    assert.equal(doc.getElementById('settings-view')!.hidden, false);
    click(doc.getElementById('settings-back'));
    await settle();

    // Export is not offered: neither the app nor the CLI has one (decided in #51).
    const shownButtons = [...doc.querySelectorAll('button')].filter((b) => !b.closest('[hidden]') && !b.hidden);
    assert.ok(shownButtons.length > 0);
    assert.equal(shownButtons.filter((b) => /export/i.test(b.textContent ?? '')).length, 0);
    assert.deepEqual(errors, []);
  });
});
