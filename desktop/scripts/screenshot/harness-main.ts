/**
 * Screenshot harness (Electron main process) for the README and the latest
 * build release: renders the real app's Both sides view for a generic
 * example topic and writes it to a PNG.
 *
 * What is real: the built renderer and preload from `dist/` (as packaged),
 * the `app://wiki` protocol handler with its CSP headers, the hardened
 * session and the secure web preferences. What is fake: only the
 * main-process IPC handlers, which serve the hand-written example topic in
 * `scripts/screenshot/example-topic/` instead of running the Python helper.
 * Nothing here calls a model or the network.
 *
 * Run through `scripts/capture-screenshot.mjs`, which bundles this file.
 * Fails (exit code 1) when the page logs an error, tries a request outside
 * `app://wiki`, or the split view does not render.
 *
 * After the screenshot it checks the Both sides layout in the real rendered
 * page (issue #61), with a second, generated example topic that has 15 claims
 * a side and 7 questions, at the app's minimum window (800x560), its default
 * (1200x800) and a few sizes between. It fails when the pinned side header
 * and answer box leave too little room for claims, when a claim cannot be
 * scrolled fully into view, or when a Tab stop or the claim that Back returns
 * to is hidden behind them. `--layout-only` skips the screenshot.
 */
import { app, BrowserWindow, ipcMain, protocol, session } from 'electron';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { hardenSession, hardenWebContents } from '../../src/main/harden.ts';
import { APP_SCHEME, RENDERER_ENTRY_URL, secureWebPreferences } from '../../src/main/policy.ts';
import { createRendererProtocolHandler } from '../../src/main/renderer-protocol.ts';
import { IPC_CHANNELS, IPC_CONTRACT_VERSION, type IpcChannel } from '../../src/shared/ipc-contract.ts';
import { DEFAULT_MODEL } from '../../src/shared/settings-contract.ts';

const TOPIC = 'example-four-day-week';
/** Generated, never written to disk: enough claims and questions to fill the pinned layout. */
const LONG_TOPIC = 'example-layout-check';
const LONG_CLAIMS = 15;
const LONG_QUESTIONS = 7;

function option(name: string, fallback: string): string {
  const prefix = `--${name}=`;
  const arg = process.argv.find((a) => a.startsWith(prefix));
  return arg === undefined ? fallback : arg.slice(prefix.length);
}

const desktopRoot = option('desktop-root', path.resolve(__dirname, '..'));
const out = path.resolve(option('out', path.join(desktopRoot, 'screenshot', 'adversarial-wiki-split-screen.png')));
const width = Number(option('width', '1280'));
const height = Number(option('height', '800'));
const maxHeight = Number(option('max-height', '2000'));
// Sharp text in the README: render at twice the CSS pixel size.
const scale = Number(option('scale', '1.5'));
const fixture = path.join(desktopRoot, 'scripts', 'screenshot', 'example-topic');
const rendererRoot = path.join(desktopRoot, 'dist', 'renderer');
const preloadPath = path.join(desktopRoot, 'dist', 'preload', 'preload.cjs');

type RequestListener = (
  details: Electron.OnBeforeRequestListenerDetails,
  callback: (response: Electron.CallbackResponse) => void,
) => void;

const problems: string[] = [];
const blockedRequests: string[] = [];

const sideDir = (side: string) => path.join(fixture, 'wiki', side === 'con' ? 'con-side' : 'pro');
const fixturePages = (side: string) => readdirSync(sideDir(side)).filter((f) => f.endsWith('.md')).sort();

/** The generated layout-check topic: side -> page name -> content. */
const longSlug = (side: string, i: number) => `${side === 'pro' ? 'for' : 'against'}-point-${String(i).padStart(2, '0')}`;
const longWiki = (side: string): Map<string, string> => {
  const files = new Map<string, string>();
  const name = side === 'pro' ? 'Side A' : 'Side B';
  let index = `# ${LONG_TOPIC} — Index\n\n*Compiled: 2026-01-15*\n\n`;
  for (let i = 1; i <= LONG_CLAIMS; i += 1) {
    index += `## [[${longSlug(side, i)}]]\n\nExample point ${i} for ${name}, written long enough to wrap onto a second line in half of the window.\n\n`;
    files.set(`${longSlug(side, i)}.md`, `# Example point ${i}\n\nGeneric example text for the layout check. See [[${longSlug(side, (i % LONG_CLAIMS) + 1)}]].\n`);
  }
  files.set('index.md', index);
  files.set('log.md', `# Compilation Log — ${LONG_TOPIC} (${side})\n\n**Date:** 2026-01-15\n**Sources processed:** ${LONG_CLAIMS}\n**Articles written:** ${LONG_CLAIMS}\n`);
  return files;
};
const LONG_WIKI = { pro: longWiki('pro'), con: longWiki('con') } as Record<string, Map<string, string>>;
const longQuestions = Array.from(
  { length: LONG_QUESTIONS },
  (_, i) => `${i + 1}. Example question ${i + 1}: which part of this decision depends on something neither side has looked at yet?`,
).join('\n');
const longDebate = {
  debateId: 'example-layout-check-question',
  question: 'Example layout check: is there room for every claim?',
  created: '2026-01-15T10:00:00Z',
  updated: '2026-01-15T10:05:00Z',
  proArgument: `Side A makes its example case. See [[${longSlug('pro', 1)}]].`,
  conArgument: `Side B makes its example case. See [[${longSlug('con', 1)}]].`,
  assumptions: `### Wiki A assumes:\nAn example assumption for Side A.\n\n### Wiki B assumes:\nAn example assumption for Side B.\n\n## Before You Decide, Answer These\n${longQuestions}`,
  latestQuestions: longQuestions,
  proArticles: [longSlug('pro', 1)],
  conArticles: [longSlug('con', 1)],
};

const isLong = (topic: unknown) => topic === LONG_TOPIC;
const pages = (topic: unknown, side: string) => (isLong(topic) ? [...LONG_WIKI[side]!.keys()].sort() : fixturePages(side));
const readTopicPage = (topic: unknown, side: string, page: string) =>
  isLong(topic) ? LONG_WIKI[side]!.get(page)! : readFileSync(path.join(sideDir(side), page), 'utf8');
const debate = JSON.parse(readFileSync(path.join(fixture, 'debate.json'), 'utf8')) as Record<string, unknown> & {
  debateId: string;
  question: string;
  created: string;
  updated: string;
};
const topicSummary = {
  name: TOPIC,
  mode: 'manual',
  compiled: { pro: true, con: true },
  lastCompiled: '2026-01-15T10:00:00Z',
  debates: 1,
  busy: false,
};

/** The fake main process: answers the app's real IPC channels from the example topic. */
function answer(channel: IpcChannel, args: unknown[]): unknown {
  switch (channel) {
    case IPC_CHANNELS.appGetInfo:
      return {
        name: 'Adversarial Wiki',
        version: app.getVersion(),
        electronVersion: process.versions.electron,
        platform: 'win32',
        arch: 'x64',
        packaged: true,
        ipcContractVersion: IPC_CONTRACT_VERSION,
      };
    case IPC_CHANNELS.settingsGet:
      return {
        // A key is "set" so the answer box shows as it does in normal use; no key exists.
        apiKey: { configured: true, anthropicKeyRemoved: false },
        storage: { persistent: true, warning: null },
        workspace: { path: 'C:\\Example', topicsDir: 'C:\\Example\\topics', defaultPath: 'C:\\Example' },
        model: { value: DEFAULT_MODEL, isDefault: true, defaultValue: DEFAULT_MODEL },
        firstRun: false,
        appVersion: app.getVersion(),
      };
    case IPC_CHANNELS.topicsList:
      return { topics: [topicSummary, { ...topicSummary, name: LONG_TOPIC }] };
    case IPC_CHANNELS.topicsGet:
      return {
        found: true,
        topic: {
          ...topicSummary,
          name: args[0],
          sides: { pro: { compiled: true, pages: pages(args[0], 'pro') }, con: { compiled: true, pages: pages(args[0], 'con') } },
        },
      };
    case IPC_CHANNELS.topicsReadPage: {
      const [topic, side, page] = args as [string, string, string];
      if (!pages(topic, side).includes(page)) return { found: false };
      const content = readTopicPage(topic, side, page);
      return { found: true, page: { side, name: page, content, modified: '2026-01-15T10:00:00Z' } };
    }
    case IPC_CHANNELS.topicsLint:
      return { found: true, passed: true, pro: { passed: true, issues: 0, details: [] }, con: { passed: true, issues: 0, details: [] } };
    case IPC_CHANNELS.debatesList: {
      const shown = isLong(args[0]) ? longDebate : debate;
      return {
        found: true,
        debates: [
          {
            debateId: shown.debateId,
            question: shown.question,
            status: 'open',
            rounds: 0,
            roundsRemaining: 10,
            created: shown.created,
            updated: shown.updated,
            resumable: true,
          },
        ],
      };
    }
    case IPC_CHANNELS.debatesGet: {
      const shown = isLong(args[0]) ? longDebate : debate;
      return {
        found: true,
        debateId: shown.debateId,
        resumable: true,
        output: '',
        debate: { ...shown, topic: args[0], status: 'open', maxRounds: 10, roundsRemaining: 10, nextRound: 2, rounds: [] },
      };
    }
    default:
      throw new Error(`The screenshot harness does not serve ${channel}`);
  }
}

protocol.registerSchemesAsPrivileged([{ scheme: APP_SCHEME, privileges: { standard: true, secure: true } }]);

async function waitFor(win: BrowserWindow, expression: string, what: string, timeoutMs = 20000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await win.webContents.executeJavaScript(`Boolean(${expression})`)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

async function run(): Promise<void> {
  await app.whenReady();
  const ses = session.defaultSession;
  // The app's own session hardening, with every refused request recorded.
  hardenSession(
    {
      setPermissionRequestHandler: (h) => ses.setPermissionRequestHandler(h),
      setPermissionCheckHandler: (h) => ses.setPermissionCheckHandler(h),
      setDevicePermissionHandler: (h) => ses.setDevicePermissionHandler(h),
      setDisplayMediaRequestHandler: (h) => ses.setDisplayMediaRequestHandler(h),
      webRequest: {
        onBeforeRequest: (listener: RequestListener) =>
          ses.webRequest.onBeforeRequest((details, callback) =>
            listener(details, (response) => {
              if (response.cancel) blockedRequests.push(details.url);
              callback(response);
            }),
          ),
      },
    } as Parameters<typeof hardenSession>[0],
    false,
  );
  protocol.handle(APP_SCHEME, createRendererProtocolHandler(rendererRoot));
  for (const channel of Object.values(IPC_CHANNELS)) {
    ipcMain.handle(channel, (_event, ...args: unknown[]) => answer(channel, args));
  }

  const win = new BrowserWindow({
    width,
    height,
    useContentSize: true,
    show: false,
    backgroundColor: '#ffffff',
    // Offscreen rendering: the page size does not depend on a display or its resolution.
    webPreferences: { ...secureWebPreferences(preloadPath, false), offscreen: true },
  });
  hardenWebContents(win.webContents, (url) => problems.push(`tried to open a link: ${url}`));
  win.webContents.on('console-message', (details) => {
    if (details.level === 'error' || details.level === 'warning') problems.push(`console ${details.level}: ${details.message}`);
  });
  win.webContents.on('preload-error', (_event, _path, error) => problems.push(`preload error: ${String(error)}`));
  win.webContents.on('render-process-gone', (_event, details) => problems.push(`renderer gone: ${details.reason}`));

  // The viewport is set through the DevTools protocol, as headless browsers do, so its size and
  // pixel density do not depend on the machine's screen (a CI runner's screen is 1024x768).
  const cdp = win.webContents.debugger;
  cdp.attach('1.3');
  const viewport = (h: number) =>
    cdp.sendCommand('Emulation.setDeviceMetricsOverride', { width, height: h, deviceScaleFactor: scale, mobile: false });
  await win.loadURL(RENDERER_ENTRY_URL);
  await viewport(height);
  await cdp.sendCommand('Emulation.setScrollbarsHidden', { hidden: true });
  const item = `document.querySelector('.topic-item[data-topic="${TOPIC}"]')`;
  await waitFor(win, item, 'the example topic in the topic list');
  await win.webContents.executeJavaScript(`${item}.click()`);
  // The split view is ready when both halves list their claims and the question is the heading.
  await waitFor(
    win,
    `document.querySelectorAll('#claims-pro .claim, #claims-con .claim').length >= 6 &&
     document.getElementById('split-question')?.textContent?.includes('four-day week')`,
    'the Both sides view',
  ).catch(async (error: unknown) => {
    const html = await win.webContents.executeJavaScript('document.body.innerHTML.slice(0, 4000)');
    throw new Error(`${String(error)}\n${html}`);
  });
  // Drop the focus ring from the click, and let layout and any (reduced) transition settle.
  await win.webContents.executeJavaScript('document.activeElement?.blur?.()');
  await new Promise((resolve) => setTimeout(resolve, 800));
  // The topic scrolls inside its own panel: grow the viewport until all of it shows (question,
  // both halves, questions and answer box), within a limit.
  const overflow = async () =>
    Number(
      await win.webContents.executeJavaScript(`Math.max(0, ...[...document.querySelectorAll('*')]
        .filter((e) => /auto|scroll/.test(getComputedStyle(e).overflowY))
        .map((e) => e.scrollHeight - e.clientHeight))`),
    );
  let finalHeight = height;
  for (let i = 0; i < 5 && finalHeight < maxHeight; i += 1) {
    const hidden = await overflow();
    if (hidden <= 0) break;
    finalHeight = Math.min(finalHeight + hidden, maxHeight);
    await viewport(finalHeight);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (!process.argv.includes('--layout-only')) {
    const shot = (await cdp.sendCommand('Page.captureScreenshot', { format: 'png', fromSurface: true })) as { data: string };
    const png = Buffer.from(shot.data, 'base64');
    if (png.length < 10000) problems.push(`the captured image is only ${png.length} bytes`);
    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(out, png);
    console.log(`Wrote ${out} (${width}x${finalHeight} CSS pixels at ${scale}x, ${png.length} bytes)`);
  }
  await checkLayout(win, cdp);
}

/** Window sizes the layout check runs at: the app's minimum (main.ts) and default, and a few between. */
const LAYOUT_SIZES: ReadonlyArray<readonly [number, number]> = [
  [800, 560],
  [1200, 800],
  [1366, 720],
  [1280, 800],
  [700, 800],
];
/** The room between the pinned side header and the answer box must be at least this share of the scroll area. */
const MIN_BAND_SHARE = 0.4;

/**
 * Measures the Both sides view of the generated long topic in the real page (issue #61). The
 * pinned parts are each side's label row and the answer box; everything else must be reachable
 * between them. Thresholds are shares of the scroll area, so Windows and Linux fonts both pass.
 */
async function checkLayout(win: BrowserWindow, cdp: Electron.Debugger): Promise<void> {
  const js = <T>(code: string) => win.webContents.executeJavaScript(code) as Promise<T>;
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const key = async (name: string, code: string, keyCode: number) => {
    await cdp.sendCommand('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: name, code, windowsVirtualKeyCode: keyCode });
    if (name === 'Enter') await cdp.sendCommand('Input.dispatchKeyEvent', { type: 'char', text: '\r', key: name, code, windowsVirtualKeyCode: keyCode });
    await cdp.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code, windowsVirtualKeyCode: keyCode });
  };
  await js(`document.getElementById('header-library').click()`);
  const item = `document.querySelector('.topic-item[data-topic="${LONG_TOPIC}"]')`;
  await waitFor(win, item, 'the layout-check topic in the topic list');
  await js(`${item}.click()`);
  await waitFor(
    win,
    `document.querySelectorAll('#claims-pro .claim, #claims-con .claim').length === ${LONG_CLAIMS * 2} &&
     document.querySelectorAll('#questions-list li').length === ${LONG_QUESTIONS}`,
    'the layout-check topic on Both sides',
  );
  // The pinned region for an element: the scroll area below its side's pinned row, above the answer box.
  const helpers = `
    const box = document.getElementById('home-view');
    const form = document.getElementById('answer-form');
    const band = (el) => {
      const view = box.getBoundingClientRect();
      const half = el ? el.closest('.half') : null;
      const head = half ? half.querySelector('.half-head').offsetHeight : Math.max(...[...document.querySelectorAll('.half-head')].map((h) => h.offsetHeight));
      return { top: view.top + head, bottom: Math.min(view.bottom, form.getBoundingClientRect().top), view };
    };
    const clear = (el) => { const r = el.getBoundingClientRect(); const b = band(el); return r.top >= b.top - 1 && r.bottom <= b.bottom + 1; };`;
  for (const [w, h] of LAYOUT_SIZES) {
    await cdp.sendCommand('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
    await js(`document.activeElement?.blur?.(); document.getElementById('home-view').scrollTop = 0`);
    await sleep(400);
    const size = `${w}x${h}`;
    const m = await js<{
      area: number; head: number; form: number; band: number; overflowX: number; atTop: number; stanceAtTop: boolean;
      unreachable: string[]; emptyPositions: number; positions: number;
    }>(`(async () => {${helpers}
      const settle = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const b = band(null);
      const rows = [...document.querySelectorAll('.claims .claim')];
      const full = () => rows.filter(clear).length;
      const stance = document.getElementById('stance-pro').getBoundingClientRect();
      const result = {
        area: Math.round(b.view.height),
        head: Math.max(...[...document.querySelectorAll('.half-head')].map((h) => h.offsetHeight)),
        form: Math.round(form.getBoundingClientRect().height),
        band: Math.round(b.bottom - b.top),
        overflowX: Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, box.scrollWidth - box.clientWidth),
        atTop: full(),
        stanceAtTop: stance.top >= b.view.top && stance.bottom <= b.bottom,
        unreachable: [],
        emptyPositions: 0,
        positions: 0,
      };
      // Every claim row can be scrolled fully clear of the pinned parts.
      for (const row of rows) {
        box.scrollTop += row.getBoundingClientRect().top - band(row).top;
        await settle();
        if (!clear(row)) result.unreachable.push(row.dataset.page);
      }
      // Each side's stance (not pinned) can be scrolled fully into view too.
      for (const stance of document.querySelectorAll('.stance')) {
        box.scrollTop += stance.getBoundingClientRect().top - band(stance).top;
        await settle();
        if (!clear(stance)) result.unreachable.push(stance.id);
      }
      // Scrolling through the claim lists, every position shows at least one whole claim.
      const first = rows[0].getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
      const lists = [...document.querySelectorAll('.claims')].map((l) => l.getBoundingClientRect().bottom - box.getBoundingClientRect().top + box.scrollTop);
      const last = Math.max(...lists) - (b.bottom - b.view.top);
      for (let y = Math.max(0, first - b.band); y <= last; y += 40) {
        box.scrollTop = y;
        await settle();
        result.positions += 1;
        if (box.scrollTop + 1 < y) break;
        if (rows.filter(clear).length === 0 && rows.some((r) => { const q = r.getBoundingClientRect(); return q.bottom > band(r).top && q.top < band(r).bottom; })) result.emptyPositions += 1;
      }
      box.scrollTop = 0;
      return result;
    })()`);
    const minBand = Math.round(m.area * MIN_BAND_SHARE);
    if (m.band < minBand) problems.push(`layout ${size}: only ${m.band}px between the pinned header (${m.head}px) and answer box (${m.form}px) of a ${m.area}px scroll area; at least ${minBand}px expected`);
    if (m.overflowX > 0) problems.push(`layout ${size}: ${m.overflowX}px horizontal overflow`);
    if (m.unreachable.length > 0) problems.push(`layout ${size}: claims that cannot be scrolled clear of the pinned parts: ${m.unreachable.join(', ')}`);
    if (m.emptyPositions > 0) problems.push(`layout ${size}: ${m.emptyPositions} scroll positions show claims only partly`);

    // Tab through the view: no focused control may sit behind the pinned header or answer box.
    await js(`document.getElementById('home-view').scrollTop = 0; document.getElementById('split-question').focus()`);
    const hidden: string[] = [];
    let stops = 0;
    for (let i = 0; i < 200; i += 1) {
      await key('Tab', 'Tab', 9);
      await sleep(30);
      const where = await js<{ inView: boolean; ok: boolean; label: string } | null>(`(() => {${helpers}
        const el = document.activeElement;
        if (!el || !document.getElementById('split-view').contains(el)) return null;
        const pinned = form.contains(el) || el.closest('.half-head') !== null;
        return { inView: true, ok: pinned || clear(el), label: (el.id || el.className) + ' ' + (el.textContent || '').trim().slice(0, 30) };
      })()`);
      if (where === null) break;
      stops += 1;
      if (!where.ok) hidden.push(where.label);
    }
    if (stops < LONG_CLAIMS * 2) problems.push(`layout ${size}: Tab reached only ${stops} controls in the view`);
    if (hidden.length > 0) problems.push(`layout ${size}: ${hidden.length} Tab stops hidden behind the pinned parts: ${hidden.slice(0, 5).join(' | ')}`);

    // Back from a claim page returns focus to a claim that is fully in view.
    await js(`(() => { const rows = document.querySelectorAll('#claims-pro .claim-name'); rows[rows.length - 2].focus(); })()`);
    await key('Enter', 'Enter', 13);
    await waitFor(win, `!document.getElementById('claim-reader').hidden && document.getElementById('reader-content').textContent.length > 0`, 'the claim page');
    await js(`document.getElementById('reader-back').click()`);
    await sleep(300);
    const back = await js<boolean>(`(() => {${helpers}
      const el = document.activeElement;
      return Boolean(el && el.classList.contains('claim-name') && clear(el));
    })()`);
    if (!back) problems.push(`layout ${size}: Back from a claim page left the focused claim hidden`);
    console.log(
      `Layout ${size}: scroll area ${m.area}px, pinned header ${m.head}px, answer box ${m.form}px, room for claims ${m.band}px (min ${minBand}), ` +
        `whole claims at the top ${m.atTop}, stance in view at the top ${m.stanceAtTop}, Tab stops ${stops} (hidden ${hidden.length}), Back focus in view ${back}`,
    );
  }
}

run()
  .catch((error: unknown) => problems.push(error instanceof Error ? (error.stack ?? error.message) : String(error)))
  .finally(() => {
    for (const url of blockedRequests) problems.push(`blocked request: ${url}`);
    for (const problem of problems) console.error(problem);
    app.exit(problems.length === 0 ? 0 : 1);
  });
