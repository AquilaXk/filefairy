import { describe, expect, it } from 'vitest';
import { FORMAT_REGISTRY } from '../src/lib/registry';
import { convertFile } from '../src/lib/conversions';
import { OCCT_CONVERTER_MIME } from '../src/lib/conversions/cad-occt';

const TRIANGLE_STL = Buffer.from(
  'solid t\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid t\n',
  'utf-8'
);

describe('registry media types agree with engine output', () => {
  it('declares the IANA model/* media types for the STEP and IGES aliases', () => {
    expect(FORMAT_REGISTRY.step.mimeType).toBe('model/step');
    expect(FORMAT_REGISTRY.stp.mimeType).toBe('model/step');
    expect(FORMAT_REGISTRY.iges.mimeType).toBe('model/iges');
    expect(FORMAT_REGISTRY.igs.mimeType).toBe('model/iges');
  });

  it('matches the Open CASCADE converter media types to their target declarations', () => {
    for (const [target, mimeType] of Object.entries(OCCT_CONVERTER_MIME)) {
      expect(mimeType, target).toBe(FORMAT_REGISTRY[target].mimeType);
    }
  });

  it('returns the declared MIME type for STEP conversions of the in-process mesh writer', async () => {
    for (const target of ['step', 'stp'] as const) {
      const result = await convertFile(TRIANGLE_STL, 'stl', target, {}, 'mesh.stl');
      expect(result.mimeType, target).toBe(FORMAT_REGISTRY[target].mimeType);
    }
  });

  it('returns the declared MIME type for XPS conversions', async () => {
    const result = await convertFile(Buffer.from('first line\nsecond line\n', 'utf-8'), 'txt', 'xps', {}, 'note.txt');
    expect(result.filename).toBe('note.xps');
    expect(result.mimeType).toBe(FORMAT_REGISTRY.xps.mimeType);
  });
});
