import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createFileLogger, createRedactor, LOG_FILE_NAME, PREVIOUS_LOG_FILE_NAME, REDACTED } from '../src/main/logger.ts';

const KEY = 'sk-ant-api03-FAKEKEYFORTESTS_0123456789abcdefghijklmnopqrstuv';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wiki-logs-'));
  dirs.push(dir);
  return dir;
}

describe('main-process log', () => {
  it('writes one timestamped line per entry', () => {
    const directory = path.join(tempDir(), 'logs');
    const logger = createFileLogger({ directory, now: () => new Date('2026-12-24T00:00:00Z') });
    logger.info('hello');
    logger.warn('two\nlines');
    logger.error('bad');
    assert.equal(logger.file, path.join(directory, LOG_FILE_NAME));
    assert.equal(
      readFileSync(logger.file, 'utf8'),
      '2026-12-24T00:00:00.000Z INFO hello\n2026-12-24T00:00:00.000Z WARN two ⏎ lines\n2026-12-24T00:00:00.000Z ERROR bad\n',
    );
  });

  it('redacts any secret it was told about, even inside other text', () => {
    const logger = createFileLogger({ directory: tempDir() });
    logger.addSecret(KEY);
    logger.info(`[helper] a library echoed ${KEY} and ${KEY}!`);
    const text = readFileSync(logger.file, 'utf8');
    assert.equal(text.includes(KEY), false);
    assert.ok(text.includes(`echoed ${REDACTED} and ${REDACTED}!`));
  });

  it('rotates a large log at start-up', () => {
    const directory = tempDir();
    writeFileSync(path.join(directory, LOG_FILE_NAME), 'x'.repeat(200));
    const logger = createFileLogger({ directory, maxBytes: 100 });
    logger.info('fresh');
    assert.equal(readFileSync(path.join(directory, PREVIOUS_LOG_FILE_NAME), 'utf8'), 'x'.repeat(200));
    assert.match(readFileSync(logger.file, 'utf8'), /INFO fresh\n$/);
  });

  it('the redactor ignores very short secrets and prefers the longest match', () => {
    const redactor = createRedactor();
    redactor.add('short');
    redactor.add('abcdefgh');
    redactor.add('abcdefghijkl');
    assert.equal(redactor.redact('short abcdefghijkl abcdefgh'), `short ${REDACTED} ${REDACTED}`);
  });
});
