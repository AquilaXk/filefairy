import { vi } from 'vitest';
import type { ActiveLogLevel, LogRecord } from '../../src/lib/logger';

export interface CapturedLogs {
  readonly stdout: LogRecord[];
  readonly stderr: LogRecord[];
  readonly all: LogRecord[];
  readonly rawStdout: string[];
  readonly rawStderr: string[];
  readonly stdoutSpy: ReturnType<typeof vi.spyOn>;
  readonly stderrSpy: ReturnType<typeof vi.spyOn>;
  byLevel(level: ActiveLogLevel): LogRecord[];
  messages(level?: ActiveLogLevel): string[];
  serialized(level?: ActiveLogLevel): string[];
  clear(): void;
  restore(): void;
}

function parseNdjsonLines(chunk: string | Uint8Array): Array<{ raw: string; record?: LogRecord }> {
  const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
  const out: Array<{ raw: string; record?: LogRecord }> = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as LogRecord;
      if (parsed && typeof parsed === 'object' && 'level' in parsed && 'msg' in parsed) {
        out.push({ raw: line, record: parsed });
        continue;
      }
    } catch {
      /* Non-JSON line written directly to stdout/stderr; kept in raw output only. */
    }
    out.push({ raw: line });
  }
  return out;
}

/** Captures structured NDJSON logs written to `process.stdout` and `process.stderr` by `src/lib/logger.ts`. */
export function captureServerLogs(): CapturedLogs {
  const stdout: LogRecord[] = [];
  const stderr: LogRecord[] = [];
  const all: LogRecord[] = [];
  const rawStdout: string[] = [];
  const rawStderr: string[] = [];
  const rawByLevel: Record<ActiveLogLevel, string[]> = { debug: [], info: [], warn: [], error: [] };

  const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    for (const item of parseNdjsonLines(chunk)) {
      rawStdout.push(item.raw);
      if (item.record) {
        stdout.push(item.record);
        all.push(item.record);
        rawByLevel[item.record.level]?.push(item.raw);
      }
    }
    return true;
  }) as typeof process.stdout.write);

  const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    for (const item of parseNdjsonLines(chunk)) {
      rawStderr.push(item.raw);
      if (item.record) {
        stderr.push(item.record);
        all.push(item.record);
        rawByLevel[item.record.level]?.push(item.raw);
      }
    }
    return true;
  }) as typeof process.stderr.write);

  return {
    stdout,
    stderr,
    all,
    rawStdout,
    rawStderr,
    stdoutSpy,
    stderrSpy,
    byLevel(level: ActiveLogLevel): LogRecord[] {
      return all.filter((entry) => entry.level === level);
    },
    messages(level?: ActiveLogLevel): string[] {
      const records = level ? all.filter((entry) => entry.level === level) : all;
      return records.map((entry) => entry.msg);
    },
    serialized(level?: ActiveLogLevel): string[] {
      return level ? [...rawByLevel[level]] : [...rawStdout, ...rawStderr];
    },
    clear(): void {
      stdout.length = 0;
      stderr.length = 0;
      all.length = 0;
      rawStdout.length = 0;
      rawStderr.length = 0;
      rawByLevel.debug.length = 0;
      rawByLevel.info.length = 0;
      rawByLevel.warn.length = 0;
      rawByLevel.error.length = 0;
      stdoutSpy.mockClear();
      stderrSpy.mockClear();
    },
    restore(): void {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
    },
  };
}

type StreamListener = (record: LogRecord, raw: string) => void;
let stdoutListeners = new Set<StreamListener>();
let stderrListeners = new Set<StreamListener>();
let stdoutMultiplexer: ReturnType<typeof vi.spyOn> | null = null;
let stderrMultiplexer: ReturnType<typeof vi.spyOn> | null = null;

function attachStreamListener(stream: 'stdout' | 'stderr', listener: StreamListener): () => void {
  if (stream === 'stdout') {
    if (!stdoutMultiplexer || !vi.isMockFunction(process.stdout.write)) {
      stdoutListeners = new Set();
      stdoutMultiplexer = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
        for (const item of parseNdjsonLines(chunk)) {
          if (item.record) {
            for (const fn of stdoutListeners) fn(item.record, item.raw);
          }
        }
        return true;
      }) as typeof process.stdout.write);
    }
    stdoutListeners.add(listener);
    return () => {
      stdoutListeners.delete(listener);
      if (stdoutListeners.size === 0 && stdoutMultiplexer) {
        stdoutMultiplexer.mockRestore();
        stdoutMultiplexer = null;
      }
    };
  }

  if (!stderrMultiplexer || !vi.isMockFunction(process.stderr.write)) {
    stderrListeners = new Set();
    stderrMultiplexer = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      for (const item of parseNdjsonLines(chunk)) {
        if (item.record) {
          for (const fn of stderrListeners) fn(item.record, item.raw);
        }
      }
      return true;
    }) as typeof process.stderr.write);
  }
  stderrListeners.add(listener);
  return () => {
    stderrListeners.delete(listener);
    if (stderrListeners.size === 0 && stderrMultiplexer) {
      stderrMultiplexer.mockRestore();
      stderrMultiplexer = null;
    }
  };
}

/**
 * Spies on structured NDJSON server logs emitted at `level` via `process.stdout`/`process.stderr`.
 * Multiple simultaneous spies on `warn`/`error` (or `info`/`debug`) share one stream multiplexer and
 * clean up automatically on `mockRestore()` or `vi.restoreAllMocks()`.
 */
export function spyOnServerLog(level: ActiveLogLevel) {
  const recorder = vi.fn<(...args: unknown[]) => void>();
  const stream = level === 'warn' || level === 'error' ? 'stderr' : 'stdout';
  const detach = attachStreamListener(stream, (record) => {
    if (record.level !== level) return;
    if ('error' in record) {
      recorder(record.msg, record.error);
    } else if ('detail' in record) {
      recorder(record.msg, record.detail);
    } else {
      const extraKeys = Object.keys(record).filter((k) => k !== 'timestamp' && k !== 'level' && k !== 'component' && k !== 'msg');
      if (extraKeys.length > 0) {
        recorder(record.msg, record);
      } else {
        recorder(record.msg);
      }
    }
  });
  const origRestore = recorder.mockRestore.bind(recorder);
  recorder.mockRestore = () => {
    detach();
    return origRestore();
  };
  return recorder;
}
