/**
 * Main-process IPC handlers. Only type imports from Electron, so the handler
 * table is tested under plain Node with fake events.
 *
 * Every handler first checks the sender (known window, main frame, bundled
 * `app://wiki` origin), then validates every argument. A refused request gets
 * one generic error, and so does a handler that fails: the renderer never
 * sees a stack trace, a filesystem path, credential-store details or upstream
 * error text. The detail goes to the main-process log only.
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
  type OpenLogsResult,
} from '../shared/ipc-contract.ts';
import {
  parseChooseWorkspaceArgs,
  parseSetApiKeyArgs,
  parseSetModelArgs,
  type KeyTestResult,
  type SettingsView,
  type WorkspaceChoice,
  type WorkspaceChoiceResult,
} from '../shared/settings-contract.ts';
import { parseCreateTopicArgs, parseReadPageArgs, parseTopicArgs } from '../shared/topics-contract.ts';
import {
  parseAddSourcesArgs,
  parseCancelCompileArgs,
  parseChooseSourcesArgs,
  parseRemoveSourceArgs,
  parseStartCompileArgs,
} from '../shared/compile-contract.ts';
import {
  parseAnswerDebateArgs,
  parseGetDebateArgs,
  parseListDebatesArgs,
  parseStartDebateArgs,
  parseStopDebateArgs,
} from '../shared/debate-contract.ts';
import type { CompileHandlers } from './compile-service.ts';
import type { DebateHandlers } from './debate-service.ts';
import { isTrustedIpcSender, type IpcSenderInfo } from './policy.ts';
import type { TopicsHandlers } from './topics-service.ts';

/** The only error text the renderer sees when the main process refuses a request. */
export const IPC_REJECTED_MESSAGE = 'IPC request rejected';
/** The only error text the renderer sees when a handler fails. */
export const IPC_FAILED_MESSAGE = 'The request could not be completed';

export class IpcRejectedError extends Error {
  constructor() {
    super(IPC_REJECTED_MESSAGE);
    this.name = 'IpcRejectedError';
  }
}

export class IpcFailedError extends Error {
  constructor() {
    super(IPC_FAILED_MESSAGE);
    this.name = 'IpcFailedError';
  }
}

/** The parts of an invoke event the guard relies on. */
export interface InvokeEventLike {
  readonly sender: { readonly id: number; readonly mainFrame: unknown };
  readonly senderFrame: { readonly url: string; readonly origin: string } | null | undefined;
}

export type IpcHandler = (event: InvokeEventLike, ...args: unknown[]) => Promise<unknown>;

/** What the settings handlers call; `SettingsService` implements it. */
export interface SettingsHandlers {
  view(): Promise<SettingsView>;
  setApiKey(key: string): Promise<SettingsView>;
  removeApiKey(): Promise<SettingsView>;
  testApiKey(): Promise<KeyTestResult>;
  chooseWorkspace(choice: WorkspaceChoice): Promise<WorkspaceChoiceResult>;
  setModel(model: string | null): Promise<SettingsView>;
}

export interface IpcDependencies {
  readonly getAppInfo: () => AppInfo;
  /** Validates, confirms with the user, then opens; resolves whether it opened. */
  readonly openExternal: (url: string) => Promise<boolean>;
  /** Opens the logs folder in the file manager; resolves whether it opened. */
  readonly openLogs: () => Promise<boolean>;
  readonly settings: SettingsHandlers;
  readonly topics: TopicsHandlers;
  readonly compile: CompileHandlers;
  readonly debates: DebateHandlers;
  /** WebContents IDs of windows the shell created for the bundled renderer. */
  readonly trustedWebContentsIds: ReadonlySet<number>;
  readonly onRejected?: (channel: IpcChannel, reason: string) => void;
  /** A handler failed; the error stays in the main process. */
  readonly onFailed?: (channel: IpcChannel, error: unknown) => void;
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
        try {
          deps.onFailed?.(channel, error);
        } catch {
          // Logging must not change what the renderer sees.
        }
        throw new IpcFailedError();
      }
    };

  const noArgs =
    <T>(run: () => T) =>
    (args: readonly unknown[]): T => {
      parseNoArgs(args);
      return run();
    };

  return new Map<IpcChannel, IpcHandler>([
    [IPC_CHANNELS.appGetInfo, guard(IPC_CHANNELS.appGetInfo, noArgs(() => deps.getAppInfo()))],
    [
      IPC_CHANNELS.appOpenLogs,
      guard(
        IPC_CHANNELS.appOpenLogs,
        noArgs(async (): Promise<OpenLogsResult> => ({ opened: await deps.openLogs() })),
      ),
    ],
    [
      IPC_CHANNELS.shellOpenExternal,
      guard(IPC_CHANNELS.shellOpenExternal, async (args): Promise<OpenExternalResult> => {
        const url = parseOpenExternalArgs(args);
        return { opened: await deps.openExternal(url) };
      }),
    ],
    [IPC_CHANNELS.settingsGet, guard(IPC_CHANNELS.settingsGet, noArgs(() => deps.settings.view()))],
    [
      IPC_CHANNELS.settingsSetApiKey,
      guard(IPC_CHANNELS.settingsSetApiKey, (args) => deps.settings.setApiKey(parseSetApiKeyArgs(args))),
    ],
    [
      IPC_CHANNELS.settingsRemoveApiKey,
      guard(IPC_CHANNELS.settingsRemoveApiKey, noArgs(() => deps.settings.removeApiKey())),
    ],
    [
      IPC_CHANNELS.settingsTestApiKey,
      guard(IPC_CHANNELS.settingsTestApiKey, noArgs(() => deps.settings.testApiKey())),
    ],
    [
      IPC_CHANNELS.settingsChooseWorkspace,
      guard(IPC_CHANNELS.settingsChooseWorkspace, (args) =>
        deps.settings.chooseWorkspace(parseChooseWorkspaceArgs(args)),
      ),
    ],
    [
      IPC_CHANNELS.settingsSetModel,
      guard(IPC_CHANNELS.settingsSetModel, (args) => deps.settings.setModel(parseSetModelArgs(args))),
    ],
    [IPC_CHANNELS.topicsList, guard(IPC_CHANNELS.topicsList, noArgs(() => deps.topics.list()))],
    [IPC_CHANNELS.topicsGet, guard(IPC_CHANNELS.topicsGet, (args) => deps.topics.get(parseTopicArgs(args)))],
    [
      IPC_CHANNELS.topicsCreate,
      guard(IPC_CHANNELS.topicsCreate, (args) => {
        const { name, mode } = parseCreateTopicArgs(args);
        return deps.topics.create(name, mode);
      }),
    ],
    [
      IPC_CHANNELS.topicsReadPage,
      guard(IPC_CHANNELS.topicsReadPage, (args) => {
        const { topic, side, page } = parseReadPageArgs(args);
        return deps.topics.readPage(topic, side, page);
      }),
    ],
    [IPC_CHANNELS.topicsLint, guard(IPC_CHANNELS.topicsLint, (args) => deps.topics.lint(parseTopicArgs(args)))],
    [
      IPC_CHANNELS.sourcesAdd,
      guard(IPC_CHANNELS.sourcesAdd, (args) => {
        const { topic, side, paths } = parseAddSourcesArgs(args);
        return deps.compile.addSources(topic, side, paths);
      }),
    ],
    [
      IPC_CHANNELS.sourcesChoose,
      guard(IPC_CHANNELS.sourcesChoose, (args) => {
        const { topic, side } = parseChooseSourcesArgs(args);
        return deps.compile.chooseSources(topic, side);
      }),
    ],
    [
      IPC_CHANNELS.sourcesRemove,
      guard(IPC_CHANNELS.sourcesRemove, (args) => {
        const { topic, side, filename } = parseRemoveSourceArgs(args);
        return deps.compile.removeSource(topic, side, filename);
      }),
    ],
    [
      IPC_CHANNELS.compileStart,
      guard(IPC_CHANNELS.compileStart, (args) => {
        const { topic, request } = parseStartCompileArgs(args);
        return deps.compile.start(topic, request);
      }),
    ],
    [
      IPC_CHANNELS.compileCancel,
      guard(IPC_CHANNELS.compileCancel, (args) => deps.compile.cancel(parseCancelCompileArgs(args))),
    ],
    [IPC_CHANNELS.debatesList, guard(IPC_CHANNELS.debatesList, (args) => deps.debates.list(parseListDebatesArgs(args)))],
    [
      IPC_CHANNELS.debatesGet,
      guard(IPC_CHANNELS.debatesGet, (args) => {
        const { topic, debateId } = parseGetDebateArgs(args);
        return deps.debates.get(topic, debateId);
      }),
    ],
    [
      IPC_CHANNELS.debatesStart,
      guard(IPC_CHANNELS.debatesStart, (args) => {
        const { topic, question } = parseStartDebateArgs(args);
        return deps.debates.start(topic, question);
      }),
    ],
    [
      IPC_CHANNELS.debatesAnswer,
      guard(IPC_CHANNELS.debatesAnswer, (args) => {
        const { topic, debateId, answer } = parseAnswerDebateArgs(args);
        return deps.debates.answer(topic, debateId, answer);
      }),
    ],
    [IPC_CHANNELS.debatesStop, guard(IPC_CHANNELS.debatesStop, (args) => deps.debates.stop(parseStopDebateArgs(args)))],
  ]);
}

export function registerIpcHandlers(ipcMain: Pick<IpcMain, 'handle'>, handlers: ReadonlyMap<IpcChannel, IpcHandler>): void {
  for (const [channel, handler] of handlers) {
    ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => handler(event, ...args));
  }
}
