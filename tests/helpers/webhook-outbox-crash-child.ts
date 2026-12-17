import Redis from 'ioredis';
import { DistributedBullMQAdapter } from '../../src/lib/queue/bullmq-engine';
import { webhookDispatcher } from '../../src/lib/api-keys/webhook-dispatcher';
import type { ConversionJobData, ConversionJobResult } from '../../src/lib/types';

/**
 * Child process of the outbox crash tests. It kills itself with SIGKILL at the first step that follows the atomic Redis
 * call under test, so the parent can prove that the job state and its outbox record were stored by that one call and that a
 * fresh process recovers the event. Modes:
 * - `completed`: the completion script ran; the webhook queue is unreachable and the kill lands in the queueing attempt.
 * - `created`: the add script ran; the kill lands at the `waiting` event, the first step after the job is stored.
 * - `stalled`: the stalled sweep failed the job; the kill lands before the sweep moves the job to the dead letters.
 */
type CrashMode = 'completed' | 'created' | 'stalled';

const WEBHOOK_DATA = {
  originalFilename: 'crash.txt',
  sourceFormat: 'txt',
  targetFormat: 'pdf',
  fileSize: 4,
  options: {},
  userId: 'user_outbox_crash',
  webhookUrl: 'https://hooks.example.com/crash',
  webhookSecret: 'whsec_crash',
};

function killSelf(): never {
  process.kill(process.pid, 'SIGKILL');
  throw new Error('the process survived SIGKILL');
}

async function main(): Promise<void> {
  const [redisUrl, keyPrefix, queueName, jobId, mode = 'completed'] = process.argv.slice(2);
  const client = new Redis(redisUrl, { maxRetriesPerRequest: 1 });
  const adapter = new DistributedBullMQAdapter<ConversionJobData, ConversionJobResult>(queueName, { redisClient: client, keyPrefix });
  const crashMode = mode as CrashMode;

  if (crashMode === 'created') {
    adapter.on('waiting', killSelf);
    await adapter.add('convert', { jobId, ...WEBHOOK_DATA }, { jobId, attempts: 2, recordCreatedWebhook: true });
    process.exit(2);
  }

  await adapter.add('convert', { jobId, ...WEBHOOK_DATA }, { jobId, attempts: crashMode === 'stalled' ? 1 : 2 });
  const popped = await adapter._popNextWaiting();
  if (!popped) throw new Error('the crash-test job could not be popped');

  if (crashMode === 'stalled') {
    // The attempt's worker is gone: no heartbeat is left, so the sweep fails the job (its one attempt is spent).
    await client.del(`${keyPrefix}{${queueName}}:heartbeat:${jobId}`);
    (adapter as unknown as { moveToDlq: () => never }).moveToDlq = killSelf;
    await adapter._recoverStalledJobs();
    process.exit(2);
  }

  popped.attemptsMade = 1;
  Object.defineProperty(webhookDispatcher, 'enqueueDelivery', {
    configurable: true,
    value: () => {
      process.kill(process.pid, 'SIGKILL');
      return new Promise(() => undefined);
    },
  });
  await adapter._onJobCompleted(popped, {
    jobId,
    status: 'completed',
    resultKey: 'results/crash/out.pdf',
    downloadUrl: '/api/storage/file/results/crash/out.pdf',
    filename: 'out.pdf',
    mimeType: 'application/pdf',
    size: 1,
    durationMs: 1,
  });
  process.exit(2);
}

void main();
