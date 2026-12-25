/**
 * The primary UI speaks plain language (issue #52): no command-line or file
 * jargon in the page's own text or in the renderer's messages. Model and
 * wiki content, the core's own error messages (shared contracts) and the
 * topic-name rules are not checked here: they are the core's words.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { JSDOM } from 'jsdom';
import { COMPILE_SCREEN_MESSAGES } from '../src/renderer/compile-screen.ts';
import { DEBATE_SCREEN_MESSAGES } from '../src/renderer/debate-screen.ts';
import { HEALTH_MESSAGES } from '../src/renderer/health-screen.ts';
import { LIBRARY_MESSAGES, MODE_LABEL } from '../src/renderer/library.ts';
import { SPLIT_MESSAGES } from '../src/renderer/split-view.ts';

const HTML = readFileSync(new URL('../src/renderer/index.html', import.meta.url), 'utf8');

const JARGON: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bcompil(?:e|ed|es|ing|ation|er)\b/i, 'compile (say build)'],
  [/\blint\b/i, 'lint (say check for issues)'],
  [/output\.md|state\.json|sources\.json|log\.md|index\.md/i, 'a file name of the topic folder'],
  [/\bCLI\b|adversarial-wiki\s+\w+|--\w+/, 'a command or flag'],
  [/\braw\b/i, 'the raw folder'],
  [/\b(?:Pro|Con|Manual|Auto)\b/, 'a mode or side code name (say Side A / Side B, from your files / from the web)'],
  [/\btabs?\b/i, 'a tab (the screens are not tabs)'],
  [/\bstop\b.*\bexit\b/i, 'typing stop or exit'],
];

/** Every string a message object can produce, calling functions with sample arguments. */
function messages(table: Record<string, unknown>): string[] {
  return Object.entries(table).map(([key, value]) => {
    if (typeof value === 'string') return value;
    if (typeof value === 'function') return String((value as (...args: unknown[]) => unknown)('pro', 2, 'topic'));
    throw new Error(`unexpected message ${key}`);
  });
}

function check(texts: readonly string[], where: string): void {
  for (const text of texts) {
    for (const [pattern, why] of JARGON) {
      assert.doesNotMatch(text, pattern, `${where}: "${text}" uses ${why}`);
    }
  }
}

describe('plain language in the primary UI', () => {
  it('the page’s own text', () => {
    const doc = new JSDOM(HTML).window.document;
    const texts: string[] = [];
    const walker = doc.createTreeWalker(doc.body, 4 /* NodeFilter.SHOW_TEXT */);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const text = node.textContent?.replace(/\s+/g, ' ').trim() ?? '';
      if (text !== '') texts.push(text);
    }
    for (const element of doc.querySelectorAll('[aria-label], [placeholder], [title]')) {
      for (const name of ['aria-label', 'placeholder', 'title']) {
        const value = element.getAttribute(name);
        if (value) texts.push(value);
      }
    }
    check(texts, 'index.html');
  });

  it('the renderer’s messages', () => {
    check(messages(LIBRARY_MESSAGES), 'library');
    check(Object.values(MODE_LABEL), 'library');
    check(messages(COMPILE_SCREEN_MESSAGES), 'Sources and building');
    check(messages(DEBATE_SCREEN_MESSAGES), 'Past debates');
    check(messages(HEALTH_MESSAGES), 'Check for issues');
    check(messages(SPLIT_MESSAGES), 'Both sides');
  });
});
