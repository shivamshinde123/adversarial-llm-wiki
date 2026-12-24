/**
 * Navigation, window and permission lock-down. Only type imports from
 * Electron, so the wiring is tested with small fakes.
 */
import type { Session, WebContents } from 'electron';
import { isAllowedNavigation, isAllowedRequestUrl } from './policy.ts';
import { parseExternalUrl } from '../shared/ipc-contract.ts';

/** The parts of WebContents the hardening code touches. */
export type HardenableContents = Pick<WebContents, 'on' | 'setWindowOpenHandler'>;

/**
 * Applied to every WebContents the app creates, including any created
 * unexpectedly. Document navigation away from the bundled entry point is
 * cancelled, webviews never attach, and every `window.open` or
 * `target=_blank` is denied. A denied http(s) link is passed to
 * `onExternalLink`, which asks the user before opening it in the browser.
 */
export function hardenWebContents(contents: HardenableContents, onExternalLink: (url: string) => void): void {
  const blockUnlessAllowed = (event: { url: string; preventDefault: () => void }): void => {
    if (!isAllowedNavigation(event.url)) event.preventDefault();
  };
  contents.on('will-navigate', blockUnlessAllowed);
  contents.on('will-frame-navigate', blockUnlessAllowed);
  contents.on('will-redirect', blockUnlessAllowed);
  contents.on('will-attach-webview', (event) => event.preventDefault());
  contents.setWindowOpenHandler(({ url }) => {
    const external = parseExternalUrl(url);
    if (external !== null) onExternalLink(external);
    return { action: 'deny' };
  });
}

/** The parts of Session the hardening code touches. */
export type HardenableSession = Pick<
  Session,
  'setPermissionRequestHandler' | 'setPermissionCheckHandler' | 'setDevicePermissionHandler' | 'setDisplayMediaRequestHandler'
> & {
  readonly webRequest: Pick<Session['webRequest'], 'onBeforeRequest'>;
};

/**
 * Denies every permission (camera, notifications, clipboard, HID, screen
 * capture and so on) and cancels every request that is not for a bundled
 * `app://wiki` asset, so the renderer can never load remote content.
 */
export function hardenSession(ses: HardenableSession, allowDevTools: boolean): void {
  ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  ses.setDevicePermissionHandler(() => false);
  ses.setDisplayMediaRequestHandler((_request, callback) => callback({}));
  ses.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !isAllowedRequestUrl(details.url, allowDevTools) });
  });
}
