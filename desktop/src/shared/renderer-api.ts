/**
 * The typed API the preload exposes to the renderer as `window.wiki`.
 *
 * The renderer never sees `ipcRenderer`, channel names or Electron objects:
 * only these frozen functions, which validate what they send and what they
 * get back.
 */
import {
  displayName,
  normalizeStance,
  parseAddSourcesResult,
  parseCancelCompileResult,
  parseCompileEvent,
  parseCompileRequest,
  parseCompileResult,
  parseRemoveSourceResult,
  parseSourcePath,
  MAX_FILES_PER_ADD,
  type AddSourcesResult,
  type CancelCompileResult,
  type CompileEvent,
  type CompileRequest,
  type CompileResult,
  type RejectedSource,
  type RemoveSourceResult,
} from './compile-contract.ts';
import {
  parseAnswer,
  parseDebateEvent,
  parseDebateGetResult,
  parseDebateId,
  parseDebateListResult,
  parseDebateResult,
  parseQuestion,
  parseStopDebateResult,
  type DebateEvent,
  type DebateGetResult,
  type DebateListResult,
  type DebateResult,
  type StopDebateResult,
} from './debate-contract.ts';
import {
  IPC_CHANNELS,
  IPC_EVENT_CHANNELS,
  IpcValidationError,
  parseAppInfo,
  parseExternalUrl,
  parseOpenExternalResult,
  parseOpenLogsResult,
  type AppInfo,
  type IpcChannel,
  type IpcEventChannel,
  type OpenExternalResult,
  type OpenLogsResult,
} from './ipc-contract.ts';
import {
  normalizeApiKey,
  normalizeModel,
  parseKeyTestResult,
  parseSettingsView,
  parseWorkspaceChoiceResult,
  type KeyTestResult,
  type SettingsView,
  type WorkspaceChoice,
  type WorkspaceChoiceResult,
} from './settings-contract.ts';
import {
  parseCreateTopicResult,
  parseLintStatus,
  parseMode,
  parsePageName,
  parsePageResult,
  parseSide,
  parseSourceFileName,
  parseTopicGetResult,
  parseTopicList,
  parseTopicNameArg,
  type CreateTopicResult,
  type LintStatus,
  type PageResult,
  type TopicGetResult,
  type TopicList,
  type TopicMode,
  type WikiSide,
} from './topics-contract.ts';

export const API_GLOBAL_NAME = 'wiki';

export interface WikiApi {
  readonly app: {
    /** Name, version and runtime facts about the desktop shell. */
    readonly getInfo: () => Promise<AppInfo>;
    /** Opens the folder with the app's log files. */
    readonly openLogs: () => Promise<OpenLogsResult>;
  };
  readonly shell: {
    /**
     * Asks the main process to open an http(s) link in the default browser.
     * The main process shows the URL and asks the user to confirm first.
     */
    readonly openExternal: (url: string) => Promise<OpenExternalResult>;
  };
  readonly settings: {
    /** Current settings. Says whether a key is set, never what it is. */
    readonly get: () => Promise<SettingsView>;
    /** Sends a key typed by the owner to the main process, which encrypts it. */
    readonly setApiKey: (key: string) => Promise<SettingsView>;
    readonly removeApiKey: () => Promise<SettingsView>;
    /** Checks the saved key with one free OpenRouter request (`GET /api/v1/key`). */
    readonly testApiKey: () => Promise<KeyTestResult>;
    /** Uses the default workspace, or lets the owner pick a folder in a dialog the main process shows. */
    readonly chooseWorkspace: (choice: WorkspaceChoice) => Promise<WorkspaceChoiceResult>;
    /** Sets the model id; null or '' goes back to the default. */
    readonly setModel: (model: string | null) => Promise<SettingsView>;
  };
  readonly topics: {
    /** Topics in the workspace's topics folder, sorted by name ignoring case. */
    readonly list: () => Promise<TopicList>;
    /** One topic with the page names of each side's wiki. */
    readonly get: (topic: string) => Promise<TopicGetResult>;
    /** Creates the topic's folders; a rejected name comes back with the core's message. */
    readonly create: (name: string, mode: TopicMode) => Promise<CreateTopicResult>;
    /** The markdown of one wiki page. Untrusted: render it only through the sanitizer. */
    readonly readPage: (topic: string, side: WikiSide, page: string) => Promise<PageResult>;
    /** Runs the offline wiki checks (no key or network needed): pass or fail per side, each issue and its page. */
    readonly lint: (topic: string) => Promise<LintStatus>;
  };
  readonly sources: {
    /**
     * Copies dropped files into `raw/<side>/`. Takes the `File` objects of a
     * drop: the preload resolves only the paths the operating system gave
     * the page, and the main process checks each one is a regular `.md`,
     * `.txt` or `.url` file before copying it.
     */
    readonly add: (topic: string, side: WikiSide, files: ArrayLike<File>) => Promise<AddSourcesResult>;
    /** Lets the owner pick source files in a dialog the main process shows, then copies them. */
    readonly choose: (topic: string, side: WikiSide) => Promise<AddSourcesResult>;
    readonly remove: (topic: string, side: WikiSide, filename: string) => Promise<RemoveSourceResult>;
  };
  readonly compile: {
    /** Compiles both wikis; resolves when the compile ends, with plain messages for every failure. */
    readonly start: (topic: string, request: CompileRequest) => Promise<CompileResult>;
    /** Asks the running compile of a topic to stop at its next step. */
    readonly cancel: (topic: string) => Promise<CancelCompileResult>;
    /** Calls `listener` with each step of every running compile; returns a function that unsubscribes. */
    readonly onEvent: (listener: (event: CompileEvent) => void) => () => void;
  };
  readonly debates: {
    /** Past debates of a topic, newest first. */
    readonly list: (topic: string) => Promise<DebateListResult>;
    /** One saved debate and its `output.md`. All text in it is untrusted: render it only through the sanitizer. */
    readonly get: (topic: string, debateId: string) => Promise<DebateGetResult>;
    /** Runs the three-call debate; asking the same question again starts a new debate, never overwriting one. */
    readonly start: (topic: string, question: string) => Promise<DebateResult>;
    /** Runs one clarifying round of a saved debate, also one saved before a restart. */
    readonly answer: (topic: string, debateId: string, answer: string) => Promise<DebateResult>;
    /** Stops the running debate step of a topic; nothing is saved for that step. */
    readonly stop: (topic: string) => Promise<StopDebateResult>;
    /** Calls `listener` with each step of every running debate; returns a function that unsubscribes. */
    readonly onEvent: (listener: (event: DebateEvent) => void) => () => void;
  };
}

export type Invoke = (channel: IpcChannel, ...args: unknown[]) => Promise<unknown>;

/** What only the preload can do: resolve a dropped file's path, and listen for main-process events. */
export interface PreloadBridge {
  /** `webUtils.getPathForFile`: '' for a file the operating system did not provide. */
  readonly pathForFile?: (file: File) => string;
  /** Subscribes to an event channel; returns a function that unsubscribes. */
  readonly subscribe?: (channel: IpcEventChannel, handler: (payload: unknown) => void) => () => void;
}

function fileName(file: unknown): string {
  try {
    return displayName((file as { name?: unknown } | null)?.name);
  } catch {
    return 'file';
  }
}

export function createRendererApi(invoke: Invoke, bridge: PreloadBridge = {}): WikiApi {
  const addFiles = async (topic: string, side: WikiSide, files: ArrayLike<File>): Promise<AddSourcesResult> => {
    const name = parseTopicNameArg(topic);
    const checkedSide = parseSide(side);
    const count = typeof files?.length === 'number' ? files.length : -1;
    if (count < 1) throw new IpcValidationError('Expected one or more files');
    const all = Array.from({ length: Math.min(count, MAX_FILES_PER_ADD + 1) }, (_, i) => files[i]);
    const rejected: RejectedSource[] = [];
    if (count > MAX_FILES_PER_ADD) {
      rejected.push({ name: `${count} files`, reason: 'too_many' });
      return Object.freeze({ found: true, added: Object.freeze([]), rejected: Object.freeze(rejected) });
    }
    const paths: string[] = [];
    for (const file of all) {
      let resolved = '';
      try {
        resolved = bridge.pathForFile?.(file as File) ?? '';
        if (resolved !== '') parseSourcePath(resolved);
      } catch {
        resolved = '';
      }
      // A file made by script, or pasted from a web page, has no path on disk.
      if (resolved === '') rejected.push({ name: fileName(file), reason: 'not_a_file' });
      else paths.push(resolved);
    }
    if (paths.length === 0) {
      return Object.freeze({ found: true, added: Object.freeze([]), rejected: Object.freeze(rejected) });
    }
    const result = parseAddSourcesResult(await invoke(IPC_CHANNELS.sourcesAdd, name, checkedSide, paths));
    if (!result.found || rejected.length === 0) return result;
    return Object.freeze({ found: true, added: result.added, rejected: Object.freeze([...rejected, ...result.rejected]) });
  };

  /** Subscribes to one event channel; every payload is checked by `parse` before `listener` sees it. */
  const listen =
    <T>(channel: IpcEventChannel, parse: (payload: unknown) => T) =>
    (listener: (event: T) => void): (() => void) => {
      if (typeof listener !== 'function') throw new IpcValidationError('Expected a listener function');
      const subscribe = bridge.subscribe;
      if (subscribe === undefined) return () => {};
      let active = true;
      const unsubscribe = subscribe(channel, (payload) => {
        if (!active) return;
        let event: T;
        try {
          event = parse(payload);
        } catch {
          return; // A malformed event is dropped, never passed on.
        }
        try {
          listener(event);
        } catch {
          // A failing listener must not break the others.
        }
      });
      return () => {
        if (!active) return;
        active = false;
        unsubscribe();
      };
    };

  return Object.freeze({
    app: Object.freeze({
      getInfo: async (): Promise<AppInfo> => parseAppInfo(await invoke(IPC_CHANNELS.appGetInfo)),
      openLogs: async (): Promise<OpenLogsResult> => parseOpenLogsResult(await invoke(IPC_CHANNELS.appOpenLogs)),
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
    settings: Object.freeze({
      get: async (): Promise<SettingsView> => parseSettingsView(await invoke(IPC_CHANNELS.settingsGet)),
      setApiKey: async (key: string): Promise<SettingsView> => {
        const normalized = normalizeApiKey(key);
        if (normalized === null) {
          throw new IpcValidationError('An OpenRouter API key is 20 to 512 letters, digits, "-" or "_"');
        }
        return parseSettingsView(await invoke(IPC_CHANNELS.settingsSetApiKey, normalized));
      },
      removeApiKey: async (): Promise<SettingsView> =>
        parseSettingsView(await invoke(IPC_CHANNELS.settingsRemoveApiKey)),
      testApiKey: async (): Promise<KeyTestResult> => parseKeyTestResult(await invoke(IPC_CHANNELS.settingsTestApiKey)),
      chooseWorkspace: async (choice: WorkspaceChoice): Promise<WorkspaceChoiceResult> => {
        if (choice !== 'default' && choice !== 'browse') {
          throw new IpcValidationError("Expected 'default' or 'browse'");
        }
        return parseWorkspaceChoiceResult(await invoke(IPC_CHANNELS.settingsChooseWorkspace, choice));
      },
      setModel: async (model: string | null): Promise<SettingsView> => {
        const normalized = normalizeModel(model);
        if (normalized === null) {
          throw new IpcValidationError('A model id is letters, digits and . _ : @ -, up to 128 characters');
        }
        return parseSettingsView(await invoke(IPC_CHANNELS.settingsSetModel, normalized === '' ? null : normalized));
      },
    }),
    topics: Object.freeze({
      list: async (): Promise<TopicList> => parseTopicList(await invoke(IPC_CHANNELS.topicsList)),
      get: async (topic: string): Promise<TopicGetResult> =>
        parseTopicGetResult(await invoke(IPC_CHANNELS.topicsGet, parseTopicNameArg(topic))),
      create: async (name: string, mode: TopicMode): Promise<CreateTopicResult> => {
        if (typeof name !== 'string') throw new IpcValidationError('Expected a topic name');
        return parseCreateTopicResult(await invoke(IPC_CHANNELS.topicsCreate, name, parseMode(mode)));
      },
      readPage: async (topic: string, side: WikiSide, page: string): Promise<PageResult> => {
        const name = parsePageName(page);
        if (name === null) throw new IpcValidationError('Invalid page name');
        return parsePageResult(await invoke(IPC_CHANNELS.topicsReadPage, parseTopicNameArg(topic), parseSide(side), name));
      },
      lint: async (topic: string): Promise<LintStatus> =>
        parseLintStatus(await invoke(IPC_CHANNELS.topicsLint, parseTopicNameArg(topic))),
    }),
    sources: Object.freeze({
      add: addFiles,
      choose: async (topic: string, side: WikiSide): Promise<AddSourcesResult> =>
        parseAddSourcesResult(await invoke(IPC_CHANNELS.sourcesChoose, parseTopicNameArg(topic), parseSide(side))),
      remove: async (topic: string, side: WikiSide, filename: string): Promise<RemoveSourceResult> => {
        const name = parseSourceFileName(filename);
        if (name === null) throw new IpcValidationError('Invalid source file name');
        return parseRemoveSourceResult(await invoke(IPC_CHANNELS.sourcesRemove, parseTopicNameArg(topic), parseSide(side), name));
      },
    }),
    compile: Object.freeze({
      start: async (topic: string, request: CompileRequest): Promise<CompileResult> => {
        const checked = parseCompileRequest({
          mode: request?.mode,
          proStance: normalizeStance(request?.proStance),
          conStance: normalizeStance(request?.conStance),
        });
        return parseCompileResult(await invoke(IPC_CHANNELS.compileStart, parseTopicNameArg(topic), { ...checked }));
      },
      cancel: async (topic: string): Promise<CancelCompileResult> =>
        parseCancelCompileResult(await invoke(IPC_CHANNELS.compileCancel, parseTopicNameArg(topic))),
      onEvent: listen(IPC_EVENT_CHANNELS.compileEvent, parseCompileEvent),
    }),
    debates: Object.freeze({
      list: async (topic: string): Promise<DebateListResult> =>
        parseDebateListResult(await invoke(IPC_CHANNELS.debatesList, parseTopicNameArg(topic))),
      get: async (topic: string, debateId: string): Promise<DebateGetResult> =>
        parseDebateGetResult(await invoke(IPC_CHANNELS.debatesGet, parseTopicNameArg(topic), parseDebateId(debateId))),
      start: async (topic: string, question: string): Promise<DebateResult> =>
        parseDebateResult(await invoke(IPC_CHANNELS.debatesStart, parseTopicNameArg(topic), parseQuestion(question))),
      answer: async (topic: string, debateId: string, answer: string): Promise<DebateResult> =>
        parseDebateResult(
          await invoke(IPC_CHANNELS.debatesAnswer, parseTopicNameArg(topic), parseDebateId(debateId), parseAnswer(answer)),
        ),
      stop: async (topic: string): Promise<StopDebateResult> =>
        parseStopDebateResult(await invoke(IPC_CHANNELS.debatesStop, parseTopicNameArg(topic))),
      onEvent: listen(IPC_EVENT_CHANNELS.debateEvent, parseDebateEvent),
    }),
  });
}
