import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { GET as getOpenApiSpec } from '../src/app/api/openapi.json/route';
import { POST as createJob } from '../src/app/api/v1/jobs/route';
import { GET as readJob } from '../src/app/api/v1/jobs/[id]/route';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { ConversionOptionsSchema } from '../src/lib/api/contracts/schemas';
import { validateOrProblem } from '../src/lib/api/contracts/validate';
import { userStore } from '../src/lib/auth/user-store';
import { validateJobGraph } from '../src/lib/jobs/graph';
import { NAMED_TASK_OPERATIONS } from '../src/lib/jobs/named-tasks';
import { Worker } from '../src/lib/queue/bullmq-engine';
import { allConversionQueues, attachJobLifecycleListeners } from '../src/lib/queue/conversion-queue';
import type { ConversionEnginePort } from '../src/lib/queue/engine-port';
import { graphScheduler } from '../src/lib/queue/graph';
import { findSealedSecretProblems } from '../src/lib/queue/graph/sealed-nodes';
import { processNodeJob } from '../src/lib/queue/node-processor';
import { MAX_SIGN_SEALED_PLAINTEXT_BYTES } from '../src/lib/security/job-secret-seal';
import { s3Storage } from '../src/lib/storage/s3-storage';
import { InMemoryTusSessionStore, setTusSessionStore } from '../src/lib/storage/tus-engine';
import type { ConversionJobData, ConversionJobResult } from '../src/lib/types';

const WAIT = { timeout: 25_000, interval: 50 };

const stubEngine: ConversionEnginePort = {
  name: 'stub',
  async convert() {
    throw new Error('Stub convert should not run in pdf.redact -> pdf.sign graph test');
  },
};

describe('pdf.sign and pdf.redact API, OpenAPI, SDK, and queue integration', () => {
  let workDir: string;
  let p12Base64: string;
  let passphrase: string;
  let samplePdf: Buffer;
  let worker: Worker<ConversionJobData, ConversionJobResult> | undefined;
  const tusStore = new InMemoryTusSessionStore();

  beforeAll(async () => {
    setTusSessionStore(tusStore);
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-pdf-api-test-'));
    passphrase = 'api-sign-secret-77';
    const keyPath = path.join(workDir, 'key.pem');
    const certPath = path.join(workDir, 'cert.pem');
    const p12Path = path.join(workDir, 'cred.p12');
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyPath, '-out', certPath, '-days', '30',
      '-subj', '/CN=API Integration Signer',
    ], { stdio: 'pipe' });
    execFileSync('openssl', [
      'pkcs12', '-export', '-inkey', keyPath, '-in', certPath, '-out', p12Path, '-passout', `pass:${passphrase}`,
    ], { stdio: 'pipe' });
    p12Base64 = fs.readFileSync(p12Path).toString('base64');

    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([612, 792]);
    page.drawText('Holder: bob.private@example.org SSN 123-45-6789 Authorized', { x: 50, y: 720, size: 12, font });
    samplePdf = Buffer.from(await doc.save({ useObjectStreams: true }));
  });

  afterEach(async () => {
    await worker?.close();
    worker = undefined;
  });

  afterAll(() => {
    setTusSessionStore(null);
    if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
  });

  it('publishes pdf.sign / pdf.redact in OpenAPI 3.1, Ajv contracts, named tasks, and TypeScript/Python SDKs', async () => {
    expect(NAMED_TASK_OPERATIONS).toContain('pdf.sign');
    expect(NAMED_TASK_OPERATIONS).toContain('pdf.redact');

    const spec = await (await getOpenApiSpec()).json();
    expect(spec.components.schemas.PdfSignOptions).toBeTruthy();
    expect(spec.components.schemas.PdfRedactOptions).toBeTruthy();
    expect(spec.components.schemas.ConversionOptions.properties.sign.additionalProperties).toBe(false);
    expect(spec.components.schemas.ConversionOptions.properties.redact.additionalProperties).toBe(false);

    const validSign = validateOrProblem(ConversionOptionsSchema, {
      sign: { p12Base64, passphrase, subFilter: 'ETSI.CAdES.detached', digestAlgorithm: 'sha256' },
    });
    expect(validSign.ok).toBe(true);

    const unknownSignField = validateOrProblem(ConversionOptionsSchema, {
      sign: { p12Base64, unexpectedFlag: true },
    });
    expect(unknownSignField.ok).toBe(false);

    const validRedact = validateOrProblem(ConversionOptionsSchema, {
      redact: { preset: 'pii', mode: 'auto', stripMetadata: true, dpi: 200 },
    });
    expect(validRedact.ok).toBe(true);

    const invalidRedactDpi = validateOrProblem(ConversionOptionsSchema, {
      redact: { preset: 'pii', dpi: 72 },
    });
    expect(invalidRedactDpi.ok).toBe(false);

    // Generated TypeScript & Python SDKs carry the new schema models
    const tsTypes = fs.readFileSync(path.resolve(process.cwd(), 'sdk/typescript/src/generated/schema.d.ts'), 'utf8');
    expect(tsTypes).toContain('PdfSignOptions');
    expect(tsTypes).toContain('PdfRedactOptions');
    expect(fs.existsSync(path.resolve(process.cwd(), 'sdk/python/filefairy/_generated/models/pdf_sign_options.py'))).toBe(true);
    expect(fs.existsSync(path.resolve(process.cwd(), 'sdk/python/filefairy/_generated/models/pdf_redact_options.py'))).toBe(true);
  });

  it('validates graph nodes fail-closed for non-PDF inputs, bad options, and oversized signing payloads', () => {
    const nonPdf = validateJobGraph({
      failurePolicy: 'fail_fast',
      nodes: {
        up: { op: 'import.upload', storageKey: 'uploads/photo.png' },
        sign: { op: 'pdf.sign', input: 'up', options: { sign: { p12Base64 } } },
        out: { op: 'export.internal', input: 'sign' },
      },
    });
    expect(nonPdf.valid).toBe(false);
    expect(nonPdf.errors.some((e) => e.code === 'INCOMPATIBLE_FORMAT_CONVERSION')).toBe(true);

    const emptyRedact = validateJobGraph({
      failurePolicy: 'fail_fast',
      nodes: {
        up: { op: 'import.upload', storageKey: 'uploads/doc.pdf' },
        redact: { op: 'pdf.redact', input: 'up', options: { redact: {} } },
        out: { op: 'export.internal', input: 'redact' },
      },
    });
    expect(emptyRedact.valid).toBe(false);
    expect(emptyRedact.errors.some((e) => e.code === 'INVALID_NODE_OPTIONS')).toBe(true);

    const validGraph = validateJobGraph({
      failurePolicy: 'fail_fast',
      nodes: {
        up: { op: 'import.upload', storageKey: 'uploads/doc.pdf' },
        redact: { op: 'pdf.redact', input: 'up', options: { redact: { preset: 'pii' } } },
        sign: { op: 'pdf.sign', input: 'redact', options: { sign: { p12Base64, passphrase } } },
        out: { op: 'export.internal', input: 'sign' },
      },
    });
    expect(validGraph.valid).toBe(true);
    expect(validGraph.inferredOutputFormats?.sign).toBe('pdf');

    const oversizedProblems = findSealedSecretProblems({
      op: 'pdf.sign',
      options: { sign: { p12Base64: 'A'.repeat(MAX_SIGN_SEALED_PLAINTEXT_BYTES + 10) } },
    });
    expect(oversizedProblems.length).toBeGreaterThan(0);
  });

  it('executes named-task pdf/redact -> pdf/sign pipeline via POST /api/v1/jobs with sealed credentials and verified output', async () => {
    const email = `signredact-${Date.now()}-${crypto.randomBytes(4).toString('hex')}@api.test`;
    const user = await userStore.createUser({ emailVerified: true, email, name: 'SignRedact', tier: 'paid' });
    const { secretKey } = await redisKeyStore.generateApiKey(user.id, 'sign-redact', { scopes: ['convert:write', 'convert:read'] });
    const auth = `Bearer ${secretKey}`;

    const uploadId = `tus_${Date.now()}_${crypto.randomBytes(8).toString('hex')}`;
    const uploadKey = `uploads/${user.id}/${Date.now()}-secret.pdf`;
    await s3Storage.saveObject(uploadKey, samplePdf, 'application/pdf', 'secret.pdf', 3600_000);
    await tusStore.saveSession({
      id: uploadId,
      uploadLength: samplePdf.length,
      uploadOffset: samplePdf.length,
      metadata: '',
      parsedMetadata: {},
      key: uploadKey,
      filename: 'secret.pdf',
      mimeType: 'application/pdf',
      ownerUserId: user.id,
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      completed: true,
    });

    const postRes = await createJob(
      new NextRequest('http://localhost/api/v1/jobs', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: auth },
        body: JSON.stringify({
          tasks: {
            up: { operation: 'import/upload', upload_id: uploadId },
            redact: {
              operation: 'pdf.redact',
              input: 'up',
              options: { redact: { preset: 'pii', mode: 'stream' } },
            },
            sign: {
              operation: 'pdf.sign',
              input: 'redact',
              options: {
                sign: {
                  p12Base64,
                  passphrase,
                  subFilter: 'ETSI.CAdES.detached',
                  reason: 'Pipeline release',
                },
              },
            },
            out: { operation: 'export/url', input: 'sign' },
          },
        }),
      })
    );
    expect(postRes.status).toBe(202);
    const created = await postRes.json();

    // Persisted scheduler state must hold sealedSignCredentials, never plaintext key material or passphrase
    const queuedState = await graphScheduler.getGraphState(created.jobId);
    const serializedState = JSON.stringify(queuedState);
    expect(serializedState).toContain('sealedSignCredentials');
    expect(serializedState).not.toContain(p12Base64);
    expect(serializedState).not.toContain(passphrase);

    // Start worker AFTER verifying sealed state so queue persistence was observed before unsealing
    worker = new Worker<ConversionJobData, ConversionJobResult>(
      [...allConversionQueues] as never,
      (job) => processNodeJob(job, stubEngine),
      { concurrency: 1 }
    );
    attachJobLifecycleListeners(worker);

    await vi.waitFor(
      async () => expect(['completed', 'failed', 'cancelled']).toContain((await graphScheduler.getGraphState(created.jobId))?.status),
      WAIT
    );

    const statusRes = await readJob(new NextRequest(`http://localhost/api/v1/jobs/${created.jobId}`, { headers: { authorization: auth } }), {
      params: Promise.resolve({ id: created.jobId }),
    });
    expect(statusRes.status).toBe(200);
    const body = await statusRes.json();
    expect(body.status).toBe('completed');
    expect(body.tasks.redact.status).toBe('completed');
    expect(body.tasks.sign.status).toBe('completed');

    const fileUrl = body.tasks.out.result.files[0].downloadUrl as string;
    const outputKey = decodeURIComponent(fileUrl.slice('/api/storage/file/'.length));
    const storedOutput = await s3Storage.getObject(outputKey);
    expect(storedOutput).toBeTruthy();

    const outPdfPath = path.join(workDir, 'e2e-final.pdf');
    fs.writeFileSync(outPdfPath, storedOutput!.buffer);
    execFileSync('qpdf', ['--check', outPdfPath], { stdio: 'pipe' });
    const sigOut = execFileSync('pdfsig', ['-nocert', outPdfPath], { encoding: 'utf8' });
    expect(sigOut).toContain('ETSI.CAdES.detached');
    expect(sigOut).toContain('Signature Validation: Signature is Valid.');

    const extracted = execFileSync('pdftotext', [outPdfPath, '-'], { encoding: 'utf8' });
    expect(extracted).not.toContain('bob.private@example.org');
    expect(extracted).not.toContain('123-45-6789');
    expect(extracted).toContain('Holder:');
    expect(extracted).toContain('Authorized');
  }, 35_000);
});
