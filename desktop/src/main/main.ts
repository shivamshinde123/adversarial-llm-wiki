/**
 * Electron main process: the only place with Node and OS access. It serves
 * the bundled renderer over `app://wiki`, locks down every WebContents and
 * the session, answers a small, validated IPC surface, owns the bundled
 * Python helper process (started at launch, stopped before quit), and keeps
 * the settings and the encrypted API key (see `settings-service.ts`).
 */
import { app, BrowserWindow, dialog, ipcMain, Menu, net, protocol, safeStorage, session, shell } from 'electron';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CompileEvent } from '../shared/compile-contract.ts';
import type { DebateEvent } from '../shared/debate-contract.ts';
import { IPC_CONTRACT_VERSION, IPC_EVENT_CHANNELS, type AppInfo } from '../shared/ipc-contract.ts';
import { SOURCE_EXTENSIONS } from '../shared/topics-contract.ts';
import { windowIconPath } from './app-icon.ts';
import { CompileService } from './compile-service.ts';
import { DebateService } from './debate-service.ts';
import { createExternalLinkOpener } from './external-links.ts';
import { hardenSession, hardenWebContents } from './harden.ts';
import { helperCommand, helperEnvironment, HelperProcess } from './helper-process.ts';
import { runHelperSmoke, writeHelperSmokeReport } from './helper-smoke.ts';
import { createIpcHandlers, registerIpcHandlers } from './ipc.ts';
import { describe, KeyStore } from './key-store.ts';
import { createFileLogger, type Logger } from './logger.ts';
import { APP_SCHEME, RENDERER_ENTRY_URL, secureWebPreferences } from './policy.ts';
import { createBeforeQuitHandler } from './quit-guard.ts';
import { createRendererProtocolHandler } from './renderer-protocol.ts';
import { runSelfCheck, writeSelfCheckReport } from './self-check.ts';
import { SettingsService } from './settings-service.ts';
import { SettingsStore } from './settings-store.ts';
import { TopicsService } from './topics-service.ts';
import { parseTestHook } from './test-hooks.ts';

// CI-only switches; a normal launch (and any launch without the CI env var) ignores them.
const testHook = parseTestHook(process.argv, process.env);
const selfCheckOutput = testHook.mode === 'self-check' ? testHook.output : null;
const allowDevTools = !app.isPackaged && testHook.mode === 'none';
const rendererRoot = path.join(__dirname, '..', 'renderer');
const preloadPath = path.join(__dirname, '..', 'preload', 'preload.cjs');
const windowIcon = windowIconPath(__dirname, process.platform);

const trustedWebContentsIds = new Set<number>();
let mainWindow: BrowserWindow | null = null;

// Self-check never opens anything: it records the request and declines.
const confirmRequests: string[] = [];
const openedUrls: string[] = [];

/** The running Python helper; the smoke test swaps in its own fake-mode helper. */
let helper: HelperProcess | null = null;

/** The main-process log file, from `ready` on; the console before that. */
let logger: Logger | null = null;
const log = {
  info: (line: string) => (logger ? logger.info(line) : console.log(line)),
  warn: (line: string) => (logger ? logger.warn(line) : console.warn(line)),
  error: (line: string) => (logger ? logger.error(line) : console.error(line)),
};

function createHelper(options: {
  fake: boolean;
  cwd: string;
  configure?: () => Record<string, unknown> | null | Promise<Record<string, unknown> | null>;
}): HelperProcess {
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
    onLog: (line) => log.info(`[helper] ${line}`),
    onStateChange: (state, detail) => log.info(`[helper] ${state}: ${detail}`),
  });
}

async function stopHelper(): Promise<void> {
  await helper?.stop().catch((error: unknown) => log.error(`[helper] stop failed: ${describe(error)}`));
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

async function chooseWorkspaceFolder(defaultPath: string): Promise<string | null> {
  if (selfCheckOutput !== null) return null;
  const options = {
    title: 'Choose the workspace folder',
    buttonLabel: 'Use this folder',
    defaultPath,
    properties: ['openDirectory' as const, 'createDirectory' as const, 'dontAddToRecent' as const],
  };
  const result =
    mainWindow !== null ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options);
  const chosen = result.canceled ? undefined : result.filePaths[0];
  return chosen !== undefined && path.isAbsolute(chosen) ? chosen : null;
}

async function chooseSourceFiles(): Promise<readonly string[] | null> {
  if (selfCheckOutput !== null) return null;
  const options = {
    title: 'Add source files',
    buttonLabel: 'Add',
    filters: [{ name: 'Sources (.md, .txt, .url)', extensions: SOURCE_EXTENSIONS.map((ext) => ext.slice(1)) }],
    properties: ['openFile' as const, 'multiSelections' as const, 'dontAddToRecent' as const],
  };
  const result =
    mainWindow !== null ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options);
  if (result.canceled) return null;
  return result.filePaths.filter((chosen) => path.isAbsolute(chosen));
}

/** Sends an event to the app window only: never to an untrusted or closed WebContents. */
function sendToAppWindow(channel: string, event: unknown): void {
  const window = mainWindow;
  if (window === null || window.isDestroyed()) return;
  const contents = window.webContents;
  if (contents.isDestroyed() || !trustedWebContentsIds.has(contents.id)) return;
  contents.send(channel, event);
}

function sendCompileEvent(event: CompileEvent): void {
  sendToAppWindow(IPC_EVENT_CHANNELS.compileEvent, event);
}

function sendDebateEvent(event: DebateEvent): void {
  sendToAppWindow(IPC_EVENT_CHANNELS.debateEvent, event);
}

function createMainWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 560,
    show: false,
    title: 'Adversarial Wiki',
    icon: windowIcon,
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
    log.error(`[self-check] failed: ${String(error)}`);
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
    log.error(`[helper-smoke] failed: ${String(error)}`);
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
    const userData = app.getPath('userData');
    app.setAppLogsPath();
    logger = createFileLogger({ directory: app.getPath('logs'), console: !app.isPackaged });
    const fileLogger = logger;
    log.info(`app ${app.getVersion()} starting (electron ${process.versions.electron}, ${process.platform}-${process.arch})`);
    const service = new SettingsService({
      keyStore: new KeyStore({ safeStorage, directory: userData, platform: process.platform, log: log.info }),
      settingsStore: new SettingsStore({ directory: userData, log: log.info }),
      helper: () => helper,
      chooseFolder: chooseWorkspaceFolder,
      documentsDir: app.getPath('documents'),
      appVersion: app.getVersion(),
      log: log.info,
      onSecret: (secret) => fileLogger.addSecret(secret),
    });
    void service.init().catch((error: unknown) => log.error(`settings: could not load: ${describe(error)}`));
    // Settings, including the key, reach the helper only in `configure` on stdin.
    helper = createHelper({ fake: false, cwd: userData, configure: () => service.helperConfigureParams() });
    helper.start();
    helper.ready().catch((error: unknown) => log.error(`[helper] not available: ${describe(error)}`));
    hardenSession(session.defaultSession, allowDevTools);
    protocol.handle(APP_SCHEME, createRendererProtocolHandler(rendererRoot));
    registerIpcHandlers(
      ipcMain,
      createIpcHandlers({
        getAppInfo,
        openExternal,
        openLogs: async () => {
          if (selfCheckOutput !== null) return false;
          // openPath resolves with an error string, or '' on success.
          const failure = await shell.openPath(fileLogger.directory);
          if (failure !== '') log.warn('[ipc] the logs folder could not be opened');
          return failure === '';
        },
        settings: service,
        topics: new TopicsService({ helper: () => helper, log: log.info }),
        compile: new CompileService({
          helper: () => helper,
          keyConfigured: async () => (await service.view()).apiKey.configured,
          isOnline: () => net.isOnline(),
          sendEvent: sendCompileEvent,
          chooseFiles: chooseSourceFiles,
          log: log.info,
        }),
        debates: new DebateService({
          helper: () => helper,
          keyConfigured: async () => (await service.view()).apiKey.configured,
          isOnline: () => net.isOnline(),
          sendEvent: sendDebateEvent,
          log: log.info,
        }),
        trustedWebContentsIds,
        onRejected: (channel, reason) => log.warn(`[ipc] rejected ${channel}: ${reason}`),
        onFailed: (channel, error) => log.error(`[ipc] ${channel} failed: ${describe(error)}`),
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
