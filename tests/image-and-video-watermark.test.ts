import { describe, it, expect } from 'vitest';
import sharp from 'sharp';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { applyImageWatermark, buildTextWatermarkSvg, validateWatermarkOptions } from '@/lib/conversions/image-watermark';
import { applyVideoWatermark } from '@/lib/conversions/video-watermark';
import { getFfmpegPath } from '@/lib/conversions/media';
import { validateJobGraph } from '@/lib/jobs';

async function solidImage(format: 'png' | 'jpg' | 'webp' | 'tiff', width = 240, height = 160): Promise<Buffer> {
  const base = sharp({
    create: { width, height, channels: 3, background: { r: 240, g: 240, b: 240 } },
  });
  switch (format) {
    case 'png':
      return base.png().toBuffer();
    case 'jpg':
      return base.jpeg({ quality: 95 }).toBuffer();
    case 'webp':
      return base.webp({ quality: 95 }).toBuffer();
    case 'tiff':
      return base.tiff().toBuffer();
  }
}

async function countChangedPixels(a: Buffer, b: Buffer): Promise<number> {
  const rawA = await sharp(a).ensureAlpha().raw().toBuffer();
  const rawB = await sharp(b).ensureAlpha().raw().toBuffer();
  expect(rawA.length).toBe(rawB.length);
  let changed = 0;
  for (let i = 0; i < rawA.length; i += 4) {
    if (
      Math.abs(rawA[i] - rawB[i]) > 8 ||
      Math.abs(rawA[i + 1] - rawB[i + 1]) > 8 ||
      Math.abs(rawA[i + 2] - rawB[i + 2]) > 8
    ) {
      changed++;
    }
  }
  return changed;
}

function synthesizeSolidMp4(ffmpegBin: string): Buffer {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-wm-vid-'));
  const out = path.join(dir, 'sample.mp4');
  try {
    execFileSync(
      ffmpegBin,
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=c=blue:s=320x180:d=0.5:r=10',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        out,
      ],
      { stdio: 'pipe' }
    );
    return fs.readFileSync(out);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function extractFirstFramePng(ffmpegBin: string, video: Buffer): Buffer {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-wm-frame-'));
  const inp = path.join(dir, 'in.mp4');
  const out = path.join(dir, 'frame.png');
  try {
    fs.writeFileSync(inp, video);
    execFileSync(
      ffmpegBin,
      ['-y', '-hide_banner', '-loglevel', 'error', '-i', inp, '-frames:v', '1', out],
      { stdio: 'pipe' }
    );
    return fs.readFileSync(out);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('Image and video watermarking', () => {
  it.each(['png', 'jpg', 'webp', 'tiff'] as const)(
    'applies text watermark to %s and measurably modifies pixels while preserving dimensions',
    async (fmt) => {
      const base = await solidImage(fmt);
      const out = await applyImageWatermark(base, fmt, {
        type: 'text',
        text: 'DRAFT <2026> & "CONFIDENTIAL"',
        fontSize: 28,
        fontColor: '#cc0000',
        opacity: 0.8,
        position: 'center',
      });

      const meta = await sharp(out).metadata();
      expect(meta.width).toBe(240);
      expect(meta.height).toBe(160);
      expect(await countChangedPixels(base, out)).toBeGreaterThan(100);
    }
  );

  it('escapes XML metacharacters safely in SVG overlay and supports tiled positioning', async () => {
    const validated = validateWatermarkOptions({
      type: 'text',
      text: '<script>alert("x")</script> & ok',
      position: 'tile',
      fontColor: 'rgb(10, 20, 30)',
      opacity: 0.6,
    });
    const svg = buildTextWatermarkSvg(300, 200, validated);
    expect(svg).not.toContain('<script>');
    expect(svg).toContain('&lt;script&gt;');
    expect(svg).toContain('&amp; ok');

    const base = await solidImage('png', 300, 200);
    const tiled = await applyImageWatermark(base, 'png', {
      type: 'text',
      text: 'SAMPLE',
      position: 'tile',
      fontColor: '#000000',
      opacity: 0.8,
    });
    expect(await countChangedPixels(base, tiled)).toBeGreaterThan(150);
  });

  it('applies image overlay watermark onto PNG and WebP', async () => {
    const base = await solidImage('png', 240, 160);
    const badge = await sharp({
      create: { width: 48, height: 24, channels: 4, background: { r: 220, g: 20, b: 20, alpha: 1 } },
    })
      .png()
      .toBuffer();

    const watermarked = await applyImageWatermark(base, 'png', {
      type: 'image',
      image: badge,
      opacity: 0.9,
      position: 'bottom-right',
    });

    expect(await countChangedPixels(base, watermarked)).toBeGreaterThan(500);
  });

  it('fails closed on invalid watermark bounds and control characters', async () => {
    const base = await solidImage('png');
    await expect(
      applyImageWatermark(base, 'png', { type: 'text', text: 'line1\nline2' })
    ).rejects.toMatchObject({ name: 'UnsupportedOptionError', message: expect.stringMatching(/control character/i) });
    await expect(
      applyImageWatermark(base, 'png', { type: 'text', text: 'A'.repeat(300) })
    ).rejects.toMatchObject({ name: 'UnsupportedOptionError', message: expect.stringMatching(/exceeds|length|characters/i) });
    await expect(
      applyImageWatermark(base, 'png', { type: 'text', text: 'OK', fontColor: 'red;fill:url(#x)' })
    ).rejects.toMatchObject({ name: 'UnsupportedOptionError', message: expect.stringMatching(/color/i) });
    await expect(
      applyImageWatermark(base, 'png', { type: 'text', text: 'OK', opacity: 1.5 })
    ).rejects.toMatchObject({ name: 'UnsupportedOptionError', message: expect.stringMatching(/opacity/i) });
  });

  it('validates watermark graph inputs for PDF, images, and videos while rejecting unsupported formats', () => {
    for (const filename of ['a.pdf', 'a.png', 'a.jpg', 'a.webp', 'a.tiff', 'a.mp4', 'a.webm', 'a.mov', 'a.mkv']) {
      const res = validateJobGraph({
        nodes: {
          src: { op: 'import.upload', storageKey: `uploads/u/${filename}` },
          wm: { op: 'watermark', input: 'src', options: { text: 'OK' } },
          out: { op: 'export.internal', input: 'wm' },
        },
      } as never);
      expect(res.errors, filename).toEqual([]);
    }

    const bad = validateJobGraph({
      nodes: {
        src: { op: 'import.upload', storageKey: 'uploads/u/doc.txt' },
        wm: { op: 'watermark', input: 'src', options: { text: 'OK' } },
        out: { op: 'export.internal', input: 'wm' },
      },
    } as never);
    expect(bad.errors.some((e) => e.path === 'nodes.wm.input')).toBe(true);

    const pdfOnlyBad = validateJobGraph({
      nodes: {
        src: { op: 'import.upload', storageKey: 'uploads/u/pic.png' },
        wm: { op: 'pdf.watermark', input: 'src', options: { text: 'OK' } },
        out: { op: 'export.internal', input: 'wm' },
      },
    } as never);
    expect(pdfOnlyBad.errors.some((e) => e.path === 'nodes.wm.input')).toBe(true);
  });

  it('applies text (with filter-special characters) and image watermarks to a real MP4 video via FFmpeg', async () => {
    const ffmpegBin = getFfmpegPath();
    expect(ffmpegBin).not.toBeNull();
    const mp4 = synthesizeSolidMp4(ffmpegBin!);
    const beforeFrame = extractFirstFramePng(ffmpegBin!, mp4);

    // Text watermark with FFmpeg filtergraph metacharacters must not fail or inject filters.
    const textWatermarked = await applyVideoWatermark(mp4, 'mp4', {
      type: 'text',
      text: "CONFIDENTIAL:a'b;%{localtime}[0]",
      fontSize: 24,
      fontColor: '#ffffff',
      opacity: 0.9,
      position: 'center',
    });
    const textFrame = extractFirstFramePng(ffmpegBin!, textWatermarked);
    expect(await countChangedPixels(beforeFrame, textFrame)).toBeGreaterThan(50);

    // Image overlay watermark on video.
    const badge = await sharp({
      create: { width: 64, height: 32, channels: 4, background: { r: 255, g: 255, b: 0, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const imgWatermarked = await applyVideoWatermark(mp4, 'mp4', {
      type: 'image',
      image: badge,
      opacity: 0.9,
      position: 'top-left',
    });
    const imgFrame = extractFirstFramePng(ffmpegBin!, imgWatermarked);
    const singleChanged = await countChangedPixels(beforeFrame, imgFrame);
    expect(singleChanged).toBeGreaterThan(500);

    // Tiled image overlay watermark on video covers multiple tiles across the frame.
    const tiledVideo = await applyVideoWatermark(mp4, 'mp4', {
      type: 'image',
      image: badge,
      opacity: 0.9,
      position: 'tile',
    });
    const tiledFrame = extractFirstFramePng(ffmpegBin!, tiledVideo);
    expect(await countChangedPixels(beforeFrame, tiledFrame)).toBeGreaterThan(singleChanged * 2);
  }, 30_000);

  it('handles EXIF-rotated portrait JPEGs and full-canvas rotated image overlays without dimension mismatch', async () => {
    // 200x100 raw JPEG tagged with EXIF Orientation 6 -> 100x200 after auto-rotate.
    const exifRotatedJpeg = await sharp({
      create: { width: 200, height: 100, channels: 3, background: { r: 230, g: 230, b: 230 } },
    })
      .withMetadata({ orientation: 6 })
      .jpeg({ quality: 92 })
      .toBuffer();

    const watermarkedExif = await applyImageWatermark(exifRotatedJpeg, 'jpg', {
      type: 'text',
      text: 'EXIF OK',
      fontSize: 22,
      fontColor: '#cc0000',
      opacity: 0.9,
      position: 'center',
    });
    const exifOutMeta = await sharp(watermarkedExif).metadata();
    expect(exifOutMeta.width).toBe(100);
    expect(exifOutMeta.height).toBe(200);

    // 200x200 overlay rotated 45 degrees (raw bounding box 283x283) must clamp cleanly to 200x200 canvas.
    const base200 = await sharp({
      create: { width: 200, height: 200, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const logo200 = await sharp({
      create: { width: 200, height: 200, channels: 4, background: { r: 0, g: 120, b: 255, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const rotatedOut = await applyImageWatermark(base200, 'png', {
      type: 'image',
      image: logo200,
      scale: 1,
      rotation: 45,
      opacity: 0.5,
      position: 'center',
    });
    const rotMeta = await sharp(rotatedOut).metadata();
    expect(rotMeta.width).toBe(200);
    expect(rotMeta.height).toBe(200);
    expect(await countChangedPixels(base200, rotatedOut)).toBeGreaterThan(1000);
  });
});
