import { createQueueEngine, type IQueueEngine } from './bullmq-engine';
import type { ConversionJobData, ConversionJobResult, ResourceClass } from '../types';
import { parseVersionedEngineQueueToken, resolveResourceClass } from './resource-class';

/**
 * Leaf registry of conversion queues, kept free of `node-processor` and `graph/scheduler`
 * imports so graph schedulers and `node-jobs` can resolve queues without circular dependencies.
 */
export const conversionQueue: IQueueEngine<ConversionJobData, ConversionJobResult> =
  createQueueEngine<ConversionJobData, ConversionJobResult>('easyconvert-jobs');

export const resourceQueues: Record<ResourceClass, IQueueEngine<ConversionJobData, ConversionJobResult>> = {
  light: createQueueEngine<ConversionJobData, ConversionJobResult>('easyconvert-jobs:light'),
  cpu: createQueueEngine<ConversionJobData, ConversionJobResult>('easyconvert-jobs:cpu'),
  memory: createQueueEngine<ConversionJobData, ConversionJobResult>('easyconvert-jobs:memory'),
  gpu: createQueueEngine<ConversionJobData, ConversionJobResult>('easyconvert-jobs:gpu'),
};

export const allConversionQueues: readonly IQueueEngine<ConversionJobData, ConversionJobResult>[] = [
  conversionQueue,
  resourceQueues.light,
  resourceQueues.cpu,
  resourceQueues.memory,
  resourceQueues.gpu,
];

const MAX_VERSIONED_ENGINE_QUEUES = 32;
const versionedEngineQueues = new Map<string, IQueueEngine<ConversionJobData, ConversionJobResult>>();

export function forwardQueueEvents(q: IQueueEngine<ConversionJobData, ConversionJobResult>): void {
  q.on('waiting', (job) => {
    conversionQueue.emit('waiting', job);
  });
  q.on('progress', (job, progress) => {
    conversionQueue.emit('progress', job, progress);
  });
  q.on('completed', (job, result) => {
    conversionQueue.emit('completed', job, result);
  });
  q.on('failed', (job, err) => {
    conversionQueue.emit('failed', job, err);
  });
  q.on('cancelled', (job) => {
    conversionQueue.emit('cancelled', job);
  });
}

export function secondaryConversionQueues(): IQueueEngine<ConversionJobData, ConversionJobResult>[] {
  return [...Object.values(resourceQueues), ...versionedEngineQueues.values()];
}

/**
 * Returns or creates the queue engine for an explicit versioned engine lane (`easyconvert-jobs:engine:<id>@<ver>`).
 * Returns null if `tokenOrQueueName` is not a valid versioned engine queue identifier or the cache cap is reached.
 */
export function getVersionedEngineQueue(
  tokenOrQueueName: string
): IQueueEngine<ConversionJobData, ConversionJobResult> | null {
  const parsed = parseVersionedEngineQueueToken(tokenOrQueueName);
  if (!parsed) return null;
  const existing = versionedEngineQueues.get(parsed.queueName);
  if (existing) return existing;
  if (versionedEngineQueues.size >= MAX_VERSIONED_ENGINE_QUEUES) return null;
  const created = createQueueEngine<ConversionJobData, ConversionJobResult>(parsed.queueName);
  forwardQueueEvents(created);
  versionedEngineQueues.set(parsed.queueName, created);
  return created;
}

/**
 * Returns the queue engine designated for the given resource class.
 */
export function getQueueForResourceClass(
  resourceClass: ResourceClass
): IQueueEngine<ConversionJobData, ConversionJobResult> {
  return resourceQueues[resourceClass] || conversionQueue;
}

/**
 * Resolves the appropriate resource queue for a conversion job based on formats, size, and options.
 */
export function getQueueForJob(
  jobData: Partial<ConversionJobData>
): IQueueEngine<ConversionJobData, ConversionJobResult> {
  if (jobData.resourceClass && resourceQueues[jobData.resourceClass]) {
    return resourceQueues[jobData.resourceClass];
  }
  const resClass = resolveResourceClass(
    jobData.sourceFormat || '',
    jobData.targetFormat || '',
    jobData.fileSize,
    jobData.options
  );
  return resourceQueues[resClass] || conversionQueue;
}
