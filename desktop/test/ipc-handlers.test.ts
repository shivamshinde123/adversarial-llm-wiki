import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { IPC_CHANNELS, type AppInfo, type IpcChannel } from '../src/shared/ipc-contract.ts';
import {
  IPC_REJECTED_MESSAGE,
  IpcRejectedError,
  createIpcHandlers,
  registerIpcHandlers,
  type InvokeEventLike,
} from '../src/main/ipc.ts';

const TRUSTED_ID = 7;
const APP_INFO: AppInfo = {
  name: 'Adversarial Wiki',
  version: '0.1.0',
  electronVersion: '45.8.2',
  platform: 'win32',
  arch: 'x64',
  packaged: true,
  ipcContractVersion: 1,
};

interface FrameSpec {
  readonly url: string;
  readonly origin: string;
}

function event(options: { id?: number; frame?: FrameSpec | null; subFrame?: boolean } = {}): InvokeEventLike {
  const frame = options.frame === undefined ? { url: 'app://wiki/index.html', origin: 'app://wiki' } : options.frame;
  const mainFrame = options.subFrame === true ? { url: 'app://wiki/index.html', origin: 'app://wiki' } : frame;
  return { sender: { id: options.id ?? TRUSTED_ID, mainFrame }, senderFrame: frame };
}

function setup() {
  const rejected: Array<{ channel: IpcChannel; reason: string }> = [];
  const opened: string[] = [];
  const handlers = createIpcHandlers({
    getAppInfo: () => APP_INFO,
    openExternal: async (url) => {
      opened.push(url);
      return true;
    },
    trustedWebContentsIds: new Set([TRUSTED_ID]),
    onRejected: (channel, reason) => rejected.push({ channel, reason }),
  });
  const call = (channel: IpcChannel, e: InvokeEventLike, ...args: unknown[]) => handlers.get(channel)!(e, ...args);
  return { handlers, call, rejected, opened };
}

const isRejection = (error: unknown) =>
  error instanceof IpcRejectedError && error.message === IPC_REJECTED_MESSAGE;

describe('IPC sender origin checks', () => {
  it('registers a handler for every declared channel and nothing else', () => {
    const { handlers } = setup();
    assert.deepEqual([...handlers.keys()].sort(), Object.values(IPC_CHANNELS).sort());
    const registered: string[] = [];
    registerIpcHandlers({ handle: (channel: string) => void registered.push(channel) } as never, handlers);
    assert.deepEqual(registered.sort(), Object.values(IPC_CHANNELS).sort());
  });

  it('answers the bundled renderer in a trusted window', async () => {
    const { call } = setup();
    assert.deepEqual(await call(IPC_CHANNELS.appGetInfo, event()), APP_INFO);
  });

  const untrusted: Array<[string, InvokeEventLike]> = [
    ['remote https origin', event({ frame: { url: 'https://evil.example/index.html', origin: 'https://evil.example' } })],
    ['file:// page', event({ frame: { url: 'file:///C:/Users/x/index.html', origin: 'file://' } })],
    ['look-alike app host', event({ frame: { url: 'app://wiki.evil/index.html', origin: 'app://wiki.evil' } })],
    ['app URL with a port', event({ frame: { url: 'app://wiki:8080/index.html', origin: 'app://wiki:8080' } })],
    ['data: URL with opaque origin', event({ frame: { url: 'data:text/html,hi', origin: 'null' } })],
    ['mismatched origin and URL', event({ frame: { url: 'app://wiki/index.html', origin: 'https://evil.example' } })],
    ['about:blank', event({ frame: { url: 'about:blank', origin: 'null' } })],
    ['sub-frame of a trusted window', event({ subFrame: true })],
    ['window the shell did not create', event({ id: 99 })],
    ['destroyed or missing frame', event({ frame: null })],
  ];

  for (const [name, e] of untrusted) {
    it(`rejects IPC from an unexpected origin: ${name}`, async () => {
      const { call, rejected, opened } = setup();
      for (const channel of Object.values(IPC_CHANNELS)) {
        await assert.rejects(call(channel, e, 'https://example.com/'), isRejection);
      }
      assert.equal(opened.length, 0);
      assert.deepEqual(
        rejected.map((r) => r.reason),
        Object.values(IPC_CHANNELS).map(() => 'untrusted sender'),
      );
    });
  }
});

describe('IPC parameter validation', () => {
  it('app:get-info takes no arguments', async () => {
    const { call, rejected } = setup();
    await assert.rejects(call(IPC_CHANNELS.appGetInfo, event(), 'extra'), isRejection);
    assert.equal(rejected[0]?.reason, 'Expected no arguments');
  });

  it('shell:open-external opens only validated http(s) URLs', async () => {
    const { call, opened, rejected } = setup();
    assert.deepEqual(await call(IPC_CHANNELS.shellOpenExternal, event(), 'https://example.com/page'), { opened: true });
    for (const bad of [[], ['javascript:alert(1)'], ['file:///C:/x.exe'], [123], ['https://a.example', 'b']]) {
      await assert.rejects(call(IPC_CHANNELS.shellOpenExternal, event(), ...bad), isRejection);
    }
    assert.deepEqual(opened, ['https://example.com/page']);
    assert.equal(rejected.length, 5);
  });

  it('does not leak internal error details for validation failures', async () => {
    const { call } = setup();
    await assert.rejects(call(IPC_CHANNELS.shellOpenExternal, event(), 'file:///secret'), (error: Error) => {
      assert.equal(error.message, IPC_REJECTED_MESSAGE);
      assert.equal(error.message.includes('secret'), false);
      return true;
    });
  });
});
