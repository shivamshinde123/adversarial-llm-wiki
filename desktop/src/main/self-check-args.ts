/**
 * Parses the `--self-check-output=<file>` switch used by CI to run the
 * packaged app's runtime security checks. Electron-free for testing.
 */
import path from 'node:path';

export const SELF_CHECK_FLAG = '--self-check-output=';

/** Returns the absolute `.json` report path, or null when the switch is absent or unusable. */
export function parseSelfCheckOutput(argv: readonly string[]): string | null {
  const matches = argv.filter((arg) => arg.startsWith(SELF_CHECK_FLAG));
  if (matches.length !== 1) return null;
  const value = matches[0]!.slice(SELF_CHECK_FLAG.length);
  if (value.length === 0 || value.length > 1024 || value.includes('\0')) return null;
  if (!path.isAbsolute(value) || path.extname(value).toLowerCase() !== '.json') return null;
  return path.normalize(value);
}
