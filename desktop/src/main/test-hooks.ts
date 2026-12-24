/**
 * CI-only launch switches. Electron-free for testing.
 *
 * - `--self-check-output=<file>.json` runs the runtime security self-check.
 * - `--helper-smoke-output=<file>.json` runs the Python helper smoke test in
 *   fake mode (no model or network calls).
 *
 * Both put the app in a test mode (hidden window, prompts declined, a report
 * written to the given path), so a packaged build ignores them unless the
 * environment also sets `ADVERSARIAL_WIKI_CI_TEST_HOOKS=1`, which only the CI
 * workflow does. The report path must be absolute, end in `.json`, and not
 * exist yet: reports are opened with `wx` and never overwrite a file.
 */
import path from 'node:path';

export const TEST_HOOKS_ENV = 'ADVERSARIAL_WIKI_CI_TEST_HOOKS';
export const SELF_CHECK_FLAG = '--self-check-output=';
export const HELPER_SMOKE_FLAG = '--helper-smoke-output=';

export type TestHook =
  | { readonly mode: 'none' }
  | { readonly mode: 'self-check'; readonly output: string }
  | { readonly mode: 'helper-smoke'; readonly output: string };

/** True only when CI has opted in through the environment. */
export function testHooksEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  return env[TEST_HOOKS_ENV] === '1';
}

/** Returns the absolute `.json` report path for `flag`, or null when absent or unusable. */
export function parseReportPath(argv: readonly string[], flag: string): string | null {
  const matches = argv.filter((arg) => arg.startsWith(flag));
  if (matches.length !== 1) return null;
  const value = matches[0]!.slice(flag.length);
  if (value.length === 0 || value.length > 1024 || value.includes('\0')) return null;
  if (!path.isAbsolute(value) || path.extname(value).toLowerCase() !== '.json') return null;
  return path.normalize(value);
}

/** Picks the test hook for this launch; anything ambiguous or not opted in is a normal launch. */
export function parseTestHook(argv: readonly string[], env: Readonly<Record<string, string | undefined>>): TestHook {
  if (!testHooksEnabled(env)) return { mode: 'none' };
  const selfCheck = parseReportPath(argv, SELF_CHECK_FLAG);
  const helperSmoke = parseReportPath(argv, HELPER_SMOKE_FLAG);
  if (selfCheck !== null && helperSmoke === null) return { mode: 'self-check', output: selfCheck };
  if (helperSmoke !== null && selfCheck === null) return { mode: 'helper-smoke', output: helperSmoke };
  return { mode: 'none' };
}
