import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { HELPER_SMOKE_FLAG, parseReportPath, parseTestHook, SELF_CHECK_FLAG, TEST_HOOKS_ENV } from '../src/main/test-hooks.ts';

const file = path.resolve('/tmp/report.json');
const ci = { [TEST_HOOKS_ENV]: '1' };

describe('report path switches', () => {
  it('accepts one absolute .json path', () => {
    assert.equal(parseReportPath(['app.exe', `--self-check-output=${file}`], SELF_CHECK_FLAG), file);
    assert.equal(parseReportPath(['app.exe', `--helper-smoke-output=${file}`], HELPER_SMOKE_FLAG), file);
  });

  it('ignores missing, repeated, relative or non-json values', () => {
    assert.equal(parseReportPath(['app.exe'], SELF_CHECK_FLAG), null);
    assert.equal(parseReportPath([`--self-check-output=${file}`, `--self-check-output=${file}`], SELF_CHECK_FLAG), null);
    assert.equal(parseReportPath(['--self-check-output=report.json'], SELF_CHECK_FLAG), null);
    assert.equal(parseReportPath([`--self-check-output=${path.resolve('/tmp/report.txt')}`], SELF_CHECK_FLAG), null);
    assert.equal(parseReportPath(['--self-check-output='], SELF_CHECK_FLAG), null);
    assert.equal(parseReportPath([`--self-check-output=${file}\0x`], SELF_CHECK_FLAG), null);
  });
});

describe('CI test hook gate', () => {
  it('ignores the switches unless CI opts in through the environment', () => {
    for (const env of [{}, { [TEST_HOOKS_ENV]: '0' }, { [TEST_HOOKS_ENV]: 'true' }, { [TEST_HOOKS_ENV]: '' }]) {
      assert.deepEqual(parseTestHook([`--self-check-output=${file}`], env), { mode: 'none' });
      assert.deepEqual(parseTestHook([`--helper-smoke-output=${file}`], env), { mode: 'none' });
    }
  });

  it('selects the self-check or the helper smoke test when opted in', () => {
    assert.deepEqual(parseTestHook([`--self-check-output=${file}`], ci), { mode: 'self-check', output: file });
    assert.deepEqual(parseTestHook([`--helper-smoke-output=${file}`], ci), { mode: 'helper-smoke', output: file });
    assert.deepEqual(parseTestHook(['app.exe'], ci), { mode: 'none' });
  });

  it('treats both switches together as a normal launch', () => {
    assert.deepEqual(parseTestHook([`--self-check-output=${file}`, `--helper-smoke-output=${file}`], ci), { mode: 'none' });
  });
});
