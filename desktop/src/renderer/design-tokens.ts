/**
 * The design tokens of the split-screen format the owner chose on
 * 2026-12-25 (issue #51), and the text/background pairs the renderer uses.
 *
 * `styles.css` declares each token as a CSS custom property with the same
 * value; `test/design-tokens.test.ts` checks the two agree and that every
 * pair below meets WCAG 2.2 AA. The stylesheet cannot import this module
 * (no inline style, no CSS-in-JS under the strict CSP), so this file is the
 * single list the tests read.
 */

export const TOKENS = Object.freeze({
  /** Page background. */
  page: '#FFFFFF',
  /** Body text and the black primary pills. */
  ink: '#111111',
  /** Side A (for) half: cool gray. */
  sideA: '#F2F3F5',
  /** Side B (against) half: warm tan. */
  sideB: '#E3DAD0',
  /** Claim row rules. Decorative separators, so no contrast minimum applies. */
  ruleA: '#CDD0D5',
  ruleB: '#C4B7A8',
  /** Muted text (source links, footer meta, the argument in the assumption card). */
  mutedA: '#555A61',
  mutedB: '#544A3F',
  /** The assumption card. */
  card: '#FFFFFF',
  /** The answer echo bubble. */
  bubble: '#F2F3F5',
  /** Keyboard focus ring. */
  focus: '#2B6BFF',
  /** Plain-language error and success text on the screens restyled in issue #52. */
  danger: '#A3261B',
  ok: '#1D6B35',
  warningBg: '#FFF4D6',
  warningFg: '#5C4100',
});

export type TokenName = keyof typeof TOKENS;

/** The CSS custom property that carries each token in `styles.css`. */
export const CSS_VARIABLES: Readonly<Record<TokenName, string>> = Object.freeze({
  page: '--page',
  ink: '--ink',
  sideA: '--side-a',
  sideB: '--side-b',
  ruleA: '--rule-a',
  ruleB: '--rule-b',
  mutedA: '--muted-a',
  mutedB: '--muted-b',
  card: '--card',
  bubble: '--bubble',
  focus: '--focus',
  danger: '--danger',
  ok: '--ok',
  warningBg: '--warning-bg',
  warningFg: '--warning-fg',
});

export interface ColorPair {
  readonly foreground: TokenName;
  readonly background: TokenName;
  /** WCAG 2.2 minimum: 4.5 for normal text (15px and 17px text here), 3 for focus indicators. */
  readonly minimum: number;
  readonly use: string;
}

/** Every foreground/background pair the renderer draws. */
export const COLOR_PAIRS: readonly ColorPair[] = Object.freeze([
  { foreground: 'ink', background: 'page', minimum: 4.5, use: 'body text, header, question, footer' },
  { foreground: 'ink', background: 'sideA', minimum: 4.5, use: 'Side A heading, stance, claims' },
  { foreground: 'ink', background: 'sideB', minimum: 4.5, use: 'Side B heading, stance, claims' },
  { foreground: 'ink', background: 'card', minimum: 4.5, use: 'assumption headline' },
  { foreground: 'ink', background: 'bubble', minimum: 4.5, use: 'answer echo bubble' },
  { foreground: 'page', background: 'ink', minimum: 4.5, use: 'black primary pills (Send)' },
  { foreground: 'mutedA', background: 'sideA', minimum: 4.5, use: 'Side A source links and meta (15px)' },
  { foreground: 'mutedB', background: 'sideB', minimum: 4.5, use: 'Side B source links and meta (15px)' },
  { foreground: 'mutedA', background: 'card', minimum: 4.5, use: 'Side A assumption argument text' },
  { foreground: 'mutedB', background: 'card', minimum: 4.5, use: 'Side B assumption argument text' },
  { foreground: 'mutedA', background: 'page', minimum: 4.5, use: 'hints on white' },
  { foreground: 'danger', background: 'page', minimum: 4.5, use: 'error messages on white' },
  { foreground: 'danger', background: 'sideA', minimum: 4.5, use: 'error messages in Side A' },
  { foreground: 'danger', background: 'sideB', minimum: 4.5, use: 'error messages in Side B' },
  { foreground: 'ok', background: 'page', minimum: 4.5, use: 'success messages on white' },
  { foreground: 'ok', background: 'sideA', minimum: 4.5, use: 'Side A check verdict' },
  { foreground: 'ok', background: 'sideB', minimum: 4.5, use: 'Side B check verdict' },
  { foreground: 'mutedA', background: 'bubble', minimum: 4.5, use: 'answer echo label' },
  { foreground: 'warningFg', background: 'warningBg', minimum: 4.5, use: 'notices' },
  { foreground: 'focus', background: 'page', minimum: 3, use: 'focus ring on white' },
  { foreground: 'focus', background: 'sideA', minimum: 3, use: 'focus ring in Side A' },
  { foreground: 'focus', background: 'sideB', minimum: 3, use: 'focus ring in Side B' },
]);

function channel(value: number): number {
  const c = value / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** WCAG relative luminance of a `#RRGGBB` color. */
export function relativeLuminance(hex: string): number {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (match === null) throw new Error(`Not a #RRGGBB color: ${hex}`);
  const [r, g, b] = [match[1]!, match[2]!, match[3]!].map((part) => channel(parseInt(part, 16)));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

/** WCAG contrast ratio of two `#RRGGBB` colors, from 1 to 21. */
export function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}
