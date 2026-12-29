import type { ServerFormatMetadata } from './registry-server-types';

export const LOTUS_RELEASE3_METADATA: Record<string, ServerFormatMetadata> = {
  "123": { mimeType: "application/vnd.lotus-1-2-3", description: "Lotus 1-2-3 97, 98 and Millennium Edition workbook." },
  wk3: { mimeType: "application/vnd.lotus-1-2-3", description: "Lotus 1-2-3 Release 3 multi-sheet workbook." },
  wk4: { mimeType: "application/vnd.lotus-1-2-3", description: "Lotus 1-2-3 Release 4 and 5 multi-sheet workbook." },
};
