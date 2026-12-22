import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ToolRunError } from '../bench/errors';
import { corpusCandidates, DAMAGED_PROBE_SAMPLES, isAnimatedWebp, loadSample, needsSoundCheck, needsVideoCheck, type SampleCandidate } from '../bench/production/samples';
import { runTool } from '../bench/tools';
import { requireOracleTool } from './helpers/differential-oracle';

/**
 * A video -> audio pair of the production probe takes a sample that has a sound stream (bench/production/samples.ts): a clip
 * without one is refused by the service, and the probe would count that refusal against the service.
 */

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'probe-sound-'));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function fixture(name: string): SampleCandidate {
  const file = path.join(dir, name);
  return { id: name, origin: 'fixture', bytes: 1, format: 'mp4', emptyInput: false, path: file };
}

describe('the committed audio-bearing video samples', () => {
  it.each(['avi', 'dv', 'm4v', 'mov', 'swf'])('gives the %s probe format a fixture with an audio stream', (format) => {
    const file = path.join(__dirname, 'fixtures', 'golden', 'probe', 'media', `sample-audio.${format}`);
    expect(statSync(file).size).toBeGreaterThan(1024);
    const check = needsSoundCheck(requireOracleTool('ffprobe'))!;
    expect(check(file)).toBeNull();
  });
});

describe('loading a sample that suits its pairs', () => {
  it('skips a file the check turns down and takes the next one, listing the reason', async () => {
    const silent = fixture('a.mp4');
    const sound = fixture('b.mp4');
    writeFileSync(silent.path!, 'a');
    writeFileSync(sound.path!, 'b');
    const result = await loadSample([silent, sound], { cacheDir: dir, attempts: 3, unsuitable: (file) => (file === silent.path ? 'no audio stream for an audio target' : null) });
    expect(result.sample?.candidate.id).toBe('b.mp4');
    expect(result.unavailable).toEqual([]);
    expect(result.unsuitable).toEqual([{ file: 'a.mp4', reason: 'no audio stream for an audio target' }]);
  });

  it('passes over more unsuitable files than the read attempts allow, and leaves the corpus reachable when none suits', async () => {
    const files = ['c1.mp4', 'c2.mp4', 'c3.mp4', 'c4.mp4'].map((name) => {
      const candidate = fixture(name);
      writeFileSync(candidate.path!, name);
      return candidate;
    });
    const last = files[3].path;
    const found = await loadSample(files, { cacheDir: dir, attempts: 3, unsuitable: (file) => (file === last ? null : 'no audio stream for an audio target') });
    expect(found.sample?.candidate.id).toBe('c4.mp4');
    expect(found.unsuitable.map((entry) => entry.file)).toEqual(['c1.mp4', 'c2.mp4', 'c3.mp4']);
    const none = await loadSample(files, { cacheDir: dir, attempts: 3, unsuitable: () => 'no audio stream for an audio target' });
    expect(none.sample).toBeNull();
    expect(none.unavailable).toEqual([]);
    expect(none.unsuitable).toHaveLength(4);
  });

  it('passes every file when ffprobe is not installed', () => {
    expect(needsSoundCheck('')).toBeUndefined();
  });

  it('tells a clip with sound from one without, read by ffprobe', () => {
    const ffmpeg = requireOracleTool('ffmpeg');
    const check = needsSoundCheck(requireOracleTool('ffprobe'))!;
    const silent = path.join(dir, 'silent.mp4');
    const sound = path.join(dir, 'sound.mp4');
    const video = ['-f', 'lavfi', '-i', 'color=c=blue:s=64x64:d=0.5'];
    execFileSync(ffmpeg, ['-v', 'error', '-y', ...video, '-pix_fmt', 'yuv420p', silent]);
    execFileSync(ffmpeg, ['-v', 'error', '-y', ...video, '-f', 'lavfi', '-i', 'sine=d=0.5', '-pix_fmt', 'yuv420p', '-shortest', sound]);
    expect(check(silent)).toBe('no audio stream for an audio target');
    expect(check(sound)).toBeNull();
  });

  it('marks an unparseable SWF unsuitable instead of throwing when ffprobe fails, and moves on to the next candidate', async () => {
    const ffmpeg = requireOracleTool('ffmpeg');
    const ffprobe = requireOracleTool('ffprobe');
    const check = needsSoundCheck(ffprobe)!;
    const brokenSwf = path.join(dir, 'corrupt.swf');
    const emptySwf = path.join(dir, 'empty.swf');
    const missingSwf = path.join(dir, 'missing.swf');
    const sound = path.join(dir, 'fallback-sound.mp4');
    // Non-container bytes and 0-byte files both fail ffprobe with exit 1 across FFmpeg 6.1 and 9.1.
    const brokenBytes = Buffer.from('not-a-valid-swf-container-bytes');
    writeFileSync(brokenSwf, brokenBytes);
    writeFileSync(emptySwf, Buffer.alloc(0));
    execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=64x64:d=0.5', '-f', 'lavfi', '-i', 'sine=d=0.5', '-pix_fmt', 'yuv420p', '-shortest', sound]);

    expect(() =>
      runTool(ffprobe, ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', brokenSwf])
    ).toThrow(ToolRunError);
    expect(check(brokenSwf)).toBe('unreadable by ffprobe');
    expect(check(emptySwf)).toBe('unreadable by ffprobe');
    expect(check(missingSwf)).toBe('unreadable by ffprobe');
    const result = await loadSample(
      [
        { id: 'corrupt.swf', origin: 'fixture', bytes: brokenBytes.length, format: 'swf', emptyInput: false, path: brokenSwf },
        { id: 'fallback-sound.mp4', origin: 'fixture', bytes: 1000, format: 'swf', emptyInput: false, path: sound },
      ],
      { cacheDir: dir, attempts: 3, unsuitable: check }
    );
    expect(result.sample?.candidate.id).toBe('fallback-sound.mp4');
    expect(result.unavailable).toEqual([]);
    expect(result.unsuitable).toEqual([{ file: 'corrupt.swf', reason: 'unreadable by ffprobe' }]);
  });

  it('passes every file in needsVideoCheck when ffprobe is absent, and distinguishes audio-only clips from clips with video', () => {
    expect(needsVideoCheck('')).toBeUndefined();
    const ffmpeg = requireOracleTool('ffmpeg');
    const check = needsVideoCheck(requireOracleTool('ffprobe'))!;
    const audioOnly = path.join(dir, 'audio-only.mpg');
    const withVideo = path.join(dir, 'with-video.mpg');
    execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=d=0.5', '-f', 'mpeg', audioOnly]);
    execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=64x64:d=0.5', '-f', 'mpeg', withVideo]);
    expect(check(audioOnly)).toBe('no video stream for a video or image target');
    expect(check(withVideo)).toBeNull();
  });

  it('accepts the committed animated WebP when an older ffprobe reports zero dimensions', () => {
    const probe = path.join(__dirname, 'fixtures', 'golden', 'probe', 'image', 'sample.webpvideo');
    expect(isAnimatedWebp(probe)).toBe(true);
    expect(isAnimatedWebp(path.join(dir, 'not-webp.txt'))).toBe(false);
    const oldFfprobe = path.join(dir, 'ffprobe-old-webp');
    writeFileSync(oldFfprobe, '#!/bin/sh\nprintf "0,0,0\\n"\n', { mode: 0o755 });
    expect(needsVideoCheck(oldFfprobe)!(probe)).toBeNull();
    const ffmpeg = requireOracleTool('ffmpeg');
    const audioOnly = path.join(dir, 'old-ffprobe-audio.mpg');
    execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=d=0.5', '-f', 'mpeg', audioOnly]);
    expect(needsVideoCheck(oldFfprobe)!(audioOnly)).toBe('no decodable video stream for a video or image target');
  });

  it('excludes known-damaged probe samples and caller-supplied excluded IDs in corpusCandidates', () => {
    const manifest = {
      schema: 1,
      sources: [{ id: 's', description: 'd', licence: 'MIT' }],
      files: [
        { id: 'ffs-01200.m2ts', source: 's', origin: { kind: 'file' as const, url: 'https://example.org/a' }, format: 'm2ts', size: 2048, sha256: 'a'.repeat(64) },
        { id: 'custom-bad.chm', source: 's', origin: { kind: 'file' as const, url: 'https://example.org/b' }, format: 'chm', size: 2048, sha256: 'b'.repeat(64) },
        { id: 'good.chm', source: 's', origin: { kind: 'file' as const, url: 'https://example.org/c' }, format: 'chm', size: 4096, sha256: 'c'.repeat(64) },
      ],
    };
    expect(DAMAGED_PROBE_SAMPLES.has('ffs-01200.m2ts')).toBe(true);
    const out = corpusCandidates(manifest, new Set(['custom-bad.chm']));
    expect(out.map((c) => c.id)).toEqual(['good.chm']);
  });
});
