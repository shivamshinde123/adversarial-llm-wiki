/**
 * Sandboxed preload. Exposes one frozen, typed API object as `window.wiki`
 * through the context bridge; the renderer never receives `ipcRenderer`,
 * channel names or any other Electron object.
 */
import { contextBridge, ipcRenderer } from 'electron';
import { IpcValidationError, isAllowedChannel, type IpcChannel } from '../shared/ipc-contract.ts';
import { API_GLOBAL_NAME, createRendererApi } from '../shared/renderer-api.ts';

const invoke = (channel: IpcChannel, ...args: unknown[]): Promise<unknown> => {
  if (!isAllowedChannel(channel)) {
    return Promise.reject(new IpcValidationError('Channel not allowed'));
  }
  return ipcRenderer.invoke(channel, ...args);
};

contextBridge.exposeInMainWorld(API_GLOBAL_NAME, createRendererApi(invoke));
