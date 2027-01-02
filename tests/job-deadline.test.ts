import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  JOB_DEADLINE_DEFAULTS,
  JobDeadlineError,
  syncDeadlineMs,
  JOB_DEADLINE_ENV,
  conversionDeadlineMs,
  jobDeadlineFamily,
  jobDeadlineMs,
  jobDeadlineSettings,
} from '../src/lib/queue/job-deadline';
import { CONFIG_SCHEMA } from '../src/lib/config/schema';
import { ConfigurationError, parseConfig } from '../src/lib/config';

/**
 * The deadline of a conversion job is one pure function of the owner's tier and the size of the work. These
 * tests state the numbers literally (they are the documented defaults) so a changed default is a visible edit.
 */

const MIB = 1024 * 1024;
const FREE_BASE = 120_000;
const FREE_MAX = 3_600_000;
const PER_MIB = 2_000;
const PER_MEDIA_SECOND = 3_000;

describe('jobDeadlineMs defaults', () => {
  it('gives an empty input the base of its tier', () => {
    expect(jobDeadlineMs({ tier: 'free', family: 'bytes', inputBytes: 0 })).toBe(FREE_BASE);
    expect(jobDeadlineMs({ tier: 'paid', family: 'bytes', inputBytes: 0 })).toBe(120_000);
  });

  it('adds the per-MiB allowance and rounds a partial MiB up', () => {
    expect(jobDeadlineMs({ tier: 'free', family: 'bytes', inputBytes: MIB })).toBe(FREE_BASE + PER_MIB);
    expect(jobDeadlineMs({ tier: 'free', family: 'bytes', inputBytes: 10 * MIB })).toBe(FREE_BASE + 10 * PER_MIB);
    expect(jobDeadlineMs({ tier: 'free', family: 'bytes', inputBytes: 10 * MIB + 1 })).toBe(FREE_BASE + 11 * PER_MIB);
  });

  it('stops at the maximum of the tier, exactly at the boundary', () => {
    const mibsToMax = (FREE_MAX - FREE_BASE) / PER_MIB;
    expect(jobDeadlineMs({ tier: 'free', family: 'bytes', inputBytes: (mibsToMax - 1) * MIB })).toBe(FREE_MAX - PER_MIB);
    expect(jobDeadlineMs({ tier: 'free', family: 'bytes', inputBytes: mibsToMax * MIB })).toBe(FREE_MAX);
    expect(jobDeadlineMs({ tier: 'free', family: 'bytes', inputBytes: mibsToMax * MIB + 1 })).toBe(FREE_MAX);
    expect(jobDeadlineMs({ tier: 'free', family: 'bytes', inputBytes: 10_000 * MIB })).toBe(FREE_MAX);
    expect(jobDeadlineMs({ tier: 'paid', family: 'bytes', inputBytes: 10_000 * MIB })).toBe(3_600_000);
  });

  it('treats an unknown or missing tier as the free tier and reads a tier in any case', () => {
    const free = jobDeadlineMs({ tier: 'free', family: 'bytes', inputBytes: MIB });
    expect(jobDeadlineMs({ family: 'bytes', inputBytes: MIB })).toBe(free);
    expect(jobDeadlineMs({ tier: 'platinum', family: 'bytes', inputBytes: MIB })).toBe(free);
    expect(jobDeadlineMs({ tier: 'PAID', family: 'bytes', inputBytes: MIB })).toBe(
      jobDeadlineMs({ tier: 'paid', family: 'bytes', inputBytes: MIB })
    );
  });

  it('gives a document the maximum of its tier whatever its size, since its pages are not known before it is converted', () => {
    for (const [tier, max] of [['free', FREE_MAX], ['paid', 3_600_000]] as const) {
      expect(jobDeadlineMs({ tier, family: 'document', inputBytes: 0 }), tier).toBe(max);
      expect(jobDeadlineMs({ tier, family: 'document', inputBytes: 3 * MIB }), tier).toBe(max);
      expect(jobDeadlineMs({ tier, family: 'document' }), tier).toBe(max);
    }
  });

  it('is not changed by the settings that scale the other work, for a document', () => {
    const tuned = jobDeadlineSettings({ JOB_DEADLINE_BASE_MS_FREE: '1000', JOB_DEADLINE_PER_MIB_MS: '1' });
    expect(jobDeadlineMs({ tier: 'free', family: 'document', inputBytes: MIB }, tuned)).toBe(FREE_MAX);
    expect(jobDeadlineMs({ tier: 'free', family: 'bytes', inputBytes: MIB }, tuned)).toBe(1_001);
  });

  it('sums the size and media allowances before the maximum applies', () => {
    expect(jobDeadlineMs({ tier: 'free', family: 'media', inputBytes: 5 * MIB, mediaSeconds: 30 })).toBe(
      FREE_BASE + 5 * PER_MIB + 30 * PER_MEDIA_SECOND
    );
    expect(jobDeadlineMs({ tier: 'free', family: 'media', inputBytes: 5 * MIB })).toBe(FREE_BASE + 5 * PER_MIB);
  });

  it('gives work of unknown size the maximum of the tier, never no limit', () => {
    expect(jobDeadlineMs({ tier: 'free', family: 'bytes' })).toBe(FREE_MAX);
    expect(jobDeadlineMs({ tier: 'paid', family: 'media' })).toBe(3_600_000);
  });

  it('never shrinks when the work grows', () => {
    let previous = 0;
    for (const mibs of [0, 1, 2, 7, 50, 249, 270, 5000]) {
      const value = jobDeadlineMs({ tier: 'free', family: 'bytes', inputBytes: mibs * MIB });
      expect(value).toBeGreaterThanOrEqual(previous);
      previous = value;
    }
  });

  it('caps the free tier at 60 minutes (unified free-mode limit, entry 660)', () => {
    expect(FREE_MAX).toBe(60 * 60_000);
    expect(jobDeadlineSettings().maxMs.free).toBe(FREE_MAX);
    expect(jobDeadlineMs({ tier: 'free', family: 'document', inputBytes: 0 })).toBe(FREE_MAX);
  });
});

describe('jobDeadlineMs input checks', () => {
  it.each([
    ['a negative size', { inputBytes: -1 }],
    ['a size that is not finite', { inputBytes: Number.POSITIVE_INFINITY }],
    ['a size that is NaN', { inputBytes: Number.NaN }],
    ['a negative media length', { inputBytes: 0, mediaSeconds: -1 }],
    ['a media length that is NaN', { inputBytes: 0, mediaSeconds: Number.NaN }],
  ])('refuses %s instead of guessing', (_label, extra) => {
    expect(() => jobDeadlineMs({ tier: 'free', family: 'document', ...extra } as never)).toThrow(RangeError);
  });
});

describe('syncDeadlineMs', () => {
  it('holds a synchronous request to the synchronous cap and leaves a shorter deadline alone', () => {
    const settings = jobDeadlineSettings({});
    expect(syncDeadlineMs(600_000, settings)).toBe(90_000);
    expect(syncDeadlineMs(90_001, settings)).toBe(90_000);
    expect(syncDeadlineMs(90_000, settings)).toBe(90_000);
    expect(syncDeadlineMs(62_000, settings)).toBe(62_000);
    expect(syncDeadlineMs(600_000, jobDeadlineSettings({ SYNC_DEADLINE_MAX_MS: '5000' }))).toBe(5_000);
  });

  it('refuses a malformed synchronous cap', () => {
    expect(() => jobDeadlineSettings({ SYNC_DEADLINE_MAX_MS: '2m' })).toThrow(/SYNC_DEADLINE_MAX_MS/);
  });
});

describe('deadline errors', () => {
  it('are a JobDeadlineError (a RangeError), so a route can answer them without internals', () => {
    for (const make of [
      () => jobDeadlineSettings({ JOB_DEADLINE_PER_MIB_MS: 'x' }),
      () => jobDeadlineMs({ tier: 'free', family: 'bytes', inputBytes: -1 }),
    ]) {
      try {
        make();
        throw new Error('no error');
      } catch (error) {
        expect(error).toBeInstanceOf(JobDeadlineError);
        expect(error).toBeInstanceOf(RangeError);
        expect((error as Error).name).toBe('JobDeadlineError');
        expect((error as Error).message).toMatch(/^(JOB_DEADLINE_PER_MIB_MS must be an integer from 1 to 2147483647|inputBytes must be a finite number of at least 0, got -1)/);
      }
    }
  });
});

describe('jobDeadlineFamily', () => {
  it('puts documents, presentations, spreadsheets and ebooks in the document family', () => {
    for (const source of ['pdf', 'docx', 'pptx', 'xlsx', 'epub']) {
      expect(jobDeadlineFamily(source, 'txt'), source).toBe('document');
    }
  });

  it('counts audio and video by media length, whichever side is the media', () => {
    expect(jobDeadlineFamily('mp4', 'webm')).toBe('media');
    expect(jobDeadlineFamily('wav', 'mp3')).toBe('media');
    expect(jobDeadlineFamily('mp4', 'jpg')).toBe('media');
  });

  it('counts everything else by size', () => {
    for (const [source, target] of [['png', 'webp'], ['zip', 'tar'], ['csv', 'json']]) {
      expect(jobDeadlineFamily(source, target), source).toBe('bytes');
    }
  });
});

describe('conversionDeadlineMs', () => {
  it('derives the family from the formats and uses the size of the file', () => {
    expect(conversionDeadlineMs({ tier: 'free', sourceFormat: 'png', targetFormat: 'webp', inputBytes: 2 * MIB })).toBe(
      FREE_BASE + 2 * PER_MIB
    );
    expect(conversionDeadlineMs({ tier: 'free', sourceFormat: '.PDF', targetFormat: 'txt', inputBytes: 2 * MIB })).toBe(
      FREE_MAX
    );
  });

  it('gives a job without a known size the maximum of the tier', () => {
    expect(conversionDeadlineMs({ tier: 'free', sourceFormat: 'bin', targetFormat: 'bin' })).toBe(FREE_MAX);
    expect(conversionDeadlineMs({ tier: 'free', sourceFormat: 'bin', targetFormat: 'bin', inputBytes: 0 })).toBe(FREE_BASE);
  });
});

describe('jobDeadlineSettings', () => {
  it('returns the documented defaults from an empty environment', () => {
    const settings = jobDeadlineSettings({});
    expect(settings).toEqual({
      baseMs: { free: 120_000, paid: 120_000 },
      maxMs: { free: 3_600_000, paid: 3_600_000 },
      perMibMs: 2_000,
      perMediaSecondMs: 3_000,
      syncMaxMs: 90_000,
    });
  });

  it('reads every setting from the environment and treats a blank value as unset', () => {
    const settings = jobDeadlineSettings({
      JOB_DEADLINE_BASE_MS_FREE: '5000',
      JOB_DEADLINE_MAX_MS_FREE: '9000',
      JOB_DEADLINE_PER_MIB_MS: '11',
      JOB_DEADLINE_PER_MEDIA_SECOND_MS: '13',
      JOB_DEADLINE_BASE_MS_PAID: '  ',
    });
    expect(settings.baseMs.free).toBe(5000);
    expect(settings.maxMs.free).toBe(9000);
    expect(settings.perMibMs).toBe(11);
    expect(settings.perMediaSecondMs).toBe(13);
    expect(settings.baseMs.paid).toBe(120_000);
  });

  it.each(['abc', '1.5', '-1', '0', '99999999999999999999', '1e3'])('refuses the malformed value %j instead of using a default', (value) => {
    expect(() => jobDeadlineSettings({ JOB_DEADLINE_PER_MIB_MS: value })).toThrow(/JOB_DEADLINE_PER_MIB_MS/);
  });

  it('refuses a base above the maximum of its tier', () => {
    expect(() => jobDeadlineSettings({ JOB_DEADLINE_MAX_MS_FREE: '600000', JOB_DEADLINE_BASE_MS_FREE: '700000' })).toThrow(/JOB_DEADLINE_BASE_MS_FREE/);
  });

  it.each(['JOB_DEADLINE_MAX_MS_FREE', 'JOB_DEADLINE_MAX_MS_PAID'])(
    'refuses %s above one hour, the longest a job directory is kept before the staging sweep takes it',
    (name) => {
      expect(() => jobDeadlineSettings({ [name]: '3600001' })).toThrow(new RegExp(name));
      expect(jobDeadlineSettings({ JOB_DEADLINE_MAX_MS_FREE: '3600000', JOB_DEADLINE_MAX_MS_PAID: '3600000' }).maxMs.free).toBe(3_600_000);
    }
  );

  it('applies the environment in the deadline', () => {
    const env = { JOB_DEADLINE_BASE_MS_FREE: '1000', JOB_DEADLINE_MAX_MS_FREE: '4000', JOB_DEADLINE_PER_MIB_MS: '500' };
    expect(jobDeadlineMs({ tier: 'free', family: 'bytes', inputBytes: 2 * MIB }, jobDeadlineSettings(env))).toBe(2000);
    expect(jobDeadlineMs({ tier: 'free', family: 'bytes', inputBytes: 100 * MIB }, jobDeadlineSettings(env))).toBe(4000);
  });
});

describe('the settings are documented configuration', () => {
  const byName = new Map(CONFIG_SCHEMA.map((spec) => [spec.name, spec]));
  const configDoc = readFileSync(path.resolve(__dirname, '..', 'docs', 'configuration.md'), 'utf8');

  it('declares every deadline variable in the configuration schema with the default the code uses', () => {
    expect(Object.values(JOB_DEADLINE_ENV).length).toBe(7);
    expect(byName.has('JOB_DEADLINE_PER_PAGE_MS')).toBe(false);
    expect(configDoc).not.toContain('JOB_DEADLINE_PER_PAGE_MS');
    for (const [key, name] of Object.entries(JOB_DEADLINE_ENV)) {
      const spec = byName.get(name);
      expect(spec, name).toBeDefined();
      expect(spec?.default, name).toBe(JOB_DEADLINE_DEFAULTS[key as keyof typeof JOB_DEADLINE_ENV]);
      expect(spec?.roles, name).toEqual(['web', 'worker']);
      expect(configDoc, name).toContain(name);
    }
  });
});

describe('start-up configuration check of the deadline settings', () => {
  it('stops the process for a base above the maximum of its tier, naming the variable and not the value', () => {
    try {
      parseConfig({ JOB_DEADLINE_MAX_MS_PAID: '1000000', JOB_DEADLINE_BASE_MS_PAID: '3000000' });
      throw new Error('parseConfig accepted a base above the maximum');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigurationError);
      const failure = (error as ConfigurationError).failures.find((f) => f.variable === 'JOB_DEADLINE_BASE_MS_PAID');
      expect(failure?.rule).toBe('must not exceed JOB_DEADLINE_MAX_MS_PAID');
      expect((error as Error).message).not.toContain('3000000');
    }
  });

  it('stops the process for a maximum above one hour', () => {
    expect(() => parseConfig({ JOB_DEADLINE_MAX_MS_PAID: '3600001' })).toThrow(/JOB_DEADLINE_MAX_MS_PAID/);
    expect(parseConfig({ JOB_DEADLINE_MAX_MS_PAID: '3600000' }).JOB_DEADLINE_MAX_MS_PAID).toBe(3_600_000);
  });

  it('stops the process for a malformed value, with no fallback to the default', () => {
    expect(() => parseConfig({ JOB_DEADLINE_PER_MIB_MS: '10s' })).toThrow(/JOB_DEADLINE_PER_MIB_MS/);
  });

  it('accepts the defaults and a consistent override', () => {
    expect(parseConfig({}).JOB_DEADLINE_MAX_MS_FREE).toBe(3_600_000);
    expect(parseConfig({ JOB_DEADLINE_BASE_MS_FREE: '1000', JOB_DEADLINE_MAX_MS_FREE: '2000' }).JOB_DEADLINE_MAX_MS_FREE).toBe(2000);
  });
});
