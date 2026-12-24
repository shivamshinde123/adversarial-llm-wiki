/**
 * Security policy for the desktop shell. No runtime `electron` imports, so
 * every rule here is unit tested under plain Node.
 */
import path from 'node:path';

export const APP_SCHEME = 'app';
export const APP_HOST = 'wiki';
export const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;
export const RENDERER_ENTRY_URL = `${APP_ORIGIN}/index.html`;

/**
 * Sent as a header on every response from the `app://` protocol and repeated
 * in index.html. Only bundled scripts and styles load: no inline script, no
 * eval, no remote content, no network, no frames, no plugins.
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "font-src 'self'",
  "connect-src 'none'",
  "media-src 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "child-src 'none'",
  "worker-src 'none'",
  "manifest-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

/** Headers sent with every renderer response, successful or not. */
export const RENDERER_RESPONSE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'content-security-policy': CONTENT_SECURITY_POLICY,
  'x-content-type-options': 'nosniff',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
});

/** The subset of Electron's WebPreferences that the shell pins. */
export interface ShellWebPreferences {
  readonly preload: string;
  readonly sandbox: true;
  readonly contextIsolation: true;
  readonly nodeIntegration: false;
  readonly nodeIntegrationInWorker: false;
  readonly nodeIntegrationInSubFrames: false;
  readonly webSecurity: true;
  readonly allowRunningInsecureContent: false;
  readonly experimentalFeatures: false;
  readonly webviewTag: false;
  readonly navigateOnDragDrop: false;
  readonly safeDialogs: true;
  readonly spellcheck: false;
  readonly devTools: boolean;
}

export function secureWebPreferences(preloadPath: string, allowDevTools: boolean): ShellWebPreferences {
  return Object.freeze({
    preload: preloadPath,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    nodeIntegrationInSubFrames: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    experimentalFeatures: false,
    webviewTag: false,
    navigateOnDragDrop: false,
    safeDialogs: true,
    spellcheck: false,
    devTools: allowDevTools,
  });
}

function parseUrl(url: unknown): URL | null {
  if (typeof url !== 'string' || url.length === 0 || url.length > 2048) {
    return null;
  }
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/** True only for documents served by the shell's own bundled protocol. */
export function isTrustedRendererUrl(url: unknown): boolean {
  const parsed = parseUrl(url);
  return (
    parsed !== null &&
    parsed.protocol === `${APP_SCHEME}:` &&
    parsed.host === APP_HOST &&
    parsed.username === '' &&
    parsed.password === '' &&
    parsed.port === ''
  );
}

/**
 * The renderer is a single page; views change without navigating. The only
 * document navigation allowed is (re)loading the entry point.
 */
export function isAllowedNavigation(url: unknown): boolean {
  const parsed = parseUrl(url);
  return parsed !== null && parsed.href === RENDERER_ENTRY_URL;
}

/** Renderer requests may only load bundled assets (plus DevTools in development). */
export function isAllowedRequestUrl(url: unknown, allowDevTools: boolean): boolean {
  const parsed = parseUrl(url);
  if (parsed === null) {
    return false;
  }
  if (parsed.protocol === `${APP_SCHEME}:`) {
    return isTrustedRendererUrl(url);
  }
  return allowDevTools && (parsed.protocol === 'devtools:' || parsed.protocol === 'chrome-extension:');
}

const MIME_TYPES: Readonly<Record<string, string>> = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
});

export interface ResolvedAsset {
  readonly filePath: string;
  readonly mimeType: string;
}

/**
 * Maps an `app://wiki/...` URL to a file inside the renderer bundle. Returns
 * null for other schemes and hosts, traversal attempts, encoded separators,
 * and file types outside the allowlist.
 */
export function resolveRendererAsset(rendererRoot: string, requestUrl: unknown): ResolvedAsset | null {
  if (!isTrustedRendererUrl(requestUrl)) {
    return null;
  }
  const parsed = new URL(requestUrl as string);
  let pathname: string;
  try {
    pathname = decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }
  if (pathname.includes('\0') || pathname.includes('\\') || pathname.split('/').includes('..')) {
    return null;
  }
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const mimeType = MIME_TYPES[path.extname(relative).toLowerCase()];
  if (mimeType === undefined) {
    return null;
  }
  const root = path.resolve(rendererRoot);
  const filePath = path.resolve(root, relative);
  const fromRoot = path.relative(root, filePath);
  if (fromRoot === '' || fromRoot.startsWith('..') || path.isAbsolute(fromRoot)) {
    return null;
  }
  return { filePath, mimeType };
}

/** Facts about the frame that sent an IPC message. */
export interface IpcSenderInfo {
  readonly webContentsId: number;
  readonly frameUrl: string | undefined;
  readonly frameOrigin: string | undefined;
  readonly isMainFrame: boolean;
}

/**
 * IPC is accepted only from the main frame of a window the shell created,
 * while that frame shows the bundled renderer from `app://wiki`.
 */
export function isTrustedIpcSender(sender: IpcSenderInfo, trustedWebContentsIds: ReadonlySet<number>): boolean {
  return (
    trustedWebContentsIds.has(sender.webContentsId) &&
    sender.isMainFrame &&
    sender.frameOrigin === APP_ORIGIN &&
    isTrustedRendererUrl(sender.frameUrl)
  );
}
