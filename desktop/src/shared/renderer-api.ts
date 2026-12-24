/**
 * The typed API the preload exposes to the renderer as `window.wiki`.
 *
 * The renderer never sees `ipcRenderer`, channel names or Electron objects:
 * only these frozen functions, which validate what they send and what they
 * get back.
 */
import {
  IPC_CHANNELS,
  IpcValidationError,
  parseAppInfo,
  parseExternalUrl,
  parseOpenExternalResult,
  type AppInfo,
  type IpcChannel,
  type OpenExternalResult,
} from './ipc-contract.ts';

export const API_GLOBAL_NAME = 'wiki';

export interface WikiApi {
  readonly app: {
    /** Name, version and runtime facts about the desktop shell. */
    readonly getInfo: () => Promise<AppInfo>;
  };
  readonly shell: {
    /**
     * Asks the main process to open an http(s) link in the default browser.
     * The main process shows the URL and asks the user to confirm first.
     */
    readonly openExternal: (url: string) => Promise<OpenExternalResult>;
  };
}

export type Invoke = (channel: IpcChannel, ...args: unknown[]) => Promise<unknown>;

export function createRendererApi(invoke: Invoke): WikiApi {
  return Object.freeze({
    app: Object.freeze({
      getInfo: async (): Promise<AppInfo> => parseAppInfo(await invoke(IPC_CHANNELS.appGetInfo)),
    }),
    shell: Object.freeze({
      openExternal: async (url: string): Promise<OpenExternalResult> => {
        // Checked here for a fast, clear error; the main process checks again.
        if (parseExternalUrl(url) === null) {
          throw new IpcValidationError('Only http and https links can be opened');
        }
        return parseOpenExternalResult(await invoke(IPC_CHANNELS.shellOpenExternal, url));
      },
    }),
  });
}
