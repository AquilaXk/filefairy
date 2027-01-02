import { afterEach, describe, expect, it, vi } from 'vitest';
import { protectPdf } from '../src/lib/conversions/pdf-postprocess';
import * as qpdfRun from '../src/lib/conversions/pdf-postprocess/qpdf-run';
import { AES_256, ENCRYPTION_VARIANTS, pdfinfoPages, pdftotext, plainPdf, qpdfCheckPasses, qpdfEncryptionReport } from './helpers/encrypted-pdf-fixtures';
import { skipWithoutTools } from './helpers/strict-skip';

/**
 * `keyLength: 128` protects a PDF with AES-128 (encryption revision 4, version 4), not with RC4: qpdf 12 refuses to write RC4
 * unless it is run with `--allow-weak-crypto`, which this service never passes, and AES is what a 128-bit key means for a
 * reader that wants a protection worth the name. 256 stays AES-256 (revision 6). The oracle is qpdf's own JSON report and
 * `pdftotext`, never the code under test.
 */

const AES_128 = ENCRYPTION_VARIANTS.find((variant) => variant.name === 'AES-128')!;
const USER_PASSWORD = 'user-secret-128';
const OWNER_PASSWORD = 'owner-secret-128';
const TEXT = 'Key length probe';

describe.skipIf(skipWithoutTools('qpdf', 'pdftotext', 'pdfinfo'))('PDF protection with a 128-bit key', () => {
  it('writes AES-128 and opens with the user password', async () => {
    const protectedPdf = await protectPdf(await plainPdf([TEXT]), { userPassword: USER_PASSWORD, ownerPassword: OWNER_PASSWORD, keyLength: 128 });
    const report = qpdfEncryptionReport(protectedPdf, USER_PASSWORD);
    expect({ R: report.R, V: report.V }).toEqual({ R: AES_128.revision, V: AES_128.version });
    expect(report.userPasswordMatched).toBe(true);
    expect(qpdfCheckPasses(protectedPdf, USER_PASSWORD)).toBe(true);
    expect(pdftotext(protectedPdf, USER_PASSWORD)).toContain(TEXT);
    expect(pdfinfoPages(protectedPdf, USER_PASSWORD)).toBe(1);
  });

  it('keeps AES-256 for 256 and for no key length', async () => {
    for (const keyLength of [256, undefined] as const) {
      const protectedPdf = await protectPdf(await plainPdf([TEXT]), { userPassword: USER_PASSWORD, ownerPassword: OWNER_PASSWORD, keyLength });
      const report = qpdfEncryptionReport(protectedPdf, USER_PASSWORD);
      expect({ R: report.R, V: report.V }, String(keyLength)).toEqual({ R: AES_256.revision, V: AES_256.version });
    }
  });

  it('applies the permissions to a 128-bit key too', async () => {
    const protectedPdf = await protectPdf(await plainPdf([TEXT]), {
      userPassword: USER_PASSWORD,
      ownerPassword: OWNER_PASSWORD,
      keyLength: 128,
      permissions: { print: 'none', modify: 'none', extract: false },
    });
    const report = qpdfEncryptionReport(protectedPdf, USER_PASSWORD);
    expect(report.capabilities.extract).toBe(false);
    expect(report.capabilities.modifyother).toBe(false);
  });

  it('emits --annotate=y and --annotate=n to qpdf whenever permissions.annotate is specified (policy 653)', async () => {
    const plain = await plainPdf([TEXT]);
    const capturedArgs: string[] = [];
    const realRun = qpdfRun.runQpdfToBuffer;
    const spy = vi.spyOn(qpdfRun, 'runQpdfToBuffer').mockImplementation(async (workspace, invocation) => {
      const stdinBuf = invocation.stdin?.('-');
      if (stdinBuf) capturedArgs.push(stdinBuf.toString('utf8'));
      return realRun(workspace, invocation);
    });
    try {
      const allowAnnotate = await protectPdf(plain, {
        userPassword: USER_PASSWORD,
        ownerPassword: OWNER_PASSWORD,
        permissions: { modify: 'none', annotate: true },
      });
      const denyAnnotate = await protectPdf(plain, {
        userPassword: USER_PASSWORD,
        ownerPassword: OWNER_PASSWORD,
        permissions: { modify: 'all', annotate: false },
      });
      expect(spy).toHaveBeenCalledTimes(2);
      expect(capturedArgs[0].split('\n')).toContain('--annotate=y');
      expect(capturedArgs[1].split('\n')).toContain('--annotate=n');
      expect(qpdfEncryptionReport(allowAnnotate, USER_PASSWORD).capabilities.modifyannotations).toBe(true);
      expect(qpdfEncryptionReport(denyAnnotate, USER_PASSWORD).capabilities.modifyannotations).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('protectPdf permissions.annotate qpdf flag emission (unit)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('passes exact --annotate=y and --annotate=n flags into qpdf argument stdin', async () => {
    const plain = await plainPdf([TEXT]);
    vi.spyOn(qpdfRun, 'requireQpdfBinary').mockReturnValue('/usr/bin/qpdf');
    vi.spyOn(qpdfRun, 'withQpdfWorkspace').mockImplementation(async (_pdf, op) =>
      op({
        qpdf: '/usr/bin/qpdf',
        dir: '/tmp',
        inputPath: '/tmp/input.pdf',
        maxOutputBytes: 1024 * 1024,
        inputBytes: plain.length,
        files: { workDir: '/tmp', readDirs: [] },
      })
    );
    const seen: string[][] = [];
    vi.spyOn(qpdfRun, 'runQpdfToBuffer').mockImplementation(async (_ws, invocation) => {
      seen.push((invocation.stdin?.('/tmp/out.pdf')?.toString('utf8') ?? '').split('\n'));
      return plain;
    });
    vi.spyOn(qpdfRun, 'runQpdf').mockResolvedValue({
      stdout: Buffer.from('1\n'),
      stderr: Buffer.alloc(0),
      exitCode: 0,
      durationMs: 1,
      sandboxed: false,
      sandboxType: 'host',
    });

    await protectPdf(plain, { userPassword: 'u', ownerPassword: 'o', permissions: { annotate: true } });
    await protectPdf(plain, { userPassword: 'u', ownerPassword: 'o', permissions: { annotate: false } });
    await protectPdf(plain, { userPassword: 'u', ownerPassword: 'o', permissions: { extract: true } });

    expect(seen[0]).toContain('--annotate=y');
    expect(seen[1]).toContain('--annotate=n');
    expect(seen[2].some((arg) => arg.startsWith('--annotate='))).toBe(false);
  });
});
