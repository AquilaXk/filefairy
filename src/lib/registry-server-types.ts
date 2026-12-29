import type { FormatOptionsSchema, ResourceClass } from './types';

/** Server-only format metadata combined with `CLIENT_FORMAT_REGISTRY` in `src/lib/registry.ts`. */
export interface ServerFormatMetadata {
  mimeType: string;
  description: string;
  optionsSchema?: FormatOptionsSchema;
  available?: boolean;
  resourceClass?: ResourceClass;
}
