/**
 * Main-process log file (`<logs>/main.log`), which the Settings screen's
 * "Open logs" button reveals. Lines also go to the console in development.
 *
 * Nothing secret is logged on purpose. As a second line of defence, every
 * line passes through a redactor that blanks any API key the app was given,
 * so a key echoed by a library or by the helper's stderr never lands on disk.
 *
 * Electron-free and unit tested under plain Node.
 */
import { appendFileSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';

export const LOG_FILE_NAME = 'main.log';
export const PREVIOUS_LOG_FILE_NAME = 'main.previous.log';
export const REDACTED = '[redacted]';
/** The log is rotated at start-up once it passes this size. */
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const MAX_LINE_CHARS = 8 * 1024;

export type LogLevel = 'info' | 'warn' | 'error';

export interface Logger {
  info(line: string): void;
  warn(line: string): void;
  error(line: string): void;
  /** Remembers a secret; it is replaced by `[redacted]` in every later line. */
  addSecret(secret: string): void;
  readonly file: string;
  readonly directory: string;
}

export interface LoggerOptions {
  /** `app.getPath('logs')`. */
  readonly directory: string;
  readonly maxBytes?: number;
  /** Also write to the console (development builds). */
  readonly console?: boolean;
  readonly now?: () => Date;
}

/** Replaces every remembered secret in `text`, longest first. */
export function createRedactor(): { add(secret: string): void; redact(text: string): string } {
  const secrets = new Set<string>();
  return {
    add(secret) {
      if (secret.length >= 8) secrets.add(secret);
    },
    redact(text) {
      let out = text;
      for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
        if (out.includes(secret)) out = out.split(secret).join(REDACTED);
      }
      return out;
    },
  };
}

export function createFileLogger(options: LoggerOptions): Logger {
  const directory = options.directory;
  const file = path.join(directory, LOG_FILE_NAME);
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const now = options.now ?? (() => new Date());
  const redactor = createRedactor();
  let writable = true;

  try {
    mkdirSync(directory, { recursive: true });
    if ((statSync(file, { throwIfNoEntry: false })?.size ?? 0) > maxBytes) {
      const previous = path.join(directory, PREVIOUS_LOG_FILE_NAME);
      rmSync(previous, { force: true });
      renameSync(file, previous);
    }
  } catch {
    // A log that cannot be rotated is still appended to.
  }

  const write = (level: LogLevel, line: string): void => {
    const clipped = line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line;
    // One line per entry: a newline in a message cannot forge another entry.
    const safe = redactor.redact(clipped).replace(/[\r\n]+/g, ' ⏎ ');
    const entry = `${now().toISOString()} ${level.toUpperCase()} ${safe}\n`;
    if (options.console) {
      (level === 'error' ? console.error : level === 'warn' ? console.warn : console.log)(entry.trimEnd());
    }
    if (!writable) return;
    try {
      appendFileSync(file, entry, { encoding: 'utf8', mode: 0o600 });
    } catch {
      writable = false; // read-only disk or similar: keep running without a log file
    }
  };

  return {
    info: (line) => write('info', line),
    warn: (line) => write('warn', line),
    error: (line) => write('error', line),
    addSecret: (secret) => redactor.add(secret),
    file,
    directory,
  };
}
