/**
 * A stand-in for Electron's `safeStorage`. The "encryption" XORs every byte
 * with a random pad and adds a header, so a blob never contains the
 * plaintext in any obvious encoding, yet tests can decrypt it. No real OS
 * credential store is touched.
 */
import { randomBytes } from 'node:crypto';
import type { SafeStorageLike } from '../../src/main/key-store.ts';

const HEADER = Buffer.from('FAKE1');

export interface FakeSafeStorageOptions {
  available?: boolean;
  backend?: string;
  shouldReEncrypt?: boolean;
  failEncrypt?: boolean;
  failDecrypt?: boolean;
  /** Misbehave by returning the plaintext; the store must refuse to write it. */
  leakPlaintext?: boolean;
}

export class FakeSafeStorage implements SafeStorageLike {
  readonly options: FakeSafeStorageOptions;
  readonly calls: string[] = [];
  readonly #pad = randomBytes(32);

  constructor(options: FakeSafeStorageOptions = {}) {
    this.options = options;
  }

  async isAsyncEncryptionAvailable(): Promise<boolean> {
    this.calls.push('isAsyncEncryptionAvailable');
    return this.options.available ?? true;
  }

  getSelectedStorageBackend(): string {
    this.calls.push('getSelectedStorageBackend');
    return this.options.backend ?? 'gnome_libsecret';
  }

  async encryptStringAsync(plainText: string): Promise<Buffer> {
    this.calls.push('encryptStringAsync');
    if (this.options.failEncrypt) throw new Error(`encryption failed in C:\\Users\\owner\\AppData for ${plainText}`);
    if (this.options.leakPlaintext) return Buffer.from(plainText, 'utf8');
    return Buffer.concat([HEADER, this.#xor(Buffer.from(plainText, 'utf8'))]);
  }

  async decryptStringAsync(encrypted: Buffer): Promise<{ shouldReEncrypt: boolean; result: string }> {
    this.calls.push('decryptStringAsync');
    if (this.options.failDecrypt || !encrypted.subarray(0, HEADER.length).equals(HEADER)) {
      throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.');
    }
    return {
      shouldReEncrypt: this.options.shouldReEncrypt ?? false,
      result: this.#xor(encrypted.subarray(HEADER.length)).toString('utf8'),
    };
  }

  #xor(data: Buffer): Buffer {
    const out = Buffer.alloc(data.length);
    for (let i = 0; i < data.length; i += 1) out[i] = data[i]! ^ this.#pad[i % this.#pad.length]!;
    return out;
  }
}

/** Every encoding of `secret` a leak scan looks for. */
export function secretEncodings(secret: string): Buffer[] {
  const utf8 = Buffer.from(secret, 'utf8');
  return [
    utf8,
    Buffer.from(secret, 'utf16le'),
    Buffer.from(utf8.toString('base64'), 'utf8'),
    Buffer.from(utf8.toString('hex'), 'utf8'),
    // A distinctive slice, so a truncated echo is caught too.
    Buffer.from(secret.slice(7, 27), 'utf8'),
  ];
}

export function containsSecret(data: Buffer | string, secret: string): boolean {
  const buffer = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  return secretEncodings(secret).some((needle) => buffer.includes(needle));
}
