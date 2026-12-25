import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

const read = async (file: string) =>
  (await readFile(new URL(file, import.meta.url), 'utf8')).replace(/\r\n/g, '\n');

const WORKFLOW = '../../.github/workflows/windows-installer.yml';

describe('Windows installer workflow', () => {
  it('is read-only, uses no secrets and pins every action to a commit SHA', async () => {
    const workflow = await read(WORKFLOW);
    assert.match(workflow, /^permissions:\n {2}contents: read$/m);
    assert.doesNotMatch(workflow, /: write\b|secrets\.|GITHUB_TOKEN|github\.token/);
    const uses = [...workflow.matchAll(/uses: (\S+)/g)].map((m) => m[1]!);
    assert.ok(uses.length > 0);
    for (const action of uses) assert.match(action, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, action);
    assert.match(workflow, /runs-on: windows-2025\n/);
  });

  it('builds the Python bundle, then the app, then an unsigned NSIS installer that is never published', async () => {
    const workflow = await read(WORKFLOW);
    assert.match(workflow, /CSC_IDENTITY_AUTO_DISCOVERY: 'false'/);
    const order = [
      'npm ci',
      'npm run bundle:python',
      'npm run build',
      'npx electron-builder --win nsis --x64 --publish never',
      'verify-fuses.mjs',
      'build_python_bundle.py --verify release/win-unpacked/resources/python',
      "-ne 'NotSigned'",
      'node scripts/write-build-info.mjs',
      './scripts/windows-installer-smoke.ps1',
    ];
    let last = -1;
    for (const step of order) {
      const at = workflow.indexOf(step);
      assert.ok(at > last, `${step} must appear, after the previous step`);
      last = at;
    }
    // No signing, certificate, release or update publishing anywhere.
    assert.doesNotMatch(workflow, /CSC_LINK|CSC_KEY_PASSWORD|WIN_CSC|certificate[A-Z]|signtool|azureSign/i);
    assert.doesNotMatch(workflow, /--publish (always|onTag|onTagOrDraft)|gh release|action-gh-release|releases\/|electron-updater/);
  });

  it('uploads the installer, SHA256SUMS and build info as a 14-day -win-x64-unsigned artifact', async () => {
    const workflow = await read(WORKFLOW);
    assert.match(workflow, /"name=adversarial-wiki-\$version-\$short-win-x64-unsigned"/);
    const upload = workflow.slice(workflow.indexOf('- name: Upload installer artifact'), workflow.indexOf('- name: Record artifact'));
    assert.match(upload, /name: \$\{\{ steps\.artifact\.outputs\.name \}\}/);
    for (const file of ['desktop/release/*-setup.exe', 'desktop/release/SHA256SUMS', 'desktop/release/build-info.json']) {
      assert.ok(upload.includes(file), file);
    }
    assert.match(upload, /if-no-files-found: error/);
    assert.match(upload, /retention-days: 14/);
    assert.ok(workflow.includes('steps.upload.outputs.artifact-digest'));
  });

  it('captures the split-screen screenshot after the smoke test and uploads it as its own artifact', async () => {
    const workflow = await read(WORKFLOW);
    const smoke = workflow.indexOf('./scripts/windows-installer-smoke.ps1');
    const install = workflow.indexOf('npx --no install-electron');
    const capture = workflow.indexOf('node scripts/capture-screenshot.mjs --out=screenshot/adversarial-wiki-split-screen.png');
    assert.ok(smoke > 0 && install > smoke && capture > install, 'Electron install and capture follow the smoke test');
    assert.match(workflow, /"screenshot=split-screen-screenshot-\$short"/);
    const upload = workflow.slice(workflow.indexOf('- name: Upload screenshot artifact'), workflow.indexOf('- name: Record artifact'));
    assert.match(upload, /name: \$\{\{ steps\.artifact\.outputs\.screenshot \}\}/);
    assert.match(upload, /path: desktop\/screenshot\/adversarial-wiki-split-screen\.png/);
    assert.match(upload, /if-no-files-found: error/);
  });

  it('turns the CI test switches on only inside the smoke test, never for the whole job', async () => {
    const workflow = await read(WORKFLOW);
    assert.doesNotMatch(workflow, /ADVERSARIAL_WIKI_CI_TEST_HOOKS/);
    const phase = await read('../scripts/windows-installer-smoke-phase.ps1');
    assert.equal(phase.match(/\$env:ADVERSARIAL_WIKI_CI_TEST_HOOKS = '1'/g)?.length, 1);
    assert.match(phase, /Remove-Item Env:ADVERSARIAL_WIKI_CI_TEST_HOOKS/);
  });
});

describe('installer smoke scripts', () => {
  it('run every phase as a temporary standard user and reject administrator or elevated tokens', async () => {
    const outer = await read('../scripts/windows-installer-smoke.ps1');
    assert.match(outer, /Add-LocalGroupMember -Group 'Users'/);
    assert.doesNotMatch(outer, /Add-LocalGroupMember -Group 'Administrators'/);
    assert.match(outer, /-Credential \$Credential -LoadUserProfile/);
    assert.match(outer, /ran with administrator rights/);
    assert.match(outer, /integrityLevel -ne 'medium'/);
    assert.match(outer, /Remove-LocalUser/);
    // New-LocalUser rejects a description longer than 48 characters.
    const description = outer.match(/-Description '([^']*)'/)?.[1];
    assert.ok(description !== undefined && description.length <= 48, description);
    for (const phase of ['install', 'launch', 'helper', 'uninstall']) {
      assert.match(outer, new RegExp(`Invoke-Phase '${phase}'`), phase);
    }
  });

  it('install silently per user, check the helper handshake in fake mode and verify cleanup after uninstall', async () => {
    const phase = await read('../scripts/windows-installer-smoke-phase.ps1');
    assert.match(phase, /-ArgumentList '\/S'/);
    assert.match(phase, /-ArgumentList '\/currentuser', '\/S'/);
    assert.match(phase, /--self-check-output=/);
    assert.match(phase, /--helper-smoke-output=/);
    assert.match(phase, /A Python is still on PATH/);
    for (const check of ['perUserLocation', 'manifestAsInvoker', 'handshake', 'usedBundle', 'uninstallEntryGone', 'shortcutGone', 'installFilesRemaining', 'processesLeft']) {
      assert.ok(phase.includes(check), check);
    }
    // No model call: the smoke test never sets a real key.
    assert.doesNotMatch(phase, /OPENROUTER_API_KEY|ANTHROPIC_API_KEY|sk-or-|sk-ant-/);
  });
});
