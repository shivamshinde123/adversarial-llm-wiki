// A stand-in for the Python helper that speaks the same NDJSON protocol on
// stdin/stdout. Tests start it with `process.execPath` and choose its
// behaviour with flags:
//
//   --protocol=N           protocol number returned by hello (default 1)
//   --no-hello             never answer hello
//   --exit-on-start=CODE   exit at once with CODE
//   --fail-starts=N --counter=FILE
//                          exit(1) on the first N starts, counted in FILE
//   --ignore-cancel        jobs ignore job.cancel
//   --ignore-stdin-close   keep running after stdin closes
//
// Methods: hello, configure, key.check, debug.info, debug.crash, job.slow, job.cancel.
// key.check answers from the configured key: none gives missing_api_key, and
// a key containing `reject`, `offline`, `ratelimit` or `boom` gives
// invalid_api_key, network_error, rate_limited or llm_error (whose message
// echoes the key, as a careless upstream error might). Any other key is valid.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const flags = new Map(
  process.argv.slice(2).map((arg) => {
    const [key, ...rest] = arg.replace(/^--/, '').split('=');
    return [key, rest.length > 0 ? rest.join('=') : true];
  }),
);

const write = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const log = (line) => process.stderr.write(`stub: ${line}\n`);

if (flags.has('exit-on-start')) process.exit(Number(flags.get('exit-on-start')));
if (flags.has('fail-starts')) {
  const counter = String(flags.get('counter'));
  const count = (existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0) + 1;
  writeFileSync(counter, String(count));
  if (count <= Number(flags.get('fail-starts'))) {
    log(`failing start ${count}`);
    process.exit(1);
  }
}

log(`started pid ${process.pid}`);
let configured = {};
const jobs = new Map();

function finishJob(id, message) {
  const job = jobs.get(id);
  if (!job) return;
  clearTimeout(job.timer);
  jobs.delete(id);
  write(message);
}

const handlers = {
  hello: (id) => {
    if (flags.has('no-hello')) return;
    write({ id, result: { protocol: Number(flags.get('protocol') ?? 1), version: '0.0.0-stub', fake: flags.has('fake') } });
  },
  configure: (id, params) => {
    configured = { ...configured, ...params };
    write({ id, result: { api_key_configured: typeof configured.api_key === 'string', topics_dir: configured.topics_dir ?? null } });
  },
  'key.check': (id) => {
    const key = typeof configured.api_key === 'string' ? configured.api_key : null;
    const fail = (code, message, data = {}) => write({ id, error: { code, message, data } });
    if (key === null) return fail('missing_api_key', 'No OpenRouter API key is configured.');
    if (key.includes('reject')) return fail('invalid_api_key', 'OpenRouter rejected the API key (401). Check the key in Settings.', { status: 401 });
    if (key.includes('offline')) return fail('network_error', 'Could not reach OpenRouter.', { timeout: false });
    if (key.includes('ratelimit')) return fail('rate_limited', 'Rate limited.', { status: 429 });
    if (key.includes('boom')) return fail('llm_error', `upstream failure for key ${key} at C:\\Users\\owner\\secret`, { status: 500 });
    write({ id, result: { valid: true, model: configured.model ?? 'anthropic/claude-opus-4.6' } });
  },
  'debug.info': (id) =>
    write({ id, result: { pid: process.pid, argv: process.argv.slice(2), env: process.env, configured } }),
  'debug.crash': () => process.exit(3),
  'job.slow': (id, params) => {
    write({ id, event: 'stage', data: { name: 'slow', message: 'working', side: null } });
    const timer = setTimeout(() => finishJob(id, { id, result: { done: true } }), Number(params.ms ?? 50));
    jobs.set(id, { timer });
  },
  'job.cancel': (id, params) => {
    if (!jobs.has(params.job)) {
      write({ id, error: { code: 'job_not_found', message: 'No such job.', data: {} } });
      return;
    }
    write({ id, result: { job: params.job, cancelling: true } });
    if (!flags.has('ignore-cancel')) {
      setTimeout(() => finishJob(params.job, { id: params.job, error: { code: 'cancelled', message: 'Cancelled.', data: {} } }), 20);
    }
  },
};

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (line.trim() === '') return;
  const request = JSON.parse(line);
  const handler = handlers[request.method];
  if (!handler) {
    write({ id: request.id, error: { code: 'method_not_found', message: 'Unknown method.', data: {} } });
    return;
  }
  handler(request.id, request.params ?? {});
});
rl.on('close', () => {
  if (flags.has('ignore-stdin-close')) {
    log('ignoring stdin close');
    setInterval(() => {}, 1000);
    return;
  }
  log('stdin closed');
  process.exit(0);
});
