/**
 * Electron main process: the only place with Node and OS access. It serves
 * the bundled renderer over `app://wiki`, locks down every WebContents and
 * the session, and answers a small, validated IPC surface.
 */
import { app, BrowserWindow, dialog, ipcMain, Menu, protocol, session, shell } from 'electron';
import path from 'node:path';
import { IPC_CONTRACT_VERSION, type AppInfo } from '../shared/ipc-contract.ts';
import { createExternalLinkOpener } from './external-links.ts';
import { hardenSession, hardenWebContents } from './harden.ts';
import { createIpcHandlers, registerIpcHandlers } from './ipc.ts';
import { APP_SCHEME, RENDERER_ENTRY_URL, secureWebPreferences } from './policy.ts';
import { createRendererProtocolHandler } from './renderer-protocol.ts';
import { parseSelfCheckOutput } from './self-check-args.ts';
import { runSelfCheck, writeSelfCheckReport } from './self-check.ts';

const selfCheckOutput = parseSelfCheckOutput(process.argv);
const allowDevTools = !app.isPackaged && selfCheckOutput === null;
const rendererRoot = path.join(__dirname, '..', 'renderer');
const preloadPath = path.join(__dirname, '..', 'preload', 'preload.cjs');

const trustedWebContentsIds = new Set<number>();
let mainWindow: BrowserWindow | null = null;

// Self-check never opens anything: it records the request and declines.
const confirmRequests: string[] = [];
const openedUrls: string[] = [];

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

  void app.whenReady().then(() => {
    if (app.isPackaged) Menu.setApplicationMenu(null);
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
