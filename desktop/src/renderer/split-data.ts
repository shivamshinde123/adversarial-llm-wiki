/**
 * Reads what the split-screen topic view shows out of the files the CLI
 * writes: the claims listed in each side's `index.md`, a claim page's title
 * and sources, the source count and date in `log.md`, and the parts of a
 * debate (each side's hidden assumption, a cited sentence, the clarifying
 * questions).
 *
 * Plain string functions with no DOM, so tests run them directly. All input
 * is untrusted model output: these functions only cut and clean text. What
 * they return is written to the page with `textContent`, or, for a sentence
 * that keeps its `[[wiki-link]]`, through the sanitizer in `wiki-markdown.ts`.
 */
import { pyStrip } from '../shared/topics-contract.ts';
import { resolveWikiLink, splitFrontmatter, splitWikiLink } from './wiki-markdown.ts';

/** Longest text kept for a one-line point, a stance or a headline. */
export const MAX_LINE_LENGTH = 280;

/** One claim listed in a side's `index.md`. */
export interface IndexClaim {
  /** The link text after `## [[`, usually the page's slug. */
  readonly target: string;
  /** The index summary under the heading, as written (markdown). */
  readonly summary: string;
}

/**
 * The claims in a side's `index.md`: each `## [[slug]]` heading (as the
 * compiler's `_write_index` writes it) and the summary paragraph below it.
 */
export function parseIndexClaims(markdown: string): IndexClaim[] {
  const text = splitFrontmatter(markdown).body;
  const claims: IndexClaim[] = [];
  const seen = new Set<string>();
  const headings = [...text.matchAll(/^#{2,3}[ \t]+\[\[([^\]\n]{1,300})\]\][ \t]*$/gm)];
  headings.forEach((match) => {
    const target = splitWikiLink(match[1]!).target;
    if (target === '' || seen.has(target)) return;
    seen.add(target);
    const start = match.index! + match[0].length;
    // The summary runs to the next heading of any kind.
    const next = text.slice(start).search(/^#{1,6}[ \t]/m);
    const summary = text.slice(start, next === -1 ? text.length : start + next).trim();
    claims.push({ target, summary });
  });
  return claims;
}

/**
 * Markdown cut down to plain text for a single line: `[[target|label]]`
 * becomes its label, `[text](url)` its text, and emphasis, code marks,
 * heading and list markers and blockquote marks are dropped.
 */
export function plainText(markdown: string): string {
  let text = markdown.replace(/\r\n?/g, '\n');
  text = text.replace(/\[\[([^\]\n]{1,300})\]\]/g, (_, inner: string) => splitWikiLink(inner).label);
  text = text.replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, '$1');
  text = text.replace(/^[ \t]*(?:#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+|\d+[.)][ \t]+)/gm, '');
  text = text.replace(/(\*\*|\*)(?=\S)([^\n]*?\S)\1/g, '$2');
  text = text.replace(/(?<![\p{L}\p{N}])(__|_)(?=\S)([^\n]*?\S)\1(?![\p{L}\p{N}])/gu, '$2');
  text = text.replace(/`/g, '');
  return pyStrip(text.replace(/\s+/g, ' '));
}

function clip(text: string): string {
  const points = [...text];
  return points.length > MAX_LINE_LENGTH ? `${points.slice(0, MAX_LINE_LENGTH - 1).join('').trimEnd()}…` : text;
}

/** The first sentence of plain text, cut to `MAX_LINE_LENGTH`. */
export function firstSentence(text: string): string {
  const trimmed = pyStrip(text);
  const match = /^(.+?[.!?])(?:["'”’)\]]*)(?=\s|$)/su.exec(trimmed);
  return clip(match === null ? trimmed : trimmed.slice(0, match[0].length));
}

/** The paragraphs of a markdown text that are prose: no headings, no rules, no fenced code. */
function proseBlocks(markdown: string): string[] {
  const text = markdown.replace(/\r\n?/g, '\n').replace(/^```[\s\S]*?^```[ \t]*$/gm, '');
  return text
    .split(/\n{2,}/)
    .map((block) =>
      block
        .split('\n')
        .filter((line) => !/^[ \t]*(#{1,6}[ \t]|-{3,}[ \t]*$|\*{3,}[ \t]*$)/.test(line))
        .join('\n')
        .trim(),
    )
    .filter((block) => block !== '');
}

/** The first prose sentence of a markdown text, as plain text; '' when there is none. */
export function leadSentence(markdown: string): string {
  for (const block of proseBlocks(markdown)) {
    const sentence = firstSentence(plainText(block));
    if (sentence !== '') return sentence;
  }
  return '';
}

/**
 * The first sentence of an argument that cites one of this side's pages
 * with a `[[wiki-link]]`, kept as markdown so the link survives the
 * sanitizer; null when no sentence cites a page that exists.
 */
export function citedSentence(markdown: string, pages: readonly string[]): string | null {
  for (const block of proseBlocks(markdown)) {
    const line = block.replace(/^[ \t]*(?:>[ \t]?|[-*+][ \t]+|\d+[.)][ \t]+)/gm, '').replace(/\s+/g, ' ').trim();
    const sentences = line.match(/[^.!?]+(?:[.!?]+["'”’)\]]*|$)/g) ?? [];
    for (const sentence of sentences) {
      for (const link of sentence.matchAll(/\[\[([^\]\n]{1,300})\]\]/g)) {
        if (resolveWikiLink(link[1]!, pages) !== null) {
          const trimmed = sentence.trim();
          return [...trimmed].length > MAX_LINE_LENGTH * 2 ? null : trimmed;
        }
      }
    }
  }
  return null;
}

/** A page's title: its first `# ` heading, else its first alias, else null. */
export function pageTitle(markdown: string): string | null {
  const { frontmatter, body } = splitFrontmatter(markdown);
  const heading = /^#[ \t]+(.+?)[ \t#]*$/m.exec(body);
  const title = heading?.[1] ? plainText(heading[1]) : '';
  if (title !== '') return clip(title);
  const alias = frontmatter?.aliases[0];
  return alias ? clip(pyStrip(alias)) : null;
}

/** A page's body without its frontmatter and without its leading `# ` title line. */
export function pageBody(markdown: string): string {
  const { body } = splitFrontmatter(markdown);
  return body.replace(/^\s*#[ \t]+[^\n]*\n?/, '');
}

/** A readable name from a slug when the page cannot be read: `remote-work` becomes `Remote work`. */
export function nameFromSlug(slug: string): string {
  const words = pyStrip(slug.replace(/\.md$/i, '').replace(/[-_]+/g, ' '));
  return words === '' ? slug : clip(words.charAt(0).toUpperCase() + words.slice(1));
}

export interface LogMeta {
  /** `**Sources processed:** N` in `log.md`. */
  readonly sources: number | null;
  /** `**Date:** YYYY-MM-DD` in `log.md`. */
  readonly date: string | null;
}

/** The source count and compile date the compiler writes at the top of `log.md`. */
export function parseLogMeta(markdown: string): LogMeta {
  const sources = /^\*\*Sources processed:\*\*[ \t]*(\d{1,7})[ \t]*$/m.exec(markdown);
  const date = /^\*\*Date:\*\*[ \t]*(\d{4}-\d{2}-\d{2})\b/m.exec(markdown);
  return { sources: sources ? Number(sources[1]) : null, date: date ? date[1]! : null };
}

/** The `*Compiled: YYYY-MM-DD*` line of an `index.md`, or null. */
export function indexDate(markdown: string): string | null {
  return /^\*Compiled:[ \t]*(\d{4}-\d{2}-\d{2})\*/m.exec(markdown)?.[1] ?? null;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** `2026-04-08` (or a UTC timestamp) as `Apr 8, 2026`; the input unchanged if it is not a date. */
export function formatDate(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (match === null) return value;
  const month = MONTHS[Number(match[2]) - 1];
  if (month === undefined) return value;
  return `${month} ${Number(match[3])}, ${match[1]}`;
}

/** "1 source" / "N sources". */
export function sourcesLabel(count: number): string {
  return `${count} source${count === 1 ? '' : 's'}`;
}

export interface SideAssumptions {
  readonly pro: string | null;
  readonly con: string | null;
}

/**
 * Each side's paragraph in the hidden-assumptions text the surfacer writes
 * (`### Wiki A assumes:` and `### Wiki B assumes:`), as markdown; null for a
 * side the model left out.
 */
export function parseSideAssumptions(markdown: string): SideAssumptions {
  const text = markdown.replace(/\r\n?/g, '\n');
  const headings = [...text.matchAll(/^#{1,6}[ \t]*(.*)$/gm)];
  const part = (re: RegExp): string | null => {
    const index = headings.findIndex((h) => re.test(h[1]!));
    if (index === -1) return null;
    const start = headings[index]!.index! + headings[index]![0].length;
    const end = index + 1 < headings.length ? headings[index + 1]!.index! : text.length;
    const body = text.slice(start, end).trim();
    return body === '' ? null : body;
  };
  return { pro: part(/^Wiki\s+A\b/i), con: part(/^Wiki\s+B\b/i) };
}

/**
 * The numbered questions in a clarifying-questions text, as plain text;
 * empty when the model wrote no numbered list.
 */
export function parseQuestions(markdown: string): string[] {
  const questions: string[] = [];
  for (const match of markdown.replace(/\r\n?/g, '\n').matchAll(/^[ \t]*\d{1,2}[.)][ \t]+(.+)$/gm)) {
    const question = clip(plainText(match[1]!));
    if (question !== '') questions.push(question);
  }
  return questions.slice(0, 20);
}
