import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

const read = async (file: string) =>
  (await readFile(new URL(file, import.meta.url), 'utf8')).replace(/\r\n/g, '\n');

describe('desktop/SECURITY.md', () => {
  it('records each of the 20 Electron checklist items as Pass or N/A', async () => {
    const doc = await read('../SECURITY.md');
    const rows = [...doc.matchAll(/^\| (\d+) \| [^|]+ \| ([^|]+) \|/gm)].map((m) => [Number(m[1]), m[2]!.trim()] as const);
    assert.deepEqual(
      rows.map(([n]) => n),
      Array.from({ length: 20 }, (_, i) => i + 1),
    );
    for (const [n, status] of rows) assert.match(status, /^(Pass|N\/A)$/, `item ${n}`);
  });
});

describe('desktop CI workflow', () => {
  it('is read-only, pins every action to a commit SHA and runs the required steps', async () => {
    const workflow = await read('../../.github/workflows/desktop-ci.yml');
    assert.match(workflow, /^permissions:\n {2}contents: read$/m);
    assert.doesNotMatch(workflow, /contents: write|id-token: write|secrets\./);
    const uses = [...workflow.matchAll(/uses: (\S+)/g)].map((m) => m[1]!);
    assert.ok(uses.length > 0);
    for (const action of uses) assert.match(action, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, action);
    for (const step of ['npm ci', 'npm audit --omit=dev --audit-level=high', 'npm run typecheck', 'node --test', 'npm run build', 'verify-fuses.mjs', '--self-check-output=']) {
      assert.ok(workflow.includes(step), step);
    }
  });
});
