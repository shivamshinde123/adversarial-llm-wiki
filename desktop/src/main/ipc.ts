/**
 * Main-process IPC handlers. Only type imports from Electron, so the handler
 * table is tested under plain Node with fake events.
 *
 * Every handler first checks the sender (known window, main frame, bundled
 * `app://wiki` origin), then validates every argument. A refused request gets
 * one generic error; the reason is reported only to the main-process log.
 */
import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import {
  IPC_CHANNELS,
  IpcValidationError,
  parseNoArgs,
  parseOpenExternalArgs,
  type AppInfo,
  type IpcChannel,
  type OpenExternalResult,
} from '../shared/ipc-contract.ts';
import { isTrustedIpcSender, type IpcSenderInfo } from './policy.ts';

/** The only error text the renderer sees when the main process refuses a request. */
export const IPC_REJECTED_MESSAGE = 'IPC request rejected';

export class IpcRejectedError extends Error {
  constructor() {
    super(IPC_REJECTED_MESSAGE);
    this.name = 'IpcRejectedError';
  }
}

/** The parts of an invoke event the guard relies on. */
export interface InvokeEventLike {
  readonly sender: { readonly id: number; readonly mainFrame: unknown };
  readonly senderFrame: { readonly url: string; readonly origin: string } | null | undefined;
}

export type IpcHandler = (event: InvokeEventLike, ...args: unknown[]) => Promise<unknown>;

export interface IpcDependencies {
  readonly getAppInfo: () => AppInfo;
  /** Validates, confirms with the user, then opens; resolves whether it opened. */
  readonly openExternal: (url: string) => Promise<boolean>;
  /** WebContents IDs of windows the shell created for the bundled renderer. */
  readonly trustedWebContentsIds: ReadonlySet<number>;
  readonly onRejected?: (channel: IpcChannel, reason: string) => void;
}

export function describeSender(event: InvokeEventLike): IpcSenderInfo {
  const frame = event.senderFrame;
  return {
    webContentsId: event.sender.id,
    frameUrl: frame?.url,
    frameOrigin: frame?.origin,
    isMainFrame: frame !== null && frame !== undefined && frame === event.sender.mainFrame,
  };
}

export function createIpcHandlers(deps: IpcDependencies): ReadonlyMap<IpcChannel, IpcHandler> {
  const guard =
    (channel: IpcChannel, handle: (args: readonly unknown[]) => unknown): IpcHandler =>
    async (event, ...args) => {
      if (!isTrustedIpcSender(describeSender(event), deps.trustedWebContentsIds)) {
        deps.onRejected?.(channel, 'untrusted sender');
        throw new IpcRejectedError();
      }
      try {
        return await handle(args);
      } catch (error) {
        if (error instanceof IpcValidationError) {
          deps.onRejected?.(channel, error.message);
          throw new IpcRejectedError();
        }
        throw error;
      }
    };

  return new Map<IpcChannel, IpcHandler>([
    [
      IPC_CHANNELS.appGetInfo,
      guard(IPC_CHANNELS.appGetInfo, (args) => {
        parseNoArgs(args);
        return deps.getAppInfo();
      }),
    ],
    [
      IPC_CHANNELS.shellOpenExternal,
      guard(IPC_CHANNELS.shellOpenExternal, async (args): Promise<OpenExternalResult> => {
        const url = parseOpenExternalArgs(args);
        return { opened: await deps.openExternal(url) };
      }),
    ],
  ]);
}

export function registerIpcHandlers(ipcMain: Pick<IpcMain, 'handle'>, handlers: ReadonlyMap<IpcChannel, IpcHandler>): void {
  for (const [channel, handler] of handlers) {
    ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => handler(event, ...args));
  }
}
