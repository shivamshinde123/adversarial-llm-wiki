/**
 * Encrypted storage of the owner's OpenRouter API key.
 *
 * The key is encrypted with Electron's `safeStorage` async API (DPAPI on
 * Windows, Keychain on macOS, the desktop keyring on Linux) and written as an
 * opaque blob to `<userData>/api-key.bin`. Nothing else is ever written: no
 * plaintext file, no settings field, no log line.
 *
 * When the OS cannot encrypt (`isAsyncEncryptionAvailable()` is false, or
 * Linux falls back to the `basic_text` store, which is effectively
 * plaintext), the store refuses to save, and `status()` carries a warning the
 * Settings screen shows. A key entered then is kept in memory for the session
 * only (see `settings-service.ts`).
 *
 * Electron-free: `main.ts` passes in `safeStorage`; tests pass a fake.
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** The parts of Electron's `safeStorage` this module uses. */
export interface SafeStorageLike {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  encryptStringAsync(plainText: string): Promise<Buffer>;
  decryptStringAsync(encrypted: Buffer): Promise<{ shouldReEncrypt: boolean; result: string }>;
  /** Linux only. */
  getSelectedStorageBackend?(): string;
}

export interface KeyStorageStatus {
  readonly persistent: boolean;
  readonly warning: string | null;
}

export const KEY_FILE_NAME = 'api-key.bin';

/** Largest blob read back; a real one is a few hundred bytes. */
const MAX_BLOB_BYTES = 64 * 1024;

export const BASIC_TEXT_WARNING =
  'This system has no secure password store (Electron reports the "basic_text" backend), so the API key ' +
  'cannot be saved safely. A key you enter is used for this session only and must be entered again after a restart.';

export const NO_ENCRYPTION_WARNING =
  'Encrypted storage is not available on this system, so the API key cannot be saved. ' +
  'A key you enter is used for this session only and must be entered again after a restart.';

/** Thrown by `save` when the key cannot be stored encrypted. Carries no detail. */
export class KeyNotPersistedError extends Error {
  constructor() {
    super('The API key cannot be stored encrypted on this system');
    this.name = 'KeyNotPersistedError';
  }
}

export interface KeyStoreOptions {
  readonly safeStorage: SafeStorageLike;
  /** `app.getPath('userData')`. */
  readonly directory: string;
  readonly platform: NodeJS.Platform;
  /** Main-process log. Never given the key. */
  readonly log?: (line: string) => void;
}

export class KeyStore {
  readonly #safeStorage: SafeStorageLike;
  readonly #directory: string;
  readonly #platform: NodeJS.Platform;
  readonly #log: (line: string) => void;
  #status: Promise<KeyStorageStatus> | null = null;

  constructor(options: KeyStoreOptions) {
    this.#safeStorage = options.safeStorage;
    this.#directory = options.directory;
    this.#platform = options.platform;
    this.#log = options.log ?? (() => {});
  }

  /** Path of the encrypted blob. */
  get file(): string {
    return path.join(this.#directory, KEY_FILE_NAME);
  }

  /** Whether the key can be saved encrypted, checked once (call after `app` is ready). */
  status(): Promise<KeyStorageStatus> {
    this.#status ??= this.#checkStatus();
    return this.#status;
  }

  async #checkStatus(): Promise<KeyStorageStatus> {
    if (this.#platform === 'linux') {
      const backend = this.#safeStorage.getSelectedStorageBackend?.() ?? 'unknown';
      if (backend === 'basic_text') {
        this.#log('key-store: Linux safeStorage backend is basic_text; the key will not be saved');
        return { persistent: false, warning: BASIC_TEXT_WARNING };
      }
    }
    let available = false;
    try {
      available = await this.#safeStorage.isAsyncEncryptionAvailable();
    } catch (error) {
      this.#log(`key-store: encryption availability check failed: ${describe(error)}`);
    }
    if (!available) {
      this.#log('key-store: safeStorage encryption is not available; the key will not be saved');
      return { persistent: false, warning: NO_ENCRYPTION_WARNING };
    }
    return { persistent: true, warning: null };
  }

  /** The saved key, or null when none is saved, storage is unavailable, or the blob cannot be decrypted. */
  async load(): Promise<string | null> {
    if (!(await this.status()).persistent) return null;
    let blob: Buffer;
    try {
      blob = await readFile(this.file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.#log(`key-store: could not read the saved key: ${describe(error)}`);
      }
      return null;
    }
    if (blob.length === 0 || blob.length > MAX_BLOB_BYTES) {
      this.#log('key-store: the saved key blob has an unexpected size; ignoring it');
      return null;
    }
    let decrypted: { shouldReEncrypt: boolean; result: string };
    try {
      decrypted = await this.#safeStorage.decryptStringAsync(blob);
    } catch (error) {
      this.#log(`key-store: could not decrypt the saved key: ${describe(error)}`);
      return null;
    }
    const key = decrypted.result;
    if (typeof key !== 'string' || key === '') return null;
    if (decrypted.shouldReEncrypt) {
      try {
        await this.#writeBlob(await this.#safeStorage.encryptStringAsync(key));
        this.#log('key-store: re-encrypted the saved key with the current OS key');
      } catch (error) {
        this.#log(`key-store: re-encrypting the saved key failed: ${describe(error)}`);
      }
    }
    return key;
  }

  /** Encrypts and saves the key; throws `KeyNotPersistedError` when it cannot be stored encrypted. */
  async save(key: string): Promise<void> {
    if (!(await this.status()).persistent) throw new KeyNotPersistedError();
    const blob = await this.#safeStorage.encryptStringAsync(key);
    if (!Buffer.isBuffer(blob) || blob.length === 0 || blob.includes(Buffer.from(key, 'utf8'))) {
      // Never write something that holds the key in the clear.
      throw new KeyNotPersistedError();
    }
    await this.#writeBlob(blob);
  }

  /** Deletes the saved blob, if any. */
  async remove(): Promise<void> {
    await rm(this.file, { force: true });
  }

  async #writeBlob(blob: Buffer): Promise<void> {
    await mkdir(this.#directory, { recursive: true });
    // Write a temporary file next to it, then rename, so a crash never leaves half a blob.
    const temporary = `${this.file}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      await writeFile(temporary, blob, { mode: 0o600, flag: 'wx' });
      await rename(temporary, this.file);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
  }
}

/** Error name and code only, never a message that could hold data. */
export function describe(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code ? `${error.name} (${code})` : error.name;
  }
  return typeof error;
}
