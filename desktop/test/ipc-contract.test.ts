import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  IPC_CHANNELS,
  IpcValidationError,
  MAX_EXTERNAL_URL_LENGTH,
  isAllowedChannel,
  parseAppInfo,
  parseExternalUrl,
  parseNoArgs,
  parseOpenExternalArgs,
  parseOpenExternalResult,
} from '../src/shared/ipc-contract.ts';

describe('external-link scheme filter', () => {
  it('accepts plain http and https links and normalizes them', () => {
    assert.equal(parseExternalUrl('https://example.com'), 'https://example.com/');
    assert.equal(parseExternalUrl('http://example.com/a?b=c#d'), 'http://example.com/a?b=c#d');
    assert.equal(parseExternalUrl('HTTPS://Example.COM/Path'), 'https://example.com/Path');
  });

  it('rejects every other scheme', () => {
    for (const url of [
      'file:///C:/Windows/System32/calc.exe',
      'javascript:alert(1)',
      'JavaScript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'ms-msdt:/id PCWDiagnostic',
      'search-ms:query=x',
      'smb://host/share',
      'mailto:someone@example.com',
      'app://wiki/index.html',
      'chrome://settings',
      'ftp://example.com/file',
    ]) {
      assert.equal(parseExternalUrl(url), null, url);
    }
  });

  it('rejects credentials, missing hosts, whitespace, control characters and backslashes', () => {
    for (const url of [
      'https://user:pass@example.com/',
      'https://user@example.com/',
      'https://',
      'https:',
      ' https://example.com/',
      'https://example.com/\n',
      'https://exa\tmple.com/',
      'https://example.com/\u0000',
      'https://example.com/\u007f',
      'https:\\\\example.com\\share',
      'https://example.com/a b',
    ]) {
      assert.equal(parseExternalUrl(url), null, JSON.stringify(url));
    }
  });

  it('rejects non-strings, empty and oversized input', () => {
    for (const value of [undefined, null, 1, {}, ['https://example.com'], new URL('https://example.com'), '']) {
      assert.equal(parseExternalUrl(value), null, String(value));
    }
    const long = `https://example.com/${'a'.repeat(MAX_EXTERNAL_URL_LENGTH)}`;
    assert.equal(parseExternalUrl(long), null);
  });
});

describe('IPC argument validators', () => {
  it('knows only the declared channels', () => {
    for (const channel of Object.values(IPC_CHANNELS)) assert.equal(isAllowedChannel(channel), true);
    for (const channel of ['app:quit', 'shell:open-path', '', 'APP:GET-INFO', 1, null]) {
      assert.equal(isAllowedChannel(channel), false, String(channel));
    }
  });

  it('parseNoArgs rejects any argument', () => {
    assert.doesNotThrow(() => parseNoArgs([]));
    assert.throws(() => parseNoArgs([undefined]), IpcValidationError);
    assert.throws(() => parseNoArgs(['x']), IpcValidationError);
  });

  it('parseOpenExternalArgs takes exactly one http(s) URL', () => {
    assert.equal(parseOpenExternalArgs(['https://example.com']), 'https://example.com/');
    assert.throws(() => parseOpenExternalArgs([]), IpcValidationError);
    assert.throws(() => parseOpenExternalArgs(['https://example.com', 'extra']), IpcValidationError);
    assert.throws(() => parseOpenExternalArgs(['file:///etc/passwd']), IpcValidationError);
    assert.throws(() => parseOpenExternalArgs([{ toString: () => 'https://example.com' }]), IpcValidationError);
  });
});

describe('IPC result validators', () => {
  const info = {
    name: 'Adversarial Wiki',
    version: '0.1.0',
    electronVersion: '45.8.2',
    platform: 'win32',
    arch: 'x64',
    packaged: true,
    ipcContractVersion: 1,
  };

  it('accepts and freezes well-formed app info, dropping extra fields', () => {
    const parsed = parseAppInfo({ ...info, extra: 'ignored' });
    assert.deepEqual(parsed, info);
    assert.equal(Object.isFrozen(parsed), true);
  });

  it('rejects malformed app info', () => {
    for (const value of [null, [], 'info', { ...info, packaged: 'yes' }, { ...info, version: undefined }]) {
      assert.throws(() => parseAppInfo(value), IpcValidationError);
    }
  });

  it('validates the open-external result', () => {
    assert.deepEqual(parseOpenExternalResult({ opened: false }), { opened: false });
    assert.throws(() => parseOpenExternalResult({ opened: 'true' }), IpcValidationError);
    assert.throws(() => parseOpenExternalResult(undefined), IpcValidationError);
  });
});
