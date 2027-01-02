import { normalizeGraphNodes, type JobGraph } from '../jobs/graph';
import { websiteCaptureEnabled } from './capture-flag';
import { CaptureUnavailableError } from './website-capture-errors';

export { websiteCaptureEnabled };

/** The graph operation of a website capture. */
const CAPTURE_OPERATION = 'capture.website';
/** The formats a page is captured as. */
export const CAPTURE_OUTPUT_FORMATS: readonly string[] = ['pdf', 'png', 'jpg'];

/** Refuses a graph that captures a website when the server has capture off (CaptureUnavailableError, 422), before anything is reserved. */
export function assertGraphCaptureAllowed(graph: JobGraph | undefined): void {
  if (websiteCaptureEnabled() || graph === undefined) return;
  if (Object.values(normalizeGraphNodes(graph)).some((node) => node.op === CAPTURE_OPERATION)) throw new CaptureUnavailableError();
}
