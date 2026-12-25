/**
 * Turns a wiki page's markdown into safe DOM nodes.
 *
 * Wiki text is model output written over fetched web pages, so it is treated
 * as hostile (a prompt-injection-to-XSS path). Three layers stand between it
 * and the page, on top of the renderer's CSP (no inline script, no remote
 * loads):
 *
 * 1. markdown-it with `html: false`: raw HTML in the markdown is escaped and
 *    shown as text, never parsed as markup. Images are rendered as their alt
 *    text, so nothing is ever loaded.
 * 2. DOMPurify with a short allowlist of tags and attributes (no `style`,
 *    no `on*`, no `src`, no `id`), and only `http(s)://` or `#` URLs.
 * 3. A DOMPurify hook that rewrites every anchor: a `[[wiki-link]]` keeps
 *    only a checked page name, an external link keeps only a URL that passes
 *    the same `http(s)` filter the main process applies, and any other link
 *    (`javascript:`, `file:`, `data:`, UNC paths, custom handlers, relative
 *    paths) loses its `href` and becomes inert text.
 *
 * Clicks never follow an `href`: `routeLinkClick` cancels the default and
 * either opens a wiki page in the app or asks the main process to open an
 * http(s) URL, which it does only after the user confirms.
 *
 * Imports no globals: the caller passes the window, so the same code runs in
 * the renderer and under jsdom in tests.
 */
import markdownit, { type MarkdownIt, type StateInline, type Token } from 'markdown-it';
import createDOMPurify, { type Config, type DOMPurify, type WindowLike } from 'dompurify';
import { parseExternalUrl } from '../shared/ipc-contract.ts';
import { parsePageName, pyStrip, PY_WHITESPACE, type WikiSide } from '../shared/topics-contract.ts';

// -- frontmatter ----------------------------------------------------------------

export interface Frontmatter {
  readonly aliases: readonly string[];
  /** Source URLs listed in an auto-mode article. Untrusted: filter before linking. */
  readonly sources: readonly string[];
  readonly compiled: string | null;
  readonly mode: string | null;
}

/** Longest frontmatter block read; anything longer is treated as body text. */
const MAX_FRONTMATTER = 64 * 1024;
const MAX_LIST_ITEMS = 500;

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed;
    } catch {
      // Not JSON: fall through to the plain value.
    }
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) return trimmed.slice(1, -1).replace(/''/g, "'");
  return trimmed;
}

/**
 * Splits the YAML frontmatter the compiler writes (`aliases`, `compiled`,
 * `mode`, `sources`) from the body. Only that simple shape is read; this is
 * not a YAML parser, and anything else in the block is ignored.
 */
export function splitFrontmatter(text: string): { frontmatter: Frontmatter | null; body: string } {
  const normalized = text.replace(/\r\n?/g, '\n');
  if (!normalized.startsWith('---\n')) return { frontmatter: null, body: normalized };
  const end = normalized.indexOf('\n---', 3);
  if (end === -1 || end > MAX_FRONTMATTER) return { frontmatter: null, body: normalized };
  const after = normalized.indexOf('\n', end + 4);
  const closing = normalized.slice(end + 1, after === -1 ? undefined : after);
  if (closing.trim() !== '---') return { frontmatter: null, body: normalized };
  const lines = normalized.slice(4, end).split('\n');
  const lists: Record<string, string[]> = { aliases: [], sources: [] };
  const scalars: Record<string, string> = {};
  let current: string | null = null;
  for (const line of lines) {
    const item = /^\s+-\s*(.*)$/.exec(line);
    if (item && current !== null) {
      const list = lists[current];
      if (list && list.length < MAX_LIST_ITEMS) list.push(unquote(item[1] ?? ''));
      continue;
    }
    const pair = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (!pair) continue;
    const key = pair[1]!;
    const value = pair[2] ?? '';
    current = key in lists ? key : null;
    if (current === null && value !== '') scalars[key] = unquote(value);
  }
  return {
    frontmatter: Object.freeze({
      aliases: Object.freeze(lists['aliases']!.filter((a) => a !== '')),
      sources: Object.freeze(lists['sources']!.filter((s) => s !== '')),
      compiled: scalars['compiled'] ?? null,
      mode: scalars['mode'] ?? null,
    }),
    body: after === -1 ? '' : normalized.slice(after + 1),
  };
}

// -- wiki links -------------------------------------------------------------------

const WS_CLASS = PY_WHITESPACE.replace(/[\\\]^-]/g, '\\$&');
const NOT_SLUG_CHAR = new RegExp(`[^\\p{L}\\p{N}_${WS_CLASS}-]`, 'gu');
const SPACE_OR_UNDERSCORE = new RegExp(`[${WS_CLASS}_]+`, 'gu');

/** The core's `utils.slugify`, so `[[Concept Name]]` finds `concept-name.md` as lint does. */
export function slugify(text: string): string {
  let slug = pyStrip(text.toLowerCase());
  slug = slug.replace(NOT_SLUG_CHAR, '');
  slug = slug.replace(SPACE_OR_UNDERSCORE, '-');
  slug = slug.replace(/-+/g, '-');
  return pyStrip([...slug].slice(0, 60).join(''), '-');
}

/** Splits `[[target|label]]` and drops an Obsidian `#heading` or `^block` suffix from the target. */
export function splitWikiLink(inner: string): { target: string; label: string } {
  const bar = inner.indexOf('|');
  const rawTarget = bar === -1 ? inner : inner.slice(0, bar);
  const label = bar === -1 ? inner : inner.slice(bar + 1);
  const anchor = rawTarget.search(/[#^]/);
  const target = (anchor === -1 ? rawTarget : rawTarget.slice(0, anchor)).trim();
  return { target, label: label.trim() === '' ? target : label.trim() };
}

/**
 * Finds the page a `[[wiki-link]]` points to among a side's pages, the way
 * `adversarial-wiki lint` checks links: the link text is a page stem, or
 * slugifies to one. Returns the page file name, or null for a broken link.
 */
export function resolveWikiLink(inner: string, pages: readonly string[]): string | null {
  const stems = new Map<string, string>();
  for (const page of pages) {
    if (parsePageName(page) !== null && page.toLowerCase().endsWith('.md')) stems.set(page.slice(0, -3), page);
  }
  const { target } = splitWikiLink(inner);
  for (const candidate of [inner, slugify(inner), target, slugify(target)]) {
    if (candidate === '') continue;
    const page = stems.get(candidate);
    if (page !== undefined) return page;
  }
  return null;
}

/** Longest `[[...]]` body treated as a wiki link. */
const MAX_WIKI_LINK = 300;

function wikiLinkRule(state: StateInline, silent: boolean): boolean {
  const start = state.pos;
  if (state.src.charCodeAt(start) !== 0x5b || state.src.charCodeAt(start + 1) !== 0x5b) return false;
  const close = state.src.indexOf(']]', start + 2);
  if (close === -1 || close + 2 > state.posMax) return false;
  const inner = state.src.slice(start + 2, close);
  if (inner.trim() === '' || inner.length > MAX_WIKI_LINK || /[[\]\n]/.test(inner)) return false;
  if (!silent) {
    const token = state.push('wiki_link', '', 0);
    token.content = inner;
  }
  state.pos = close + 2;
  return true;
}

interface RenderEnv {
  readonly pages: readonly string[];
}

function createMarkdown(): MarkdownIt {
  // html: false is the first and most important line of defence.
  const md = markdownit({ html: false, linkify: true, typographer: false, breaks: false });
  const escape = md.utils.escapeHtml;
  md.inline.ruler.before('link', 'wiki_link', wikiLinkRule);
  md.renderer.rules['wiki_link'] = (tokens: Token[], idx: number, _options, env) => {
    const inner = tokens[idx]!.content;
    const { target, label } = splitWikiLink(inner);
    const pages = (env as Partial<RenderEnv> | undefined)?.pages ?? [];
    const page = resolveWikiLink(inner, pages);
    if (page !== null) {
      return `<a href="#" class="wiki-link" data-wiki-page="${escape(page)}">${escape(label)}</a>`;
    }
    return `<span class="wiki-link wiki-link-missing" title="${escape(`No page named “${target}” in this wiki`)}">${escape(label)}</span>`;
  };
  // Images would load a URL; show their alt text instead.
  md.renderer.rules.image = (tokens, idx, options, env, self) => {
    const alt = self.renderInlineAsText(tokens[idx]!.children ?? [], options, env);
    return `<span class="image-placeholder">[image${alt === '' ? '' : `: ${escape(alt)}`}]</span>`;
  };
  return md;
}

// -- sanitizer ----------------------------------------------------------------------

const ALLOWED_TAGS = [
  'a', 'p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong', 'em', 's', 'del', 'code', 'pre',
  'blockquote', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'span',
];
const ALLOWED_ATTR = ['href', 'title', 'class', 'data-wiki-page', 'start'];
const ALLOWED_CLASSES: ReadonlySet<string> = new Set([
  'wiki-link', 'wiki-link-missing', 'external-link', 'inert-link', 'image-placeholder',
]);

const PURIFY_CONFIG: Config = {
  ALLOWED_TAGS,
  ALLOWED_ATTR,
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
  ALLOW_UNKNOWN_PROTOCOLS: false,
  ALLOWED_URI_REGEXP: /^(?:https?:\/\/|#$)/i,
  // DOMPurify checks every attribute that is not "URI-safe" against the URI
  // pattern above; these two hold plain values, never URLs.
  ADD_URI_SAFE_ATTR: ['data-wiki-page', 'start'],
  KEEP_CONTENT: true,
  WHOLE_DOCUMENT: false,
};

const INERT_TITLE = 'This link was disabled: only web links can be opened.';

/** Rewrites one anchor so only a checked wiki page or http(s) URL survives. */
function secureAnchor(anchor: Element): void {
  const page = anchor.getAttribute('data-wiki-page');
  const href = anchor.getAttribute('href');
  anchor.removeAttribute('data-wiki-page');
  anchor.removeAttribute('href');
  if (page !== null) {
    const name = parsePageName(page);
    if (name !== null && href === '#') {
      anchor.setAttribute('href', '#');
      anchor.setAttribute('data-wiki-page', name);
      anchor.setAttribute('class', 'wiki-link');
      return;
    }
  } else if (href !== null) {
    const url = parseExternalUrl(href);
    if (url !== null) {
      anchor.setAttribute('href', url);
      anchor.setAttribute('class', 'external-link');
      anchor.setAttribute('title', url);
      return;
    }
  }
  anchor.setAttribute('class', 'inert-link');
  anchor.setAttribute('title', INERT_TITLE);
}

function createSanitizer(window: WindowLike): DOMPurify {
  const purify = createDOMPurify(window);
  purify.addHook('afterSanitizeAttributes', (node) => {
    if (node.nodeType !== 1) return;
    const element = node as Element;
    const classes = element.getAttribute('class');
    if (classes !== null) {
      const kept = classes.split(/\s+/).filter((c) => ALLOWED_CLASSES.has(c) || /^language-[\w-]{1,40}$/.test(c));
      if (kept.length > 0) element.setAttribute('class', kept.join(' '));
      else element.removeAttribute('class');
    }
    if (element.tagName === 'A') secureAnchor(element);
  });
  return purify;
}

// -- public API -------------------------------------------------------------------

export interface RenderedPage {
  readonly fragment: DocumentFragment;
  readonly frontmatter: Frontmatter | null;
}

export interface WikiRenderer {
  /** Renders markdown to a sanitized fragment; `pages` are the side's page names, for `[[links]]`. */
  render(markdown: string, pages: readonly string[]): RenderedPage;
  /** The same output as an HTML string (tests and diagnostics). */
  renderToString(markdown: string, pages: readonly string[]): string;
  /**
   * Renders markdown that has no frontmatter (debate text) to a sanitized
   * fragment, so a leading `---` block in model output stays visible text.
   */
  renderBody(markdown: string, pages: readonly string[]): DocumentFragment;
}

export function createWikiRenderer(window: WindowLike): WikiRenderer {
  const md = createMarkdown();
  const purify = createSanitizer(window);
  const toHtml = (body: string, pages: readonly string[]): string => md.render(body, { pages } satisfies RenderEnv);
  return Object.freeze({
    render(markdown: string, pages: readonly string[]): RenderedPage {
      const { frontmatter, body } = splitFrontmatter(markdown);
      const fragment = purify.sanitize(toHtml(body, pages), { ...PURIFY_CONFIG, RETURN_DOM_FRAGMENT: true });
      if (fragment === null) throw new Error('The sanitizer returned no content');
      return { fragment, frontmatter };
    },
    renderToString(markdown: string, pages: readonly string[]): string {
      const { body } = splitFrontmatter(markdown);
      return purify.sanitize(toHtml(body, pages), { ...PURIFY_CONFIG, RETURN_TRUSTED_TYPE: false });
    },
    renderBody(markdown: string, pages: readonly string[]): DocumentFragment {
      const fragment = purify.sanitize(toHtml(markdown.replace(/\r\n?/g, '\n'), pages), { ...PURIFY_CONFIG, RETURN_DOM_FRAGMENT: true });
      if (fragment === null) throw new Error('The sanitizer returned no content');
      return fragment;
    },
  });
}

// -- link clicks --------------------------------------------------------------------

export type LinkAction =
  | { readonly kind: 'wiki'; readonly side: WikiSide; readonly page: string }
  | { readonly kind: 'external'; readonly url: string }
  | { readonly kind: 'none' };

/** What a click on this anchor should do. Reads attributes, never the resolved `href` property. */
export function linkAction(anchor: Element): LinkAction {
  const page = anchor.getAttribute('data-wiki-page');
  if (page !== null) {
    const name = parsePageName(page);
    const side = anchor.closest('[data-side]')?.getAttribute('data-side');
    if (name !== null && (side === 'pro' || side === 'con')) return { kind: 'wiki', side, page: name };
    return { kind: 'none' };
  }
  const href = anchor.getAttribute('href');
  const url = href === null ? null : parseExternalUrl(href);
  return url === null ? { kind: 'none' } : { kind: 'external', url };
}

export interface LinkRoutes {
  readonly openPage: (side: WikiSide, page: string) => void;
  /** Hands the URL to the main process, which asks the user before opening it. */
  readonly openExternal: (url: string) => void;
}

interface ClickLike {
  readonly target: EventTarget | null;
  preventDefault(): void;
}

/**
 * Handles a click anywhere in the document. Any click on an anchor is
 * cancelled, so the window never navigates; then a wiki link opens its page
 * and an http(s) link goes to the main process. Every other anchor does
 * nothing.
 */
export function routeLinkClick(event: ClickLike, routes: LinkRoutes): LinkAction | null {
  // A click on a link's text can report the text node as its target.
  type Target = { closest?: (selector: string) => Element | null; parentElement?: Element | null };
  const target = event.target as Target | null;
  const element: Target | null | undefined = typeof target?.closest === 'function' ? target : target?.parentElement;
  const anchor = typeof element?.closest === 'function' ? element.closest('a') : null;
  if (anchor === null) return null;
  event.preventDefault();
  const action = linkAction(anchor);
  if (action.kind === 'wiki') routes.openPage(action.side, action.page);
  else if (action.kind === 'external') routes.openExternal(action.url);
  return action;
}
