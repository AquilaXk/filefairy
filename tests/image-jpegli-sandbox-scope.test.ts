import { describe, expect, it, vi } from 'vitest';

/**
 * Under STRICT_SANDBOX a run that names no job directory is not started (src/lib/security/process-sandbox.ts), so both runs of the jpegli
 * program say they write no file: `workDir: null`. Without it a PNG -> JPG at quality 88 and above failed on the production host.
 */

const calls = vi.hoisted(() => ({ probe: [] as Record<string, unknown>[], encode: [] as Record<string, unknown>[] }));
const HELP = 'Usage: cjpegli INPUT OUTPUT --quality --chroma_subsampling --progressive_level --quiet';

vi.mock('../src/lib/security/process-sandbox', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  executeSandboxedBinary: vi.fn(async (_program: string, _args: string[], options: Record<string, unknown>) => {
    calls.probe.push(options);
    return { stdout: Buffer.from(HELP), stderr: '' };
  }),
}));
vi.mock('../src/lib/security/sandbox-launcher', () => ({
  launchSandboxedBinary: vi.fn(async (_program: string, _args: string[], options: Record<string, unknown>) => {
    calls.encode.push(options);
    return { stdout: Buffer.from('ffd8ffdb0004abcdffda000200ffd9', 'hex'), stderr: '' };
  }),
}));

const { encodeJpegli, findCjpegli, CJPEGLI_PATH_ENV } = await import('../src/lib/conversions/jpegli-cli');

describe('the sandbox scope of the jpegli runs', () => {
  it('names no job directory for the help probe', async () => {
    await findCjpegli({ [CJPEGLI_PATH_ENV]: process.execPath });
    expect(calls.probe.length).toBeGreaterThan(0);
    expect(calls.probe.every((options) => options.workDir === null)).toBe(true);
  });

  it('names no job directory for the encode', async () => {
    await encodeJpegli('/bin/true', { quality: 90, chroma: '4:4:4', progressive: 0, grey: false }, { pixels: Buffer.alloc(12, 7), width: 2, height: 2, channels: 3 });
    expect(calls.encode).toHaveLength(1);
    expect(calls.encode[0].workDir).toBeNull();
  });
});
