import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { protectPdf, signPdf, validatePdfSignOptions } from '../src/lib/conversions/pdf-postprocess';
import { openPasswordOption, sealPasswordOption } from '../src/lib/queue/option-secrets';
import { MAX_SEALED_PLAINTEXT_BYTES, MAX_SIGN_SEALED_PLAINTEXT_BYTES, SecretSealError, sealJobSecret, unsealJobSecret } from '../src/lib/security/job-secret-seal';
import { isSecretKey, redactForOutput } from '../src/lib/security/redact';
import { PdfPasswordRequiredError, PdfPermissionDeniedError, PdfPostprocessError, UnsupportedOptionError } from '../src/lib/types';

interface CertBundle {
  certPem: string;
  keyPem: string;
  encryptedKeyPem: string;
  p12Base64: string;
  p12NoPassBase64: string;
  passphrase: string;
}

function generateCertBundle(workDir: string, prefix: string, commonName: string, kind: 'rsa' | 'ec'): CertBundle {
  const passphrase = `pw-${prefix}-secret-99`;
  const keyPath = path.join(workDir, `${prefix}-key.pem`);
  const encKeyPath = path.join(workDir, `${prefix}-key-enc.pem`);
  const certPath = path.join(workDir, `${prefix}-cert.pem`);
  const p12Path = path.join(workDir, `${prefix}.p12`);
  const p12NoPassPath = path.join(workDir, `${prefix}-nopass.p12`);

  if (kind === 'rsa') {
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyPath, '-out', certPath, '-days', '30',
      '-subj', `/CN=${commonName}/O=EasyConvert Test`,
    ], { stdio: 'pipe' });
  } else {
    const ecParamPath = path.join(workDir, `${prefix}-ec.pem`);
    execFileSync('openssl', ['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', keyPath], { stdio: 'pipe' });
    execFileSync('openssl', [
      'req', '-new', '-x509', '-key', keyPath, '-out', certPath, '-days', '30',
      '-subj', `/CN=${commonName}/O=EasyConvert Test EC`,
    ], { stdio: 'pipe' });
    void ecParamPath;
  }

  execFileSync('openssl', [
    'pkcs8', '-topk8', '-in', keyPath, '-out', encKeyPath, '-v2', 'aes-256-cbc', '-passout', `pass:${passphrase}`,
  ], { stdio: 'pipe' });

  execFileSync('openssl', [
    'pkcs12', '-export', '-inkey', keyPath, '-in', certPath, '-out', p12Path, '-passout', `pass:${passphrase}`,
  ], { stdio: 'pipe' });

  execFileSync('openssl', [
    'pkcs12', '-export', '-inkey', keyPath, '-in', certPath, '-out', p12NoPassPath, '-passout', 'pass:',
  ], { stdio: 'pipe' });

  return {
    certPem: fs.readFileSync(certPath, 'utf8'),
    keyPem: fs.readFileSync(keyPath, 'utf8'),
    encryptedKeyPem: fs.readFileSync(encKeyPath, 'utf8'),
    p12Base64: fs.readFileSync(p12Path).toString('base64'),
    p12NoPassBase64: fs.readFileSync(p12NoPassPath).toString('base64'),
    passphrase,
  };
}

function generateExpiredBundle(workDir: string): { certPem: string; keyPem: string; p12Base64: string } {
  const caDir = path.join(workDir, 'expired-ca');
  const newCertsDir = path.join(caDir, 'newcerts');
  fs.mkdirSync(newCertsDir, { recursive: true });
  const indexPath = path.join(caDir, 'index.txt');
  const serialPath = path.join(caDir, 'serial');
  fs.writeFileSync(indexPath, '');
  fs.writeFileSync(serialPath, '1000\n');

  const keyPath = path.join(workDir, 'expired-key.pem');
  const certPath = path.join(workDir, 'expired-cert.pem');
  const csrPath = path.join(workDir, 'expired.csr');
  const caConfPath = path.join(workDir, 'expired.cnf');
  const p12Path = path.join(workDir, 'expired.p12');

  fs.writeFileSync(
    caConfPath,
    [
      '[ca]',
      'default_ca = CA_default',
      '[CA_default]',
      `dir = ${caDir}`,
      `database = ${indexPath}`,
      `new_certs_dir = ${newCertsDir}`,
      `serial = ${serialPath}`,
      'default_md = sha256',
      'policy = policy_anything',
      '[policy_anything]',
      'commonName = supplied',
      '',
    ].join('\n')
  );
  execFileSync('openssl', ['genpkey', '-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:2048', '-out', keyPath], { stdio: 'pipe' });
  execFileSync('openssl', ['req', '-new', '-key', keyPath, '-out', csrPath, '-subj', '/CN=Expired Signer'], { stdio: 'pipe' });
  // Create a self-signed certificate whose validity window lies strictly in the past (2020-01-01 .. 2020-01-02).
  // Uses `openssl ca -selfsign -startdate/-enddate` for OpenSSL 3.0+ compatibility (`x509 -not_before` requires OpenSSL 3.2+).
  execFileSync('openssl', [
    'ca', '-batch', '-selfsign', '-notext', '-config', caConfPath,
    '-keyfile', keyPath, '-in', csrPath, '-out', certPath,
    '-startdate', '20200101000000Z', '-enddate', '20200102000000Z',
  ], { stdio: 'pipe' });
  execFileSync('openssl', ['pkcs12', '-export', '-inkey', keyPath, '-in', certPath, '-out', p12Path, '-passout', 'pass:'], { stdio: 'pipe' });

  return {
    certPem: fs.readFileSync(certPath, 'utf8'),
    keyPem: fs.readFileSync(keyPath, 'utf8'),
    p12Base64: fs.readFileSync(p12Path).toString('base64'),
  };
}

async function createSamplePdf(useObjectStreams: boolean): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  page.drawText('Contract Agreement EasyConvert 2026', { x: 72, y: 720, size: 16, font, color: rgb(0, 0, 0) });
  const page2 = doc.addPage([612, 792]);
  page2.drawText('Appendix Page Two', { x: 72, y: 720, size: 14, font, color: rgb(0, 0, 0) });
  return Buffer.from(await doc.save({ useObjectStreams }));
}

function verifyWithPdfsig(workDir: string, name: string, pdf: Buffer): string {
  const filePath = path.join(workDir, name);
  fs.writeFileSync(filePath, pdf);
  const res = spawnSync('pdfsig', ['-nocert', filePath], { encoding: 'utf8' });
  if (res.error) throw res.error;
  if (res.status !== 0 && !res.stdout.includes('Signature Validation:')) {
    throw new Error(`pdfsig failed (${res.status}): ${res.stderr}`);
  }
  return res.stdout;
}

function verifyQpdfCheck(workDir: string, name: string, pdf: Buffer): void {
  const filePath = path.join(workDir, name);
  fs.writeFileSync(filePath, pdf);
  execFileSync('qpdf', ['--check', filePath], { stdio: 'pipe' });
}

function extractTextWithPdftotext(workDir: string, name: string, pdf: Buffer): string {
  const filePath = path.join(workDir, name);
  fs.writeFileSync(filePath, pdf);
  return execFileSync('pdftotext', [filePath, '-'], { encoding: 'utf8' });
}

describe('pdf.sign engine and credential security', () => {
  let workDir: string;
  let rsaBundle: CertBundle;
  let ecBundle: CertBundle;
  let expiredBundle: { certPem: string; keyPem: string; p12Base64: string };
  let classicPdf: Buffer;
  let xrefStreamPdf: Buffer;

  beforeAll(async () => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-pdf-sign-test-'));
    rsaBundle = generateCertBundle(workDir, 'rsa', 'Alice RSA Signer', 'rsa');
    ecBundle = generateCertBundle(workDir, 'ec', 'Bob EC Signer', 'ec');
    expiredBundle = generateExpiredBundle(workDir);
    classicPdf = await createSamplePdf(false);
    xrefStreamPdf = await createSamplePdf(true);
  });

  afterAll(() => {
    if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
  });

  it('signs classic-xref PDF with .p12 (adbe.pkcs7.detached) and verifies cryptographically via pdfsig + qpdf', async () => {
    const signed = await signPdf(classicPdf, {
      p12Base64: rsaBundle.p12Base64,
      passphrase: rsaBundle.passphrase,
      subFilter: 'adbe.pkcs7.detached',
      digestAlgorithm: 'sha256',
      reason: 'Document approval',
      location: 'Seoul',
      contactInfo: 'signer@example.org',
      name: 'Alice',
    });

    expect(signed.length).toBeGreaterThan(classicPdf.length);
    expect(signed.subarray(0, classicPdf.length).equals(classicPdf)).toBe(true);
    verifyQpdfCheck(workDir, 'signed-p12-classic.pdf', signed);
    const pdfsigOut = verifyWithPdfsig(workDir, 'signed-p12-classic.pdf', signed);
    expect(pdfsigOut).toContain('Signature #1:');
    expect(pdfsigOut).toContain('adbe.pkcs7.detached');
    expect(pdfsigOut).toContain('Signature Validation: Signature is Valid.');
    expect(signed.toString('latin1')).toContain('/Reason (Document approval)');
    expect(extractTextWithPdftotext(workDir, 'signed-p12-classic.pdf', signed)).toContain('Contract Agreement EasyConvert 2026');
  });

  it('signs with unencrypted .p12 and visible signature stamp (page 2, border, background, custom text)', async () => {
    const signed = await signPdf(classicPdf, {
      p12Base64: rsaBundle.p12NoPassBase64,
      passphrase: '',
      subFilter: 'ETSI.CAdES.detached',
      digestAlgorithm: 'sha384',
      visible: {
        page: 2,
        x: 50,
        y: 80,
        width: 220,
        height: 70,
        text: 'Approved by Alice\n2026-12-07',
        fontSize: 10,
        borderColor: '#1e293b',
        backgroundColor: '#f1f5f9',
      },
    });

    verifyQpdfCheck(workDir, 'signed-visible-cades.pdf', signed);
    const pdfsigOut = verifyWithPdfsig(workDir, 'signed-visible-cades.pdf', signed);
    expect(pdfsigOut).toMatch(/Signature Type:\s*ETSI\.CAdES\.detached/);
    expect(pdfsigOut.match(/Signature Validation: Signature is Valid\./g) ?? []).toHaveLength(1);
    expect(signed.subarray(0, classicPdf.length).equals(classicPdf)).toBe(true);
    expect(signed.toString('latin1')).toContain('/Rect [50 80 270 150]');
    expect(signed.toString('latin1')).toContain('/Subtype /Form');
  });

  it('signs XRef-stream PDF with PEM certificate + encrypted private key and PAdES-BES sha512', async () => {
    const signed = await signPdf(xrefStreamPdf, {
      certificatePem: rsaBundle.certPem,
      privateKeyPem: rsaBundle.encryptedKeyPem,
      passphrase: rsaBundle.passphrase,
      subFilter: 'ETSI.CAdES.detached',
      digestAlgorithm: 'sha512',
    });

    verifyQpdfCheck(workDir, 'signed-xref-pem.pdf', signed);
    const pdfsigOut = verifyWithPdfsig(workDir, 'signed-xref-pem.pdf', signed);
    expect(pdfsigOut).toMatch(/Signing Hash Algorithm:\s*SHA-512/);
    expect(pdfsigOut).toMatch(/Signature Type:\s*ETSI\.CAdES\.detached/);
    expect(pdfsigOut.match(/Signature Validation: Signature is Valid\./g) ?? []).toHaveLength(1);
    expect(signed.subarray(0, xrefStreamPdf.length).equals(xrefStreamPdf)).toBe(true);
  });

  it('co-signs sequentially on both classic-xref and XRef-stream PDFs without invalidating prior signatures', async () => {
    for (const [label, base] of [['classic', classicPdf], ['xrefstm', xrefStreamPdf]] as const) {
      const signed1 = await signPdf(base, {
        p12Base64: rsaBundle.p12Base64,
        passphrase: rsaBundle.passphrase,
        subFilter: 'adbe.pkcs7.detached',
        reason: 'First Review',
      });
      const signed2 = await signPdf(signed1, {
        certificatePem: ecBundle.certPem,
        privateKeyPem: ecBundle.keyPem,
        subFilter: 'ETSI.CAdES.detached',
        digestAlgorithm: 'sha256',
        reason: 'Final Approval',
        visible: { page: 1, x: 300, y: 100, width: 180, height: 60 },
      });

      expect(signed2.subarray(0, signed1.length).equals(signed1)).toBe(true);
      verifyQpdfCheck(workDir, `cosign-${label}.pdf`, signed2);
      const pdfsigOut = verifyWithPdfsig(workDir, `cosign-${label}.pdf`, signed2);
      const validMatches = pdfsigOut.match(/Signature Validation: Signature is Valid\./g) ?? [];
      expect(validMatches).toHaveLength(2);
      expect(signed2.toString('latin1')).toContain('/Reason (First Review)');
      expect(signed2.toString('latin1')).toContain('/Reason (Final Approval)');
    }
  });

  it('detects byte tampering on a signed PDF via pdfsig validation failure', async () => {
    const signed = await signPdf(classicPdf, {
      p12Base64: rsaBundle.p12Base64,
      passphrase: rsaBundle.passphrase,
      reason: 'Original Reason',
    });
    const tampered = Buffer.from(signed);
    const reasonPos = tampered.indexOf('Original Reason');
    expect(reasonPos > 0).toBe(true);
    tampered[reasonPos] = 'X'.charCodeAt(0);
    const pdfsigOut = verifyWithPdfsig(workDir, 'tampered.pdf', tampered);
    expect(pdfsigOut.match(/Signature Validation: Signature is Valid\./g) ?? []).toHaveLength(0);
  });

  it('decrypts encrypted PDFs with open password before signing and refuses wrong/missing passwords', async () => {
    const encrypted = await protectPdf(classicPdf, {
      userPassword: 'open-me-123',
      ownerPassword: 'owner-secret-456',
      keyLength: 256,
    });

    await expect(
      signPdf(encrypted, { p12Base64: rsaBundle.p12NoPassBase64 })
    ).rejects.toThrow(PdfPasswordRequiredError);

    await expect(
      signPdf(encrypted, { p12Base64: rsaBundle.p12NoPassBase64 }, { password: 'open-me-123' })
    ).rejects.toThrow(PdfPermissionDeniedError);

    const signed = await signPdf(
      encrypted,
      { p12Base64: rsaBundle.p12NoPassBase64, reason: 'Signed after decrypt' },
      { password: 'open-me-123', confirmEditRights: true }
    );
    const pdfsigOut = verifyWithPdfsig(workDir, 'signed-decrypted.pdf', signed);
    expect(pdfsigOut.match(/Signature Validation: Signature is Valid\./g) ?? []).toHaveLength(1);
  });

  it('fails closed on bad passphrases, corrupt PKCS#12/PEM, cert/key mismatch, expired cert, and invalid options', async () => {
    await expect(
      signPdf(classicPdf, { p12Base64: rsaBundle.p12Base64, passphrase: 'wrong-passphrase' })
    ).rejects.toThrow(PdfPostprocessError);

    await expect(
      signPdf(classicPdf, { p12Base64: Buffer.from('not-a-valid-p12').toString('base64') })
    ).rejects.toThrow(PdfPostprocessError);

    await expect(
      signPdf(classicPdf, {
        certificatePem: rsaBundle.certPem,
        privateKeyPem: ecBundle.keyPem,
      })
    ).rejects.toThrow(PdfPostprocessError);

    await expect(
      signPdf(classicPdf, {
        certificatePem: expiredBundle.certPem,
        privateKeyPem: expiredBundle.keyPem,
      })
    ).rejects.toThrow(PdfPostprocessError);

    await expect(
      signPdf(classicPdf, {
        p12Base64: expiredBundle.p12Base64,
      })
    ).rejects.toThrow(PdfPostprocessError);

    expect(() => validatePdfSignOptions({})).toThrow(UnsupportedOptionError);
    expect(() =>
      validatePdfSignOptions({
        p12Base64: rsaBundle.p12NoPassBase64,
        certificatePem: rsaBundle.certPem,
        privateKeyPem: rsaBundle.keyPem,
      })
    ).toThrow(UnsupportedOptionError);
    expect(() =>
      validatePdfSignOptions({
        p12Base64: rsaBundle.p12NoPassBase64,
        passphrase: 'line1\nline2',
      })
    ).toThrow(UnsupportedOptionError);
    expect(() =>
      validatePdfSignOptions({
        p12Base64: rsaBundle.p12NoPassBase64,
        subFilter: 'unknown.subfilter',
      })
    ).toThrow(UnsupportedOptionError);
    expect(() =>
      validatePdfSignOptions({
        p12Base64: Buffer.alloc(262_145).toString('base64'),
      })
    ).toThrow(UnsupportedOptionError);
    expect(() =>
      validatePdfSignOptions({
        certificatePem: rsaBundle.certPem.repeat(17),
        privateKeyPem: rsaBundle.keyPem,
      })
    ).toThrow(UnsupportedOptionError);

    await expect(
      signPdf(classicPdf, {
        p12Base64: rsaBundle.p12NoPassBase64,
        visible: { page: 99, x: 10, y: 10, width: 100, height: 40 },
      })
    ).rejects.toThrow(UnsupportedOptionError);
  });

  it('seals signing secrets bound to jobId, redacts secret keys from logs, and never leaves plaintext secrets in sealed state', () => {
    const rawOpts = {
      sign: {
        p12Base64: rsaBundle.p12Base64,
        passphrase: rsaBundle.passphrase,
        subFilter: 'ETSI.CAdES.detached',
      },
      password: 'doc-open-password',
    };

    const sealed = sealPasswordOption(rawOpts, 'job-sign-1') as Record<string, unknown>;
    const serialized = JSON.stringify(sealed);
    expect(serialized).not.toContain(rsaBundle.p12Base64);
    expect(serialized).not.toContain(rsaBundle.passphrase);
    expect(serialized).not.toContain('doc-open-password');
    expect(serialized).toContain('sealedSignCredentials');

    expect(() => openPasswordOption(sealed, 'job-sign-other')).toThrow(SecretSealError);
    expect(openPasswordOption(sealed, 'job-sign-1')).toEqual(rawOpts);

    // Flat sign options with PEM private key also seal cleanly and forbid dual sealed + plaintext tampering
    const flatSealed = sealPasswordOption(
      { certificatePem: rsaBundle.certPem, privateKeyPem: rsaBundle.encryptedKeyPem, passphrase: rsaBundle.passphrase },
      'job-sign-2'
    ) as Record<string, unknown>;
    expect(JSON.stringify(flatSealed)).not.toContain('PRIVATE KEY');
    expect(JSON.stringify(flatSealed)).not.toContain(rsaBundle.passphrase);
    expect(() =>
      openPasswordOption({ ...flatSealed, privateKeyPem: 'injected' }, 'job-sign-2')
    ).toThrow(SecretSealError);
    expect(() => openPasswordOption({ p12Base64: 'YWJj' }, 'job-sign-unsealed')).toThrow(SecretSealError);
    expect(() => openPasswordOption({ sign: { privateKeyPem: 'key-data' } }, 'job-sign-unsealed')).toThrow(SecretSealError);
    expect(() => openPasswordOption({ sign: { passphrase: 'secret' } }, 'job-sign-unsealed')).toThrow(SecretSealError);

    expect(isSecretKey('p12Base64')).toBe(true);
    expect(isSecretKey('pfxBase64')).toBe(true);
    expect(isSecretKey('privateKeyPem')).toBe(true);
    expect(isSecretKey('signingKey')).toBe(true);
    expect(isSecretKey('sealedSignCredentials')).toBe(true);
    const redacted = redactForOutput({
      p12Base64: 'SECRET_P12',
      privateKeyPem: 'SECRET_KEY',
      passphrase: 'SECRET_PW',
      sealedSignCredentials: 'ecj1:abc',
      certificatePem: 'PUBLIC_CERT',
    });
    expect(redacted.p12Base64).toBe('***');
    expect(redacted.privateKeyPem).toBe('***');
    expect(redacted.passphrase).toBe('***');
    expect(redacted.sealedSignCredentials).toBe('***');
    expect(redacted.certificatePem).toBe('PUBLIC_CERT');

    // Signing credentials support up to 512 KiB sealed payloads while default limit remains 64 KiB
    const largeSignBlob = sealJobSecret('X'.repeat(MAX_SEALED_PLAINTEXT_BYTES + 1024), 'job-sign-cap', {
      maxPlaintextBytes: MAX_SIGN_SEALED_PLAINTEXT_BYTES,
    });
    expect(
      unsealJobSecret(largeSignBlob, 'job-sign-cap', { maxPlaintextBytes: MAX_SIGN_SEALED_PLAINTEXT_BYTES }).length
    ).toBe(MAX_SEALED_PLAINTEXT_BYTES + 1024);
    expect(() => sealJobSecret('X'.repeat(MAX_SEALED_PLAINTEXT_BYTES + 1), 'job-sign-cap')).toThrow(SecretSealError);
    expect(() =>
      sealJobSecret('X'.repeat(MAX_SIGN_SEALED_PLAINTEXT_BYTES + 1), 'job-sign-cap', {
        maxPlaintextBytes: MAX_SIGN_SEALED_PLAINTEXT_BYTES,
      })
    ).toThrow(SecretSealError);
    expect(crypto.timingSafeEqual(Buffer.from('ok'), Buffer.from('ok'))).toBe(true);
  });
});
