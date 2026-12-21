import { describe, expect, it } from 'vitest';
import { convertFile } from '../src/lib/conversions';
import { isFormatCompatibleWithMagicBytes } from '../src/lib/registry';
import { parseToml10 } from '../src/lib/toml/codec';
import { requireRealworldSample } from './helpers/realworld-sample';

/**
 * The real samples the v0.15.0 QA fixes pin for the data -> TOML and SVG font pairs
 * (docs/policy-decisions.md entry 606). The JSON and YAML samples have the root and null shape TOML accepts;
 * the SVG font sample is a real SVG font document, not a vector drawing without `<font>` glyphs.
 */

const JSON_SAMPLE = 'pil-renovate.json';
const YML_SAMPLE = 'pil-test-skipped.yml';
const SVG_FONT_SAMPLE = 'batik-chessfont.svg';

describe('the QA sample fixes for TOML and SVG fonts', () => {
  it('writes the pinned object-root JSON sample as parseable TOML', async (ctx) => {
    const { bytes } = await requireRealworldSample(ctx, JSON_SAMPLE);
    const result = await convertFile(bytes, 'json', 'toml', {}, JSON_SAMPLE);
    expect(result.mimeType).toBe('application/toml');
    const parsed = parseToml10(result.buffer.toString('utf-8')) as Record<string, unknown>;
    expect(Object.keys(parsed)).toContain('$schema');
    expect(Object.keys(parsed)).toContain('customManagers');
  });

  it('writes the pinned null-free YAML sample as parseable TOML', async (ctx) => {
    const { bytes } = await requireRealworldSample(ctx, YML_SAMPLE);
    const result = await convertFile(bytes, 'yml', 'toml', {}, YML_SAMPLE);
    expect(result.mimeType).toBe('application/toml');
    const parsed = parseToml10(result.buffer.toString('utf-8')) as Record<string, unknown>;
    expect(Object.keys(parsed)).toContain('jobs');
  });

  for (const target of ['eot', 'otf', 'ttf', 'woff', 'woff2']) {
    it(`converts the pinned real SVG font sample to ${target}`, async (ctx) => {
      const { bytes } = await requireRealworldSample(ctx, SVG_FONT_SAMPLE);
      const result = await convertFile(bytes, 'svg', target, {}, SVG_FONT_SAMPLE);
      expect(result.buffer.length).toBeGreaterThan(1_000);
      expect(isFormatCompatibleWithMagicBytes(result.buffer, target)).toBe(true);
    });
  }
});
