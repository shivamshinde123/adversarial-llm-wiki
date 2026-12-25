/**
 * Smoke test of the bundled Python helper, run by CI against the packaged app
 * with `--helper-smoke-output=<file>` (see `test-hooks.ts`). The helper runs
 * in fake mode, so compile and debate go end to end with no model call, no
 * web search and no cost. It records handshake (cold-start) time, a full
 * auto compile, a wiki page read, a debate, lint, a cooperative cancel, a
 * crash and restart, and that stopping leaves no helper process behind.
 *
 * Electron-free: `main.ts` passes in a factory that builds the helper.
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { HelperError, type HelperProcess } from './helper-process.ts';

/** A well-formed placeholder: fake mode accepts any key and never sends it anywhere. */
export const SMOKE_PLACEHOLDER_KEY = 'fake-mode-placeholder-key-0000';

export interface SmokeStep {
  readonly name: string;
  readonly pass: boolean;
  readonly ms: number;
  readonly detail: string;
}

export interface SmokeReport {
  readonly pass: boolean;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly packaged: boolean;
  readonly python: string;
  readonly args: readonly string[];
  readonly hello: unknown;
  /** Spawn to `hello` response of the first start, in milliseconds. */
  readonly coldStartMs: number | null;
  /** Spawn to `hello` response after the forced crash. */
  readonly restartMs: number | null;
  /** Spawn to `hello` response of a helper launched as a normal app launch does (no fake mode). */
  readonly defaultStartMs: number | null;
  readonly bundle: unknown;
  readonly steps: readonly SmokeStep[];
  readonly logTail: readonly string[];
}

export interface SmokeContext {
  /** Builds the fake-mode helper; `configure` must be passed through to it. */
  readonly createHelper: (configure: () => Record<string, unknown>) => HelperProcess;
  /** Builds a helper exactly as a normal launch does (no fake mode), to time its handshake. */
  readonly createDefaultHelper?: () => HelperProcess;
  /** A fresh, empty folder; the topics go in `<workDir>/topics`. */
  readonly workDir: string;
  readonly packaged: boolean;
  /** Longest wait for the helper to come back after the forced crash. */
  readonly restartTimeoutMs?: number;
  /** Longest any one step may take before it is recorded as failed. */
  readonly stepTimeoutMs?: number;
}

function isAlive(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return true;
}

const record = (value: unknown): Record<string, any> =>
  typeof value === 'object' && value !== null ? (value as Record<string, any>) : {};

async function readBundleSummary(command: string): Promise<unknown> {
  try {
    const manifest = JSON.parse(await readFile(path.join(path.dirname(command), 'bundle-manifest.json'), 'utf8'));
    return {
      python: manifest.python,
      distributions: Object.keys(manifest.packages ?? {}).length,
      files: manifest.files,
      bytes: manifest.bytes,
      bytecode: manifest.bytecode,
    };
  } catch {
    return null;
  }
}

export async function runHelperSmoke(ctx: SmokeContext): Promise<SmokeReport> {
  const topicsDir = path.join(ctx.workDir, 'topics');
  const steps: SmokeStep[] = [];
  const pids: number[] = [];
  let hello: unknown = null;
  let coldStartMs: number | null = null;
  let restartMs: number | null = null;
  let defaultStartMs: number | null = null;

  const helper = ctx.createHelper(() => ({ api_key: SMOKE_PLACEHOLDER_KEY, topics_dir: topicsDir }));
  const launch = helper.launch;

  const stepTimeoutMs = ctx.stepTimeoutMs ?? 180_000;
  const step = async (name: string, run: () => Promise<{ pass: boolean; detail: unknown }>): Promise<void> => {
    const begin = Date.now();
    let timer: NodeJS.Timeout | undefined;
    try {
      const { pass, detail } = await Promise.race([
        run(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`step timed out after ${stepTimeoutMs} ms`)), stepTimeoutMs);
        }),
      ]);
      steps.push({ name, pass, ms: Date.now() - begin, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
    } catch (error) {
      const detail = error instanceof HelperError ? `${error.code}: ${error.message}` : String(error);
      steps.push({ name, pass: false, ms: Date.now() - begin, detail });
    } finally {
      clearTimeout(timer);
    }
  };

  if (ctx.createDefaultHelper) {
    const plain = ctx.createDefaultHelper();
    await step('default launch is not in fake mode', async () => {
      try {
        plain.start();
        const result = await plain.ready();
        defaultStartMs = plain.lastStartupMs;
        const pid = plain.pid;
        await plain.stop();
        return { pass: result.protocol === 1 && !result.fake && !isAlive(pid), detail: { ...result, defaultStartMs } };
      } finally {
        await plain.stop();
      }
    });
  }

  try {
    await step('handshake in fake mode', async () => {
      helper.start();
      const result = await helper.ready();
      hello = result;
      coldStartMs = helper.lastStartupMs;
      if (helper.pid !== undefined) pids.push(helper.pid);
      return { pass: result.protocol === 1 && result.fake, detail: { ...result, coldStartMs } };
    });

    await step('API key not in argv or environment', async () => {
      const text = JSON.stringify(launch);
      return { pass: !text.includes(SMOKE_PLACEHOLDER_KEY) && !/OPENROUTER|ANTHROPIC|API_KEY/i.test(text), detail: { args: launch.args } };
    });

    await step('configure applied through stdin', async () => {
      const listed = record(await helper.request('topics.list'));
      return { pass: listed['topics_dir'] === topicsDir, detail: { topics_dir: listed['topics_dir'] } };
    });

    await step('auto compile end to end', async () => {
      await helper.request('topics.create', { topic: 'smoke', mode: 'auto' });
      const events: string[] = [];
      const job = await helper.startJob('compile.start', { topic: 'smoke', mode: 'auto' }, (event) => events.push(event));
      const result = record(await job.result);
      const sides = record(result['sides']);
      const info = record(await helper.request('topics.get', { topic: 'smoke' }));
      const pages = record(record(info['sides'])['pro'])['pages'] as unknown;
      return {
        pass: sides['pro'] === 'compiled' && sides['con'] === 'compiled' && Array.isArray(pages) && pages.includes('index.md'),
        detail: { sides, events: events.length, proPages: pages },
      };
    });

    await step('wiki page read', async () => {
      const page = record(await helper.request('wiki.read', { topic: 'smoke', side: 'pro', page: 'index.md' }));
      const listed = record(await helper.request('topics.list'));
      const smoke = (listed['topics'] as Array<Record<string, unknown>> | undefined)?.find((t) => t['name'] === 'smoke');
      const refused = await helper.request('wiki.read', { topic: 'smoke', side: 'pro', page: '../../smoke.md' }).then(
        () => 'answered',
        (error: unknown) => (error instanceof HelperError ? error.code : String(error)),
      );
      const content = typeof page['content'] === 'string' ? page['content'] : '';
      return {
        pass: content.includes('[[') && typeof smoke?.['last_compiled'] === 'string' && refused === 'invalid_params',
        detail: { bytes: content.length, lastCompiled: smoke?.['last_compiled'] ?? null, refused },
      };
    });

    await step('debate', async () => {
      const job = await helper.startJob('debate.start', { topic: 'smoke', question: 'Is the smoke test worth it?' });
      const debate = record(record(await job.result)['debate']);
      return {
        pass: typeof debate['pro_argument'] === 'string' && typeof debate['assumptions'] === 'string' && typeof debate['debate_id'] === 'string',
        detail: { debate_id: debate['debate_id'], status: debate['status'] },
      };
    });

    await step('lint', async () => {
      const lint = record(await helper.request('lint.run', { topic: 'smoke' }));
      return { pass: typeof lint['passed'] === 'boolean', detail: { passed: lint['passed'] } };
    });

    await step('cooperative cancel', async () => {
      let resolveEvent!: () => void;
      const firstEvent = new Promise<void>((resolve) => (resolveEvent = resolve));
      const job = await helper.startJob('compile.start', { topic: 'cancel-smoke', mode: 'auto' }, () => resolveEvent());
      const outcome = job.result.then(
        () => 'finished',
        (error: unknown) => (error instanceof HelperError ? error.code : String(error)),
      );
      // Cancel once the job is under way; a job that ended first fails the step.
      const raced = await Promise.race([firstEvent.then(() => 'running'), outcome]);
      if (raced !== 'running') return { pass: false, detail: { endedBeforeCancel: raced } };
      const begin = Date.now();
      const cancel = await helper.cancel(job.id);
      const code = await outcome;
      return { pass: cancel === 'stopped' && code === 'cancelled', detail: { cancel, code, ms: Date.now() - begin } };
    });

    await step('restart after a crash', async () => {
      const crashed = helper.pid;
      if (crashed === undefined) return { pass: false, detail: 'no helper running' };
      process.kill(crashed); // the OS ends it; HelperProcess sees an unexpected exit
      const back = await waitFor(
        () => helper.state === 'ready' && helper.pid !== undefined && helper.pid !== crashed,
        ctx.restartTimeoutMs ?? 120_000,
      );
      if (!back) return { pass: false, detail: { state: helper.state } };
      restartMs = helper.lastStartupMs;
      if (helper.pid !== undefined) pids.push(helper.pid);
      const listed = record(await helper.request('topics.list'));
      const names = (listed['topics'] as Array<Record<string, unknown>> | undefined)?.map((t) => t['name']) ?? [];
      return {
        pass: !isAlive(crashed) && helper.restarts >= 1 && names.includes('smoke'),
        detail: { restarts: helper.restarts, restartMs, topics: names },
      };
    });
  } finally {
    await step('stop leaves no helper process', async () => {
      await helper.stop();
      const alive = pids.filter((pid) => isAlive(pid));
      return { pass: helper.state === 'stopped' && alive.length === 0, detail: { pids, alive } };
    });
  }

  await step('API key redacted from the helper log', async () => {
    const leaked = helper.recentLog().some((line) => line.includes(SMOKE_PLACEHOLDER_KEY));
    return { pass: !leaked, detail: { lines: helper.recentLog().length } };
  });

  return {
    pass: steps.length > 0 && steps.every((s) => s.pass),
    platform: process.platform,
    arch: process.arch,
    packaged: ctx.packaged,
    python: launch.command,
    args: launch.args,
    hello,
    coldStartMs,
    restartMs,
    defaultStartMs,
    bundle: await readBundleSummary(launch.command),
    steps,
    logTail: helper.recentLog().slice(-40).map((line) => line.split(SMOKE_PLACEHOLDER_KEY).join('[redacted]')),
  };
}

/** Writes the report (never over an existing file) and returns whether the smoke test passed. */
export async function writeHelperSmokeReport(file: string, report: SmokeReport): Promise<boolean> {
  await writeFile(file, `${JSON.stringify(report, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  return report.pass;
}
