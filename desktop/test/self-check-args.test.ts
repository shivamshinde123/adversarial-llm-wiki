import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { parseSelfCheckOutput } from '../src/main/self-check-args.ts';

describe('self-check switch', () => {
  const file = path.resolve('/tmp/report.json');

  it('accepts one absolute .json path', () => {
    assert.equal(parseSelfCheckOutput(['app.exe', `--self-check-output=${file}`]), file);
  });

  it('ignores missing, repeated, relative or non-json values', () => {
    assert.equal(parseSelfCheckOutput(['app.exe']), null);
    assert.equal(parseSelfCheckOutput([`--self-check-output=${file}`, `--self-check-output=${file}`]), null);
    assert.equal(parseSelfCheckOutput(['--self-check-output=report.json']), null);
    assert.equal(parseSelfCheckOutput([`--self-check-output=${path.resolve('/tmp/report.txt')}`]), null);
    assert.equal(parseSelfCheckOutput(['--self-check-output=']), null);
  });
});
