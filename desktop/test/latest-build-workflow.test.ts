/**
 * The `Latest build` workflow republishes a green master build as the rolling
 * `latest-build` release the README links to. These checks keep it
 * least-privilege, loop-free and limited to master pushes, and keep the
 * stable asset names the README and the website use.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

const read = async (file: string) =>
  (await readFile(new URL(file, import.meta.url), 'utf8')).replace(/\r\n/g, '\n');

const WORKFLOW = '../../.github/workflows/latest-build.yml';
const SCRIPT = '../../.github/scripts/latest-build.sh';
const README = '../../README.md';
const LATEST = 'https://github.com/shivamshinde123/adversarial-llm-wiki/releases/latest/download/';

/** The text of one job, from its key to the next job (or the end). */
const job = (workflow: string, name: string) => {
  const start = workflow.indexOf(`\n  ${name}:\n`);
  assert.ok(start > 0, name);
  const next = workflow.slice(start + 1).search(/\n {2}[a-z][\w-]*:\n/);
  return next === -1 ? workflow.slice(start) : workflow.slice(start, start + 1 + next);
};

describe('Latest build workflow', () => {
  it('runs after the three master workflows or by hand, never on releases, tags or pull requests', async () => {
    const workflow = await read(WORKFLOW);
    const on = workflow.slice(workflow.indexOf('\non:\n'), workflow.indexOf('\npermissions:'));
    assert.match(on, /workflow_run:\n {4}workflows: \[Windows installer, Desktop CI, Python tests\]\n {4}types: \[completed\]\n {4}branches: \[master\]/);
    assert.match(on, /workflow_dispatch:/);
    assert.doesNotMatch(on, /\n {2}(push|pull_request|pull_request_target|release|create):/);
    assert.match(on, /dry_run:[\s\S]*default: true/);
    // Each name matches a workflow that exists.
    for (const [file, name] of [['windows-installer.yml', 'Windows installer'], ['desktop-ci.yml', 'Desktop CI'], ['python-tests.yml', 'Python tests']]) {
      assert.match(await read(`../../.github/workflows/${file}`), new RegExp(`^name: ${name}$`, 'm'), file);
    }
    assert.match(workflow, /concurrency:\n {2}group: latest-build\n {2}cancel-in-progress: false/);
  });

  it('accepts only master push runs of this repository', async () => {
    const stage = job(await read(WORKFLOW), 'stage');
    assert.match(stage, /github\.event\.workflow_run\.event == 'push'/);
    assert.match(stage, /github\.event\.workflow_run\.head_branch == 'master'/);
    assert.match(stage, /github\.event\.workflow_run\.head_repository\.full_name == github\.repository/);
    // A manual run publishes only on master with dry_run turned off.
    assert.match(stage, /elif \[ "\$REF" = refs\/heads\/master \]; then[\s\S]*if \[ "\$DRY_RUN" = false \]; then publish=true; else publish=false; fi/);
  });

  it('is read-only except the publish job, which may write contents only', async () => {
    const workflow = await read(WORKFLOW);
    assert.match(workflow, /^permissions:\n {2}contents: read$/m);
    assert.match(job(workflow, 'stage'), /permissions:\n {6}actions: read\n {6}contents: read\n/);
    const publish = job(workflow, 'publish');
    assert.match(publish, /permissions:\n {6}actions: read\n {6}contents: write\n/);
    assert.match(publish, /if: needs\.stage\.outputs\.ready == 'true' && needs\.stage\.outputs\.publish == 'true'/);
    assert.equal(workflow.match(/: write\b/g)?.length, 1);
    assert.doesNotMatch(workflow, /secrets\.|pull_request_target/);
    for (const action of [...workflow.matchAll(/uses: (\S+)/g)].map((m) => m[1]!)) {
      assert.match(action, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, action);
    }
    // Checkouts do not keep the token, and nothing from the repository is built or run but the script.
    assert.equal(workflow.match(/persist-credentials: false/g)?.length, workflow.match(/actions\/checkout@/g)?.length);
    assert.doesNotMatch(workflow, /npm |npx |uv |pip /);
  });
});

describe('latest-build.sh', () => {
  it('publishes only after all three workflows succeeded for the commit, from the installer run', async () => {
    const script = await read(SCRIPT);
    assert.match(script, /REQUIRED_WORKFLOWS=\(windows-installer\.yml desktop-ci\.yml python-tests\.yml\)/);
    assert.match(script, /"\$status" != completed/);
    assert.match(script, /"\$conclusion" != success/);
    assert.match(script, /Only builds of master push commits are published/);
    assert.match(script, /sha256sum --check --strict SHA256SUMS/);
    assert.match(script, /jq -r \.commit "\$info"\)" == "\$sha"/);
    assert.match(script, /jq -r \.signed "\$info"\)" == false/);
  });

  it('keeps one rolling, non-prerelease release marked latest, never moved to an older commit', async () => {
    const script = await read(SCRIPT);
    assert.match(script, /^TAG=latest-build$/m);
    assert.match(script, /--prerelease=false --latest/);
    assert.doesNotMatch(script, /--prerelease(?!=false)|--draft(?!=false)/);
    assert.match(script, /compare\/\$sha\.\.\.\$current[\s\S]*== ahead/);
    // A missing tag (404) means a first publish; gh prints the 404 body on stdout, so it is never taken as a SHA.
    assert.doesNotMatch(script, /--jq \.object\.sha 2>\/dev\/null \|\| true/);
    assert.match(script, /if ref="\$\(gh api "repos\/\$repo\/git\/ref\/tags\/\$TAG"[\s\S]*\^\[0-9a-f\]\{40\}\$[\s\S]*\.status \/\/ empty[\s\S]*!= 404/);
    // Only the tag ref is moved; no branch is ever written.
    assert.match(script, /git\/refs\/tags\/\$TAG/);
    assert.doesNotMatch(script, /refs\/heads|git push/);
  });

  it('uses the stable asset names the README links to, and says the build is unsigned and rolling', async () => {
    const script = await read(SCRIPT);
    assert.match(script, /^SETUP_NAME=adversarial-wiki-win-x64-unsigned-setup\.exe$/m);
    assert.match(script, /^SCREENSHOT_NAME=adversarial-wiki-split-screen\.png$/m);
    assert.match(script, /not code-signed/);
    assert.match(script, /Rolling latest build/);
    assert.match(script, /does not update itself/);
    const readme = await read(README);
    for (const asset of ['adversarial-wiki-win-x64-unsigned-setup.exe', 'SHA256SUMS', 'adversarial-wiki-split-screen.png']) {
      assert.ok(readme.includes(`${LATEST}${asset}`), asset);
    }
  });
});
