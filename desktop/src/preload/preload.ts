/**
 * Sandboxed preload. Exposes one frozen, typed API object as `window.wiki`
 * through the context bridge; the renderer never receives `ipcRenderer`,
 * channel names or any other Electron object.
 *
 * Two things only the preload can do are passed in as a bridge: resolving
 * the path of a file the user dropped (`webUtils.getPathForFile`, which
 * gives '' for a file built by script, so the page cannot name a path), and
 * listening for compile and debate events from the main process.
 */
import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron';
import {
  IPC_EVENT_CHANNELS,
  IpcValidationError,
  isAllowedChannel,
  type IpcChannel,
  type IpcEventChannel,
} from '../shared/ipc-contract.ts';
import { API_GLOBAL_NAME, createRendererApi } from '../shared/renderer-api.ts';

const EVENT_CHANNELS: ReadonlySet<string> = new Set(Object.values(IPC_EVENT_CHANNELS));

const invoke = (channel: IpcChannel, ...args: unknown[]): Promise<unknown> => {
  if (!isAllowedChannel(channel)) {
    return Promise.reject(new IpcValidationError('Channel not allowed'));
  }
  return ipcRenderer.invoke(channel, ...args);
};

const subscribe = (channel: IpcEventChannel, handler: (payload: unknown) => void): (() => void) => {
  if (!EVENT_CHANNELS.has(channel)) throw new IpcValidationError('Channel not allowed');
  // Only the payload is passed on; the Electron event object never is.
  const listener = (_event: IpcRendererEvent, payload: unknown) => handler(payload);
  ipcRenderer.on(channel, listener);
  return () => void ipcRenderer.removeListener(channel, listener);
};

contextBridge.exposeInMainWorld(
  API_GLOBAL_NAME,
  createRendererApi(invoke, { pathForFile: (file) => webUtils.getPathForFile(file), subscribe }),
);
