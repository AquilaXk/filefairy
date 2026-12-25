import { NextRequest } from 'next/server';
import Ajv2020 from 'ajv/dist/2020';
import { describe, expect, it } from 'vitest';
import { GET as formatsGet } from '../src/app/api/formats/route';
import { buildPublicOpenApiDocument } from '../src/lib/api/openapi';
import { FORMAT_REGISTRY } from '../src/lib/registry';

const BASE_URL = 'http://localhost:3000';

interface PairSchema {
  type: string;
  description: string;
  additionalProperties: boolean;
  properties: Record<string, Record<string, unknown>>;
}

interface PairBody {
  pairs: Array<{
    source: string;
    target: string;
    optionsSchema: PairSchema;
    engines: Array<{ id: string; optionsSchema: PairSchema }>;
  }>;
}

async function getPair(source: string, target: string): Promise<PairBody['pairs'][number]> {
  const res = await formatsGet(new NextRequest(`${BASE_URL}/api/formats?source=${source}&target=${target}`));
  expect(res.status).toBe(200);
  const body = (await res.json()) as PairBody;
  expect(body.pairs).toHaveLength(1);
  return body.pairs[0];
}

describe('GET /api/formats pair and engine option schemas', () => {
  it('publishes a JSON Schema for a pair and fixes engine in each engine schema', async () => {
    const pair = await getPair('png', 'jpg');
    expect(pair.optionsSchema.type).toBe('object');
    expect(pair.optionsSchema.properties.quality).toBeDefined();
    expect(pair.optionsSchema.properties.width).toBeDefined();
    expect(pair.optionsSchema.properties.audioBitrate).toBeUndefined();
    expect(pair.engines.length).toBeGreaterThan(0);
    for (const engine of pair.engines) {
      expect(engine.optionsSchema.type).toBe('object');
      expect(engine.optionsSchema.properties.engine.const).toBe(engine.id);
      expect(engine.optionsSchema.properties.quality).toBeDefined();
    }
    expect(pair.optionsSchema.properties.engine.enum).toEqual(pair.engines.map((engine) => engine.id));

    const validate = new Ajv2020({ strict: true, allErrors: true }).compile(pair.optionsSchema);
    expect(validate({ quality: 80, width: 640 })).toBe(true);
    expect(validate({ quality: 0 })).toBe(false);
    expect(validate({ engine: 'not-an-engine' })).toBe(false);
    expect(validate({ engine: pair.engines[0].id })).toBe(true);
  });

  it('narrows the properties by pair: audio target, archive target, PDF source pages', async () => {
    const audio = await getPair('mp4', 'mp3');
    expect(audio.optionsSchema.properties.audioBitrate).toBeDefined();
    expect(audio.optionsSchema.properties.videoResolution).toBeUndefined();

    const archive = await getPair('zip', 'tar');
    expect(archive.optionsSchema.properties.compressionLevel).toBeDefined();
    expect(archive.optionsSchema.properties.password).toBeDefined();
    expect(archive.optionsSchema.properties.audioBitrate).toBeUndefined();

    const fromPdf = await getPair('pdf', 'jpg');
    expect(fromPdf.optionsSchema.properties.pages).toBeDefined();
    expect(fromPdf.optionsSchema.properties.dpi).toBeDefined();
    expect(fromPdf.optionsSchema.properties.password).toBeDefined();
  });

  it('keeps engine-specific options on the engine that reads them', async () => {
    const pair = await getPair('docx', 'pdf');
    expect(pair.optionsSchema.properties.pdfStandard).toBeDefined();
    expect(pair.optionsSchema.properties.pages).toBeDefined();
    const libreoffice = pair.engines.find((engine) => engine.id === 'libreoffice');
    const builtIn = pair.engines.find((engine) => engine.id === 'easyconvert');
    expect(libreoffice).toBeDefined();
    expect(libreoffice?.optionsSchema.properties.libreOfficeFilter).toBeDefined();
    expect(libreoffice?.optionsSchema.properties.imageDpi).toBeDefined();
    if (builtIn) {
      expect(builtIn.optionsSchema.properties.libreOfficeFilter).toBeUndefined();
      expect(builtIn.optionsSchema.properties.imageDpi).toBeUndefined();
      expect(builtIn.optionsSchema.properties.engine.const).toBe('easyconvert');
    }
  });

  it('strips internal validator keywords from the published schemas', async () => {
    const pair = await getPair('pdf', 'png');
    expect(JSON.stringify(pair.optionsSchema)).not.toContain('x-easyconvert-');
    expect(JSON.stringify(pair.optionsSchema)).not.toContain('x-filefairy-');
    expect(pair.optionsSchema.additionalProperties).toBe(true);
    expect(Object.keys(pair.optionsSchema.properties)).toEqual(expect.arrayContaining(['pages', 'dpi', 'quality']));
    const ajv = new Ajv2020({ strict: true });
    for (const engine of pair.engines) {
      const validate = ajv.compile(engine.optionsSchema);
      expect(validate({ dpi: 150, engine: engine.id })).toBe(true);
      expect(validate({ dpi: 150, engine: "not-this-engine" })).toBe(false);
    }
  });

  it('documents the pair schemas and the retry operation in OpenAPI', () => {
    const spec = buildPublicOpenApiDocument() as unknown as {
      components: { schemas: Record<string, { required?: string[]; properties?: Record<string, unknown> }> };
      paths: Record<string, Record<string, { operationId?: string; parameters?: Array<{ name: string }>; responses?: Record<string, unknown> }>>;
    };
    expect(spec.components.schemas.PairEngine.required).toContain('optionsSchema');
    expect(spec.components.schemas.PairEngines.required).toContain('optionsSchema');
    expect(spec.components.schemas.PairEngine.properties?.optionsSchema).toBeDefined();
    const retry = spec.paths['/api/v1/jobs/{id}/retry'].post;
    expect(retry.operationId).toBe('retryJobV1');
    expect(retry.parameters?.map((parameter) => parameter.name)).toEqual(['id']);
    expect(retry.responses?.['202']).toBeDefined();
    expect(retry.responses?.['409']).toBeDefined();
    expect(retry.responses?.['410']).toBeDefined();
  });

  it('exposes ocrDeskew, ocrDetectOrientation, ocrDensityThreshold, and ocrEngineMarkup in format optionsSchema and pair schemas', async () => {
    expect(FORMAT_REGISTRY.pdf.optionsSchema).toMatchObject({
      ocrEnabled: true,
      ocrLanguage: true,
      ocrMode: true,
      ocrDetectOrientation: true,
      ocrDeskew: true,
      ocrDensityThreshold: true,
      ocrEngineMarkup: true,
    });
    for (const xmlFmt of ['hocr', 'alto'] as const) {
      expect(FORMAT_REGISTRY[xmlFmt].optionsSchema).toMatchObject({
        ocrEnabled: true,
        ocrLanguage: true,
        ocrMode: true,
        ocrDetectOrientation: true,
        ocrDensityThreshold: true,
        ocrEngineMarkup: true,
      });
      expect(FORMAT_REGISTRY[xmlFmt].optionsSchema?.ocrDeskew).toBeUndefined();
    }
    for (const imgFmt of ['png', 'jpg', 'jpeg', 'webp', 'avif', 'tiff', 'tif', 'gif', 'bmp'] as const) {
      expect(FORMAT_REGISTRY[imgFmt].optionsSchema, imgFmt).toMatchObject({
        ocrEnabled: true,
        ocrLanguage: true,
        ocrMode: true,
        ocrDetectOrientation: true,
        ocrDeskew: true,
      });
    }

    const ocrPair = await getPair('png', 'pdf');
    expect(Object.keys(ocrPair.optionsSchema.properties)).toEqual(
      expect.arrayContaining([
        'ocrEnabled',
        'ocrLanguage',
        'ocrMode',
        'ocrDetectOrientation',
        'ocrDeskew',
        'ocrDensityThreshold',
        'ocrEngineMarkup',
      ])
    );

    expect(FORMAT_REGISTRY.pdf.targetFormats).toContain('json');
    const pdfJsonPair = await getPair('pdf', 'json');
    expect(pdfJsonPair.engines.map((engine) => engine.id)).toContain('easyconvert');
    expect(Object.keys(pdfJsonPair.optionsSchema.properties)).toEqual(
      expect.arrayContaining([
        'page',
        'pages',
        'password',
        'ocrEnabled',
        'ocrLanguage',
        'ocrMode',
        'ocrDetectOrientation',
        'ocrDeskew',
        'ocrDensityThreshold',
        'ocrEngineMarkup',
      ])
    );

    const csvJsonPair = await getPair('csv', 'json');
    expect(csvJsonPair.optionsSchema.properties.ocrEnabled).toBeUndefined();
  });
});
