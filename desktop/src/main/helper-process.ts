/**
 * Lifecycle of the bundled Python helper (`python.exe -I -m adversarial_wiki.server`).
 *
 * The main process is the helper's only client. This module spawns it with
 * `shell: false`, checks the `hello` handshake, matches NDJSON responses and
 * job events to requests, restarts the helper with exponential backoff when it
 * crashes, kills a job's helper when a cancel is not honoured in time, and
 * stops the helper when the app quits. It imports nothing from Electron, so
 * the tests drive it with a stub helper under plain Node.
 *
 * Secrets: the API key never goes into argv or the environment. Callers send
 * it in a `configure` request on stdin (see `configure` below), which the
 * helper keeps in memory only. `helperEnvironment` builds the child's
 * environment from an allowlist, so a key in the app's own environment is
 * never inherited.
 */
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';

/** The helper protocol version this app speaks (`docs/sidecar-protocol.md`). */
export const HELPER_PROTOCOL_VERSION = 1;

export type HelperState = 'idle' | 'starting' | 'ready' | 'backoff' | 'failed' | 'stopping' | 'stopped';

export interface HelloResult {
  readonly protocol: number;
  readonly version: string;
  readonly fake: boolean;
}

export interface HelperLaunch {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd?: string;
}

export interface BackoffOptions {
  /** Delay before the first restart after a crash. */
  readonly initialMs: number;
  readonly factor: number;
  readonly maxMs: number;
  /** Consecutive failed starts or crashes after which the helper is marked failed. */
  readonly maxRestarts: number;
  /** A helper that stayed up this long resets the failure count when it exits. */
  readonly stableAfterMs: number;
}

export const DEFAULT_BACKOFF: BackoffOptions = {
  initialMs: 500,
  factor: 2,
  maxMs: 30_000,
  maxRestarts: 6,
  stableAfterMs: 60_000,
};

/** Returns the delay before restart number `failures` (1-based). */
export function backoffDelay(failures: number, backoff: BackoffOptions): number {
  const exponent = Math.max(0, failures - 1);
  return Math.min(backoff.maxMs, Math.round(backoff.initialMs * backoff.factor ** exponent));
}

export type SpawnFunction = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export interface HelperOptions {
  readonly launch: HelperLaunch;
  readonly spawn?: SpawnFunction;
  /** Time allowed from spawn to the `hello` response. Windows cold starts under AV scanning can be slow. */
  readonly handshakeTimeoutMs?: number;
  /** How long a cancelled job may take to stop before the helper is killed and restarted. */
  readonly cancelGraceMs?: number;
  /** How long the helper may take to exit after stdin closes, before it is killed. */
  readonly stopGraceMs?: number;
  readonly backoff?: Partial<BackoffOptions>;
  /**
   * Parameters for a `configure` request sent after every handshake, before
   * the helper counts as ready, so settings survive a restart. Null sends none.
   */
  readonly configure?: () => Record<string, unknown> | null | Promise<Record<string, unknown> | null>;
  /** One line of the helper's stderr log. Never parse it. */
  readonly onLog?: (line: string) => void;
  readonly onStateChange?: (state: HelperState, detail: string) => void;
  /** Longest stdout line accepted before the helper is treated as broken. */
  readonly maxLineBytes?: number;
}

export type HelperEventHandler = (event: string, data: Record<string, unknown>) => void;

/** A protocol error from the helper, or a local lifecycle error. */
export class HelperError extends Error {
  readonly code: string;
  readonly data: Readonly<Record<string, unknown>>;

  constructor(code: string, message: string, data: Record<string, unknown> = {}) {
    super(message);
    this.name = 'HelperError';
    this.code = code;
    this.data = data;
  }
}

/** Outcome of `cancel`: the job ended by itself, or its helper had to be killed. */
export type CancelOutcome = 'stopped' | 'killed' | 'not_running';

interface Pending {
  readonly id: string;
  readonly method: string;
  readonly job: boolean;
  readonly onEvent: HelperEventHandler | undefined;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: HelperError) => void;
  readonly settled: Promise<void>;
  markSettled: () => void;
}

interface Instance {
  readonly generation: number;
  readonly child: ChildProcess;
  readonly spawnedAt: number;
  readyAt: number | null;
  readonly pending: Map<string, Pending>;
  stdoutChunks: Buffer[];
  stdoutBytes: number;
  stderrText: string;
  /** Why we killed it, if we did. */
  killReason: string | null;
  /** Error given to the cancelled job when the helper is killed for it. */
  cancelKilledJob: string | null;
  closed: boolean;
  readonly closedPromise: Promise<void>;
  markClosed: () => void;
}

const RECENT_LOG_LINES = 200;
const MAX_LOG_LINE = 8 * 1024;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Checks a `hello` result; throws unless it is protocol version 1. */
export function parseHello(result: unknown): HelloResult {
  if (!isRecord(result) || result['protocol'] !== HELPER_PROTOCOL_VERSION || typeof result['version'] !== 'string') {
    throw new HelperError('incompatible_helper', 'The Python helper speaks a different protocol version.', {
      protocol: isRecord(result) ? (result['protocol'] ?? null) : null,
    });
  }
  return { protocol: HELPER_PROTOCOL_VERSION, version: result['version'], fake: result['fake'] === true };
}

export class HelperProcess {
  readonly #launch: HelperLaunch;
  readonly #spawn: SpawnFunction;
  readonly #handshakeTimeoutMs: number;
  readonly #cancelGraceMs: number;
  readonly #stopGraceMs: number;
  readonly #backoff: BackoffOptions;
  readonly #options: HelperOptions;
  readonly #maxLineBytes: number;

  #state: HelperState = 'idle';
  #instance: Instance | null = null;
  #generation = 0;
  #failures = 0;
  #restarts = 0;
  #nextId = 0;
  #backoffTimer: NodeJS.Timeout | null = null;
  #hello: HelloResult | null = null;
  #lastStartupMs: number | null = null;
  #readyWaiters: Array<{ resolve: (hello: HelloResult) => void; reject: (error: HelperError) => void }> = [];
  #recentLog: string[] = [];
  #failure: HelperError | null = null;

  constructor(options: HelperOptions) {
    this.#options = options;
    this.#launch = options.launch;
    this.#spawn = options.spawn ?? ((command, args, spawnOptions) => nodeSpawn(command, [...args], spawnOptions));
    this.#handshakeTimeoutMs = options.handshakeTimeoutMs ?? 60_000;
    this.#cancelGraceMs = options.cancelGraceMs ?? 5_000;
    this.#stopGraceMs = options.stopGraceMs ?? 5_000;
    this.#backoff = { ...DEFAULT_BACKOFF, ...options.backoff };
    this.#maxLineBytes = options.maxLineBytes ?? 64 * 1024 * 1024;
  }

  get state(): HelperState {
    return this.#state;
  }

  /** How the helper is started: command, arguments and environment (no secrets). */
  get launch(): HelperLaunch {
    return this.#launch;
  }

  /** PID of the running helper, if any. */
  get pid(): number | undefined {
    const instance = this.#instance;
    return instance && !instance.closed ? instance.child.pid : undefined;
  }

  /** Restarts after a crash, a failed start or a cancel timeout. */
  get restarts(): number {
    return this.#restarts;
  }

  get hello(): HelloResult | null {
    return this.#hello;
  }

  /** Milliseconds from spawn to the `hello` response of the latest start. */
  get lastStartupMs(): number | null {
    return this.#lastStartupMs;
  }

  /** The last lines the helper wrote to stderr, for diagnostics. */
  recentLog(): readonly string[] {
    return [...this.#recentLog];
  }

  /** Spawns the helper unless it is already running or starting. */
  start(): void {
    if (this.#state === 'stopping') throw new HelperError('helper_stopped', 'The helper is shutting down.');
    if (this.#state === 'starting' || this.#state === 'ready' || this.#state === 'backoff') return;
    this.#failures = 0;
    this.#failure = null;
    this.#spawnInstance();
  }

  /** Resolves with the handshake once the helper is ready; rejects if it failed or stopped. */
  ready(): Promise<HelloResult> {
    if (this.#state === 'ready' && this.#hello) return Promise.resolve(this.#hello);
    if (this.#state === 'failed') return Promise.reject(this.#failure ?? this.#unavailable());
    if (this.#state === 'stopped' || this.#state === 'stopping' || this.#state === 'idle') {
      return Promise.reject(new HelperError('helper_stopped', 'The helper is not running.'));
    }
    return new Promise((resolve, reject) => this.#readyWaiters.push({ resolve, reject }));
  }

  /** Sends a request once the helper is ready and resolves with its result. */
  async request(method: string, params?: Record<string, unknown>, onEvent?: HelperEventHandler): Promise<unknown> {
    await this.ready();
    const instance = this.#instance;
    if (!instance || instance.closed) throw this.#unavailable();
    return this.#send(instance, method, params, { job: onEvent !== undefined, onEvent });
  }

  /**
   * Starts a job (`compile.start`, `debate.start`, `debate.answer`). Its
   * events go to `onEvent`; `result` settles when the job ends.
   */
  async startJob(
    method: string,
    params: Record<string, unknown>,
    onEvent: HelperEventHandler = () => {},
  ): Promise<{ id: string; result: Promise<unknown> }> {
    await this.ready();
    const instance = this.#instance;
    if (!instance || instance.closed) throw this.#unavailable();
    const id = this.#newId();
    const result = this.#send(instance, method, params, { job: true, onEvent, id });
    return { id, result };
  }

  /**
   * Asks the helper to cancel a job. If the job has not ended after the
   * grace period (about 5 s), the helper is killed and restarted at once,
   * and the job's promise rejects with `cancelled`.
   */
  async cancel(jobId: string): Promise<CancelOutcome> {
    const instance = this.#instance;
    const pending = instance?.pending.get(jobId);
    if (!instance || instance.closed || !pending || !pending.job) return 'not_running';
    this.#send(instance, 'job.cancel', { job: jobId }, { job: false, onEvent: undefined }).catch(() => {
      // job_not_found: it finished meanwhile. Settling is handled below.
    });
    let timer: NodeJS.Timeout | undefined;
    const timedOut = await Promise.race([
      pending.settled.then(() => false),
      new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(true), this.#cancelGraceMs))),
    ]);
    clearTimeout(timer);
    if (!timedOut) return 'stopped';
    if (instance !== this.#instance || instance.closed) return 'stopped';
    instance.cancelKilledJob = jobId;
    this.#log(`lifecycle: job ${jobId} did not stop within ${this.#cancelGraceMs} ms; restarting the helper`);
    await this.#killInstance(instance, 'cancel_timeout');
    return 'killed';
  }

  /** Closes the helper's stdin, waits for it to exit, and kills it if it does not. */
  async stop(): Promise<void> {
    if (this.#state === 'stopped' || this.#state === 'idle') {
      this.#setState('stopped', 'stop requested');
      return;
    }
    this.#clearBackoff();
    this.#setState('stopping', 'stop requested');
    this.#rejectReadyWaiters(new HelperError('helper_stopped', 'The helper was stopped.'));
    const instance = this.#instance;
    if (instance && !instance.closed) {
      instance.killReason ??= 'stop';
      instance.child.stdin?.end();
      if (!(await this.#waitClosed(instance, this.#stopGraceMs))) {
        this.#log('lifecycle: did not exit after stdin closed; killing it');
        await this.#killInstance(instance, 'stop');
      }
    }
    this.#setState('stopped', 'stopped');
  }

  /** Kills the helper synchronously; for `process.on('exit')`, when nothing can be awaited. */
  killNow(): void {
    this.#clearBackoff();
    const instance = this.#instance;
    if (instance && !instance.closed) {
      instance.killReason ??= 'exit';
      instance.child.kill();
    }
  }

  // -- internals --------------------------------------------------------------

  #newId(): string {
    this.#nextId += 1;
    return `m${this.#nextId}`;
  }

  #unavailable(): HelperError {
    return new HelperError('helper_unavailable', 'The Python helper is not available.');
  }

  #setState(state: HelperState, detail: string): void {
    if (this.#state === state) return;
    this.#state = state;
    this.#options.onStateChange?.(state, detail);
  }

  #log(line: string): void {
    const trimmed = line.length > MAX_LOG_LINE ? `${line.slice(0, MAX_LOG_LINE)}…` : line;
    this.#recentLog.push(trimmed);
    if (this.#recentLog.length > RECENT_LOG_LINES) this.#recentLog.shift();
    this.#options.onLog?.(trimmed);
  }

  #clearBackoff(): void {
    if (this.#backoffTimer !== null) clearTimeout(this.#backoffTimer);
    this.#backoffTimer = null;
  }

  #rejectReadyWaiters(error: HelperError): void {
    const waiters = this.#readyWaiters;
    this.#readyWaiters = [];
    for (const waiter of waiters) waiter.reject(error);
  }

  #spawnInstance(): void {
    this.#generation += 1;
    this.#setState('starting', `starting helper (attempt ${this.#failures + 1})`);
    let child: ChildProcess;
    try {
      child = this.#spawn(this.#launch.command, this.#launch.args, {
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...this.#launch.env },
        ...(this.#launch.cwd !== undefined ? { cwd: this.#launch.cwd } : {}),
      });
    } catch (error) {
      this.#fail(new HelperError('helper_unavailable', `The Python helper could not be started: ${String(error)}`));
      return;
    }
    const closed = deferred();
    const instance: Instance = {
      generation: this.#generation,
      child,
      spawnedAt: Date.now(),
      readyAt: null,
      pending: new Map(),
      stdoutChunks: [],
      stdoutBytes: 0,
      stderrText: '',
      killReason: null,
      cancelKilledJob: null,
      closed: false,
      closedPromise: closed.promise,
      markClosed: closed.resolve,
    };
    this.#instance = instance;

    let spawnError: NodeJS.ErrnoException | null = null;
    child.on('error', (error: NodeJS.ErrnoException) => {
      // Spawn failures (ENOENT, EACCES) arrive here; later errors are followed by 'close'.
      spawnError ??= error;
      if (child.pid === undefined) this.#onClosed(instance, null, null, error);
    });
    child.stdin?.on('error', () => {
      // EPIPE after the helper exits; 'close' handles the exit.
    });
    child.stdout?.on('data', (chunk: Buffer) => this.#onStdout(instance, chunk));
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (text: string) => this.#onStderr(instance, text));
    child.on('close', (code: number | null, signal: NodeJS.Signals | null) =>
      this.#onClosed(instance, code, signal, spawnError),
    );

    void this.#handshake(instance);
  }

  async #handshake(instance: Instance): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new HelperError('handshake_timeout', `No hello from the helper within ${this.#handshakeTimeoutMs} ms.`)),
        this.#handshakeTimeoutMs,
      );
    });
    try {
      const result = await Promise.race([
        this.#send(instance, 'hello', {}, { job: false, onEvent: undefined }),
        timeout,
      ]);
      const hello = parseHello(result);
      const startupMs = Date.now() - instance.spawnedAt;
      const params = await this.#options.configure?.();
      if (params) {
        try {
          await Promise.race([this.#send(instance, 'configure', params, { job: false, onEvent: undefined }), timeout]);
        } catch (error) {
          if (error instanceof HelperError && error.code === 'invalid_params') {
            // A bad setting is the caller's problem, not the helper's; keep it running.
            this.#log(`lifecycle: configure rejected: ${error.message}`);
          } else {
            throw error;
          }
        }
      }
      clearTimeout(timer);
      if (instance !== this.#instance || instance.closed || this.#state === 'stopping') return;
      instance.readyAt = Date.now();
      this.#hello = hello;
      this.#lastStartupMs = startupMs;
      this.#setState('ready', `helper ready (pid ${instance.child.pid}, ${startupMs} ms)`);
      const waiters = this.#readyWaiters;
      this.#readyWaiters = [];
      for (const waiter of waiters) waiter.resolve(hello);
    } catch (error) {
      clearTimeout(timer);
      if (instance !== this.#instance || instance.closed) return;
      const failure = error instanceof HelperError ? error : new HelperError('helper_unavailable', String(error));
      this.#log(`lifecycle: start failed: ${failure.message}`);
      if (failure.code === 'incompatible_helper') {
        // Restarting cannot fix a version mismatch.
        this.#failure = failure;
        instance.killReason = 'incompatible';
      }
      await this.#killInstance(instance, instance.killReason ?? 'handshake_failed');
    }
  }

  #send(
    instance: Instance,
    method: string,
    params: Record<string, unknown> | undefined,
    options: { job: boolean; onEvent: HelperEventHandler | undefined; id?: string },
  ): Promise<unknown> {
    const id = options.id ?? this.#newId();
    return new Promise<unknown>((resolve, reject) => {
      if (instance.closed || !instance.child.stdin || instance.child.stdin.destroyed) {
        reject(this.#unavailable());
        return;
      }
      const settled = deferred();
      instance.pending.set(id, {
        id,
        method,
        job: options.job,
        onEvent: options.onEvent,
        resolve,
        reject,
        settled: settled.promise,
        markSettled: settled.resolve,
      });
      const message = params === undefined ? { id, method } : { id, method, params };
      instance.child.stdin.write(`${JSON.stringify(message)}\n`);
    });
  }

  #onStdout(instance: Instance, chunk: Buffer): void {
    let start = 0;
    for (let index = chunk.indexOf(0x0a); index !== -1; index = chunk.indexOf(0x0a, start)) {
      instance.stdoutChunks.push(chunk.subarray(start, index));
      const line = Buffer.concat(instance.stdoutChunks).toString('utf8');
      instance.stdoutChunks = [];
      instance.stdoutBytes = 0;
      start = index + 1;
      this.#onLine(instance, line);
    }
    if (start < chunk.length) {
      const rest = chunk.subarray(start);
      instance.stdoutChunks.push(rest);
      instance.stdoutBytes += rest.length;
      if (instance.stdoutBytes > this.#maxLineBytes) {
        instance.stdoutChunks = [];
        instance.stdoutBytes = 0;
        this.#log('lifecycle: protocol line too long; restarting the helper');
        void this.#killInstance(instance, 'protocol_error');
      }
    }
  }

  #onLine(instance: Instance, line: string): void {
    if (line.trim() === '') return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.#log(`lifecycle: ignored a non-JSON stdout line (${line.length} chars)`);
      return;
    }
    if (!isRecord(message) || (typeof message['id'] !== 'string' && typeof message['id'] !== 'number')) {
      if (isRecord(message) && isRecord(message['error'])) {
        this.#log(`lifecycle: error without a request id: ${String(message['error']['code'])}`);
      }
      return;
    }
    const pending = instance.pending.get(String(message['id']));
    if (!pending) return;
    if (typeof message['event'] === 'string') {
      const data = isRecord(message['data']) ? message['data'] : {};
      try {
        pending.onEvent?.(message['event'], data);
      } catch (error) {
        this.#log(`lifecycle: event handler failed: ${String(error)}`);
      }
      return;
    }
    instance.pending.delete(pending.id);
    pending.markSettled();
    if ('result' in message) {
      pending.resolve(message['result']);
    } else if (isRecord(message['error'])) {
      const error = message['error'];
      pending.reject(
        new HelperError(
          typeof error['code'] === 'string' ? error['code'] : 'internal',
          typeof error['message'] === 'string' ? error['message'] : 'The helper reported an error.',
          isRecord(error['data']) ? error['data'] : {},
        ),
      );
    } else {
      pending.reject(new HelperError('internal', 'The helper sent a malformed response.'));
    }
  }

  #onStderr(instance: Instance, text: string): void {
    instance.stderrText += text;
    const lines = instance.stderrText.split(/\r?\n/);
    instance.stderrText = lines.pop() ?? '';
    if (instance.stderrText.length > MAX_LOG_LINE) {
      lines.push(instance.stderrText);
      instance.stderrText = '';
    }
    for (const line of lines) if (line !== '') this.#log(line);
  }

  async #waitClosed(instance: Instance, ms: number): Promise<boolean> {
    if (instance.closed) return true;
    let timer: NodeJS.Timeout | undefined;
    const closed = await Promise.race([
      instance.closedPromise.then(() => true),
      new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), ms))),
    ]);
    clearTimeout(timer);
    return closed;
  }

  /** Kills an instance and waits for it to close (SIGKILL after 2 s if it lingers). */
  async #killInstance(instance: Instance, reason: string): Promise<void> {
    if (instance.closed) return;
    instance.killReason ??= reason;
    instance.child.kill();
    if (!(await this.#waitClosed(instance, 2_000))) {
      instance.child.kill('SIGKILL');
      await this.#waitClosed(instance, 2_000);
    }
  }

  #onClosed(
    instance: Instance,
    code: number | null,
    signal: NodeJS.Signals | null,
    spawnError: NodeJS.ErrnoException | null,
  ): void {
    if (instance.closed) return;
    instance.closed = true;
    if (instance.stderrText !== '') this.#log(instance.stderrText);
    instance.stderrText = '';
    instance.markClosed();

    const reason = instance.killReason;
    const stopping = this.#state === 'stopping' || reason === 'stop' || reason === 'exit';
    for (const pending of instance.pending.values()) {
      pending.markSettled();
      if (pending.id === instance.cancelKilledJob) {
        pending.reject(new HelperError('cancelled', 'The job did not stop in time, so the helper was restarted.'));
      } else if (stopping) {
        pending.reject(new HelperError('helper_stopped', 'The helper was stopped.'));
      } else {
        pending.reject(new HelperError('helper_exited', 'The Python helper stopped unexpectedly and is restarting.'));
      }
    }
    instance.pending.clear();
    if (instance !== this.#instance) return;

    const detail = spawnError
      ? `could not start: ${spawnError.code ?? spawnError.message}`
      : `exited (code ${code}, signal ${signal}${reason ? `, ${reason}` : ''})`;
    this.#log(`lifecycle: pid ${instance.child.pid ?? '-'} ${detail}`);
    if (stopping) return;

    if (spawnError && (spawnError.code === 'ENOENT' || spawnError.code === 'EACCES')) {
      // The runtime is missing or not executable; retrying will not help.
      this.#fail(new HelperError('helper_unavailable', `The Python helper could not be started (${spawnError.code}).`));
      return;
    }
    if (reason === 'incompatible') {
      this.#fail(this.#failure ?? this.#unavailable());
      return;
    }
    if (reason === 'cancel_timeout') {
      // Deliberate restart: no backoff and no failure counted.
      this.#restarts += 1;
      this.#spawnInstance();
      return;
    }
    if (instance.readyAt !== null && Date.now() - instance.readyAt >= this.#backoff.stableAfterMs) this.#failures = 0;
    this.#failures += 1;
    if (this.#failures > this.#backoff.maxRestarts) {
      this.#fail(new HelperError('helper_unavailable', `The Python helper failed ${this.#failures} times in a row.`));
      return;
    }
    const wait = backoffDelay(this.#failures, this.#backoff);
    this.#setState('backoff', `restarting in ${wait} ms (failure ${this.#failures})`);
    this.#backoffTimer = setTimeout(() => {
      this.#backoffTimer = null;
      if (this.#state !== 'backoff') return;
      this.#restarts += 1;
      this.#spawnInstance();
    }, wait);
  }

  #fail(error: HelperError): void {
    this.#failure = error;
    this.#clearBackoff();
    this.#setState('failed', error.message);
    this.#rejectReadyWaiters(error);
  }
}

// -- launch description ---------------------------------------------------------

/** Environment variables passed to the helper on Windows (compared case-insensitively). */
const WINDOWS_ENV_ALLOWLIST = [
  'SYSTEMROOT',
  'WINDIR',
  'SYSTEMDRIVE',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'USERNAME',
  'COMPUTERNAME',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'OS',
  'PATHEXT',
  'COMSPEC',
];
const POSIX_ENV_ALLOWLIST = ['HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ'];
/** Proxy settings let web search and fetches work behind a corporate proxy. */
const PROXY_ENV = ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'ALL_PROXY'];

/**
 * Builds the helper's environment from an allowlist. Nothing secret or
 * Python-related is inherited: no `OPENROUTER_*` or other key variables, no `ADVERSARIAL_WIKI_*`
 * (settings travel in `configure`), no `PYTHON*`, and a fixed `PATH` that
 * holds only system folders, so no other Python can be picked up.
 */
export function helperEnvironment(
  parent: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): Record<string, string> {
  const windows = platform === 'win32';
  const allow = new Set([...(windows ? WINDOWS_ENV_ALLOWLIST : POSIX_ENV_ALLOWLIST), ...PROXY_ENV]);
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(parent)) {
    if (value === undefined || value.includes('\0')) continue;
    const upper = name.toUpperCase();
    if (!allow.has(upper)) continue;
    // Proxies keep their spelling (tools read either case); Windows names are case-insensitive anyway.
    env[name] = value;
  }
  if (windows) {
    const systemRoot = Object.entries(env).find(([name]) => name.toUpperCase() === 'SYSTEMROOT')?.[1] ?? 'C:\\Windows';
    env['PATH'] = `${systemRoot}\\System32;${systemRoot}`;
  } else {
    env['PATH'] = '/usr/bin:/bin';
  }
  return env;
}

export interface HelperCommandOptions {
  /** `app.isPackaged`. */
  readonly packaged: boolean;
  /** `process.resourcesPath` of the packaged app. */
  readonly resourcesPath: string;
  /** The desktop package folder in development (`app.getAppPath()`). */
  readonly appPath: string;
  readonly platform: NodeJS.Platform;
  /** `ADVERSARIAL_WIKI_DEV_PYTHON`; honoured only in unpackaged development builds. */
  readonly devPython?: string | undefined;
  readonly fake?: boolean;
  /** Seconds per simulated model call; fake mode only. */
  readonly fakeDelaySeconds?: number;
  readonly join: (...parts: string[]) => string;
  readonly isAbsolute: (value: string) => boolean;
}

/** The bundled runtime's executable inside a `python/` folder. */
export function bundledPythonExecutable(pythonDir: string, platform: NodeJS.Platform, join: (...parts: string[]) => string): string {
  return platform === 'win32' ? join(pythonDir, 'python.exe') : join(pythonDir, 'bin', 'python3');
}

/** Command and arguments that start the helper. The API key is never among them. */
export function helperCommand(options: HelperCommandOptions): { command: string; args: string[] } {
  let command: string;
  if (options.packaged) {
    command = bundledPythonExecutable(options.join(options.resourcesPath, 'python'), options.platform, options.join);
  } else if (options.devPython && options.isAbsolute(options.devPython)) {
    command = options.devPython;
  } else {
    command = bundledPythonExecutable(options.join(options.appPath, 'resources', 'python'), options.platform, options.join);
  }
  const args = ['-I', '-m', 'adversarial_wiki.server'];
  if (options.fake) {
    args.push('--fake');
    const delaySeconds = options.fakeDelaySeconds ?? 0;
    if (delaySeconds > 0 && delaySeconds <= 60) args.push('--fake-delay', String(delaySeconds));
  }
  return { command, args };
}
