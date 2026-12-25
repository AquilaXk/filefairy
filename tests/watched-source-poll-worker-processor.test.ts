import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JobCancelledError, type Job } from '../src/lib/queue/bullmq-engine';
import { processQueuedWatchedSourcePoll } from '../src/lib/queue/node-processor';
import { presetStore, PresetStoreUnavailableError } from '../src/lib/presets';
import type { ConversionJobData, ConversionJobResult } from '../src/lib/types';
import {
  watchedSourceStore,
  WatchedSourceStoreUnavailableError,
} from '../src/lib/watched-sources';
import { spyOnServerLog } from './helpers/log-capture';

function pollJob(options: {
  userId?: string | null;
  signal?: AbortSignal;
  watchedSourceId?: string;
} = {}): Job<ConversionJobData, ConversionJobResult> {
  const userId = options.userId === undefined ? 'user_poll_owner' : options.userId;
  const data = {
    jobId: 'job_poll_worker_test',
    originalFilename: 'watched-source',
    sourceFormat: 'json',
    targetFormat: 'json',
    fileSize: 0,
    options: {},
    watchedSourcePoll: { watchedSourceId: options.watchedSourceId ?? 'ws_00000000000000000000000000000001' },
    ...(userId === null ? {} : { userId }),
  };
  return {
    id: 'job_poll_worker_test',
    data,
    signal: options.signal ?? new AbortController().signal,
  } as unknown as Job<ConversionJobData, ConversionJobResult>;
}

describe('processQueuedWatchedSourcePoll', () => {
  beforeEach(() => {
    watchedSourceStore.setRedisClient(null);
    watchedSourceStore.resetStore();
    presetStore.setRedisClient(null);
    presetStore.resetStore();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    watchedSourceStore.setRedisClient(null);
    watchedSourceStore.resetStore();
    presetStore.setRedisClient(null);
    presetStore.resetStore();
  });

  it('rejects a poll job that has no owner', async () => {
    await expect(processQueuedWatchedSourcePoll(pollJob({ userId: null }))).rejects.toThrow(
      'Watched source poll job is missing its owner.'
    );
  });

  it('returns the local poll result as an ok outcome', async () => {
    vi.spyOn(watchedSourceStore, 'get').mockResolvedValueOnce(null);
    const result = await processQueuedWatchedSourcePoll(pollJob());
    expect(result).toEqual({
      jobId: 'job_poll_worker_test',
      status: 'completed',
      resultKey: '',
      downloadUrl: '',
      filename: 'watched-source',
      mimeType: 'application/json',
      size: 0,
      durationMs: expect.any(Number),
      watchedSourcePoll: { kind: 'ok', result: null },
    });
  });

  it('rethrows a JobCancelledError instead of reporting a failed poll', async () => {
    const cancelled = new JobCancelledError('worker is shutting down');
    vi.spyOn(watchedSourceStore, 'get').mockRejectedValueOnce(cancelled);
    await expect(processQueuedWatchedSourcePoll(pollJob())).rejects.toBe(cancelled);
  });

  it('rethrows an ordinary poll failure when the job signal was aborted mid-poll', async () => {
    const controller = new AbortController();
    vi.spyOn(watchedSourceStore, 'get').mockImplementationOnce(async () => {
      controller.abort(new Error('client closed'));
      throw new Error('lookup interrupted');
    });
    await expect(
      processQueuedWatchedSourcePoll(pollJob({ signal: controller.signal }))
    ).rejects.toThrow('lookup interrupted');
  });

  it('rethrows the abort reason when the job is aborted while the stored poll result resolves', async () => {
    const controller = new AbortController();
    const abortReason = new Error('deadline reached during poll');
    vi.spyOn(watchedSourceStore, 'get').mockImplementationOnce(async () => {
      controller.abort(abortReason);
      return null;
    });
    await expect(
      processQueuedWatchedSourcePoll(pollJob({ signal: controller.signal }))
    ).rejects.toBe(abortReason);
  });

  it('maps watched-source and preset store outages to unavailable outcomes', async () => {
    const outages = [
      new WatchedSourceStoreUnavailableError('Watched source store is down'),
      new PresetStoreUnavailableError('Preset store is down'),
    ];
    for (const outage of outages) {
      const getSpy = vi.spyOn(watchedSourceStore, 'get').mockRejectedValueOnce(outage);
      const result = await processQueuedWatchedSourcePoll(pollJob());
      expect(result).toEqual({
        jobId: 'job_poll_worker_test',
        status: 'completed',
        resultKey: '',
        downloadUrl: '',
        filename: 'watched-source',
        mimeType: 'application/json',
        size: 0,
        durationMs: expect.any(Number),
        watchedSourcePoll: { kind: 'unavailable', detail: outage.message },
      });
      getSpy.mockRestore();
    }
  });

  it('maps ordinary and non-Error poll failures to a failed outcome without leaking details', async () => {
    const consoleError = spyOnServerLog('error');
    vi.spyOn(watchedSourceStore, 'get').mockRejectedValueOnce(new Error('provider list failed'));
    const errorResult = await processQueuedWatchedSourcePoll(pollJob());
    expect(errorResult.watchedSourcePoll).toEqual({ kind: 'failed' });
    expect(errorResult.filename).toBe('watched-source');
    expect(consoleError).toHaveBeenCalledWith(
      '[WatchedSourcesPoller] Queued poll failed:',
      'provider list failed'
    );

    vi.spyOn(watchedSourceStore, 'get').mockRejectedValueOnce('plain provider failure');
    const stringResult = await processQueuedWatchedSourcePoll(pollJob());
    expect(stringResult.watchedSourcePoll).toEqual({ kind: 'failed' });
    expect(consoleError).toHaveBeenCalledWith(
      '[WatchedSourcesPoller] Queued poll failed:',
      'plain provider failure'
    );
  });
});
