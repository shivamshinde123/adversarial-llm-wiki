/**
 * The split view's readers of the CLI's own files: index.md claims, page
 * titles, log.md meta and the parts of a debate.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  citedSentence,
  firstSentence,
  formatDate,
  indexDate,
  leadSentence,
  MAX_LINE_LENGTH,
  nameFromSlug,
  pageBody,
  pageTitle,
  parseIndexClaims,
  parseLogMeta,
  parseQuestions,
  parseSideAssumptions,
  plainText,
  sourcesLabel,
} from '../src/renderer/split-data.ts';
import { materializeCliTopics } from './fixtures/cli-topics.ts';

const TOPICS = materializeCliTopics();
const read = (...parts: string[]) => readFileSync(path.join(TOPICS, ...parts), 'utf8');

describe('split view data', () => {
  it('reads the claims and summaries of a compiled index.md', () => {
    const claims = parseIndexClaims(read('remote-work', 'wiki', 'pro', 'index.md'));
    assert.deepEqual(
      claims.map((c) => c.target),
      ['productivity-gains', 'commute-savings', 'talent-pool'],
    );
    assert.equal(claims[0]!.summary, 'Productivity Gains matters for the pro side. It is grounded in the sources.');
    assert.equal(indexDate(read('remote-work', 'wiki', 'pro', 'index.md')), '2026-04-08');
  });

  it('keeps one entry per claim and the label-free target of [[target|label]]', () => {
    const claims = parseIndexClaims('# x\n\n## [[a-b|A b]]\n\nOne.\n\n## [[a-b]]\n\nAgain.\n\n### Notes\n\nnot a claim\n\n## [[c]]\n');
    assert.deepEqual(claims, [
      { target: 'a-b', summary: 'One.' },
      { target: 'c', summary: '' },
    ]);
    assert.deepEqual(parseIndexClaims(''), []);
  });

  it('reads the source count and date from log.md, in both modes', () => {
    assert.deepEqual(parseLogMeta(read('remote-work', 'wiki', 'pro', 'log.md')), { sources: 1, date: '2026-04-08' });
    assert.deepEqual(parseLogMeta(read('ai-regulation', 'wiki', 'pro', 'log.md')), { sources: 2, date: '2026-04-09' });
    assert.deepEqual(parseLogMeta('nothing here'), { sources: null, date: null });
  });

  it('finds a page title from its heading, else its alias', () => {
    const page = read('remote-work', 'wiki', 'pro', 'productivity-gains.md');
    assert.equal(pageTitle(page), 'Productivity Gains');
    assert.equal(pageTitle('---\naliases:\n  - "Only Alias"\n---\nbody'), 'Only Alias');
    assert.equal(pageTitle('no title'), null);
    assert.match(pageBody(page), /^\n?## Overview/);
    assert.doesNotMatch(pageBody(page), /aliases|# Productivity Gains/);
  });

  it('turns markdown into one plain line', () => {
    assert.equal(plainText('See **[[alpha-concept|Alpha]]** and [the study](https://example.org/x), `code`.'), 'See Alpha and the study, code.');
    assert.equal(plainText('## Heading\n> quoted\n- item\n1. first'), 'Heading quoted item first');
    assert.equal(plainText('snake_case_name stays _emphasis_ goes'), 'snake_case_name stays emphasis goes');
    assert.equal(plainText('<img src=x onerror=alert(1)>'), '<img src=x onerror=alert(1)>', 'markup is kept as text, never parsed');
  });

  it('takes the first sentence and cuts long text', () => {
    assert.equal(firstSentence('One thing. Two things.'), 'One thing.');
    assert.equal(firstSentence('Is it? Yes.'), 'Is it?');
    assert.equal(firstSentence('No end mark'), 'No end mark');
    const long = firstSentence('x'.repeat(1000));
    assert.equal([...long].length, MAX_LINE_LENGTH);
    assert.ok(long.endsWith('…'));
    assert.equal(leadSentence('## Heading\n\n---\n\nFirst **real** sentence. Second.'), 'First real sentence.');
    assert.equal(leadSentence('## Only a heading'), '');
  });

  it('finds the first sentence that cites an existing page', () => {
    const pages = ['alpha-concept.md', 'index.md'];
    assert.equal(
      citedSentence('Opening claim. Output rises, see [[alpha-concept]]. Later [[alpha-concept]] again.', pages),
      'Output rises, see [[alpha-concept]].',
    );
    assert.equal(citedSentence('Cites [[Alpha Concept]] by title.', pages), 'Cites [[Alpha Concept]] by title.');
    assert.equal(citedSentence('Cites only [[missing-page]].', pages), null);
    assert.equal(citedSentence('No links at all.', pages), null);
    assert.equal(citedSentence('- Bullet citing [[alpha-concept]]', pages), 'Bullet citing [[alpha-concept]]');
  });

  it("splits each side's hidden assumption out of the surfacer's text", () => {
    const text = '### Wiki A assumes:\nGrowth matters most.\n\n### Wiki B assumes:\nRisk matters most.\n\n## Before You Decide, Answer These\n1. a?';
    assert.deepEqual(parseSideAssumptions(text), { pro: 'Growth matters most.', con: 'Risk matters most.' });
    assert.deepEqual(parseSideAssumptions('### Wiki A assumes:\nOnly A.'), { pro: 'Only A.', con: null });
    assert.deepEqual(parseSideAssumptions('no headings'), { pro: null, con: null });
  });

  it('reads the numbered clarifying questions as plain text', () => {
    assert.deepEqual(parseQuestions('1. What is your horizon?\n2) What is **your** budget?\n\n3. Who is affected?'), [
      'What is your horizon?',
      'What is your budget?',
      'Who is affected?',
    ]);
    assert.deepEqual(parseQuestions('Just prose.'), []);
  });

  it('formats names, dates and counts in plain words', () => {
    assert.equal(nameFromSlug('remote-work.md'), 'Remote work');
    assert.equal(formatDate('2026-04-08'), 'Apr 8, 2026');
    assert.equal(formatDate('2026-12-24T18:30:00Z'), 'Dec 24, 2026');
    assert.equal(formatDate('soon'), 'soon');
    assert.equal(sourcesLabel(1), '1 source');
    assert.equal(sourcesLabel(3), '3 sources');
  });
});
