/**
 * The split-screen design tokens (issue #51): `styles.css` carries exactly
 * the values in `design-tokens.ts`, every text/background pair meets WCAG
 * AA, and the stylesheet loads nothing (no web fonts, no remote files).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { COLOR_PAIRS, contrastRatio, CSS_VARIABLES, TOKENS, type TokenName } from '../src/renderer/design-tokens.ts';

// Windows checkouts may use CRLF; the rules are matched with \n.
const CSS = readFileSync(new URL('../src/renderer/styles.css', import.meta.url), 'utf8').replace(/\r\n?/g, '\n');

/** The declarations of the first `:root` rule. */
function rootBlock(): string {
  const match = /:root\s*\{([^}]*)\}/.exec(CSS);
  assert.ok(match, ':root rule present');
  return match[1]!;
}

/** All declarations of one rule, by its exact selector. */
function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const matches = [...CSS.matchAll(new RegExp(`(?:^|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`, 'gm'))];
  assert.ok(matches.length > 0, `rule ${selector} present`);
  return matches.map((m) => m[1]).join('\n');
}

describe('design tokens', () => {
  it('match the owner-supplied values', () => {
    assert.deepEqual(
      { page: TOKENS.page, ink: TOKENS.ink, sideA: TOKENS.sideA, sideB: TOKENS.sideB, ruleA: TOKENS.ruleA, ruleB: TOKENS.ruleB, mutedA: TOKENS.mutedA, mutedB: TOKENS.mutedB, focus: TOKENS.focus, bubble: TOKENS.bubble },
      { page: '#FFFFFF', ink: '#111111', sideA: '#F2F3F5', sideB: '#E3DAD0', ruleA: '#CDD0D5', ruleB: '#C4B7A8', mutedA: '#555A61', mutedB: '#544A3F', focus: '#2B6BFF', bubble: '#F2F3F5' },
    );
  });

  it('are declared in styles.css with the same values', () => {
    const root = rootBlock();
    for (const [name, variable] of Object.entries(CSS_VARIABLES) as Array<[TokenName, string]>) {
      const declared = new RegExp(`${variable}:\\s*(#[0-9a-fA-F]{6})\\s*;`).exec(root);
      assert.ok(declared, `${variable} declared in :root`);
      assert.equal(declared[1]!.toUpperCase(), TOKENS[name].toUpperCase(), variable);
    }
  });

  for (const pair of COLOR_PAIRS) {
    it(`${pair.foreground} on ${pair.background} meets ${pair.minimum}:1 (${pair.use})`, () => {
      const ratio = contrastRatio(TOKENS[pair.foreground], TOKENS[pair.background]);
      assert.ok(ratio >= pair.minimum, `${ratio.toFixed(2)}:1 < ${pair.minimum}:1`);
    });
  }

  it('computes WCAG contrast like the reference values', () => {
    assert.equal(contrastRatio('#000000', '#FFFFFF').toFixed(1), '21.0');
    assert.equal(contrastRatio('#FFFFFF', '#FFFFFF'), 1);
    // The two muted pairs the issue asks about, at 15px.
    assert.equal(contrastRatio('#555A61', '#F2F3F5').toFixed(2), '6.26');
    assert.equal(contrastRatio('#544A3F', '#E3DAD0').toFixed(2), '6.26');
    assert.equal(contrastRatio('#555A61', '#FFFFFF').toFixed(2), '6.95');
    assert.equal(contrastRatio('#544A3F', '#FFFFFF').toFixed(2), '8.65');
    assert.throws(() => contrastRatio('red', '#FFFFFF'));
  });
});

describe('styles.css', () => {
  it('uses the system font stack at 17px/1.45 and loads nothing', () => {
    const root = rootBlock();
    assert.match(root, /font-family:\s*"Segoe UI",\s*"Noto Sans",\s*sans-serif;/);
    assert.match(root, /font-size:\s*17px;/);
    assert.match(root, /line-height:\s*1\.45;/);
    assert.match(root, /color-scheme:\s*light;/);
    assert.doesNotMatch(CSS, /@font-face|@import|url\(/i, 'no web fonts or remote files');
  });

  it('carries the layout values of the design format', () => {
    const expect = (selector: string, ...declarations: string[]) => {
      const body = rule(selector).replace(/\s+/g, ' ');
      for (const declaration of declarations) assert.ok(body.includes(declaration), `${selector} { ${declaration} }`);
    };
    expect('.topbar', 'flex-wrap: wrap;', 'gap: 12px 24px;', 'padding: 14px 40px;');
    expect('.topbar-actions button', 'min-height: 44px;', 'padding: 0 14px;', 'background: transparent;', 'border: 0;');
    expect('.split-question', 'font-size: clamp(36px, 5.4vw, 68px);', 'font-weight: 600;', 'letter-spacing: -0.03em;', 'line-height: 1.05;', 'text-wrap: balance;', 'padding: 20px 40px 36px;', 'text-align: center;');
    expect('.halves', 'display: flex;', 'flex-wrap: wrap;');
    expect('.half', 'flex: 1 1 320px;', 'min-width: 0;', 'padding: 36px 40px 44px;', 'gap: 32px;', 'flex-direction: column;');
    expect('.half[data-side="pro"]', 'background: var(--side-a);');
    expect('.half[data-side="con"]', 'background: var(--side-b);');
    expect('.half[data-expanded="true"]', 'flex-grow: 2.4;');
    expect('.half-title', 'font-size: 20px;', 'font-weight: 600;');
    expect('.pill-toggle', 'min-height: 44px;', 'padding: 0 18px;', 'border: 1.5px solid var(--ink);', 'border-radius: 22px;', 'background: transparent;');
    expect('.stance', 'font-size: 34px;', 'font-weight: 500;', 'line-height: 1.12;', 'letter-spacing: -0.02em;', 'text-wrap: balance;');
    expect('.claim', 'border-top: 1px solid var(--rule);', 'padding: 14px 0;', 'justify-content: space-between;', 'gap: 2px 24px;', 'flex-wrap: wrap;');
    expect('.claim-name', 'font-size: 20px;', 'font-weight: 600;');
    expect('.claim-link', 'align-self: flex-end;', 'font-size: 15px;', 'color: var(--muted-side);');
    expect('.assumption-card', 'margin-top: auto;', 'background: var(--card);', 'padding: 24px;', 'flex-direction: column;', 'gap: 8px;');
    expect('.half[data-side="pro"] .assumption-card', 'border-radius: 20px 20px 4px 20px;');
    expect('.half[data-side="con"] .assumption-card', 'border-radius: 20px 20px 20px 4px;');
    expect('.assumption-headline', 'font-size: 26px;', 'font-weight: 600;', 'line-height: 1.15;', 'letter-spacing: -0.015em;');
    expect('.assumption-argument', 'color: var(--muted-side);');
    expect('.half-meta', 'font-size: 15px;', 'color: var(--muted-side);');
    expect('.split-footer', 'padding: 32px 40px 24px;');
    expect('.footer-questions', 'flex-direction: column;', 'gap: 8px;');
    expect('.footer-questions h2', 'font-size: 20px;', 'font-weight: 600;');
    expect('.footer-questions ol', 'padding-left: 22px;', 'gap: 4px;');
    expect('.answer-form', 'flex-direction: column;', 'gap: 8px;', 'padding: 16px 40px 20px;');
    expect('.answer-form > *', 'max-width: 60rem;');
    expect('.answer-form label', 'font-weight: 600;');
    expect('.answer-form input.answer-input', 'min-height: 52px;', 'padding: 0 18px;', 'border: 2px solid var(--ink);', 'border-radius: 26px;', 'background: var(--page);');
    expect('.send-button', 'min-height: 52px;', 'padding: 0 26px;', 'border-radius: 26px;', 'background: var(--ink);', 'color: var(--page);', 'font-weight: 600;');
    expect('.echo', 'background: var(--bubble);', 'border-radius: 12px;', 'padding: 10px 16px;');
    expect('a', 'color: inherit;', 'text-underline-offset: 3px;');
    expect('a:hover', 'text-decoration-thickness: 2px;');
    expect(':focus-visible', 'outline: 3px solid var(--focus);', 'outline-offset: 2px;');
    expect('button,\ninput,\ntextarea,\nselect', 'font: inherit;');
  });

  it('gives the side tints their own rule and muted colors', () => {
    assert.match(rule('.half[data-side="pro"]'), /--rule:\s*var\(--rule-a\);[\s\S]*--muted-side:\s*var\(--muted-a\);/);
    assert.match(rule('.half[data-side="con"]'), /--rule:\s*var\(--rule-b\);[\s\S]*--muted-side:\s*var\(--muted-b\);/);
  });

  it('keeps the side headers and the answer bar on screen while the topic scrolls (issue #61)', () => {
    const body = (selector: string) => rule(selector).replace(/\s+/g, ' ');
    // The topic scrolls inside #home-view; the page itself does not scroll.
    assert.match(body('body'), /overflow: hidden;/);
    assert.match(body('.library'), /overflow-y: auto;/);
    // Sticky only works if nothing between the sticky parts and #home-view clips or scrolls.
    for (const between of ['.topic-view', '.split', '.halves', '.half', '#topic-detail', '#overview-tab-panel']) {
      const found = [...CSS.matchAll(new RegExp(`(?:^|\\})\\s*${between.replace(/[.#]/g, '\\$&')}\\s*\\{([^}]*)\\}`, 'gm'))];
      for (const m of found) assert.doesNotMatch(m[1]!, /overflow|contain:/, `${between} must not clip or scroll`);
    }
    // Pinned at the top: only the side's label row (label, Hide sources, give more room).
    const head = body('.half-head');
    for (const declaration of ['position: sticky;', 'top: 0;', 'z-index: 1;', 'background: inherit;', 'flex-wrap: wrap;']) {
      assert.ok(head.includes(declaration), `.half-head { ${declaration} }`);
    }
    // The stuck row gets room above and below without moving the unscrolled layout.
    assert.ok(head.includes('margin: -12px 0;') && head.includes('padding: 12px 0;'), '.half-head margins cancel its padding');
    // A long label is cut to one line, so the pinned row stays one line high.
    assert.match(body('.half-head .half-title'), /min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis;/);
    assert.match(body('.half-actions'), /flex: none;/);
    assert.doesNotMatch(CSS, /\.half-top|\.stance\s*\{[^}]*sticky/, 'the stance is not pinned');
    // Pinned at the bottom: only the answer form, never taller than 45% of the window.
    const form = body('.answer-form');
    for (const declaration of ['position: sticky;', 'bottom: 0;', 'z-index: 2;', 'background: var(--page);', 'max-height: 45vh;', 'overflow-y: auto;']) {
      assert.ok(form.includes(declaration), `.answer-form { ${declaration} }`);
    }
    assert.doesNotMatch(body('.split-footer'), /sticky/, 'the questions scroll with the page');
    assert.doesNotMatch(CSS, /max-height: 30vh/);
    // A collapsed half is compact; the empty settings shell no longer pads the bottom of the window.
    assert.match(body('.half[data-collapsed="true"]'), /gap: 16px; padding-bottom: 24px;/);
    assert.match(body('.shell:not(:has(> :not([hidden])))'), /display: none;/);
    // The halves stack below 860px whether or not a scrollbar shows, and the narrow padding applies to the pinned form.
    assert.match(CSS.replace(/\s+/g, ' '), /@media \(max-width: 860px\) \{ \.half \{ flex-basis: 100%; \} \}/);
    const narrow = /@media \(max-width: 760px\) \{([\s\S]*)\}\s*$/.exec(CSS);
    assert.ok(narrow, 'narrow-window rules are last');
    assert.match(narrow[1]!, /\.answer-form,[\s\S]*padding-inline: 20px;/);
  });

  it('animates the expand only when reduced motion is not asked for', () => {
    const motion = /@media \(prefers-reduced-motion: no-preference\)\s*\{\s*\.half\s*\{\s*transition:[^}]*\}\s*\}/.exec(CSS);
    assert.ok(motion, 'the transition sits inside prefers-reduced-motion: no-preference');
    const outside = CSS.replace(motion[0], '');
    assert.doesNotMatch(outside, /transition|animation/, 'no other motion');
  });
});
