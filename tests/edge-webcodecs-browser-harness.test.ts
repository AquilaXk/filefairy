import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import playwrightConfig from '../playwright.config';

const ROOT = path.resolve(__dirname, '..');

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

describe('Real-browser Chromium WebCodecs L1 harness contract', () => {
  it('configures full Chromium headless-new rather than chromium-headless-shell for WebCodecs probing', () => {
    expect(playwrightConfig.testDir).toBe('./e2e');
    expect(playwrightConfig.use?.locale).toBe('en-US');
    expect(
      playwrightConfig.projects?.map((project) => ({
        name: project.name,
        channel: project.use?.channel,
      }))
    ).toEqual([{ name: 'chromium', channel: 'chromium' }]);
  });

  it('covers MP4->WebM (SSIM/SNR), MP4->MP4 VP9, WAV->Opus (SNR), and WAV->M4A in e2e/webcodecs.spec.ts', () => {
    const spec = readRepoFile('e2e/webcodecs.spec.ts');
    const visitedRoutes = Array.from(spec.matchAll(/page\.goto\('([^']+)'\)/g), (m) => m[1]);
    expect(visitedRoutes).toEqual(['/mp4-to-webm', '/mp4-to-mp4', '/wav-to-opus', '/wav-to-m4a']);

    const zeroServerFallbackChecks = spec.match(/expect\(serverConvertCalls,[^\n]+\)\.toBe\(0\)/g) ?? [];
    expect(zeroServerFallbackChecks).toHaveLength(4);
    expect(spec).toContain("**/api/convert**");
    expect(spec).toContain('route.abort()');

    expect(Number(/ssim\)\.toBeGreaterThanOrEqual\((0\.\d+)\)/.exec(spec)?.[1])).toBe(0.95);
    expect(Number(/snrDb\)\.toBeGreaterThanOrEqual\((\d+)\)/.exec(spec)?.[1])).toBe(20);
    expect(spec).toContain("videoCodec: 'vp9'");
    expect(spec).toContain("'vp09'");
    expect(spec).toContain("'vpcC'");
    expect(spec).toContain("'OggS'");
    expect(spec).toContain("'OpusHead'");
    expect(spec).toContain("'ftypM4A '");
    expect(spec).toContain("'esds'");
    expect(spec).toContain('ffprobe');
  });

  it('runs the Chromium WebCodecs E2E suite in the Browser E2E CI workflow', () => {
    const workflow = readRepoFile('.github/workflows/e2e-browser.yml');
    const pkg = JSON.parse(readRepoFile('package.json')) as { scripts?: Record<string, string> };
    expect(pkg.scripts?.['test:e2e:webcodecs']).toBe('playwright test e2e/webcodecs.spec.ts');
    expect(workflow).toContain('npm run test:e2e:webcodecs');
  });
});
