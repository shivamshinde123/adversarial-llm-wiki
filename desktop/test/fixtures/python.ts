import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DESKTOP = fileURLToPath(new URL('../..', import.meta.url));

/**
 * The Python that runs the real helper in tests: ADVERSARIAL_WIKI_TEST_PYTHON,
 * else the bundled runtime (built by `npm run bundle:python`, Windows only),
 * else the repository's uv virtualenv. Each must have adversarial_wiki
 * installed. Null when none is found, so the test is skipped.
 */
export function findTestPython(): string | null {
  const fromEnv = process.env['ADVERSARIAL_WIKI_TEST_PYTHON'];
  if (fromEnv) return fromEnv;
  const bundled = path.join(DESKTOP, 'resources', 'python', 'python.exe');
  if (process.platform === 'win32' && existsSync(bundled)) return bundled;
  const venv =
    process.platform === 'win32'
      ? path.join(DESKTOP, '..', '.venv', 'Scripts', 'python.exe')
      : path.join(DESKTOP, '..', '.venv', 'bin', 'python');
  return existsSync(venv) ? venv : null;
}
