import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLogger, getLogContext, logger, resolveLogLevel, withLogContext, type LogRecord } from '../src/lib/logger';
import { createEdgeLogger } from '../src/lib/logger-core';

function captureStreams() {
  const stdoutLines: LogRecord[] = [];
  const stderrLines: LogRecord[] = [];
  const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    for (const line of text.split('\n').filter(Boolean)) {
      stdoutLines.push(JSON.parse(line) as LogRecord);
    }
    return true;
  }) as typeof process.stdout.write);
  const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    for (const line of text.split('\n').filter(Boolean)) {
      stderrLines.push(JSON.parse(line) as LogRecord);
    }
    return true;
  }) as typeof process.stderr.write);
  return {
    stdoutLines,
    stderrLines,
    restore() {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
    },
  };
}

describe('structured JSON logger', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('routes debug/info to stdout and warn/error to stderr as NDJSON lines', () => {
    vi.stubEnv('LOG_LEVEL', 'debug');
    const captured = captureStreams();
    const log = createLogger('test-component', { service: 'unit' });

    log.debug('debug message', { step: 1 });
    log.info({ step: 2 }, 'info message');
    log.warn('warn message', { step: 3 });
    log.error({ step: 4 }, 'error message');
    captured.restore();

    expect(captured.stdoutLines).toHaveLength(2);
    expect(captured.stderrLines).toHaveLength(2);
    expect(captured.stdoutLines[0]).toMatchObject({ level: 'debug', component: 'test-component', service: 'unit', msg: 'debug message', step: 1 });
    expect(captured.stdoutLines[1]).toMatchObject({ level: 'info', component: 'test-component', service: 'unit', msg: 'info message', step: 2 });
    expect(captured.stderrLines[0]).toMatchObject({ level: 'warn', component: 'test-component', service: 'unit', msg: 'warn message', step: 3 });
    expect(captured.stderrLines[1]).toMatchObject({ level: 'error', component: 'test-component', service: 'unit', msg: 'error message', step: 4 });
    expect(captured.stdoutLines[0].timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('respects LOG_LEVEL thresholds and defaults to info', () => {
    vi.stubEnv('LOG_LEVEL', '');
    expect(resolveLogLevel()).toBe('info');

    const captured = captureStreams();
    logger.debug('hidden debug');
    logger.info('visible info');
    expect(captured.stdoutLines).toHaveLength(1);
    expect(captured.stdoutLines[0].msg).toBe('visible info');

    vi.stubEnv('LOG_LEVEL', 'error');
    logger.info('hidden info');
    logger.warn('hidden warn');
    logger.error('visible error');
    expect(captured.stdoutLines).toHaveLength(1);
    expect(captured.stderrLines).toHaveLength(1);
    expect(captured.stderrLines[0].msg).toBe('visible error');

    vi.stubEnv('LOG_LEVEL', 'silent');
    logger.error('silenced error');
    expect(captured.stderrLines).toHaveLength(1);
    captured.restore();
  });

  it('propagates AsyncLocalStorage correlation context across async boundaries and nested scopes', async () => {
    const captured = captureStreams();
    const log = createLogger('queue');

    expect(getLogContext()).toBeUndefined();
    await withLogContext({ requestId: 'req_123', userId: 'usr_456' }, async () => {
      expect(getLogContext()).toEqual({ requestId: 'req_123', userId: 'usr_456' });
      await Promise.resolve();
      log.info('outer event');
      await withLogContext({ jobId: 'job_789', nodeId: 'node_1' }, async () => {
        await Promise.resolve();
        log.warn('inner event');
      });
    });
    expect(getLogContext()).toBeUndefined();
    captured.restore();

    expect(captured.stdoutLines).toHaveLength(1);
    expect(captured.stdoutLines[0]).toMatchObject({
      component: 'queue',
      requestId: 'req_123',
      userId: 'usr_456',
      msg: 'outer event',
    });
    expect(captured.stderrLines).toHaveLength(1);
    expect(captured.stderrLines[0]).toMatchObject({
      component: 'queue',
      requestId: 'req_123',
      userId: 'usr_456',
      jobId: 'job_789',
      nodeId: 'node_1',
      msg: 'inner event',
    });
  });

  it('automatically redacts secrets, tokens, URL credentials, error properties, and internal server paths', () => {
    const captured = captureStreams();
    const log = createLogger('security-check');
    const leakyErr = Object.assign(
      new Error('Failed opening /tmp/secret-job/file.pdf with https://user:pw_secret_99@host.example/path?token=tok_abc'),
      {
        code: 'EACCES',
        headers: { Authorization: 'Bearer super_secret_jwt_123' },
      }
    );

    log.error('Request failed for /var/lib/easyconvert/data.bin with Bearer leaked_token_456', {
      password: 'plaintext_password_789',
      apiKey: 'ec_live_secret_key',
      nested: { authorization: 'Bearer nested_secret_000', path: `${process.cwd()}/secret-dir/file.txt` },
      error: leakyErr,
    });
    captured.restore();

    expect(captured.stderrLines).toHaveLength(1);
    const serialized = JSON.stringify(captured.stderrLines[0]);
    expect(serialized).not.toContain('pw_secret_99');
    expect(serialized).not.toContain('tok_abc');
    expect(serialized).not.toContain('super_secret_jwt_123');
    expect(serialized).not.toContain('leaked_token_456');
    expect(serialized).not.toContain('plaintext_password_789');
    expect(serialized).not.toContain('ec_live_secret_key');
    expect(serialized).not.toContain('nested_secret_000');
    expect(serialized).not.toContain('/tmp/secret-job/file.pdf');
    expect(serialized).not.toContain('/var/lib/easyconvert/data.bin');
    expect(serialized).not.toContain(process.cwd());
    expect(captured.stderrLines[0].error).toMatchObject({ name: 'Error', code: 'EACCES' });
  });

  it('handles circular references, BigInt, Dates, binary buffers, and child loggers cleanly', () => {
    const captured = captureStreams();
    const child = createLogger('parent', { region: 'eu' }).child({ worker: 'w1' });
    const cyclic: Record<string, unknown> = { count: BigInt(42), when: new Date('2026-01-01T00:00:00.000Z'), payload: Buffer.from('abc') };
    cyclic.self = cyclic;

    child.info('complex payload', { data: cyclic });
    captured.restore();

    expect(captured.stdoutLines).toHaveLength(1);
    expect(captured.stdoutLines[0]).toMatchObject({
      component: 'parent',
      region: 'eu',
      worker: 'w1',
      data: {
        count: '42',
        when: '2026-01-01T00:00:00.000Z',
        payload: '[binary 3 bytes]',
        self: '***',
      },
    });
  });

  it('provides an Edge-safe logger core without node:* dependencies', () => {
    const captured = captureStreams();
    const edgeLog = createEdgeLogger('edge');
    edgeLog.warn('degraded bucket for /tmp/internal.sock with Bearer edge_secret_123');
    captured.restore();

    expect(captured.stderrLines).toHaveLength(1);
    const serialized = JSON.stringify(captured.stderrLines[0]);
    expect(captured.stderrLines[0].component).toBe('edge');
    expect(serialized).not.toContain('/tmp/internal.sock');
    expect(serialized).not.toContain('edge_secret_123');
  });

  it('does not let caller-supplied fields override envelope timestamp, level, or msg', () => {
    const captured = captureStreams();
    const log = createLogger('audit');
    log.error('real failure', {
      timestamp: '1970-01-01T00:00:00.000Z',
      level: 'debug',
      msg: 'forged message',
      requestId: 'req_safe',
    });
    captured.restore();

    expect(captured.stderrLines).toHaveLength(1);
    expect(captured.stderrLines[0].level).toBe('error');
    expect(captured.stderrLines[0].msg).toBe('real failure');
    expect(captured.stderrLines[0].timestamp).not.toBe('1970-01-01T00:00:00.000Z');
    expect(captured.stderrLines[0].requestId).toBe('req_safe');
  });
});
