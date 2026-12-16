import { memoizeVerdict } from './verdict-memo';
import { ADVISORY_BINARIES, isNativeBinaryExecutable } from './binary-probes';
import {
  HEALTH_CACHE_TTL_MS,
  HealthProbeFailure,
  probeRedis,
  probeStorage,
  resetRequiredHealthProbes,
  runProbe,
  type ComponentReport,
  type HealthReport,
  type ProbeResult,
} from './required-probes';

export {
  HEALTH_CACHE_TTL_MS,
  HEALTH_PROBE_TIMEOUT_MS,
  HEALTH_STORAGE_CANARY_KEY,
  getHealthStatus,
  type ComponentReport,
  type ComponentStatus,
  type FailureReason,
  type HealthReport,
  type HealthStatus,
} from './required-probes';

/**
 * Live dependency probes behind GET /api/health.
 *
 * Readiness, not liveness: the endpoint answers "should this instance take traffic?". Only the
 * dependencies every request path needs decide that: Redis (when configured) and storage. Without
 * them no upload, job or download can work, so a failed probe answers 503.
 *
 * The native CLIs are advisory. A web instance may run without them (conversions then run on the
 * worker tier), and a missing CLI fails only the conversions that need it, with a typed 503 of its
 * own. Taking the whole instance out of rotation for one missing tool would turn a partial outage
 * into a full one. The admin view reports every CLI so operators see the gap. Redis is probed only
 * when it is configured, so local development without Redis stays healthy.
 *
 * Probes run in parallel, each under HEALTH_PROBE_TIMEOUT_MS, and the verdict is cached for
 * HEALTH_CACHE_TTL_MS so a load balancer polling every second costs one probe set per TTL. A
 * report names components and coarse reasons only: no path, host name, credential or error text.
 */

/** Components whose failure makes the instance unhealthy. */
const REQUIRED_COMPONENTS: ReadonlySet<string> = new Set(['redis', 'storage']);

async function collectHealthReport(): Promise<HealthReport> {
  const probes: Array<[string, () => Promise<ProbeResult>]> = [
    ['redis', probeRedis],
    ['storage', probeStorage],
    ...ADVISORY_BINARIES.map(([component, name]): [string, () => Promise<ProbeResult>] => [
      component,
      async () => {
        if (!(await isNativeBinaryExecutable(name))) throw new HealthProbeFailure('missing');
        return { status: 'ok' };
      },
    ]),
  ];
  const results = await Promise.all(probes.map(([, probe]) => runProbe(probe)));
  const components: Record<string, ComponentReport> = {};
  let healthy = true;
  probes.forEach(([component], index) => {
    const required = REQUIRED_COMPONENTS.has(component);
    components[component] = { ...results[index], required };
    if (required && results[index].status === 'failed') {
      healthy = false;
    }
  });
  return { status: healthy ? 'healthy' : 'unhealthy', checkedAt: new Date().toISOString(), components };
}

const healthVerdict = memoizeVerdict<HealthReport>(HEALTH_CACHE_TTL_MS, () => ({ verdict: collectHealthReport() }));

/** The current health verdict: probed at most once per HEALTH_CACHE_TTL_MS, and once at a time. */
export const getHealthReport = healthVerdict.get;

/** Drops the cached verdicts and any pooled Redis probe connection; for tests. */
export const resetHealthCache = (): void => {
  resetRequiredHealthProbes();
  healthVerdict.reset();
};
