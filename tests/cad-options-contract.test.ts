import { describe, expect, it } from 'vitest';
import { GET as getOpenApiSpec } from '../src/app/api/openapi.json/route';
import { ConversionOptionsSchema } from '../src/lib/api/contracts/schemas';
import { validateOrProblem } from '../src/lib/api/contracts/validate';
import { AUTOCAD_VERSIONS } from '../src/lib/conversions/cad-release-options';

/**
 * The CAD options of the public request contract. `outputUnit` is the one option STEP and IGES conversions take (the unit of the
 * result); the four options of the old in-process tessellator (sample grid, watertightness gate, crease angle) are gone, because
 * nothing applies them. A request that still sends one is not rejected: the options schema leaves unknown keys alone for every key.
 */

const REMOVED_OPTIONS = ['uSamples', 'vSamples', 'allowOpenMesh', 'smoothingAngleDeg'];

describe('CAD options contract', () => {
  it.each(['mm', 'cm', 'm', 'in'])('accepts the unit %s', (outputUnit) => {
    const result = validateOrProblem(ConversionOptionsSchema, { outputUnit });
    expect(result.ok).toBe(true);
    expect(result.data).toEqual({ outputUnit });
  });

  it.each(['furlong', 'MM', '', 7])('rejects the unit %j with a 422', (outputUnit) => {
    const result = validateOrProblem(ConversionOptionsSchema, { outputUnit });
    expect(result.ok).toBe(false);
    expect(result.response?.status).toBe(422);
  });

  it('lists outputUnit and none of the removed options in the schema and in the OpenAPI document', async () => {
    const listed = Object.keys(ConversionOptionsSchema.properties);
    expect(listed).toContain('outputUnit');
    for (const name of REMOVED_OPTIONS) expect(listed, name).not.toContain(name);
    const document = JSON.stringify(await (await getOpenApiSpec()).json());
    expect(document).toContain('outputUnit');
    for (const name of REMOVED_OPTIONS) expect(document, name).not.toContain(name);
  });

  it.each([...AUTOCAD_VERSIONS])('accepts the AutoCAD release %j', (autocadVersion) => {
    const result = validateOrProblem(ConversionOptionsSchema, { autocadVersion });
    expect(result.ok).toBe(true);
    expect(result.data).toEqual({ autocadVersion });
  });

  it.each(['2013', '2018', '2', 'R12', '', 2000, 12, true, null])('rejects the AutoCAD release %j with a 422', (autocadVersion) => {
    const result = validateOrProblem(ConversionOptionsSchema, { autocadVersion });
    expect(result.ok).toBe(false);
    expect(result.response?.status).toBe(422);
  });

  it('lists autocadVersion with the enum of the reference in the OpenAPI document', async () => {
    const document = (await (await getOpenApiSpec()).json()) as {
      components: {
        schemas: {
          ConversionOptions: { properties: Record<string, { $ref?: string; enum?: unknown[] }> };
          AutocadVersion?: { type?: string; enum?: unknown[] };
        };
      };
    };
    expect(document.components.schemas.ConversionOptions.properties.autocadVersion).toEqual({
      $ref: '#/components/schemas/AutocadVersion',
    });
    expect(document.components.schemas.AutocadVersion).toMatchObject({
      type: 'string',
      enum: [...AUTOCAD_VERSIONS],
    });
  });

  it.each([true, false])('accepts the DWF option allLayouts %j', (allLayouts) => {
    const result = validateOrProblem(ConversionOptionsSchema, { allLayouts });
    expect(result.ok).toBe(true);
    expect(result.data).toEqual({ allLayouts });
  });

  it.each(['true', 'yes', 1, 0, null, {}])('rejects the DWF option allLayouts %j with a 422', (allLayouts) => {
    const result = validateOrProblem(ConversionOptionsSchema, { allLayouts });
    expect(result.ok).toBe(false);
    expect(result.response?.status).toBe(422);
  });

  it('lists allLayouts as a boolean in the OpenAPI document', async () => {
    const document = (await (await getOpenApiSpec()).json()) as { components: { schemas: { ConversionOptions: { properties: Record<string, { type?: string }> } } } };
    expect(document.components.schemas.ConversionOptions.properties.allLayouts.type).toBe('boolean');
  });

  it('treats a removed option like any unknown key: the request is valid and the key is left alone', () => {
    const result = validateOrProblem(ConversionOptionsSchema, { uSamples: 8, allowOpenMesh: true, quality: 80 });
    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({ quality: 80 });
  });
});
