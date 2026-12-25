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
const pages = (side: string) => readdirSync(sideDir(side)).filter((f) => f.endsWith('.md')).sort();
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
      return { topics: [topicSummary] };
    case IPC_CHANNELS.topicsGet:
      return {
        found: true,
        topic: {
          ...topicSummary,
          sides: { pro: { compiled: true, pages: pages('pro') }, con: { compiled: true, pages: pages('con') } },
        },
      };
    case IPC_CHANNELS.topicsReadPage: {
      const [, side, page] = args as [string, string, string];
      if (!pages(side).includes(page)) return { found: false };
      const content = readFileSync(path.join(sideDir(side), page), 'utf8');
      return { found: true, page: { side, name: page, content, modified: '2026-01-15T10:00:00Z' } };
    }
    case IPC_CHANNELS.topicsLint:
      return { found: true, passed: true, pro: { passed: true, issues: 0, details: [] }, con: { passed: true, issues: 0, details: [] } };
    case IPC_CHANNELS.debatesList:
      return {
        found: true,
        debates: [
          {
            debateId: debate.debateId,
            question: debate.question,
            status: 'open',
            rounds: 0,
            roundsRemaining: 10,
            created: debate.created,
            updated: debate.updated,
            resumable: true,
          },
        ],
      };
    case IPC_CHANNELS.debatesGet:
      return {
        found: true,
        debateId: debate.debateId,
        resumable: true,
        output: '',
        debate: { ...debate, topic: TOPIC, status: 'open', maxRounds: 10, roundsRemaining: 10, nextRound: 2, rounds: [] },
      };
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
  const shot = (await cdp.sendCommand('Page.captureScreenshot', { format: 'png', fromSurface: true })) as { data: string };
  const png = Buffer.from(shot.data, 'base64');
  if (png.length < 10000) problems.push(`the captured image is only ${png.length} bytes`);
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, png);
  console.log(`Wrote ${out} (${width}x${finalHeight} CSS pixels at ${scale}x, ${png.length} bytes)`);
}

run()
  .catch((error: unknown) => problems.push(error instanceof Error ? (error.stack ?? error.message) : String(error)))
  .finally(() => {
    for (const url of blockedRequests) problems.push(`blocked request: ${url}`);
    for (const problem of problems) console.error(problem);
    app.exit(problems.length === 0 ? 0 : 1);
  });
