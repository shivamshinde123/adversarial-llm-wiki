import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  APP_ORIGIN,
  RENDERER_ENTRY_URL,
  isAllowedNavigation,
  isAllowedRequestUrl,
  isTrustedIpcSender,
  isTrustedRendererUrl,
  resolveRendererAsset,
  secureWebPreferences,
} from '../src/main/policy.ts';

describe('web preferences', () => {
  it('pins sandbox, context isolation and no Node integration', () => {
    const prefs = secureWebPreferences('/p/preload.cjs', false);
    assert.deepEqual(prefs, {
      preload: '/p/preload.cjs',
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      safeDialogs: true,
      spellcheck: false,
      devTools: false,
    });
    assert.equal(Object.isFrozen(prefs), true);
    assert.equal('enableBlinkFeatures' in prefs, false);
  });
});

describe('renderer origin', () => {
  it('trusts only app://wiki', () => {
    assert.equal(APP_ORIGIN, 'app://wiki');
    assert.equal(isTrustedRendererUrl(RENDERER_ENTRY_URL), true);
    for (const url of [
      'https://wiki/index.html',
      'app://wiki.evil/index.html',
      'app://evil/index.html',
      'app://user@wiki/index.html',
      'app://wiki:1/index.html',
      'file:///index.html',
      'about:blank',
      undefined,
      '',
    ]) {
      assert.equal(isTrustedRendererUrl(url), false, String(url));
    }
  });

  it('accepts IPC only from the main frame of a known window on app://wiki', () => {
    const ids = new Set([3]);
    const ok = { webContentsId: 3, frameUrl: RENDERER_ENTRY_URL, frameOrigin: APP_ORIGIN, isMainFrame: true };
    assert.equal(isTrustedIpcSender(ok, ids), true);
    assert.equal(isTrustedIpcSender({ ...ok, webContentsId: 4 }, ids), false);
    assert.equal(isTrustedIpcSender({ ...ok, isMainFrame: false }, ids), false);
    assert.equal(isTrustedIpcSender({ ...ok, frameOrigin: 'https://evil.example' }, ids), false);
    assert.equal(isTrustedIpcSender({ ...ok, frameOrigin: undefined }, ids), false);
    assert.equal(isTrustedIpcSender({ ...ok, frameUrl: 'https://evil.example/' }, ids), false);
  });
});

describe('navigation and request filters', () => {
  it('allows navigation only to the renderer entry point', () => {
    assert.equal(isAllowedNavigation(RENDERER_ENTRY_URL), true);
    for (const url of [
      'https://example.com/',
      'http://localhost:3000/',
      'app://wiki/other.html',
      'app://wiki/index.html?x=1',
      'file:///C:/index.html',
      'javascript:alert(1)',
      'data:text/html,hi',
      'about:blank',
      null,
    ]) {
      assert.equal(isAllowedNavigation(url), false, String(url));
    }
  });

  it('lets the renderer load only bundled assets', () => {
    assert.equal(isAllowedRequestUrl('app://wiki/renderer.js', false), true);
    for (const url of [
      'https://example.com/x.js',
      'http://127.0.0.1/',
      'ws://example.com/',
      'file:///etc/passwd',
      'app://other/x.js',
      'devtools://devtools/bundled/inspector.html',
      'data:text/plain,x',
    ]) {
      assert.equal(isAllowedRequestUrl(url, false), false, url);
    }
    assert.equal(isAllowedRequestUrl('devtools://devtools/bundled/inspector.html', true), true);
    assert.equal(isAllowedRequestUrl('https://example.com/', true), false);
  });
});

describe('renderer asset resolution', () => {
  const root = path.resolve('/bundle/renderer');

  it('maps bundled files under the renderer root', () => {
    assert.deepEqual(resolveRendererAsset(root, 'app://wiki/index.html'), {
      filePath: path.join(root, 'index.html'),
      mimeType: 'text/html; charset=utf-8',
    });
    assert.equal(resolveRendererAsset(root, 'app://wiki/')?.filePath, path.join(root, 'index.html'));
    assert.equal(resolveRendererAsset(root, 'app://wiki/renderer.js')?.mimeType, 'text/javascript; charset=utf-8');
  });

  it('refuses traversal, encoded separators, other hosts and unknown types', () => {
    for (const url of [
      'app://wiki/../main/main.cjs',
      'app://wiki/%2e%2e/main/main.cjs',
      'app://wiki/..%2fmain%2fmain.cjs',
      'app://wiki/..%5cmain%5cmain.cjs',
      'app://wiki/a%00.js',
      'app://wiki/%E0%A4%A.js',
      'app://other/index.html',
      'app://wiki/package.json',
      'app://wiki/main.cjs',
      'https://wiki/index.html',
    ]) {
      assert.equal(resolveRendererAsset(root, url), null, url);
    }
  });
});
