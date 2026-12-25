// Records provenance for the unsigned Windows installer: commit, versions,
// runner and SHA-256 hashes. Writes <release>/build-info.json and
// <release>/SHA256SUMS and, on GitHub Actions, adds a summary to the job page.
//
// Usage: node scripts/write-build-info.mjs [--release <dir>]
// The release folder must hold exactly one `*-setup.exe`. The bundled Python
// version is read from <release>/win-unpacked/resources/python/bundle-manifest.json.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { appendFile, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const INSTALLER_SUFFIX = '-setup.exe';

export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(file)
      .on('error', reject)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')));
  });
}

async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

async function readJsonOrNull(file) {
  try {
    return await readJson(file);
  } catch {
    return null;
  }
}

async function installedVersion(root, name) {
  return (await readJsonOrNull(path.join(root, 'node_modules', name, 'package.json')))?.version ?? null;
}

/** Finds the one NSIS installer in `releaseDir`; anything else is an error. */
export async function findInstaller(releaseDir) {
  const installers = (await readdir(releaseDir, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith(INSTALLER_SUFFIX))
    .map((entry) => entry.name)
    .sort();
  if (installers.length !== 1) {
    throw new Error(`Expected exactly one *${INSTALLER_SUFFIX} in ${releaseDir}, found ${installers.length}: ${installers.join(', ')}`);
  }
  return installers[0];
}

/** `sha256sum` format: hash, two spaces, file name. */
export function formatSha256Sums(entries) {
  return entries.map(({ sha256, file }) => `${sha256}  ${file}\n`).join('');
}

export async function collectBuildInfo({ root = desktopRoot, releaseDir, env = process.env }) {
  const pkg = await readJson(path.join(root, 'package.json'));
  const installer = await findInstaller(releaseDir);
  const installerSha256 = await sha256File(path.join(releaseDir, installer));
  const repoRoot = path.resolve(root, '..');
  const bundle = await readJsonOrNull(path.join(releaseDir, 'win-unpacked', 'resources', 'python', 'bundle-manifest.json'));
  const hashIfPresent = async (file) => {
    try {
      return await sha256File(file);
    } catch {
      return null;
    }
  };
  return {
    name: pkg.name,
    productName: pkg.productName,
    version: pkg.version,
    license: pkg.license,
    installer,
    installerSha256,
    target: 'win-x64 nsis (per-user)',
    signed: false,
    autoUpdate: false,
    publishing: 'disabled',
    commit: env.BUILD_HEAD_SHA || env.GITHUB_SHA || null,
    workflowCommit: env.GITHUB_SHA ?? null,
    ref: env.GITHUB_REF ?? null,
    repository: env.GITHUB_REPOSITORY ?? null,
    workflow: env.GITHUB_WORKFLOW ?? null,
    runId: env.GITHUB_RUN_ID ?? null,
    runAttempt: env.GITHUB_RUN_ATTEMPT ?? null,
    runner: {
      os: env.RUNNER_OS ?? process.platform,
      arch: env.RUNNER_ARCH ?? process.arch,
      imageOs: env.ImageOS ?? null,
      imageVersion: env.ImageVersion ?? null,
    },
    versions: {
      app: pkg.version,
      node: process.versions.node,
      npm: env.BUILD_NPM_VERSION || null,
      uv: env.BUILD_UV_VERSION || null,
      electron: await installedVersion(root, 'electron'),
      electronBuilder: await installedVersion(root, 'electron-builder'),
      typescript: await installedVersion(root, 'typescript'),
      esbuild: await installedVersion(root, 'esbuild'),
      python: bundle?.python ?? null,
    },
    pythonBundle: bundle === null
      ? null
      : {
          distributions: Object.keys(bundle.packages ?? {}).length,
          files: bundle.files ?? null,
          bytes: bundle.bytes ?? null,
          bytecode: bundle.bytecode ?? null,
        },
    lockfiles: {
      packageLockSha256: await hashIfPresent(path.join(root, 'package-lock.json')),
      uvLockSha256: await hashIfPresent(path.join(repoRoot, 'uv.lock')),
    },
    builtAt: new Date().toISOString(),
  };
}

export function summaryMarkdown(info) {
  const rows = [
    ['Installer', `\`${info.installer}\``],
    ['SHA-256', `\`${info.installerSha256}\``],
    ['Version', info.version],
    ['Commit', `\`${info.commit}\``],
    ['Runner image', `${info.runner.imageOs ?? '?'} ${info.runner.imageVersion ?? ''}`.trim()],
    ['Node / npm / uv', `${info.versions.node} / ${info.versions.npm ?? '?'} / ${info.versions.uv ?? '?'}`],
    ['Electron / electron-builder', `${info.versions.electron} / ${info.versions.electronBuilder}`],
    ['Bundled Python', info.versions.python ?? 'not found'],
    ['Signed', 'No (unsigned; verify the SHA-256)'],
    ['Published', 'No (workflow artifact only)'],
  ];
  return ['## Windows installer', '', '| Field | Value |', '| --- | --- |', ...rows.map(([k, v]) => `| ${k} | ${v} |`), ''].join('\n');
}

export async function writeBuildInfo({ root = desktopRoot, releaseDir = path.join(root, 'release'), env = process.env } = {}) {
  const info = await collectBuildInfo({ root, releaseDir, env });
  await writeFile(path.join(releaseDir, 'build-info.json'), `${JSON.stringify(info, null, 2)}\n`);
  await writeFile(path.join(releaseDir, 'SHA256SUMS'), formatSha256Sums([{ sha256: info.installerSha256, file: info.installer }]));
  if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, `${summaryMarkdown(info)}\n`);
  return info;
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--release' && argv[i + 1]) options.releaseDir = path.resolve(argv[++i]);
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  return options;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const info = await writeBuildInfo(parseArgs(process.argv.slice(2)));
  console.log(JSON.stringify(info, null, 2));
}
