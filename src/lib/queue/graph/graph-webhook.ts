import { namedJobFields } from '../../jobs/named-task-report';
import { graphJobWarnings } from './graph-result';
import type { GraphExecutionState } from './scheduler-types';

export type GraphWebhookOutcome = { status: 'completed' } | { status: 'failed'; error: string };

/** The data object of a graph's completion or failure webhook, as the graph state holds it. */
export function graphWebhookPayload(
  state: GraphExecutionState,
  outcome: GraphWebhookOutcome
): Record<string, unknown> | undefined {
  const warnings = graphJobWarnings(state);
  const warningFields = warnings.length > 0 ? { warnings } : {};
  const taskFields = state.namedTasks ? namedJobFields(state) : {};
  if (outcome.status === 'completed') {
    return {
      jobId: state.graphId,
      status: 'completed',
      graphId: state.graphId,
      nodes: state.nodes,
      ...warningFields,
      ...taskFields,
    };
  }
  return {
    jobId: state.graphId,
    status: 'failed',
    error: outcome.error,
    graphId: state.graphId,
    nodes: state.nodes,
    ...warningFields,
    ...taskFields,
  };
}
