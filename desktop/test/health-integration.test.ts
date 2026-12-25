/**
 * The Check for issues screen against the real Python helper, launched as the app
 * launches it (`helperCommand`, not fake mode) and configured with no API
 * key: jsdom page -> window.wiki -> IPC handlers -> TopicsService -> helper
 * over its pipes. For every lint fixture topic, what the screen shows must be
 * what `adversarial-wiki lint --topic <t>` prints for the same folder: the
 * same pass or fail per side and the same issues in the same order, and the
 * exit code must agree with the overall result. Lint makes no model or
 * network call, so nothing here needs a key or the network.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import type { IpcChannel } from '../src/shared/ipc-contract.ts';
import { createRendererApi, type WikiApi } from '../src/shared/renderer-api.ts';
import type { WikiSide } from '../src/shared/topics-contract.ts';
import { helperCommand, helperEnvironment, HelperProcess } from '../src/main/helper-process.ts';
import { createIpcHandlers, type InvokeEventLike, type SettingsHandlers } from '../src/main/ipc.ts';
import type { CompileHandlers } from '../src/main/compile-service.ts';
import type { DebateHandlers } from '../src/main/debate-service.ts';
import { TopicsService } from '../src/main/topics-service.ts';
import { HEALTH_MESSAGES, HealthScreen } from '../src/renderer/health-screen.ts';
import { Library } from '../src/renderer/library.ts';
import { createWikiRenderer } from '../src/renderer/wiki-markdown.ts';
import { copyCliTopics, STORED_LINT_TOPICS } from './fixtures/cli-topics.ts';
import { findTestPython } from './fixtures/python.ts';

const DESKTOP = fileURLToPath(new URL('..', import.meta.url));
const HTML = readFileSync(new URL('../src/renderer/index.html', import.meta.url), 'utf8');
const python = findTestPython();

interface CliSide {
  passed: boolean;
  issues: string[];
}

/** Runs `adversarial-wiki lint` with no key in the environment and parses its report. */
function cliLint(workDir: string, topicsDir: string, topic: string): { status: number; sides: Record<WikiSide, CliSide> } {
  const code = "from adversarial_wiki.cli import cli\ncli(prog_name='adversarial-wiki')";
  const env = helperEnvironment(process.env, process.platform);
  delete env['OPENROUTER_API_KEY'];
  const result = spawnSync(python!, ['-I', '-X', 'utf8', '-c', code, 'lint', '--topic', topic, '--topics-dir', topicsDir], {
    cwd: workDir,
    env,
    encoding: 'utf8',
    timeout: 120_000,
  });
  assert.ok(result.status === 0 || result.status === 1, `${result.stdout}\n${result.stderr}`);
  const sides: Partial<Record<WikiSide, CliSide>> = {};
  let current: CliSide | null = null;
  for (const line of result.stdout.split(/\r?\n/)) {
    const header = /^\[(pro|con)\] (PASSED|FAILED) — /.exec(line);
    if (header) {
      current = { passed: header[2] === 'PASSED', issues: [] };
      sides[header[1] as WikiSide] = current;
    } else if (line.startsWith('  - ')) {
      assert.ok(current, result.stdout);
      current.issues.push(line.slice(4));
    } else {
      assert.equal(line, '', `unexpected CLI line ${JSON.stringify(line)}`);
    }
  }
  assert.ok(sides.pro && sides.con, result.stdout);
  return { status: result.status!, sides: sides as Record<WikiSide, CliSide> };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Waits until Check for issues shows a finished result (the helper answers over real pipes). */
async function waitForResult(doc: Document): Promise<void> {
  const status = doc.getElementById('health-status')!;
  for (let i = 0; i < 2000; i += 1) {
    const text = status.textContent ?? '';
    if (text !== '' && text !== HEALTH_MESSAGES.checking) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail('Check for issues did not finish');
}

describe('Check for issues against the real helper, with no API key', { skip: python === null ? 'no Python with adversarial_wiki found' : false, timeout: 180_000 }, () => {
  let workDir = '';
  let topicsDir = '';
  let helper: HelperProcess;
  let api: WikiApi;
  const failures: unknown[] = [];
  const calls: IpcChannel[] = [];

  before(async () => {
    workDir = mkdtempSync(path.join(os.tmpdir(), 'health-integration-'));
    topicsDir = copyCliTopics(path.join(workDir, 'topics'), STORED_LINT_TOPICS);
    // The production launch: `python -I -m adversarial_wiki.server`, not fake mode.
    const { args } = helperCommand({
      packaged: false, resourcesPath: '', appPath: DESKTOP, platform: process.platform, devPython: python!,
      fake: false, join: path.join, isAbsolute: path.isAbsolute,
    });
    assert.deepEqual(args, ['-I', '-m', 'adversarial_wiki.server']);
    const env = helperEnvironment(process.env, process.platform);
    delete env['OPENROUTER_API_KEY'];
    helper = new HelperProcess({
      launch: { command: python!, args, env, cwd: workDir },
      // No api_key: lint must work without one.
      configure: () => ({ topics_dir: topicsDir }),
    });
    helper.start();
    await helper.ready();
    const handlers = createIpcHandlers({
      getAppInfo: () => { throw new Error('unused'); },
      openExternal: async () => false,
      openLogs: async () => false,
      // Settings, compile and debates are never reached from Check for issues.
      settings: {} as SettingsHandlers,
      topics: new TopicsService({ helper: () => helper }),
      compile: {} as CompileHandlers,
      debates: {} as DebateHandlers,
      trustedWebContentsIds: new Set([1]),
      onFailed: (_channel, error) => failures.push(error),
    });
    const frame = { url: 'app://wiki/index.html', origin: 'app://wiki' };
    const event: InvokeEventLike = { sender: { id: 1, mainFrame: frame }, senderFrame: frame };
    api = createRendererApi((channel: IpcChannel, ...rest: unknown[]) => {
      calls.push(channel);
      return handlers.get(channel)!(event, ...rest);
    });
  });

  after(async () => {
    await helper?.stop();
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  });

  it('shows for every fixture topic exactly what the CLI prints, and links each page issue to that page', async () => {
    const dom = new JSDOM(HTML, { url: 'app://wiki/index.html' });
    const doc = dom.window.document;
    doc.getElementById('home-view')!.hidden = false;
    let health: HealthScreen | null = null;
    const library = new Library({
      document: doc,
      api,
      renderer: createWikiRenderer(dom.window as never),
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
    });
    await library.reload();

    const topics = readdirSync(topicsDir).sort();
    assert.deepEqual(topics, ['lint-auto', 'lint-clean', 'lint-empty', 'lint-manual']);
    for (const topic of topics) {
      const cli = cliLint(workDir, topicsDir, topic);
      // A topic opens on Both sides; the check runs when its screen opens.
      await library.openTopic(topic);
      library.selectSection('health', true);
      await waitForResult(doc);
      for (let i = 0; i < 5; i += 1) await flush();

      const total = cli.sides.pro.issues.length + cli.sides.con.issues.length;
      assert.equal(cli.status === 0, total === 0, topic);
      assert.equal(doc.getElementById('health-status')!.textContent, total === 0 ? HEALTH_MESSAGES.passed : HEALTH_MESSAGES.failed(total), topic);
      for (const side of ['pro', 'con'] as const) {
        const root = doc.getElementById(`health-side-${side}`)!;
        assert.equal(root.getAttribute('data-state'), cli.sides[side].passed ? 'pass' : 'fail', `${topic} ${side}`);
        const shown = [...root.querySelectorAll('.health-issue-text')].map((e) => e.textContent);
        assert.deepEqual(shown, cli.sides[side].issues, `${topic} ${side}`);
        // Every Go to page button names a page of that side that the wiki reader can open.
        for (const button of root.querySelectorAll<HTMLButtonElement>('.health-open')) {
          const page = await api.topics.readPage(topic, side, button.dataset['page']!);
          assert.equal(page.found, true, `${topic} ${side} ${button.dataset['page']}`);
        }
      }
    }

    // An issue's Go to page button shows its page in Both wikis.
    await library.openTopic('lint-auto');
    library.selectSection('health', true);
    await waitForResult(doc);
    const open = [...doc.querySelectorAll<HTMLButtonElement>('#health-issues-pro .health-open')].find((b) => b.dataset['page'] === 'cited-claims.md');
    assert.ok(open);
    open.click();
    for (let i = 0; i < 2000 && library.currentPage('pro') !== 'cited-claims.md'; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(library.section, 'wiki');
    assert.equal(library.currentPage('pro'), 'cited-claims.md');
    assert.match(doc.getElementById('wiki-content-pro')!.textContent ?? '', /Cited Claims/);

    assert.deepEqual(failures, []);
    assert.equal(calls.some((c) => c.startsWith('settings:') || c.startsWith('compile:') || c.startsWith('debates:') || c.startsWith('sources:')), false);
  });
});
