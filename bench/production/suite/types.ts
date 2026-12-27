/** Shared contract for all deep production test suites (`bench/production/suite/*`). */
import type { ProbeClient } from '../client';
import type { Governor } from '../protect';

export type SuiteName =
  | 'discovery'
  | 'convert-deep'
  | 'tools'
  | 'platform'
  | 'openapi-contract'
  | 'clients'
  | 'browser'
  | 'pairs';

export type CaseStatus = 'pass' | 'fail' | 'skip';

export interface SuiteCaseResult {
  readonly suite: SuiteName;
  readonly id: string;
  readonly title: string;
  readonly status: CaseStatus;
  readonly durationMs: number;
  readonly httpStatus?: number;
  readonly detail?: string;
  readonly error?: string;
  readonly validation?: string;
  readonly creditsDelta?: number;
}

export interface SuiteRunSummary {
  readonly suite: SuiteName;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly cases: readonly SuiteCaseResult[];
  readonly cleanupErrors: readonly string[];
}

export interface SuiteContext {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly runId: string;
  readonly client: ProbeClient;
  readonly governor: Governor;
  readonly strictTools: boolean;
  readonly deepSamplePath: (id: string) => string; // resolves from ~/.cache/easyconvert-realworld/deep-samples/ or repo fixtures
  readonly trackCleanup: (label: string, fn: () => Promise<void>) => void;
  readonly log: (msg: string) => void;
}
