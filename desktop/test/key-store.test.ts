import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  BASIC_TEXT_WARNING,
  describe as describeError,
  KEY_FILE_NAME,
  KeyNotPersistedError,
  KeyStore,
  NO_ENCRYPTION_WARNING,
} from '../src/main/key-store.ts';
import { containsSecret, FakeSafeStorage, type FakeSafeStorageOptions } from './fixtures/fake-safe-storage.ts';

// A made-up key in the right format. No real key is used in any test.
const KEY = 'sk-ant-api03-FAKEKEYFORTESTS_0123456789abcdefghijklmnopqrstuv';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(options: FakeSafeStorageOptions = {}, platform: NodeJS.Platform = 'win32') {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'wiki-keystore-'));
  dirs.push(directory);
  const safeStorage = new FakeSafeStorage(options);
  const logs: string[] = [];
  const store = new KeyStore({ safeStorage, directory, platform, log: (line) => logs.push(line) });
  return { store, safeStorage, directory, logs };
}

function filesIn(directory: string): string[] {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
}

describe('KeyStore', () => {
  it('saves the key encrypted, loads it back, and never writes it in the clear', async () => {
    const { store, directory, safeStorage, logs } = setup();
    assert.deepEqual(await store.status(), { persistent: true, warning: null });
    await store.save(KEY);
    assert.deepEqual(
      readdirSync(directory),
      [KEY_FILE_NAME],
      'only the blob is written, and no temporary file is left behind',
    );
    const blob = readFileSync(path.join(directory, KEY_FILE_NAME));
    assert.equal(containsSecret(blob, KEY), false);
    assert.equal(await store.load(), KEY);
    assert.ok(safeStorage.calls.includes('encryptStringAsync') && safeStorage.calls.includes('decryptStringAsync'));
    assert.equal(logs.some((line) => containsSecret(line, KEY)), false);
  });

  it('remove deletes the encrypted blob', async () => {
    const { store, directory } = setup();
    await store.save(KEY);
    await store.remove();
    assert.deepEqual(readdirSync(directory), []);
    assert.equal(await store.load(), null);
    await store.remove(); // removing twice is fine
  });

  it('replacing the key overwrites the blob', async () => {
    const { store } = setup();
    await store.save(KEY);
    await store.save(`${KEY}-replacement`);
    assert.equal(await store.load(), `${KEY}-replacement`);
  });

  it('refuses to store anything on the Linux basic_text backend, with a visible warning', async () => {
    const { store, directory, safeStorage, logs } = setup({ backend: 'basic_text' }, 'linux');
    assert.deepEqual(await store.status(), { persistent: false, warning: BASIC_TEXT_WARNING });
    await assert.rejects(store.save(KEY), KeyNotPersistedError);
    assert.deepEqual(filesIn(directory), [], 'no plaintext or blob is written');
    assert.equal(safeStorage.calls.includes('encryptStringAsync'), false);
    assert.equal(await store.load(), null);
    assert.ok(logs.some((line) => line.includes('basic_text')));
  });

  it('uses a real Linux keyring backend normally', async () => {
    const { store } = setup({ backend: 'kwallet6' }, 'linux');
    assert.deepEqual(await store.status(), { persistent: true, warning: null });
  });

  it('refuses to store when async encryption is unavailable', async () => {
    const { store, directory } = setup({ available: false });
    assert.deepEqual(await store.status(), { persistent: false, warning: NO_ENCRYPTION_WARNING });
    await assert.rejects(store.save(KEY), KeyNotPersistedError);
    assert.deepEqual(filesIn(directory), []);
  });

  it('never writes a blob that holds the plaintext', async () => {
    const { store, directory } = setup({ leakPlaintext: true });
    await assert.rejects(store.save(KEY), KeyNotPersistedError);
    assert.deepEqual(filesIn(directory), []);
  });

  it('re-encrypts the blob when safeStorage asks for it', async () => {
    const { store, safeStorage, directory } = setup({ shouldReEncrypt: true });
    await store.save(KEY);
    const before = statSync(path.join(directory, KEY_FILE_NAME)).mtimeMs;
    const encryptsBefore = safeStorage.calls.filter((c) => c === 'encryptStringAsync').length;
    assert.equal(await store.load(), KEY);
    assert.equal(safeStorage.calls.filter((c) => c === 'encryptStringAsync').length, encryptsBefore + 1);
    assert.ok(statSync(path.join(directory, KEY_FILE_NAME)).mtimeMs >= before);
    assert.deepEqual(readdirSync(directory), [KEY_FILE_NAME]);
  });

  it('treats an undecryptable or oversized blob as no key, and logs no detail', async () => {
    const { store, directory, logs } = setup();
    writeFileSync(path.join(directory, KEY_FILE_NAME), 'garbage that is not a blob');
    assert.equal(await store.load(), null);
    writeFileSync(path.join(directory, KEY_FILE_NAME), Buffer.alloc(70_000, 1));
    assert.equal(await store.load(), null);
    assert.ok(logs.some((line) => line.includes('could not decrypt')));
    assert.equal(logs.some((line) => line.includes('ciphertext')), false, 'only the error name is logged');
  });

  it('describe() keeps only the error name and code', () => {
    const error = Object.assign(new Error(`EACCES: permission denied, open 'C:\\Users\\owner\\${KEY}'`), { code: 'EACCES' });
    assert.equal(describeError(error), 'Error (EACCES)');
    assert.equal(describeError(new TypeError('anything')), 'TypeError');
    assert.equal(describeError('text'), 'string');
  });
});
