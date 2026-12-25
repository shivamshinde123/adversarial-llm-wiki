import { cpSync, mkdtempSync, readdirSync, renameSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The CLI-shaped fixture topics. The Con side is stored in git as
 * `con-side/` because `con` is a Windows reserved device name and Git for
 * Windows refuses to check out a path containing it. Tests never read the
 * stored tree directly: they use `materializeCliTopics`, which builds the real
 * CLI layout (`wiki/con/`, `raw/con/`) in a temporary folder. Creating `con`
 * at runtime works on Windows, as the CLI itself does.
 */
export const STORED_CLI_TOPICS = fileURLToPath(new URL('./cli-topics', import.meta.url));

const STORED_CON = 'con-side';

function renameConSides(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const full = path.join(dir, entry.name);
    renameConSides(full);
    if (entry.name === STORED_CON) renameSync(full, path.join(dir, 'con'));
  }
}

/** Copy the fixture topics into `target` (created if needed) in the CLI layout. */
export function copyCliTopics(target: string): string {
  cpSync(STORED_CLI_TOPICS, target, { recursive: true });
  renameConSides(target);
  return target;
}

let shared: string | null = null;

/**
 * A read-only shared copy of the fixture topics in the CLI layout, made once
 * per test process and removed when it exits. Tests that write must use
 * `copyCliTopics` with their own folder.
 */
export function materializeCliTopics(): string {
  if (shared) return shared;
  const root = mkdtempSync(path.join(os.tmpdir(), 'cli-topics-'));
  process.once('exit', () => rmSync(root, { recursive: true, force: true }));
  shared = copyCliTopics(path.join(root, 'topics'));
  return shared;
}
