import { AsyncLocalStorage } from 'node:async_hooks';
import {
  LOG_LEVELS,
  createLoggerWithRuntime,
  resolveLogLevel,
  type ActiveLogLevel,
  type LogContext,
  type LogFields,
  type LogLevel,
  type LogRecord,
  type Logger,
  type LoggerRuntime,
} from './logger-core';
import { redactFailureText, STANDARD_PATH_ROOTS } from './security/redact';
import { maskServerText } from './security/server-paths';

export {
  LOG_LEVELS,
  resolveLogLevel,
  type ActiveLogLevel,
  type LogContext,
  type LogFields,
  type LogLevel,
  type LogRecord,
  type Logger,
};

let contextStorage: AsyncLocalStorage<LogContext> | undefined;

function getStorage(): AsyncLocalStorage<LogContext> {
  contextStorage ??= new AsyncLocalStorage<LogContext>();
  return contextStorage;
}

/** Returns the active AsyncLocalStorage log correlation context, if any. */
export function getLogContext(): LogContext | undefined {
  return contextStorage?.getStore();
}

/** Runs `fn` with correlation fields (`requestId`, `jobId`, `nodeId`, `userId`, etc.) merged into the log context. */
export function withLogContext<T>(context: LogContext, fn: () => T): T {
  const store = getStorage();
  const parent = store.getStore();
  const merged: LogContext = parent ? { ...parent, ...context } : { ...context };
  return store.run(merged, fn);
}

function nodeMaskText(text: string): string {
  try {
    return maskServerText(text);
  } catch {
    /* Fallback to STANDARD_PATH_ROOTS if a log line is emitted before SERVER_PATH_ROOTS finishes initializing. */
    return redactFailureText(text, STANDARD_PATH_ROOTS);
  }
}

function nodeRuntime(): LoggerRuntime {
  return {
    getContext: getLogContext,
    maskText: nodeMaskText,
  };
}

/** Creates a component-scoped child logger with optional default structured bindings. */
export function createLogger(component: string, bindings?: LogFields): Logger {
  return createLoggerWithRuntime(nodeRuntime(), { component, ...bindings });
}

/** Root structured JSON logger writing NDJSON to stdout (`debug`/`info`) and stderr (`warn`/`error`). */
export const logger: Logger = createLoggerWithRuntime(nodeRuntime());
