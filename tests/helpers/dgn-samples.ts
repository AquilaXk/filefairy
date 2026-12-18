import fs from 'node:fs';
import { ensureSample, readRemoteManifest, type RemoteSample } from '../../bench/corpora';
import { isStrictMode } from './strict-skip';

/**
 * The pinned DGN fixtures the DGN tests read. They are never committed: their origin, size, licence and SHA-256 are in
 * bench/corpus/remote-manifest.json (`gdal-dgn-test-data`, MIT), and `ensureSample` fetches a file into the benchmark cache and
 * checks it against the digest. Where a file cannot be fetched, a run that is not strict skips; under ORACLE_STRICT_MODE=1 it
 * fails, so CI cannot pass without having read the drawings.
 */

/** A pinned DGN sample by id from the benchmark manifest. */
export function pinnedDgnSample(id: string): RemoteSample {
  const found = readRemoteManifest().samples.find((sample) => sample.id === id);
  if (found === undefined) throw new Error(`no pinned DGN sample ${id}`);
  return found;
}

interface SkippableContext {
  skip: () => never;
}

/** The bytes of a pinned DGN sample; skips outside strict mode when the file cannot be fetched. */
export async function requireDgnSample(ctx: SkippableContext, id: string): Promise<Buffer> {
  try {
    return fs.readFileSync(await ensureSample(pinnedDgnSample(id)));
  } catch (error) {
    if (isStrictMode()) throw error;
    return ctx.skip();
  }
}
