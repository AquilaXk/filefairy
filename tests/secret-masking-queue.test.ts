import dns from 'node:dns';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Dispatcher } from 'undici';
import { Queue, Worker, type Job } from '../src/lib/queue/bullmq-engine';
import {
  NESTED_PASSWORD_CONTAINERS,
  openPasswordOption,
  sealJobDataSecrets,
  sealPasswordOption,
} from '../src/lib/queue/option-secrets';
import { SecretSealError } from '../src/lib/security/job-secret-seal';
import { parseToolOptions, type WebTool } from '../src/lib/tools/web-tools';
import { graphScheduler, InMemoryGraphScheduler, type JobGraph } from '../src/lib/queue/graph';
import { graphNodeJobId, sealGraph } from '../src/lib/queue/graph/node-jobs';
import { processGraphNodeJob } from '../src/lib/queue/graph/node-executor';
import { sealGraphNode } from '../src/lib/queue/graph/sealed-nodes';
import type { GraphNode } from '../src/lib/queue/graph/types';
import { webhookDispatcher } from '../src/lib/api-keys/webhook-dispatcher';
import type { IStorageBackend } from '../src/lib/storage/types';
import type { ConversionJobData, ConversionJobResult } from '../src/lib/types';
import { signCustomerRequest, startCustomerStorage, EMPTY_PAYLOAD_SHA256, type CustomerStorage } from './helpers/byos-customer-storage';

/**
 * Logs, error messages, failure reasons, stack traces and dead-letter entries are all places a
 * secret can be printed by accident (a remote that echoes a URL, an SDK that quotes a request).
 * Each surface must show the masked form. Goldens are hand-written from the masking contract.
 */
const connection = vi.hoisted(() => ({ current: null as Dispatcher | null }));
vi.mock('../src/lib/security/ssrf', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/security/ssrf')>();
  const { Dispatcher: BaseDispatcher } = await import('undici');
  class ForwardingDispatcher extends BaseDispatcher {
    override dispatch(opts: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandlers): boolean {
      if (!connection.current) {
        throw new Error('test did not install a dispatcher');
      }
      return connection.current.dispatch(opts, handler);
    }
  }
  return { ...actual, createSsrfSafeAgent: vi.fn(() => new ForwardingDispatcher()) };
});

const PUBLIC_IP = '93.184.215.14';
const PASSWORD = 'pw-4e8a1c7d93b2';
const SIGNATURE = 'sig-b91f0a6d3c85e247';
const BEARER = 'bt-77c20e5b1a94d6f3';
const WEBHOOK_SECRET = 'whsec-2d61f9b08e3a47c5';
const SECRETS = [PASSWORD, SIGNATURE, BEARER, WEBHOOK_SECRET];
const LEAKY = `upstream rejected https://deploy:${PASSWORD}@h.example/obj?X-Amz-Signature=${SIGNATURE} with Authorization: Bearer ${BEARER}`;
const MASKED = 'upstream rejected https://***@h.example/obj?*** with Authorization: ***';
const CONSOLE_METHODS = ['log', 'info', 'warn', 'error', 'debug'] as const;
const WAIT_MS = 5_000;

const consoleOutput: string[] = [];

function expectNoSecrets(label: string, text: string): void {
  for (const secret of SECRETS) {
    expect(text.includes(secret), `${label} leaks "${secret}"`).toBe(false);
  }
}

function uniqueId(label: string): string {
  return `${label}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

beforeEach(() => {
  consoleOutput.length = 0;
  for (const method of CONSOLE_METHODS) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      consoleOutput.push(args.map((a) => (a instanceof Error ? `${a.message}\n${a.stack}` : String(a))).join(' '));
    });
  }
  vi.spyOn(dns.promises, 'lookup').mockImplementation((async () => [{ address: PUBLIC_IP, family: 4 }]) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  connection.current = null;
});

describe('job logs', () => {
  it('mask URL userinfo, query strings and bearer tokens in a log row', async () => {
    const queue = new Queue<{ n: number }, string>(uniqueId('mask-log'));
    const job = await queue.add('t', { n: 1 });
    await job.log(`calling ${LEAKY}`);
    expect(job.logs).toHaveLength(1);
    expect(job.logs[0]).toMatch(new RegExp(`^\\[\\d{4}-\\d{2}-\\d{2}T[\\d:.]+Z\\] calling ${escapeRegExp(MASKED)}$`));
  });
});

function escapeRegExp(text: string): string {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

describe('failed jobs', () => {
  it('mask the failure reason, stack trace, failed event, dead-letter entry and console output', async () => {
    const queue = new Queue<Record<string, unknown>, string>(uniqueId('mask-fail'));
    const worker = new Worker<Record<string, unknown>, string>(
      [queue],
      async () => {
        throw new Error(LEAKY);
      },
      { concurrency: 1 }
    );
    const failedError = new Promise<Error>((resolve) => worker.once('failed', (_job, err: Error) => resolve(err)));
    const job = await queue.add(
      'convert',
      { webhookSecret: WEBHOOK_SECRET, graphNode: { op: 'import.url', headers: { Authorization: `Bearer ${BEARER}` } } },
      { attempts: 1 }
    );

    const err = await Promise.race([
      failedError,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('job did not fail')), WAIT_MS)),
    ]);
    await worker.close();

    expect(job.failedReason).toBe(MASKED);
    expect(err.message).toBe(MASKED);
    expectNoSecrets('stack trace', job.stacktrace.join('\n'));
    expectNoSecrets('error stack', err.stack ?? '');
    expectNoSecrets('job logs', job.logs.join('\n'));

    const entries = await queue.getDlqEntries!();
    expect(entries).toHaveLength(1);
    expect(entries[0].failedReason).toBe(MASKED);
    expect(entries[0].data).toEqual({
      webhookSecret: '***',
      graphNode: { op: 'import.url', headers: '***' },
    });
    expectNoSecrets('dead-letter entry', JSON.stringify(entries[0]));
    expectNoSecrets('console output', consoleOutput.join('\n'));
  });
});

describe('graph scheduler failures', () => {
  it('mask the node error, the graph failure reason and the failed webhook payload', async () => {
    const graphId = uniqueId('mask-sched');
    const scheduler = new InMemoryGraphScheduler();
    const graph: JobGraph = {
      failurePolicy: 'fail_fast',
      nodes: {
        in: { op: 'import.upload', storageKey: 'uploads/x/in.csv' },
        out: { op: 'export.internal', input: 'in' },
      },
    };
    const dispatch = vi.spyOn(webhookDispatcher, 'enqueueDelivery').mockResolvedValue({ id: 'job_spy' } as never);
    await scheduler.initGraph(graphId, sealGraph(graphId, graph), {
      ownerUserId: 'user-mask',
      webhookUrl: 'https://hooks.example/h',
      webhookSecret: WEBHOOK_SECRET,
    });

    await scheduler.onNodeFailed(graphId, 'in', LEAKY);

    const state = await scheduler.getGraphState(graphId);
    expect(state?.failedReason).toBe(MASKED);
    expect(state?.nodes.in.error).toBe(MASKED);
    // The state keeps the webhook signing secret to dispatch with; the API view masks it (see the route tests).
    expectNoSecrets('graph state', JSON.stringify({ failedReason: state?.failedReason, nodes: state?.nodes }));
    expect(dispatch.mock.calls.map((call) => call[1])).toEqual(['job.created', 'graph.failed']);
    const failedCall = dispatch.mock.calls[1];
    expect(failedCall[2]).toMatchObject({ jobId: graphId, status: 'failed', error: MASKED });
    expectNoSecrets('job.created webhook payload', JSON.stringify(dispatch.mock.calls[0][2]));
    expectNoSecrets('webhook payload', JSON.stringify(failedCall[2]));
  });
});

describe('graph node worker', () => {
  let customer: CustomerStorage;

  beforeEach(async () => {
    customer = await startCustomerStorage();
    connection.current = customer.agent;
  });

  afterEach(async () => {
    await customer.close();
  });

  it('rethrows a masked error and reports a masked failure to the scheduler', async () => {
    customer.stub.objects.set('in/a.csv', { body: Buffer.from('a,b\n1,2\n'), contentType: 'text/csv', etag: '"x"' });
    const auth = signCustomerRequest('GET', 'in/a.csv', EMPTY_PAYLOAD_SHA256);
    const jobId = graphNodeJobId('g_mask_worker', 'in');
    const node = sealGraphNode({ op: 'import.url', url: auth.url, headers: auth.headers } as GraphNode, jobId);
    const job = {
      id: jobId,
      data: { graphId: 'g_mask_worker', graphNodeId: 'in', userId: 'user_mask_import_owner', graphNode: node, inputArtifacts: [], options: {} },
      opts: { attempts: 1, timeout: 60_000 },
      attemptsMade: 1,
      signal: new AbortController().signal,
      log: async () => {},
      updateProgress: async () => {},
    } as unknown as Job<ConversionJobData, ConversionJobResult>;
    // The storage backend fails the way an SDK would: quoting the request it was asked to make.
    const storage = {
      providerName: 'test-failing',
      saveObjectFromStream: async (_key: string, stream: NodeJS.ReadableStream) => {
        stream.resume();
        throw new Error(LEAKY);
      },
    } as unknown as IStorageBackend;
    const onNodeFailed = vi.spyOn(graphScheduler, 'onNodeFailed').mockResolvedValue({} as never);

    let thrown: Error | undefined;
    try {
      await processGraphNodeJob(job, undefined, storage);
    } catch (err) {
      thrown = err as Error;
    }

    expect(thrown?.message).toBe(MASKED);
    expectNoSecrets('thrown stack', thrown?.stack ?? '');
    expect(onNodeFailed).toHaveBeenCalledWith('g_mask_worker', 'in', MASKED);
  });
});

describe('nested PDF open passwords in queued tool options', () => {
  const NESTED_OPEN_PW = 'nested-pdf-open-pw-83921';
  const SIGN_PASSPHRASE = 'sign-passphrase-44109';
  const SIGN_P12 = 'MIIFakePkcs12SecretPayload9981';

  const toolFixtures: Array<{ tool: WebTool; container: (typeof NESTED_PASSWORD_CONTAINERS)[number]; raw: Record<string, unknown> }> = [
    { tool: 'unlock', container: 'unlock', raw: { unlock: { password: NESTED_OPEN_PW, confirmEditRights: true } } },
    {
      tool: 'sign-pdf',
      container: 'sign',
      raw: { sign: { p12Base64: SIGN_P12, passphrase: SIGN_PASSPHRASE, password: NESTED_OPEN_PW, confirmEditRights: true } },
    },
    {
      tool: 'redact-pdf',
      container: 'redact',
      raw: { redact: { patterns: ['SSN'], password: NESTED_OPEN_PW, confirmEditRights: true } },
    },
    {
      tool: 'edit-metadata',
      container: 'metadata',
      raw: { metadata: { set: { Title: 'Locked' }, password: NESTED_OPEN_PW, confirmEditRights: true } },
    },
    {
      tool: 'watermark',
      container: 'watermark',
      raw: { watermark: { text: 'SECRET', password: NESTED_OPEN_PW, confirmEditRights: true } },
    },
    {
      tool: 'extract-pages',
      container: 'extractPages',
      raw: { extractPages: { pages: '1', password: NESTED_OPEN_PW, confirmEditRights: true } },
    },
    {
      tool: 'delete-pages',
      container: 'deletePages',
      raw: { deletePages: { pages: '2', password: NESTED_OPEN_PW, confirmEditRights: true } },
    },
  ];

  it('seals reorder-pages password in both parsed web-tool options and direct nested reorder options (F-01)', () => {
    const parsed = parseToolOptions(
      'reorder-pages',
      JSON.stringify({ reorder: { order: '2,1', password: NESTED_OPEN_PW, confirmEditRights: true } })
    );
    const jobId = 'job_nested_reorder_pages';
    const sealed = sealPasswordOption(parsed, jobId);
    expect(JSON.stringify(sealed)).not.toContain(NESTED_OPEN_PW);
    const opened = openPasswordOption(sealed, jobId) as Record<string, unknown>;
    expect(opened.password).toBe(NESTED_OPEN_PW);
    expect(() => openPasswordOption(sealed, `${jobId}_wrong`)).toThrow(SecretSealError);

    // Direct caller passing options.reorder.password through sealJobDataSecrets must also seal it.
    const sealedJob = sealJobDataSecrets(
      {
        jobId,
        originalFilename: 'locked.pdf',
        sourceFormat: 'pdf',
        targetFormat: 'pdf',
        fileSize: 100,
        options: { reorder: { order: '2,1', password: NESTED_OPEN_PW } } as never,
        toolJob: {
          tool: 'reorder-pages',
          options: { reorder: { order: '2,1', password: NESTED_OPEN_PW }, password: NESTED_OPEN_PW },
          storedRefs: [],
        },
      },
      jobId
    );
    expect(JSON.stringify(sealedJob)).not.toContain(NESTED_OPEN_PW);
    const reopenedTool = openPasswordOption(sealedJob.toolJob?.options, jobId) as {
      password?: string;
      reorder?: { password?: string; order?: string };
    };
    expect(reopenedTool.password).toBe(NESTED_OPEN_PW);
    expect(reopenedTool.reorder?.password).toBe(NESTED_OPEN_PW);
  });

  it.each(toolFixtures)(
    'seals top-level and nested $container.password for $tool and round-trips cleanly via openPasswordOption',
    ({ tool, container, raw }) => {
      const parsed = parseToolOptions(tool, JSON.stringify(raw));
      const jobId = `job_nested_${tool}`;
      const sealed = sealPasswordOption(parsed, jobId);
      const serialized = JSON.stringify(sealed);

      expect(serialized).not.toContain(NESTED_OPEN_PW);
      expect(serialized).not.toContain(SIGN_PASSPHRASE);
      expect(serialized).not.toContain(SIGN_P12);

      const opened = openPasswordOption(sealed, jobId) as Record<string, Record<string, unknown> | unknown>;
      expect(opened.password).toBe(NESTED_OPEN_PW);
      expect((opened[container] as Record<string, unknown>).password).toBe(NESTED_OPEN_PW);
      if (tool === 'sign-pdf') {
        expect((opened.sign as Record<string, unknown>).p12Base64).toBe(SIGN_P12);
        expect((opened.sign as Record<string, unknown>).passphrase).toBe(SIGN_PASSPHRASE);
      }

      expect(() => openPasswordOption(sealed, `${jobId}_wrong`)).toThrow(SecretSealError);
    }
  );

  it.each(NESTED_PASSWORD_CONTAINERS)(
    'fails closed with UNSEALED_SECRET when %s carries an unsealed plaintext password',
    (container) => {
      try {
        openPasswordOption({ [container]: { password: NESTED_OPEN_PW } }, 'job_unsealed_nested');
        expect.unreachable(`Expected UNSEALED_SECRET for ${container}`);
      } catch (err) {
        expect(err).toBeInstanceOf(SecretSealError);
        expect((err as SecretSealError).code).toBe('UNSEALED_SECRET');
      }

      const sealedOnce = sealPasswordOption({ [container]: { password: NESTED_OPEN_PW } }, 'job_both_nested') as Record<
        string,
        Record<string, unknown>
      >;
      const mixed = { [container]: { ...sealedOnce[container], password: NESTED_OPEN_PW } };
      try {
        openPasswordOption(mixed, 'job_both_nested');
        expect.unreachable(`Expected UNSEALED_SECRET for mixed ${container}`);
      } catch (err) {
        expect(err).toBeInstanceOf(SecretSealError);
        expect((err as SecretSealError).code).toBe('UNSEALED_SECRET');
      }
    }
  );
});
