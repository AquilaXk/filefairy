/**
 * The files a test may name as a sample: those of the real-world corpus and those of the regression corpus. A file is in
 * exactly one of them (tests/regression-corpus-manifest-real.test.ts), so an id finds one file whichever manifest holds it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { MANIFEST_PATH, readManifest, type CorpusFile } from './manifest';
import { readRegressionManifest } from './regression/manifest';

/** The DWFx files: DWFx is no registry format, so these files cannot be in the real-world corpus that every registry format's samples are converted from. */
const DWFX_MANIFEST_PATH = path.join(__dirname, '..', 'dwf', 'manifest.json');
/** Rare-format and OCR evaluation samples (pre-R13 DWG refusals, Word Wingdings check boxes, ICDAR 2013 bordered-table archive). */
const RARE_SAMPLES_MANIFEST_PATH = path.join(__dirname, 'rare-samples-manifest.json');

export function readTestSampleFiles(): CorpusFile[] {
  const realWorld = (JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) as { files: CorpusFile[] }).files;
  return [
    ...realWorld,
    ...readRegressionManifest().files,
    ...readManifest(DWFX_MANIFEST_PATH).files,
    ...readManifest(RARE_SAMPLES_MANIFEST_PATH).files,
  ];
}
