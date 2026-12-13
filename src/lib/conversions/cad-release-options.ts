import { UnprocessableCadInputError, UnsupportedOptionError } from '../types';

/**
 * The `autocadVersion` option of `dxf` to `dwg`, `dwg` to `dwg` and `dwg` to `dxf`: the AutoCAD release of the file that is written. The values are the
 * reference service's enum for `autocad_version` (strings, `25` and `26` are R2.5 and R2.6, `9` to `14` are R9 to R14, the others are the year of the release).
 * Which of them the writer can honour was measured on 27 real drawings (entry 522 of docs/policy-decisions.md); the others are refused with the reason. A drawing that a written release cannot hold whole is refused by the read-back check of cad-dwg-writer.ts.
 */
export const AUTOCAD_VERSIONS = ['25', '26', '9', '10', '11', '12', '13', '14', '2000', '2004', '2007', '2010'] as const;
export type AutocadVersion = (typeof AUTOCAD_VERSIONS)[number];

export type CadOutputFormat = 'DWG' | 'DXF';

export interface CadRelease {
  /** The value of the option. */
  value: AutocadVersion;
  /** How the release is named in messages and warnings. */
  label: string;
  /** The release code at the start of the DWG the writer writes (`AC1015`); a later code is a newer release. */
  magic: string;
  /** The argument of `dxf2dwg --as`. */
  writerRelease: string;
  /** Why the release is refused; null for a release that is written. */
  refusal: string | null;
}

const NO_PLACE_FOR_ENTITIES =
  'the writer drops the records of the entity types that release has no place for (LWPOLYLINE, SPLINE, ELLIPSE, MTEXT, HATCH) and the file of most drawings cannot be read back whole';
const KEEPS_NOTHING = 'the writer keeps none of the drawing records at that release (0 of 25 test drawings read back whole)';

const RELEASES: Readonly<Record<AutocadVersion, CadRelease>> = {
  '25': { value: '25', label: 'AutoCAD R2.5', magic: 'AC1002', writerRelease: 'r2.5', refusal: KEEPS_NOTHING },
  '26': { value: '26', label: 'AutoCAD R2.6', magic: 'AC1003', writerRelease: 'r2.6', refusal: KEEPS_NOTHING },
  '9': { value: '9', label: 'AutoCAD R9', magic: 'AC1004', writerRelease: 'r9', refusal: KEEPS_NOTHING },
  '10': { value: '10', label: 'AutoCAD R10', magic: 'AC1006', writerRelease: 'r10', refusal: NO_PLACE_FOR_ENTITIES },
  '11': { value: '11', label: 'AutoCAD R11', magic: 'AC1009', writerRelease: 'r11', refusal: NO_PLACE_FOR_ENTITIES },
  '12': { value: '12', label: 'AutoCAD R12', magic: 'AC1009', writerRelease: 'r12', refusal: NO_PLACE_FOR_ENTITIES },
  '13': { value: '13', label: 'AutoCAD R13', magic: 'AC1012', writerRelease: 'r13', refusal: null },
  '14': { value: '14', label: 'AutoCAD R14', magic: 'AC1014', writerRelease: 'r14', refusal: null },
  '2000': { value: '2000', label: 'AutoCAD 2000', magic: 'AC1015', writerRelease: 'r2000', refusal: null },
  '2004': { value: '2004', label: 'AutoCAD 2004', magic: 'AC1018', writerRelease: 'r2004', refusal: null },
  '2007': { value: '2007', label: 'AutoCAD 2007', magic: 'AC1021', writerRelease: 'r2007', refusal: null },
  '2010': { value: '2010', label: 'AutoCAD 2010', magic: 'AC1024', writerRelease: 'r2010', refusal: null },
};

/** The release written when the request names none. */
export const DEFAULT_CAD_RELEASE: CadRelease = RELEASES['2000'];

const OFFERED = AUTOCAD_VERSIONS.filter((value) => RELEASES[value].refusal === null).join(', ');

/**
 * The release a request asks for: the default (AutoCAD 2000) when it names none or null. A value outside the enum is an unsupported option; a value
 * the writer cannot honour is a 422 that names the release, the format and the reason.
 */
export function resolveCadRelease(value: unknown, format: CadOutputFormat): CadRelease {
  if (value === undefined || value === null) return DEFAULT_CAD_RELEASE;
  const release = typeof value === 'string' && Object.hasOwn(RELEASES, value) ? RELEASES[value as AutocadVersion] : undefined;
  if (release === undefined) {
    throw new UnsupportedOptionError(`autocadVersion "${String(value)}" is not supported; use one of ${AUTOCAD_VERSIONS.join(', ')}`);
  }
  if (release.refusal !== null) {
    throw new UnprocessableCadInputError(`${release.label} ${format} cannot be written: ${release.refusal}. Use autocadVersion ${OFFERED}.`);
  }
  return release;
}
