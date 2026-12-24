import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { CONTENT_SECURITY_POLICY, RENDERER_RESPONSE_HEADERS } from '../src/main/policy.ts';
import { createRendererProtocolHandler } from '../src/main/renderer-protocol.ts';

const directives = (policy: string) =>
  new Map(
    policy
      .split(';')
      .map((d) => d.trim())
      .filter(Boolean)
      .map((d) => {
        const [name, ...values] = d.split(/\s+/);
        return [name!, values] as const;
      }),
  );

describe('Content-Security-Policy', () => {
  it('allows only bundled scripts and styles, with no inline code or eval', () => {
    const csp = directives(CONTENT_SECURITY_POLICY);
    assert.deepEqual(csp.get('default-src'), ["'none'"]);
    assert.deepEqual(csp.get('script-src'), ["'self'"]);
    assert.deepEqual(csp.get('style-src'), ["'self'"]);
    for (const name of ['connect-src', 'object-src', 'frame-src', 'child-src', 'worker-src', 'base-uri', 'form-action', 'frame-ancestors']) {
      assert.deepEqual(csp.get(name), ["'none'"], name);
    }
    for (const unsafe of ["'unsafe-eval'", "'unsafe-inline'", "'wasm-unsafe-eval'", "'unsafe-hashes'", 'data:', 'blob:', 'http:', 'https:', '*']) {
      assert.equal(CONTENT_SECURITY_POLICY.includes(unsafe), false, unsafe);
    }
  });

  it('is repeated in index.html, which has no inline script, style or handlers', async () => {
    const html = await readFile(new URL('../src/renderer/index.html', import.meta.url), 'utf8');
    const meta = /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(html);
    assert.ok(meta, 'meta CSP present');
    // frame-ancestors is ignored in a meta tag, so only the header carries it.
    const expected = new Map(directives(CONTENT_SECURITY_POLICY));
    expected.delete('frame-ancestors');
    assert.deepEqual(directives(meta[1]!), expected);
    for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
      assert.match(match[1]!, /\bsrc="[^":]+"/, 'scripts load from bundled files');
      assert.equal(match[2]!.trim(), '', 'no inline script body');
    }
    assert.doesNotMatch(html, /<style\b/);
    assert.doesNotMatch(html, /\son[a-z]+\s*=/i);
    assert.doesNotMatch(html, /\sstyle\s*=/i);
    for (const tag of html.matchAll(/<(script|link)\b[^>]*>/g)) {
      assert.doesNotMatch(tag[0], /(src|href)="(https?:)?\/\//, 'no remote script or stylesheet');
    }
  });
});

describe('app:// protocol responses', () => {
  let root: string;

  before(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'alw-renderer-'));
    await writeFile(path.join(root, 'index.html'), '<!doctype html><title>t</title>');
    await writeFile(path.join(root, 'renderer.js'), 'void 0;');
    await writeFile(path.join(root, 'styles.css'), 'body{}');
    await mkdir(path.join(root, 'nested'));
    await writeFile(path.join(root, 'nested', 'icon.svg'), '<svg/>');
    await writeFile(path.join(root, 'secret.json'), '{}');
  });

  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const cases: Array<[string, string, number]> = [
    ['GET', 'app://wiki/index.html', 200],
    ['GET', 'app://wiki/', 200],
    ['GET', 'app://wiki/renderer.js', 200],
    ['GET', 'app://wiki/styles.css', 200],
    ['GET', 'app://wiki/nested/icon.svg', 200],
    ['HEAD', 'app://wiki/index.html', 200],
    ['GET', 'app://wiki/missing.js', 404],
    ['GET', 'app://wiki/secret.json', 404],
    ['GET', 'app://wiki/%2e%2e/%2e%2e/etc/passwd', 404],
    ['GET', 'app://wiki/..%2f..%2fsecret.js', 404],
    ['GET', 'app://other/index.html', 404],
    ['POST', 'app://wiki/index.html', 405],
  ];

  for (const [method, url, status] of cases) {
    it(`sends the CSP and hardening headers on ${method} ${url} (${status})`, async () => {
      const handler = createRendererProtocolHandler(root);
      const response = await handler(new Request(url, { method }));
      assert.equal(response.status, status);
      assert.equal(response.headers.get('content-security-policy'), CONTENT_SECURITY_POLICY);
      for (const [name, value] of Object.entries(RENDERER_RESPONSE_HEADERS)) {
        assert.equal(response.headers.get(name), value, name);
      }
      assert.ok(response.headers.get('content-type'));
    });
  }

  it('sends the CSP even when reading the file fails', async () => {
    const handler = createRendererProtocolHandler(root, async () => {
      throw new Error('EACCES');
    });
    const response = await handler(new Request('app://wiki/index.html'));
    assert.equal(response.status, 404);
    assert.equal(response.headers.get('content-security-policy'), CONTENT_SECURITY_POLICY);
  });

  it('serves the file body with its allowlisted MIME type', async () => {
    const response = await createRendererProtocolHandler(root)(new Request('app://wiki/renderer.js'));
    assert.equal(response.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.equal(await response.text(), 'void 0;');
  });
});
