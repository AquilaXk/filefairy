import { describe, expect, it } from 'vitest';
import {
  openBoundedNodeWebStream,
} from '../src/lib/storage/byos-browser-import';
import { JobTimeoutError, RequestAbortedError } from '../src/lib/types';

interface FakeIterableStream {
  stream: NodeJS.ReadableStream;
  destroyed: Array<Error | undefined>;
  returned: number;
}

function fakeStream(
  chunks: unknown[],
  options: { returnMode?: 'resolve' | 'reject' | 'throw' | 'none'; destroy?: boolean } = {}
): FakeIterableStream {
  const destroyed: Array<Error | undefined> = [];
  const state = { returned: 0, index: 0 };
  const iterator: {
    next: () => Promise<IteratorResult<unknown>>;
    return?: () => Promise<IteratorResult<unknown>>;
  } = {
    async next() {
      if (state.index >= chunks.length) return { done: true, value: undefined };
      const value = chunks[state.index];
      state.index += 1;
      return { done: false, value };
    },
  };
  if (options.returnMode === 'resolve') {
    iterator.return = async () => {
      state.returned += 1;
      return { done: true, value: undefined };
    };
  } else if (options.returnMode === 'reject') {
    iterator.return = () => {
      state.returned += 1;
      return Promise.reject(new Error('source already closed'));
    };
  } else if (options.returnMode === 'throw') {
    iterator.return = () => {
      state.returned += 1;
      throw new Error('source iterator already ended');
    };
  }
  const stream = {
    [Symbol.asyncIterator]: () => iterator,
    ...(options.destroy === false
      ? {}
      : {
          destroy: (error?: Error) => {
            destroyed.push(error);
          },
        }),
  } as unknown as NodeJS.ReadableStream;
  return {
    stream,
    destroyed,
    get returned() {
      return state.returned;
    },
  };
}

describe('openBoundedNodeWebStream', () => {
  it('streams Buffer, string, and Uint8Array chunks and calls onDone once at completion', async () => {
    const source = fakeStream([Buffer.from('ab'), 'cd', new Uint8Array([0x65, 0x66])], {
      returnMode: 'resolve',
    });
    let doneCalls = 0;
    const body = await openBoundedNodeWebStream(source.stream, {
      maxBytes: 10,
      provider: 's3',
      onDone: () => {
        doneCalls += 1;
      },
    });
    expect(body).not.toBeNull();
    expect(Buffer.from(await new Response(body!).arrayBuffer()).toString('utf8')).toBe('abcdef');
    expect(doneCalls).toBe(1);
    expect(source.destroyed).toEqual([]);
  });

  it('returns null for an empty source and invokes the completion callback once', async () => {
    const source = fakeStream([], { returnMode: 'resolve' });
    let doneCalls = 0;
    const body = await openBoundedNodeWebStream(source.stream, {
      maxBytes: 10,
      provider: 's3',
      onDone: () => {
        doneCalls += 1;
      },
    });
    expect(body).toBeNull();
    expect(doneCalls).toBe(1);
    expect(source.destroyed).toEqual([]);
  });

  it('maps a non-Error abort reason to RequestAbortedError when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort('plain abort reason');
    const source = fakeStream([Buffer.from('never-read')], { returnMode: 'resolve' });
    let doneCalls = 0;
    const opening = openBoundedNodeWebStream(source.stream, {
      maxBytes: 10,
      provider: 's3',
      signal: controller.signal,
      onDone: () => {
        doneCalls += 1;
      },
    });
    await expect(opening).rejects.toBeInstanceOf(RequestAbortedError);
    expect(doneCalls).toBe(1);
    expect(source.destroyed).toHaveLength(2);
    expect(source.destroyed[0]).toBeInstanceOf(RequestAbortedError);
  });

  it('propagates a source failure before the first chunk and still destroys the source', async () => {
    const destroyed: Array<Error | undefined> = [];
    let returned = 0;
    const stream = {
      [Symbol.asyncIterator]: () => ({
        next: () => Promise.reject(new Error('provider read failed')),
        return: async () => {
          returned += 1;
          return { done: true, value: undefined };
        },
      }),
      destroy: (error?: Error) => {
        destroyed.push(error);
      },
    } as unknown as NodeJS.ReadableStream;
    let doneCalls = 0;
    await expect(
      openBoundedNodeWebStream(stream, {
        maxBytes: 10,
        provider: 's3',
        onDone: () => {
          doneCalls += 1;
        },
      })
    ).rejects.toThrow('provider read failed');
    expect(destroyed).toEqual([undefined]);
    expect(returned).toBe(0);
    expect(doneCalls).toBe(1);
  });

  it('fails the Web stream when the source rejects after the first chunk', async () => {
    let calls = 0;
    const destroyed: Array<Error | undefined> = [];
    const stream = {
      [Symbol.asyncIterator]: () => ({
        next: () => {
          calls += 1;
          if (calls === 1) return Promise.resolve({ done: false, value: Buffer.from('first') });
          return Promise.reject(new Error('mid-stream provider failure'));
        },
        return: async () => ({ done: true, value: undefined }),
      }),
      destroy: (error?: Error) => {
        destroyed.push(error);
      },
    } as unknown as NodeJS.ReadableStream;
    let doneCalls = 0;
    const body = await openBoundedNodeWebStream(stream, {
      maxBytes: 100,
      provider: 's3',
      onDone: () => {
        doneCalls += 1;
      },
    });
    expect(body).not.toBeNull();
    const reader = body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(Buffer.from(first.value!).toString('utf8')).toBe('first');
    await expect(reader.read()).rejects.toThrow('mid-stream provider failure');
    expect(doneCalls).toBe(1);
    expect(destroyed).toEqual([]);
  });

  it('fails a pending reader with the abort reason and reports onDone once', async () => {
    let calls = 0;
    const destroyed: Array<Error | undefined> = [];
    const stream = {
      [Symbol.asyncIterator]: () => ({
        next: () => {
          calls += 1;
          if (calls === 1) return Promise.resolve({ done: false, value: Buffer.from('first') });
          return new Promise<IteratorResult<unknown>>(() => undefined);
        },
        return: async () => ({ done: true, value: undefined }),
      }),
      destroy: (error?: Error) => {
        destroyed.push(error);
      },
    } as unknown as NodeJS.ReadableStream;
    const controller = new AbortController();
    let doneCalls = 0;
    const body = await openBoundedNodeWebStream(stream, {
      maxBytes: 100,
      provider: 's3',
      signal: controller.signal,
      onDone: () => {
        doneCalls += 1;
      },
    });
    const reader = body!.getReader();
    expect(Buffer.from((await reader.read()).value!).toString('utf8')).toBe('first');
    const pendingRead = reader.read();
    controller.abort(new Error('client disconnected'));
    await expect(pendingRead).rejects.toThrow('client disconnected');
    expect(destroyed).toEqual([new Error('client disconnected')]);
    expect(doneCalls).toBe(1);
  });

  it('rejects the open call when an abort races with the first chunk conversion', async () => {
    const controller = new AbortController();
    const destroyed: Array<Error | undefined> = [];
    const stream = {
      [Symbol.asyncIterator]: () => ({
        next: async () => ({
          done: false,
          get value() {
            controller.abort(new Error('abort during chunk conversion'));
            return Buffer.from('raced');
          },
        }),
        return: async () => ({ done: true, value: undefined }),
      }),
      destroy: (error?: Error) => {
        destroyed.push(error);
      },
    } as unknown as NodeJS.ReadableStream;
    let doneCalls = 0;
    await expect(
      openBoundedNodeWebStream(stream, {
        maxBytes: 100,
        provider: 's3',
        signal: controller.signal,
        onDone: () => {
          doneCalls += 1;
        },
      })
    ).rejects.toThrow('abort during chunk conversion');
    expect(doneCalls).toBe(1);
    expect(destroyed).toEqual([new Error('abort during chunk conversion')]);
  });

  it('fails a pending reader with JobTimeoutError when the stream deadline expires', async () => {
    let calls = 0;
    const destroyed: Array<Error | undefined> = [];
    const stream = {
      [Symbol.asyncIterator]: () => ({
        next: () => {
          calls += 1;
          if (calls === 1) return Promise.resolve({ done: false, value: Buffer.from('first') });
          return new Promise<IteratorResult<unknown>>(() => undefined);
        },
        return: async () => ({ done: true, value: undefined }),
      }),
      destroy: (error?: Error) => {
        destroyed.push(error);
      },
    } as unknown as NodeJS.ReadableStream;
    let doneCalls = 0;
    const body = await openBoundedNodeWebStream(stream, {
      maxBytes: 100,
      provider: 's3',
      deadlineMs: 20,
      onDone: () => {
        doneCalls += 1;
      },
    });
    const reader = body!.getReader();
    expect(Buffer.from((await reader.read()).value!).toString('utf8')).toBe('first');
    await expect(reader.read()).rejects.toBeInstanceOf(JobTimeoutError);
    expect(doneCalls).toBe(1);
    expect(destroyed).toHaveLength(1);
    expect(destroyed[0]).toBeInstanceOf(JobTimeoutError);
  });

  it('destroys the source and ends the iterator when the consumer cancels with an Error', async () => {
    const source = fakeStream([Buffer.from('first'), Buffer.from('second')], { returnMode: 'resolve' });
    let doneCalls = 0;
    const body = await openBoundedNodeWebStream(source.stream, {
      maxBytes: 100,
      provider: 's3',
      onDone: () => {
        doneCalls += 1;
      },
    });
    const reader = body!.getReader();
    expect(Buffer.from((await reader.read()).value!).toString('utf8')).toBe('first');
    await reader.cancel(new Error('consumer gone'));
    expect(doneCalls).toBe(1);
    expect(source.destroyed).toEqual([new Error('consumer gone')]);
    expect(source.returned).toBe(1);
  });

  it('passes undefined to destroy on cancel with a non-Error reason and tolerates a missing iterator return', async () => {
    const source = fakeStream([Buffer.from('first'), Buffer.from('second')], { returnMode: 'none' });
    let doneCalls = 0;
    const body = await openBoundedNodeWebStream(source.stream, {
      maxBytes: 100,
      provider: 's3',
      onDone: () => {
        doneCalls += 1;
      },
    });
    const reader = body!.getReader();
    await reader.read();
    await reader.cancel('consumer gone');
    expect(doneCalls).toBe(1);
    expect(source.destroyed).toEqual([undefined]);
    expect(source.returned).toBe(0);
  });

  it('ignores synchronous and asynchronous iterator return failures during cancel', async () => {
    for (const returnMode of ['throw', 'reject'] as const) {
      const source = fakeStream([Buffer.from('first'), Buffer.from('second')], { returnMode });
      let doneCalls = 0;
      const body = await openBoundedNodeWebStream(source.stream, {
        maxBytes: 100,
        provider: 's3',
        onDone: () => {
          doneCalls += 1;
        },
      });
      const reader = body!.getReader();
      await reader.read();
      await expect(reader.cancel(new Error('stop reading'))).resolves.toBeUndefined();
      expect(doneCalls, returnMode).toBe(1);
      expect(source.destroyed, returnMode).toEqual([new Error('stop reading')]);
      await Promise.resolve();
      expect(source.returned, returnMode).toBe(1);
    }
  });

  it('cancels a source without a destroy method cleanly', async () => {
    const source = fakeStream([Buffer.from('first'), Buffer.from('second')], {
      returnMode: 'resolve',
      destroy: false,
    });
    let doneCalls = 0;
    const body = await openBoundedNodeWebStream(source.stream, {
      maxBytes: 100,
      provider: 's3',
      onDone: () => {
        doneCalls += 1;
      },
    });
    const reader = body!.getReader();
    await reader.read();
    await reader.cancel(new Error('consumer gone'));
    expect(doneCalls).toBe(1);
    expect(source.destroyed).toEqual([]);
    expect(source.returned).toBe(1);
  });
});
