import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { IpcValidationError } from '../src/shared/ipc-contract.ts';
import {
  DEFAULT_MODEL,
  isAnthropicKey,
  MODEL_PATTERN,
  normalizeApiKey,
  normalizeModel,
  parseSetApiKeyArgs,
  parseSettingsView,
} from '../src/shared/settings-contract.ts';

// Made-up keys in the documented shapes; none is real.
const OPENROUTER_KEY = `sk-or-v1-${'0123456789abcdef'.repeat(4)}`;
const ANTHROPIC_KEY = 'sk-ant-api03-FAKEKEY_0123456789abcdefghijklmnopqrstuvwxyz';

describe('settings contract: OpenRouter only', () => {
  it('accepts an OpenRouter key and refuses an Anthropic key', () => {
    assert.equal(normalizeApiKey(`  ${OPENROUTER_KEY} `), OPENROUTER_KEY);
    assert.equal(isAnthropicKey(ANTHROPIC_KEY), true);
    assert.equal(isAnthropicKey(` ${ANTHROPIC_KEY}`), true);
    assert.equal(isAnthropicKey(OPENROUTER_KEY), false);
    assert.equal(isAnthropicKey(42), false);
    assert.equal(normalizeApiKey(ANTHROPIC_KEY), null);
    assert.throws(
      () => parseSetApiKeyArgs([ANTHROPIC_KEY]),
      (error: Error) => error instanceof IpcValidationError && !error.message.includes(ANTHROPIC_KEY),
    );
  });

  it('accepts OpenRouter model ids and refuses malformed ones', () => {
    for (const model of [
      'anthropic/claude-opus-4.6',
      'openai/gpt-test:free',
      '~openai/gpt-sol-latest',
      'openrouter/auto',
      'meta-llama/llama-test@v1',
    ]) {
      assert.equal(normalizeModel(model), model, model);
    }
    for (const model of ['/leading', 'has space/x', 'a'.repeat(129), 'x"y', 'x\\y']) {
      assert.equal(normalizeModel(model), null, model);
    }
    assert.equal(normalizeModel(null), '');
    assert.equal(normalizeModel('  '), '');
  });

  it('uses the same default model as the Python core', () => {
    const llm = readFileSync(new URL('../../src/adversarial_wiki/llm.py', import.meta.url), 'utf8');
    const python = /^DEFAULT_MODEL = "([^"]+)"$/m.exec(llm)?.[1];
    assert.equal(DEFAULT_MODEL, 'anthropic/claude-opus-4.6');
    assert.equal(python, DEFAULT_MODEL);
    assert.match(DEFAULT_MODEL, MODEL_PATTERN);
  });

  it('requires the anthropicKeyRemoved flag in a settings reply', () => {
    const view = {
      apiKey: { configured: false, anthropicKeyRemoved: true },
      storage: { persistent: true, warning: null },
      workspace: { path: null, topicsDir: null, defaultPath: 'C:\\Users\\owner\\Documents\\Adversarial Wiki' },
      model: { value: DEFAULT_MODEL, isDefault: true, defaultValue: DEFAULT_MODEL },
      firstRun: true,
      appVersion: '0.1.0',
    };
    assert.equal(parseSettingsView(view).apiKey.anthropicKeyRemoved, true);
    assert.throws(() => parseSettingsView({ ...view, apiKey: { configured: false } }), IpcValidationError);
    assert.throws(
      () => parseSettingsView({ ...view, apiKey: { configured: false, anthropicKeyRemoved: 'yes' } }),
      IpcValidationError,
    );
  });
});
