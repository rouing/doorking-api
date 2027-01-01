/**
 * @module src/logging
 *
 * Server log through LogTape: categories ["doorking", <area>] (session, gate, gates, camera, schedule, email, api,
 * request, change, dks, server), each entry printed to the console (journalctl) as text from info up, and written to
 * logs/server.jsonl as JSON Lines (one JSON object per line) from debug up, with the request or gate-connection
 * context (requestId, user, gate, job) of web/requests.ts and web/jobs.ts. The file is rotated at maxBytes, keeping
 * maxFiles old ones. Secret fields (passwords, master codes, tokens, keys) and secret-looking text (API keys,
 * user:password@ in URLs, email addresses) are replaced before anything is written.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { inspect } from 'node:util';
import {
  configure,
  getConsoleSink,
  reset,
  getLogger,
  getTextFormatter,
  withContext,
  withFilter,
  type LogLevel,
  type LogRecord,
  type Logger,
  type Sink,
} from '@logtape/logtape';
import { getRotatingFileSink } from '@logtape/file';
import { DEFAULT_REDACT_FIELDS, EMAIL_ADDRESS_PATTERN, redactByField } from '@logtape/redaction';

export { withContext as withLogContext };

const LOG_CATEGORY = 'doorking';
export const LOG_FILE = 'server.jsonl';

/**
 * Logger.
 *
 * @param area - `string` value.
 * @returns `Logger` result.
 */
export const logger = (area: string): Logger => getLogger([LOG_CATEGORY, area]);

/**
 * For the log(message) callbacks of src/ (camera runner, DKS Cloud client, email outbox): each message at level, or at
 * warning when it reports a problem.
 */
const PROBLEM = /fail|error|did not|not sent|refused|timed out|could not/i;
/**
 * Log messages.
 *
 * @param area - `string` value.
 * @param [level] - `'debug' | 'info'` value.
 * @returns Computed result.
 */
export const logMessages =
  (area: string, level: 'debug' | 'info' = 'info') =>
  (message: string): void => {
    logger(area)[PROBLEM.test(message) ? 'warn' : level]`${message}`;
  };

const SECRET_FIELDS = [...DEFAULT_REDACT_FIELDS, /master.?code/i, /dks.?password/i];
const TOKEN_TEXT = [
  { pattern: /dkg_[0-9a-f]{12}_[\w-]+/g, replacement: 'dkg_[API key]' },
  { pattern: /dks_[0-9a-f]{64}/gi, replacement: 'dks_[session]' },
  { pattern: /dkm_[A-Za-z0-9_-]{16,}/g, replacement: 'dkm_[MCP token]' },
  { pattern: /dkr_[A-Za-z0-9_-]{16,}/g, replacement: 'dkr_[MCP refresh]' },
  { pattern: /whsec_[\w-]+/g, replacement: 'whsec_[secret]' },
] as const;
const URL_CRED_RE = /(\w+:\/\/)[^\s/@:]+:[^\s/@]+@/g;
const EMAIL_RE = EMAIL_ADDRESS_PATTERN.pattern;
const EMAIL_REPLACEMENT = EMAIL_ADDRESS_PATTERN.replacement;
const MAX_PATH_LOG_LEN = 256;
const MAX_UA_LOG_LEN = 200;

function truncateLogValue(key: string, value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const lower = key.toLowerCase();
  if (lower === 'path' || lower === 'pathname' || lower === 'url') {
    return value.length > MAX_PATH_LOG_LEN ? value.slice(0, MAX_PATH_LOG_LEN) : value;
  }
  if (lower === 'useragent' || lower === 'user_agent' || lower === 'ua') {
    return value.length > MAX_UA_LOG_LEN ? value.slice(0, MAX_UA_LOG_LEN) : value;
  }
  return value;
}

function truncateRecord(record: LogRecord): LogRecord {
  const props = record.properties;
  if (!props || typeof props !== 'object') return record;
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(props)) {
    const t = truncateLogValue(k, v);
    if (t !== v) changed = true;
    next[k] = t;
  }
  const msg = record.message;
  let msgChanged = false;
  const nextMsg = msg.map((part, i) => {
    if (i % 2 === 1 && typeof part === 'string') {
      if (part.startsWith('/') && part.length > MAX_PATH_LOG_LEN) {
        msgChanged = true;
        return part.slice(0, MAX_PATH_LOG_LEN);
      }
    }
    return part;
  });
  if (!changed && !msgChanged) return record;
  return {
    ...record,
    ...(changed ? { properties: next } : {}),
    ...(msgChanged ? { message: nextMsg } : {}),
  };
}

/** Strips tokens, URL credentials, and emails from arbitrary text before logging. */
export function redactSecretText(text: string): string {
  let out = text;
  if (/dk[gsmr]_|whsec_/i.test(out)) {
    for (const rule of TOKEN_TEXT) {
      out = out.replace(rule.pattern, rule.replacement);
    }
  }
  if (out.includes('://') && out.includes('@')) {
    out = out.replace(URL_CRED_RE, '$1[login]@');
  }
  if (out.includes('@') && typeof EMAIL_REPLACEMENT === 'string') {
    out = out.replace(EMAIL_RE, EMAIL_REPLACEMENT);
  }
  return out;
}

/**
 * One JSON object per line: { time, level, category, message, ...context and properties }. Text values in the message
 * appear as they are (LogTape's JSON Lines formatter would quote them).
 *
 * @param record - LogTape log record to serialize as JSON.
 * @returns `string` result.
 */
function jsonLine(record: LogRecord): string {
  const message = record.message
    .map((part, i) => (i % 2 && typeof part !== 'string' ? inspect(part) : String(part)))
    .join('');
  return `${JSON.stringify({
    time: new Date(record.timestamp).toISOString(),
    level: record.level,
    category: record.category.join('.'),
    message,
    ...record.properties,
  })}\n`;
}

/**
 * A sink that reports its own failures (disk full, folder removed) on stderr instead of throwing into the code that
 * logged; keeps the sink's dispose so reset() still flushes it.
 *
 * @param sink - `T` value.
 * @returns `T` result.
 */
function neverThrows<T extends Sink>(sink: T): T {
  const safe = ((record: LogRecord) => {
    try {
      sink(record);
    } catch (err) {
      console.error(`Log not written: ${(err as Error).message}`);
    }
  }) as T;
  const { [Symbol.dispose]: syncDispose } = sink as Partial<Disposable>;
  const { [Symbol.asyncDispose]: asyncDispose } = sink as Partial<AsyncDisposable>;
  return Object.assign(
    safe,
    syncDispose && { [Symbol.dispose]: syncDispose.bind(sink) },
    asyncDispose && { [Symbol.asyncDispose]: asyncDispose.bind(sink) },
  );
}

interface LoggingOptions {
  logsDir: string;
  toConsole?: boolean; // false: the file only (tests)
  consoleLevel?: LogLevel;
  fileLevel?: LogLevel;
  maxBytes?: number;
  maxFiles?: number;
}

/**
 * Sets up the sinks; call once before anything logs (again with other options replaces the setup).
 *
 * @param options - Options object.
 * @param options.logsDir - Logs dir.
 * @param [options.toConsole] - To console.
 * @param [options.consoleLevel] - Console level.
 * @param [options.fileLevel] - File level.
 * @param [options.maxBytes] - Max bytes.
 * @param [options.maxFiles] - Max files.
 */
export async function configureLogging({
  logsDir,
  toConsole = true,
  consoleLevel = 'info',
  fileLevel = 'debug',
  maxBytes = 5 * 1024 * 1024,
  maxFiles = 5,
}: LoggingOptions): Promise<void> {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- server-configured logs directory
  fs.mkdirSync(logsDir, { recursive: true });
  const baseText = getTextFormatter({ timestamp: 'none', category: '.', value: 'bare' });
  const text = (record: LogRecord): string => redactSecretText(baseText(truncateRecord(record)));
  const json = (record: LogRecord): string => redactSecretText(jsonLine(truncateRecord(record)));
  await configure({
    reset: true,
    contextLocalStorage: new AsyncLocalStorage(),
    sinks: {
      console: withFilter(
        redactByField(getConsoleSink({ formatter: text }), SECRET_FIELDS),
        consoleLevel,
      ),
      file: neverThrows(
        redactByField(
          getRotatingFileSink(path.join(logsDir, LOG_FILE), {
            formatter: json,
            maxSize: maxBytes,
            maxFiles,
          }),
          SECRET_FIELDS,
        ),
      ),
    },
    loggers: [
      {
        category: [LOG_CATEGORY],
        sinks: toConsole ? ['file', 'console'] : ['file'],
        lowestLevel: fileLevel,
      },
      {
        category: ['logtape', 'meta'],
        sinks: toConsole ? ['console'] : ['file'],
        lowestLevel: 'warning',
      },
    ],
  });
}

/** Writes out what is buffered, closes the file and removes the setup (server shutdown; tests). */
export const closeLogging = (): Promise<void> => reset();
