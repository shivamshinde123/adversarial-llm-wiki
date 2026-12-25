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
  parseOpenLogsResult,
  type AppInfo,
  type IpcChannel,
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
    /** Checks the saved key with one cheap Anthropic request. */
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
    /** Runs the offline wiki checks and says whether each side passed. */
    readonly lint: (topic: string) => Promise<LintStatus>;
  };
}

export type Invoke = (channel: IpcChannel, ...args: unknown[]) => Promise<unknown>;

export function createRendererApi(invoke: Invoke): WikiApi {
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
          throw new IpcValidationError('An Anthropic API key is 20 to 512 letters, digits, "-" or "_"');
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
  });
}
