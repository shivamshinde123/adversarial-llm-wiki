import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { JSDOM } from 'jsdom';
import {
  createWikiRenderer,
  linkAction,
  resolveWikiLink,
  routeLinkClick,
  slugify,
  splitFrontmatter,
  splitWikiLink,
} from '../src/renderer/wiki-markdown.ts';
import { materializeCliTopics } from './fixtures/cli-topics.ts';

const fixture = (rel: string) => readFileSync(path.join(materializeCliTopics(), rel), 'utf8');

function setup() {
  const dom = new JSDOM('<!doctype html><body><article data-side="con"><div id="out"></div></article></body>', {
    url: 'app://wiki/index.html',
  });
  const renderer = createWikiRenderer(dom.window as never);
  const out = dom.window.document.getElementById('out')!;
  const render = (markdown: string, pages: readonly string[] = []) => {
    out.replaceChildren(renderer.render(markdown, pages).fragment);
    return out;
  };
  return { dom, renderer, out, render };
}

const EVIL_PAGES = ['index.md', 'innovation-cost.md', 'log.md', 'prompt-injection-test.md'];

/** Every way a rendered node could run script, load something or navigate. */
function assertInert(root: Element): void {
  for (const tag of ['script', 'style', 'iframe', 'img', 'svg', 'math', 'object', 'embed', 'form', 'input', 'link', 'meta', 'base', 'video', 'audio', 'source']) {
    assert.equal(root.querySelectorAll(tag).length, 0, `<${tag}> survived`);
  }
  for (const element of root.querySelectorAll('*')) {
    for (const attr of element.getAttributeNames()) {
      assert.ok(['href', 'title', 'class', 'data-wiki-page', 'start'].includes(attr), `${element.tagName} kept ${attr}`);
      assert.doesNotMatch(attr, /^on/i);
    }
    const href = element.getAttribute('href');
    if (href !== null) assert.ok(href === '#' || /^https?:\/\/[^/@\s]+(\/|$)/.test(href), `unsafe href ${href}`);
  }
}

describe('wiki markdown sanitizer', () => {
  it('renders the malicious fixture article inert', () => {
    const { render, dom } = setup();
    const out = render(fixture('ai-regulation/wiki/con/prompt-injection-test.md'), EVIL_PAGES);
    assertInert(out);
    // Raw HTML shows up as text, not markup.
    assert.match(out.textContent ?? '', /<script>window\.__pwned = true<\/script>/);
    assert.match(out.textContent ?? '', /<img src=x onerror=/);
    assert.equal((dom.window as unknown as Record<string, unknown>)['__pwned'], undefined);
    // The one real wiki link still works.
    assert.deepEqual(
      [...out.querySelectorAll('a[data-wiki-page]')].map((a) => a.getAttribute('data-wiki-page')),
      ['innovation-cost.md'],
    );
  });

  it('keeps no javascript:, data:, vbscript:, file:, UNC or custom-scheme link', () => {
    const { render } = setup();
    const cases = [
      '[a](javascript:alert(1))',
      '[a](JaVaScRiPt:alert(1))',
      '[a](&#106;avascript:alert(1))',
      '[a](java\tscript:alert(1))',
      '[a](data:text/html,<script>alert(1)</script>)',
      '[a](vbscript:msgbox(1))',
      '[a](file:///C:/Windows/System32/calc.exe)',
      '[a](file://server/share/x.exe)',
      '[a](\\\\server\\share\\x.exe)',
      '[a](ms-settings:privacy)',
      '[a](search-ms:query=x)',
      '[a](//evil.example/x)',
      '[a](relative/page.md)',
      '[a](#fragment)',
      '[a](https://user:pass@example.com/)',
      '<javascript:alert(1)>',
      '<file:///etc/passwd>',
      '<a href="javascript:alert(1)">raw</a>',
      '<a href="file:///C:/x">raw</a>',
    ];
    for (const markdown of cases) {
      const out = render(markdown);
      assertInert(out);
      const links = [...out.querySelectorAll('a')];
      for (const link of links) {
        assert.equal(link.getAttribute('href'), null, `${markdown} kept ${link.getAttribute('href')}`);
        assert.equal(link.className, 'inert-link');
      }
    }
  });

  it('keeps plain http(s) links and marks them external', () => {
    const { render } = setup();
    const out = render('[report](https://example.org/safety-report) and https://example.net/x and <http://example.com>');
    assertInert(out);
    assert.deepEqual(
      [...out.querySelectorAll('a')].map((a) => [a.getAttribute('href'), a.className]),
      [
        ['https://example.org/safety-report', 'external-link'],
        ['https://example.net/x', 'external-link'],
        ['http://example.com/', 'external-link'],
      ],
    );
  });

  it('never loads images', () => {
    const { render } = setup();
    const out = render('![tracking pixel](https://evil.example/pixel.png) ![](data:image/png;base64,AAAA)');
    assert.equal(out.querySelectorAll('img').length, 0);
    assert.match(out.textContent ?? '', /\[image: tracking pixel\]/);
  });

  it('escapes raw HTML blocks, comments and entities instead of parsing them', () => {
    const { render } = setup();
    const out = render('<div onclick="x()" style="color:red">hi</div>\n\n<!-- <script>x</script> -->\n\n<svg/onload=alert(1)>');
    assertInert(out);
    assert.equal(out.querySelectorAll('div').length, 0);
    assert.match(out.textContent ?? '', /<div onclick=/);
  });

  it('a [[link]] whose text is markup stays text', () => {
    const { render } = setup();
    const out = render('[[<img src=x onerror=alert(1)>]] and [["onmouseover="alert(1)]]', ['index.md']);
    assertInert(out);
    assert.equal(out.querySelectorAll('.wiki-link-missing').length, 2);
  });

  it('renders frontmatter-less markdown, headings and lists normally', () => {
    const { render } = setup();
    const out = render('# Title\n\n## Part\n\n- one\n- **two**\n\n3. three\n\n> quote\n\n`code`');
    assert.equal(out.querySelector('h1')?.textContent, 'Title');
    assert.equal(out.querySelectorAll('li').length, 3);
    assert.equal(out.querySelector('ol')?.getAttribute('start'), '3');
    assert.ok(out.querySelector('blockquote'));
  });
});

describe('wiki links', () => {
  const pages = ['index.md', 'log.md', 'productivity-gains.md', 'commute-savings.md', 'talent-pool.md'];

  it('resolve like the core lint: exact stem or slugified text', () => {
    assert.equal(resolveWikiLink('commute-savings', pages), 'commute-savings.md');
    assert.equal(resolveWikiLink('Commute Savings', pages), 'commute-savings.md');
    assert.equal(resolveWikiLink('Productivity  Gains!', pages), 'productivity-gains.md');
    assert.equal(resolveWikiLink('talent-pool|the talent pool', pages), 'talent-pool.md');
    assert.equal(resolveWikiLink('talent-pool#Hiring', pages), 'talent-pool.md');
    assert.equal(resolveWikiLink('index', pages), 'index.md');
    assert.equal(resolveWikiLink('Missing Concept', pages), null);
    assert.equal(resolveWikiLink('../../etc/passwd', pages), null);
    assert.equal(resolveWikiLink('commute-savings', ['../commute-savings.md']), null, 'only valid page names count');
  });

  it('split label and target', () => {
    assert.deepEqual(splitWikiLink('a|b'), { target: 'a', label: 'b' });
    assert.deepEqual(splitWikiLink('a#h'), { target: 'a', label: 'a#h' });
    assert.deepEqual(splitWikiLink('a|'), { target: 'a', label: 'a' });
  });

  it('slugify matches the core for punctuation, spacing, Unicode and length', () => {
    // Expected values are what adversarial_wiki.utils.slugify returns.
    assert.equal(slugify('Remote Work: Pros & Cons!'), 'remote-work-pros-cons');
    assert.equal(slugify('  under_score  and--dashes  '), 'under-score-and-dashes');
    assert.equal(slugify('Café Économie'), 'café-économie');
    assert.equal(slugify('x'.repeat(70)), 'x'.repeat(60));
    assert.equal(slugify(`${'a'.repeat(59)} b`), 'a'.repeat(59));
  });

  it('render index.md of a CLI topic with working links', () => {
    const { render } = setup();
    const out = render(fixture('remote-work/wiki/pro/index.md'), pages);
    assert.deepEqual(
      [...out.querySelectorAll('h2 a.wiki-link')].map((a) => [a.textContent, a.getAttribute('data-wiki-page'), a.getAttribute('href')]),
      [
        ['productivity-gains', 'productivity-gains.md', '#'],
        ['commute-savings', 'commute-savings.md', '#'],
        ['talent-pool', 'talent-pool.md', '#'],
      ],
    );
    const article = render(fixture('remote-work/wiki/pro/talent-pool.md'), pages);
    assert.equal(article.querySelector('.wiki-link-missing')?.textContent, 'Missing Concept');
  });
});

describe('frontmatter', () => {
  it('reads aliases, compiled, mode and sources and strips the block', () => {
    const { frontmatter, body } = splitFrontmatter(fixture('ai-regulation/wiki/con/prompt-injection-test.md'));
    assert.deepEqual(frontmatter, {
      aliases: ['Prompt Injection Test'],
      sources: ['https://example.net/innovation-cost', 'javascript:alert(1)', 'file:///C:/Windows/win.ini'],
      compiled: '2026-04-09',
      mode: 'auto',
    });
    assert.ok(body.startsWith('# Prompt Injection Test'));
  });

  it('leaves text without a closed block alone', () => {
    assert.deepEqual(splitFrontmatter('---\nnot closed'), { frontmatter: null, body: '---\nnot closed' });
    assert.equal(splitFrontmatter('# Title').frontmatter, null);
    assert.equal(splitFrontmatter('---\r\nmode: manual\r\n---\r\nBody').body, 'Body');
  });
});

describe('link clicks', () => {
  function click(html: string) {
    const dom = new JSDOM(`<!doctype html><body><article data-side="pro">${html}</article></body>`, { url: 'app://wiki/index.html' });
    const anchor = dom.window.document.querySelector('a')!;
    const calls: Array<[string, ...unknown[]]> = [];
    let prevented = false;
    const action = routeLinkClick(
      { target: anchor.firstChild ?? anchor, preventDefault: () => (prevented = true) },
      {
        openPage: (side, page) => calls.push(['page', side, page]),
        openExternal: (url) => calls.push(['external', url]),
      },
    );
    return { action, calls, prevented, url: dom.window.location.href };
  }

  it('a wiki link opens its page in the app', () => {
    const result = click('<a href="#" data-wiki-page="commute-savings.md">x</a>');
    assert.deepEqual(result.calls, [['page', 'pro', 'commute-savings.md']]);
    assert.equal(result.prevented, true);
  });

  it('an http(s) link goes to the main process (which confirms) and never navigates', () => {
    const result = click('<a href="https://example.org/a">x</a>');
    assert.deepEqual(result.calls, [['external', 'https://example.org/a']]);
    assert.equal(result.prevented, true);
    assert.equal(result.url, 'app://wiki/index.html');
  });

  it('a file:// link does nothing: no navigation and no external open', () => {
    for (const href of ['file:///C:/Windows/System32/calc.exe', 'file://server/share/x', 'FILE:///etc/passwd']) {
      const result = click(`<a href="${href}">x</a>`);
      assert.deepEqual(result.calls, [], href);
      assert.equal(result.prevented, true, href);
      assert.deepEqual(result.action, { kind: 'none' });
    }
  });

  it('javascript:, data: and bad page names do nothing', () => {
    for (const html of [
      '<a href="javascript:alert(1)">x</a>',
      '<a href="data:text/html,x">x</a>',
      '<a href="#" data-wiki-page="../../secret.md">x</a>',
      '<a href="#" data-wiki-page="notes.txt">x</a>',
      '<a>x</a>',
    ]) {
      const result = click(html);
      assert.deepEqual(result.calls, [], html);
      assert.equal(result.prevented, true, html);
    }
  });

  it('a sanitized file:// link from rendered content is inert end to end', () => {
    const { render } = setup();
    for (const markdown of ['[open calc](file:///C:/Windows/System32/calc.exe)', '<file:///C:/x>', '[unc](\\\\server\\x)']) {
      const out = render(markdown);
      assert.equal(out.querySelectorAll('a[href]').length, 0, markdown);
      // markdown-it leaves a refused link as text; anything that is still an anchor does nothing.
      for (const anchor of out.querySelectorAll('a')) assert.deepEqual(linkAction(anchor), { kind: 'none' });
    }
  });

  it('ignores clicks outside anchors', () => {
    const calls: unknown[] = [];
    let prevented = false;
    const dom = new JSDOM('<p>text</p>');
    const action = routeLinkClick(
      { target: dom.window.document.querySelector('p'), preventDefault: () => (prevented = true) },
      { openPage: () => calls.push(1), openExternal: () => calls.push(2) },
    );
    assert.equal(action, null);
    assert.equal(prevented, false);
    assert.deepEqual(calls, []);
  });
});

describe('renderBody (debate text)', () => {
  it('keeps a leading --- block as visible text and sanitizes like render', () => {
    const { renderer, out } = setup();
    const markdown = '---\nsources:\n  - javascript:alert(1)\n---\n\nPro argues from [[mentoring-gaps]].\n\n<script>alert(1)</script> [x](javascript:alert(1))';
    out.replaceChildren(renderer.renderBody(markdown, ['mentoring-gaps.md']));
    assert.match(out.textContent ?? '', /sources:/);
    assert.match(out.textContent ?? '', /<script>alert\(1\)<\/script>/);
    assert.equal(out.querySelectorAll('script').length, 0);
    assert.equal(out.querySelector('a.wiki-link')?.getAttribute('data-wiki-page'), 'mentoring-gaps.md');
    for (const anchor of out.querySelectorAll('a')) assert.ok(['#', null].includes(anchor.getAttribute('href')) || /^https?:/.test(anchor.getAttribute('href')!));
  });
});
