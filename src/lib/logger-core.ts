import { redactFailureText, redactForOutput, STANDARD_PATH_ROOTS } from './security/redact';

/**
 * Pure, zero-dependency structured NDJSON logger core.
 * Has no `node:*` imports so it can be used safely from Next.js Edge middleware as well as Node server and worker code.
 */

export const LOG_LEVELS = ['debug', 'info', 'warn', 'error', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];
export type ActiveLogLevel = Exclude<LogLevel, 'silent'>;

export interface LogContext {
  requestId?: string;
  jobId?: string;
  nodeId?: string;
  userId?: string;
  [key: string]: unknown;
}

export type LogFields = Record<string, unknown>;

export interface LogRecord {
  timestamp: string;
  level: ActiveLogLevel;
  msg: string;
  component?: string;
  requestId?: string;
  jobId?: string;
  nodeId?: string;
  userId?: string;
  [key: string]: unknown;
}

export interface Logger {
  debug(message: string, fields?: LogFields): void;
  debug(fields: LogFields, message: string): void;
  info(message: string, fields?: LogFields): void;
  info(fields: LogFields, message: string): void;
  warn(message: string, fields?: LogFields): void;
  warn(fields: LogFields, message: string): void;
  error(message: string, fields?: LogFields): void;
  error(fields: LogFields, message: string): void;
  child(bindings: LogFields): Logger;
}

export interface LoggerRuntime {
  getContext?: () => LogContext | undefined;
  maskText?: (text: string) => string;
  writeStdout?: (line: string) => void;
  writeStderr?: (line: string) => void;
}

const LEVEL_RANK: Readonly<Record<LogLevel, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 50,
};

const MAX_WALK_DEPTH = 32;
const MAX_ERROR_META_CHARS = 64;

/** Resolves the active minimum log level from `LOG_LEVEL`, defaulting to `info`. */
export function resolveLogLevel(env?: Readonly<Record<string, string | undefined>>): LogLevel {
  const source = env ?? (typeof process !== 'undefined' ? process.env : undefined);
  const raw = source?.LOG_LEVEL?.trim().toLowerCase();
  if (raw && raw in LEVEL_RANK) {
    return raw as LogLevel;
  }
  return 'info';
}

function defaultMaskText(text: string): string {
  return redactFailureText(text, STANDARD_PATH_ROOTS);
}

function defaultWriteStdout(line: string): void {
  if (typeof process !== 'undefined' && typeof process.stdout?.write === 'function') {
    process.stdout.write(`${line}\n`);
  }
}

function defaultWriteStderr(line: string): void {
  if (typeof process !== 'undefined' && typeof process.stderr?.write === 'function') {
    process.stderr.write(`${line}\n`);
  }
}

function normalizeErrorValue(error: Error): Record<string, string> {
  const name = typeof error.name === 'string' && error.name.length > 0 ? error.name.slice(0, MAX_ERROR_META_CHARS) : 'Error';
  const rawCode = (error as { code?: unknown }).code;
  const out: Record<string, string> = {
    name,
    message: error.message ?? '',
  };
  if (typeof rawCode === 'string' && rawCode.length > 0 && rawCode.length <= MAX_ERROR_META_CHARS) {
    out.code = rawCode;
  }
  return out;
}

function prepareForRedaction(value: unknown, depth: number, seen: Set<object>): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'symbol') return value.toString();
  if (typeof value === 'function') return undefined;
  if (typeof value !== 'object' || value === null) return value;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) return normalizeErrorValue(value);
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return `[binary ${value.byteLength} bytes]`;
  if (depth >= MAX_WALK_DEPTH || seen.has(value)) return '***';

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => prepareForRedaction(item, depth + 1, seen));
    }
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      out[key] = prepareForRedaction(item, depth + 1, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function maskStrings(value: unknown, maskText: (text: string) => string, depth: number): unknown {
  if (typeof value === 'string') return maskText(value);
  if (typeof value !== 'object' || value === null) return value;
  if (depth >= MAX_WALK_DEPTH) return '***';
  if (Array.isArray(value)) {
    return value.map((item) => maskStrings(item, maskText, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined) continue;
    out[key] = maskStrings(item, maskText, depth + 1);
  }
  return out;
}

function sanitizeFields(fields: LogFields, maskText: (text: string) => string): LogFields {
  const prepared = prepareForRedaction(fields, 0, new Set()) as LogFields;
  const redacted = redactForOutput(prepared);
  return maskStrings(redacted, maskText, 0) as LogFields;
}

function parseLogArgs(first: string | LogFields, second?: LogFields | string): { message: string; fields?: LogFields } {
  if (typeof first === 'string') {
    return { message: first, fields: typeof second === 'object' && second !== null ? second : undefined };
  }
  return { message: typeof second === 'string' ? second : '', fields: first };
}

function serializeRecord(record: LogRecord): string {
  try {
    return JSON.stringify(record);
  } catch {
    return JSON.stringify({
      timestamp: record.timestamp,
      level: record.level,
      ...(record.component ? { component: record.component } : {}),
      msg: record.msg,
      serializationError: true,
    });
  }
}

export function createLoggerWithRuntime(runtime: LoggerRuntime, bindings: LogFields = {}): Logger {
  const maskText = runtime.maskText ?? defaultMaskText;
  const writeStdout = runtime.writeStdout ?? defaultWriteStdout;
  const writeStderr = runtime.writeStderr ?? defaultWriteStderr;

  const emit = (level: ActiveLogLevel, first: string | LogFields, second?: LogFields | string): void => {
    if (LEVEL_RANK[level] < LEVEL_RANK[resolveLogLevel()]) return;

    const { message, fields } = parseLogArgs(first, second);
    const context = runtime.getContext?.();
    const merged: LogFields = {};
    if (context) Object.assign(merged, context);
    Object.assign(merged, bindings);
    if (fields) Object.assign(merged, fields);

    const safeFields = Object.keys(merged).length > 0 ? sanitizeFields(merged, maskText) : {};
    const record: LogRecord = {
      timestamp: new Date().toISOString(),
      level,
      ...safeFields,
      msg: maskText(message),
    };
    const line = serializeRecord(record);
    if (level === 'warn' || level === 'error') {
      writeStderr(line);
    } else {
      writeStdout(line);
    }
  };

  return {
    debug(first: string | LogFields, second?: LogFields | string): void {
      emit('debug', first, second);
    },
    info(first: string | LogFields, second?: LogFields | string): void {
      emit('info', first, second);
    },
    warn(first: string | LogFields, second?: LogFields | string): void {
      emit('warn', first, second);
    },
    error(first: string | LogFields, second?: LogFields | string): void {
      emit('error', first, second);
    },
    child(childBindings: LogFields): Logger {
      return createLoggerWithRuntime(runtime, { ...bindings, ...childBindings });
    },
  };
}

/** Edge-safe structured JSON logger for Next.js middleware (no `node:*` imports). */
export function createEdgeLogger(component: string, bindings?: LogFields): Logger {
  return createLoggerWithRuntime({}, { component, ...bindings });
}
