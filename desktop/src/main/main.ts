/**
 * Electron main process: the only place with Node and OS access. It serves
 * the bundled renderer over `app://wiki`, locks down every WebContents and
 * the session, answers a small, validated IPC surface, and owns the bundled
 * Python helper process (started at launch, stopped before quit).
 */
import { app, BrowserWindow, dialog, ipcMain, Menu, protocol, session, shell } from 'electron';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { IPC_CONTRACT_VERSION, type AppInfo } from '../shared/ipc-contract.ts';
import { createExternalLinkOpener } from './external-links.ts';
import { hardenSession, hardenWebContents } from './harden.ts';
import { helperCommand, helperEnvironment, HelperProcess } from './helper-process.ts';
import { runHelperSmoke, writeHelperSmokeReport } from './helper-smoke.ts';
import { createIpcHandlers, registerIpcHandlers } from './ipc.ts';
import { APP_SCHEME, RENDERER_ENTRY_URL, secureWebPreferences } from './policy.ts';
import { createBeforeQuitHandler } from './quit-guard.ts';
import { createRendererProtocolHandler } from './renderer-protocol.ts';
import { runSelfCheck, writeSelfCheckReport } from './self-check.ts';
import { parseTestHook } from './test-hooks.ts';

// CI-only switches; a normal launch (and any launch without the CI env var) ignores them.
const testHook = parseTestHook(process.argv, process.env);
const selfCheckOutput = testHook.mode === 'self-check' ? testHook.output : null;
const allowDevTools = !app.isPackaged && testHook.mode === 'none';
const rendererRoot = path.join(__dirname, '..', 'renderer');
const preloadPath = path.join(__dirname, '..', 'preload', 'preload.cjs');

const trustedWebContentsIds = new Set<number>();
let mainWindow: BrowserWindow | null = null;

// Self-check never opens anything: it records the request and declines.
const confirmRequests: string[] = [];
const openedUrls: string[] = [];

/** The running Python helper; the smoke test swaps in its own fake-mode helper. */
let helper: HelperProcess | null = null;

function createHelper(options: { fake: boolean; cwd: string; configure?: () => Record<string, unknown> | null }): HelperProcess {
  const { command, args } = helperCommand({
    packaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
    platform: process.platform,
    // Development only: point at a virtualenv's python. A packaged build ignores it.
    devPython: app.isPackaged ? undefined : process.env['ADVERSARIAL_WIKI_DEV_PYTHON'],
    fake: options.fake,
    // Slow enough for the smoke test's cancel to land mid-job.
    fakeDelaySeconds: options.fake ? 0.2 : 0,
    join: path.join,
    isAbsolute: path.isAbsolute,
  });
  return new HelperProcess({
    // The key is never in argv or env; it is sent in `configure` on stdin.
    launch: { command, args, env: helperEnvironment(process.env, process.platform), cwd: options.cwd },
    ...(options.configure ? { configure: options.configure } : {}),
    onLog: (line) => console.log(`[helper] ${line}`),
    onStateChange: (state, detail) => console.log(`[helper] ${state}: ${detail}`),
  });
}

async function stopHelper(): Promise<void> {
  await helper?.stop().catch((error: unknown) => console.error('[helper] stop failed', error));
}

// Must run before the app is ready.
protocol.registerSchemesAsPrivileged([{ scheme: APP_SCHEME, privileges: { standard: true, secure: true } }]);
app.enableSandbox();

function getAppInfo(): AppInfo {
  return {
    name: app.getName(),
    version: app.getVersion(),
    electronVersion: process.versions.electron ?? 'unknown',
    platform: process.platform,
    arch: process.arch,
    packaged: app.isPackaged,
    ipcContractVersion: IPC_CONTRACT_VERSION,
  };
}

const openExternal = createExternalLinkOpener({
  confirm: async (url) => {
    if (selfCheckOutput !== null) {
      confirmRequests.push(url);
      return false;
    }
    const options = {
      type: 'question' as const,
      buttons: ['Open in browser', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
      title: 'Open external link',
      message: 'Open this link in your web browser?',
      detail: url,
    };
    const { response } =
      mainWindow !== null ? await dialog.showMessageBox(mainWindow, options) : await dialog.showMessageBox(options);
    return response === 0;
  },
  open: async (url) => {
    if (selfCheckOutput !== null) {
      openedUrls.push(url);
      return;
    }
    await shell.openExternal(url, { activate: true });
  },
});

function createMainWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 560,
    show: false,
    title: 'Adversarial Wiki',
    backgroundColor: '#f7f7f5',
    autoHideMenuBar: true,
    webPreferences: secureWebPreferences(preloadPath, allowDevTools),
  });
  const contentsId = window.webContents.id;
  trustedWebContentsIds.add(contentsId);
  window.on('closed', () => {
    trustedWebContentsIds.delete(contentsId);
    if (mainWindow === window) mainWindow = null;
  });
  if (selfCheckOutput === null) window.once('ready-to-show', () => window.show());
  void window.loadURL(RENDERER_ENTRY_URL);
  return window;
}

async function selfCheckAndQuit(window: BrowserWindow, output: string): Promise<void> {
  let pass = false;
  try {
    const results = await runSelfCheck({
      window,
      session: session.defaultSession,
      confirmRequests,
      openedUrls,
      createUntrustedWindow: () => {
        // Same preload and preferences, but never added to trustedWebContentsIds.
        const untrusted = new BrowserWindow({ show: false, webPreferences: secureWebPreferences(preloadPath, false) });
        void untrusted.loadURL(RENDERER_ENTRY_URL);
        return untrusted;
      },
    });
    pass = await writeSelfCheckReport(output, results);
  } catch (error) {
    console.error('[self-check] failed', error);
  }
  // app.exit skips before-quit, so stop the helper here.
  await stopHelper();
  app.exit(pass ? 0 : 1);
}

async function helperSmokeAndQuit(output: string): Promise<void> {
  let pass = false;
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'adversarial-wiki-smoke-'));
  try {
    const report = await runHelperSmoke({
      workDir,
      packaged: app.isPackaged,
      createHelper: (configure) => (helper = createHelper({ fake: true, cwd: workDir, configure })),
      createDefaultHelper: () => (helper = createHelper({ fake: false, cwd: workDir })),
    });
    pass = await writeHelperSmokeReport(output, report);
  } catch (error) {
    console.error('[helper-smoke] failed', error);
  }
  await stopHelper();
  await rm(workDir, { recursive: true, force: true }).catch(() => {});
  app.exit(pass ? 0 : 1);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow === null) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  // Every WebContents, including any created unexpectedly, is locked down.
  app.on('web-contents-created', (_event, contents) => {
    hardenWebContents(contents, (url) => void openExternal(url));
  });

  app.on('window-all-closed', () => app.quit());
  // Quit waits for the helper to stop; a last-resort kill covers abrupt exits.
  app.on('before-quit', createBeforeQuitHandler(() => helper, () => app.quit()));
  process.on('exit', () => helper?.killNow());

  void app.whenReady().then(() => {
    if (app.isPackaged) Menu.setApplicationMenu(null);
    if (testHook.mode === 'helper-smoke') {
      // No window: drive the fake-mode helper, write the report and exit.
      void helperSmokeAndQuit(testHook.output);
      return;
    }
    helper = createHelper({ fake: false, cwd: app.getPath('userData') });
    helper.start();
    helper.ready().catch((error: unknown) => console.error('[helper] not available', error));
    hardenSession(session.defaultSession, allowDevTools);
    protocol.handle(APP_SCHEME, createRendererProtocolHandler(rendererRoot));
    registerIpcHandlers(
      ipcMain,
      createIpcHandlers({
        getAppInfo,
        openExternal,
        trustedWebContentsIds,
        onRejected: (channel, reason) => console.warn(`[ipc] rejected ${channel}: ${reason}`),
      }),
    );
    mainWindow = createMainWindow();
    if (selfCheckOutput !== null) {
      const window = mainWindow;
      window.webContents.once('did-finish-load', () => void selfCheckAndQuit(window, selfCheckOutput));
      window.webContents.once('did-fail-load', () => app.exit(1));
    }
  });
}
