import type { NamedTaskMap } from '../jobs/named-tasks';
import type { ConversionOptions } from '../types';

export type PresetKind = 'convert' | 'tasks';

export const PRESET_ID_PATTERN = /^prs_[a-f0-9]{32}$/;
export const MAX_PRESETS_PER_ACCOUNT = 100;
export const MAX_PRESET_JSON_BYTES = 32 * 1024;
export const MAX_PRESET_NAME_LENGTH = 100;
export const MAX_PRESET_DESCRIPTION_LENGTH = 500;

export interface PresetRecord {
  id: string;
  userId: string;
  name: string;
  description?: string;
  kind: PresetKind;
  sourceFormat?: string;
  targetFormat?: string;
  options?: ConversionOptions;
  tasks?: NamedTaskMap;
  createdAt: number;
  updatedAt: number;
}

export interface PresetCreateInput {
  name: string;
  description?: string;
  kind: PresetKind;
  sourceFormat?: string;
  targetFormat?: string;
  options?: ConversionOptions;
  tasks?: NamedTaskMap;
}

export interface PresetUpdateInput {
  name?: string;
  description?: string | null;
  kind?: PresetKind;
  sourceFormat?: string | null;
  targetFormat?: string | null;
  options?: ConversionOptions | null;
  tasks?: NamedTaskMap | null;
}
