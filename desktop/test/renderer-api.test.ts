import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { IPC_CHANNELS, IpcValidationError, type IpcChannel } from '../src/shared/ipc-contract.ts';
import { createRendererApi } from '../src/shared/renderer-api.ts';

function recorder(reply: unknown) {
  const calls: Array<{ channel: IpcChannel; args: unknown[] }> = [];
  const invoke = async (channel: IpcChannel, ...args: unknown[]) => {
    calls.push({ channel, args });
    return reply;
  };
  return { calls, invoke };
}

describe('window.wiki API', () => {
  it('is a minimal, deeply frozen object', () => {
    const api = createRendererApi(recorder(null).invoke);
    assert.deepEqual(Object.keys(api), ['app', 'shell']);
    assert.deepEqual(Object.keys(api.app), ['getInfo']);
    assert.deepEqual(Object.keys(api.shell), ['openExternal']);
    assert.equal(Object.isFrozen(api) && Object.isFrozen(api.app) && Object.isFrozen(api.shell), true);
  });

  it('getInfo calls only its channel and validates the reply', async () => {
    const good = recorder({
      name: 'Adversarial Wiki',
      version: '0.1.0',
      electronVersion: '45.8.2',
      platform: 'win32',
      arch: 'x64',
      packaged: false,
      ipcContractVersion: 1,
    });
    const info = await createRendererApi(good.invoke).app.getInfo();
    assert.equal(info.name, 'Adversarial Wiki');
    assert.deepEqual(good.calls, [{ channel: IPC_CHANNELS.appGetInfo, args: [] }]);

    const bad = recorder({ name: 1 });
    await assert.rejects(createRendererApi(bad.invoke).app.getInfo(), IpcValidationError);
  });

  it('openExternal refuses non-http(s) links before any IPC is sent', async () => {
    const r = recorder({ opened: true });
    const api = createRendererApi(r.invoke);
    await assert.rejects(api.shell.openExternal('javascript:alert(1)'), IpcValidationError);
    await assert.rejects(api.shell.openExternal(42 as unknown as string), IpcValidationError);
    assert.equal(r.calls.length, 0);
    assert.deepEqual(await api.shell.openExternal('https://example.com/x'), { opened: true });
    assert.deepEqual(r.calls, [{ channel: IPC_CHANNELS.shellOpenExternal, args: ['https://example.com/x'] }]);
  });
});
