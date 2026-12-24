import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { hardenSession, hardenWebContents, type HardenableContents, type HardenableSession } from '../src/main/harden.ts';
import { RENDERER_ENTRY_URL } from '../src/main/policy.ts';

type Listener = (event: { url: string; preventDefault: () => void }) => void;

function fakeContents() {
  const listeners = new Map<string, Listener[]>();
  let windowOpenHandler: ((details: { url: string }) => { action: string }) | null = null;
  const contents = {
    on(name: string, listener: Listener) {
      listeners.set(name, [...(listeners.get(name) ?? []), listener]);
      return contents;
    },
    setWindowOpenHandler(handler: (details: { url: string }) => { action: string }) {
      windowOpenHandler = handler;
    },
  };
  const emit = (name: string, url: string) => {
    let prevented = false;
    for (const listener of listeners.get(name) ?? []) listener({ url, preventDefault: () => (prevented = true) });
    return prevented;
  };
  return {
    contents: contents as unknown as HardenableContents,
    emit,
    listeners,
    openWindow: (url: string) => windowOpenHandler!({ url }),
  };
}

describe('navigation lock-down', () => {
  const blocked = [
    'https://example.com/',
    'http://attacker.example/phish',
    'file:///C:/Users/x/Documents/page.html',
    'javascript:alert(1)',
    'data:text/html,<h1>hi</h1>',
    'app://wiki/other.html',
    'about:blank',
  ];

  for (const name of ['will-navigate', 'will-frame-navigate', 'will-redirect']) {
    it(`${name} cancels every target except the renderer entry`, () => {
      const f = fakeContents();
      hardenWebContents(f.contents, () => assert.fail('navigation must not open links'));
      for (const url of blocked) assert.equal(f.emit(name, url), true, `${name} ${url}`);
      assert.equal(f.emit(name, RENDERER_ENTRY_URL), false);
    });
  }

  it('never attaches a webview', () => {
    const f = fakeContents();
    hardenWebContents(f.contents, () => {});
    assert.equal(f.emit('will-attach-webview', 'app://wiki/index.html'), true);
  });
});

describe('window.open lock-down', () => {
  it('denies every new window', () => {
    const f = fakeContents();
    hardenWebContents(f.contents, () => {});
    for (const url of ['https://example.com/', 'app://wiki/index.html', 'about:blank', 'file:///x', 'javascript:1', '']) {
      assert.deepEqual(f.openWindow(url), { action: 'deny' }, url);
    }
  });

  it('routes only denied http(s) links to the confirmation step', () => {
    const f = fakeContents();
    const routed: string[] = [];
    hardenWebContents(f.contents, (url) => routed.push(url));
    f.openWindow('https://example.com/a');
    f.openWindow('http://example.org');
    f.openWindow('file:///C:/Windows/System32/calc.exe');
    f.openWindow('javascript:alert(1)');
    f.openWindow('ms-settings:privacy');
    f.openWindow('app://wiki/index.html');
    assert.deepEqual(routed, ['https://example.com/a', 'http://example.org/']);
  });
});

describe('session lock-down', () => {
  function fakeSession() {
    const handlers: Record<string, (...args: any[]) => unknown> = {};
    const ses = {
      setPermissionRequestHandler: (h: any) => void (handlers['request'] = h),
      setPermissionCheckHandler: (h: any) => void (handlers['check'] = h),
      setDevicePermissionHandler: (h: any) => void (handlers['device'] = h),
      setDisplayMediaRequestHandler: (h: any) => void (handlers['display'] = h),
      webRequest: { onBeforeRequest: (h: any) => void (handlers['beforeRequest'] = h) },
    };
    return { ses: ses as unknown as HardenableSession, handlers };
  }

  it('denies every permission request and check', () => {
    const { ses, handlers } = fakeSession();
    hardenSession(ses, false);
    for (const permission of ['media', 'notifications', 'clipboard-read', 'geolocation', 'openExternal', 'fullscreen']) {
      let granted: boolean | undefined;
      handlers['request']!({}, permission, (value: boolean) => (granted = value));
      assert.equal(granted, false, permission);
      assert.equal(handlers['check']!({}, permission), false, permission);
    }
    assert.equal(handlers['device']!({}), false);
    let streams: unknown = 'unset';
    handlers['display']!({}, (value: unknown) => (streams = value));
    assert.deepEqual(streams, {});
  });

  it('cancels every request that is not a bundled asset', () => {
    const { ses, handlers } = fakeSession();
    hardenSession(ses, false);
    const cancelled = (url: string) => {
      let result: { cancel: boolean } | undefined;
      handlers['beforeRequest']!({ url }, (value: { cancel: boolean }) => (result = value));
      return result?.cancel;
    };
    assert.equal(cancelled('app://wiki/renderer.js'), false);
    for (const url of ['https://example.com/', 'http://localhost/', 'wss://x.example/', 'file:///C:/x', 'devtools://devtools/x']) {
      assert.equal(cancelled(url), true, url);
    }
  });
});
