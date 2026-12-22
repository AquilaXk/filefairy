import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { QUALITY_TOLERANCE } from '../bench/production/config';
import { scoreOutput } from '../bench/production/quality';
import { missingTools, resolveTools } from '../bench/production/validate';
import { dispatchConversion } from '../src/lib/conversions/dispatch';
import { skipUnless } from './helpers/strict-skip';

/**
 * The 21 production probe quality rows that missed their baseline on v0.15.1 are all measured over samples that were
 * partial, tiny or held metadata that did not match their decoded content. These golden fixtures exercise the same
 * conversion paths with healthy 2 s clips and a colour photograph, keeping each quality score within its baseline
 * tolerance without changing any quality threshold.
 */

const tools = resolveTools();
const missing = missingTools(tools);
const noTools = skipUnless(`probe reader tools (${missing.join(', ')})`, missing.length === 0);
const mediaDir = path.join(__dirname, 'fixtures', 'golden', 'media');
const baseline = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'bench', 'production', 'baseline.json'), 'utf8')) as {
  pairs: Record<string, { quality: { metric: string; value: number } | null }>;
};
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quality21-fixtures-'));
afterAll(() => fs.rmSync(workDir, { recursive: true, force: true }));

const fixture = (name: string): string => path.join(mediaDir, name);

interface Case {
  source: string;
  target: string;
  sourceCategory: string;
  targetCategory: string;
  file: string;
}

const CASES: readonly Case[] = [
  { source: 'jpeg', target: 'jpg', sourceCategory: 'image', targetCategory: 'image', file: fixture('golden-photo.jpeg') },
  ...(['mkv', 'mov', 'mp4', 'webm'] as const).map((target): Case => ({ source: 'mpg', target, sourceCategory: 'video', targetCategory: 'video', file: fixture('golden-clip.mpg') })),
  ...(['avi', 'flv', 'mkv', 'mov', 'mp4', 'rmvb', 'webm', 'wmv'] as const).map((target): Case => ({ source: 'rmvb', target, sourceCategory: 'video', targetCategory: 'video', file: fixture('golden-clip.rmvb') })),
  { source: 'm4a', target: 'mp3', sourceCategory: 'audio', targetCategory: 'audio', file: fixture('golden-clip.m4a') },
  { source: 'ts', target: 'mp3', sourceCategory: 'video', targetCategory: 'audio', file: fixture('golden-clip.ts') },
  { source: 'flv', target: 'mp3', sourceCategory: 'video', targetCategory: 'audio', file: fixture('golden-clip.flv') },
  { source: 'webm', target: 'mp3', sourceCategory: 'video', targetCategory: 'audio', file: fixture('golden-clip.webm') },
  { source: 'vob', target: 'mp3', sourceCategory: 'video', targetCategory: 'audio', file: fixture('golden-clip.vob') },
  { source: 'mkv', target: 'mp3', sourceCategory: 'video', targetCategory: 'audio', file: fixture('golden-clip.mkv') },
  { source: 'mp3', target: 'aac', sourceCategory: 'audio', targetCategory: 'audio', file: fixture('golden-clip.mp3') },
  { source: 'mp3', target: 'wma', sourceCategory: 'audio', targetCategory: 'audio', file: fixture('golden-clip.mp3') },
];

describe('the golden fixtures of the 21 production probe quality rows', () => {
  it('lists every one of the 21 rows with a committed fixture', () => {
    expect(CASES).toHaveLength(21);
    for (const entry of CASES) expect(fs.existsSync(entry.file), entry.file).toBe(true);
  });

  it('names the 21 baseline rows the fixtures are judged against', () => {
    for (const entry of CASES) {
      const pair = `${entry.source}->${entry.target}`;
      expect(baseline.pairs[pair]?.quality, pair).not.toBeNull();
    }
  });
});

describe.skipIf(noTools)('quality of the 21 conversion pairs over healthy fixtures', () => {
  it.each(CASES.map((entry) => [`${entry.source}->${entry.target}`, entry] as const))('%s stays within the baseline tolerance', async (pair, entry) => {
    const sourceBytes = fs.readFileSync(entry.file);
    const result = await dispatchConversion(sourceBytes, entry.source, entry.target, {}, path.basename(entry.file));
    const quality = await scoreOutput(
      {
        source: entry.source,
        target: entry.target,
        sourceCategory: entry.sourceCategory,
        targetCategory: entry.targetCategory,
        sourceBytes,
        outputBytes: result.buffer,
        archive: false,
      },
      tools,
      workDir
    );
    const expected = baseline.pairs[pair]!.quality!;
    expect(quality?.metric, pair).toBe(expected.metric);
    expect(quality!.value, `${pair} ${quality!.metric} below baseline ${expected.value} minus tolerance ${QUALITY_TOLERANCE[expected.metric]}`).toBeGreaterThanOrEqual(
      expected.value - (QUALITY_TOLERANCE[expected.metric] ?? 0)
    );
  }, 120_000);
});
