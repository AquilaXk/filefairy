import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { defaultMetricsPort, resolveMetricsBindHost } from '../src/lib/metrics/server';

/**
 * The metrics are for the operator, not the public (docs/slo.md). Their listener is a port of its own in each container, so this
 * holds the three places that could make it public: the nginx site, the published ports of the compose file, and the routes of the
 * web application. The expectations are written out here, not read from the code that sets them.
 */

const ROOT = path.resolve(__dirname, '..');
const read = (file: string): string => readFileSync(path.join(ROOT, file), 'utf-8');
const uncommented = (text: string): string => text.split('\n').filter((line) => !line.trimStart().startsWith('#')).join('\n');

const METRICS_PORTS = [defaultMetricsPort('web'), defaultMetricsPort('worker')].map(String);

interface ComposeService {
  ports?: string[];
  environment?: Record<string, string | null>;
}
const compose = parse(read('docker-compose.prod.yml'), { merge: true }) as { services: Record<string, ComposeService>; 'x-app-environment': Record<string, string> };

describe('the nginx site', () => {
  const site = uncommented(read('deploy/oci/nginx-easyconvert.conf'));
  const blocks = [...site.matchAll(/^\s*location ([^{]+)\{([^}]*)\}/gm)].map((match) => ({ match: match[1].trim(), body: match[2] }));

  it('refuses /metrics and /api/metrics, whatever follows them', () => {
    for (const prefix of ['^~ /metrics', '^~ /api/metrics']) {
      expect(blocks.find((block) => block.match === prefix)?.body.trim(), prefix).toBe('return 404;');
    }
  });

  it('refuses /api/queue/stats, which reports the memory, the queue and the storage of the process and has no caller outside the host', () => {
    expect(blocks.find((block) => block.match === '^~ /api/queue/stats')?.body.trim()).toBe('return 404;');
  });

  it('forwards only to the one upstream, which is the loopback port of the web service and not a metrics port', () => {
    const upstream = /upstream easyconvert_web \{\s*server ([^;]+);/.exec(site)?.[1];
    expect(upstream).toBe('127.0.0.1:8090');
    const targets = [...site.matchAll(/proxy_pass\s+([^;]+);/g)].map((match) => match[1]);
    expect(targets.length).toBeGreaterThan(0);
    for (const target of targets) expect(target).toBe('http://easyconvert_web');
  });

  it('names no metrics port anywhere', () => {
    for (const port of METRICS_PORTS) expect(site).not.toContain(port);
  });
});

describe('the production compose file', () => {
  it('publishes no metrics port, and no port at all that is not bound to the loopback address', () => {
    for (const [name, service] of Object.entries(compose.services)) {
      for (const published of service.ports ?? []) {
        expect(published, `${name} publishes ${published}`).toMatch(/^127\.0\.0\.1:/);
        for (const port of METRICS_PORTS) expect(published, name).not.toContain(port);
      }
    }
    expect(compose.services.web.ports).toHaveLength(1);
    for (const name of Object.keys(compose.services).filter((service) => service.startsWith('worker'))) expect(compose.services[name].ports).toBeUndefined();
  });

  it('defaults the listener to loopback and allows opting into backend-only binding when monitoring is enabled', () => {
    expect(compose['x-app-environment'].METRICS_HOST).toBe('${EASYCONVERT_METRICS_HOST:-127.0.0.1}');
    expect(compose['x-app-environment'].METRICS_PORT).toBeUndefined();
  });

  it('resolves METRICS_HOST=backend strictly to an active non-default-route internal interface on Linux and fails closed to loopback otherwise', () => {
    const dualRouteTable = [
      'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT',
      'eth1\t00000000\t01F01EAC\t0003\t0\t0\t0\t00000000\t0\t0\t0',
      'eth0\t000015AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0',
    ].join('\n');
    const internalOnlyRouteTable = [
      'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT',
      'eth0\t000015AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0',
    ].join('\n');
    const egressOnlyRouteTable = [
      'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT',
      'eth0\t00000000\t01F01EAC\t0003\t0\t0\t0\t00000000\t0\t0\t0',
      'eth0\t0000F0AC\t00000000\t0001\t0\t0\t0\t00FFFFFF\t0\t0\t0',
    ].join('\n');
    const multiHomed = {
      lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4' as const, mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }],
      eth0: [{ address: '172.21.0.5', netmask: '255.255.0.0', family: 'IPv4' as const, mac: '02:42:ac:15:00:05', internal: false, cidr: '172.21.0.5/16' }],
      eth1: [{ address: '172.30.240.5', netmask: '255.255.255.0', family: 'IPv4' as const, mac: '02:42:ac:1e:f0:05', internal: false, cidr: '172.30.240.5/24' }],
    };
    expect(resolveMetricsBindHost('backend', { platform: 'linux', routeTable: dualRouteTable, interfaces: multiHomed })).toBe('172.21.0.5');
    expect(
      resolveMetricsBindHost('backend', {
        platform: 'linux',
        routeTable: internalOnlyRouteTable,
        interfaces: { lo: multiHomed.lo, eth0: multiHomed.eth0 },
      })
    ).toBe('172.21.0.5');
    expect(
      resolveMetricsBindHost('backend', {
        platform: 'linux',
        routeTable: egressOnlyRouteTable,
        interfaces: { lo: multiHomed.lo, eth0: multiHomed.eth1 },
      })
    ).toBe('127.0.0.1');
    expect(resolveMetricsBindHost('backend', { platform: 'linux', routeTable: '', interfaces: multiHomed })).toBe('127.0.0.1');
    expect(resolveMetricsBindHost('backend', { platform: 'darwin', routeTable: dualRouteTable, interfaces: multiHomed })).toBe('127.0.0.1');
    expect(
      resolveMetricsBindHost('backend', {
        platform: 'linux',
        routeTable: dualRouteTable,
        interfaces: { lo: multiHomed.lo, eth1: multiHomed.eth1 },
      })
    ).toBe('127.0.0.1');
    expect(resolveMetricsBindHost('127.0.0.1', { platform: 'linux', routeTable: dualRouteTable, interfaces: multiHomed })).toBe('127.0.0.1');
  });
});

describe('the web application', () => {
  it('has no route at the metrics paths, so that nothing behind the proxy could answer them', () => {
    for (const dir of ['src/app/metrics', 'src/app/api/metrics', 'src/app/[locale]/metrics', 'src/app/api/v1/metrics']) {
      expect(existsSync(path.join(ROOT, dir)), dir).toBe(false);
    }
  });
});
