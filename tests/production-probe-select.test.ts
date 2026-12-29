import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { getAvailableTargetFormats, getFormatByExtension } from '../src/lib/registry';
import { readRemoteManifest } from '../bench/corpora';
import { readManifest } from '../bench/realworld/manifest';
import { readKnownRefusals } from '../bench/realworld/report';
import { parseCommand } from '../bench/production/args';
import { DAILY_MAX_PAIRS, DAILY_MIN_PAIRS, MAX_RAW_SAMPLE_BYTES, MAX_SAMPLE_BYTES, MIN_REPRESENTATIVE_BYTES, maxSampleBytes } from '../bench/production/config';
import { DAILY_PAIRS, dailyPairList } from '../bench/production/pairs';
import { corpusCandidates, DAMAGED_PROBE_SAMPLES, fixtureCandidates, formatOfName, indexCandidates, JPEG_PHOTO_FORMAT, loadSample, needsJsonArrayRoot, needsTabularToml, needsTomlRepresentable, rawFixtureCandidates, remoteManifestCandidates, type SampleCandidate } from '../bench/production/samples';
import { sampleSlot } from '../bench/production/probe';
import { advertisedPairs, CatalogueError, familyOf, parseCatalogue, parsePairList, selectPairs, splitPair } from '../bench/production/select';

/** Pair selection, sample choice and the command line of the production probe. */

const catalogue = parseCatalogue({
  formats: [
    { id: 'png', category: 'image', targetFormats: ['jpg', 'pdf', 'gone'] },
    { id: 'jpg', category: 'image', targetFormats: ['png'] },
    { id: 'pdf', category: 'document', targetFormats: ['txt'] },
    { id: 'txt', category: 'document', targetFormats: ['pdf'] },
    { id: 'gone', category: 'image', targetFormats: ['png'], available: false },
  ],
});

describe('the daily set', () => {
  it('has 4 to 6 pairs for each of the 13 format categories and 50 to 80 in all', () => {
    expect(Object.keys(DAILY_PAIRS)).toHaveLength(13);
    for (const [category, pairs] of Object.entries(DAILY_PAIRS)) {
      expect(pairs.length, category).toBeGreaterThanOrEqual(4);
      expect(pairs.length, category).toBeLessThanOrEqual(6);
    }
    expect(dailyPairList().length).toBeGreaterThanOrEqual(DAILY_MIN_PAIRS);
    expect(dailyPairList().length).toBeLessThanOrEqual(DAILY_MAX_PAIRS);
    expect(new Set(dailyPairList()).size).toBe(dailyPairList().length);
  });

  it('names pairs of the registry, filed under the category of their source format', () => {
    for (const [category, pairs] of Object.entries(DAILY_PAIRS)) {
      for (const pair of pairs) {
        const { source, target } = splitPair(pair);
        expect(getFormatByExtension(source)?.category, pair).toBe(category);
        expect(getAvailableTargetFormats(source).map((def) => def.id), pair).toContain(target);
      }
    }
  });

  it('has a small real sample for every source format within the daily size cap, without any download', () => {
    const index = indexCandidates([...corpusCandidates(readManifest()), ...fixtureCandidates()], 'daily');
    for (const pair of dailyPairList()) {
      const { source } = splitPair(pair);
      const best = index.get(source)?.[0];
      expect(best, `a sample for ${pair}`).toBeDefined();
      expect(best!.bytes).toBeLessThanOrEqual(MAX_SAMPLE_BYTES.daily);
    }
  });

  it('costs few credits: the sum over the set stays under 100', async () => {
    const { baseCredits } = await import('../src/lib/billing/credits');
    const total = dailyPairList().reduce((sum, pair) => sum + baseCredits(splitPair(pair).source, splitPair(pair).target), 0);
    expect(total).toBeLessThan(100);
  });
});

describe('selectPairs', () => {
  it('lists the pairs the catalogue advertises, both formats available, sorted', () => {
    expect(advertisedPairs(catalogue)).toEqual(['jpg->png', 'pdf->txt', 'png->jpg', 'png->pdf', 'txt->pdf']);
  });

  it('takes every advertised pair in the weekly mode', () => {
    expect(selectPairs(catalogue, { mode: 'weekly' }).pairs).toEqual(advertisedPairs(catalogue));
  });

  it('takes the daily pairs that are advertised and reports the others by name', () => {
    const selection = selectPairs(catalogue, { mode: 'daily' });
    expect(selection.pairs).toEqual(['png->jpg', 'png->pdf', 'pdf->txt']);
    expect(selection.pairs.every((pair) => advertisedPairs(catalogue).includes(pair))).toBe(true);
    expect(selection.notAdvertised.length).toBe(dailyPairList().length - selection.pairs.length);
  });

  it('takes a list given by hand in its order, reports a pair that is not advertised, and cuts at --limit', () => {
    const selection = selectPairs(catalogue, { mode: 'manual', pairs: ['png->pdf', 'png->nothing', 'jpg->png', 'png->jpg'], limit: 2 });
    expect(selection).toEqual({ pairs: ['png->pdf', 'jpg->png'], notAdvertised: ['png->nothing'] });
  });

  it('files a pair under the categories of its two formats', () => {
    expect(familyOf('png->pdf', catalogue)).toBe('image>document');
    expect(familyOf('png->unknown', catalogue)).toBe('image>unknown');
  });
});

describe('the catalogue and the pair list', () => {
  it('rejects a catalogue without formats or with a malformed one', () => {
    expect(() => parseCatalogue({})).toThrow(CatalogueError);
    expect(() => parseCatalogue({ formats: [] })).toThrow(CatalogueError);
    expect(() => parseCatalogue({ formats: [{ id: 'png', category: 'image', targetFormats: 'jpg' }] })).toThrow(/malformed/);
  });

  it('reads pairs from a comma list, once each', () => {
    expect(parsePairList(' png->jpg, docx->pdf ,png->jpg')).toEqual(['png->jpg', 'docx->pdf']);
    for (const bad of ['', 'png', 'png->', '->jpg', ',']) expect(() => parsePairList(bad), bad).toThrow();
  });
});

describe('the choice of sample', () => {
  const candidate = (id: string, bytes: number, over: Partial<SampleCandidate> = {}): SampleCandidate => ({ id, origin: 'corpus', bytes, format: 'docx', emptyInput: false, ...over });

  it('prefers a corpus file of a representative size, then a fixture, then a fuzzer case, then a file under a kilobyte; smaller first', () => {
    const list = [
      candidate('tiny', MIN_REPRESENTATIVE_BYTES - 1),
      candidate('clusterfuzz-minimized-x', 2000),
      candidate('fixture', 1500, { origin: 'fixture' }),
      candidate('big', 90_000),
      candidate('small', 3000),
    ];
    expect(indexCandidates(list, 'daily').get('docx')!.map((c) => c.id)).toEqual(['small', 'big', 'fixture', 'clusterfuzz-minimized-x', 'tiny']);
  });

  it('leaves out an empty input, an empty file and a file over the cap of the mode', () => {
    const list = [candidate('empty-input', 3000, { emptyInput: true }), candidate('zero', 0), candidate('huge', MAX_SAMPLE_BYTES.daily + 1), candidate('ok', 5000)];
    expect(indexCandidates(list, 'daily').get('docx')!.map((c) => c.id)).toEqual(['ok']);
    expect(indexCandidates(list, 'weekly').get('docx')!.map((c) => c.id)).toEqual(['ok', 'huge']);
  });

  it('allows only camera RAW formats a larger cap in weekly and manual runs, keeping daily small', () => {
    expect(maxSampleBytes('daily', 'iiq')).toBe(MAX_SAMPLE_BYTES.daily);
    expect(maxSampleBytes('weekly', 'iiq')).toBe(MAX_RAW_SAMPLE_BYTES);
    expect(maxSampleBytes('manual', 'pef')).toBe(MAX_RAW_SAMPLE_BYTES);
    expect(maxSampleBytes('weekly', 'pdf')).toBe(MAX_SAMPLE_BYTES.weekly);
    const raw = candidate('large.iiq', MAX_SAMPLE_BYTES.weekly + 1, { format: 'iiq' });
    const over = candidate('over.iiq', MAX_RAW_SAMPLE_BYTES + 1, { format: 'iiq' });
    expect(indexCandidates([raw, over], 'daily').get('iiq')).toBeUndefined();
    expect(indexCandidates([raw, over], 'weekly').get('iiq')?.map((c) => c.id)).toEqual(['large.iiq']);
    expect(indexCandidates([raw, over], 'manual').get('iiq')?.map((c) => c.id)).toEqual(['large.iiq']);
  });

  it('covers the six full-size camera RAW formats in weekly and manual runs through the pinned RAW fixtures', () => {
    const all = [...corpusCandidates(readManifest()), ...remoteManifestCandidates(readRemoteManifest()), ...rawFixtureCandidates(), ...fixtureCandidates()];
    const weekly = indexCandidates(all, 'weekly');
    const manual = indexCandidates(all, 'manual');
    const daily = indexCandidates(all, 'daily');
    for (const format of ['3fr', 'erf', 'iiq', 'mos', 'pef', 'x3f'] as const) {
      const best = weekly.get(format)?.[0];
      expect(best, `${format} weekly sample`).toBeDefined();
      expect(best!.bytes, `${format} exceeds the default weekly cap`).toBeGreaterThan(MAX_SAMPLE_BYTES.weekly);
      expect(best!.bytes, `${format} within the RAW cap`).toBeLessThanOrEqual(MAX_RAW_SAMPLE_BYTES);
      expect(manual.get(format)?.[0]?.id, `${format} manual sample`).toBe(best!.id);
      expect(daily.get(format), `${format} daily sample`).toBeUndefined();
    }
    expect(weekly.get('iiq')?.[0]?.id).toBe('raw-fixture-iiq.iiq');
  });

  it('keeps the camera RAW fixture fallbacks behind existing real-world, remote and committed fixture samples', () => {
    const existing = [...corpusCandidates(readManifest()), ...remoteManifestCandidates(readRemoteManifest()), ...fixtureCandidates()];
    const withRawFixtures = [...existing, ...rawFixtureCandidates()];
    for (const mode of ['daily', 'weekly', 'manual'] as const) {
      const before = indexCandidates(existing, mode);
      const after = indexCandidates(withRawFixtures, mode);
      for (const [format, list] of before) {
        expect(after.get(format)?.[0]?.id, `${mode} sample for ${format}`).toBe(list[0].id);
      }
    }
  });

  it('knows the registry format of a name, two-part extensions first', () => {
    expect(formatOfName('x.tar.gz')).toBe('tar.gz');
    expect(formatOfName('report.DOCX')).toBe('docx');
    expect(formatOfName('README')).toBeUndefined();
  });

  it('finds committed files for formats the corpus lacks, and never a test measurement', () => {
    const fixtures = fixtureCandidates();
    const formats = new Set(fixtures.map((fixture) => fixture.format));
    for (const format of ['epub', 'svg', 'ttf', 'flac', 'dxf', 'pcd', 'azw4', 'spx', 'bin']) expect(formats.has(format), format).toBe(true);
    expect(fixtures.some((fixture) => /truth|reference-decoded|manifest|provenance/i.test(fixture.id))).toBe(false);
  });

  it('includes pinned remote-manifest samples (such as DGN) strictly as fallbacks after real-world corpus files and committed fixtures', () => {
    const remote = remoteManifestCandidates(readRemoteManifest());
    const dgn = remote.filter((entry) => entry.format === 'dgn');
    expect(dgn.map((entry) => entry.id)).toEqual(expect.arrayContaining(['dgn-gdal-smalltest.dgn', 'dgn-gdal-test_dgnv8.dgn']));
    const ordered = indexCandidates(
      [
        candidate('tiny-fixture', MIN_REPRESENTATIVE_BYTES - 1, { origin: 'fixture' }),
        candidate('fixture-doc', 1500, { origin: 'fixture' }),
        candidate('remote-doc', 1600, { remote: dgn[0].remote }),
        candidate('realworld-doc', 2500, { corpus: { id: 'realworld-doc', source: 's', origin: { kind: 'file', url: 'https://example.org/a.docx' }, format: 'docx', size: 2500, sha256: '0'.repeat(64) } }),
      ],
      'daily'
    ).get('docx')!;
    expect(ordered.map((entry) => entry.id)).toEqual(['realworld-doc', 'fixture-doc', 'tiny-fixture', 'remote-doc']);
  });

  it('never displaces the top sample of any format already covered by the real-world corpus or committed fixtures', () => {
    const existing = [...corpusCandidates(readManifest()), ...fixtureCandidates()];
    const withRemote = [...existing, ...remoteManifestCandidates(readRemoteManifest())];
    for (const mode of ['daily', 'weekly'] as const) {
      const before = indexCandidates(existing, mode);
      const after = indexCandidates(withRemote, mode);
      for (const [format, list] of before) {
        expect(after.get(format)?.[0]?.id, `${mode} sample for ${format}`).toBe(list[0].id);
      }
    }
  });

  it('resolves representative samples within the weekly and daily caps for cavs, dgn, pcd, azw4, spx and bin', () => {
    const all = [...corpusCandidates(readManifest()), ...remoteManifestCandidates(readRemoteManifest()), ...fixtureCandidates()];
    for (const mode of ['daily', 'weekly'] as const) {
      const index = indexCandidates(all, mode);
      for (const format of ['cavs', 'dgn', 'pcd', 'azw4', 'spx', 'bin'] as const) {
        const best = index.get(format)?.[0];
        expect(best, `${mode} sample for ${format}`).toBeDefined();
        expect(best!.bytes, `${format} representative bytes`).toBeGreaterThanOrEqual(MIN_REPRESENTATIVE_BYTES);
        expect(best!.bytes, `${format} within ${mode} cap`).toBeLessThanOrEqual(MAX_SAMPLE_BYTES[mode]);
      }
    }
  });

  it('excludes DAMAGED_PROBE_SAMPLES and caller-supplied excludeIds in remoteManifestCandidates', () => {
    const remote = readRemoteManifest();
    const firstDgn = remote.samples.find((entry) => entry.id === 'dgn-gdal-smalltest.dgn');
    expect(firstDgn).toBeDefined();
    const syntheticDamaged = { ...firstDgn!, id: 'ffs-01200.m2ts', meta: { format: 'm2ts' } };
    const filtered = remoteManifestCandidates({ ...remote, samples: [syntheticDamaged, ...remote.samples] }, new Set(['dgn-gdal-smalltest.dgn']));
    const ids = new Set(filtered.map((entry) => entry.id));
    expect(ids.has('ffs-01200.m2ts')).toBe(false);
    expect(ids.has('dgn-gdal-smalltest.dgn')).toBe(false);
    expect(ids.has('dgn-gdal-test_dgnv8.dgn')).toBe(true);
  });

  it('routes content-specific pairs to samples that suit them: same-format JPEG photos, weba audio, svg fonts, TOML objects/tables and tabular JSON', () => {
    const categoryOf = (id: string): string =>
      id === 'svg' || id === 'svgfont'
        ? 'vector'
        : id === 'json' || id === 'yml' || id === 'yaml' || id === 'toml' || id === 'csv'
          ? 'data'
          : id === 'mpg'
            ? 'video'
            : id === 'weba' || id === 'mp3' || id === 'mid'
              ? 'audio'
              : 'image';
    expect(sampleSlot('jpeg', 'jpg', categoryOf)).toBe('jpeg+photo');
    expect(sampleSlot('jpg', 'jpg', categoryOf)).toBe('jpg+photo');
    expect(sampleSlot('jpeg', 'png', categoryOf)).toBe('jpeg');
    expect(sampleSlot('weba', 'mp3', categoryOf)).toBe('weba+sound');
    expect(sampleSlot('mid', 'mp3', categoryOf)).toBe('mid');
    expect(sampleSlot('svg', 'ttf', categoryOf)).toBe('svg+font');
    expect(sampleSlot('svg', 'png', categoryOf)).toBe('svg');
    expect(sampleSlot('json', 'toml', categoryOf)).toBe('json+toml');
    expect(sampleSlot('json', 'xlsx', categoryOf)).toBe('json+array');
    expect(sampleSlot('yml', 'toml', categoryOf)).toBe('yml+toml');
    expect(sampleSlot('yaml', 'xlsx', categoryOf)).toBe('yaml');
    expect(sampleSlot('toml', 'csv', categoryOf)).toBe('toml+table');
    expect(sampleSlot('toml', 'json', categoryOf)).toBe('toml');
  });

  it('reserves the colour photograph for same-format JPEG quality pairs without displacing the scan sample of the other JPEG pairs', () => {
    const fixtures = fixtureCandidates();
    const photo = fixtures.find((entry) => entry.id === 'tests/fixtures/golden/media/golden-photo.jpeg');
    expect(photo).toMatchObject({ format: JPEG_PHOTO_FORMAT, origin: 'fixture' });
    expect(indexCandidates(fixtures, 'weekly').get(JPEG_PHOTO_FORMAT)?.[0]?.id).toBe('tests/fixtures/golden/media/golden-photo.jpeg');
    expect(indexCandidates(fixtures, 'weekly').get('jpeg')?.[0]?.id).toBe('bench/corpus/scan.jpeg');
  });

  it('excludes the unhealthy partial or short media samples so the representative long clips and golden clips stand in', () => {
    const excluded = new Set(readKnownRefusals().filter((entry) => entry.target === undefined).map((entry) => entry.file));
    const index = indexCandidates([...corpusCandidates(readManifest(), excluded), ...fixtureCandidates()], 'weekly');
    for (const id of [
      'fate-matrixbench_mpeg2.lq1.mpg',
      'fate-luckynight-partial.rmvb',
      'fate-spygames-2mb.rmvb',
      'tika-testmp4.m4a',
      'fate-xhe_target_level.m4a',
      'fate-mp3ac325-4864-small.ts',
      'fate-h264_intra_first-small.ts',
      'tika-testflv.flv',
      'tika-testwebm.webm',
      'fate-coolitnow-partial.vob',
      'fate-dvd_single_frame.vob',
      'ffs-ss2.dvr',
      'fate-1242-small.mkv',
      'tika-testmkv.mkv',
      'fate-embedded-small.mp3',
      'tika-testvorbis.ogg',
      'tika-testvorbis_coverart.ogg',
    ]) expect(DAMAGED_PROBE_SAMPLES.has(id), id).toBe(true);
    expect(index.get('rmvb')?.[0]?.id).toBe('tests/fixtures/golden/media/golden-clip.rmvb');
    expect(index.get('flv')?.some((entry) => entry.id === 'tests/fixtures/golden/media/golden-clip.flv')).toBe(true);
    expect(index.get('mkv')?.some((entry) => entry.id === 'tests/fixtures/golden/media/golden-clip.mkv')).toBe(true);
    expect(index.get('ts')?.some((entry) => entry.id === 'tests/fixtures/golden/media/golden-clip.ts')).toBe(true);
    expect(index.get('mpg')?.some((entry) => entry.id === 'fate-t.mpg')).toBe(true);
    expect(index.get('m4a')?.[0]?.id).toBe('fate-102400samples_qt-lc-aac.m4a');
    expect(index.get('mp3')?.[0]?.id).toBe('wc-chest-in-chak-language.mp3');
    expect(index.get('ogg')?.[0]?.id).toBe('wc-en-au-reach-around.ogg');
    expect(index.get('webm')?.some((entry) => entry.id === 'wc-urmia_lake_drought.webm')).toBe(true);
    expect(index.get('vob')?.[0]?.id).toBe('ffs-title01-angle1.vob');
    expect(index.get('dvr')?.[0]?.id).toBe('ffs-fps_sample1.dvr');
  });

  it('excludes ultra-short and broken audio clips, selects the clean WAV speech file, keeps healthy small clips, and skips bench/corpus TypeScript scripts', () => {
    const excludedAudioClips = [
      'tika-testwav.wav',
      'cc-testaiff.aif',
      'tika-testau.au',
      'tika-testflac.oga',
      'tika-testopus.opus',
      'tika-testaacid3.aac',
      'fate-wma-mega-weird-24bit.wma',
      'libsndfile-wav-ms-adpcm.wav',
      'libsndfile-wav-ulaw.wav',
      'libsndfile-wav-pcm24.wav',
      'libsndfile-wav-pcm32.wav',
      'libsndfile-wav-float32.wav',
    ] as const;
    for (const id of excludedAudioClips) {
      expect(DAMAGED_PROBE_SAMPLES.has(id), id).toBe(true);
    }

    const excluded = new Set(readKnownRefusals().filter((entry) => entry.target === undefined).map((entry) => entry.file));
    const corpus = corpusCandidates(readManifest(), excluded);
    const fixtures = fixtureCandidates();
    const corpusIds = new Set(corpus.map((entry) => entry.id));
    for (const id of excludedAudioClips) {
      expect(corpusIds.has(id), `excluded clip ${id}`).toBe(false);
    }

    const all = [...corpus, ...fixtures];
    const daily = indexCandidates(all, 'daily');
    const weekly = indexCandidates(all, 'weekly');

    expect(daily.get('wav')?.[0]?.id).toBe('wc-ll-q117707514-oci-whistled-univ-c64-mutilar.wav');
    expect(weekly.get('wav')?.[0]?.id).toBe('wc-ll-q117707514-oci-whistled-univ-c64-mutilar.wav');
    expect(weekly.get('wave')?.[0]?.id).toBe('wc-ll-q117707514-oci-whistled-univ-c64-mutilar.wav');

    for (const format of ['aif', 'au', 'oga', 'opus', 'aac', 'wma'] as const) {
      const top = weekly.get(format)?.[0];
      expect(top, `${format} fallback sample`).toBeDefined();
      expect(DAMAGED_PROBE_SAMPLES.has(top!.id), `${format} top must not be excluded`).toBe(false);
    }

    // Healthy small audio clips must stay selected.
    expect(weekly.get('amr')?.[0]?.id).toBe('tika-testamr-wb.amr');
    expect(weekly.get('mka')?.[0]?.id).toBe('fate-flac_channel_layouts.mka');
    expect(weekly.get('m4a')?.[0]?.id).toBe('fate-102400samples_qt-lc-aac.m4a');
    expect(weekly.get('ogg')?.[0]?.id).toBe('wc-en-au-reach-around.ogg');
    expect(weekly.get('mp3')?.[0]?.id).toBe('wc-chest-in-chak-language.mp3');

    // TypeScript source scripts under bench/corpus/ must never be indexed as MPEG-TS candidates.
    const tsFixtures = fixtures.filter((entry) => entry.format === 'ts');
    expect(tsFixtures.some((entry) => entry.id.startsWith('bench/corpus/'))).toBe(false);
    expect(tsFixtures.map((entry) => entry.id)).toContain('tests/fixtures/golden/media/golden-clip.ts');
    expect(weekly.get('ts')?.some((entry) => entry.id.startsWith('bench/corpus/'))).toBe(false);
  });

  it('chooses a convertable sample for DWT and leaves the blank templates out of the probe', () => {
    const index = indexCandidates(corpusCandidates(readManifest()), 'weekly');
    for (const blank of ['autocad-mcp-ansi-b-mech.dwt', 'autocad-mcp-ansi-d-arch.dwt', 'autocad-mcp-iso-a1-arch.dwt']) {
      expect(DAMAGED_PROBE_SAMPLES.has(blank), blank).toBe(true);
    }
    expect(index.get('dwt')?.[0]?.id).toBe('autocad-mcp-iso-a3-mech.dwt');
  });

  it('marks a file as a TOML sample only when it has an object root and no null, and checks JSON array roots', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prodprobe-toml-'));
    try {
      const write = (name: string, text: string): string => {
        const file = path.join(dir, name);
        fs.writeFileSync(file, text);
        return file;
      };
      const objectJson = write('object.json', '{"a": 1, "b": {"c": [2, 3]}}');
      const arrayJson = write('array.json', '[{"a": 1}]');
      const nullJson = write('null.json', '{"a": null}');
      const objectYaml = write('object.yaml', 'a: 1\nb:\n  c: [2, 3]\n');
      const nullYaml = write('null.yaml', 'a:\non: push\n');
      expect(needsTomlRepresentable('json')(objectJson)).toBeNull();
      expect(needsTomlRepresentable('json')(arrayJson)).toMatch(/top-level|array/);
      expect(needsTomlRepresentable('json')(nullJson)).toMatch(/null/);
      expect(needsTomlRepresentable('yaml')(objectYaml)).toBeNull();
      expect(needsTomlRepresentable('yaml')(nullYaml)).toMatch(/null/);
      expect(needsJsonArrayRoot()(arrayJson)).toBeNull();
      expect(needsJsonArrayRoot()(objectJson)).toMatch(/not an array/);

      const tabularTomlFixture = path.resolve(__dirname, 'fixtures/golden/probe/data/sample-table.toml');
      const flatRootToml = write('flat.toml', 'name = "alpha"\ncount = 10\ntags = ["a", "b"]\n');
      const scalarArrayToml = write('scalars.toml', 'items = [1, 2, 3]\n');
      const nestedPyprojectToml = write(
        'rarfile-pyproject.toml',
        '[build-system]\nrequires = ["setuptools"]\n\n[project]\nname = "demo"\nversion = "1.0.0"\n'
      );
      const nestedRowToml = write('nested-row.toml', '[[rows]]\nid = 1\n[rows.meta]\nsource = "test"\n');
      const emptyToml = write('empty.toml', '# comment only\n');
      const invalidToml = write('invalid.toml', '= broken\n');
      const checkTabularToml = needsTabularToml();
      expect(fs.statSync(tabularTomlFixture).size).toBeGreaterThanOrEqual(MIN_REPRESENTATIVE_BYTES);
      expect(checkTabularToml(tabularTomlFixture)).toBeNull();
      expect(checkTabularToml(flatRootToml)).toBeNull();
      expect(checkTabularToml(scalarArrayToml)).toBeNull();
      expect(checkTabularToml(nestedPyprojectToml)).toBe('TOML document has nested or multiple tables, which flat CSV cannot represent');
      expect(checkTabularToml(nestedRowToml)).toBe('TOML document has nested or multiple tables, which flat CSV cannot represent');
      expect(checkTabularToml(emptyToml)).toMatch(/empty/);
      expect(checkTabularToml(invalidToml)).toMatch(/unreadable as TOML/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps daily pairs and merged coverage formats healthy when whole-file known-refusals exclusions are applied', () => {
    const excluded = new Set(readKnownRefusals().filter((entry) => entry.target === undefined).map((entry) => entry.file));
    const all = [...corpusCandidates(readManifest(), excluded), ...remoteManifestCandidates(readRemoteManifest(), excluded), ...fixtureCandidates()];
    const allIds = new Set(all.map((entry) => entry.id));
    for (const bad of DAMAGED_PROBE_SAMPLES.keys()) expect(allIds.has(bad), `damaged sample ${bad}`).toBe(false);
    for (const refused of excluded) expect(allIds.has(refused), `known refusal ${refused}`).toBe(false);

    const dailyIndex = indexCandidates(all, 'daily');
    for (const pair of dailyPairList()) {
      const { source } = splitPair(pair);
      expect(dailyIndex.get(source)?.[0], `daily sample for ${pair}`).toBeDefined();
    }
    for (const mode of ['daily', 'weekly'] as const) {
      const index = indexCandidates(all, mode);
      for (const format of ['cavs', 'dgn', 'pcd', 'azw4', 'spx', 'bin', 'm2ts', 'jpeg', 'dif', 'chm', 'ape'] as const) {
        expect(index.get(format)?.[0], `${mode} sample for ${format}`).toBeDefined();
      }
      expect(index.get('m2ts')?.[0]?.id).toBe('bench/corpus/clip.m2ts');
      expect(index.get('jpeg')?.[0]?.id).toBe('bench/corpus/scan.jpeg');
      expect(index.get('dif')?.[0]?.id).toBe('bench/corpus/data/table.dif');
    }
    expect(indexCandidates(all, 'weekly').get('dmg')?.[0]?.id).toBeDefined();
  });

  it('resolves extension aliases and same-container variants through canonical sample candidates', () => {
    const all = [...corpusCandidates(readManifest()), ...remoteManifestCandidates(readRemoteManifest()), ...rawFixtureCandidates(), ...fixtureCandidates()];
    const weekly = indexCandidates(all, 'weekly');
    for (const [alias, canonical] of Object.entries({
      markdown: 'md',
      mpe: 'mpg',
      '3gpp': '3gp',
      djv: 'djvu',
      hif: 'heif',
      icb: 'tga',
      jfif: 'jpg',
      wave: 'wav',
      dps: 'ppt',
      pot: 'ppt',
      dws: 'dwg',
      presentation: 'pptx',
      keynotes: 'key',
    })) {
      expect(weekly.get(alias)?.[0]?.id, alias).toBe(weekly.get(canonical)?.[0]?.id);
    }
    for (const format of ['ace', 'cbc', 'cbt', 'cb7', 'cbr', 'et', 'f4v', 'iso', 'kdc', 'mod', 'odd', 'oxps', 'pdfa', 'psb', 'rz', 'tcr', 'tzo', 'ultrahdr', 'webpvideo', 'xvid', 'z']) {
      expect(weekly.get(format)?.[0], format).toBeDefined();
    }

    // `weba` is audio-only WebM and must never inherit video-only `.webm` corpus samples.
    expect(weekly.get('weba')?.[0]?.id).toBe('tests/fixtures/golden/probe/media/sample.weba');
    expect(weekly.get('weba')?.every((entry) => !entry.id.endsWith('.webm'))).toBe(true);

    // Aliases with their own corpus files keep own corpus samples ahead of canonical fallback, while retaining canonical fallback after them.
    const mpegList = weekly.get('mpeg') ?? [];
    expect(mpegList[0]?.id).toBe('samples-eof.mpeg');
    const ownMpegIndex = mpegList.findIndex((entry) => entry.id === 'samples-eof.mpeg');
    const canonicalMpgIndex = mpegList.findIndex((entry) => entry.id === 'fate-pcm_aud.mpg');
    expect(canonicalMpgIndex).toBeGreaterThan(ownMpegIndex);

    // Aliases without own corpus files still inherit real canonical corpus samples ahead of committed fixtures.
    expect(weekly.get('qt')?.[0]).toMatchObject({ id: weekly.get('mov')?.[0]?.id, origin: 'corpus' });
    expect(weekly.get('alac')?.[0]).toMatchObject({ id: weekly.get('m4a')?.[0]?.id, origin: 'corpus' });
    expect(weekly.get('pdfa')?.[0]).toMatchObject({ id: weekly.get('pdf')?.[0]?.id, origin: 'corpus' });
    expect(weekly.get('webpvideo')?.[0]).toMatchObject({ id: weekly.get('webp')?.[0]?.id, origin: 'corpus' });

    // Tabular TOML fixture is indexed for `toml -> csv` without displacing real-world `rarfile-pyproject.toml` on other TOML targets.
    const tomlList = weekly.get('toml') ?? [];
    expect(tomlList[0]?.id).toBe('rarfile-pyproject.toml');
    expect(tomlList.some((entry) => entry.id === 'tests/fixtures/golden/probe/data/sample-table.toml')).toBe(true);
  });
});

describe('loading a sample', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prodprobe-samples-'));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'x.txt');
  fs.writeFileSync(file, 'hello');

  const fixture = (id: string, p: string): SampleCandidate => ({ id, origin: 'fixture', bytes: 5, format: 'txt', emptyInput: false, path: p });

  it('takes the next candidate when the first cannot be read, and lists the one that failed', async () => {
    const loaded = await loadSample([fixture('missing', path.join(dir, 'nope.txt')), fixture('x', file)], { cacheDir: dir, attempts: 3 });
    expect(loaded.sample?.candidate.id).toBe('x');
    expect(loaded.unavailable.map((entry) => entry.file)).toEqual(['missing']);
  });

  it('gives none after `attempts` unreadable candidates', async () => {
    const loaded = await loadSample([fixture('a', path.join(dir, 'a')), fixture('b', path.join(dir, 'b')), fixture('c', file)], { cacheDir: dir, attempts: 2 });
    expect(loaded.sample).toBeNull();
    expect(loaded.unavailable).toHaveLength(2);
  });

  it('fetches nothing when a corpus file is already cached under its digest, and rejects bytes that differ from the manifest', async () => {
    const bytes = Buffer.from('cached corpus bytes');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    fs.writeFileSync(path.join(dir, 'corpus-1'), bytes);
    const server = http.createServer((_req, res) => res.end('other bytes entirely'));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/file`;
    const corpus = (id: string, digest: string): SampleCandidate => ({
      id, origin: 'corpus', bytes: bytes.length, format: 'txt', emptyInput: false,
      corpus: { id, source: 's', origin: { kind: 'file', url }, format: 'txt', size: bytes.length, sha256: digest },
    });
    try {
      expect((await loadSample([corpus('corpus-1', sha256)], { cacheDir: dir, attempts: 1 })).sample?.file).toBe(path.join(dir, 'corpus-1'));
      const changed = await loadSample([corpus('corpus-2', sha256)], { cacheDir: dir, attempts: 1 });
      expect(changed.sample).toBeNull();
      expect(changed.unavailable).toEqual([{ file: 'corpus-2', reason: expect.stringContaining('manifest says') }]);

      const defaultRemotePath = path.join(dir, 'remote', 'cad', sha256);
      fs.mkdirSync(path.dirname(defaultRemotePath), { recursive: true });
      fs.writeFileSync(defaultRemotePath, bytes);
      const remoteCandidate = (id: string, digest: string, size: number = bytes.length): SampleCandidate => ({
        id,
        origin: 'corpus',
        bytes: size,
        format: 'dgn',
        emptyInput: false,
        remote: {
          id,
          family: 'cad',
          class: 'dgn-v7',
          set: 'gdal-dgn-test-data',
          description: 'Test remote DGN fixture',
          licence: 'MIT',
          origin: { kind: 'file', url },
          bytes: size,
          sha256: digest,
          meta: { format: 'dgn' },
        },
      });
      expect((await loadSample([remoteCandidate('remote-1.dgn', sha256)], { cacheDir: dir, attempts: 1 })).sample?.file).toBe(defaultRemotePath);

      const remoteChanged = await loadSample([remoteCandidate('remote-2.dgn', 'f'.repeat(64), 'other bytes entirely'.length)], { cacheDir: dir, attempts: 1 });
      expect(remoteChanged.sample).toBeNull();
      expect(remoteChanged.unavailable).toEqual([{ file: 'remote-2.dgn', reason: expect.stringContaining('the manifest pins') }]);
    } finally {
      server.close();
    }
  });
});

describe('the command line', () => {
  it('defaults to the daily mode against production with one request at a time', () => {
    const command = parseCommand([]);
    expect(command.options).toMatchObject({ mode: 'daily', concurrency: 1, forceAsync: false, rawSync: false });
    expect(command.baseUrl).toBe('https://convert.aquilaxk.site');
  });

  it('enables single-RTT inline binary sync mode only when --raw-sync is passed', () => {
    expect(parseCommand(['--raw-sync']).options.rawSync).toBe(true);
    expect(parseCommand(['--pairs', 'png->jpg', '--raw-sync']).options).toMatchObject({ mode: 'manual', rawSync: true, forceAsync: false });
  });

  it('runs the weekly mode with two in flight and a longer cap', () => {
    const daily = parseCommand(['--mode', 'daily']).options;
    const weekly = parseCommand(['--mode', 'weekly']).options;
    expect(weekly.concurrency).toBe(2);
    expect(weekly.timeCapMs).toBeGreaterThan(daily.timeCapMs);
  });

  it('is a manual run when pairs are given, with the list and the limit', () => {
    expect(parseCommand(['--pairs', 'png->pdf,docx->pdf,mp3->wav', '--limit', '3']).options).toMatchObject({ mode: 'manual', pairs: ['png->pdf', 'docx->pdf', 'mp3->wav'], limit: 3 });
  });

  it('refuses more than two requests in flight, an unknown mode, an unknown flag and a bad limit', () => {
    expect(() => parseCommand(['--concurrency', '3'])).toThrow(/at most 2/);
    expect(() => parseCommand(['--mode', 'hourly'])).toThrow(/daily or weekly/);
    expect(() => parseCommand(['--surprise'])).toThrow(/unknown arguments/);
    expect(() => parseCommand(['--limit', '0'])).toThrow(/positive integer/);
  });
});
