/**
 * Runtime security self-check, run by CI against the packaged app with
 * `--self-check-output=<file>`. It drives the real renderer through the real
 * session, protocol and IPC wiring and records each result. No request
 * leaves the machine: every probe targets a URL the shell blocks.
 */
import { app, type BrowserWindow, type Session } from 'electron';
import { writeFile } from 'node:fs/promises';
import { IPC_CONTRACT_VERSION } from '../shared/ipc-contract.ts';
import { IPC_REJECTED_MESSAGE } from './ipc.ts';
import { CONTENT_SECURITY_POLICY, RENDERER_ENTRY_URL } from './policy.ts';

export interface SelfCheckResult {
  readonly name: string;
  readonly pass: boolean;
  readonly detail: string;
}

export interface SelfCheckContext {
  readonly window: BrowserWindow;
  readonly session: Session;
  /** External link requests that reached the confirmation step. */
  readonly confirmRequests: readonly string[];
  /** URLs handed to the OS; must stay empty because self-check declines every prompt. */
  readonly openedUrls: readonly string[];
  /** Opens the bundled renderer, with the same preload, in a window the shell does not trust. */
  readonly createUntrustedWindow: () => BrowserWindow;
}

/** Example blocked targets. Nothing is sent: CSP and the request filter stop them first. */
const PROBE_URL = 'https://example.com/';

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function evaluate<T>(window: BrowserWindow, code: string): Promise<T> {
  return (await window.webContents.executeJavaScript(code, true)) as T;
}

export async function runSelfCheck(ctx: SelfCheckContext): Promise<SelfCheckResult[]> {
  const results: SelfCheckResult[] = [];
  const record = (name: string, pass: boolean, detail: unknown): void => {
    results.push({ name, pass, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
  };
  const attempt = async (name: string, check: () => Promise<void>): Promise<void> => {
    try {
      await check();
    } catch (error) {
      record(name, false, error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  };
  const { window } = ctx;

  await attempt('renderer loaded from app://wiki', async () => {
    const url = window.webContents.getURL();
    record('renderer loaded from app://wiki', url === RENDERER_ENTRY_URL, url);
  });

  await attempt('no Node globals in renderer', async () => {
    const types = await evaluate<string[]>(
      window,
      '[typeof require, typeof process, typeof module, typeof Buffer, typeof global]',
    );
    record('no Node globals in renderer', types.every((t) => t === 'undefined'), types);
  });

  await attempt('only window.wiki API exposed', async () => {
    const shape = await evaluate<Record<string, unknown>>(
      window,
      `({
        top: Object.keys(window.wiki),
        app: Object.keys(window.wiki.app),
        shell: Object.keys(window.wiki.shell),
        settings: Object.keys(window.wiki.settings),
        topics: Object.keys(window.wiki.topics),
        sources: Object.keys(window.wiki.sources),
        compile: Object.keys(window.wiki.compile),
        debates: Object.keys(window.wiki.debates),
        frozen: Object.isFrozen(window.wiki) && Object.isFrozen(window.wiki.app) && Object.isFrozen(window.wiki.shell)
          && Object.isFrozen(window.wiki.settings) && Object.isFrozen(window.wiki.topics)
          && Object.isFrozen(window.wiki.sources) && Object.isFrozen(window.wiki.compile)
          && Object.isFrozen(window.wiki.debates),
        electron: typeof window.electron, ipcRenderer: typeof window.ipcRenderer
      })`,
    );
    const pass =
      JSON.stringify(shape) ===
      JSON.stringify({
        top: ['app', 'shell', 'settings', 'topics', 'sources', 'compile', 'debates'],
        app: ['getInfo', 'openLogs'],
        shell: ['openExternal'],
        settings: ['get', 'setApiKey', 'removeApiKey', 'testApiKey', 'chooseWorkspace', 'setModel'],
        topics: ['list', 'get', 'create', 'readPage', 'lint'],
        sources: ['add', 'choose', 'remove'],
        compile: ['start', 'cancel', 'onEvent'],
        debates: ['list', 'get', 'start', 'answer', 'stop', 'onEvent'],
        frozen: true,
        electron: 'undefined',
        ipcRenderer: 'undefined',
      });
    record('only window.wiki API exposed', pass, shape);
  });

  await attempt('a file made by script has no path to add', async () => {
    // webUtils.getPathForFile gives '' for a File the OS did not provide, so
    // the page cannot make the main process read a path of its choosing.
    const result = await evaluate<Record<string, unknown>>(
      window,
      "window.wiki.sources.add('self-check', 'pro', [new File(['x'], 'C:\\\\Windows\\\\win.ini')])",
    );
    const rejected = Array.isArray(result['rejected']) ? (result['rejected'] as Array<Record<string, unknown>>) : [];
    record(
      'a file made by script has no path to add',
      result['found'] === true && Array.isArray(result['added']) && (result['added'] as unknown[]).length === 0
        && rejected.length === 1 && rejected[0]?.['reason'] === 'not_a_file',
      result,
    );
  });

  await attempt('trusted IPC round trip', async () => {
    const info = await evaluate<Record<string, unknown>>(window, 'window.wiki.app.getInfo()');
    record('trusted IPC round trip', info['name'] !== undefined && info['ipcContractVersion'] === IPC_CONTRACT_VERSION, info);
  });

  await attempt('settings reply says only whether a key is set', async () => {
    const view = await evaluate<Record<string, unknown>>(window, 'window.wiki.settings.get()');
    const apiKey = view['apiKey'] as Record<string, unknown> | undefined;
    record(
      'settings reply says only whether a key is set',
      // Two booleans and nothing else: whether a key is set, and whether a saved
      // Anthropic-era key was removed at start-up. Never the key or any part of it.
      apiKey !== undefined && JSON.stringify(Object.keys(apiKey)) === '["configured","anthropicKeyRemoved"]'
        && typeof apiKey['configured'] === 'boolean' && typeof apiKey['anthropicKeyRemoved'] === 'boolean',
      { apiKeyFields: apiKey === undefined ? null : Object.keys(apiKey), model: view['model'] },
    );
  });

  await attempt('renderer script started', async () => {
    // start() writes the version line after its first IPC round trip; a renderer
    // that threw while loading (a missing element, a bundling error) never does.
    let status = '';
    for (let i = 0; i < 100 && !status.startsWith('Version'); i += 1) {
      status = await evaluate<string>(window, `document.getElementById('status')?.textContent ?? ''`);
      if (!status.startsWith('Version')) await delay(100);
    }
    record('renderer script started', status.startsWith('Version'), status);
  });

  await attempt('topic list answered through the helper', async () => {
    const outcome = await evaluate<unknown>(
      window,
      `window.wiki.topics.list().then((r) => ({ topics: r.topics.length, fields: Object.keys(r) }), (e) => 'failed: ' + e.message)`,
    );
    const shape = outcome as { topics?: unknown; fields?: unknown };
    record(
      'topic list answered through the helper',
      typeof shape.topics === 'number' && JSON.stringify(shape.fields) === '["topics"]',
      outcome,
    );
  });

  await attempt('IPC from an untrusted window rejected by main', async () => {
    const untrusted = ctx.createUntrustedWindow();
    try {
      await new Promise<void>((resolve, reject) => {
        untrusted.webContents.once('did-finish-load', () => resolve());
        untrusted.webContents.once('did-fail-load', (_e, code, description) => reject(new Error(`${code} ${description}`)));
      });
      const outcome = await evaluate<string>(
        untrusted,
        `window.wiki.app.getInfo().then(() => 'answered', (e) => 'rejected: ' + e.message)`,
      );
      record(
        'IPC from an untrusted window rejected by main',
        outcome.startsWith('rejected') && outcome.includes(IPC_REJECTED_MESSAGE),
        outcome,
      );
    } finally {
      untrusted.destroy();
    }
  });

  await attempt('non-http external link refused', async () => {
    const outcome = await evaluate<string>(
      window,
      `window.wiki.shell.openExternal('file:///C:/Windows/System32/calc.exe').then(() => 'accepted', (e) => 'refused: ' + e.message)`,
    );
    record('non-http external link refused', outcome.startsWith('refused'), outcome);
  });

  await attempt('eval blocked by CSP', async () => {
    const outcome = await evaluate<string>(
      window,
      `(() => { try { eval('1 + 1'); return 'allowed'; } catch (e) { return 'blocked: ' + e.name; } })()`,
    );
    record('eval blocked by CSP', outcome.startsWith('blocked'), outcome);
  });

  await attempt('inline script blocked by CSP', async () => {
    const outcome = await evaluate<string>(
      window,
      `new Promise((resolve) => {
        const s = document.createElement('script');
        s.textContent = 'window.__inlineRan = true';
        document.head.append(s);
        setTimeout(() => resolve(window.__inlineRan === true ? 'ran' : 'blocked'), 200);
      })`,
    );
    record('inline script blocked by CSP', outcome === 'blocked', outcome);
  });

  await attempt('remote fetch blocked', async () => {
    const outcome = await evaluate<string>(
      window,
      `fetch(${JSON.stringify(PROBE_URL)}).then(() => 'loaded', (e) => 'blocked: ' + e.name)`,
    );
    record('remote fetch blocked', outcome.startsWith('blocked'), outcome);
  });

  await attempt('window.open denied and routed to confirmation', async () => {
    const before = ctx.confirmRequests.length;
    const opened = await evaluate<boolean>(window, `window.open(${JSON.stringify(PROBE_URL)}) === null`);
    await delay(300);
    const routed = ctx.confirmRequests.slice(before);
    record(
      'window.open denied and routed to confirmation',
      opened && routed.length === 1 && routed[0] === PROBE_URL && ctx.openedUrls.length === 0,
      { returnedNull: opened, confirmRequests: routed, openedUrls: ctx.openedUrls },
    );
  });

  await attempt('navigation blocked', async () => {
    await evaluate<void>(window, `location.href = ${JSON.stringify(PROBE_URL)}; undefined`);
    await delay(500);
    const url = window.webContents.getURL();
    record('navigation blocked', url === RENDERER_ENTRY_URL, url);
  });

  await attempt('CSP header on every app:// response', async () => {
    const paths = ['/index.html', '/renderer.js', '/styles.css', '/missing.js', '/../package.json'];
    const seen: Record<string, unknown> = {};
    let pass = true;
    for (const p of paths) {
      const response = await ctx.session.fetch(`app://wiki${p}`);
      const csp = response.headers.get('content-security-policy');
      seen[p] = { status: response.status, csp: csp === CONTENT_SECURITY_POLICY };
      pass &&= csp === CONTENT_SECURITY_POLICY;
    }
    record('CSP header on every app:// response', pass, seen);
  });

  await attempt('renderer process sandboxed', async () => {
    const pid = window.webContents.getOSProcessId();
    const metric = app.getAppMetrics().find((m) => m.pid === pid);
    // `sandboxed` is reported on Windows and macOS only.
    const sandboxed = metric?.sandboxed;
    record(
      'renderer process sandboxed',
      process.platform === 'linux' ? sandboxed !== false : sandboxed === true,
      { platform: process.platform, sandboxed: sandboxed ?? 'not reported' },
    );
  });

  return results;
}

export async function writeSelfCheckReport(file: string, results: readonly SelfCheckResult[]): Promise<boolean> {
  const pass = results.length > 0 && results.every((r) => r.pass);
  const report = {
    pass,
    electron: process.versions.electron,
    platform: process.platform,
    arch: process.arch,
    packaged: app.isPackaged,
    results,
  };
  // 'wx': never overwrite an existing file.
  await writeFile(file, `${JSON.stringify(report, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  return pass;
}
