import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dispatchConversion } from '../src/lib/conversions/dispatch';
import { convertMedia } from '../src/lib/conversions/media';
import { convertWithNativeFfmpeg } from '../src/worker/engines';
import { audioPacketsAtStart, emptyOutputError, outputSizeError } from '../src/lib/conversions/media-empty-output';
import { resolveFfprobeBinary } from '../src/lib/conversions/media-ffprobe';
import { MEDIA_INPUT_DEMUXERS, openMediaInput } from '../src/lib/conversions/media-process';
import { ConversionFailedError, EmptyAudioInputError, UnprocessableMediaInputError, isUnprocessableInputError } from '../src/lib/types';
import { oracleTest } from './helpers/oracle-test';
import { requireOracleTool } from './helpers/differential-oracle';
import { requireEncoders } from './helpers/ffmpeg-media-fixtures';
import { decodeAudioStream, probeFile, withMediaFile } from './helpers/ffmpeg-measure';
import { requireRealworldSample } from './helpers/realworld-sample';
import { skipWithoutTools } from './helpers/strict-skip';

/**
 * A WAV file whose data chunk is empty has a header and no audio. ADTS, the file format of a `.aac` target, is a run of
 * frames that each carry their own header (ISO/IEC 14496-3, subpart 1, annex 1.A.2) and has no file header, so zero frames
 * are zero bytes: nothing a reader can recognise as AAC. The conversion is therefore refused with an answer that names
 * the real limit of the file. The same holds for `.m4a`, `.mp3`, `.opus` and `.ogg`: FFmpeg writes a few hundred bytes (no
 * stream, no audio frame, or headers only) that ffprobe and ffmpeg cannot open. FLAC and WAV hold a stream of zero frames
 * as a file readers open, so they keep converting. The oracles are ffprobe's packet counts and RIFF layout read here, not
 * the converter's own.
 */

const skip = skipWithoutTools('ffmpeg', 'ffprobe');
const CONVERSION_TIMEOUT_MS = 60_000;
const SAMPLE_RATE = 8000;
const TONE_SECONDS = 1;
const TONE_HZ = 440;
/** AAC priming and the last frame's padding: about two frames of 1,024 samples. */
const DURATION_TOLERANCE_SECONDS = 0.3;
const RIFF_HEADER_BYTES = 44;
const DATA_SIZE_OFFSET = 40;
const SAMPLE_FILE = 'kaitai-small.wav';
/** Targets whose FFmpeg output for an empty WAV is a few hundred bytes that no reader opens. */
const HEADER_ONLY_TARGETS = ['m4a', 'mp3', 'opus', 'ogg'] as const;
/** The FFmpeg encoder behind each of them, which a conversion needs (the Mac build has no Vorbis encoder). */
const ENCODER_OF: Record<(typeof HEADER_ONLY_TARGETS)[number], string> = { m4a: 'aac', mp3: 'libmp3lame', opus: 'libopus', ogg: 'libvorbis' };

/** A mono 16-bit PCM WAV laid out as the RIFF/WAVE format describes it, around `samples`. */
function wav(samples: Int16Array): Buffer {
  const data = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
  const header = Buffer.alloc(RIFF_HEADER_BYTES);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(RIFF_HEADER_BYTES - 8 + data.length, 4);
  header.write('WAVEfmt ', 8, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(data.length, DATA_SIZE_OFFSET);
  return Buffer.concat([header, data]);
}

function tone(): Int16Array {
  const samples = new Int16Array(SAMPLE_RATE * TONE_SECONDS);
  for (let i = 0; i < samples.length; i += 1) samples[i] = Math.round(12000 * Math.sin((2 * Math.PI * TONE_HZ * i) / SAMPLE_RATE));
  return samples;
}

/** Audio packets ffprobe reads from the file, summed over its audio streams (a stream without a packet states no count). */
function audioPackets(bytes: Buffer, extension: string): number {
  return withMediaFile(bytes, extension, (file) => {
    const run = spawnSync(
      requireOracleTool('ffprobe'),
      ['-v', 'error', '-count_packets', '-select_streams', 'a', '-show_entries', 'stream=nb_read_packets', '-of', 'json', file],
      { encoding: 'utf8' }
    );
    expect(run.status, run.stderr).toBe(0);
    const streams = (JSON.parse(run.stdout) as { streams: Array<{ nb_read_packets?: string }> }).streams;
    expect(streams.length, 'the file has an audio stream').toBeGreaterThan(0);
    return streams.reduce((sum, stream) => sum + Number(stream.nb_read_packets ?? 0), 0);
  });
}

function outcomeOf(bytes: Buffer, target: string): Promise<unknown> {
  return dispatchConversion(bytes, 'wav', target, {}, 'in.wav').then(
    (result) => result,
    (error: unknown) => error
  );
}

describe.skipIf(skip)('a WAV file with a header and no samples', () => {
  const empty = wav(new Int16Array(0));

  it('is empty by the oracles: a data chunk of zero bytes and no audio packet', () => {
    expect(empty.readUInt32LE(DATA_SIZE_OFFSET)).toBe(0);
    expect(empty.length).toBe(RIFF_HEADER_BYTES);
    expect(audioPackets(empty, 'wav')).toBe(0);
  });

  it('the corpus file kaitai-small.wav is such a file', { timeout: CONVERSION_TIMEOUT_MS }, async (ctx) => {
    const sample = await requireRealworldSample(ctx, SAMPLE_FILE);
    expect(sample.bytes.subarray(36, 40).toString('ascii')).toBe('data');
    expect(sample.bytes.readUInt32LE(DATA_SIZE_OFFSET)).toBe(0);
    expect(sample.bytes.length).toBe(RIFF_HEADER_BYTES);
    expect(audioPackets(sample.bytes, 'wav')).toBe(0);
  });

  it('is refused for aac with an answer that says the file holds no audio samples (HTTP 422)', { timeout: CONVERSION_TIMEOUT_MS }, async () => {
    const outcome = await outcomeOf(empty, 'aac');
    expect(outcome).toBeInstanceOf(EmptyAudioInputError);
    expect(outcome).toBeInstanceOf(UnprocessableMediaInputError);
    const refusal = outcome as EmptyAudioInputError;
    expect(refusal.status).toBe(422);
    expect(refusal.message).toMatch(/holds no audio samples/);
    expect(refusal.message).toMatch(/\.aac/);
    expect(isUnprocessableInputError(refusal)).toBe(true);
  });

  it('the corpus file is refused for aac the same way', { timeout: CONVERSION_TIMEOUT_MS }, async (ctx) => {
    const sample = await requireRealworldSample(ctx, SAMPLE_FILE);
    const outcome = await outcomeOf(sample.bytes, 'aac');
    expect(outcome).toBeInstanceOf(EmptyAudioInputError);
    expect((outcome as EmptyAudioInputError).status).toBe(422);
    expect((outcome as EmptyAudioInputError).message).toMatch(/holds no audio samples/);
  });

  it('is refused by the worker engine as well, which does not go through the in-process route', { timeout: CONVERSION_TIMEOUT_MS }, async () => {
    const outcome = await convertWithNativeFfmpeg(empty, 'wav', 'aac', { throwOnUnavailable: true }, 'in.wav').then(
      (result) => result,
      (error: unknown) => error
    );
    expect(outcome).toBeInstanceOf(EmptyAudioInputError);
    expect((outcome as EmptyAudioInputError).status).toBe(422);
    expect((outcome as EmptyAudioInputError).message).toMatch(/holds no audio samples/);
  });

  for (const target of HEADER_ONLY_TARGETS) {
    oracleTest(`is refused for ${target} (HTTP 422) and never written as a file ffprobe cannot open`, ['ffmpeg', 'ffprobe'], async () => {
      requireEncoders(ENCODER_OF[target]);
      const outcome = await outcomeOf(empty, target);
      if (Buffer.isBuffer((outcome as { buffer?: Buffer }).buffer)) {
        const bytes = (outcome as { buffer: Buffer }).buffer;
        const streams = withMediaFile(bytes, target, (file) => probeFile(requireOracleTool('ffprobe'), file).streams);
        expect(streams.map((stream) => stream.codec_type)).toEqual(['audio']);
        return;
      }
      expect(outcome).toBeInstanceOf(EmptyAudioInputError);
      expect((outcome as EmptyAudioInputError).status).toBe(422);
      expect((outcome as EmptyAudioInputError).message).toMatch(/holds no audio samples/);
      expect((outcome as EmptyAudioInputError).message).toContain(`.${target}`);
    }, CONVERSION_TIMEOUT_MS);

    oracleTest(`is refused for ${target} by the worker engine too`, ['ffmpeg', 'ffprobe'], async () => {
      requireEncoders(ENCODER_OF[target]);
      const outcome = await convertWithNativeFfmpeg(empty, 'wav', target, { throwOnUnavailable: true }, 'in.wav').then(
        (result) => result,
        (error: unknown) => error
      );
      expect(outcome).toBeInstanceOf(EmptyAudioInputError);
      expect((outcome as EmptyAudioInputError).status).toBe(422);
    }, CONVERSION_TIMEOUT_MS);
  }

  for (const [target, codec] of [
    ['flac', 'flac'],
    ['wav', 'pcm_s16le'],
  ] as const) {
    it(`still converts to ${target}: a file that carries a stream of zero frames and that ffprobe and ffmpeg read`, { timeout: CONVERSION_TIMEOUT_MS }, async () => {
      const outcome = await outcomeOf(empty, target);
      expect(outcome).toHaveProperty('buffer');
      const bytes = (outcome as { buffer: Buffer }).buffer;
      expect(bytes.length).toBeGreaterThan(0);
      const streams = withMediaFile(bytes, target, (file) => probeFile(requireOracleTool('ffprobe'), file).streams);
      expect(streams.map((stream) => stream.codec_name)).toEqual([codec]);
      const decoded = withMediaFile(bytes, target, (file) => decodeAudioStream(requireOracleTool('ffmpeg'), file, SAMPLE_RATE, 1));
      expect(decoded.samplesPerChannel).toBe(0);
    });
  }
});

describe.skipIf(skip)('a WAV file with samples', () => {
  it('still converts to aac: the refusal is for no samples, not for short or quiet files', { timeout: CONVERSION_TIMEOUT_MS }, async () => {
    const outcome = await outcomeOf(wav(tone()), 'aac');
    expect(outcome).toHaveProperty('buffer');
    const bytes = (outcome as { buffer: Buffer }).buffer;
    expect(audioPackets(bytes, 'aac')).toBeGreaterThan(0);
    const decoded = withMediaFile(bytes, 'aac', (file) => decodeAudioStream(requireOracleTool('ffmpeg'), file, SAMPLE_RATE, 1));
    expect(Math.abs(decoded.samplesPerChannel / SAMPLE_RATE - TONE_SECONDS)).toBeLessThanOrEqual(DURATION_TOLERANCE_SECONDS);
  });

  for (const target of HEADER_ONLY_TARGETS) {
    oracleTest(`still converts to ${target}: the file has an audio stream, a packet and decodes`, ['ffmpeg', 'ffprobe'], async () => {
      requireEncoders(ENCODER_OF[target]);
      const outcome = await outcomeOf(wav(tone()), target);
      expect(outcome).toHaveProperty('buffer');
      const bytes = (outcome as { buffer: Buffer }).buffer;
      expect(audioPackets(bytes, target)).toBeGreaterThan(0);
      const decoded = withMediaFile(bytes, target, (file) => decodeAudioStream(requireOracleTool('ffmpeg'), file, SAMPLE_RATE, 1));
      expect(Math.abs(decoded.samplesPerChannel / SAMPLE_RATE - TONE_SECONDS)).toBeLessThanOrEqual(DURATION_TOLERANCE_SECONDS);
    }, CONVERSION_TIMEOUT_MS);
  }

  it('one sample is enough to convert', { timeout: CONVERSION_TIMEOUT_MS }, async () => {
    const outcome = await outcomeOf(wav(new Int16Array([1000])), 'aac');
    expect(outcome).toHaveProperty('buffer');
    expect(audioPackets((outcome as { buffer: Buffer }).buffer, 'aac')).toBeGreaterThan(0);
  });
});

describe.skipIf(skip)('the probe that tells an empty input from another cause of an empty output', () => {
  const LONG_SECONDS = 120;
  /** More audio packets than a probe that reads the start could return: a 120 s stereo file holds thousands. */
  const MANY_PACKETS = 1000;
  let workDir: string;
  let ffprobe: ReturnType<typeof resolveFfprobeBinary>;

  beforeAll(() => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'empty-audio-probe-'));
    ffprobe = resolveFfprobeBinary(requireOracleTool('ffmpeg'));
  });
  afterAll(() => {
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  function generate(name: string, args: string[]): string {
    const out = path.join(workDir, name);
    const run = spawnSync(requireOracleTool('ffmpeg'), ['-v', 'error', '-y', ...args, out], { encoding: 'utf8' });
    expect(run.status, run.stderr).toBe(0);
    return out;
  }

  it('gives the plain empty-output error, not the named refusal, for a file with no audio stream', async () => {
    const videoOnly = generate('video-only.mkv', ['-f', 'lavfi', '-i', 'color=c=black:size=64x64:rate=5:duration=1', '-c:v', 'ffv1']);
    expect(await audioPacketsAtStart(openMediaInput(videoOnly, 'mkv'), ffprobe)).toBeUndefined();
    const error = await emptyOutputError(openMediaInput(videoOnly, 'mkv'), requireOracleTool('ffmpeg'), 'aac');
    expect(error).not.toBeInstanceOf(EmptyAudioInputError);
    expect(error.message).toBe('FFmpeg output is empty (0 bytes) for mkv -> aac');
  });

  it('reads one packet of a long file: ffprobe counts thousands in it, the probe stops at the first', async () => {
    const long = generate('long.wav', ['-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=44100:duration=${LONG_SECONDS}`, '-ac', '2', '-c:a', 'pcm_s16le']);
    const counted = spawnSync(
      requireOracleTool('ffprobe'),
      ['-v', 'error', '-count_packets', '-select_streams', 'a', '-show_entries', 'stream=nb_read_packets', '-of', 'csv=p=0', long],
      { encoding: 'utf8' }
    );
    expect(Number(counted.stdout.trim())).toBeGreaterThan(MANY_PACKETS);
    expect(await audioPacketsAtStart(openMediaInput(long, 'wav'), ffprobe)).toBe(1);
    expect(await emptyOutputError(openMediaInput(long, 'wav'), requireOracleTool('ffmpeg'), 'aac')).not.toBeInstanceOf(EmptyAudioInputError);
  });

  it('reports zero packets for an audio stream with none', async () => {
    const emptyFile = path.join(workDir, 'empty.wav');
    fs.writeFileSync(emptyFile, wav(new Int16Array(0)));
    expect(await audioPacketsAtStart(openMediaInput(emptyFile, 'wav'), ffprobe)).toBe(0);
  });

  it('refuses a small container output with zero streams and allows a small container with a stream', async () => {
    expect(MEDIA_INPUT_DEMUXERS.cavs).toEqual(['cavsvideo', 'mpeg', 'mpegts']);
    // Build a valid trackless MP4 (ftyp + moov with mvhd only, 0 tracks) and a tiny valid 1-stream MP4.
    const sourceFile = generate('tiny.wav', ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=8000:duration=0.1', '-c:a', 'pcm_s16le']);
    const validMp4 = generate('valid-tiny.mp4', ['-i', sourceFile, '-c:a', 'aac', '-b:a', '32k']);
    const validErr = await outputSizeError(fs.statSync(validMp4).size, openMediaInput(sourceFile, 'wav'), requireOracleTool('ffmpeg'), 'mp4', validMp4);
    expect(validErr).toBeUndefined();

    const zeroTrackMp4 = path.join(workDir, 'zero-track.mp4');
    // Minimal ISO BMFF container (ftyp + moov/mvhd) with zero trak boxes: ffprobe exits 0 with streams: [].
    const ftyp = Buffer.from([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
      0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
      0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31,
    ]);
    const mvhd = Buffer.alloc(108);
    mvhd.writeUInt32BE(108, 0);
    mvhd.write('mvhd', 4, 'ascii');
    mvhd.writeUInt32BE(1000, 20);
    mvhd.writeUInt32BE(0x00010000, 28);
    mvhd.writeUInt16BE(0x0100, 32);
    mvhd.writeUInt32BE(0x00010000, 44);
    mvhd.writeUInt32BE(0x00010000, 60);
    mvhd.writeUInt32BE(0x40000000, 76);
    mvhd.writeUInt32BE(1, 104);
    const moov = Buffer.alloc(8 + mvhd.length);
    moov.writeUInt32BE(moov.length, 0);
    moov.write('moov', 4, 'ascii');
    mvhd.copy(moov, 8);
    const stub = Buffer.concat([ftyp, moov]);
    fs.writeFileSync(zeroTrackMp4, stub);

    const stubErr = await outputSizeError(stub.length, openMediaInput(sourceFile, 'wav'), requireOracleTool('ffmpeg'), 'mp4', zeroTrackMp4);
    expect(stubErr).toBeInstanceOf(ConversionFailedError);
    expect(stubErr?.message).toMatch(/no media streams/);

    // Feeding the valid-header 0-stream MP4 directly to mp4 -> mkv must fail with non-retryable UnprocessableMediaInputError (4xx), never raw SandboxedProcessError / HTTP 500.
    const workerZeroStreamErr = await convertWithNativeFfmpeg(stub, 'mp4', 'mkv', { throwOnUnavailable: true }, 'zero_stream.mp4').catch((e: unknown) => e);
    expect(workerZeroStreamErr).toBeInstanceOf(UnprocessableMediaInputError);
    expect((workerZeroStreamErr as UnprocessableMediaInputError).retryable).toBe(false);
    expect((workerZeroStreamErr as UnprocessableMediaInputError).refusalCode).toBe('unsupported_input');
    expect((workerZeroStreamErr as Error).message).not.toMatch(/ffmpeg version|configuration:/i);

    const dispatchZeroStreamErr = await dispatchConversion(stub, 'mp4', 'mkv', {}, 'zero_stream.mp4').catch((e: unknown) => e);
    expect(dispatchZeroStreamErr).toBeInstanceOf(UnprocessableMediaInputError);
    expect((dispatchZeroStreamErr as UnprocessableMediaInputError).retryable).toBe(false);

    // Thumbnail paths in both convertMedia and convertWithNativeFfmpeg must classify 0-stream MP4 identically, never throwing raw SandboxedProcessError.
    const thumbZeroStreamErr = await convertMedia(
      stub,
      'mp4',
      'jpg',
      { thumbnail: { at: ['00:00:00.100'], format: 'jpg' } },
      'zero_stream.mp4'
    ).catch((e: unknown) => e);
    expect(thumbZeroStreamErr).toBeInstanceOf(UnprocessableMediaInputError);
    expect((thumbZeroStreamErr as UnprocessableMediaInputError).retryable).toBe(false);
    expect((thumbZeroStreamErr as UnprocessableMediaInputError).refusalCode).toBe('unsupported_input');

    const multiThumbZeroStreamErr = await convertWithNativeFfmpeg(
      stub,
      'mp4',
      'jpg',
      { throwOnUnavailable: true, thumbnail: { at: ['00:00:00.100', '00:00:00.200'], format: 'jpg' } },
      'zero_stream.mp4'
    ).catch((e: unknown) => e);
    expect(multiThumbZeroStreamErr).toBeInstanceOf(UnprocessableMediaInputError);
    expect((multiThumbZeroStreamErr as UnprocessableMediaInputError).retryable).toBe(false);
    expect((multiThumbZeroStreamErr as UnprocessableMediaInputError).refusalCode).toBe('unsupported_input');

    // Seek past EOF so FFmpeg writes unreadable MKV/WebM/FLV stubs (ffprobe non-zero exit) and a 0-packet AVI header stub.
    const pastEofMkv = generate('past-eof.mkv', ['-ss', '60', '-i', validMp4]);
    const mkvErr = await outputSizeError(fs.statSync(pastEofMkv).size, openMediaInput(validMp4, 'mp4'), requireOracleTool('ffmpeg'), 'mkv', pastEofMkv);
    expect(mkvErr).toBeInstanceOf(ConversionFailedError);
    expect(mkvErr?.message).toMatch(/unreadable|no media/);

    const pastEofAvi = generate('past-eof.avi', ['-ss', '60', '-i', validMp4]);
    const aviErr = await outputSizeError(fs.statSync(pastEofAvi).size, openMediaInput(validMp4, 'mp4'), requireOracleTool('ffmpeg'), 'avi', pastEofAvi);
    expect(aviErr).toBeInstanceOf(ConversionFailedError);
    expect(aviErr?.message).toMatch(/no media packets|no media streams|unreadable/);
  });
});
