/**
 * Non-secret settings in `<userData>/settings.json`: the workspace folder,
 * the topics folder inside it, and the model override. The API key is never
 * part of this file (see `key-store.ts`).
 *
 * Electron-free and unit tested under plain Node.
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { MAX_PATH_LENGTH, MODEL_PATTERN } from '../shared/settings-contract.ts';
import { describe } from './key-store.ts';

export const SETTINGS_FILE_NAME = 'settings.json';
const SETTINGS_VERSION = 1;

export interface StoredSettings {
  readonly workspaceDir: string | null;
  readonly topicsDir: string | null;
  /** Null means the default model. */
  readonly model: string | null;
}

export const EMPTY_SETTINGS: StoredSettings = Object.freeze({ workspaceDir: null, topicsDir: null, model: null });

/** True for an absolute path the helper will accept. */
export function isUsablePath(value: unknown, isAbsolute: (p: string) => boolean = path.isAbsolute): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_PATH_LENGTH && !value.includes('\0') && isAbsolute(value);
}

/**
 * Where the topics live for a chosen folder. A folder named `topics` is an
 * existing CLI topics folder and is used as it is; any other folder is a
 * workspace that holds `topics/`.
 */
export function topicsDirFor(chosen: string, pathApi: Pick<typeof path, 'basename' | 'join'> = path): string {
  return pathApi.basename(chosen).toLowerCase() === 'topics' ? chosen : pathApi.join(chosen, 'topics');
}

/** The workspace offered on first run: `Documents\Adversarial Wiki`. */
export function defaultWorkspaceDir(documentsDir: string, join: (...parts: string[]) => string = path.join): string {
  return join(documentsDir, 'Adversarial Wiki');
}

/** Checks a parsed settings file; anything malformed falls back to the empty value. */
export function parseStoredSettings(value: unknown): StoredSettings {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return EMPTY_SETTINGS;
  const record = value as Record<string, unknown>;
  const workspaceDir = isUsablePath(record['workspaceDir']) ? record['workspaceDir'] : null;
  const topicsDir = isUsablePath(record['topicsDir']) ? record['topicsDir'] : null;
  const model =
    typeof record['model'] === 'string' && MODEL_PATTERN.test(record['model']) ? record['model'] : null;
  // A workspace and its topics folder are only meaningful together.
  if (workspaceDir === null || topicsDir === null) return Object.freeze({ workspaceDir: null, topicsDir: null, model });
  return Object.freeze({ workspaceDir, topicsDir, model });
}

export class SettingsStore {
  readonly #directory: string;
  readonly #log: (line: string) => void;

  constructor(options: { directory: string; log?: (line: string) => void }) {
    this.#directory = options.directory;
    this.#log = options.log ?? (() => {});
  }

  get file(): string {
    return path.join(this.#directory, SETTINGS_FILE_NAME);
  }

  async load(): Promise<StoredSettings> {
    let text: string;
    try {
      text = await readFile(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.#log(`settings: could not read settings: ${describe(error)}`);
      }
      return EMPTY_SETTINGS;
    }
    try {
      return parseStoredSettings(JSON.parse(text));
    } catch {
      this.#log('settings: settings file is not valid JSON; using defaults');
      return EMPTY_SETTINGS;
    }
  }

  async save(settings: StoredSettings): Promise<void> {
    await mkdir(this.#directory, { recursive: true });
    const body = `${JSON.stringify({ version: SETTINGS_VERSION, ...settings }, null, 2)}\n`;
    const temporary = `${this.file}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      await writeFile(temporary, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      await rename(temporary, this.file);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
  }
}
