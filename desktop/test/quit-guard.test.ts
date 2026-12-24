import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { helperEnvironment, HelperProcess } from '../src/main/helper-process.ts';
import { createBeforeQuitHandler } from '../src/main/quit-guard.ts';

const STUB = fileURLToPath(new URL('./fixtures/stub-helper.mjs', import.meta.url));

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function fakeEvent() {
  let prevented = 0;
  return { event: { preventDefault: () => void (prevented += 1) }, prevented: () => prevented };
}

describe('quit guard', () => {
  it('holds the first quit until the helper stops, then lets quit through', async () => {
    let stops = 0;
    let quits = 0;
    let finishStop!: () => void;
    const handler = createBeforeQuitHandler(
      () => ({ stop: () => ((stops += 1), new Promise<void>((resolve) => (finishStop = resolve))) }),
      () => (quits += 1),
    );
    const first = fakeEvent();
    handler(first.event);
    assert.equal(first.prevented(), 1);
    const again = fakeEvent();
    handler(again.event); // a second quit while stopping is held too, without a second stop
    assert.equal(again.prevented(), 1);
    assert.equal(stops, 1);
    assert.equal(quits, 0);
    finishStop();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(quits, 1);
    const last = fakeEvent();
    handler(last.event);
    assert.equal(last.prevented(), 0);
  });

  it('quits even if stopping fails, and does nothing without a helper', async () => {
    let quits = 0;
    const failing = createBeforeQuitHandler(() => ({ stop: () => Promise.reject(new Error('boom')) }), () => (quits += 1));
    failing(fakeEvent().event);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(quits, 1);
    const none = fakeEvent();
    createBeforeQuitHandler(() => null, () => assert.fail('no quit expected'))(none.event);
    assert.equal(none.prevented(), 0);
  });

  it('leaves no helper process behind when the app quits', async () => {
    const helper = new HelperProcess({
      launch: { command: process.execPath, args: [STUB, '--ignore-stdin-close'], env: helperEnvironment(process.env, process.platform) },
      stopGraceMs: 200,
    });
    helper.start();
    await helper.ready();
    const pid = helper.pid!;
    const quit = new Promise<void>((resolve) => createBeforeQuitHandler(() => helper, resolve)(fakeEvent().event));
    await quit;
    assert.equal(isAlive(pid), false);
    assert.equal(helper.state, 'stopped');
  });
});
