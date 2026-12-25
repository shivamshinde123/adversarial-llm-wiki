/**
 * Structural checks on the renderer's index.html: every id is unique (a
 * duplicate makes `getElementById` return the wrong element, as the build
 * screen's side-name fields once did), and every label points at a control.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { JSDOM } from 'jsdom';

const HTML = readFileSync(new URL('../src/renderer/index.html', import.meta.url), 'utf8');

describe('index.html structure', () => {
  const doc = new JSDOM(HTML).window.document;

  it('uses each id once', () => {
    const ids = [...doc.querySelectorAll('[id]')].map((element) => element.id);
    const duplicates = ids.filter((id, index) => ids.indexOf(id) !== index);
    assert.deepEqual(duplicates, []);
  });

  it('points every label at a form control', () => {
    for (const label of doc.querySelectorAll('label[for]')) {
      const target = doc.getElementById(label.getAttribute('for')!);
      assert.ok(target, `label for #${label.getAttribute('for')}`);
      assert.match(target.tagName, /^(INPUT|TEXTAREA|SELECT)$/, `label for #${target.id} names a control`);
    }
  });
});
