import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createExternalLinkOpener } from '../src/main/external-links.ts';

function setup(answer: boolean | (() => Promise<boolean>)) {
  const confirmed: string[] = [];
  const opened: string[] = [];
  const opener = createExternalLinkOpener({
    confirm: async (url) => {
      confirmed.push(url);
      return typeof answer === 'function' ? answer() : answer;
    },
    open: async (url) => void opened.push(url),
  });
  return { opener, confirmed, opened };
}

describe('external link opener', () => {
  it('opens an http(s) link only after the user confirms', async () => {
    const yes = setup(true);
    assert.equal(await yes.opener('https://example.com/docs'), true);
    assert.deepEqual(yes.confirmed, ['https://example.com/docs']);
    assert.deepEqual(yes.opened, ['https://example.com/docs']);

    const no = setup(false);
    assert.equal(await no.opener('https://example.com/docs'), false);
    assert.deepEqual(no.confirmed, ['https://example.com/docs']);
    assert.deepEqual(no.opened, []);
  });

  it('never prompts for or opens other schemes', async () => {
    const s = setup(true);
    for (const url of ['file:///C:/x.exe', 'javascript:alert(1)', 'ms-msdt:x', '\\\\host\\share', 'https://u:p@example.com', 42, null]) {
      assert.equal(await s.opener(url), false, String(url));
    }
    assert.deepEqual(s.confirmed, []);
    assert.deepEqual(s.opened, []);
  });

  it('shows one confirmation at a time', async () => {
    let release!: (value: boolean) => void;
    const s = setup(() => new Promise<boolean>((resolve) => (release = resolve)));
    const first = s.opener('https://example.com/1');
    assert.equal(await s.opener('https://example.com/2'), false);
    release(true);
    assert.equal(await first, true);
    assert.deepEqual(s.opened, ['https://example.com/1']);
    // The guard resets once the dialog closes.
    const next = s.opener('https://example.com/3');
    release(false);
    assert.equal(await next, false);
  });

  it('resets the guard when the dialog fails', async () => {
    const s = setup(() => Promise.reject(new Error('dialog failed')));
    await assert.rejects(s.opener('https://example.com/'));
    await assert.rejects(s.opener('https://example.com/'));
    assert.equal(s.confirmed.length, 2);
  });
});
