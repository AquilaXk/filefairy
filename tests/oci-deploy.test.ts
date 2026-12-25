import { spawn, spawnSync } from 'node:child_process';
import { isProcessRunning } from './helpers/process-state';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PHASE_PRODUCTION_SERVER } from 'next/constants.js';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import nextConfigFactory from '../next.config.mjs';
import { isPublicApiCorsPath } from '../src/lib/api/v1-cors';

/**
 * The packaging for the shared OCI host: the production compose file, the web image, the nginx site, the deploy workflow and
 * the deploy script. The expectations are written out here from the host rules of docs/policy-decisions.md (entry 122) and
 * the Docker, nginx and GitHub Actions references; none is read from the code that produced the files. The deploy script runs
 * for real against stand-ins for `docker`, `curl`, `df` and `mountpoint` that record their arguments.
 */

const ROOT = path.resolve(__dirname, '..');
const read = (file: string): string => readFileSync(path.join(ROOT, file), 'utf-8');

interface ComposeService {
  image?: string;
  container_name?: string;
  profiles?: string[];
  ports?: string[];
  networks?: string[];
  user?: string;
  read_only?: boolean;
  init?: boolean;
  pids_limit?: number;
  oom_score_adj?: number;
  ulimits?: { nproc?: number };
  cpus?: string | number;
  cpu_shares?: number;
  mem_limit?: string;
  memswap_limit?: string;
  cap_drop?: string[];
  security_opt?: string[];
  command?: string[];
  tmpfs?: string[];
  volumes?: Array<string | { type: string; source: string; target: string; bind?: { create_host_path?: boolean } }>;
  logging?: { driver?: string; options?: Record<string, string> };
  deploy?: { replicas?: string };
  environment?: Record<string, string | null>;
  depends_on?: Record<string, { condition: string; required?: boolean }>;
  devices?: string[];
  healthcheck?: { test: string[] };
}
interface Compose {
  name: string;
  services: Record<string, ComposeService>;
  networks: Record<
    string,
    {
      internal?: boolean;
      driver?: string;
      driver_opts?: Record<string, string>;
      ipam?: { config?: Array<{ subnet?: string; gateway?: string }> };
    }
  >;
}

const compose = parse(read('docker-compose.prod.yml'), { merge: true }) as Compose;
const RETENTION_SETTINGS = [
  'RESULT_UNDELIVERED_TTL_SECONDS',
  'RESULT_DELIVERED_GRACE_SECONDS',
  'RESULT_DISK_HIGH_PERCENT',
  'RESULT_DISK_LOW_PERCENT',
  'RESULT_DISK_REFUSE_PERCENT',
];
const WORKER_SERVICES = ['worker', 'worker-light', 'worker-cpu', 'worker-memory', 'worker-gpu'];
const APP_SERVICES = ['web', ...WORKER_SERVICES];
const LOOPBACK_PORT = /^127\.0\.0\.1:/;
const CDN_FREE_PLAN_BODY_MB = 100;
/** `${NAME:-default}` as written in a limit; returns the default. */
const defaultOf = (value: string | number | undefined): string => {
  const match = /^\$\{[A-Z0-9_]+:-([^}]*)\}$/.exec(String(value));
  return match ? match[1] : String(value);
};
const MIB: Record<string, number> = { m: 1, g: 1024 };
const mebibytes = (value: string | undefined): number => {
  const match = /^(\d+)([mg])$/.exec(defaultOf(value));
  if (!match) throw new Error(`not a memory limit: ${value}`);
  return Number(match[1]) * MIB[match[2]];
};

describe('docker-compose.prod.yml network exposure', () => {
  it('publishes only the web service, on the loopback address, on a pinned port the other service does not use', () => {
    const published = Object.entries(compose.services).flatMap(([name, service]) => (service.ports ?? []).map((port) => ({ name, port })));
    expect(published.map(({ name }) => name)).toEqual(['web']);
    for (const { port } of published) expect(port).toMatch(LOOPBACK_PORT);
    const hostPort = Number(/^127\.0\.0\.1:(\d+):3000$/.exec(published[0].port)?.[1]);
    const TAKEN_BY_THE_OTHER_SERVICE = [15432, 9000, 9001, 8080, 8082, 9090, 9093, 3100, 3000, 32080];
    expect(hostPort).toBe(8090);
    expect(TAKEN_BY_THE_OTHER_SERVICE).not.toContain(hostPort);
  });

  it('keeps Redis off every published port and on the internal network only, disables egress ICC, and pins TRUSTED_PROXIES to the egress gateway /32', () => {
    const redis = compose.services.redis;
    expect(redis.ports).toBeUndefined();
    expect(redis.networks).toEqual(['backend']);
    expect(compose.networks.backend.internal).toBe(true);
    expect(compose.networks.egress.driver_opts?.['com.docker.network.bridge.enable_icc']).toBe('false');
    expect(compose.networks.egress.ipam?.config?.[0]).toEqual({ subnet: '172.30.240.0/24', gateway: '172.30.240.1' });
    expect(compose.services.web.environment?.TRUSTED_PROXIES).toBe('127.0.0.1/32,172.30.240.1/32');
    for (const name of ['web', 'worker']) expect(compose.services[name].networks).toEqual(['backend', 'egress']);
  });

  it('runs Redis with a password, a memory ceiling that refuses writes instead of evicting, and a small append-only file', () => {
    const redis = compose.services.redis;
    const command = (redis.command ?? []).join(' ');
    expect(command).not.toContain('--requirepass');
    expect(command).toContain('umask 077;');
    expect(command).toContain('printf \'requirepass "\'');
    expect(command).toContain('> /tmp/redis.conf;');
    expect(command).toContain('exec redis-server /tmp/redis.conf ');
    expect(command.indexOf('umask 077')).toBeLessThan(command.indexOf('> /tmp/redis.conf'));
    expect(command).toContain('test -n "$$REDIS_PASSWORD"');
    expect(command).toContain('exit 1;');
    expect(command.indexOf('exit 1;')).toBeLessThan(command.indexOf('> /tmp/redis.conf'));
    expect(String(redis.tmpfs)).toContain('/tmp:size=16m,noexec,nosuid,nodev,uid=999,gid=1000,mode=0700');
    expect(redis.healthcheck!.test.join(' ')).toContain('REDISCLI_AUTH="$$REDIS_PASSWORD" redis-cli ping');
    expect(command).toContain('case "$$REDIS_MAXMEMORY" in');
    expect(command).toContain('--maxmemory "$$REDIS_MAXMEMORY"');
    expect(redis.environment?.REDIS_MAXMEMORY).toBe('${EASYCONVERT_REDIS_MAXMEMORY:-256mb}');
    expect(redis.mem_limit).toBe('${EASYCONVERT_REDIS_MEMORY:-512m}');
    expect(redis.memswap_limit).toBe('${EASYCONVERT_REDIS_MEMORY:-512m}');
    expect(command).toContain('--maxmemory-policy noeviction');
    expect(command).toContain('--appendonly yes');
    expect(command).toContain('--no-appendfsync-on-rewrite no');
    expect(command).toContain('--auto-aof-rewrite-min-size 16mb');
    expect(command).toContain('--protected-mode yes');
    expect(redis.image).toMatch(/^redis:[0-9.]+-alpine@sha256:[0-9a-f]{64}$/);
    expect(redis.profiles).toEqual(['redis']);

    const redisQueue = compose.services['redis-queue'];
    const queueCmd = (redisQueue.command ?? []).join(' ');
    expect(redisQueue.ports).toBeUndefined();
    expect(redisQueue.networks).toEqual(['backend']);
    expect(redisQueue.profiles).toEqual(['redis-queue']);
    expect(queueCmd).toContain('--maxmemory-policy noeviction');
    expect(queueCmd).toContain('--appendonly no');
    expect(queueCmd).toContain('--protected-mode yes');
    expect(redisQueue.image).toBe(redis.image);
    expect(redisQueue.environment?.REDIS_MAXMEMORY).toBe('${EASYCONVERT_REDIS_QUEUE_MAXMEMORY:-512mb}');
    expect(redisQueue.mem_limit).toBe('${EASYCONVERT_REDIS_QUEUE_MEMORY:-768m}');
    expect(redisQueue.memswap_limit).toBe('${EASYCONVERT_REDIS_QUEUE_MEMORY:-768m}');
  });

  it('is named so that it cannot touch the containers of another project', () => {
    expect(compose.name).toBe('easyconvert');
    for (const [name, service] of Object.entries(compose.services)) {
      if (service.container_name) expect(service.container_name, name).toMatch(/^easyconvert-/);
    }
  });
});

describe('docker-compose.prod.yml container hardening', () => {
  it.each(WORKER_SERVICES)('%s drops all capabilities, forbids new privileges, applies the worker seccomp and the EasyConvert userns AppArmor profile and has a read-only root', (name) => {
    const service = compose.services[name];
    expect(service.cap_drop).toEqual(['ALL']);
    expect(service.security_opt).toEqual(['no-new-privileges:true', 'seccomp=./docker/seccomp-worker.json', 'apparmor=easyconvert']);
    expect(service.read_only).toBe(true);
    // Dockerfile.worker already runs `/usr/bin/tini -g --` as PID 1; Compose init: true would stack docker-init in front of it.
    expect(service.init).toBeUndefined();
    expect(service.pids_limit).toBe(256);
  });

  it('hardens web with the non-userns AppArmor profile and Docker default seccomp (no worker seccomp)', () => {
    const web = compose.services.web;
    expect(web.cap_drop).toEqual(['ALL']);
    expect(web.security_opt).toEqual(['no-new-privileges:true', 'apparmor=easyconvert-web']);
    expect(web.read_only).toBe(true);
    // Dockerfile.web (`webslim`) already runs `/usr/bin/tini -g --` as PID 1; Compose init: true would trigger tini non-PID-1 warnings.
    expect(web.init).toBeUndefined();
    expect(web.pids_limit).toBe(256);
  });

  it.each(['redis', 'redis-queue', 'prometheus', 'alertmanager'])('%s keeps Compose init: true because its upstream image has no tini entrypoint', (name) => {
    expect(compose.services[name].init).toBe(true);
  });

  it('sets a per-uid process limit that every application container together cannot reach, so that only each pids_limit applies', () => {
    // RLIMIT_NPROC counts every process of the uid on the host, and all application containers run as uid 10001.
    const pidsOfAllContainers = APP_SERVICES.reduce((sum, name) => sum + (compose.services[name].pids_limit ?? Infinity), 0);
    for (const name of APP_SERVICES) expect(compose.services[name].ulimits?.nproc, name).toBeGreaterThan(pidsOfAllContainers);
  });

  it.each(['redis', 'redis-queue', ...APP_SERVICES])('%s is the first choice of the kernel OOM killer, ahead of the other service on the host', (name) => {
    expect(compose.services[name].oom_score_adj).toBe(500);
  });

  it('hardens Redis the same way, as a non-root user', () => {
    for (const name of ['redis', 'redis-queue'] as const) {
      const redis = compose.services[name];
      expect(redis.cap_drop, name).toEqual(['ALL']);
      expect(redis.security_opt, name).toEqual(['no-new-privileges:true']);
      expect(redis.read_only, name).toBe(true);
      expect(redis.user, name).toMatch(/^[1-9]\d*:\d+$/);
    }
  });

  it('gives the sign-in redirects the public origin, not the forwarded Host header, unless the env file names another', () => {
    for (const name of ['web', 'worker']) expect(compose.services[name].environment?.APP_ORIGIN, name).toBe('${APP_ORIGIN:-${APP_URL}}');
  });

  it.each(['redis', 'redis-queue', ...APP_SERVICES])('%s rotates its json-file log at 5 MB and keeps 3 files', (name) => {
    expect(compose.services[name].logging).toEqual({ driver: 'json-file', options: { 'max-size': '5m', 'max-file': '3' } });
  });

  it('mounts every tmpfs without exec rights on the paths that hold uploads, and with the image user as owner', () => {
    for (const name of APP_SERVICES) {
      for (const mount of compose.services[name].tmpfs ?? []) {
        const options = new Set(mount.slice(mount.indexOf(':') + 1).split(','));
        expect(options.has('noexec'), `${name} ${mount}`).toBe(true);
        expect(options.has('nosuid'), `${name} ${mount}`).toBe(true);
        expect(options.has('nodev'), `${name} ${mount}`).toBe(true);
        expect(options.has('uid=10001'), `${name} ${mount}`).toBe(true);
      }
    }
  });

  it('puts uploads, results and /tmp on the capped scratch directory, never on RAM, gives every service its own /tmp, and never creates the host path', () => {
    const tmpSources: string[] = [];
    for (const name of APP_SERVICES) {
      const service = compose.services[name];
      const binds = (service.volumes ?? []).filter((volume): volume is Extract<typeof volume, object> => typeof volume === 'object');
      const targets = binds.map((volume) => volume.target).sort();
      expect(targets, name).toEqual(['/shared/storage', '/tmp']);
      for (const bind of binds) {
        expect(bind.source, name).toMatch(/^\$\{EASYCONVERT_SCRATCH_DIR(:\?[^}]+)?\}\//);
        expect(bind.bind?.create_host_path, name).toBe(false);
      }
      const tmpBind = binds.find((bind) => bind.target === '/tmp');
      expect(tmpBind?.source, name).toBeDefined();
      tmpSources.push(tmpBind!.source);
      expect((service.tmpfs ?? []).some((mount) => mount.startsWith('/tmp:')), name).toBe(false);
    }
    expect(new Set(tmpSources).size).toBe(APP_SERVICES.length);
  });
});

describe('docker-compose.prod.yml resource budget', () => {
  it.each(['redis', ...APP_SERVICES])('%s has a hard cpu limit, a hard memory limit with the same swap limit, and a cpu weight below the default', (name) => {
    const service = compose.services[name];
    expect(Number(defaultOf(service.cpus))).toBeGreaterThan(0);
    expect(mebibytes(service.mem_limit)).toBeGreaterThan(0);
    expect(service.memswap_limit).toBe(service.mem_limit);
    expect(service.cpu_shares).toBeLessThan(1024);
    expect(service.cpu_shares).toBeGreaterThan(0);
  });

  it('adds up to 3.5 cpus and 20 GiB for the services that run at launch', () => {
    const launch = ['redis', 'web', 'worker'];
    const cpus = launch.reduce((sum, name) => sum + Number(defaultOf(compose.services[name].cpus)), 0);
    const memory = launch.reduce((sum, name) => sum + mebibytes(compose.services[name].mem_limit), 0);
    expect(Math.round(cpus * 10) / 10).toBe(3.5);
    expect(memory).toBeLessThanOrEqual(20 * 1024);
    expect(memory).toBeGreaterThan(19 * 1024);
  });

  it('gives each worker job at least the 3.3 GiB share the input limits are sized for', () => {
    for (const name of ['worker', 'worker-cpu', 'worker-memory', 'worker-gpu']) {
      const service = compose.services[name];
      const jobs = Number(defaultOf(service.environment?.WORKER_CONCURRENCY ?? undefined));
      expect(jobs, name).toBeGreaterThan(0);
      expect(mebibytes(service.mem_limit) / jobs, name).toBeGreaterThanOrEqual(3.3 * 1024);
      expect(mebibytes(service.mem_limit) - jobs * 3328, `${name} worker heap headroom`).toBeGreaterThanOrEqual(1024);
    }
  });

  it('starts only redis, web and worker by default; the classes, monitoring and the GPU worker need a profile', () => {
    const always = Object.entries(compose.services).filter(([, service]) => !service.profiles).map(([name]) => name);
    expect(always.sort()).toEqual(['web', 'worker']);
    expect(compose.services.redis.profiles).toEqual(['redis']);
    expect(compose.services.prometheus.profiles).toEqual(['monitoring']);
    expect(compose.services.alertmanager.profiles).toEqual(['monitoring']);
  });

  it('hardens prometheus and alertmanager as non-root read-only containers with digest-pinned images and no published ports', () => {
    for (const name of ['prometheus', 'alertmanager'] as const) {
      const service = compose.services[name];
      expect(service.ports, name).toBeUndefined();
      expect(service.read_only, name).toBe(true);
      expect(service.cap_drop, name).toEqual(['ALL']);
      expect(service.security_opt, name).toEqual(['no-new-privileges:true']);
      expect(service.user, name).toBe('65534:65534');
      expect(service.oom_score_adj, name).toBe(500);
      expect(service.image, name).toMatch(/^prom\/(prometheus|alertmanager):v[0-9.]+@sha256:[0-9a-f]{64}$/);
      expect(Number(defaultOf(service.cpus)), name).toBeGreaterThan(0);
      expect(service.memswap_limit, name).toBe(service.mem_limit);
      expect(service.cpu_shares, name).toBeLessThan(1024);
    }
    expect(compose.services.prometheus.networks).toEqual(['backend']);
    expect(compose.services.alertmanager.networks).toEqual(['backend', 'egress']);
    const amCommand = (compose.services.alertmanager.command ?? []).join(' ');
    expect(amCommand).toContain('umask 077;');
    expect(amCommand).toContain('> /tmp/webhook_url;');
    expect(amCommand).not.toContain('--webhook.url');
    expect(amCommand).toContain('test -n "$$egress_dev"');
    expect(amCommand.indexOf('test -n "$$egress_dev"')).toBeLessThan(amCommand.indexOf('backend_ip='));
    expect(amCommand).toContain('--web.listen-address="127.0.0.1:9093"');
    expect(amCommand).toContain('--web.listen-address="$${backend_ip}:9093"');

    // Execute the resolved Alertmanager startup shell snippet against a stubbed `ip` command to prove fail-closed
    // refusal when no default route exists and strict loopback + backend-IP binding when both routes exist.
    const amSandbox = mkdtempSync(path.join(tmpdir(), 'oci-am-cmd-'));
    try {
      const amStubBin = path.join(amSandbox, 'bin');
      mkdirSync(amStubBin);
      const ipStub = path.join(amStubBin, 'ip');
      writeFileSync(
        ipStub,
        `#!/usr/bin/env bash
if [ "$1" = "route" ]; then
  [ "\${STUB_EMPTY_ROUTE:-0}" = "1" ] && exit 0
  echo "default via 172.30.240.1 dev eth1"
  exit 0
fi
if [ "$1" = "-o" ]; then
  echo "2: eth0    inet 172.31.0.5/16 brd 172.31.255.255 scope global eth0"
  echo "3: eth1    inet 172.30.240.2/24 brd 172.30.240.255 scope global eth1"
  exit 0
fi
exit 1
`
      );
      chmodSync(ipStub, 0o755);
      const resolvedCmd = amCommand
        .replaceAll('$$', '$')
        .replace('/tmp/webhook_url', path.join(amSandbox, 'webhook_url'))
        .replace('exec /bin/alertmanager', 'echo EXEC_AM');
      const runAm = (emptyRoute: string) =>
        spawnSync('/bin/sh', ['-c', resolvedCmd], {
          encoding: 'utf-8',
          env: {
            PATH: `${amStubBin}:${process.env.PATH ?? ''}`,
            ALERTMANAGER_WEBHOOK_URL: 'https://hooks.example.test/secret',
            STUB_EMPTY_ROUTE: emptyRoute,
          } as unknown as NodeJS.ProcessEnv,
          timeout: 10_000,
        });
      const noRoute = runAm('1');
      expect(noRoute.status).toBe(1);
      expect(noRoute.stderr).toContain('Could not resolve egress default route interface');
      expect(noRoute.stdout).toBe('');

      const okRoute = runAm('0');
      expect(okRoute.status, okRoute.stderr).toBe(0);
      expect(okRoute.stdout).toContain('--web.listen-address=127.0.0.1:9093');
      expect(okRoute.stdout).toContain('--web.listen-address=172.31.0.5:9093');
      expect(okRoute.stdout).not.toContain('172.30.240.2');
    } finally {
      rmSync(amSandbox, { recursive: true, force: true });
    }
  });
});

describe('docker-compose.prod.yml scale-out shape', () => {
  const QUEUES: Record<string, string> = { 'worker-light': 'light', 'worker-cpu': 'cpu', 'worker-memory': 'memory', 'worker-gpu': 'gpu' };

  it('has one worker per resource class on its own queue, each with its own replica count and limits', () => {
    for (const [name, queue] of Object.entries(QUEUES)) {
      const service = compose.services[name];
      expect(service.environment?.WORKER_QUEUES, name).toBe(queue);
      expect(service.deploy?.replicas, name).toMatch(/^\$\{EASYCONVERT_CLASS_[A-Z]+_REPLICAS:-1\}$/);
      expect(String(service.cpus), name).toMatch(/^\$\{EASYCONVERT_CLASS_[A-Z]+_CPUS:-/);
      expect(service.container_name, name).toBeUndefined();
    }
    expect(compose.services.worker.deploy?.replicas).toBe('${EASYCONVERT_WORKER_REPLICAS:-1}');
    expect(compose.services.worker.container_name).toBeUndefined();
    expect(compose.services['worker-gpu'].devices).toEqual(['/dev/dri:/dev/dri']);
  });

  it('couples web and workers only through Redis and the storage driver root', () => {
    for (const name of ['web', 'worker']) {
      const env = compose.services[name].environment ?? {};
      expect(env.REDIS_URL, name).toMatch(/^\$\{REDIS_URL:-redis:\/\//);
      expect(env.STORAGE_DRIVER, name).toBe('${STORAGE_DRIVER:-local}');
      expect(env.EASYCONVERT_STORAGE_DIR, name).toBe('/shared/storage');
      expect(compose.services[name].depends_on?.redis.required, name).toBe(false);
    }
    expect(compose.services.web.depends_on && Object.keys(compose.services.web.depends_on)).toEqual(['redis', 'redis-queue']);
  });

  it('runs the web service queue-only, so that no request converts a file on the event loop of the web process', () => {
    expect(compose.services.web.environment?.WEB_EXECUTION_MODE).toBe('queue-only');
    for (const name of ['worker', 'worker-light', 'worker-cpu', 'worker-memory', 'worker-gpu']) {
      expect(compose.services[name].environment?.WEB_EXECUTION_MODE, name).toBeUndefined();
    }
  });

  it('gives every worker its own heartbeat file so that replicas do not share one', () => {
    for (const name of ['worker', 'worker-light', 'worker-cpu', 'worker-memory', 'worker-gpu']) {
      expect(compose.services[name].environment?.WORKER_HEARTBEAT_FILE, name).toBe('/home/easyconvert/worker-heartbeat.json');
    }
  });
});

describe('AppArmor profiles', () => {
  const workerProfile = read('deploy/oci/apparmor-easyconvert');
  const webProfile = read('deploy/oci/apparmor-easyconvert-web');
  const parseRules = (text: string): string[] => text.split('\n').map((line) => line.replace(/#.*$/, '').trim()).filter(Boolean);
  const workerRules = parseRules(workerProfile);
  const webRules = parseRules(webProfile);
  /** The deny rules of Docker's docker-default profile (moby/profiles apparmor/template.go), copied by hand. */
  const DOCKER_DEFAULT_DENIES = [
    'deny @{PROC}/* w,',
    'deny @{PROC}/sys/[^k]** w,',
    'deny @{PROC}/sys/kernel/{?,??,[^s][^h][^m]**} w,',
    'deny @{PROC}/sysrq-trigger rwklx,',
    'deny @{PROC}/kcore rwklx,',
    'deny mount,',
    'deny /sys/firmware/** rwklx,',
    'deny /sys/kernel/security/** rwklx,',
  ];

  it('matches the worker and web profiles named in the compose file', () => {
    const workerName = /^profile (\S+) flags=\(attach_disconnected,mediate_deleted\) \{$/m.exec(workerProfile)?.[1];
    const webName = /^profile (\S+) flags=\(attach_disconnected,mediate_deleted\) \{$/m.exec(webProfile)?.[1];
    expect(workerName).toBe('easyconvert');
    expect(webName).toBe('easyconvert-web');
    expect(compose.services.worker.security_opt).toContain(`apparmor=${workerName}`);
    expect(compose.services.web.security_opt).toContain(`apparmor=${webName}`);
    expect(compose.services.web.security_opt).not.toContain(`apparmor=${workerName}`);
  });

  it('grants userns to workers and explicitly denies userns on web, both on ABI 4.0 keeping unix sockets', () => {
    expect(workerRules[0]).toBe('abi <abi/4.0>,');
    expect(workerRules).toContain('userns,');
    expect(workerRules).toContain('unix,');
    expect(workerRules.filter((rule) => /\buserns\b/.test(rule) && rule.startsWith('deny'))).toEqual([]);

    expect(webRules[0]).toBe('abi <abi/4.0>,');
    expect(webRules).toContain('deny userns,');
    expect(webRules).not.toContain('userns,');
    expect(webRules).toContain('unix,');
  });

  it("keeps every deny rule of Docker's default profile in both profiles", () => {
    for (const rules of [workerRules, webRules]) {
      for (const rule of DOCKER_DEFAULT_DENIES) expect(rules, rule).toContain(rule);
    }
  });

  it('states no rule twice in either profile', () => {
    for (const rules of [workerRules, webRules]) {
      const body = rules.filter((rule) => rule !== '}' && !rule.startsWith('profile ') && !rule.startsWith('include '));
      expect(body.filter((rule, index) => body.indexOf(rule) !== index)).toEqual([]);
    }
  });
});

describe('Dockerfile.web', () => {
  const web = read('Dockerfile.web');
  const worker = read('Dockerfile.worker');
  const nodeImage = (text: string): string | undefined => /^ARG NODE_IMAGE=(\S+)$/m.exec(text)?.[1];
  const webslimStage = web.slice(web.search(/^FROM \$\{NODE_IMAGE\} AS webslim$/m), web.search(/^FROM \$\{WORKER_IMAGE\} AS web$/m));

  it('uses the Node.js base of the worker image, pinned by tag and digest', () => {
    expect(nodeImage(web)).toBeDefined();
    expect(nodeImage(web)).toBe(nodeImage(worker));
    expect(nodeImage(web)).toMatch(/^node:\d+\.\d+\.\d+-[a-z]+-slim@sha256:[0-9a-f]{64}$/);
  });

  it('builds the production webslim stage directly on NODE_IMAGE without native conversion engines and strips npm/corepack', () => {
    expect(webslimStage).toMatch(/^FROM \$\{NODE_IMAGE\} AS webslim$/m);
    expect(webslimStage).toMatch(/^ENV WEB_EXECUTION_MODE=queue-only$/m);
    expect(webslimStage).toMatch(/apt-get upgrade -y --no-install-recommends/);
    expect(webslimStage).toMatch(/rm -rf \/usr\/local\/lib\/node_modules\/npm \/usr\/local\/lib\/node_modules\/corepack/);
    expect(webslimStage).toMatch(/^USER easyconvert:easyconvert$/m);
    expect(webslimStage).toMatch(/^ENTRYPOINT \["\/usr\/bin\/tini", "-g", "--"\]$/m);
    expect(webslimStage).toMatch(/^CMD \["node", "node_modules\/next\/dist\/bin\/next", "start"/m);
    expect(webslimStage).toMatch(/HEALTHCHECK[^\n]*\\\n\s*CMD node -e .*http:\/\/127\.0\.0\.1:3000\/api\/health\/live/);
  });

  it('builds with the public origin that robots.txt names, and leaves pages and dynamic sitemap.xml to runtime', () => {
    const builder = web.slice(web.search(/^FROM \$\{NODE_IMAGE\} AS webbuilder$/m), web.search(/^FROM \$\{NODE_IMAGE\} AS webslim$/m));
    const build = builder.search(/^RUN \.\/node_modules\/\.bin\/next build$/m);
    expect(build).toBeGreaterThan(0);
    expect(builder.search(/^ARG APP_ORIGIN$/m)).toBeGreaterThan(0);
    expect(builder.search(/^ARG APP_ORIGIN$/m)).toBeLessThan(build);
    const originRequired = builder.search(/^RUN test -n "\$APP_ORIGIN" \|\| /m);
    expect(originRequired).toBeGreaterThan(builder.search(/^ARG APP_ORIGIN$/m));
    expect(originRequired).toBeLessThan(build);
    // No page is prerendered (entry 370): there is nothing under .next/server/app for a build step to check.
    expect([...web.matchAll(/check-(?:built|served)-alternates/g)].map((match) => match[0])).toEqual([]);
  });

  it('carries no build argument or label of the anonymous allowance: the pages read it from the server at request time', () => {
    expect([...web.matchAll(/ANONYMOUS_DAILY_LIMIT|anonymous-daily-limit/g)].map((match) => match[0])).toEqual([]);
  });

  it('declares the smoke probe its server answers, the one the deploy knows, on both webslim and legacy web targets', () => {
    const legacyStage = web.slice(web.search(/^FROM \$\{WORKER_IMAGE\} AS web$/m));
    for (const stage of [webslimStage, legacyStage]) {
      const declared = /^LABEL easyconvert\.smoke-probe="([^"]+)"$/m.exec(stage)?.[1];
      expect(declared).toBe('/api/health/conversion');
      expect(existsSync(path.join(ROOT, 'src', 'app', `${declared}`, 'route.ts'))).toBe(true);
      expect(read('deploy/oci/deploy.sh')).toMatch(new RegExp(`^SMOKE_PROBE_PATH='${declared}'$`, 'm'));
    }
  });

  it('never drops back to root in the web runtime stages, sets keepAliveTimeout above nginx 60s upstream keepalive, and copies assets with non-root ownership', () => {
    const legacyStage = web.slice(web.search(/^FROM \$\{WORKER_IMAGE\} AS web$/m));
    expect(web).not.toMatch(/^USER root/m);
    expect(web).toMatch(/--chown=easyconvert:easyconvert/);
    for (const stage of [webslimStage, legacyStage]) {
      expect(stage).toMatch(/^CMD \["node", "node_modules\/next\/dist\/bin\/next", "start", "--hostname", "0\.0\.0\.0", "--port", "3000", "--keepAliveTimeout", "65000"\]$/m);
    }
  });

  it('installs the exact 36 Tesseract language packs plus osd in webslim without installing the tesseract binary', () => {
    const extractLangPacks = (source: string): string[] =>
      [...new Set([...source.matchAll(/\btesseract-ocr-([a-z0-9-]+)\b/g)].map((m) => m[1]))].sort();
    const workerLangs = extractLangPacks(worker).filter((code) => code !== 'osd');
    const webslimAll = extractLangPacks(webslimStage);
    expect(workerLangs).toHaveLength(36);
    expect(webslimAll).toContain('osd');
    expect(webslimAll.filter((code) => code !== 'osd')).toEqual(workerLangs);
    // Pure Architecture: all data packages only; never pull the native tesseract-ocr binary package.
    expect(webslimStage).not.toMatch(/^\s*tesseract-ocr\s*\\?\s*$/m);
    expect(webslimStage).toContain('test ! -e /usr/bin/tesseract');
    expect(webslimStage).toContain('test -s /usr/share/tesseract-ocr/5/tessdata/eng.traineddata');
    expect(webslimStage).toContain('test -s /usr/share/tesseract-ocr/5/tessdata/kor.traineddata');
    expect(webslimStage).toContain('test -s /usr/share/tesseract-ocr/5/tessdata/osd.traineddata');
  });
});

describe('nginx site file', () => {
  const site = read('deploy/oci/nginx-easyconvert.conf');
  const withoutComments = site.split('\n').filter((line) => !line.trimStart().startsWith('#')).join('\n');

  it('serves only convert.aquilaxk.site, rejects unmatched :443 TLS/Host requests via default_server, and opens no port 80 listener', () => {
    expect(withoutComments).not.toMatch(/listen\s+(\[::\]:)?80\b/);
    const serverBlocks = withoutComments.split(/^server \{$/m).slice(1);
    expect(serverBlocks).toHaveLength(2);

    const appServer = serverBlocks.find((block) => block.includes('server_name convert.aquilaxk.site;'));
    const rejectServer = serverBlocks.find((block) => block.includes('server_name _;'));
    expect(appServer).toBeDefined();
    expect(rejectServer).toBeDefined();

    expect(appServer).not.toMatch(/default_server/);
    expect(appServer).toMatch(/listen 443 ssl;/);
    expect(appServer).toMatch(/listen \[::\]:443 ssl;/);

    expect(rejectServer).toMatch(/listen 443 ssl default_server;/);
    expect(rejectServer).toMatch(/listen \[::\]:443 ssl default_server;/);
    expect(rejectServer).toMatch(/ssl_protocols TLSv1\.2 TLSv1\.3;/);
    expect(rejectServer).toMatch(/ssl_reject_handshake on;/);
    expect(rejectServer).toMatch(/return 444;/);
    expect(rejectServer).not.toMatch(/proxy_pass/);
  });

  it('names every http-level object with the easyconvert_ prefix, so that it cannot collide with the other site', () => {
    const names = [
      ...withoutComments.matchAll(
        /^(?:limit_req_zone .*zone=|limit_conn_zone .*zone=|proxy_cache_path .*keys_zone=|log_format |upstream |map \$\w+ \$)(\w+)/gm
      ),
    ].map((match) => match[1]);
    expect(names.length).toBeGreaterThanOrEqual(8);
    expect(names).toContain('easyconvert_public_cache');
    for (const name of names) expect(name).toMatch(/^easyconvert_/);
  });

  it('caps a request body at the 100 MB the free plan of the CDN lets through, plus the multipart framing', () => {
    const nginxMegabytes = Number(/client_max_body_size (\d+)m;/.exec(withoutComments)?.[1]);
    expect(nginxMegabytes).toBeGreaterThan(CDN_FREE_PLAN_BODY_MB);
    expect(nginxMegabytes).toBeLessThanOrEqual(CDN_FREE_PLAN_BODY_MB + 8);
  });

  it('trusts CF-Connecting-IP only from the CDN ranges and hands the application exactly one forwarded address', () => {
    expect(withoutComments).toMatch(/real_ip_header CF-Connecting-IP;/);
    expect(withoutComments).toMatch(/real_ip_recursive on;/);
    expect(withoutComments.match(/set_real_ip_from /g)?.length).toBeGreaterThanOrEqual(22);
    expect(withoutComments).toMatch(/proxy_set_header X-Forwarded-For \$remote_addr;/);
    expect(withoutComments).not.toMatch(/\$proxy_add_x_forwarded_for/);
    expect(withoutComments).toMatch(/proxy_set_header Forwarded "";/);
    expect(withoutComments).toMatch(/proxy_set_header X-Forwarded-Host \$host;/);
  });

  it('proxies only to the loopback port of the web service, buffers pages in memory, caches public endpoints with query args, and disables buffering on upload/streaming/SSE routes', () => {
    const upstreams = [...withoutComments.matchAll(/server (\S+);/g)].map((match) => match[1]);
    expect(upstreams.filter((target) => !/^127\.0\.0\.1:8090$|^convert\.aquilaxk\.site$/.test(target))).toEqual([]);

    const appServer = withoutComments.split(/^server \{$/m).find((block) => block.includes('server_name convert.aquilaxk.site;'))!;
    const serverLevelDirectives = appServer.replace(/^\s*location\s+[^{]+\{[^}]*\}/gm, '');
    expect(serverLevelDirectives).toContain('proxy_buffering on;');
    expect(serverLevelDirectives).not.toContain('proxy_buffering off;');
    expect(serverLevelDirectives).not.toContain('proxy_request_buffering off;');

    const blocks = [...withoutComments.matchAll(/^\s*location ([^{]+)\{([^}]*)\}/gm)].map((match) => ({
      match: match[1].trim(),
      body: match[2],
    }));

    for (const streamingMatch of [
      '^~ /api/convert',
      '^~ /api/v1/convert',
      '^~ /api/v1/jobs',
      '^~ /api/queue/jobs',
      '^~ /api/tools/',
      '^~ /api/storage/bundle',
      '^~ /api/storage/file/',
      '^~ /api/v1/archives/inspect',
      '^~ /api/v1/uploads',
      '^~ /api/v1/signed-urls',
      '^~ /api/storage/byos/',
      '^~ /api/storage/multipart',
    ]) {
      const block = blocks.find((candidate) => candidate.match === streamingMatch);
      expect(block, streamingMatch).toBeDefined();
      expect(block!.body, streamingMatch).toContain('proxy_request_buffering off;');
      expect(block!.body, streamingMatch).toContain('proxy_buffering off;');
    }

    for (const cachedMatch of ['= /api/formats', '= /sitemap.xml', '^~ /sitemap/']) {
      const block = blocks.find((candidate) => candidate.match === cachedMatch);
      expect(block, cachedMatch).toBeDefined();
      expect(block!.body, cachedMatch).toContain('proxy_buffering on;');
      expect(block!.body, cachedMatch).toContain('proxy_cache easyconvert_public_cache;');
      expect(block!.body, cachedMatch).toContain('proxy_cache_key "$scheme$host$uri$is_args$args";');
      expect(block!.body, cachedMatch).toContain('proxy_pass http://easyconvert_web;');
    }

    const rootBlock = blocks.find((candidate) => candidate.match === '/');
    expect(rootBlock).toBeDefined();
    expect(rootBlock!.body).not.toContain('proxy_buffering off;');
    expect(rootBlock!.body).not.toContain('proxy_cache ');
  });

  it('limits request rates, waits longer than a synchronous conversion may take and writes a JSON edge log', () => {
    expect(withoutComments).toMatch(/limit_req zone=easyconvert_convert/);
    expect(withoutComments).toMatch(/limit_conn easyconvert_conn/);
    const readTimeout = Number(/proxy_read_timeout (\d+)s;/.exec(withoutComments)?.[1]);
    const syncDeadlineSeconds = 90;
    expect(readTimeout).toBeGreaterThan(syncDeadlineSeconds);
    expect(withoutComments).toMatch(/log_format easyconvert_edge_json escape=json/);
    expect(withoutComments).toMatch(/access_log \/var\/log\/nginx\/easyconvert-edge\.log easyconvert_edge_json/);
  });

  it('forwards the readiness answer but no path under /api/health/, so the smoke probe answers only on the loopback port', () => {
    const blocks = [...withoutComments.matchAll(/^\s*location ([^{]+)\{([^}]*)\}/gm)].map((match) => ({ match: match[1].trim(), body: match[2] }));
    const probes = blocks.find((block) => block.match === '^~ /api/health/');
    expect(probes?.body.trim()).toBe('return 404;');
    expect(blocks.find((block) => block.match === '= /api/health')?.body).toMatch(/proxy_pass http:\/\/easyconvert_web;/);
    const longerPrefixes = blocks.filter((block) => /^(\^~ |= )?\/api\/health\/./.test(block.match));
    expect(longerPrefixes).toEqual([]);
  });

  it('takes its certificate from files the operator installs, not from port 80 or a stored API token', () => {
    expect(withoutComments).toMatch(/ssl_certificate \/etc\/ssl\/easyconvert\/origin\.pem;/);
    expect(withoutComments).toMatch(/ssl_certificate_key \/etc\/ssl\/easyconvert\/origin\.key;/);
    expect(withoutComments).not.toMatch(/letsencrypt/);
  });

  it('applies method-scoped POST conversion rate limiting across every conversion, job, capture, tool, fetch, bundle, and archive-inspect route while allowing GET polling under the API zone', () => {
    expect(withoutComments).toMatch(/map \$request_method \$easyconvert_convert_post_key \{\s*default "";\s*POST \$binary_remote_addr;\s*\}/);
    expect(withoutComments).toMatch(/limit_req_zone \$easyconvert_convert_post_key zone=easyconvert_convert:10m rate=2r\/s;/);
    expect(withoutComments).toMatch(/"~\^\/api\/\(v1\/jobs\|queue\/jobs\|capture\/jobs\|tools\/\|fetch-url\|v1\/archives\/inspect\)"\s+"convert";/);

    const blocks = [...withoutComments.matchAll(/^\s*location ([^{]+)\{([^}]*)\}/gm)].map((match) => ({
      match: match[1].trim(),
      body: match[2],
    }));
    for (const prefix of [
      '/api/convert',
      '/api/v1/convert',
      '/api/v1/jobs',
      '/api/queue/jobs',
      '/api/capture/jobs',
      '/api/tools/',
      '/api/fetch-url',
      '/api/storage/bundle',
      '/api/v1/archives/inspect',
    ]) {
      const block = blocks.find((candidate) => candidate.match === `^~ ${prefix}`);
      expect(block, prefix).toBeDefined();
      expect(block!.body, prefix).toContain('limit_req zone=easyconvert_convert burst=10 nodelay;');
      expect(block!.body, prefix).toContain('limit_req zone=easyconvert_api burst=60 nodelay;');
      expect(block!.body, prefix).toContain('limit_conn easyconvert_conn 10;');
      expect(block!.body, prefix).toContain('proxy_pass http://easyconvert_web;');
    }
    expect(blocks.find((candidate) => candidate.match === '^~ /api/queue/stats')?.body.trim()).toBe('return 404;');
  });

  it('applies dedicated rate and connection zones to signed-urls, watched-sources, byos, multipart, auth, and og while keeping the general API limit', () => {
    const dedicated: Array<{ prefix: string; zone: string; rate: string; burst: number; connZone: string; conn: number }> = [
      { prefix: '/api/v1/signed-urls', zone: 'easyconvert_signed_urls', rate: '10r/s', burst: 30, connZone: 'easyconvert_signed_urls_conn', conn: 10 },
      { prefix: '/api/v1/watched-sources', zone: 'easyconvert_watched_sources', rate: '5r/s', burst: 15, connZone: 'easyconvert_watched_sources_conn', conn: 5 },
      { prefix: '/api/storage/byos/', zone: 'easyconvert_byos', rate: '2r/s', burst: 10, connZone: 'easyconvert_byos_conn', conn: 4 },
      { prefix: '/api/storage/multipart', zone: 'easyconvert_multipart', rate: '10r/s', burst: 30, connZone: 'easyconvert_multipart_conn', conn: 4 },
      { prefix: '/api/auth/', zone: 'easyconvert_auth', rate: '5r/s', burst: 15, connZone: 'easyconvert_auth_conn', conn: 5 },
      { prefix: '/api/og', zone: 'easyconvert_og', rate: '5r/s', burst: 20, connZone: 'easyconvert_og_conn', conn: 4 },
    ];
    const blocks = [...withoutComments.matchAll(/^\s*location ([^{]+)\{([^}]*)\}/gm)].map((match) => ({
      match: match[1].trim(),
      body: match[2],
    }));
    for (const entry of dedicated) {
      expect(withoutComments, entry.zone).toMatch(
        new RegExp(`limit_req_zone \\$binary_remote_addr zone=${entry.zone}:10m rate=${entry.rate};`)
      );
      expect(withoutComments, entry.connZone).toMatch(
        new RegExp(`limit_conn_zone \\$binary_remote_addr zone=${entry.connZone}:10m;`)
      );
      const block = blocks.find((candidate) => candidate.match === `^~ ${entry.prefix}`);
      expect(block, entry.prefix).toBeDefined();
      expect(block!.body, entry.prefix).toContain(`limit_req zone=${entry.zone} burst=${entry.burst} nodelay;`);
      expect(block!.body, entry.prefix).toContain('limit_req zone=easyconvert_api burst=60 nodelay;');
      expect(block!.body, entry.prefix).toContain(`limit_conn ${entry.connZone} ${entry.conn};`);
      expect(block!.body, entry.prefix).toContain('proxy_pass http://easyconvert_web;');
    }
    // Normal dashboard and conversion traffic stays on the general API zone, not one of the stricter path zones.
    const root = blocks.find((candidate) => candidate.match === '/');
    expect(root).toBeDefined();
    expect(root!.body).toContain('limit_req zone=easyconvert_api burst=60 nodelay;');
    expect(root!.body).toContain('limit_conn easyconvert_conn 30;');
  });

  it('aligns nginx edge CORS maps with isPublicApiCorsPath and attaches HSTS, CORS, and RFC 9457 problem JSON on edge 413/429/502/503/504 responses', () => {
    const originMapMatch = /map \$uri \$easyconvert_v1_cors_origin \{([^}]*)\}/.exec(withoutComments);
    const exposeMapMatch = /map \$uri \$easyconvert_v1_cors_expose \{([^}]*)\}/.exec(withoutComments);
    expect(originMapMatch).toBeTruthy();
    expect(exposeMapMatch).toBeTruthy();

    const originRegexMatch = /"~([^"]+)"\s+"\*";/.exec(originMapMatch![1]);
    const exposeRegexMatch = /"~([^"]+)"\s+"Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset";/.exec(exposeMapMatch![1]);
    expect(originRegexMatch).toBeTruthy();
    expect(exposeRegexMatch).toBeTruthy();
    expect(originRegexMatch![1]).toBe(exposeRegexMatch![1]);

    const nginxCorsRegex = new RegExp(originRegexMatch![1]);
    const paths = [
      '/api/v1',
      '/api/v1/convert',
      '/api/v1/jobs/123',
      '/api/v1/signed-urls/base-1/run',
      '/api/formats',
      '/api/storage/file/obj-1',
      '/api/storage/file/nested/path',
      '/api/keys',
      '/api/keys/usage',
      '/api/keys/key-1',
      '/api/webhooks/dlq',
      '/api/webhooks/dlq/entry-1',
      '/api/v10',
      '/api/formats/extra',
      '/api/storage/file',
      '/api/storage/files',
      '/api/keystore',
      '/api/webhooks/dlq2',
      '/api/auth/login',
      '/api/account',
      '/api/billing/checkout',
      '/api/convert',
      '/api/health',
      '/',
    ];
    for (const candidate of paths) {
      expect(nginxCorsRegex.test(candidate), candidate).toBe(isPublicApiCorsPath(candidate));
    }

    const blocks = [...withoutComments.matchAll(/^\s*location ([^{]+)\{([^}]*)\}/gm)].map((match) => ({
      match: match[1].trim(),
      body: match[2],
    }));

    const expectedErrorLocations: Array<{ code: number; name: string; retryAfter?: string }> = [
      { code: 413, name: '@easyconvert_payload_too_large' },
      { code: 429, name: '@easyconvert_rate_limited', retryAfter: '1' },
      { code: 502, name: '@easyconvert_bad_gateway', retryAfter: '5' },
      { code: 503, name: '@easyconvert_service_unavailable', retryAfter: '5' },
      { code: 504, name: '@easyconvert_gateway_timeout', retryAfter: '5' },
    ];
    for (const entry of expectedErrorLocations) {
      expect(withoutComments).toMatch(new RegExp(`error_page ${entry.code} = ${entry.name};`));
      const block = blocks.find((candidate) => candidate.match === entry.name);
      expect(block, entry.name).toBeDefined();
      expect(block!.body, entry.name).toContain('add_header Strict-Transport-Security "max-age=63072000; includeSubDomains" always;');
      expect(block!.body, entry.name).toContain('add_header Access-Control-Allow-Origin $easyconvert_v1_cors_origin always;');
      expect(block!.body, entry.name).toContain('add_header Access-Control-Expose-Headers $easyconvert_v1_cors_expose always;');
      expect(block!.body, entry.name).toContain('default_type application/problem+json;');
      expect(block!.body, entry.name).toContain(`return ${entry.code} '`);
      expect(block!.body, entry.name).not.toContain('Access-Control-Allow-Credentials');
      if (entry.retryAfter) {
        expect(block!.body, entry.name).toContain(`add_header Retry-After ${entry.retryAfter} always;`);
      }
    }
  });

  it('prevents nginx trailing-slash 301 vs Next.js trailingSlash 308 redirect loops on App Router endpoints', async () => {
    // Under ngx_http_core_module, a prefix location ending with '/' that delegates via proxy_pass (or another *_pass)
    // automatically emits HTTP 301 to `<uri>/` when a client requests `<uri>` without a trailing slash, unless an exact
    // `= <uri>` or non-slash prefix `<uri>` location matches first. With Next.js default `trailingSlash: false`, Next.js
    // responds to `<uri>/` with HTTP 308 back to `<uri>`, creating an infinite 301 <-> 308 loop.
    const nextConfig = await nextConfigFactory(PHASE_PRODUCTION_SERVER);
    expect((nextConfig as { trailingSlash?: boolean }).trailingSlash).toBe(false);

    interface ParsedLocation {
      modifier: '' | '^~' | '=' | '~' | '~*' | '@';
      target: string;
      body: string;
    }

    const parseAppLocations = (configText: string): ParsedLocation[] => {
      const appServer = configText.split(/^server \{$/m).find((block) => block.includes('server_name convert.aquilaxk.site;'));
      expect(appServer).toBeDefined();
      const parsed: ParsedLocation[] = [];
      for (const match of appServer!.matchAll(/^\s*location\s+([^{]+)\{([^}]*)\}/gm)) {
        const spec = match[1].trim();
        const body = match[2];
        if (spec.startsWith('@')) {
          parsed.push({ modifier: '@', target: spec, body });
          continue;
        }
        const parts = spec.split(/\s+/);
        if (parts.length === 2 && (parts[0] === '^~' || parts[0] === '=' || parts[0] === '~' || parts[0] === '~*')) {
          parsed.push({ modifier: parts[0], target: parts[1], body });
        } else {
          parsed.push({ modifier: '', target: spec, body });
        }
      }
      return parsed;
    };

    const PASS_DIRECTIVE = /\b(?:proxy|fastcgi|uwsgi|scgi|memcached|grpc)_pass\b/;

    const trailingSlashAutoRedirectPaths = (configText: string): string[] => {
      const locations = parseAppLocations(configText);
      const exactOrBarePrefixes = new Set(
        locations
          .filter((loc) => loc.modifier === '=' || loc.modifier === '^~' || loc.modifier === '')
          .map((loc) => loc.target)
      );
      const autoRedirected: string[] = [];
      for (const loc of locations) {
        if (loc.modifier !== '' && loc.modifier !== '^~') continue;
        if (loc.target.length <= 1 || !loc.target.endsWith('/')) continue;
        if (!PASS_DIRECTIVE.test(loc.body)) continue;
        const bare = loc.target.slice(0, -1);
        if (exactOrBarePrefixes.has(bare)) continue;
        autoRedirected.push(bare);
      }
      return autoRedirected.sort();
    };

    const collectStaticAppRouterPaths = (appRoot: string): Set<string> => {
      const routes = new Set<string>();
      const ENTRY_FILE = /^(?:route|page)\.(?:ts|tsx|js|jsx|mjs)$/;
      const OPTIONAL_CATCH_ALL = /^\[\[\.\.\.[^/\]]+\]\]$/;
      const ROUTE_GROUP = /^\([^/)]+\)$/;
      const DYNAMIC_SEGMENT = /^\[[^/\]]+\]$/;

      const walk = (dir: string, segments: string[]): void => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (entry.isDirectory()) {
            walk(path.join(dir, entry.name), [...segments, entry.name]);
            continue;
          }
          if (!ENTRY_FILE.test(entry.name)) continue;
          const isPage = entry.name.startsWith('page.');
          let cleaned = segments.filter((seg) => !ROUTE_GROUP.test(seg));
          if (isPage && cleaned[0] === '[locale]') {
            cleaned = cleaned.slice(1);
          }
          if (cleaned.length > 0 && OPTIONAL_CATCH_ALL.test(cleaned[cleaned.length - 1])) {
            cleaned = cleaned.slice(0, -1);
          }
          if (cleaned.some((seg) => DYNAMIC_SEGMENT.test(seg))) continue;
          routes.add(cleaned.length === 0 ? '/' : `/${cleaned.join('/')}`);
        }
      };

      walk(appRoot, []);
      return routes;
    };

    const longestPrefixMatch = (locations: ParsedLocation[], uri: string): ParsedLocation | undefined => {
      const exact = locations.find((loc) => loc.modifier === '=' && loc.target === uri);
      if (exact) return exact;
      return locations
        .filter((loc) => (loc.modifier === '' || loc.modifier === '^~') && uri.startsWith(loc.target))
        .sort((a, b) => b.target.length - a.target.length)[0];
    };

    const staticAppRoutes = collectStaticAppRouterPaths(path.join(ROOT, 'src', 'app'));
    expect(staticAppRoutes.has('/api/v1/signed-urls')).toBe(true);
    expect(staticAppRoutes.has('/api/v1/watched-sources')).toBe(true);
    expect(staticAppRoutes.has('/api/v1/uploads')).toBe(true);
    expect(staticAppRoutes.has('/api/v1/jobs')).toBe(true);

    const autoRedirected = trailingSlashAutoRedirectPaths(withoutComments);
    const conflictingRoutes = autoRedirected.filter((barePath) => staticAppRoutes.has(barePath));
    expect(conflictingRoutes).toEqual([]);
    expect(autoRedirected).not.toContain('/api/v1/signed-urls');
    expect(autoRedirected).not.toContain('/api/v1/watched-sources');

    // Verify both collection roots and nested sub-paths match their dedicated blocks directly without 301.
    const locations = parseAppLocations(withoutComments);
    for (const [uri, expectedTarget] of [
      ['/api/v1/signed-urls', '/api/v1/signed-urls'],
      ['/api/v1/signed-urls/su_123', '/api/v1/signed-urls'],
      ['/api/v1/signed-urls/su_123/run', '/api/v1/signed-urls'],
      ['/api/v1/watched-sources', '/api/v1/watched-sources'],
      ['/api/v1/watched-sources/ws_123', '/api/v1/watched-sources'],
      ['/api/v1/watched-sources/ws_123/poll', '/api/v1/watched-sources'],
    ] as const) {
      const matched = longestPrefixMatch(locations, uri);
      expect(matched?.modifier, uri).toBe('^~');
      expect(matched?.target, uri).toBe(expectedTarget);
    }

    // Self-check: restoring trailing slashes on either collection route must be caught by the guard.
    const regressedConfig = withoutComments
      .replace('location ^~ /api/v1/signed-urls {', 'location ^~ /api/v1/signed-urls/ {')
      .replace('location ^~ /api/v1/watched-sources {', 'location ^~ /api/v1/watched-sources/ {');
    const regressedConflicts = trailingSlashAutoRedirectPaths(regressedConfig).filter((barePath) => staticAppRoutes.has(barePath));
    expect(regressedConflicts).toEqual(['/api/v1/signed-urls', '/api/v1/watched-sources']);
  });
});

describe('deploy workflow', () => {
  const text = read('.github/workflows/deploy-oci.yml');
  const workflow = parse(text) as {
    on: { push: { branches: string[]; paths: string[] }; workflow_dispatch: { inputs: Record<string, unknown> } };
    permissions: Record<string, string>;
    jobs: Record<string, { 'runs-on': unknown; needs?: string | string[]; environment?: string; if?: string; permissions?: Record<string, string>; 'timeout-minutes'?: number; steps: Array<{ id?: string; name?: string; uses?: string; run?: string; env?: Record<string, string>; with?: Record<string, string>; if?: string }> }>;
  };

  it('pins every action to a full commit hash with its version in a comment', () => {
    const uses = text.split('\n').filter((line) => /^\s+uses:/.test(line));
    expect(uses.length).toBeGreaterThan(0);
    for (const line of uses) expect(line.trim()).toMatch(/^uses:\s*\S+@[0-9a-f]{40}\s+#\s*v\d+(\.\d+)*\s*$/);
  });

  it('builds on main for arm64 only, targeting the stateless webslim web image paired with worker by commit revision', () => {
    expect(workflow.on.push.branches).toEqual(['main']);
    const build = workflow.jobs.build;
    expect(build['runs-on']).toBe('ubuntu-24.04-arm');
    expect(build.if).toBe("github.event_name == 'push'");
    const buildSteps = build.steps.filter((step) => step.uses?.startsWith('docker/build-push-action@'));
    expect(buildSteps).toHaveLength(2);
    for (const step of buildSteps) expect(step.with?.platforms).toBe('linux/arm64');
    expect(buildSteps[1].with?.target).toBe('webslim');
    const serverName = /server_name ([^_;\s]\S*);/.exec(read('deploy/oci/nginx-easyconvert.conf'))?.[1];
    expect(buildSteps[1].with?.['build-args']).toMatch(new RegExp(`^APP_ORIGIN=https://${serverName?.replaceAll('.', '\\.')}$`, 'm'));
    expect(buildSteps[1].with?.['build-args']).not.toContain('ANONYMOUS_DAILY_LIMIT');
    expect(build.permissions).toEqual({ contents: 'read', packages: 'write' });
  });

  it('builds for every push except one that changes only documentation or tests, dot files and the workflows included', () => {
    // GitHub's filter patterns (workflow syntax, "Filter pattern cheat sheet"): `*` is any characters but `/`, `**` is any characters
    // including `/`, `**/` also matches no directory at all, and a leading dot is no exception for either. The last pattern that
    // matches a path decides, and a `!` pattern excludes it. (path.matchesGlob skips dot files, which GitHub does not.)
    const pattern = (glob: string): RegExp => {
      const source = glob.replace(/\*\*\/|\*\*|\*|\?|[.+^${}()|[\]\\]/g, (token) => {
        if (token === '**/') return '(?:.*/)?';
        if (token === '**') return '.*';
        if (token === '*') return '[^/]*';
        if (token === '?') return '[^/]';
        return `\\${token}`;
      });
      return new RegExp(`^${source}$`);
    };
    const triggers = (file: string): boolean =>
      workflow.on.push.paths.reduce((included, glob) => {
        const negated = glob.startsWith('!');
        return pattern(negated ? glob.slice(1) : glob).test(file) ? !negated : included;
      }, false);
    for (const file of ['Dockerfile.worker', 'tsconfig.json', 'postcss.config.mjs', 'tailwind.config.ts', 'THIRD_PARTY_NOTICES.md', 'src/app/page.tsx', 'docker/imagemagick/policy.xml', '.github/workflows/deploy-oci.yml', '.dockerignore', 'deploy/oci/deploy.sh', 'docker-compose.prod.yml', 'docs/legal/privacy.en.md', 'docs/legal/terms.ko.md', 'docs/legal/SOURCES.md']) {
      expect(triggers(file), file).toBe(true);
    }
    for (const file of ['docs/deploy-oci.md', 'tests/oci-deploy.test.ts', 'README.md', 'native/qpdf-runner/README.md', 'CHANGELOG.md']) {
      expect(triggers(file), file).toBe(false);
    }
  });

  it('deploys by hand, from main, on the one label of a runner and in an environment of its own that the other service does not use', () => {
    const deploy = workflow.jobs.deploy;
    expect(Object.keys(workflow.on).sort()).toEqual(['push', 'workflow_dispatch']);
    expect(deploy.if).toContain("github.event_name == 'workflow_dispatch'");
    expect(deploy.if).toContain("github.ref == 'refs/heads/main'");
    expect(deploy['runs-on']).toEqual(['easyconvert-production']);
    expect(deploy.environment).toBe('easyconvert-production');
    expect(deploy.permissions).toEqual({ contents: 'read', packages: 'read' });
    expect(text).not.toMatch(/\/opt\/(?!easyconvert\b)/);
  });

  it('reads the env secret into one step through the allowlist, and writes nothing about it to the log', () => {
    const steps = workflow.jobs.deploy.steps;
    const holders = steps.filter((step) => JSON.stringify(step).includes('secrets.EASYCONVERT_ENV'));
    expect(holders).toHaveLength(1);
    expect(holders[0].env).toEqual({ EASYCONVERT_ENV: '${{ secrets.EASYCONVERT_ENV }}' });
    expect(holders[0].run).toContain('deploy.sh filter-env');
    expect(holders[0].run).toContain('umask 077');
    expect(holders[0].run).not.toMatch(/\becho\b[^\n]*\$EASYCONVERT_ENV/);
    expect(text.match(/secrets\.[A-Z_]+/g)?.sort()).toEqual(['secrets.CLOUDFLARE_PURGE_TOKEN', 'secrets.CLOUDFLARE_ZONE_ID', 'secrets.EASYCONVERT_ENV', 'secrets.GITHUB_TOKEN', 'secrets.GITHUB_TOKEN', 'secrets.GITHUB_TOKEN', 'secrets.GITHUB_TOKEN']);
    expect(steps.at(-1)?.run).toContain('rm -f');
  });

  it('purges the edge cache after a deploy or a rollback on a hosted runner, so the purge token never reaches the production host', () => {
    const purge = workflow.jobs['purge-edge-cache'];
    expect(purge.needs).toBe('deploy');
    // A deploy that failed after it rolled back still served the new release for a while, so its pages are purged too; a deploy
    // that was cancelled or skipped (the gate failed) served nothing.
    expect(purge.if).toBe(`always() && (needs.deploy.result == 'success' || needs.deploy.result == 'failure') && ${workflow.jobs.deploy.if}`);
    expect(purge['runs-on']).toBe('ubuntu-24.04');
    expect(purge.permissions).toEqual({});
    const holders = Object.entries(workflow.jobs).filter(([, job]) => JSON.stringify(job).includes('secrets.CLOUDFLARE_'));
    expect(holders.map(([name]) => name)).toEqual(['purge-edge-cache']);
    expect(purge.steps).toHaveLength(1);
    expect(purge.steps[0].env).toEqual({ CLOUDFLARE_PURGE_TOKEN: '${{ secrets.CLOUDFLARE_PURGE_TOKEN }}', CLOUDFLARE_ZONE_ID: '${{ secrets.CLOUDFLARE_ZONE_ID }}' });
    expect(purge.steps[0].run).toContain('{"purge_everything":true}');
    expect(purge.steps[0].run).not.toMatch(/\becho\b[^\n]*\$CLOUDFLARE_PURGE_TOKEN/);
  });

  it('runs only staged preflight, secret staging, and least-privilege sudo deploy.sh on the self-hosted runner, with no ssh or direct docker', () => {
    const steps = workflow.jobs.deploy.steps;
    const runs = steps.map((step) => step.run ?? '').join('\n');
    expect(runs).not.toMatch(/\bssh\b|\bscp\b|docker system prune|docker image prune|docker volume prune|\bdocker\b/);
    expect(steps.some((step) => step.uses?.startsWith('docker/login-action@'))).toBe(false);
    expect(runs).not.toContain('/opt/easyconvert/bin/deploy.sh stage');
    expect(runs).toContain('bash deploy/oci/deploy.sh check-staged "$GITHUB_WORKSPACE"');
    expect(runs).toContain('exec sudo -n /opt/easyconvert/bin/deploy.sh deploy "$IMAGE_REF"');
    expect(runs).toContain('exec sudo -n /opt/easyconvert/bin/deploy.sh rollback');
    const sudoSteps = steps.filter((step) => /\bsudo\b/.test(step.run ?? ''));
    expect(sudoSteps).toHaveLength(2);
    for (const step of sudoSteps) {
      expect(step.run).toMatch(/^exec sudo -n \/opt\/easyconvert\/bin\/deploy\.sh (deploy "\$IMAGE_REF"|rollback)$/);
      expect(step.env?.SOURCE_DIR).toBeUndefined();
    }
    const tokenStep = steps.find((step) => step.env?.GHCR_TOKEN === '${{ secrets.GITHUB_TOKEN }}');
    expect(tokenStep?.if).toBe("inputs.action == 'deploy'");
    expect(tokenStep?.run).toContain('umask 077');
    expect(tokenStep?.run).toContain('GHCR_TOKEN_FILE=');
    expect(tokenStep?.run).not.toMatch(/\becho\b[^\n]*\$GHCR_TOKEN/);
    expect(steps.at(-1)?.if).toBe('always()');
    expect(steps.at(-1)?.run).toContain('ghcr.token');
    expect(steps.at(-1)?.run).toContain('easyconvert.env');
  });

  it('verifies staged host manifests before secret handling on both deploy and rollback, without granting the runner stage', () => {
    const steps = workflow.jobs.deploy.steps;
    const checkoutIdx = steps.findIndex((step) => step.uses?.startsWith('actions/checkout@'));
    const stageIdx = steps.findIndex((step) => (step.run ?? '').includes('/opt/easyconvert/bin/deploy.sh stage'));
    const checkStagedIdx = steps.findIndex((step) => step.run === 'bash deploy/oci/deploy.sh check-staged "$GITHUB_WORKSPACE"');
    const filterEnvIdx = steps.findIndex((step) => step.env?.EASYCONVERT_ENV === '${{ secrets.EASYCONVERT_ENV }}');
    const tokenStageIdx = steps.findIndex((step) => step.env?.GHCR_TOKEN === '${{ secrets.GITHUB_TOKEN }}');
    const deployIdx = steps.findIndex((step) => step.run === 'exec sudo -n /opt/easyconvert/bin/deploy.sh deploy "$IMAGE_REF"');
    const rollbackIdx = steps.findIndex((step) => step.run === 'exec sudo -n /opt/easyconvert/bin/deploy.sh rollback');

    expect(checkoutIdx).toBeGreaterThanOrEqual(0);
    expect(stageIdx).toBe(-1);
    expect(checkStagedIdx).toBeGreaterThan(checkoutIdx);
    expect(filterEnvIdx).toBeGreaterThan(checkStagedIdx);
    expect(tokenStageIdx).toBeGreaterThan(checkStagedIdx);
    expect(deployIdx).toBeGreaterThan(tokenStageIdx);
    expect(rollbackIdx).toBeGreaterThan(checkStagedIdx);

    // Both deploy and rollback share the exact same checkout -> check-staged path.
    expect(steps[checkoutIdx].if).toBeUndefined();
    expect(steps[checkStagedIdx].if).toBeUndefined();
    expect(steps[rollbackIdx].if).toBe("inputs.action == 'rollback'");

    // check-staged touches no .env or secret.
    const serialized = JSON.stringify(steps[checkStagedIdx]);
    expect(serialized).not.toMatch(/secrets\.|\.env\b|ENV_FILE|GHCR_TOKEN/);

    // Sudoers omits stage, the docs keep the manual root stage command, and manifest lists exclude .env/secret files.
    const sudoers = read('deploy/oci/easyconvert-deploy.sudoers');
    expect(sudoers).not.toContain('/opt/easyconvert/bin/deploy.sh stage');
    expect(sudoers).toContain('/opt/easyconvert/bin/deploy.sh deploy *');
    expect(read('docs/deploy-oci.md')).toContain('sudo bash deploy/oci/deploy.sh stage <checkout-dir>');
    const scriptText = read('deploy/oci/deploy.sh');
    const manifestBlocks = scriptText.match(/(?:BIN_MANIFEST_SPECS|SOURCE_DATA_MANIFESTS|SOURCE_FILE_MANIFESTS)=\([\s\S]*?\)/g) ?? [];
    expect(manifestBlocks).toHaveLength(3);
    for (const block of manifestBlocks) {
      expect(block).not.toMatch(/\.env|secret|token|\.key\b/i);
    }
  });

  it('pushes the web image only after the worker image and then the web image started with the production container flags', () => {
    const steps = workflow.jobs.build.steps;
    const build = steps.findIndex((step) => step.with?.file === 'Dockerfile.web');
    const allowUserns = steps.findIndex((step) => step.name === 'Allow unprivileged user namespaces');
    const bootWorker = steps.findIndex((step) => step.run?.includes('scripts/boot-worker-image.sh'));
    const hardenWorker = steps.findIndex((step) => step.run?.includes('scripts/verify-worker-image-hardening.sh'));
    const boot = steps.findIndex((step) => step.run?.includes('scripts/boot-web-image.sh'));
    const fullstack = steps.findIndex((step) => step.run?.includes('scripts/verify-fullstack-stack.sh'));
    const push = steps.findIndex((step) => /docker push --quiet "\$WEB_REPO:sha-\$GITHUB_SHA"/.test(step.run ?? ''));
    expect(String(steps[build].with?.load)).toBe('true');
    expect(String(steps[build].with?.push)).toBe('false');
    expect(allowUserns).toBeGreaterThan(-1);
    expect(steps[allowUserns].run).toContain('apparmor_restrict_unprivileged_userns');
    expect(allowUserns).toBeLessThan(hardenWorker);
    expect(steps[boot].run).toBe('bash scripts/boot-web-image.sh "$WEB_REPO:sha-$GITHUB_SHA"');
    expect(steps[bootWorker].run).toBe('bash scripts/boot-worker-image.sh "$WORKER_REPO@$WORKER_DIGEST"');
    expect(steps[hardenWorker].run).toContain('bash scripts/verify-worker-image-hardening.sh "$WORKER_REPO@$WORKER_DIGEST"');
    expect(steps[fullstack].run).toContain('bash scripts/verify-fullstack-stack.sh "$WEB_REPO:sha-$GITHUB_SHA" "$WORKER_REPO@$WORKER_DIGEST"');
    expect(bootWorker).toBeGreaterThan(steps.findIndex((step) => step.with?.file === 'Dockerfile.worker'));
    expect(hardenWorker).toBeGreaterThan(bootWorker);
    expect(hardenWorker).toBeLessThan(push);
    expect(bootWorker).toBeLessThan(push);
    expect(build).toBeLessThan(boot);
    expect(fullstack).toBeGreaterThan(boot);
    expect(fullstack).toBeLessThan(push);
    expect(boot).toBeLessThan(push);
    expect(steps[push].run).not.toContain(':main');

    const trivySteps = steps
      .map((step, index) => ({ step, index }))
      .filter(({ step }) => step.uses?.startsWith('aquasecurity/trivy-action@'));
    expect(trivySteps).toHaveLength(3);
    expect(trivySteps.map(({ step }) => step.with?.['scan-type'])).toEqual(['fs', 'image', 'image']);
    expect(trivySteps[0].step.if).toBeUndefined();
    expect(trivySteps[0].step.with?.['cache-dir']).toBe('${{ runner.temp }}/trivy-cache');
    const seedImageCache = steps.findIndex((step) => step.name === 'Seed isolated Trivy cache for image scans');
    expect(seedImageCache).toBeGreaterThan(trivySteps[0].index);
    expect(seedImageCache).toBeLessThan(trivySteps[1].index);
    expect(steps[seedImageCache].if).toBe('${{ !cancelled() }}');
    expect(steps[seedImageCache].run).toContain('rm -rf "${RUNNER_TEMP:?}/trivy-cache"');
    expect(steps[seedImageCache].run).toContain('cp -a "$RUNNER_TEMP/trivy-image-cache/db" "$RUNNER_TEMP/trivy-cache/db"');
    for (const { step } of trivySteps.slice(1)) {
      expect(step.if).toBeUndefined();
      expect(step.with?.['cache-dir']).toBe('${{ runner.temp }}/trivy-image-cache');
      expect(step.with?.['cache-dir']).not.toBe(trivySteps[0].step.with?.['cache-dir']);
      expect(step.with?.cache).toBe(false);
      expect(step.with?.['skip-setup-trivy']).toBe(true);
    }
    for (const { step, index } of trivySteps) {
      expect(index).toBeLessThan(push);
      expect(String(step.with?.['ignore-unfixed'])).toBe('true');
      expect(step.with?.severity).toBe('CRITICAL,HIGH');
      expect(String(step.with?.['exit-code'])).toBe('1');
    }
  });

  it('strips non-db Trivy cache files and removes db-less caches when executing the deploy seed script', () => {
    const seedStep = workflow.jobs.build.steps.find((step) => step.name === 'Seed isolated Trivy cache for image scans');
    const script = seedStep?.run ?? '';
    expect(script).not.toBe('');
    const runSeed = (setup: (runnerTemp: string) => void, check: (runnerTemp: string) => void) => {
      const runnerTemp = mkdtempSync(path.join(tmpdir(), 'ec-trivy-seed-'));
      try {
        setup(runnerTemp);
        const result = spawnSync('bash', ['-c', script], { env: { ...process.env, RUNNER_TEMP: runnerTemp }, encoding: 'utf-8' });
        expect(result.status, result.stderr).toBe(0);
        check(runnerTemp);
      } finally {
        rmSync(runnerTemp, { recursive: true, force: true });
      }
    };
    runSeed(
      (dir) => {
        for (const sub of ['db', 'fanal', 'java-db']) mkdirSync(path.join(dir, 'trivy-cache', sub), { recursive: true });
        writeFileSync(path.join(dir, 'trivy-cache', 'db', 'trivy.db'), 'vuln-db');
        writeFileSync(path.join(dir, 'trivy-cache', 'fanal', 'fanal.db'), 'bloat');
        writeFileSync(path.join(dir, 'trivy-cache', 'java-db', 'trivy-java.db'), 'bloat');
      },
      (dir) => {
        expect(readdirSync(path.join(dir, 'trivy-cache'))).toEqual(['db']);
        expect(readFileSync(path.join(dir, 'trivy-cache', 'db', 'trivy.db'), 'utf-8')).toBe('vuln-db');
        expect(readdirSync(path.join(dir, 'trivy-image-cache'))).toEqual(['db']);
        expect(readFileSync(path.join(dir, 'trivy-image-cache', 'db', 'trivy.db'), 'utf-8')).toBe('vuln-db');
      },
    );
    runSeed(
      (dir) => {
        for (const sub of ['fanal', 'java-db']) mkdirSync(path.join(dir, 'trivy-cache', sub), { recursive: true });
        writeFileSync(path.join(dir, 'trivy-cache', 'fanal', 'fanal.db'), 'bloat');
      },
      (dir) => {
        expect(existsSync(path.join(dir, 'trivy-cache'))).toBe(false);
        expect(readdirSync(path.join(dir, 'trivy-image-cache'))).toEqual([]);
      },
    );
    runSeed(
      () => {},
      (dir) => {
        expect(existsSync(path.join(dir, 'trivy-cache'))).toBe(false);
        expect(readdirSync(path.join(dir, 'trivy-image-cache'))).toEqual([]);
      },
    );
  });

  it('labels both images with their commit, which is how the deploy gate finds the commit an image was built from', () => {
    for (const file of ['Dockerfile.worker', 'Dockerfile.web']) {
      const step = workflow.jobs.build.steps.find((candidate) => candidate.with?.file === file);
      expect(String(step?.with?.labels).trim(), file).toBe('org.opencontainers.image.revision=${{ github.sha }}');
    }
  });

  it('names main in no step of the build job: only the promote job does, after the CI check of the commit succeeded', () => {
    const build = JSON.stringify(workflow.jobs.build.steps);
    expect(build).not.toMatch(/[:/]main\b|imagetools create/);
    const promote = workflow.jobs.promote;
    expect(promote.needs).toBe('build');
    expect(promote.if).toBe("github.event_name == 'push'");
    expect(promote.permissions).toEqual({ contents: 'read', packages: 'write', checks: 'read' });
    const names = promote.steps.map((step) => step.name);
    const wait = promote.steps.findIndex((step) => step.run === 'bash scripts/ci-commit-gate.sh wait "$GITHUB_SHA"');
    const tag = promote.steps.findIndex((step) => (step.run ?? '').includes('imagetools create'));
    expect(wait).toBeGreaterThan(-1);
    expect(tag).toBeGreaterThan(wait);
    expect(names).toContain('Check that the main tags name the digests');
    const newer = promote.steps.find((step) => step.id === 'newer');
    expect(newer?.run).toContain('git fetch --no-tags origin main');
    expect(newer?.run).toContain('bash scripts/ci-commit-gate.sh current-main "$WEB_REPO")"');
    expect(newer?.run).not.toContain('|| true');
    expect(newer?.run?.indexOf('git fetch')).toBeLessThan(newer?.run?.indexOf('is-behind') ?? -1);
    for (const step of promote.steps.filter((candidate) => /imagetools (create|inspect)/.test(candidate.run ?? ''))) {
      expect(step.if, step.name).toBe("steps.newer.outputs.skip != 'true'");
    }
  });

  it('lets a deploy go only through a gate that requires the CI check of the commit of the image, and checks out that commit', () => {
    const { gate, deploy } = workflow.jobs;
    expect(gate.if).toContain("github.event_name == 'workflow_dispatch'");
    expect(gate.permissions).toEqual({ contents: 'read', packages: 'read', checks: 'read' });
    const check = gate.steps.find((step) => step.id === 'commit');
    expect(check?.run).toContain('scripts/ci-commit-gate.sh deploy-commit "$WEB_REPO" "$WORKER_REPO" "$IMAGE_REF"');
    expect(check?.if).toBe("inputs.action == 'deploy'");
    expect(deploy.needs).toBe('gate');
    const checkout = deploy.steps.find((step) => step.uses?.startsWith('actions/checkout@'));
    expect(checkout?.with?.ref).toBe('${{ needs.gate.outputs.commit }}');
    expect(deploy.steps.indexOf(checkout as never)).toBe(0);
    const run = deploy.steps.find((step) => /deploy\.sh deploy/.test(step.run ?? ''));
    expect(run?.env?.IMAGE_REF).toBe('sha-${{ needs.gate.outputs.commit }}');
  });

  describe('the main tags against a registry that keeps digests', () => {
    const WORKER_REPO = 'ghcr.io/aquilaxk/easyconvert-worker';
    const WEB_REPO = 'ghcr.io/aquilaxk/easyconvert-web';
    const WORKER_DIGEST = `sha256:${'a'.repeat(64)}`;
    const WEB_DIGEST = `sha256:${'c'.repeat(64)}`;
    const steps = workflow.jobs.promote.steps;
    const tagMain = steps.findIndex((step) => /imagetools create\b/.test(step.run ?? ''));
    const checkMain = steps.findIndex((step) => /imagetools inspect\b[^\n]*"\$repo:main"/.test(step.run ?? ''));
    const sandboxes: string[] = [];
    let registry: string;
    let bin: string;

    afterAll(() => {
      for (const dir of sandboxes) rmSync(dir, { recursive: true, force: true });
    });

    beforeEach(() => {
      const sandbox = mkdtempSync(path.join(tmpdir(), 'worker-main-tag-'));
      sandboxes.push(sandbox);
      registry = path.join(sandbox, 'registry');
      bin = path.join(sandbox, 'bin');
      mkdirSync(registry);
      mkdirSync(bin);
      // buildx wraps a single-platform manifest in a new index unless --prefer-index=false, so the tag then names another digest.
      writeFileSync(
        path.join(bin, 'docker'),
        `#!/usr/bin/env bash
tag_file() { printf '%s/%s' "$STUB_REGISTRY" "$(printf '%s' "$1" | tr '/:@' '___')"; }
[ "$1 $2" = "buildx imagetools" ] || exit 64
shift 2
case "$1" in
  create)
    shift; single=""; tag=""
    while [ $# -gt 1 ]; do case "$1" in --prefer-index=false) single=1 ;; --tag) tag="$2"; shift ;; *) exit 64 ;; esac; shift; done
    source_digest="\${1##*@}"
    if [ -n "$single" ]; then echo "$source_digest" > "$(tag_file "$tag")"; else echo "sha256:$(printf 'index of %s' "$source_digest" | (sha256sum 2>/dev/null || shasum -a 256) | cut -c1-64)" > "$(tag_file "$tag")"; fi ;;
  inspect)
    [ "$2 $3" = "--format {{json .Manifest.Digest}}" ] || exit 64
    printf '"%s"\\n' "$(cat "$(tag_file "$4")")" ;;
  *) exit 64 ;;
esac
`
      );
      chmodSync(path.join(bin, 'docker'), 0o755);
    });

    const runSteps = (indexes: number[]) =>
      spawnSync('bash', ['-c', indexes.map((index) => `(set -euo pipefail\n${steps[index].run})`).join(' && ')], {
        encoding: 'utf-8',
        env: {
          PATH: `${bin}:${process.env.PATH ?? ''}`,
          STUB_REGISTRY: registry,
          WORKER_REPO,
          WORKER_DIGEST,
          WEB_REPO,
          WEB_DIGEST,
          GITHUB_SHA: 'f'.repeat(40),
          GITHUB_STEP_SUMMARY: path.join(registry, 'summary.md'),
        } as unknown as NodeJS.ProcessEnv,
        timeout: 10_000,
      });
    const mainDigest = (repo: string): string => readFileSync(path.join(registry, `${repo}:main`.replace(/[/:@]/g, '_')), 'utf-8').trim();

    it('points main of both images at the digests that were built, and checks it right after', () => {
      expect(checkMain).toBe(tagMain + 1);
      const result = runSteps([tagMain, checkMain]);
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(mainDigest(WORKER_REPO)).toBe(WORKER_DIGEST);
      expect(mainDigest(WEB_REPO)).toBe(WEB_DIGEST);
    });

    it.each([
      ['worker', WORKER_REPO, WORKER_DIGEST],
      ['web', WEB_REPO, WEB_DIGEST],
    ])('fails the job when main of the %s image names another digest after the tag', (_name, repo, digest) => {
      expect(runSteps([tagMain]).status).toBe(0);
      const other = `sha256:${'b'.repeat(64)}`;
      writeFileSync(path.join(registry, `${repo}:main`.replace(/[/:@]/g, '_')), `${other}\n`);
      expect(checkMain).toBeGreaterThan(tagMain);
      const result = runSteps([checkMain]);
      expect(result.status).not.toBe(0);
      expect(result.stdout).toContain(`::error::${repo}:main names "${other}", not the image ${digest}`);
    });
  });

  describe('orphaned main tag recovery in the promote newer step', () => {
    const newerStep = workflow.jobs.promote.steps.find((step) => step.id === 'newer');
    const sandboxes: string[] = [];

    afterAll(() => {
      for (const dir of sandboxes) rmSync(dir, { recursive: true, force: true });
    });

    const runNewer = (opts: { shallow?: boolean; behindOrigin?: boolean; currentMain: 'older' | 'newer' | 'orphaned' }) => {
      const sandbox = mkdtempSync(path.join(tmpdir(), 'promote-newer-'));
      sandboxes.push(sandbox);
      const remote = path.join(sandbox, 'remote.git');
      const work = path.join(sandbox, 'work');
      const bin = path.join(sandbox, 'bin');
      const output = path.join(sandbox, 'github-output');
      mkdirSync(bin);

      const git = (cwd: string, args: string[]) => {
        const res = spawnSync('git', args, {
          cwd,
          encoding: 'utf-8',
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: 'Test',
            GIT_AUTHOR_EMAIL: 'test@example.com',
            GIT_COMMITTER_NAME: 'Test',
            GIT_COMMITTER_EMAIL: 'test@example.com',
          },
        });
        if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
        return res.stdout.trim();
      };

      git(sandbox, ['init', '--bare', '--initial-branch=main', remote]);
      git(sandbox, ['clone', remote, work]);
      git(work, ['checkout', '-b', 'main']);
      mkdirSync(path.join(work, 'scripts'), { recursive: true });
      writeFileSync(path.join(work, 'scripts/ci-commit-gate.sh'), read('scripts/ci-commit-gate.sh'));
      git(work, ['add', 'scripts/ci-commit-gate.sh']);
      git(work, ['commit', '-m', 'Initial commit']);
      const firstSha = git(work, ['rev-parse', 'HEAD']);
      writeFileSync(path.join(work, 'a.txt'), 'v2\n');
      git(work, ['add', 'a.txt']);
      git(work, ['commit', '-m', 'Second commit']);
      const secondSha = git(work, ['rev-parse', 'HEAD']);
      git(work, ['push', '-u', 'origin', 'main']);

      const targetRepo = opts.shallow ? path.join(sandbox, 'shallow') : work;
      if (opts.shallow) {
        git(sandbox, ['clone', '--depth=1', '--branch', 'main', `file://${remote}`, targetRepo]);
      }

      const githubSha = opts.behindOrigin ? firstSha : secondSha;
      let currentSha: string;
      if (opts.currentMain === 'older') currentSha = firstSha;
      else if (opts.currentMain === 'newer') currentSha = secondSha;
      else currentSha = 'd'.repeat(40);

      writeFileSync(
        path.join(bin, 'docker'),
        `#!/usr/bin/env bash
printf '{"config":{"Labels":{"org.opencontainers.image.revision":"%s"}}}\\n' "${currentSha}"
`
      );
      chmodSync(path.join(bin, 'docker'), 0o755);
      writeFileSync(output, '');

      const res = spawnSync('bash', ['-c', newerStep?.run ?? 'exit 99'], {
        cwd: targetRepo,
        encoding: 'utf-8',
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ''}`,
          WEB_REPO: 'ghcr.io/aquilaxk/easyconvert-web',
          GITHUB_SHA: githubSha,
          GITHUB_OUTPUT: output,
        },
        timeout: 15_000,
      });
      return { status: res.status, stdout: res.stdout, stderr: res.stderr, output: readFileSync(output, 'utf-8').trim() };
    };

    it('skips promotion when main already names a newer commit on origin/main', () => {
      const res = runNewer({ behindOrigin: true, currentMain: 'newer' });
      expect(res.status, res.stderr).toBe(0);
      expect(res.output).toBe('skip=true');
    });

    it('advances main when current main is an orphaned commit absent from a full clone and GITHUB_SHA is origin/main tip', () => {
      const res = runNewer({ currentMain: 'orphaned' });
      expect(res.status, res.stderr).toBe(0);
      expect(res.output).toBe('skip=false');
      expect(res.stdout).toContain('orphaned commit');
    });

    it('fails closed with exit 2 for an orphaned main commit when GITHUB_SHA is behind origin/main or the clone is shallow', () => {
      const behind = runNewer({ behindOrigin: true, currentMain: 'orphaned' });
      expect(behind.status).toBe(2);
      const shallow = runNewer({ shallow: true, currentMain: 'orphaned' });
      expect(shallow.status).toBe(2);
    });
  });

  it('starts the web image with the non-userns hardening of the web service in the production compose file', () => {
    const boot = read('scripts/boot-web-image.sh');
    const webService = compose.services.web;
    expect(webService.read_only).toBe(true);
    expect(boot).toMatch(/^\s+--read-only \\$/m);
    expect(webService.cap_drop).toEqual(['ALL']);
    expect(boot).toMatch(/^\s+--cap-drop ALL \\$/m);
    expect(boot).toMatch(/^\s+--user 10001:10001 \\$/m);
    expect(webService.security_opt).toContain('no-new-privileges:true');
    expect(boot).toMatch(/^\s+--security-opt no-new-privileges:true \\$/m);
    expect(webService.security_opt?.some((option) => option.startsWith('seccomp='))).toBe(false);
    expect(boot).not.toContain('seccomp-worker.json');
    expect(boot).toContain('--env WEB_EXECUTION_MODE=hybrid');
    // The boot container is published on loopback with no proxy in front, so it must declare direct exposure itself: without a
    // trust mode production refuses API requests with 503, while the production compose file keeps its own pinned proxy list.
    expect(boot).toMatch(/^\s+--env TRUSTED_PROXIES=none \\$/m);
    expect(boot).not.toMatch(/TRUSTED_PROXIES=[^\s]*(?:0\.0\.0\.0\/0|::\/0)/);
    expect(webService.environment?.TRUSTED_PROXIES).toBe('127.0.0.1/32,172.30.240.1/32');
    for (const mount of ['/tmp', '/home/easyconvert', '/app/.next/cache']) {
      expect(boot, mount).toMatch(new RegExp(`--tmpfs ${mount.replaceAll('/', '\\/').replaceAll('.', '\\.')}:[^ ]*\\bnoexec\\b`));
    }
  });

  it('execs sudo deploy.sh in the steps that deploy and roll back, so that the runner signals it and no wrapper shell holds the signal back', () => {
    const steps = workflow.jobs.deploy.steps.filter((step) => /deploy\.sh (deploy|rollback)/.test(step.run ?? ''));
    expect(steps).toHaveLength(2);
    for (const step of steps) expect(step.run, step.name).toMatch(/^exec sudo -n \/opt\/easyconvert\/bin\/deploy\.sh /);
  });
});

describe('env allowlist', () => {
  const allowlist = read('deploy/oci/env-allowlist.txt').split('\n').filter(Boolean);
  const composeText = read('docker-compose.prod.yml');
  const referenced = new Set([...composeText.matchAll(/\$\{([A-Z][A-Z0-9_]*)[:}?-]/g)].map((match) => match[1]));
  const passedThrough = Object.values(compose.services).flatMap((service) =>
    Object.entries(service.environment ?? {}).filter(([, value]) => value === null).map(([name]) => name)
  );
  const SET_BY_THE_DEPLOY_JOB = ['ANONYMOUS_DAILY_LIMIT', 'EASYCONVERT_WEB_IMAGE', 'EASYCONVERT_WORKER_IMAGE'];
  const PINNED_BY_THE_HOST = [
    'EASYCONVERT_EGRESS_GATEWAY',
    'EASYCONVERT_EGRESS_SUBNET',
    'EASYCONVERT_METRICS_HOST',
    'EASYCONVERT_SCRATCH_DIR',
    'EASYCONVERT_TRUSTED_PROXIES',
    'EASYCONVERT_WEB_PORT',
  ];

  it('is sorted and has no duplicate', () => {
    expect(allowlist).toEqual([...new Set(allowlist)].sort());
  });

  it('lets through every variable the compose file reads and every variable it passes through', () => {
    const wanted = [...new Set([...referenced, ...passedThrough])].filter((name) => !SET_BY_THE_DEPLOY_JOB.includes(name) && !PINNED_BY_THE_HOST.includes(name));
    const unlisted = wanted.filter((name) => !allowlist.includes(name));
    expect(unlisted).toEqual([]);
  });

  it('passes the anonymous allowance to every application service from the deploy step, the one source of it', () => {
    for (const service of APP_SERVICES) expect(compose.services[service].environment?.ANONYMOUS_DAILY_LIMIT, service).toBe('${ANONYMOUS_DAILY_LIMIT:-}');
    const deployStep = (parse(read('.github/workflows/deploy-oci.yml')) as { jobs: Record<string, { steps: Array<{ name?: string; env?: Record<string, string> }> }> }).jobs.deploy.steps.find(
      (step) => step.name?.startsWith('Deploy, check health')
    );
    expect(deployStep?.env?.ANONYMOUS_DAILY_LIMIT).toBe('${{ vars.ANONYMOUS_DAILY_LIMIT }}');
  });

  it('lets through the two budget knobs and keeps the digest-pinned image variables out of reach of the secret', () => {
    expect(allowlist).toContain('EASYCONVERT_BUDGET_CPUS');
    expect(allowlist).toContain('EASYCONVERT_BUDGET_MEMORY_GB');
    for (const name of SET_BY_THE_DEPLOY_JOB) expect(allowlist).not.toContain(name);
  });

  it('keeps the settings that shape the host (scratch bind mount, egress network, metrics address, trusted proxies, web port) out of the secret', () => {
    for (const name of PINNED_BY_THE_HOST) expect(allowlist, name).not.toContain(name);
    expect(composeText).not.toMatch(/EASYCONVERT_(EGRESS|TRUSTED_PROXIES|WEB_PORT)/);
  });

  it('passes the five retention settings through to every application service with no default, and lets them through', () => {
    for (const service of APP_SERVICES) {
      const environment = compose.services[service].environment ?? {};
      for (const name of RETENTION_SETTINGS) {
        expect(name in environment, `${service} ${name}`).toBe(true);
        expect(environment[name], `${service} ${name}`).toBeNull();
      }
    }
    for (const name of RETENTION_SETTINGS) expect(allowlist, name).toContain(name);
  });

  it('passes CAPTURE_WEBSITE_ENABLED through to every application service with no default, and lets it through', () => {
    for (const service of APP_SERVICES) {
      const environment = compose.services[service].environment ?? {};
      expect('CAPTURE_WEBSITE_ENABLED' in environment, service).toBe(true);
      expect(environment.CAPTURE_WEBSITE_ENABLED, service).toBeNull();
    }
    expect(allowlist).toContain('CAPTURE_WEBSITE_ENABLED');
  });

  it('lists nothing that the compose file or the host backup runner does not read, and keeps backup keys out of containers', () => {
    const hostBackupVars = [
      'REDIS_BACKUP_ENCRYPTION_KEY',
      'REDIS_BACKUP_OFFHOST_ENABLED',
      'REDIS_BACKUP_S3_ACCESS_KEY_ID',
      'REDIS_BACKUP_S3_BUCKET',
      'REDIS_BACKUP_S3_ENDPOINT',
      'REDIS_BACKUP_S3_PREFIX',
      'REDIS_BACKUP_S3_REGION',
      'REDIS_BACKUP_S3_SECRET_ACCESS_KEY',
    ];
    const known = new Set([...referenced, ...passedThrough, 'EASYCONVERT_BUDGET_CPUS', 'EASYCONVERT_BUDGET_MEMORY_GB', 'COMPOSE_PROFILES', ...hostBackupVars]);
    expect(allowlist.filter((name) => !known.has(name))).toEqual([]);
    for (const service of APP_SERVICES) {
      const environment = compose.services[service].environment ?? {};
      for (const name of hostBackupVars) expect(name in environment, `${service} ${name}`).toBe(false);
    }
  });
});

const SCRIPT = path.join(ROOT, 'deploy', 'oci', 'deploy.sh');
const ENV_BODY = ['EASYCONVERT_SCRATCH_DIR=/scratch', 'APP_URL=https://convert.example.test', 'REDIS_PASSWORD=redis-password-value'].join('\n');

function run(args: string[], options: { env?: Record<string, string>; input?: string; cwd?: string } = {}) {
  const result = spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf-8',
    input: options.input,
    cwd: options.cwd,
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...options.env } as unknown as NodeJS.ProcessEnv,
    timeout: 60_000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe('deploy.sh filter-env', () => {
  /** Lines of a secret that a line break split, or that were pasted without a key: none of their text may reach the public log. */
  const NOT_KEY_VALUE = ['no-equals-sign-secret-value', 'split+base64/secret==', 'MIIBsplitbase64secretline==', 'lower_key=secret-of-a-lowercase-key'];

  it('keeps the allowlisted keys, drops the others and names a dropped line by its number only', () => {
    const input = ['# a comment', '', 'JWT_SECRET=a=b=c', 'EASYCONVERT_WEB_IMAGE=evil@sha256:0', 'UNLISTED_KEY=top-secret-value', 'APP_URL=https://x.test\r'].join('\n');
    const result = run(['filter-env'], { input });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('JWT_SECRET=a=b=c\nAPP_URL=https://x.test\n');
    expect(result.stderr).toContain('line 4 is not a key of the allowlist');
    expect(result.stderr).toContain('line 5 is not a key of the allowlist');
    for (const text of ['UNLISTED_KEY', 'EASYCONVERT_WEB_IMAGE', 'top-secret-value', 'a=b=c']) expect(result.stderr).not.toContain(text);
  });

  it('writes no upper-case fragment before an equals sign to the log, such as the padding of a base64 value that a line break split off', () => {
    const result = run(['filter-env'], { input: 'APP_URL=https://x.test\nQUJDREVG==\nTHE_SECRET_PART=\n' });
    expect(result.stdout).toBe('APP_URL=https://x.test\n');
    expect(result.stderr.trim().split('\n')).toEqual([
      '[deploy] dropped a line of the env secret: line 2 is not a key of the allowlist',
      '[deploy] dropped a line of the env secret: line 3 is not a key of the allowlist',
    ]);
    expect(result.stderr).not.toContain('QUJDREVG');
    expect(result.stderr).not.toContain('THE_SECRET_PART');
  });

  it('names a line without a variable name by its number only, and writes none of its text to the log', () => {
    const input = ['APP_URL=https://x.test', ...NOT_KEY_VALUE].join('\n');
    const result = run(['filter-env'], { input });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('APP_URL=https://x.test\n');
    const logged = result.stderr.trim().split('\n');
    const numbers = logged.map((line) => /^\[deploy\] dropped a line of the env secret: line (\d+) is not KEY=VALUE$/.exec(line)?.[1]);
    expect(numbers).toEqual(NOT_KEY_VALUE.map((_, index) => String(index + 2)));
  });

  it('keeps CAPTURE_WEBSITE_ENABLED=false through filter-env so the production kill-switch survives to docker-compose.prod.yml', () => {
    const input = ['APP_URL=https://x.test', 'CAPTURE_WEBSITE_ENABLED=false', 'UNLISTED_KEY=ignored'].join('\n');
    const result = run(['filter-env'], { input });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('APP_URL=https://x.test\nCAPTURE_WEBSITE_ENABLED=false\n');
    expect(result.stderr.trim()).toBe('[deploy] dropped a line of the env secret: line 3 is not a key of the allowlist');
  });
});

describe('deploy.sh filter-env host settings', () => {
  it('drops the settings that deploy.sh pins even when an allowlist lists them, and names the line by its number only', () => {
    const allowlist = path.join(tmpdir(), `oci-pin-allowlist-${process.pid}.txt`);
    writeFileSync(
      allowlist,
      'APP_URL\nEASYCONVERT_SCRATCH_DIR\nEASYCONVERT_EGRESS_SUBNET\nEASYCONVERT_EGRESS_GATEWAY\nEASYCONVERT_METRICS_HOST\nEASYCONVERT_TRUSTED_PROXIES\nEASYCONVERT_WEB_PORT\n'
    );
    try {
      const input = [
        'APP_URL=https://x.test',
        'EASYCONVERT_SCRATCH_DIR=/etc',
        'EASYCONVERT_EGRESS_SUBNET=10.0.0.0/8',
        'EASYCONVERT_EGRESS_GATEWAY=10.0.0.1',
        'EASYCONVERT_METRICS_HOST=0.0.0.0',
        'EASYCONVERT_TRUSTED_PROXIES=0.0.0.0/0,::/0',
        'EASYCONVERT_WEB_PORT=80',
      ].join('\n');
      const result = run(['filter-env'], { input, env: { ENV_ALLOWLIST: allowlist } });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('APP_URL=https://x.test\n');
      expect(result.stderr.trim().split('\n')).toEqual(
        [2, 3, 4, 5, 6, 7].map((n) => `[deploy] dropped a line of the env secret: line ${n} sets a host setting that deploy.sh pins`)
      );
      for (const text of ['/etc', '10.0.0.', '0.0.0.0', '::/0', '=80', 'EASYCONVERT_']) expect(result.stderr).not.toContain(text);
    } finally {
      rmSync(allowlist, { force: true });
    }
  });
});

describe('deploy.sh strip-host-settings', () => {
  it('removes only the host-pinned keys, keeps every other line as written, and logs line numbers without values', () => {
    const input = [
      '# keep this comment',
      '',
      'APP_URL=https://x.test',
      'EASYCONVERT_SCRATCH_DIR=/var/lib/other-service',
      'JWT_SECRET=secret-value=with=equals',
      'EASYCONVERT_TRUSTED_PROXIES=0.0.0.0/0,::/0',
      'CAPTURE_WEBSITE_ENABLED=false',
      'EASYCONVERT_WEB_PORT=80',
    ].join('\n');
    const result = run(['strip-host-settings'], { input });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(
      ['# keep this comment', '', 'APP_URL=https://x.test', 'JWT_SECRET=secret-value=with=equals', 'CAPTURE_WEBSITE_ENABLED=false', ''].join('\n')
    );
    expect(result.stderr.trim().split('\n')).toEqual([
      '[deploy] removed a line of the env secret: line 4 sets a host setting that deploy.sh pins',
      '[deploy] removed a line of the env secret: line 6 sets a host setting that deploy.sh pins',
      '[deploy] removed a line of the env secret: line 8 sets a host setting that deploy.sh pins',
      '[deploy] removed 3 host-setting line(s); the sanitized env secret is on stdout',
    ]);
    for (const leaked of ['/var/lib/other-service', '0.0.0.0/0', '::/0', '=80', 'secret-value', 'EASYCONVERT_']) {
      expect(result.stderr).not.toContain(leaked);
    }
  });

  it('keeps a malformed line that only starts with a host key and leaves non-host secrets untouched without a trailing newline', () => {
    const input = 'APP_URL=https://x.test\nEASYCONVERT_SCRATCH_DIR\nEASYCONVERT_SCRATCH_DIR_X=/tmp\nLAST_SECRET=value-without-newline';
    const result = run(['strip-host-settings'], { input });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(`${input}\n`);
    expect(result.stderr).toBe('');
  });
});

describe('deploy.sh budget', () => {
  const values = (stdout: string): Record<string, string> => Object.fromEntries(stdout.trim().split('\n').map((line) => line.split('=') as [string, string]));

  it('derives the limits that the compose file defaults to from the launch budget of 3.5 cpus and 20 GiB', () => {
    const result = run(['budget']);
    expect(result.status).toBe(0);
    const derived = values(result.stdout);
    expect(Number(derived.EASYCONVERT_WORKER_CPUS)).toBe(Number(defaultOf(compose.services.worker.cpus)));
    expect(Number(derived.EASYCONVERT_WEB_CPUS)).toBe(Number(defaultOf(compose.services.web.cpus)));
    expect(Number(derived.EASYCONVERT_REDIS_CPUS)).toBe(Number(defaultOf(compose.services.redis.cpus)));
    expect(mebibytes(derived.EASYCONVERT_REDIS_MEMORY)).toBe(mebibytes(compose.services.redis.mem_limit));
    expect(derived.EASYCONVERT_REDIS_MAXMEMORY).toBe(defaultOf(compose.services.redis.environment?.REDIS_MAXMEMORY ?? undefined));
    expect(mebibytes(derived.EASYCONVERT_WORKER_MEMORY)).toBe(mebibytes(compose.services.worker.mem_limit));
    expect(mebibytes(derived.EASYCONVERT_WEB_MEMORY)).toBe(mebibytes(compose.services.web.mem_limit));
    expect(derived.EASYCONVERT_WORKER_CONCURRENCY).toBe(defaultOf(compose.services.worker.environment?.WORKER_CONCURRENCY ?? undefined));
  });

  it('never allots more than the budget and gives each job at least 3.3 GiB, whatever the size', () => {
    for (const [cpus, gib] of [[1.5, 6], [2, 8], [3.5, 20], [4, 24], [8, 48], [16, 96]]) {
      const result = run(['budget'], { env: { EASYCONVERT_BUDGET_CPUS: String(cpus), EASYCONVERT_BUDGET_MEMORY_GB: String(gib) } });
      expect(result.status, `${cpus} cpus ${gib} GiB`).toBe(0);
      const derived = values(result.stdout);
      const totalCpus = ['REDIS', 'WEB', 'WORKER'].reduce((sum, key) => sum + Number(derived[`EASYCONVERT_${key}_CPUS`]), 0);
      const totalMib = mebibytes(derived.EASYCONVERT_WEB_MEMORY) + mebibytes(derived.EASYCONVERT_WORKER_MEMORY) + mebibytes(derived.EASYCONVERT_REDIS_MEMORY);
      expect(totalCpus, `${cpus} cpus`).toBeLessThanOrEqual(cpus + 0.05);
      expect(totalMib, `${gib} GiB`).toBeLessThanOrEqual(gib * 1024);
      const jobs = Number(derived.EASYCONVERT_WORKER_CONCURRENCY);
      expect(jobs).toBeGreaterThanOrEqual(1);
      if (jobs > 1) expect(mebibytes(derived.EASYCONVERT_WORKER_MEMORY) / jobs).toBeGreaterThanOrEqual(3.3 * 1024);
    }
  });

  it('refuses a budget too small to run a conversion and a value that is not a number', () => {
    expect(run(['budget'], { env: { EASYCONVERT_BUDGET_CPUS: '1', EASYCONVERT_BUDGET_MEMORY_GB: '4' } }).status).not.toBe(0);
    expect(run(['budget'], { env: { EASYCONVERT_BUDGET_CPUS: '3.5; rm -rf /', EASYCONVERT_BUDGET_MEMORY_GB: '20' } }).status).not.toBe(0);
  });
});

describe('deploy.sh sweep', () => {
  it('removes what a stopped worker left in /tmp and in the job staging folder of the storage directory after two hours, and nothing else', () => {
    const sandbox = mkdtempSync(path.join(tmpdir(), 'oci-sweep-'));
    try {
      const bin = path.join(sandbox, 'bin');
      const home = path.join(sandbox, 'home');
      const scratchTmp = path.join(sandbox, 'tmp-worker');
      const storage = path.join(sandbox, 'storage');
      const staging = path.join(storage, '.staging');
      for (const dir of [bin, path.join(home, 'current'), scratchTmp, staging]) mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(home, 'current', '.env'), 'REDIS_URL=redis://redis:6379\n');
      // The worker container sees the scratch mounts at /tmp and /shared/storage; the stand-in runs the command on the sandbox.
      writeFileSync(
        path.join(bin, 'docker'),
        `#!/usr/bin/env bash
cmd="\${@: -1}"
cmd="\${cmd//find \\/tmp /find $STUB_TMP }"
cmd="\${cmd//\\/shared\\/storage\\//$STUB_STORAGE/}"
exec sh -c "$cmd"
`
      );
      chmodSync(path.join(bin, 'docker'), 0o755);
      const aged = (target: string, minutes: number, isDir = false): string => {
        if (isDir) {
          mkdirSync(target);
          writeFileSync(path.join(target, 'input.pdf'), 'x');
        } else {
          writeFileSync(target, 'x');
        }
        const at = new Date(Date.now() - minutes * 60_000);
        if (isDir) utimesSync(path.join(target, 'input.pdf'), at, at);
        utimesSync(target, at, at);
        return target;
      };
      const oldTmp = aged(path.join(scratchTmp, 'old.bin'), 125);
      const newTmp = aged(path.join(scratchTmp, 'new.bin'), 60);
      const oldJob = aged(path.join(staging, 'easyconvert-ffmpeg-1700000000000-abc123'), 125, true);
      const oldOutput = aged(path.join(staging, 'easyconvert-out-1700000000000-uuid.flac'), 125);
      const runningJob = aged(path.join(staging, 'easyconvert-ffmpeg-1700000000001-def456'), 110, true);
      const oldObject = aged(path.join(storage, `${'a'.repeat(64)}.bin`), 48 * 60);

      const result = run(['sweep'], {
        env: { PATH: `${bin}:${process.env.PATH ?? ''}`, EASYCONVERT_HOME: home, STUB_TMP: scratchTmp, STUB_STORAGE: storage },
      });

      expect(result.status, result.stderr).toBe(0);
      expect([oldTmp, oldJob, oldOutput].filter((target) => existsSync(target))).toEqual([]);
      expect([newTmp, runningJob, oldObject].filter((target) => !existsSync(target))).toEqual([]);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it('waits as long as the application sweep: the longest job deadline and the hour after it', async () => {
    const { JOB_STAGING_MAX_AGE_MS } = await import('../src/lib/storage/temp-file');
    const script = read('deploy/oci/deploy.sh');
    const minutes = /find \/shared\/storage\/\.staging [^']*-mmin \+(\d+)/.exec(script)?.[1];

    expect(Number(minutes) * 60_000).toBe(JOB_STAGING_MAX_AGE_MS);
  });

  it('preserves live LibreOffice pool profiles when top-level or inner files are under two hours old, while pruning dead stale profiles', () => {
    const sandbox = mkdtempSync(path.join(tmpdir(), 'oci-sweep-lo-'));
    try {
      const bin = path.join(sandbox, 'bin');
      const home = path.join(sandbox, 'home');
      const scratchTmp = path.join(sandbox, 'tmp-worker');
      const storage = path.join(sandbox, 'storage');
      for (const dir of [bin, path.join(home, 'current'), scratchTmp, path.join(storage, '.staging')]) mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(home, 'current', '.env'), 'REDIS_URL=redis://redis:6379\n');
      writeFileSync(
        path.join(bin, 'docker'),
        `#!/usr/bin/env bash
cmd="\${@: -1}"
cmd="\${cmd//find \\/tmp /find $STUB_TMP }"
cmd="\${cmd//\\/shared\\/storage\\//$STUB_STORAGE/}"
exec sh -c "$cmd"
`
      );
      chmodSync(path.join(bin, 'docker'), 0o755);

      const ageAt = (target: string, minutes: number): void => {
        const at = new Date(Date.now() - minutes * 60_000);
        utimesSync(target, at, at);
      };

      const liveTemplate = path.join(scratchTmp, 'libreoffice_probe_profile_1a2b3c4d_11111111-1111-4111-8111-111111111111');
      const liveTemplateUser = path.join(liveTemplate, 'user');
      const liveTemplateConfig = path.join(liveTemplateUser, 'registrymodifications.xcu');
      mkdirSync(liveTemplateUser, { recursive: true });
      writeFileSync(liveTemplateConfig, '<oor:items/>');
      ageAt(liveTemplateConfig, 180);
      ageAt(liveTemplateUser, 180);
      ageAt(liveTemplate, 1);

      const liveSlot = path.join(scratchTmp, 'libreoffice_profile_worker-1a2b3c4d_22222222-2222-4222-8222-222222222222');
      const liveSlotUser = path.join(liveSlot, 'user');
      const liveSlotConfig = path.join(liveSlotUser, 'registrymodifications.xcu');
      mkdirSync(liveSlotUser, { recursive: true });
      writeFileSync(liveSlotConfig, '<oor:items/>');
      ageAt(liveSlotConfig, 30);
      ageAt(liveSlotUser, 180);
      ageAt(liveSlot, 180);

      const deadProfile = path.join(scratchTmp, 'libreoffice_profile_worker-dead0000_33333333-3333-4333-8333-333333333333');
      const deadProfileUser = path.join(deadProfile, 'user');
      const deadProfileConfig = path.join(deadProfileUser, 'registrymodifications.xcu');
      mkdirSync(deadProfileUser, { recursive: true });
      writeFileSync(deadProfileConfig, '<oor:items/>');
      ageAt(deadProfileConfig, 180);
      ageAt(deadProfileUser, 180);
      ageAt(deadProfile, 180);

      const staleScratchDir = path.join(scratchTmp, 'easyconvert-ocr-stale');
      const staleScratchFile = path.join(staleScratchDir, 'page.png');
      mkdirSync(staleScratchDir, { recursive: true });
      writeFileSync(staleScratchFile, 'x');
      ageAt(staleScratchFile, 180);
      ageAt(staleScratchDir, 180);

      const result = run(['sweep'], {
        env: { PATH: `${bin}:${process.env.PATH ?? ''}`, EASYCONVERT_HOME: home, STUB_TMP: scratchTmp, STUB_STORAGE: storage },
      });

      expect(result.status, result.stderr).toBe(0);
      expect(existsSync(liveTemplateConfig)).toBe(true);
      expect(existsSync(liveSlotConfig)).toBe(true);
      expect(existsSync(deadProfile)).toBe(false);
      expect(existsSync(staleScratchDir)).toBe(false);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it('sweeps every active split and gpu worker scratch directory configured in COMPOSE_PROFILES', () => {
    const sandbox = mkdtempSync(path.join(tmpdir(), 'oci-sweep-profiles-'));
    try {
      const bin = path.join(sandbox, 'bin');
      const home = path.join(sandbox, 'home');
      const logFile = path.join(sandbox, 'calls.log');
      for (const dir of [bin, path.join(home, 'current')]) mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(home, 'current', '.env'), 'REDIS_URL=redis://redis:6379\nCOMPOSE_PROFILES=split,gpu\n');
      writeFileSync(path.join(bin, 'docker'), '#!/usr/bin/env bash\necho "docker $*" >> "$STUB_LOG"\nexit 0\n');
      chmodSync(path.join(bin, 'docker'), 0o755);

      const result = run(['sweep'], { env: { PATH: `${bin}:${process.env.PATH ?? ''}`, EASYCONVERT_HOME: home, STUB_LOG: logFile } });
      expect(result.status, result.stderr).toBe(0);

      const dockerCalls = readFileSync(logFile, 'utf-8').split('\n').filter(Boolean);
      const sweptServices = dockerCalls.map((line) => / run --rm --no-deps --entrypoint sh (\S+) -c /.exec(line)?.[1]);
      expect(sweptServices).toEqual(['worker', 'worker-light', 'worker-cpu', 'worker-memory', 'worker-gpu']);
      expect(dockerCalls[0]).toContain('/shared/storage/.staging');
      for (const line of dockerCalls.slice(1)) expect(line).not.toContain('/shared/storage/.staging');
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
});

/** A valid image ref: the tag of the build of one commit. */
const ref = (hexDigit: string): string => `sha-${hexDigit.repeat(40)}`;

describe('deploy.sh against stand-ins for the host', { timeout: 30_000 }, () => {
  const sandboxes: string[] = [];
  let sandbox: string;
  let home: string;
  let bin: string;
  let log: string;
  let envFile: string;

  const stub = (name: string, body: string): void => {
    const file = path.join(bin, name);
    writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(file, 0o755);
  };

  beforeEach(() => {
    sandbox = mkdtempSync(path.join(tmpdir(), 'oci-deploy-'));
    sandboxes.push(sandbox);
    home = path.join(sandbox, 'home');
    bin = path.join(sandbox, 'bin');
    log = path.join(sandbox, 'calls.log');
    envFile = path.join(sandbox, 'filtered.env');
    mkdirSync(bin);
    mkdirSync(home);
    writeFileSync(log, '');
    writeFileSync(envFile, `${ENV_BODY}\n`);
    stub(
      'docker',
      `echo "docker $*" >> "$STUB_LOG"
digest() { printf '%s' "$1" | (sha256sum 2>/dev/null || shasum -a 256) | cut -c1-64; }
case "$1" in
  login)
    token="$(cat)"
    if [ -n "\${STUB_DOCKER_CONFIG_LOG:-}" ]; then
      printf 'login config=%s token=%s\\n' "\${DOCKER_CONFIG:-}" "$token" >> "$STUB_DOCKER_CONFIG_LOG"
    fi
    [ -n "\${STUB_FAIL_LOGIN:-}" ] && exit 1
    [ -n "\${DOCKER_CONFIG:-}" ] && [ -d "$DOCKER_CONFIG" ] && printf '{"auths":{"ghcr.io":{}}}\\n' > "$DOCKER_CONFIG/config.json"
    exit 0 ;;
  logout)
    if [ -n "\${STUB_DOCKER_CONFIG_LOG:-}" ]; then
      printf 'logout config=%s\\n' "\${DOCKER_CONFIG:-}" >> "$STUB_DOCKER_CONFIG_LOG"
    fi
    exit 0 ;;
  pull)
    if [ -n "\${STUB_DOCKER_CONFIG_LOG:-}" ]; then
      printf 'pull config=%s ref=%s\\n' "\${DOCKER_CONFIG:-}" "\${@: -1}" >> "$STUB_DOCKER_CONFIG_LOG"
    fi
    if [ -n "\${STUB_HANG_PULL:-}" ]; then echo $$ > "$STUB_HANG_MARK"; exec sleep 20; fi
    [ -n "\${STUB_FAIL_PULL:-}" ] && exit 1
    ref="\${@: -1}"
    mkdir -p "$STUB_PULLED"
    echo "\${ref##*:}" > "$STUB_PULLED/$(digest "$ref")"
    exit 0 ;;
  inspect)
    target="\${@: -1}"
    case "$target" in *"$STUB_BAD_PROFILE"*) [ -n "$STUB_BAD_PROFILE" ] && { echo "\${STUB_BAD_PROFILE_NAME:-docker-default}"; exit 0; } ;; esac
    case "$target" in
      container-web-*) echo easyconvert-web ;;
      *) echo easyconvert ;;
    esac ;;
  image)
    case "$2" in
      inspect)
        ref="\${@: -1}"
        case "$*" in
          *smoke-probe*)
            [ -n "\${STUB_PROBE_INSPECT_FAIL:-}" ] && exit 1
            tag="$(cat "$STUB_PULLED/\${ref##*sha256:}")"
            for f in $STUB_NO_PROBE; do [ "$tag" = "$f" ] && { echo; exit 0; }; done
            [ -n "\${STUB_PROBE_EMPTY:-}" ] && { echo "="; exit 0; }
            echo "=\${STUB_PROBE_LABEL:-/api/health/conversion}" ;;
          *org.opencontainers.image.revision*)
            [ -n "\${STUB_WEB_BASE:-}" ] && { echo; exit 0; }
            case "$ref" in *@sha256:*) tag="$(cat "$STUB_PULLED/\${ref##*sha256:}")" ;; *) tag="\${ref##*:}" ;; esac
            case "$ref" in
              *easyconvert-web*) echo "\${STUB_WEB_REVISION-$tag}" ;;
              *) echo "\${STUB_WORKER_REVISION-$tag}" ;;
            esac ;;
          *Labels*)
            case "$ref" in *@sha256:*) tag="$(cat "$STUB_PULLED/\${ref##*sha256:}")" ;; *) tag="\${ref##*:}" ;; esac
            echo "\${STUB_WEB_BASE:-ghcr.io/aquilaxk/easyconvert-worker@sha256:$(digest "ghcr.io/aquilaxk/easyconvert-worker:$tag")}" ;;
          *) echo "\${ref%%:*}@sha256:$(digest "$ref")" ;;
        esac ;;
      ls) cat "$STUB_IMAGES" 2>/dev/null || true ;;
      rm) exit 0 ;;
    esac ;;
  compose)
    dir=""; prev=""
    for arg in "$@"; do [ "$prev" = "--project-directory" ] && dir="$arg"; prev="$arg"; done
    case " $* " in
      *" config --format json "*)
        if [ -n "\${STUB_FAIL_CONFIG_JSON:-}" ]; then echo "stub compose: \$STUB_FAIL_CONFIG_JSON" >&2; exit 1; fi
        origin="$(grep -E '^APP_ORIGIN=' "$dir/.env" | tail -n 1 | cut -d= -f2-)"
        [ -n "$origin" ] || origin="$(grep -E '^APP_URL=' "$dir/.env" | tail -n 1 | cut -d= -f2-)"
        origin="\${origin%\\"}"; origin="\${origin#\\"}"
        if [ -n "\${STUB_COMPACT_CONFIG:-}" ]; then
          printf '{"name":"easyconvert","services":{"web":{"environment":{"APP_ORIGIN":"%s","APP_URL":"x"}}}}\\n' "\${STUB_RESOLVED_ORIGIN-$origin}"
        else
          printf '{\\n  "services": {\\n    "web": {\\n      "environment": {\\n        "APP_ORIGIN": "%s"\\n      }\\n    }\\n  }\\n}\\n' "\${STUB_RESOLVED_ORIGIN-$origin}"
        fi ;;
      *" ps "*)
        service="\${@: -1}"; count=1
        [ "$service" = web ] && count="\${STUB_WEB_REPLICAS:-1}"
        [ "$service" = worker ] && count="\${STUB_WORKER_REPLICAS:-1}"
        i=0; while [ "$i" -lt "$count" ]; do echo "container-$service-$i-$(basename "$dir")"; i=$((i+1)); done ;;
      *" exec "*)
        for f in $STUB_FAIL_EXEC; do case "$dir" in *"$f"*) exit 1 ;; esac; done ;;
      *" stop "*)
        [ -z "\${STUB_FAIL_STOP:-}" ] || exit 1 ;;
      *" up "*)
        for f in $STUB_HANG_UP; do case "$dir" in *"$f"*) echo $$ > "$STUB_HANG_MARK"; exec sleep 20 ;; esac; done
        for f in $STUB_FAIL_UP; do case "$dir" in *"$f"*) exit 1 ;; esac; done ;;
    esac ;;
esac
exit 0`
    );
    stub(
      'curl',
      `echo "curl $*" >> "$STUB_LOG"
last_up="$(grep ' up ' "$STUB_LOG" | tail -n 1)"
case "$*" in
  *--resolve*)
    case "$*" in
      *api/health/conversion*) printf '%s' "\${STUB_PUBLIC_STATUS:-404}" ;;
      *api/queue/stats*) printf '%s' "\${STUB_PUBLIC_QUEUE_STATS_STATUS:-404}" ;;
      */metrics*) printf '%s' "\${STUB_PUBLIC_METRICS_STATUS:-404}" ;;
      *) printf '%s' "\${STUB_PUBLIC_HEALTH_STATUS:-200}" ;;
    esac
    exit 0 ;;
  *api/health/conversion*)
    out=""; prev=""
    for arg in "$@"; do [ "$prev" = "-o" ] && out="$arg"; prev="$arg"; done
    for f in $STUB_NO_PROBE; do case "$last_up" in *"$f"*) echo 'not-found-page' > "$out"; printf 404; exit 22 ;; esac; done
    case "$last_up" in *"$STUB_FAIL_SMOKE"*) [ -n "$STUB_FAIL_SMOKE" ] && { echo 'body-of-the-error-page' > "$out"; printf 500; exit 22; } ;; esac
    case "$last_up" in *"$STUB_HTML_SMOKE"*) [ -n "$STUB_HTML_SMOKE" ] && { echo '<html>' > "$out"; printf 200; exit 0; } ;; esac
    printf '\\211PNG\\r\\n\\032\\n' > "$out"
    printf 200
    exit 0 ;;
  *api/convert*)
    out=""; prev=""
    for arg in "$@"; do [ "$prev" = "-o" ] && out="$arg"; prev="$arg"; done
    case "$*" in
      *" -F options="*)
        case "$last_up" in *"$STUB_FAIL_ROUTE"*) [ -n "$STUB_FAIL_ROUTE" ] && { echo 'body-of-the-error-page' > "$out"; printf 429; exit 0; } ;; esac
        case "$last_up" in *"$STUB_WRONG_ROUTE_CODE"*) [ -n "$STUB_WRONG_ROUTE_CODE" ] && { echo '{"success":false,"code":"multipart_required","error":"x"}' > "$out"; printf 400; exit 0; } ;; esac
        echo '{"success":false,"code":"invalid_options","error":"Invalid JSON format for options."}' > "$out"
        printf 400
        exit 0 ;;
    esac
    case "$last_up" in *"$STUB_FAIL_SMOKE"*) [ -n "$STUB_FAIL_SMOKE" ] && { echo 'body-of-the-error-page' > "$out"; printf 500; exit 22; } ;; esac
    printf '\\211PNG\\r\\n\\032\\n' > "$out"
    printf 200
    exit 0 ;;
esac
case "$last_up" in *"$STUB_FAIL_HEALTH"*) [ -n "$STUB_FAIL_HEALTH" ] && exit 22 ;; esac
case "$*" in
  *8090/)
    out=""; prev=""
    for arg in "$@"; do [ "$prev" = "-o" ] && out="$arg"; prev="$arg"; done
    if [ -n "$STUB_PAGE_FAILURES" ]; then
      failed="$(cat "$STUB_PAGE_COUNT" 2>/dev/null || echo 0)"
      [ "$failed" -lt "$STUB_PAGE_FAILURES" ] && { echo $((failed + 1)) > "$STUB_PAGE_COUNT"; exit 7; }
    fi
    if [ -n "$STUB_NO_CANONICAL" ]; then echo '<html><head></head></html>' > "$out"; exit 0; fi
    printf '<html><head><link rel="canonical" href="https://%s/"/></head></html>' "\${STUB_CANONICAL_HOST:-convert.example.test}" > "$out" ;;
esac
exit 0`
    );
    stub('flock', '[ -z "$STUB_LOCK_BUSY" ]');
    stub('readlink', 'if [ "$1" = -f ] && [ ! -e "$2" ]; then printf "%s\\n" "$2"; exit 0; fi\nexec /usr/bin/readlink "$@"');
    stub('mountpoint', '[ -z "${STUB_MOUNT_EXPECT:-}" ] || [ "$2" = "$STUB_MOUNT_EXPECT" ] || exit 1\nexit "${STUB_MOUNT_STATUS:-0}"');
    stub('df', `case "$*" in *avail*) printf 'Avail\\n%s\\n' "\${STUB_AVAIL_GIB:-100}" ;; *) printf 'Use%%\\n %s%%\\n' "\${STUB_USED:-10}" ;; esac`);
    stub('logger', 'echo "logger $*" >> "$STUB_LOG"');
  });

  afterAll(() => {
    for (const dir of sandboxes) rmSync(dir, { recursive: true, force: true });
  });

  const hostEnv = (extra: Record<string, string> = {}): Record<string, string> => ({
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    EASYCONVERT_HOME: home,
    STUB_LOG: log,
    STUB_IMAGES: path.join(sandbox, 'images.txt'),
    STUB_PULLED: path.join(bin, '.pulled'),
    STUB_HANG_MARK: path.join(sandbox, 'hang.pid'),
    STUB_PAGE_COUNT: path.join(sandbox, 'page-failures'),
    APPARMOR_INSTALLED: path.join(ROOT, 'deploy', 'oci', 'apparmor-easyconvert'),
    WEB_APPARMOR_INSTALLED: path.join(ROOT, 'deploy', 'oci', 'apparmor-easyconvert-web'),
    HEALTH_ATTEMPTS: '2',
    HEALTH_INTERVAL: '0',
    SOURCE_DIR: ROOT,
    ENV_FILE: envFile,
    NGINX_SITE_FILE: path.join(ROOT, 'deploy', 'oci', 'nginx-easyconvert.conf'),
    ...extra,
  });
  const calls = (): string[] => readFileSync(log, 'utf-8').split('\n').filter(Boolean);
  const releases = (): string[] => (existsSync(path.join(home, 'releases')) ? readdirSync(path.join(home, 'releases')) : []);
  const currentRelease = (): string => path.basename(readlinkSync(path.join(home, 'current')));

  it('refuses to run when the scratch directory is not a mount point', () => {
    const result = run(['deploy', 'main'], { env: hostEnv({ STUB_MOUNT_STATUS: '1' }) });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('is not a mount point');
    expect(calls().filter((call) => call.startsWith('docker pull'))).toEqual([]);
  });

  it('refuses to pull when the data volume has less free space than the minimum', () => {
    const result = run(['deploy', 'main'], { env: hostEnv({ STUB_AVAIL_GIB: '14' }) });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('only 14 GiB free');
    expect(calls().filter((call) => call.startsWith('docker pull'))).toEqual([]);
  });

  it('warns through the system log when the scratch file system is nearly full', () => {
    const result = run(['guard', envFile], { env: hostEnv({ STUB_USED: '91' }) });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('scratch is 91% full');
    expect(calls().some((call) => call.startsWith('logger -t easyconvert'))).toBe(true);
  });

  it('pins both images by digest, writes a private env file with the derived budget, starts the stack and records the release', () => {
    const result = run(['deploy', ref('0')], { env: hostEnv() });
    expect(result.status, result.stderr).toBe(0);
    const release = path.join(home, 'releases', currentRelease());
    const images = readFileSync(path.join(release, 'images.env'), 'utf-8');
    expect(images).toMatch(/^EASYCONVERT_WORKER_IMAGE=ghcr\.io\/aquilaxk\/easyconvert-worker@sha256:[0-9a-f]{64}$/m);
    expect(images).toMatch(/^EASYCONVERT_WEB_IMAGE=ghcr\.io\/aquilaxk\/easyconvert-web@sha256:[0-9a-f]{64}$/m);
    const env = readFileSync(path.join(release, '.env'), 'utf-8');
    expect(env).toContain('REDIS_PASSWORD=redis-password-value');
    expect(env).toContain('EASYCONVERT_WORKER_CONCURRENCY=4');
    expect(env).toContain('EASYCONVERT_WORKER_IMAGE=');
    expect(statSync(path.join(release, '.env')).mode & 0o777).toBe(0o600);
    expect(existsSync(path.join(release, 'docker-compose.prod.yml'))).toBe(true);
    expect(existsSync(path.join(release, 'docker', 'seccomp-worker.json'))).toBe(true);
    expect(existsSync(path.join(release, 'deploy', 'oci', 'prometheus.yml'))).toBe(true);
    expect(existsSync(path.join(release, 'deploy', 'oci', 'prometheus-alerts.yml'))).toBe(true);
    expect(existsSync(path.join(release, 'deploy', 'oci', 'alertmanager.yml'))).toBe(true);
    expect(existsSync(path.join(release, 'deploy', 'oci', 'nginx-easyconvert.conf'))).toBe(true);
    expect(calls().some((call) => / up -d --wait .*--remove-orphans/.test(call))).toBe(true);
    expect(calls().some((call) => call.includes('--profile redis'))).toBe(true);
    expect(calls().some((call) => call.includes('--profile monitoring'))).toBe(false);
    expect(calls().some((call) => call.startsWith('curl') && call.includes('http://127.0.0.1:8090/api/health'))).toBe(true);
    expect(result.stderr).not.toContain('redis-password-value');
  });

  it('enables the monitoring profile automatically when ALERTMANAGER_WEBHOOK_URL is set without logging the webhook URL', () => {
    writeFileSync(envFile, `${ENV_BODY}\nALERTMANAGER_WEBHOOK_URL=https://hooks.example.test/services/secret-token-123\n`);
    const result = run(['deploy', ref('9')], { env: hostEnv() });
    expect(result.status, result.stderr).toBe(0);
    expect(calls().some((call) => call.includes('--profile monitoring') && / up -d --wait/.test(call))).toBe(true);
    expect(result.stderr).not.toContain('secret-token-123');
  });

  it('trims leading and trailing whitespace in COMPOSE_PROFILES and binds metrics to backend when monitoring is enabled via COMPOSE_PROFILES', () => {
    writeFileSync(envFile, `${ENV_BODY}\nCOMPOSE_PROFILES=split , monitoring \n`);
    const result = run(['deploy', ref('f')], { env: hostEnv() });
    expect(result.status, result.stderr).toBe(0);
    expect(
      calls().some(
        (call) => call.includes('--profile split') && call.includes('--profile monitoring') && / up -d --wait/.test(call)
      )
    ).toBe(true);
    const releaseEnv = readFileSync(path.join(home, 'releases', currentRelease(), '.env'), 'utf-8');
    expect(releaseEnv.split('\n').filter((line) => line.startsWith('EASYCONVERT_METRICS_HOST='))).toEqual([
      'EASYCONVERT_METRICS_HOST=backend',
    ]);
  });

  describe('the settings that shape the host', () => {
    const PINNED_SCRATCH = '/pinned-data/easyconvert/scratch';
    const ATTACK = [
      'EASYCONVERT_SCRATCH_DIR=/var/lib/other-service',
      'EASYCONVERT_EGRESS_SUBNET=10.0.0.0/8',
      'EASYCONVERT_EGRESS_GATEWAY=10.0.0.1',
      'EASYCONVERT_METRICS_HOST=0.0.0.0',
      'EASYCONVERT_TRUSTED_PROXIES=0.0.0.0/0,::/0',
      'EASYCONVERT_WEB_PORT=80',
    ];
    const releaseEnv = (): string => readFileSync(path.join(home, 'releases', currentRelease(), '.env'), 'utf-8');

    it('mounts the scratch directory of the host and ignores the one in the env file, though the deploy goes through', () => {
      writeFileSync(envFile, `${ATTACK.join('\n')}\nAPP_URL=https://convert.example.test\nREDIS_PASSWORD=redis-password-value\n`);
      const result = run(['deploy', ref('c')], { env: hostEnv({ DATA_ROOT: '/pinned-data', STUB_MOUNT_EXPECT: PINNED_SCRATCH }) });
      expect(result.status, result.stderr).toBe(0);
      const env = releaseEnv().split('\n');
      expect(env.filter((line) => line.startsWith('EASYCONVERT_SCRATCH_DIR='))).toEqual([`EASYCONVERT_SCRATCH_DIR=${PINNED_SCRATCH}`]);
      expect(env.filter((line) => /^EASYCONVERT_(EGRESS|METRICS|TRUSTED_PROXIES|WEB_PORT)/.test(line))).toEqual([]);
      for (const leaked of ['other-service', '0.0.0.0/0', '::/0', 'EASYCONVERT_TRUSTED_PROXIES', 'EASYCONVERT_WEB_PORT']) {
        expect(releaseEnv()).not.toContain(leaked);
        expect(result.stderr).not.toContain(leaked);
      }
      expect(result.stderr).not.toContain('=80');
    });

    it('writes the scratch directory of the host when the env file names none', () => {
      writeFileSync(envFile, 'APP_URL=https://convert.example.test\nREDIS_PASSWORD=redis-password-value\n');
      const result = run(['deploy', ref('d')], { env: hostEnv({ DATA_ROOT: '/pinned-data', STUB_MOUNT_EXPECT: PINNED_SCRATCH }) });
      expect(result.status, result.stderr).toBe(0);
      expect(releaseEnv().split('\n')).toContain(`EASYCONVERT_SCRATCH_DIR=${PINNED_SCRATCH}`);
    });

    it('binds the metrics to the backend network when the monitoring profile is on, whatever the env file says, and leaves the default otherwise', () => {
      writeFileSync(envFile, `${ENV_BODY}\n${ATTACK.join('\n')}\nALERTMANAGER_WEBHOOK_URL=https://hooks.example.test/x\n`);
      expect(run(['deploy', ref('e')], { env: hostEnv() }).status).toBe(0);
      expect(releaseEnv().split('\n').filter((line) => line.startsWith('EASYCONVERT_METRICS_HOST='))).toEqual(['EASYCONVERT_METRICS_HOST=backend']);
    });
  });

  it('carries CAPTURE_WEBSITE_ENABLED=false from filter-env through deploy into current/.env while leaving unset omitted', () => {
    const unsetFiltered = run(['filter-env'], { input: `${ENV_BODY}\n` });
    expect(unsetFiltered.status, unsetFiltered.stderr).toBe(0);
    writeFileSync(envFile, unsetFiltered.stdout);
    expect(run(['deploy', ref('7')], { env: hostEnv() }).status).toBe(0);
    const unsetReleaseEnv = readFileSync(path.join(home, 'releases', currentRelease(), '.env'), 'utf-8');
    expect(unsetReleaseEnv).not.toContain('CAPTURE_WEBSITE_ENABLED=');

    const filtered = run(['filter-env'], { input: `${ENV_BODY}\nCAPTURE_WEBSITE_ENABLED=false\n` });
    expect(filtered.status, filtered.stderr).toBe(0);
    writeFileSync(envFile, filtered.stdout);
    const result = run(['deploy', ref('8')], { env: hostEnv() });
    expect(result.status, result.stderr).toBe(0);
    const releaseEnv = readFileSync(path.join(home, 'releases', currentRelease(), '.env'), 'utf-8');
    expect(releaseEnv.split('\n')).toContain('CAPTURE_WEBSITE_ENABLED=false');
  });

  it('lets a setting in the env file win over the value derived from the budget, and uses an external Redis without starting this one', () => {
    writeFileSync(envFile, `${ENV_BODY}\nEASYCONVERT_WORKER_CONCURRENCY=2\nREDIS_URL=rediss://:x@redis.example.test:6380\n`);
    const result = run(['deploy', 'main'], { env: hostEnv() });
    expect(result.status, result.stderr).toBe(0);
    const env = readFileSync(path.join(home, 'releases', currentRelease(), '.env'), 'utf-8');
    expect(env.match(/^EASYCONVERT_WORKER_CONCURRENCY=.*$/gm)).toEqual(['EASYCONVERT_WORKER_CONCURRENCY=2']);
    expect(calls().some((call) => call.includes('--profile redis'))).toBe(false);
  });

  it('rolls back to the previous release when the new one does not start, and removes the failed release', () => {
    expect(run(['deploy', ref('a')], { env: hostEnv() }).status).toBe(0);
    const good = currentRelease();
    const result = run(['deploy', ref('b')], { env: hostEnv({ STUB_FAIL_UP: ref('b') }) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('rolling back');
    expect(currentRelease()).toBe(good);
    expect(releases()).toEqual([good]);
    const ups = calls().filter((call) => / up -d /.test(call));
    expect(ups.at(-1)).toContain(good);
  });

  describe('the scratch sweep', () => {
    // The sweep runs in a one-off worker container that shares /tmp with the running worker. That worker keeps files it made when it
    // started (the profile template of the office pool) untouched for days, so the sweep, which removes what is older than two hours,
    // would take them from a worker that still serves jobs.
    const sweepCall = (list: string[]): number => list.findIndex((call) => / run --rm .*find \/tmp /.test(call));
    const upCall = (list: string[]): number => list.findIndex((call) => / up -d /.test(call));

    it('runs only after the worker of the release it replaces has stopped, and before the new release starts', () => {
      expect(run(['deploy', ref('a')], { env: hostEnv() }).status).toBe(0);
      const previous = currentRelease();
      const already = calls().length;
      expect(run(['deploy', ref('b')], { env: hostEnv() }).status).toBe(0);
      const second = calls().slice(already);
      const stop = second.findIndex((call) => / stop worker/.test(call) && call.includes(previous));
      expect(stop).toBeGreaterThanOrEqual(0);
      expect(stop).toBeLessThan(sweepCall(second));
      expect(sweepCall(second)).toBeLessThan(upCall(second));
    });

    it('has no worker to stop on a first deploy and still runs before the stack starts', () => {
      expect(run(['deploy', ref('a')], { env: hostEnv() }).status).toBe(0);
      expect(calls().some((call) => / stop worker/.test(call))).toBe(false);
      expect(sweepCall(calls())).toBeGreaterThanOrEqual(0);
      expect(sweepCall(calls())).toBeLessThan(upCall(calls()));
    });

    it('is skipped, and the deploy goes on, when the previous worker does not stop', () => {
      expect(run(['deploy', ref('a')], { env: hostEnv() }).status).toBe(0);
      const already = calls().length;
      const result = run(['deploy', ref('b')], { env: hostEnv({ STUB_FAIL_STOP: '1' }) });
      expect(result.status, result.stderr).toBe(0);
      expect(sweepCall(calls().slice(already))).toBe(-1);
      expect(result.stderr).toContain('scratch sweep skipped');
    });
  });

  it('rolls back when the stack starts but the health check never passes', () => {
    expect(run(['deploy', ref('a')], { env: hostEnv() }).status).toBe(0);
    const good = currentRelease();
    const result = run(['deploy', ref('c')], { env: hostEnv({ STUB_FAIL_HEALTH: ref('c') }) });
    expect(result.status).toBe(1);
    expect(currentRelease()).toBe(good);
    expect(calls().filter((call) => / up -d /.test(call)).at(-1)).toContain(good);
  });

  it.each(['latest', 'sha-0123456789abcdef', `${ref('a')}0`, 'main; rm -rf /', '../main', ''])('refuses the image ref %j before it touches the host', (bad) => {
    const result = run(['deploy', bad], { env: hostEnv() });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('must be main or sha-<40 hex characters>');
    expect(calls()).toEqual([]);
  });

  it('fails before it pulls anything when the env secret names no Redis password and no other Redis', () => {
    writeFileSync(envFile, `${ENV_BODY.replace('REDIS_PASSWORD=redis-password-value', '')}\n`);
    const result = run(['deploy', 'main'], { env: hostEnv() });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('neither REDIS_PASSWORD');
    expect(calls().filter((call) => call.startsWith('docker pull'))).toEqual([]);
  });

  it('fails before it pulls anything when the budget in the env secret cannot be used', () => {
    writeFileSync(envFile, `${ENV_BODY}\nEASYCONVERT_BUDGET_CPUS=1\n`);
    const result = run(['deploy', 'main'], { env: hostEnv() });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('budget');
    expect(calls().filter((call) => call.startsWith('docker pull'))).toEqual([]);
  });

  it('refuses the unverified-account purge before pulling when mail settings are missing, naming variables only', () => {
    writeFileSync(
      envFile,
      `${ENV_BODY}\nUNVERIFIED_ACCOUNT_PURGE_ENABLED=TRUE\nSMTP_HOST=smtp.example.test\nSMTP_USER=mailer@example.test\n`
    );
    const result = run(['deploy', 'main'], { env: hostEnv() });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('UNVERIFIED_ACCOUNT_PURGE_ENABLED=true requires mail settings (missing: SMTP_PASSWORD)');
    expect(result.stderr).not.toContain('smtp.example.test');
    expect(result.stderr).not.toContain('mailer@example.test');
    expect(calls().filter((call) => call.startsWith('docker pull'))).toEqual([]);
  });

  it('requires a public origin when the unverified-account purge is enabled', () => {
    writeFileSync(
      envFile,
      `${ENV_BODY.replace('APP_URL=https://convert.example.test', 'JWT_SECRET=secret-value')}\nUNVERIFIED_ACCOUNT_PURGE_ENABLED=true\nSMTP_HOST=smtp.example.test\nSMTP_USER=mailer@example.test\nSMTP_PASSWORD=mail-password-value\n`
    );
    const result = run(['deploy', 'main'], { env: hostEnv() });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('APP_ORIGIN or APP_URL');
    expect(result.stderr).not.toContain('mail-password-value');
    expect(calls().filter((call) => call.startsWith('docker pull'))).toEqual([]);
  });

  it('deploys the purge settings when mail is configured and logs dry run or live without values', () => {
    const purgeEnv = (dryRun: string): string => {
      writeFileSync(
        envFile,
        `${ENV_BODY}\nUNVERIFIED_ACCOUNT_PURGE_ENABLED=true\nUNVERIFIED_ACCOUNT_PURGE_DRY_RUN=${dryRun}\nSMTP_HOST=smtp.example.test\nSMTP_USER=mailer@example.test\nSMTP_PASSWORD=mail-password-value\n`
      );
      return readFileSync(envFile, 'utf-8');
    };
    expect(purgeEnv('true')).toContain('UNVERIFIED_ACCOUNT_PURGE_ENABLED=true');
    const dryRun = run(['deploy', ref('1')], { env: hostEnv() });
    expect(dryRun.status, dryRun.stderr).toBe(0);
    expect(dryRun.stderr).toContain('unverified account purge: on (dry run)');
    expect(dryRun.stderr).not.toContain('mail-password-value');
    const dryReleaseEnv = readFileSync(path.join(home, 'releases', currentRelease(), '.env'), 'utf-8');
    expect(dryReleaseEnv.split('\n')).toEqual(expect.arrayContaining(['UNVERIFIED_ACCOUNT_PURGE_ENABLED=true', 'UNVERIFIED_ACCOUNT_PURGE_DRY_RUN=true']));

    purgeEnv('false');
    const live = run(['deploy', ref('2')], { env: hostEnv() });
    expect(live.status, live.stderr).toBe(0);
    expect(live.stderr).toContain('unverified account purge: on (live)');
    expect(live.stderr).not.toContain('mail-password-value');
    const liveReleaseEnv = readFileSync(path.join(home, 'releases', currentRelease(), '.env'), 'utf-8');
    expect(liveReleaseEnv.split('\n')).toEqual(expect.arrayContaining(['UNVERIFIED_ACCOUNT_PURGE_ENABLED=true', 'UNVERIFIED_ACCOUNT_PURGE_DRY_RUN=false']));
  });

  it('refuses a web image built on another worker image than the one it pins, before anything starts', () => {
    const result = run(['deploy', 'main'], { env: hostEnv({ STUB_WEB_BASE: `ghcr.io/aquilaxk/easyconvert-worker@sha256:${'f'.repeat(64)}` }) });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('was built on');
    expect(calls().filter((call) => / up /.test(call))).toEqual([]);
    expect(releases()).toEqual([]);
  });

  const curlCalls = (url: string): string[] => calls().filter((call) => call.startsWith('curl') && call.includes(url));
  /** The upload of the PPM to /api/convert that a release built before the probe is smoked with, which is charged. */
  const convertSmokes = (): string[] => curlCalls('http://127.0.0.1:8090/api/convert').filter((call) => !call.includes(' -F options='));
  /** The upload with options that are not JSON, which the route refuses after it has read the upload and which is not charged. */
  const routeChecks = (): string[] => curlCalls('http://127.0.0.1:8090/api/convert').filter((call) => call.includes(' -F options='));
  const expectConvertSmoke = (smoke: string | undefined): void => {
    expect(smoke).toMatch(/ -F file=@\S+\/smoke\.ppm;filename=smoke\.ppm -F targetFormat=png /);
  };

  it('runs the smoke through the probe of the web service, which takes no file and charges no allowance, then checks the convert route, before it moves the links', () => {
    expect(run(['deploy', ref('a')], { env: hostEnv() }).status).toBe(0);
    const smoke = curlCalls('http://127.0.0.1:8090/api/health/conversion');
    expect(smoke).toHaveLength(1);
    expect(smoke[0]).not.toMatch(/ -F | --form /);
    expect(convertSmokes()).toEqual([]);
    expect(routeChecks()).toHaveLength(1);
    expect(routeChecks()[0]).toMatch(/ -F file=@\S+\/smoke\.ppm;filename=smoke\.ppm -F targetFormat=png -F options=not-json http:\/\/127\.0\.0\.1:8090\/api\/convert$/);
    expect(calls().indexOf(smoke[0])).toBeLessThan(calls().indexOf(routeChecks()[0]));
  });

  it.each([
    ['answers with another status', { STUB_FAIL_ROUTE: ref('d') }, 'HTTP status 429'],
    ['answers 400 with another refusal', { STUB_WRONG_ROUTE_CODE: ref('d') }, 'HTTP status 400, not the refusal invalid_options'],
  ])('rolls back a release whose convert route %s, and logs the status only', (_, knob, message) => {
    expect(run(['deploy', ref('a')], { env: hostEnv() }).status).toBe(0);
    const good = currentRelease();
    const result = run(['deploy', ref('d')], { env: hostEnv(knob) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('the check of the convert route');
    expect(result.stderr).toContain(message);
    expect(result.stderr).not.toContain('body-of-the-error-page');
    expect(currentRelease()).toBe(good);
    expect(releases()).toEqual([good]);
  });

  it('deploys a ref whose web image declares no smoke probe with the conversion through /api/convert that it was built for', () => {
    const result = run(['deploy', ref('a')], { env: hostEnv({ STUB_NO_PROBE: ref('a') }) });
    expect(result.status, result.stderr).toBe(0);
    expect(convertSmokes()).toHaveLength(1);
    expectConvertSmoke(convertSmokes()[0]);
    expect(routeChecks()).toEqual([]);
    expect(calls().filter((call) => call.startsWith('curl') && call.includes('8090/api/health/conversion'))).toEqual([]);
  });

  it('rolls back to a release whose web image declares no smoke probe, smoking it through /api/convert', () => {
    expect(run(['deploy', ref('a')], { env: hostEnv() }).status).toBe(0);
    const good = currentRelease();
    writeFileSync(log, '');
    const result = run(['deploy', ref('b')], { env: hostEnv({ STUB_NO_PROBE: ref('a'), STUB_FAIL_SMOKE: ref('b') }) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`rolled back to ${good}`);
    expect(result.stderr).not.toContain('also failed');
    expect(currentRelease()).toBe(good);
    expect(convertSmokes()).toHaveLength(1);
    expectConvertSmoke(convertSmokes()[0]);
  });

  it('rolls back by hand to a release whose web image declares no smoke probe, smoking it through /api/convert', () => {
    expect(run(['deploy', ref('1')], { env: hostEnv() }).status).toBe(0);
    const first = currentRelease();
    expect(run(['deploy', ref('2')], { env: hostEnv() }).status).toBe(0);
    const second = currentRelease();
    writeFileSync(log, '');
    const result = run(['rollback'], { env: hostEnv({ STUB_NO_PROBE: ref('1') }) });
    expect(result.status, result.stderr).toBe(0);
    expect(currentRelease()).toBe(first);
    expect(path.basename(readlinkSync(path.join(home, 'previous')))).toBe(second);
    expect(convertSmokes()).toHaveLength(1);
    expectConvertSmoke(convertSmokes()[0]);
  });

  it('reconciles a current release whose web image declares no smoke probe without smoking it, so the hourly reconcile spends no allowance', () => {
    expect(run(['deploy', ref('a')], { env: hostEnv() }).status).toBe(0);
    writeFileSync(log, '');
    const result = run(['reconcile'], { env: hostEnv({ STUB_NO_PROBE: ref('a') }) });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain('reconcile does not smoke it');
    expect(convertSmokes()).toEqual([]);
    expect(routeChecks()).toEqual([]);
    expect(curlCalls('8090/api/health/conversion')).toEqual([]);
    expect(calls().some((call) => / exec -T worker unshare -r -n -- true$/.test(call))).toBe(true);
  });

  it('reconciles a current release that declares the probe with the probe and the check of the convert route, which charge nothing', () => {
    expect(run(['deploy', ref('a')], { env: hostEnv() }).status).toBe(0);
    writeFileSync(log, '');
    expect(run(['reconcile'], { env: hostEnv() }).status).toBe(0);
    expect(curlCalls('8090/api/health/conversion')).toHaveLength(1);
    expect(routeChecks()).toHaveLength(1);
    expect(convertSmokes()).toEqual([]);
  });

  it.each([
    ['names a smoke probe this deploy.sh does not know', { STUB_PROBE_LABEL: '/api/health/other' }],
    ['is empty, which is not the same as absent', { STUB_PROBE_EMPTY: '1' }],
    ['cannot be read', { STUB_PROBE_INSPECT_FAIL: '1' }],
  ])('refuses a release whose smoke probe %s, before it replaces anything, and smokes it no other way', (_, knob) => {
    const result = run(['deploy', ref('a')], { env: hostEnv(knob) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('smoke probe');
    expect(calls().filter((call) => / up /.test(call))).toEqual([]);
    expect(calls().filter((call) => call.startsWith('curl') && /8090\/api\/(convert|health\/)/.test(call))).toEqual([]);
    expect(releases()).toEqual([]);
  });

  it('leaves the running stack alone when a new release declares a smoke probe this deploy.sh does not know', () => {
    expect(run(['deploy', ref('a')], { env: hostEnv() }).status).toBe(0);
    const good = currentRelease();
    writeFileSync(log, '');
    const result = run(['deploy', ref('b')], { env: hostEnv({ STUB_PROBE_LABEL: '/api/health/other' }) });
    expect(result.status).toBe(1);
    expect(calls().filter((call) => / up /.test(call))).toEqual([]);
    expect(currentRelease()).toBe(good);
  });

  it.each([
    ['a smoke probe label', { STUB_PROBE_LABEL: 'x\ny\u001b[31m' }, "names the smoke probe $'x\\ny\\E[31m'"],
    ['the recorded base image', { STUB_WEB_BASE: 'x\ny' }, "was built on $'x\\ny'"],
  ])('writes %s to the job log shell-quoted, so that it cannot add a line to it', (_, knob, logged) => {
    const result = run(['deploy', ref('a')], { env: hostEnv(knob) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(logged);
    expect(result.stderr.split('\n').filter((line) => line === 'y' || line.startsWith('y\u001b'))).toEqual([]);
  });

  it('asks the public site, through the nginx of this host, for the readiness path and then for every internal blocked probe, and moves the links only on 200 and 404s', () => {
    expect(run(['deploy', ref('a')], { env: hostEnv() }).status).toBe(0);
    const publicChecks = calls().filter((call) => call.startsWith('curl') && call.includes('--resolve'));
    expect(publicChecks).toHaveLength(4);
    for (const check of publicChecks) expect(check).toContain('--resolve convert.example.test:443:127.0.0.1 ');
    expect(publicChecks[0]).toMatch(/ https:\/\/convert\.example\.test\/api\/health$/);
    expect(publicChecks[1]).toMatch(/ https:\/\/convert\.example\.test\/api\/health\/conversion$/);
    expect(publicChecks[2]).toMatch(/ https:\/\/convert\.example\.test\/api\/queue\/stats$/);
    expect(publicChecks[3]).toMatch(/ https:\/\/convert\.example\.test\/metrics$/);
  });

  it.each([
    ['forwards /api/queue/stats', { STUB_PUBLIC_QUEUE_STATS_STATUS: '200' }, 'forwarded /api/queue/stats (HTTP status 200): install'],
    ['answers /api/queue/stats with 403', { STUB_PUBLIC_QUEUE_STATS_STATUS: '403' }, 'answered /api/queue/stats with HTTP status 403, not the 404 of the block'],
    ['forwards /metrics', { STUB_PUBLIC_METRICS_STATUS: '200' }, 'forwarded /metrics (HTTP status 200): install'],
    ['answers /metrics with 502', { STUB_PUBLIC_METRICS_STATUS: '502' }, 'answered /metrics with HTTP status 502, not the 404 of the block'],
  ])('rolls back a release when the public site %s', (_, envOverrides, message) => {
    expect(run(['deploy', ref('a')], { env: hostEnv() }).status).toBe(0);
    const good = currentRelease();
    const result = run(['deploy', ref('b')], { env: hostEnv(envOverrides) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(result.stderr).toContain('rolling back');
    expect(currentRelease()).toBe(good);
    expect(releases()).toEqual([good]);
  });

  it.each([
    ['forwards the smoke probe', '200', 'forwarded the smoke probe (HTTP status 200): install'],
    ['does not answer', '000', 'answered the smoke probe with HTTP status 000, not the 404 of the block'],
    ['answers with another refusal', '403', 'answered the smoke probe with HTTP status 403, not the 404 of the block'],
  ])('rolls back a release when the public site %s', (_, status, message) => {
    expect(run(['deploy', ref('a')], { env: hostEnv() }).status).toBe(0);
    const good = currentRelease();
    const result = run(['deploy', ref('b')], { env: hostEnv({ STUB_PUBLIC_STATUS: status }) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(result.stderr).toContain('rolling back');
    expect(currentRelease()).toBe(good);
    expect(releases()).toEqual([good]);
  });

  it.each(['404', '000', '502'])('does not take the 404 of the block for proof when the readiness path answers %s through the same resolve', (status) => {
    expect(run(['deploy', ref('a')], { env: hostEnv() }).status).toBe(0);
    const good = currentRelease();
    writeFileSync(log, '');
    const result = run(['deploy', ref('b')], { env: hostEnv({ STUB_PUBLIC_HEALTH_STATUS: status }) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`answered /api/health with HTTP status ${status}, not 200`);
    expect(result.stderr).not.toContain('install deploy/oci/nginx-easyconvert.conf again');
    expect(calls().filter((call) => call.includes('--resolve') && call.endsWith('/api/health/conversion'))).toEqual([]);
    expect(currentRelease()).toBe(good);
  });

  it('checks that the pages name the host of APP_URL as canonical before it moves the links', () => {
    expect(run(['deploy', ref('a')], { env: hostEnv() }).status).toBe(0);
    expect(calls().filter((call) => call.startsWith('curl') && call.endsWith('http://127.0.0.1:8090/'))).toHaveLength(1);
  });

  it('rolls back a release whose pages name another canonical host than its origin, and logs the two hosts only', () => {
    expect(run(['deploy', ref('a')], { env: hostEnv() }).status).toBe(0);
    const good = currentRelease();
    const result = run(['deploy', ref('e')], { env: hostEnv({ STUB_CANONICAL_HOST: 'Other.Example.Test:443' }) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("the pages name the canonical host 'other.example.test', but the release runs with the origin 'convert.example.test'");
    expect(result.stderr).not.toContain('redis-password-value');
    expect(result.stderr).not.toContain('<link');
    expect(currentRelease()).toBe(good);
  });

  it('asks the home page again while it does not answer, as the health check does', () => {
    expect(run(['deploy', ref('a')], { env: hostEnv({ STUB_PAGE_FAILURES: '1' }) }).status).toBe(0);
    expect(calls().filter((call) => call.startsWith('curl') && call.endsWith('http://127.0.0.1:8090/'))).toHaveLength(2);
  });

  it.each([
    ['the home page never answers', { STUB_PAGE_FAILURES: '99' }, 'the home page (http://127.0.0.1:8090/) did not answer'],
    ['the pages name no canonical host', { STUB_NO_CANONICAL: '1' }, "the canonical host 'none'"],
    ['Compose resolves no origin', { STUB_RESOLVED_ORIGIN: '' }, "runs with the origin 'none'"],
  ])('refuses a first release when %s', (_, extra, message) => {
    const result = run(['deploy', ref('a')], { env: hostEnv(extra) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(existsSync(path.join(home, 'current'))).toBe(false);
  });

  it('stops with the Compose error before the release starts when Compose cannot resolve the web service', () => {
    const result = run(['deploy', ref('a')], { env: hostEnv({ STUB_FAIL_CONFIG_JSON: 'service "web" refers to undefined network' }) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('stub compose: service "web" refers to undefined network');
    expect(result.stderr).toContain('ERROR: Compose could not resolve the origin of the web service');
    expect(calls().filter((call) => / up /.test(call))).toEqual([]);
    expect(existsSync(path.join(home, 'current'))).toBe(false);
  });

  it.each([
    ['indented', {}],
    ['compact', { STUB_COMPACT_CONFIG: '1' }],
  ])('reads the origin from %s Compose output', (_, extra) => {
    expect(run(['deploy', ref('a')], { env: hostEnv(extra) }).status).toBe(0);
    expect(calls().filter((call) => call.startsWith('curl') && call.endsWith('http://127.0.0.1:8090/'))).toHaveLength(1);
  });

  it('expects the origin Compose resolves, with the quotes of the env file taken off and an empty APP_ORIGIN unset', () => {
    const quoted = path.join(sandbox, 'quoted.env');
    writeFileSync(quoted, `${ENV_BODY.replace('APP_URL=https://convert.example.test', 'APP_URL="https://convert.example.test"')}\nAPP_ORIGIN=\n`);
    expect(run(['deploy', ref('a')], { env: hostEnv({ ENV_FILE: quoted }) }).status).toBe(0);
  });

  it.each([
    ['answers with an error', 'STUB_FAIL_SMOKE'],
    ['answers with something that is not a PNG', 'STUB_HTML_SMOKE'],
  ])('rolls back when the smoke conversion %s, and shows the logs of web and worker only', (_, knob) => {
    expect(run(['deploy', ref('a')], { env: hostEnv() }).status).toBe(0);
    const good = currentRelease();
    const result = run(['deploy', ref('d')], { env: hostEnv({ [knob]: ref('d') }) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('smoke conversion');
    expect(currentRelease()).toBe(good);
    expect(releases()).toEqual([good]);
    expect(convertSmokes()).toEqual([]);
    expect(calls().filter((call) => / logs /.test(call)).map((call) => call.split(' logs ')[1])).toEqual(['--no-color --tail 80 web worker']);
  });

  /**
   * Starts deploy.sh and signals it once `ready` is true, as the runner does for a cancelled job. A stub command that is
   * still running when the signal arrives sleeps for 20 seconds, so a script that waits for it to end cannot finish in time.
   */
  async function cancelWhile(args: string[], env: Record<string, string>, ready: () => boolean) {
    const proc = spawn('bash', [SCRIPT, ...args], { env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env } as unknown as NodeJS.ProcessEnv, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    const exited = new Promise<number | null>((resolve) => proc.on('exit', (code) => resolve(code)));
    const hangPid = (): number | undefined => (existsSync(env.STUB_HANG_MARK) ? Number(readFileSync(env.STUB_HANG_MARK, 'utf-8')) : undefined);
    try {
      const deadline = Date.now() + 10_000;
      while (!ready() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
      expect(ready(), 'the stub command never started').toBe(true);
      const signalled = Date.now();
      proc.kill('SIGTERM');
      const code = await Promise.race([exited, new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 8_000))]);
      return { code, seconds: (Date.now() - signalled) / 1000, stderr, hangPid: hangPid() };
    } finally {
      const pid = hangPid();
      if (pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* already ended */ } }
      proc.kill('SIGKILL');
    }
  }
  const alive = isProcessRunning;
  /** How long a killed stand-in command may take to be reaped before the test calls it a hang. */
  const REAP_HANG_GUARD_MS = 10_000;
  /** Whether `pid` stops running within REAP_HANG_GUARD_MS. */
  async function goneWithin(pid: number): Promise<boolean> {
    const deadline = Date.now() + REAP_HANG_GUARD_MS;
    while (alive(pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    return !alive(pid);
  }

  it('ends the command that is running and starts the current release again at once when the job is cancelled while the new one starts', async () => {
    expect(run(['deploy', ref('a')], { env: hostEnv() }).status).toBe(0);
    const good = currentRelease();
    const env = hostEnv({ STUB_HANG_UP: ref('e') });
    const result = await cancelWhile(['deploy', ref('e')], env, () => existsSync(env.STUB_HANG_MARK));
    expect(result.code).toBe(130);
    expect(result.seconds).toBeLessThan(5);
    expect(result.stderr).toContain('cancelled');
    expect(alive(result.hangPid ?? 0)).toBe(false);
    expect(currentRelease()).toBe(good);
    expect(releases()).toEqual([good]);
    expect(calls().filter((call) => / up /.test(call)).at(-1)).toContain(good);
  });

  it('ends a pending health check at once on cancel, and does not wait for its interval', async () => {
    expect(run(['deploy', ref('a')], { env: hostEnv() }).status).toBe(0);
    const good = currentRelease();
    const env = hostEnv({ STUB_FAIL_HEALTH: ref('c'), HEALTH_INTERVAL: '20', HEALTH_ATTEMPTS: '5' });
    const healthChecks = (): number => calls().filter((call) => call.startsWith('curl') && call.includes('/api/health')).length;
    const before = healthChecks();
    const result = await cancelWhile(['deploy', ref('c')], env, () => healthChecks() > before);
    expect(result.code).toBe(130);
    expect(result.seconds).toBeLessThan(5);
    expect(currentRelease()).toBe(good);
    expect(releases()).toEqual([good]);
    expect(calls().filter((call) => / up /.test(call)).at(-1)).toContain(good);
  });

  it('starts the current release again when a rollback by hand is cancelled while the previous one starts', async () => {
    expect(run(['deploy', ref('1')], { env: hostEnv() }).status).toBe(0);
    const first = currentRelease();
    expect(run(['deploy', ref('2')], { env: hostEnv() }).status).toBe(0);
    const second = currentRelease();
    const env = hostEnv({ STUB_HANG_UP: ref('1') });
    const result = await cancelWhile(['rollback'], env, () => existsSync(env.STUB_HANG_MARK));
    expect(result.code).toBe(130);
    expect(result.seconds).toBeLessThan(5);
    expect(alive(result.hangPid ?? 0)).toBe(false);
    expect(currentRelease()).toBe(second);
    expect(path.basename(readlinkSync(path.join(home, 'previous')))).toBe(first);
    expect(calls().filter((call) => / up /.test(call)).at(-1)).toContain(second);
  });

  it('leaves no failed release behind, and no env file of it, when the rollback fails too', () => {
    expect(run(['deploy', ref('a')], { env: hostEnv() }).status).toBe(0);
    const good = currentRelease();
    const result = run(['deploy', ref('b')], { env: hostEnv({ STUB_FAIL_UP: `${ref('a')} ${ref('b')}` }) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('rollback to');
    expect(result.stderr).toContain('also failed');
    expect(currentRelease()).toBe(good);
    expect(releases()).toEqual([good]);
  });

  it('refuses to run while another deploy.sh holds the lock', () => {
    const result = run(['deploy', 'main'], { env: hostEnv({ STUB_LOCK_BUSY: '1' }) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('another deploy.sh is running');
    expect(calls().filter((call) => call.startsWith('docker pull'))).toEqual([]);
  });

  it('brings the current release up again from its pinned images, also for a release of the ref main, and checks it like a deploy', () => {
    expect(run(['deploy', 'main'], { env: hostEnv() }).status).toBe(0);
    const release = realpathSync(path.join(home, 'releases', currentRelease()));
    writeFileSync(log, '');
    const result = run(['reconcile'], { env: hostEnv() });
    expect(result.status, result.stderr).toBe(0);
    expect(calls().filter((call) => call.startsWith('docker pull'))).toEqual([]);
    const up = calls().find((call) => / up -d --wait /.test(call));
    expect(up).toContain(`--project-directory ${release}`);
    expect(up).toContain(`-f ${release}/docker-compose.prod.yml`);
    expect(calls().some((call) => call.startsWith('curl') && call.includes('/api/health/conversion'))).toBe(true);
    expect(calls().some((call) => / exec -T worker unshare -r -n -- true$/.test(call))).toBe(true);
    expect(currentRelease()).toBe(path.basename(release));
  });

  it('refuses to reconcile when there is no current release', () => {
    const result = run(['reconcile'], { env: hostEnv() });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('no current release');
  });

  it('refuses to deploy when either loaded AppArmor profile differs from the checkout, before it pulls anything', () => {
    const driftedWorker = path.join(sandbox, 'apparmor-easyconvert');
    writeFileSync(driftedWorker, `${read('deploy/oci/apparmor-easyconvert')}  /tmp/x rw,\n`);
    for (const installed of [driftedWorker, path.join(sandbox, 'missing')]) {
      const result = run(['deploy', 'main'], { env: hostEnv({ APPARMOR_INSTALLED: installed }) });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('differs from deploy/oci/apparmor-easyconvert');
    }
    const driftedWeb = path.join(sandbox, 'apparmor-easyconvert-web');
    writeFileSync(driftedWeb, `${read('deploy/oci/apparmor-easyconvert-web')}  userns,\n`);
    for (const installed of [driftedWeb, path.join(sandbox, 'missing-web')]) {
      const result = run(['deploy', 'main'], { env: hostEnv({ WEB_APPARMOR_INSTALLED: installed }) });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('differs from deploy/oci/apparmor-easyconvert-web');
    }
    expect(calls().filter((call) => call.startsWith('docker pull'))).toEqual([]);
  });

  it('refuses to deploy when the host nginx site file differs from the checkout or is a symlink, before it pulls anything', () => {
    const drifted = path.join(sandbox, 'nginx-drifted.conf');
    writeFileSync(drifted, `${read('deploy/oci/nginx-easyconvert.conf')}\n# drifted\n`);
    const result = run(['deploy', 'main'], { env: hostEnv({ NGINX_SITE_FILE: drifted }) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('differs from deploy/oci/nginx-easyconvert.conf');
    expect(result.stderr).toContain('docs/deploy-oci.md');
    expect(calls().filter((call) => call.startsWith('docker pull'))).toEqual([]);

    const linked = path.join(sandbox, 'nginx-linked.conf');
    symlinkSync(path.join(ROOT, 'deploy', 'oci', 'nginx-easyconvert.conf'), linked);
    const linkedResult = run(['deploy', 'main'], { env: hostEnv({ NGINX_SITE_FILE: linked }) });
    expect(linkedResult.status).toBe(1);
    expect(linkedResult.stderr).toContain('must be a regular file, not a symlink');
    expect(calls().filter((call) => call.startsWith('docker pull'))).toEqual([]);
  });

  it('rolls back when a container does not run under its expected AppArmor profile, and when the worker cannot create its sandbox', () => {
    expect(run(['deploy', ref('a')], { env: hostEnv() }).status).toBe(0);
    const good = currentRelease();
    const webBadProfile = run(['deploy', ref('b')], { env: hostEnv({ STUB_BAD_PROFILE: 'container-web-', STUB_BAD_PROFILE_NAME: 'easyconvert' }) });
    expect(webBadProfile.status).toBe(1);
    expect(webBadProfile.stderr).toContain("runs under 'easyconvert', not under 'easyconvert-web'");
    const workerBadProfile = run(['deploy', ref('b')], { env: hostEnv({ STUB_BAD_PROFILE: 'container-worker-' }) });
    expect(workerBadProfile.status).toBe(1);
    expect(workerBadProfile.stderr).toContain("runs under 'docker-default', not under 'easyconvert'");
    expect(calls().some((call) => call.startsWith('docker inspect --format {{.AppArmorProfile}}'))).toBe(true);
    const sandboxFailure = run(['deploy', ref('c')], { env: hostEnv({ STUB_FAIL_EXEC: ref('c') }) });
    expect(sandboxFailure.status).toBe(1);
    expect(sandboxFailure.stderr).toContain('cannot create its sandbox namespaces');
    expect(currentRelease()).toBe(good);
    expect(releases()).toEqual([good]);
  });

  it('checks the pairing on the pinned digests via org.opencontainers.image.revision and refuses mismatched revisions', () => {
    expect(run(['deploy', ref('a')], { env: hostEnv() }).status).toBe(0);
    const pairing = calls().filter((call) => call.startsWith('docker image inspect') && call.includes('org.opencontainers.image.revision'));
    expect(pairing).toHaveLength(2);
    expect(pairing[0]).toMatch(/ ghcr\.io\/aquilaxk\/easyconvert-web@sha256:[0-9a-f]{64}$/);
    expect(pairing[1]).toMatch(/ ghcr\.io\/aquilaxk\/easyconvert-worker@sha256:[0-9a-f]{64}$/);

    const mismatch = run(['deploy', ref('b')], { env: hostEnv({ STUB_WEB_REVISION: '1'.repeat(40), STUB_WORKER_REVISION: '2'.repeat(40) }) });
    expect(mismatch.status).toBe(1);
    expect(mismatch.stderr).toContain('does not match the worker image');
  });

  it.each(['25\nREDIS_URL=redis://elsewhere', '2 5', '-1'])('refuses the allowance %j, which is not a count, before it writes the env file', (allowance) => {
    const result = run(['deploy', ref('a')], { env: hostEnv({ ANONYMOUS_DAILY_LIMIT: allowance }) });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('ANONYMOUS_DAILY_LIMIT must be digits only');
    expect(releases()).toEqual([]);
  });

  it('runs the release with the anonymous allowance of the deploy step, and reads no allowance back from the web image', () => {
    expect(run(['deploy', ref('a')], { env: hostEnv({ ANONYMOUS_DAILY_LIMIT: '30' }) }).status).toBe(0);
    expect(calls().filter((call) => call.includes('anonymous-daily-limit'))).toEqual([]);

    const releaseEnv = readFileSync(path.join(home, 'current', '.env'), 'utf-8');
    expect(releaseEnv.split('\n').filter((line) => line.startsWith('ANONYMOUS_DAILY_LIMIT='))).toEqual(['ANONYMOUS_DAILY_LIMIT=30']);
  });

  it('logs the HTTP status of a failed smoke conversion and nothing of its answer', () => {
    expect(run(['deploy', ref('a')], { env: hostEnv() }).status).toBe(0);
    const result = run(['deploy', ref('d')], { env: hostEnv({ STUB_FAIL_SMOKE: ref('d') }) });
    expect(result.stderr).toContain('failed: HTTP status 500');
    expect(result.stderr).not.toContain('body-of-the-error-page');
  });

  it('keeps no previous link after the first deploy, also where readlink -f prints the path of a missing link', () => {
    expect(run(['deploy', ref('a')], { env: hostEnv() }).status).toBe(0);
    expect(existsSync(path.join(home, 'previous'))).toBe(false);
    expect(lstatSync(path.join(home, 'current')).isSymbolicLink()).toBe(true);
    expect(run(['rollback'], { env: hostEnv() }).status).not.toBe(0);
  });

  it('stops the stack when the first release is unhealthy and there is nothing to roll back to', () => {
    const result = run(['deploy', ref('c')], { env: hostEnv({ STUB_FAIL_HEALTH: ref('c') }) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('no previous release');
    expect(existsSync(path.join(home, 'current'))).toBe(false);
    expect(calls().some((call) => / down$/.test(call))).toBe(true);
  });

  it('keeps the current and the previous release and their images, and removes only unused images of its own repositories', () => {
    for (const digit of ['1', '2', '3']) expect(run(['deploy', ref(digit)], { env: hostEnv() }).status).toBe(0);
    expect(releases()).toHaveLength(2);
    expect(lstatSync(path.join(home, 'previous')).isSymbolicLink()).toBe(true);
    const digestsOf = (link: string): string[] => (readFileSync(path.join(home, link, 'images.env'), 'utf-8').match(/sha256:[0-9a-f]{64}/g) ?? []);
    const [becomesPrevious] = digestsOf('current');
    const [becomesUnused] = digestsOf('previous');
    const stale = `sha256:${'a'.repeat(64)}`;
    const elsewhere = `sha256:${'b'.repeat(64)}`;
    writeFileSync(
      path.join(sandbox, 'images.txt'),
      [
        `ghcr.io/aquilaxk/easyconvert-worker ${becomesPrevious} keepprevious`,
        `ghcr.io/aquilaxk/easyconvert-worker ${becomesUnused} removeunused`,
        `ghcr.io/aquilaxk/easyconvert-worker ${stale} removestale`,
        `ghcr.io/example/other-service ${elsewhere} neverthis`,
      ].join('\n')
    );
    writeFileSync(log, '');
    expect(run(['deploy', ref('4')], { env: hostEnv() }).status).toBe(0);
    const removed = calls().filter((call) => call.startsWith('docker image rm')).join('\n');
    expect(removed).toContain('removeunused');
    expect(removed).toContain('removestale');
    expect(removed).not.toContain('neverthis');
    expect(removed).not.toContain('keepprevious');
    expect(calls().filter((call) => /prune/.test(call))).toEqual([]);
  });

  it('rolls back on request to the previous release and swaps the two links', () => {
    expect(run(['deploy', ref('1')], { env: hostEnv() }).status).toBe(0);
    const first = currentRelease();
    expect(run(['deploy', ref('2')], { env: hostEnv() }).status).toBe(0);
    const second = currentRelease();
    const result = run(['rollback'], { env: hostEnv() });
    expect(result.status, result.stderr).toBe(0);
    expect(currentRelease()).toBe(first);
    expect(path.basename(readlinkSync(path.join(home, 'previous')))).toBe(second);
  });

  it('refuses to roll back when there is no previous release', () => {
    expect(run(['rollback'], { env: hostEnv() }).status).not.toBe(0);
  });

  it('checks the profile of every replica of the web and the worker, and the sandbox of the worker', () => {
    const result = run(['deploy', ref('a')], { env: hostEnv({ STUB_WORKER_REPLICAS: '2', STUB_WEB_REPLICAS: '2' }) });
    expect(result.status, result.stderr).toBe(0);
    const inspected = calls().filter((call) => call.startsWith('docker inspect --format {{.AppArmorProfile}}'));
    expect(inspected.map((call) => /container-(?:web|worker)-\d/.exec(call)?.[0])).toEqual(['container-web-0', 'container-web-1', 'container-worker-0', 'container-worker-1']);
  });

  it('rolls back when one replica of the worker runs under another profile', () => {
    expect(run(['deploy', ref('a')], { env: hostEnv() }).status).toBe(0);
    const good = currentRelease();
    const result = run(['deploy', ref('b')], { env: hostEnv({ STUB_WORKER_REPLICAS: '2', STUB_BAD_PROFILE: 'container-worker-1-' }) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("runs under 'docker-default', not under 'easyconvert'");
    expect(currentRelease()).toBe(good);
  });

  it('skips the sandbox check of the worker when the all-queue worker has no replica, and refuses a stack with no web container', () => {
    const noWorker = run(['deploy', ref('a')], { env: hostEnv({ STUB_WORKER_REPLICAS: '0' }) });
    expect(noWorker.status, noWorker.stderr).toBe(0);
    expect(calls().some((call) => / exec /.test(call))).toBe(false);
    const noWeb = run(['deploy', ref('b')], { env: hostEnv({ STUB_WEB_REPLICAS: '0' }) });
    expect(noWeb.status).toBe(1);
    expect(noWeb.stderr).toContain('no web container');
    expect(path.basename(readlinkSync(path.join(home, 'current')))).toContain(ref('a'));
  });

  it('keeps the release that the current link names when the link move fails after it made the link', () => {
    stub('ln', 'case "$*" in *current*) /bin/ln "$@"; exit 1 ;; esac\nexec /bin/ln "$@"');
    const result = run(['deploy', ref('a')], { env: hostEnv() });
    expect(result.status).not.toBe(0);
    expect(releases()).toHaveLength(1);
    expect(existsSync(path.join(home, 'current', 'docker-compose.prod.yml'))).toBe(true);
  });

  it('copies deploy.sh, the allowlist, and the nginx site file to bin only after the release passed its checks, and installed guard detects nginx drift', () => {
    expect(run(['deploy', ref('a')], { env: hostEnv() }).status).toBe(0);
    expect(existsSync(path.join(home, 'bin', 'deploy.sh'))).toBe(true);
    expect(existsSync(path.join(home, 'bin', 'env-allowlist.txt'))).toBe(true);
    expect(existsSync(path.join(home, 'bin', 'nginx-easyconvert.conf'))).toBe(true);

    const siteFile = path.join(sandbox, 'nginx-site');
    writeFileSync(siteFile, `${read('deploy/oci/nginx-easyconvert.conf')}\n# drifted\n`);
    const installedScript = path.join(home, 'bin', 'deploy.sh');
    const drifted = spawnSync('bash', [installedScript, 'guard', envFile], {
      encoding: 'utf-8',
      env: { ...process.env, ...hostEnv({ NGINX_SITE_FILE: siteFile }) } as unknown as NodeJS.ProcessEnv,
    });
    expect(drifted.status, drifted.stderr).toBe(0);
    expect(drifted.stderr).toContain('differs from');

    writeFileSync(siteFile, read('deploy/oci/nginx-easyconvert.conf'));
    const synced = spawnSync('bash', [installedScript, 'guard', envFile], {
      encoding: 'utf-8',
      env: { ...process.env, ...hostEnv({ NGINX_SITE_FILE: siteFile }) } as unknown as NodeJS.ProcessEnv,
    });
    expect(synced.status, synced.stderr).toBe(0);
    expect(synced.stderr).not.toContain('differs from');

    // Invoking deploy from the installed $HOME_DIR/bin/deploy.sh path (as easyconvert-deploy.sudoers permits)
    // must still validate both AppArmor profiles against SOURCE_DIR/deploy/oci rather than failing in bin/.
    const sudoPathDeploy = spawnSync('bash', [installedScript, 'deploy', ref('c')], {
      encoding: 'utf-8',
      env: { PATH: `${bin}:${process.env.PATH ?? ''}`, HOME: process.env.HOME ?? '', ...hostEnv() } as unknown as NodeJS.ProcessEnv,
    });
    expect(sudoPathDeploy.status, sudoPathDeploy.stderr).toBe(0);
    expect(currentRelease()).toContain(ref('c'));

    rmSync(path.join(home, 'bin'), { recursive: true });
    expect(run(['deploy', ref('b')], { env: hostEnv({ STUB_FAIL_HEALTH: ref('b') }) }).status).toBe(1);
    expect(existsSync(path.join(home, 'bin'))).toBe(false);
  });

  it('checks the scratch mount first when it reconciles or rolls back', () => {
    expect(run(['deploy', ref('1')], { env: hostEnv() }).status).toBe(0);
    expect(run(['deploy', ref('2')], { env: hostEnv() }).status).toBe(0);
    writeFileSync(log, '');
    for (const command of ['reconcile', 'rollback']) {
      const result = run([command], { env: hostEnv({ STUB_MOUNT_STATUS: '1' }) });
      expect(result.status, command).toBe(1);
      expect(result.stderr, command).toContain('is not a mount point');
    }
    expect(calls().filter((call) => / up /.test(call))).toEqual([]);
  });

  it('holds the stack down on hold, so that reconcile logs it and does nothing until release', () => {
    expect(run(['deploy', ref('a')], { env: hostEnv() }).status).toBe(0);
    expect(run(['hold'], { env: hostEnv() }).status).toBe(0);
    expect(existsSync(path.join(home, 'hold'))).toBe(true);
    writeFileSync(log, '');
    const held = run(['reconcile'], { env: hostEnv() });
    expect(held.status, held.stderr).toBe(0);
    expect(held.stderr).toContain('held');
    expect(calls()).toEqual([]);
    expect(run(['release'], { env: hostEnv() }).status).toBe(0);
    expect(existsSync(path.join(home, 'hold'))).toBe(false);
    expect(run(['reconcile'], { env: hostEnv() }).status).toBe(0);
    expect(calls().some((call) => / up -d /.test(call))).toBe(true);
  });

  it('says that a cancelled reconcile has to be run again and claims no restart', async () => {
    expect(run(['deploy', ref('a')], { env: hostEnv() }).status).toBe(0);
    const env = hostEnv({ STUB_HANG_UP: ref('a') });
    const result = await cancelWhile(['reconcile'], env, () => existsSync(env.STUB_HANG_MARK));
    expect(result.code).toBe(130);
    expect(result.stderr).toContain('cancelled during reconcile: run reconcile again');
    expect(result.stderr).not.toContain('starting the previous release');
    // The killed command is reaped a moment after the script exits; a loaded runner can ask before that, so wait for it, up to a hang guard.
    expect(await goneWithin(result.hangPid ?? 0)).toBe(true);
  });

  const hasFlock = spawnSync('flock', ['--version']).status === 0;
  // skip-ok: platform capability: flock(1) belongs to util-linux and is missing on macOS, where the lock test cannot run.
  it.skipIf(!hasFlock)('leaves no holder of the lock when deploy.sh is killed with SIGKILL while a command runs', async () => {
    unlinkSync(path.join(bin, 'flock'));
    const env = hostEnv({ STUB_HANG_UP: ref('f') });
    const proc = spawn('bash', [SCRIPT, 'deploy', ref('f')], { env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env } as unknown as NodeJS.ProcessEnv, stdio: 'ignore' });
    const exited = new Promise<void>((resolve) => proc.on('exit', () => resolve()));
    try {
      const deadline = Date.now() + 10_000;
      while (!existsSync(env.STUB_HANG_MARK) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
      expect(existsSync(env.STUB_HANG_MARK), 'the stub command never started').toBe(true);
      proc.kill('SIGKILL');
      await exited;
      const second = spawnSync('flock', ['-n', path.join(home, 'deploy.lock'), 'true']);
      expect(second.status, 'the orphaned command still holds the lock').toBe(0);
    } finally {
      if (existsSync(env.STUB_HANG_MARK)) { try { process.kill(Number(readFileSync(env.STUB_HANG_MARK, 'utf-8')), 'SIGKILL'); } catch { /* already ended */ } }
      proc.kill('SIGKILL');
    }
  });

  it('never leaves the home directory it was given', () => {
    run(['deploy', ref('1')], { env: hostEnv() });
    expect(readdirSync(sandbox).sort()).toEqual(['bin', 'calls.log', 'filtered.env', 'home']);
  });

  it('refuses symlinked or directory ENV_FILE and filters non-allowlisted keys inside deploy()', () => {
    const linkEnv = path.join(sandbox, 'env-link');
    symlinkSync(envFile, linkEnv);
    const viaLink = run(['deploy', ref('a')], { env: hostEnv({ ENV_FILE: linkEnv }) });
    expect(viaLink.status).toBe(1);
    expect(viaLink.stderr).toContain('ENV_FILE must not be a symlink');
    expect(calls().filter((call) => call.startsWith('docker pull'))).toEqual([]);

    const viaDir = run(['deploy', ref('a')], { env: hostEnv({ ENV_FILE: home }) });
    expect(viaDir.status).toBe(1);
    expect(viaDir.stderr).toContain('ENV_FILE must be a readable regular file');
    expect(calls().filter((call) => call.startsWith('docker pull'))).toEqual([]);

    writeFileSync(
      envFile,
      [
        ENV_BODY,
        'EASYCONVERT_WEB_IMAGE=attacker/evil@sha256:0000000000000000000000000000000000000000000000000000000000000000',
        'COMPOSE_FILE=/tmp/attacker-compose.yml',
        'STRICT_SANDBOX=false',
        'UNLISTED_SECRET=do-not-leak-me',
      ].join('\n') + '\n'
    );
    const filtered = run(['deploy', ref('a')], { env: hostEnv() });
    expect(filtered.status, filtered.stderr).toBe(0);
    const releaseEnv = readFileSync(path.join(home, 'releases', currentRelease(), '.env'), 'utf-8');
    expect(releaseEnv).toContain('REDIS_PASSWORD=redis-password-value');
    expect(releaseEnv).not.toContain('attacker/evil');
    expect(releaseEnv).not.toContain('COMPOSE_FILE=');
    expect(releaseEnv).not.toContain('STRICT_SANDBOX=');
    expect(releaseEnv).not.toContain('UNLISTED_SECRET=');
    expect(filtered.stderr).not.toContain('do-not-leak-me');
    expect(filtered.stderr).not.toContain('UNLISTED_SECRET');
    expect(filtered.stderr).toContain('not a key of the allowlist');
  });

  describe('sudo privilege-escalation defenses', () => {
    let realSandbox: string;
    let sudoHome: string;
    let sudoBin: string;
    let sudoSource: string;
    let sudoEnvFile: string;
    let sudoScript: string;

    const stageSourceTree = (dest: string, options: { backupScriptMode?: number } = {}): void => {
      mkdirSync(path.join(dest, 'docker'), { recursive: true });
      mkdirSync(path.join(dest, 'deploy', 'oci'), { recursive: true });
      for (const rel of [
        'docker-compose.prod.yml',
        'docker/seccomp-worker.json',
        'deploy/oci/apparmor-easyconvert',
        'deploy/oci/apparmor-easyconvert-web',
        'deploy/oci/prometheus.yml',
        'deploy/oci/prometheus-alerts.yml',
        'deploy/oci/alertmanager.yml',
        'deploy/oci/redis-backup-offhost.mjs',
        'deploy/oci/nginx-easyconvert.conf',
      ]) {
        const target = path.join(dest, rel);
        copyFileSync(path.join(ROOT, rel), target);
        const mode = rel === 'deploy/oci/redis-backup-offhost.mjs' && options.backupScriptMode !== undefined ? options.backupScriptMode : 0o644;
        chmodSync(target, mode);
      }
      chmodSync(dest, 0o755);
      chmodSync(path.join(dest, 'docker'), 0o755);
      chmodSync(path.join(dest, 'deploy'), 0o755);
      chmodSync(path.join(dest, 'deploy', 'oci'), 0o755);
    };

    const runSudo = (
      args: string[],
      extra: Record<string, string | undefined> = {},
      options: { scriptPath?: string; shellPrefix?: string } = {}
    ) => {
      const merged: Record<string, string> = {
        PATH: `${sudoBin}:${bin}:${process.env.PATH ?? ''}`,
        HOME: process.env.HOME ?? '',
        ...hostEnv({
          EASYCONVERT_HOME: sudoHome,
          ENV_FILE: sudoEnvFile,
          SUDO_USER: 'easyconvert-deploy',
          SUDO_UID: '1000',
          STUB_SANDBOX_ROOT: realSandbox,
          STUB_USER_OWNED_PATH: sudoEnvFile,
        }),
      };
      delete merged.SOURCE_DIR;
      for (const [k, v] of Object.entries(extra)) {
        if (v === undefined) delete merged[k];
        else merged[k] = v;
      }
      merged.PATH = `${sudoBin}:${bin}:${process.env.PATH ?? ''}`;
      const targetScript = options.scriptPath ?? sudoScript;
      const result = options.shellPrefix
        ? spawnSync('bash', ['-c', `${options.shellPrefix}; exec bash "$1" "\${@:2}"`, '_', targetScript, ...args], {
            encoding: 'utf-8',
            env: merged as unknown as NodeJS.ProcessEnv,
            timeout: 60_000,
          })
        : spawnSync('bash', [targetScript, ...args], {
            encoding: 'utf-8',
            env: merged as unknown as NodeJS.ProcessEnv,
            timeout: 60_000,
          });
      return { status: result.status, stdout: result.stdout, stderr: result.stderr };
    };

    beforeEach(() => {
      realSandbox = realpathSync(mkdtempSync(path.join(tmpdir(), 'oci-sudo-')));
      sandboxes.push(realSandbox);
      sudoBin = path.join(realSandbox, 'stubs');
      sudoHome = path.join(realSandbox, 'home');
      sudoSource = path.join(sudoHome, 'source');
      sudoEnvFile = path.join(realSandbox, 'raw.env');
      mkdirSync(sudoBin, { recursive: true });
      mkdirSync(path.join(sudoHome, 'bin'), { recursive: true });
      chmodSync(realSandbox, 0o755);
      chmodSync(sudoHome, 0o755);
      chmodSync(path.join(sudoHome, 'bin'), 0o755);
      sudoScript = path.join(sudoHome, 'bin', 'deploy.sh');
      copyFileSync(SCRIPT, sudoScript);
      chmodSync(sudoScript, 0o755);
      copyFileSync(path.join(ROOT, 'deploy', 'oci', 'env-allowlist.txt'), path.join(sudoHome, 'bin', 'env-allowlist.txt'));
      chmodSync(path.join(sudoHome, 'bin', 'env-allowlist.txt'), 0o644);
      copyFileSync(path.join(ROOT, 'deploy', 'oci', 'nginx-easyconvert.conf'), path.join(sudoHome, 'bin', 'nginx-easyconvert.conf'));
      chmodSync(path.join(sudoHome, 'bin', 'nginx-easyconvert.conf'), 0o644);
      stageSourceTree(sudoSource);
      writeFileSync(sudoEnvFile, `${ENV_BODY}\n`);
      chmodSync(sudoEnvFile, 0o600);

      const writeStub = (name: string, body: string): void => {
        const file = path.join(sudoBin, name);
        writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`);
        chmodSync(file, 0o755);
      };
      writeStub('id', 'if [ "${1:-}" = "-u" ] && [ "$#" -eq 1 ]; then echo 0; exit 0; fi\nif [ "${1:-}" = "-u" ] && [ "${2:-}" = "easyconvert-deploy" ]; then echo 1000; exit 0; fi\nexec /usr/bin/id "$@"');
      writeStub('chown', 'exit 0');
      writeStub(
        'install',
        `args=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o|-g) shift 2 ;;
    *) args+=("$1"); shift ;;
  esac
done
exec /usr/bin/install "\${args[@]}"`
      );
      // Delegate permissions to the real filesystem while virtualizing root ownership (0:0)
      // except for STUB_USER_OWNED_PATH / STUB_NONROOT_PATH (1000:1000) and normalizing macOS temp ancestors.
      writeStub(
        'stat',
        `follow=0
if [ "\${1:-}" = "-L" ]; then follow=1; shift; fi
flag="\${1:-}"
fmt="\${2:-}"
target="\${3:-}"
if [ "$flag" != "-c" ] && [ "$flag" != "-f" ]; then exec /usr/bin/stat "$@"; fi
if [ "$fmt" = "%u" ]; then exec /usr/bin/stat "$@"; fi
lookup="$target"
if [ "$follow" -eq 1 ]; then
  lookup="$(/usr/bin/readlink -f "$target" 2>/dev/null || printf '%s' "$target")"
fi
owner="0:0"
if [ -n "\${STUB_NONROOT_PATH:-}" ] && [ "$lookup" = "$STUB_NONROOT_PATH" ]; then
  owner="1000:1000"
elif [ -n "\${STUB_USER_OWNED_PATH:-}" ] && [ "$lookup" = "$STUB_USER_OWNED_PATH" ]; then
  owner="1000:1000"
elif [ -n "\${STUB_USER_OWNED_PATH_2:-}" ] && [ "$lookup" = "$STUB_USER_OWNED_PATH_2" ]; then
  owner="1000:1000"
fi
perm_for() {
  case "$lookup" in
    "$STUB_SANDBOX_ROOT"|"$STUB_SANDBOX_ROOT"/*)
      if [ "$flag" = "-c" ]; then /usr/bin/stat -c '%a' "$lookup"; else /usr/bin/stat -f '%Lp' "$lookup"; fi ;;
    *) echo "755" ;;
  esac
}
case "$fmt" in
  '%u:%g') echo "$owner" ;;
  '%a'|'%Lp') perm_for ;;
  '%u:%g:%a'|'%u:%g:%Lp') printf '%s:%s\\n' "$owner" "$(perm_for)" ;;
  '%s'|'%z') exec /usr/bin/stat "$flag" "$fmt" "$lookup" ;;
  *) exec /usr/bin/stat "$@" ;;
esac`
      );
    });

    it('succeeds when HOME_DIR, bin, releases, and default HOME_DIR/source are root-owned and filters ENV_FILE via root allowlist', () => {
      writeFileSync(sudoEnvFile, `${ENV_BODY}\nCOMPOSE_FILE=/tmp/pwn.yml\nSTRICT_SANDBOX=false\n`);
      const attackerAllowlist = path.join(realSandbox, 'evil-allowlist.txt');
      writeFileSync(attackerAllowlist, 'COMPOSE_FILE\nSTRICT_SANDBOX\nEASYCONVERT_SCRATCH_DIR\nAPP_URL\nREDIS_PASSWORD\n');
      const result = runSudo(['deploy', ref('1')], { ENV_ALLOWLIST: attackerAllowlist });
      expect(result.status, result.stderr).toBe(0);
      const deployed = path.basename(readlinkSync(path.join(sudoHome, 'current')));
      const releaseEnv = readFileSync(path.join(sudoHome, 'releases', deployed, '.env'), 'utf-8');
      expect(releaseEnv).not.toContain('COMPOSE_FILE=');
      expect(releaseEnv).not.toContain('STRICT_SANDBOX=');
    });

    it('accepts git 0755 mode on redis-backup-offhost.mjs, resists umask 0002 on deploy.lock, and ignores inherited SCRIPT_DIR', () => {
      // Git tracks redis-backup-offhost.mjs as 0755; both source and migrated releases must pass while 0775 is refused.
      stageSourceTree(sudoSource, { backupScriptMode: 0o755 });
      const evilScriptDir = path.join(realSandbox, 'evil-scripts');
      mkdirSync(evilScriptDir);
      writeFileSync(path.join(evilScriptDir, 'deploy.sh'), '#!/usr/bin/env bash\necho PWNED\n');
      chmodSync(path.join(evilScriptDir, 'deploy.sh'), 0o755);

      const first = runSudo(['deploy', ref('1')], { SCRIPT_DIR: evilScriptDir }, { shellPrefix: 'umask 0002' });
      expect(first.status, first.stderr).toBe(0);
      expect(statSync(path.join(sudoHome, 'deploy.lock')).mode & 0o777).toBe(0o644);
      // install_bin_scripts must NOT have overwritten $HOME_DIR/bin/deploy.sh from inherited SCRIPT_DIR.
      expect(readFileSync(sudoScript, 'utf-8')).not.toContain('PWNED');

      // Migrated release retaining 0755 on redis-backup-offhost.mjs must still reconcile cleanly; 0775 must fail.
      const deployedDir = readlinkSync(path.join(sudoHome, 'current'));
      const releaseBackupScript = path.join(deployedDir, 'deploy', 'oci', 'redis-backup-offhost.mjs');
      chmodSync(releaseBackupScript, 0o755);
      expect(runSudo(['reconcile']).status).toBe(0);
      chmodSync(releaseBackupScript, 0o775);
      const writableBackup = runSudo(['reconcile']);
      chmodSync(releaseBackupScript, 0o644);
      expect(writableBackup.status).toBe(1);
      expect(writableBackup.stderr).toContain('must not be group/world writable');

      // Invoking deploy.sh from a path outside $HOME_DIR/bin must be refused under sudo.
      const outsideScript = path.join(realSandbox, 'outside-deploy.sh');
      copyFileSync(SCRIPT, outsideScript);
      chmodSync(outsideScript, 0o755);
      const viaOutside = runSudo(['reconcile'], {}, { scriptPath: outsideScript });
      expect(viaOutside.status).toBe(1);
      expect(viaOutside.stderr).toContain(`must be executed from ${path.join(sudoHome, 'bin')}/deploy.sh`);
    });

    it('refuses sudo deploy, rollback, and reconcile when HOME_DIR, bin, releases, deploy.lock, or current/previous links are untrusted', () => {
      expect(runSudo(['deploy', ref('1')]).status).toBe(0);
      expect(runSudo(['deploy', ref('2')]).status).toBe(0);
      writeFileSync(log, '');

      // 1. Non-root or group-writable $HOME_DIR
      const nonRootHome = runSudo(['reconcile'], { STUB_NONROOT_PATH: sudoHome });
      expect(nonRootHome.status).toBe(1);
      expect(nonRootHome.stderr).toContain(`${sudoHome} must be owned by root:root`);

      chmodSync(sudoHome, 0o775);
      const writableHome = runSudo(['rollback']);
      chmodSync(sudoHome, 0o755);
      expect(writableHome.status).toBe(1);
      expect(writableHome.stderr).toContain(`${sudoHome} must not be group/world writable`);

      // 2. Symlinked deploy.lock must be refused BEFORE acquire_lock opens/truncates the target
      const lockTarget = path.join(realSandbox, 'do-not-touch');
      const lockPath = path.join(sudoHome, 'deploy.lock');
      rmSync(lockPath, { force: true });
      symlinkSync(lockTarget, lockPath);
      const symlinkLock = runSudo(['reconcile']);
      rmSync(lockPath, { force: true });
      expect(symlinkLock.status).toBe(1);
      expect(symlinkLock.stderr).toContain('deploy.lock must not be a symlink');
      expect(existsSync(lockTarget)).toBe(false);

      // 3. Group-writable $HOME_DIR/releases
      const releasesDir = path.join(sudoHome, 'releases');
      chmodSync(releasesDir, 0o775);
      const writableReleases = runSudo(['reconcile']);
      chmodSync(releasesDir, 0o755);
      expect(writableReleases.status).toBe(1);
      expect(writableReleases.stderr).toContain(`${releasesDir} must not be group/world writable`);

      // 4. Non-root owned current symlink and non-symlink current directory
      const currentLink = path.join(sudoHome, 'current');
      const savedCurrentTarget = readlinkSync(currentLink);
      const nonRootCurrent = runSudo(['reconcile'], { STUB_NONROOT_PATH: currentLink });
      expect(nonRootCurrent.status).toBe(1);
      expect(nonRootCurrent.stderr).toContain(`${currentLink} must be owned by root:root`);

      rmSync(currentLink);
      mkdirSync(currentLink, { recursive: true });
      const dirCurrent = runSudo(['reconcile']);
      rmSync(currentLink, { recursive: true });
      symlinkSync(savedCurrentTarget, currentLink);
      expect(dirCurrent.status).toBe(1);
      expect(dirCurrent.stderr).toContain(`${currentLink} must be a symlink`);

      // 4b. Group-writable bin/env-allowlist.txt
      const allowlistPath = path.join(sudoHome, 'bin', 'env-allowlist.txt');
      chmodSync(allowlistPath, 0o664);
      const writableAllowlist = runSudo(['reconcile']);
      chmodSync(allowlistPath, 0o644);
      expect(writableAllowlist.status).toBe(1);
      expect(writableAllowlist.stderr).toContain('env-allowlist.txt must not be group/world writable');

      // 4c. Intermediate symlink hop (current -> attacker-hop -> releases/<valid>)
      const attackerHop = path.join(realSandbox, 'attacker-hop');
      symlinkSync(savedCurrentTarget, attackerHop);
      rmSync(currentLink);
      symlinkSync(attackerHop, currentLink);
      const chainedCurrent = runSudo(['reconcile']);
      rmSync(currentLink);
      symlinkSync(savedCurrentTarget, currentLink);
      rmSync(attackerHop);
      expect(chainedCurrent.status).toBe(1);
      expect(chainedCurrent.stderr).toContain('must not point to another symlink');

      // 5. Repointed previous symlink outside $HOME_DIR/releases
      const previousLink = path.join(sudoHome, 'previous');
      const savedPreviousTarget = readlinkSync(previousLink);
      const evilRelease = path.join(realSandbox, 'evil-release');
      mkdirSync(evilRelease, { recursive: true });
      writeFileSync(path.join(evilRelease, 'docker-compose.prod.yml'), 'services: {}\n');
      writeFileSync(path.join(evilRelease, '.env'), `${ENV_BODY}\n`);
      rmSync(previousLink);
      symlinkSync(evilRelease, previousLink);
      const repointedPrevious = runSudo(['rollback']);
      rmSync(previousLink);
      symlinkSync(savedPreviousTarget, previousLink);
      expect(repointedPrevious.status).toBe(1);
      expect(repointedPrevious.stderr).toContain('must reside directly under');

      // 6. Group-writable docker-compose.prod.yml inside previous release
      const prevCompose = path.join(savedPreviousTarget, 'docker-compose.prod.yml');
      chmodSync(prevCompose, 0o664);
      const tamperedCompose = runSudo(['rollback']);
      chmodSync(prevCompose, 0o644);
      expect(tamperedCompose.status).toBe(1);
      expect(tamperedCompose.stderr).toContain('must not be group/world writable');

      // 7. Extra trailing arguments must be refused before locking or calling Docker
      const extraDeployArg = runSudo(['deploy', ref('3'), '--extra']);
      expect(extraDeployArg.status).toBe(1);
      expect(extraDeployArg.stderr).toContain('usage: deploy.sh deploy <image-ref>');
      const extraRollbackArg = runSudo(['rollback', 'extra']);
      expect(extraRollbackArg.status).toBe(1);
      expect(extraRollbackArg.stderr).toContain('usage: deploy.sh rollback');
      const extraReconcileArg = runSudo(['reconcile', 'extra']);
      expect(extraReconcileArg.status).toBe(1);
      expect(extraReconcileArg.stderr).toContain('usage: deploy.sh reconcile');

      expect(calls()).toEqual([]);
    });

    it('refuses untrusted SOURCE_DIR, symlink-traversed or root-owned ENV_FILE, and malformed COMPOSE_PROFILES under sudo', () => {
      const evilSource = path.join(realSandbox, 'attacker-checkout');
      stageSourceTree(evilSource);

      const nonRootSource = runSudo(['deploy', ref('a')], { SOURCE_DIR: evilSource, STUB_NONROOT_PATH: evilSource });
      expect(nonRootSource.status).toBe(1);
      expect(nonRootSource.stderr).toContain(`${evilSource} must be owned by root:root`);

      const nonRootAncestor = runSudo(['deploy', ref('a')], { SOURCE_DIR: evilSource, STUB_NONROOT_PATH: realSandbox });
      expect(nonRootAncestor.status).toBe(1);
      expect(nonRootAncestor.stderr).toContain(`${realSandbox} must be owned by root:root`);

      const composeFile = path.join(evilSource, 'docker-compose.prod.yml');
      chmodSync(composeFile, 0o664);
      const writableCompose = runSudo(['deploy', ref('a')], { SOURCE_DIR: evilSource });
      chmodSync(composeFile, 0o644);
      expect(writableCompose.status).toBe(1);
      expect(writableCompose.stderr).toContain('must not be group/world writable');

      const symlinkTarget = path.join(realSandbox, 'other-compose.yml');
      copyFileSync(composeFile, symlinkTarget);
      rmSync(composeFile);
      symlinkSync(symlinkTarget, composeFile);
      const symlinkCompose = runSudo(['deploy', ref('a')], { SOURCE_DIR: evilSource });
      expect(symlinkCompose.status).toBe(1);
      expect(symlinkCompose.stderr).toContain('must not be a symlink');

      const dotSegmentSource = runSudo(['deploy', ref('a')], { SOURCE_DIR: `${sudoHome}/bin/../source` });
      expect(dotSegmentSource.status).toBe(1);
      expect(dotSegmentSource.stderr).toContain('must not contain dot segments');

      // Symlinked ENV_FILE must be refused under sudo before pulling images.
      const sudoEnvLink = path.join(realSandbox, 'sudo-env-link');
      symlinkSync(sudoEnvFile, sudoEnvLink);
      const viaSudoEnvLink = runSudo(['deploy', ref('a')], { ENV_FILE: sudoEnvLink });
      expect(viaSudoEnvLink.status).toBe(1);
      expect(viaSudoEnvLink.stderr).toContain('ENV_FILE must not be a symlink');

      // Parent-directory symlink bypass on ENV_FILE must be refused BEFORE reading the target file.
      const rootOnlyDir = path.join(realSandbox, 'root-only');
      mkdirSync(rootOnlyDir, { mode: 0o755 });
      const rootOnlyEnv = path.join(rootOnlyDir, 'secret.env');
      writeFileSync(rootOnlyEnv, 'root:$6$secret-line\n');
      chmodSync(rootOnlyEnv, 0o600);
      const symlinkParent = path.join(realSandbox, 'symlink-parent');
      symlinkSync(rootOnlyDir, symlinkParent);
      const viaParentSymlink = runSudo(['deploy', ref('a')], { ENV_FILE: path.join(symlinkParent, 'secret.env') });
      expect(viaParentSymlink.status).toBe(1);
      expect(viaParentSymlink.stderr).toContain('ENV_FILE must not traverse symlinks under sudo');
      expect(viaParentSymlink.stderr).not.toContain('dropped a line');

      // Direct path to a root-owned file (uid 0 != SUDO_UID 1000) must also be refused before reading.
      const viaRootOwnedEnv = runSudo(['deploy', ref('a')], { ENV_FILE: rootOnlyEnv });
      expect(viaRootOwnedEnv.status).toBe(1);
      expect(viaRootOwnedEnv.stderr).toContain('ENV_FILE must be owned by the invoking user (uid 1000, found uid 0)');
      expect(viaRootOwnedEnv.stderr).not.toContain('dropped a line');

      expect(calls().filter((call) => call.startsWith('docker pull'))).toEqual([]);

      // Malformed COMPOSE_PROFILES (quote or leading dash) must fail closed without invoking xargs.
      writeFileSync(sudoEnvFile, `${ENV_BODY}\nCOMPOSE_PROFILES=split'\n`);
      const badProfile = runSudo(['deploy', ref('b')]);
      expect(badProfile.status).toBe(1);
      expect(badProfile.stderr).toContain('invalid COMPOSE_PROFILES entry');
      expect(badProfile.stderr).not.toContain('xargs');
    });

    it('omits SOURCE_DIR and DOCKER_CONFIG from easyconvert-deploy.sudoers env_keep and documents full root-owned /opt/easyconvert layout', () => {
      const sudoersLines = read('deploy/oci/easyconvert-deploy.sudoers')
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith('#'));
      expect(sudoersLines).toContain('Defaults!/opt/easyconvert/bin/deploy.sh !setenv, env_reset, always_set_home, env_keep="ENV_FILE ANONYMOUS_DAILY_LIMIT GHCR_TOKEN_FILE GHCR_USERNAME"');
      for (const line of sudoersLines) {
        expect(line).not.toMatch(/!always_set_home/);
        expect(line).not.toMatch(/env_keep\s*\+?=.*(?:SOURCE_DIR|DOCKER_CONFIG|\bHOME\b)/);
      }
      const doc = read('docs/deploy-oci.md');
      expect(doc).toContain('sudo chown -hR root:root /opt/easyconvert');
      expect(doc).toContain('sudo bash deploy/oci/deploy.sh stage .');
      expect(doc).toContain('/opt/easyconvert/source');
      expect(doc).toContain('releases');
      expect(doc).toContain('sudo gpasswd -d easyconvert-deploy docker');
    });

    it('uses an ephemeral root-owned DOCKER_CONFIG for GHCR_TOKEN_FILE login/pull and deletes it on success, pull failure, and SIGTERM cancel', async () => {
      const tokenFile = path.join(realSandbox, 'ghcr.token');
      writeFileSync(tokenFile, 'ghs_ephemeral_token_value_12345\n');
      chmodSync(tokenFile, 0o600);
      const dockerCfgLog = path.join(realSandbox, 'docker-cfg.log');
      const attackerDockerCfg = path.join(realSandbox, 'attacker-docker-cfg');
      mkdirSync(attackerDockerCfg, { mode: 0o755 });

      const ok = runSudo(['deploy', ref('1')], {
        GHCR_TOKEN_FILE: tokenFile,
        GHCR_USERNAME: 'AquilaXk',
        DOCKER_CONFIG: attackerDockerCfg,
        STUB_DOCKER_CONFIG_LOG: dockerCfgLog,
        STUB_USER_OWNED_PATH_2: tokenFile,
      });
      expect(ok.status, ok.stderr).toBe(0);
      expect(ok.stderr).not.toContain('ghs_ephemeral_token_value_12345');

      const cfgLines = readFileSync(dockerCfgLog, 'utf-8').trim().split('\n');
      expect(cfgLines).toHaveLength(4);
      const loginCfg = /^login config=(\S+) token=ghs_ephemeral_token_value_12345$/.exec(cfgLines[0])?.[1];
      expect(loginCfg).toBeTruthy();
      expect(loginCfg).not.toBe(attackerDockerCfg);
      expect(cfgLines[1]).toContain(`pull config=${loginCfg} `);
      expect(cfgLines[2]).toContain(`pull config=${loginCfg} `);
      expect(cfgLines[3]).toBe(`logout config=${loginCfg}`);
      expect(existsSync(loginCfg!)).toBe(false);
      expect(calls().find((call) => call.startsWith('docker login'))).toBe('docker login ghcr.io --username AquilaXk --password-stdin');

      // Pull failure must also remove the ephemeral DOCKER_CONFIG directory via EXIT trap.
      writeFileSync(dockerCfgLog, '');
      const pullFail = runSudo(['deploy', ref('2')], {
        GHCR_TOKEN_FILE: tokenFile,
        GHCR_USERNAME: 'AquilaXk',
        STUB_DOCKER_CONFIG_LOG: dockerCfgLog,
        STUB_FAIL_PULL: '1',
        STUB_USER_OWNED_PATH_2: tokenFile,
      });
      expect(pullFail.status).toBe(1);
      const failLoginCfg = /^login config=(\S+) /.exec(readFileSync(dockerCfgLog, 'utf-8').trim().split('\n')[0])?.[1];
      expect(failLoginCfg).toBeTruthy();
      expect(existsSync(failLoginCfg!)).toBe(false);

      // SIGTERM during a long docker pull must interrupt immediately and remove both DOCKER_CONFIG and FILTERED_ENV.
      const cancelTmp = path.join(realSandbox, 'cancel-tmp');
      mkdirSync(cancelTmp, { mode: 0o700 });
      writeFileSync(dockerCfgLog, '');
      const hangMark = path.join(realSandbox, 'pull-hang.pid');
      const cancelEnv: Record<string, string> = {
        HOME: process.env.HOME ?? '',
        TMPDIR: cancelTmp,
        ...hostEnv({
          EASYCONVERT_HOME: sudoHome,
          ENV_FILE: sudoEnvFile,
          SUDO_USER: 'easyconvert-deploy',
          SUDO_UID: '1000',
          STUB_SANDBOX_ROOT: realSandbox,
          STUB_USER_OWNED_PATH: sudoEnvFile,
          STUB_USER_OWNED_PATH_2: tokenFile,
          GHCR_TOKEN_FILE: tokenFile,
          GHCR_USERNAME: 'AquilaXk',
          STUB_DOCKER_CONFIG_LOG: dockerCfgLog,
          STUB_HANG_PULL: '1',
          STUB_HANG_MARK: hangMark,
        }),
        PATH: `${sudoBin}:${bin}:${process.env.PATH ?? ''}`,
      };
      delete cancelEnv.SOURCE_DIR;
      const proc = spawn('bash', [sudoScript, 'deploy', ref('3')], {
        env: cancelEnv as unknown as NodeJS.ProcessEnv,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let cancelStderr = '';
      proc.stderr.on('data', (chunk: Buffer) => { cancelStderr += chunk.toString(); });
      const exited = new Promise<number | null>((resolve) => proc.on('exit', (code) => resolve(code)));
      try {
        const deadline = Date.now() + 10_000;
        while (!existsSync(hangMark) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
        expect(existsSync(hangMark), `docker pull stub never started: ${cancelStderr}`).toBe(true);
        const pullPid = Number(readFileSync(hangMark, 'utf-8').trim());
        const PULL_CANCEL_HANG_GUARD_MS = 10_000;
        const started = Date.now();
        proc.kill('SIGTERM');
        const code = await Promise.race([exited, new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), PULL_CANCEL_HANG_GUARD_MS))]);
        expect(code).toBe(130);
        expect(Date.now() - started).toBeLessThan(PULL_CANCEL_HANG_GUARD_MS);
        expect(await goneWithin(pullPid)).toBe(true);
        const cancelLoginCfg = /^login config=(\S+) /.exec(readFileSync(dockerCfgLog, 'utf-8').trim().split('\n')[0])?.[1];
        expect(cancelLoginCfg).toBeTruthy();
        expect(existsSync(cancelLoginCfg!)).toBe(false);
        expect(readdirSync(cancelTmp)).toEqual([]);
      } finally {
        if (existsSync(hangMark)) { try { process.kill(Number(readFileSync(hangMark, 'utf-8').trim()), 'SIGKILL'); } catch { /* ended */ } }
        proc.kill('SIGKILL');
      }
    });

    it('refuses unsafe GHCR_TOKEN_FILE (mode, owner, multiline, blank, oversized, NUL bytes), invalid GHCR_USERNAME, and wide ENV_FILE', () => {
      const tokenFile = path.join(realSandbox, 'ghcr.token');
      writeFileSync(tokenFile, 'ghs_valid_token\n');
      chmodSync(tokenFile, 0o600);
      const tokenEnv = { GHCR_TOKEN_FILE: tokenFile, GHCR_USERNAME: 'AquilaXk', STUB_USER_OWNED_PATH_2: tokenFile };

      writeFileSync(log, '');
      chmodSync(tokenFile, 0o644);
      const wideToken = runSudo(['deploy', ref('3')], tokenEnv);
      chmodSync(tokenFile, 0o600);
      expect(wideToken.status).toBe(1);
      expect(wideToken.stderr).toContain('GHCR_TOKEN_FILE must not be group/world readable or writable under sudo (found mode 644)');

      const rootToken = path.join(realSandbox, 'root.token');
      writeFileSync(rootToken, 'ghs_root_owned\n');
      chmodSync(rootToken, 0o600);
      const wrongOwnerToken = runSudo(['deploy', ref('3')], { GHCR_TOKEN_FILE: rootToken, GHCR_USERNAME: 'AquilaXk' });
      expect(wrongOwnerToken.status).toBe(1);
      expect(wrongOwnerToken.stderr).toContain('GHCR_TOKEN_FILE must be owned by the invoking user (uid 1000, found uid 0)');

      writeFileSync(tokenFile, 'line1\nline2\n');
      const multilineToken = runSudo(['deploy', ref('3')], tokenEnv);
      expect(multilineToken.status).toBe(1);
      expect(multilineToken.stderr).toContain('GHCR_TOKEN_FILE must contain a single-line token');

      writeFileSync(tokenFile, '   \n');
      const blankToken = runSudo(['deploy', ref('3')], tokenEnv);
      expect(blankToken.status).toBe(1);
      expect(blankToken.stderr).toContain('GHCR_TOKEN_FILE must contain a valid non-empty registry token');

      // Oversized token file (>4096 bytes) and embedded NUL bytes must fail closed.
      writeFileSync(tokenFile, `${'a'.repeat(5000)}\n`);
      const hugeToken = runSudo(['deploy', ref('3')], tokenEnv);
      expect(hugeToken.status).toBe(1);
      expect(hugeToken.stderr).toContain('GHCR_TOKEN_FILE must contain a valid non-empty registry token');

      writeFileSync(tokenFile, Buffer.from('ghs_abc\0def\n'));
      const nulToken = runSudo(['deploy', ref('3')], tokenEnv);
      expect(nulToken.status).toBe(1);
      expect(nulToken.stderr).toContain('GHCR_TOKEN_FILE must contain a valid non-empty registry token');

      writeFileSync(tokenFile, 'ghs_valid_token\n');
      const badUser = runSudo(['deploy', ref('3')], { ...tokenEnv, GHCR_USERNAME: '--evil-flag' });
      expect(badUser.status).toBe(1);
      expect(badUser.stderr).toContain('GHCR_USERNAME is invalid');

      // Group/world-readable ENV_FILE (0644) must also be refused under sudo.
      chmodSync(sudoEnvFile, 0o644);
      const wideEnv = runSudo(['deploy', ref('3')]);
      chmodSync(sudoEnvFile, 0o600);
      expect(wideEnv.status).toBe(1);
      expect(wideEnv.stderr).toContain('ENV_FILE must not be group/world readable or writable under sudo (found mode 644)');

      expect(calls().filter((call) => call.startsWith('docker login') || call.startsWith('docker pull'))).toEqual([]);
    });

    it('stages root-owned manifests via stage (preserving existing current/previous links) and detects drift via check-staged', () => {
      const stageHome = path.join(realSandbox, 'staged-home');
      const existingPrev = path.join(stageHome, 'releases', '20261201T000000Z-prev');
      const existingCurr = path.join(stageHome, 'releases', '20261202T000000Z-curr');
      mkdirSync(existingPrev, { recursive: true, mode: 0o755 });
      mkdirSync(existingCurr, { recursive: true, mode: 0o755 });
      symlinkSync(existingPrev, path.join(stageHome, 'previous'));
      symlinkSync(existingCurr, path.join(stageHome, 'current'));

      // Unprivileged user (without root id stub) is refused by stage.
      const nonRootStage = run(['stage', ROOT], { env: { EASYCONVERT_HOME: stageHome } });
      expect(nonRootStage.status).toBe(1);
      expect(nonRootStage.stderr).toContain('stage must be run as root');

      // Runner user (SUDO_USER=easyconvert-deploy) is refused by stage, even from the installed $HOME_DIR/bin/deploy.sh path
      // and with a user-owned checkout, so it cannot overwrite the sudoers-permitted deploy.sh as root.
      const runnerStage = runSudo(['stage', ROOT], { EASYCONVERT_HOME: stageHome }, { scriptPath: SCRIPT });
      expect(runnerStage.status).toBe(1);
      expect(runnerStage.stderr).toContain('easyconvert-deploy is not permitted to stage root-owned manifests');
      const runnerStageFromInstalled = runSudo(['stage', ROOT], { EASYCONVERT_HOME: sudoHome });
      expect(runnerStageFromInstalled.status).toBe(1);
      expect(runnerStageFromInstalled.stderr).toContain('easyconvert-deploy is not permitted to stage root-owned manifests');

      // Interactive root operator (SUDO_USER=ubuntu) succeeds while preserving existing current/previous links.
      const operatorStage = runSudo(['stage', ROOT], { EASYCONVERT_HOME: stageHome, SUDO_USER: 'ubuntu' }, { scriptPath: SCRIPT });
      expect(operatorStage.status, operatorStage.stderr).toBe(0);
      expect(readlinkSync(path.join(stageHome, 'current'))).toBe(existingCurr);
      expect(readlinkSync(path.join(stageHome, 'previous'))).toBe(existingPrev);
      expect(statSync(path.join(stageHome, 'bin', 'deploy.sh')).mode & 0o777).toBe(0o755);
      expect(statSync(path.join(stageHome, 'bin', 'env-allowlist.txt')).mode & 0o777).toBe(0o644);
      expect(statSync(path.join(stageHome, 'source', 'docker-compose.prod.yml')).mode & 0o777).toBe(0o644);

      // Unprivileged check-staged passes immediately after stage.
      const checkOk = run(['check-staged', ROOT], { env: { EASYCONVERT_HOME: stageHome } });
      expect(checkOk.status, checkOk.stderr).toBe(0);

      // Modifying any staged manifest causes check-staged to fail closed naming the exact file.
      const stagedCompose = path.join(stageHome, 'source', 'docker-compose.prod.yml');
      writeFileSync(stagedCompose, `${readFileSync(stagedCompose, 'utf-8')}\n# drift\n`);
      const checkDrifted = run(['check-staged', ROOT], { env: { EASYCONVERT_HOME: stageHome } });
      expect(checkDrifted.status).toBe(1);
      expect(checkDrifted.stderr).toContain(`staged manifest drift: ${stagedCompose}`);
      expect(checkDrifted.stderr).toContain('sudo bash deploy/oci/deploy.sh stage');

      // Symlinking a staged script also fails check-staged.
      copyFileSync(path.join(ROOT, 'docker-compose.prod.yml'), stagedCompose);
      const stagedAllowlist = path.join(stageHome, 'bin', 'env-allowlist.txt');
      rmSync(stagedAllowlist);
      symlinkSync(path.join(ROOT, 'deploy', 'oci', 'env-allowlist.txt'), stagedAllowlist);
      const checkSymlink = run(['check-staged', ROOT], { env: { EASYCONVERT_HOME: stageHome } });
      expect(checkSymlink.status).toBe(1);
      expect(checkSymlink.stderr).toContain(`staged manifest drift: ${stagedAllowlist}`);
    });
  });
});

describe('operations document and policy entry', () => {
  const doc = read('docs/deploy-oci.md');
  const policyIndex = read('docs/policy-decisions.md');
  const policy = read('docs/policy-decisions/001-199.md');

  it('has the sections QA needs, and links the issues it updates', () => {
    for (const heading of ['## First-time setup', '## Capacity budget', '## Delete on delivery', '## Rolling back', '## Scaling later', '## Cost']) {
      expect(doc).toContain(heading);
    }
    for (const issue of ['#900', '#564', '#691', '#665']) expect(doc).toContain(issue);
  });

  it('writes no secret value and no key material', () => {
    expect(doc).not.toMatch(/-----BEGIN/);
    expect(doc).not.toMatch(/(?:SECRET|PASSWORD|KEK|PEPPER)=[A-Za-z0-9+/]{12,}/);
  });

  it('names each file that the document tells the operator to install', () => {
    for (const file of ['deploy/oci/nginx-easyconvert.conf', 'deploy/oci/apparmor-easyconvert', 'deploy/oci/deploy.sh', 'deploy/oci/env-allowlist.txt']) {
      expect(doc).toContain(file);
      expect(existsSync(path.join(ROOT, file)), file).toBe(true);
    }
  });

  it('tells the operator to load the AppArmor profile and check it, and installs no rotation of its own for the edge log', () => {
    expect(doc).toContain('sudo apparmor_parser -r -W /etc/apparmor.d/easyconvert');
    expect(doc).toContain('aa-status');
    expect(doc).not.toMatch(/\/etc\/logrotate\.d\/easyconvert/);
  });

  it('states what was measured on the host about the profile and does not claim that the default profile fails', () => {
    for (const text of [doc, policy.slice(policy.indexOf('## 122.'))]) {
      expect(text).not.toMatch(/must fail with `Permission denied`/);
      expect(text).not.toMatch(/every conversion would fail\./);
    }
    expect(doc).toContain('works in a container under both `docker-default` and `easyconvert`');
    expect(doc).toContain("docker inspect --format '{{.AppArmorProfile}}'");
    expect(doc).toContain('posix_mqueue');
    expect(doc).toContain('userns_create');
  });

  it('names the repair after an interrupted deploy, the residual trust of the docker-group runner and the limits of the public log and the edge log', () => {
    expect(doc).toContain('deploy.sh reconcile');
    expect(doc).toContain('`deploy.sh reconcile` at minute 15');
    expect(doc).toContain('/opt/easyconvert/bin/deploy.sh hold');
    expect(doc).toContain('deploy.sh release');
    expect(doc).not.toMatch(/deploy again the ref of the `current` release/);
    expect(doc).toContain('Residual trust');
    expect(doc).toContain('#761');
    expect(doc).toContain('sets no size limit');
    expect(doc).toContain('no check proves it');
  });

  it('points to the five retention settings and their policy entry as read by the application, and no longer calls delete on delivery the next pull request', () => {
    for (const text of [doc, policy.slice(policy.indexOf('## 122.'))]) {
      for (const name of RETENTION_SETTINGS) expect(text, name).toContain(name);
      expect(text).toContain('since PR #919');
      expect(text).not.toMatch(/next pull request|until it is merged|take effect with/);
    }
  });

  it('writes the versioning rule in entry 122 and the release documents it names', () => {
    const entry = policy.slice(policy.indexOf('## 122.'));
    for (const text of ['One version per production deploy, never one per pull request', '`0.y.z`', '`v0.1.0`', 'pre-release', '`1.0.0`', 'semver.org/spec/v2.0.0.html', 'keepachangelog.com/en/1.1.0/']) {
      expect(entry, text).toContain(text);
    }
    const changelog = read('CHANGELOG.md');
    expect(changelog).toContain('keepachangelog.com/en/1.1.0/');
    expect(changelog).toContain('semver.org/spec/v2.0.0.html');
    const unreleasedStart = changelog.indexOf('## [Unreleased]');
    const unreleasedBody = changelog.slice(unreleasedStart + '## [Unreleased]'.length);
    const nextSection = unreleasedBody.search(/^## \[/m);
    const unreleased = changelog.slice(unreleasedStart, nextSection === -1 ? undefined : unreleasedStart + '## [Unreleased]'.length + nextSection);
    expect([...unreleased.matchAll(/^### (.+)$/gm)].map((match) => match[1])).toEqual(['Added', 'Changed', 'Fixed', 'Security']);
    // A release gets a short hand-written note, not a template (entry 190).
    expect(existsSync(path.join(ROOT, '.github', 'RELEASE_TEMPLATE.md'))).toBe(false);
  });

  it('records the hosting and storage decision as entry 122', () => {
    expect(policy).toMatch(/^## 122\. /m);
    expect(policyIndex).toMatch(/^122\. \[/m);
  });
});

describe('boot-web-image.sh against stand-ins for docker and curl', { timeout: 30_000 }, () => {
  const HOST_PORT = '49153';
  const sandboxes: string[] = [];
  let bin: string;
  let log: string;

  beforeEach(() => {
    const sandbox = mkdtempSync(path.join(tmpdir(), 'boot-web-image-'));
    sandboxes.push(sandbox);
    bin = path.join(sandbox, 'bin');
    log = path.join(sandbox, 'calls.log');
    mkdirSync(bin);
    writeFileSync(log, '');
    const stub = (name: string, body: string): void => {
      writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
      chmodSync(path.join(bin, name), 0o755);
    };
    stub(
      'docker',
      `echo "docker $*" >> "$STUB_LOG"
case "$1" in
  run) [ -n "\${STUB_RUN_FAIL:-}" ] && exit 125; exit 0 ;;
  port) [ -n "\${STUB_EXITED:-}" ] && { echo "Error: No public port '3000/tcp' published" >&2; exit 1; }; echo "127.0.0.1:${HOST_PORT}" ;;
  inspect) case "$*" in *State.Running*) [ -n "\${STUB_EXITED:-}" ] && echo false || echo true ;; *ExitCode*) echo 137 ;; esac ;;
  logs) echo 'the log of the container' ;;
  rm) exit 0 ;;
esac`
    );
    stub('curl', 'echo "curl $*" >> "$STUB_LOG"; printf \'%s\' "${STUB_STATUS:-200}"');
    stub('sleep', 'exit 0');
    stub(
      'node',
      `echo "node $*" >> "$STUB_LOG"
case "$1" in
  *check-served-alternates*) echo "APP_ORIGIN=\${APP_ORIGIN:-} for the alternates" >> "$STUB_LOG"; exit "\${STUB_ALTERNATES_EXIT:-0}" ;;
  *) exit "\${STUB_PAGES_EXIT:-0}" ;;
esac`
    );
  });

  afterAll(() => {
    for (const dir of sandboxes) rmSync(dir, { recursive: true, force: true });
  });

  const boot = (env: Record<string, string> = {}) =>
    spawnSync('bash', [path.join(ROOT, 'scripts', 'boot-web-image.sh'), 'img:tag'], {
      encoding: 'utf-8',
      env: { PATH: `${bin}:${process.env.PATH ?? ''}`, STUB_LOG: log, BOOT_CHECK_ATTEMPTS: '3', ...env } as unknown as NodeJS.ProcessEnv,
    });
  const calls = (): string[] => readFileSync(log, 'utf-8').split('\n').filter(Boolean);
  const removed = () => calls().some((call) => /^docker rm -f easyconvert-boot-check-\d+$/.test(call));

  it('passes when the home page answers 200 on the port Docker chose on the loopback address, and removes the container', () => {
    const result = boot();

    expect(result.status, result.stderr).toBe(0);
    expect(calls().find((call) => call.startsWith('docker run'))).toContain('--publish 127.0.0.1::3000 ');
    expect(calls().find((call) => call.startsWith('curl'))).toContain(`http://127.0.0.1:${HOST_PORT}/`);
    expect(removed()).toBe(true);
  });

  it('then asks the same server for pages that exist and paths that do not, and fails, removing the container, when that check fails', () => {
    const passed = boot();
    expect(calls().find((call) => call.startsWith('node'))).toBe(`node ${path.join(ROOT, 'scripts', 'check-built-statuses.mjs')} http://127.0.0.1:${HOST_PORT}`);
    expect(passed.status, passed.stderr).toBe(0);

    const failed = boot({ STUB_PAGES_EXIT: '1' });
    expect(failed.status).not.toBe(0);
    expect(failed.stderr).toContain('the log of the container');
    expect(removed()).toBe(true);
  });

  it('gives the container a public origin and then requires the pages it serves to name canonical and hreflang URLs on it', () => {
    const origin = 'https://boot-check.example.test';
    const passed = boot();
    expect(passed.status, passed.stderr).toBe(0);
    expect(calls().find((call) => call.startsWith('docker run'))).toContain(`--env APP_ORIGIN=${origin} `);
    const nodeCalls = calls().filter((call) => call.startsWith('node'));
    expect(nodeCalls).toEqual([
      `node ${path.join(ROOT, 'scripts', 'check-built-statuses.mjs')} http://127.0.0.1:${HOST_PORT}`,
      `node ${path.join(ROOT, 'scripts', 'check-served-alternates.mjs')} http://127.0.0.1:${HOST_PORT}`,
    ]);
    expect(calls()).toContain('APP_ORIGIN=' + origin + ' for the alternates');
  });

  it('fails, with the log of the container and removing it, when a page does not name absolute canonical and hreflang URLs', () => {
    const failed = boot({ STUB_ALTERNATES_EXIT: '1' });

    expect(failed.status).not.toBe(0);
    expect(failed.stderr).toContain('did not name absolute canonical and hreflang URLs on https://boot-check.example.test');
    expect(failed.stderr).toContain('the log of the container');
    expect(removed()).toBe(true);
  });

  it('does not ask for the alternates when the statuses check failed, and runs no page check when the home page does not answer 200', () => {
    boot({ STUB_PAGES_EXIT: '1' });
    expect(calls().filter((call) => call.startsWith('node'))).toHaveLength(1);

    writeFileSync(log, '');
    boot({ STUB_STATUS: '500' });
    expect(calls().some((call) => call.startsWith('node'))).toBe(false);
  });

  it.each([
    ['the home page answers 500', { STUB_STATUS: '500' }],
    ['the home page answers a redirect', { STUB_STATUS: '301' }],
    ['the container exited', { STUB_EXITED: '1' }],
    ['the container could not be started', { STUB_RUN_FAIL: '1' }],
  ])('fails when %s, and removes the container', (_label, env) => {
    const result = boot(env);

    expect(result.status).not.toBe(0);
    expect(removed()).toBe(true);
  });

  it('reports the exit code and the log of a container that exited before Docker could name its port', () => {
    const result = boot({ STUB_EXITED: '1' });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('exited before it answered (exit code 137)');
    expect(result.stderr).toContain('the log of the container');
  });

  it.each(['0', 'many'])('refuses %j attempts before it starts anything', (attempts) => {
    const result = boot({ BOOT_CHECK_ATTEMPTS: attempts });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('BOOT_CHECK_ATTEMPTS must be a whole number of at least 1');
    expect(calls().some((call) => call.startsWith('docker run'))).toBe(false);
  });
});

describe('verify-worker-image-hardening.sh against stand-ins for docker', { timeout: 30_000 }, () => {
  const sandboxes: string[] = [];
  let bin: string;
  let log: string;

  beforeEach(() => {
    const sandbox = mkdtempSync(path.join(tmpdir(), 'verify-worker-hardening-'));
    sandboxes.push(sandbox);
    bin = path.join(sandbox, 'bin');
    log = path.join(sandbox, 'calls.log');
    mkdirSync(bin);
    writeFileSync(log, '');
    const stub = (name: string, body: string): void => {
      writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
      chmodSync(path.join(bin, name), 0o755);
    };
    stub(
      'docker',
      `echo "docker $*" >> "$STUB_LOG"
case "$1" in
  network) exit 0 ;;
  run)
    case "$*" in
      *redis-server*) exit 0 ;;
      */verify.sh*) [ -n "\${STUB_VERIFY_FAIL:-}" ] && exit 1; exit 0 ;;
    esac ;;
  exec) printf 'PONG\\n' ;;
  inspect)
    case "$*" in
      *State.Running*) [ -n "\${STUB_REDIS_DEAD:-}" ] && echo false || echo true ;;
      *ExitCode*) echo 1 ;;
      *IPAddress*) echo '172.30.0.2' ;;
    esac ;;
  logs) echo 'redis log' ;;
  rm) exit 0 ;;
esac`
    );
    stub('sleep', 'exit 0');
  });

  afterAll(() => {
    for (const dir of sandboxes) rmSync(dir, { recursive: true, force: true });
  });

  const runVerify = (env: Record<string, string> = {}) =>
    spawnSync('bash', [path.join(ROOT, 'scripts', 'verify-worker-image-hardening.sh'), 'img:arm64'], {
      encoding: 'utf-8',
      env: { PATH: `${bin}:${process.env.PATH ?? ''}`, STUB_LOG: log, VERIFY_ATTEMPTS: '3', ...env } as unknown as NodeJS.ProcessEnv,
    });
  const calls = (): string[] => readFileSync(log, 'utf-8').split('\n').filter(Boolean);
  const cleanedUp = () =>
    calls().some((call) => /^docker rm -f easyconvert-worker-verify-redis-\d+$/.test(call)) &&
    calls().some((call) => /^docker network rm easyconvert-worker-verify-\d+$/.test(call));

  it('passes with production hardening flags and cleans up Redis and network', () => {
    const result = runVerify();

    expect(result.status, result.stderr).toBe(0);
    const redisRun = calls().find((call) => call.startsWith('docker run') && call.includes('redis-server'));
    expect(redisRun).toContain('--user 999:1000');
    expect(redisRun).toContain('--tmpfs /tmp:size=16m,noexec,nosuid,nodev,uid=999,gid=1000,mode=0700');
    const workerRun = calls().find((call) => call.startsWith('docker run') && call.includes('/verify.sh'));
    expect(workerRun).toContain('--read-only');
    expect(workerRun).toContain('--cap-drop ALL');
    expect(workerRun).toContain('--user 10001:10001');
    expect(workerRun).toContain('--security-opt no-new-privileges:true');
    expect(workerRun).toContain('seccomp=');
    expect(workerRun).toContain('/tmp:rw,noexec,nosuid,nodev,size=1g,uid=10001,gid=10001,mode=0750');
    expect(workerRun).toContain('VERIFY_REDIS_HOST=172.30.0.2');
    expect(workerRun).toContain('VERIFY_LIBREOFFICE=1');
    expect(cleanedUp()).toBe(true);
  });

  it('fails and cleans up Redis and network when the in-container check or Redis fails', () => {
    expect(runVerify({ STUB_VERIFY_FAIL: '1' }).status).not.toBe(0);
    expect(cleanedUp()).toBe(true);

    writeFileSync(log, '');
    const deadRedis = runVerify({ STUB_REDIS_DEAD: '1' });
    expect(deadRedis.status).not.toBe(0);
    expect(deadRedis.stderr).toContain('redis log');
    expect(cleanedUp()).toBe(true);
  });

  it.each(['0', 'many'])('refuses invalid VERIFY_ATTEMPTS %j before calling docker', (attempts) => {
    const result = runVerify({ VERIFY_ATTEMPTS: attempts });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('VERIFY_ATTEMPTS must be a whole number');
    expect(calls()).toEqual([]);
  });

  it('refuses invalid VERIFY_LIBREOFFICE values before calling docker', () => {
    const result = runVerify({ VERIFY_LIBREOFFICE: 'yes' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('VERIFY_LIBREOFFICE must be 0 or 1');
    expect(calls()).toEqual([]);
  });
});

describe('deploy/oci/docker-user-firewall.sh against stateful iptables stand-ins', () => {
  const sandboxes: string[] = [];
  let binDir: string;
  let v4State: string;
  let v6State: string;
  let opLog: string;

  const makeIptablesStub = (name: string, stateFile: string) => {
    const file = path.join(binDir, name);
    writeFileSync(
      file,
      `#!/usr/bin/env bash
set -euo pipefail
STATE_BASE=${JSON.stringify(stateFile)}
LOG=${JSON.stringify(opLog)}
TOOL=${JSON.stringify(name)}
while [ "\${1:-}" = "-w" ]; do shift 2; done
action="\${1:-}"
chain="\${2:-}"
shift 2 || exit 2
case "$chain" in DOCKER-USER) STATE="$STATE_BASE" ;; INPUT) STATE="$STATE_BASE.input" ;; *) exit 2 ;; esac
canonical() {
  local s="$*"
  s="\${s//ESTABLISHED,RELATED/RELATED,ESTABLISHED}"
  printf '%s' "$s" | sed -E 's/--comment ([^" ]+)/--comment "\\1"/g'
}
case "$action" in
  -S)
    if [ "$chain" = "INPUT" ]; then printf '%s\\n' '-P INPUT ACCEPT'; else printf '%s\\n' '-N DOCKER-USER'; fi
    while IFS= read -r l; do [ -n "$l" ] && printf -- '-A %s %s\\n' "$chain" "$l"; done < "$STATE"
    ;;
  -C)
    target="$(canonical "$*")"
    grep -Fxq -- "$target" "$STATE"
    ;;
  -I)
    pos="$1"; shift
    rule="$(canonical "$*")"
    printf '%s -I %s %s %s\\n' "$TOOL" "$chain" "$pos" "$rule" >> "$LOG"
    awk -v p="$pos" -v r="$rule" 'BEGIN{i=0} {i++; if(i==p) print r; print} END{if(p>i) print r}' "$STATE" > "$STATE.tmp"
    mv "$STATE.tmp" "$STATE"
    ;;
  -D)
    pos="$1"
    printf '%s -D %s\\n' "$TOOL" "$pos" >> "$LOG"
    awk -v p="$pos" 'NR != p { print }' "$STATE" > "$STATE.tmp"
    mv "$STATE.tmp" "$STATE"
    ;;
  *) exit 2 ;;
esac
`
    );
    chmodSync(file, 0o755);
  };

  beforeEach(() => {
    const dir = mkdtempSync(path.join(tmpdir(), 'easyconvert-fw-test-'));
    sandboxes.push(dir);
    binDir = path.join(dir, 'bin');
    v4State = path.join(dir, 'v4.rules');
    v6State = path.join(dir, 'v6.rules');
    opLog = path.join(dir, 'ops.log');
    mkdirSync(binDir, { recursive: true });
    writeFileSync(v4State, '-j RETURN\n');
    writeFileSync(v6State, '-j RETURN\n');
    for (const state of [v4State, v6State]) {
      writeFileSync(`${state}.input`, '-m state --state RELATED,ESTABLISHED -j ACCEPT\n-p tcp -m state --state NEW -m tcp --dport 22 -j ACCEPT\n-j REJECT --reject-with icmp-host-prohibited\n');
    }
    writeFileSync(opLog, '');
    makeIptablesStub('iptables', v4State);
    makeIptablesStub('ip6tables', v6State);
  });

  afterAll(() => {
    for (const dir of sandboxes) rmSync(dir, { recursive: true, force: true });
  });

  const runFw = (mode: string, extraEnv: Record<string, string> = {}) =>
    spawnSync('bash', [path.join(ROOT, 'deploy', 'oci', 'docker-user-firewall.sh'), mode], {
      encoding: 'utf-8',
      env: { PATH: `${binDir}:${process.env.PATH ?? ''}`, ...extraEnv } as unknown as NodeJS.ProcessEnv,
    });

  it('installs ordered IMDS, return-traffic, and bidirectional sibling rules idempotently and repairs misordered or stale rules', () => {
    const before = runFw('--check');
    expect(before.status).toBe(1);
    expect(before.stderr).toContain('missing: iptables DOCKER-USER');

    const applied = runFw('--apply');
    expect(applied.status, applied.stderr).toBe(0);

    const v4Lines = readFileSync(v4State, 'utf8').split('\n').filter(Boolean);
    expect(v4Lines[0]).toContain('-d 169.254.169.254/32');
    expect(v4Lines[0]).toContain('-j DROP');
    expect(v4Lines[1]).toContain('-s 172.30.240.0/24 -m conntrack --ctstate RELATED,ESTABLISHED');
    expect(v4Lines[1]).toContain('-j RETURN');
    expect(v4Lines[2]).toContain('-d 172.30.240.0/24 -m conntrack --ctstate RELATED,ESTABLISHED');
    expect(v4Lines[2]).toContain('-j RETURN');
    expect(v4Lines.some((l) => l.includes('-s 172.30.240.0/24 -d 172.16.0.0/12') && l.includes('-j DROP'))).toBe(true);
    expect(v4Lines.some((l) => l.includes('-s 10.0.0.0/8 -d 172.30.240.0/24') && l.includes('-j DROP'))).toBe(true);
    expect(v4Lines[v4Lines.length - 1]).toBe('-j RETURN');
    expect(readFileSync(v6State, 'utf8')).toContain('-d fd00:c1::a9fe:a9fe/128');

    // Containers reach no host port: replies on a bridge pass, everything else from a bridge is dropped ahead of the host's SSH rule.
    for (const state of [v4State, v6State]) {
      const input = readFileSync(`${state}.input`, 'utf8').split('\n').filter(Boolean);
      expect(input[0]).toContain('-i br-+ -m conntrack --ctstate RELATED,ESTABLISHED');
      expect(input[0]).toContain('-j ACCEPT');
      expect(input[1]).toContain('-i br-+');
      expect(input[1]).toContain('easyconvert-host-input-drop');
      expect(input[1]).toContain('-j DROP');
      expect(input.slice(2)).toEqual([
        '-m state --state RELATED,ESTABLISHED -j ACCEPT',
        '-p tcp -m state --state NEW -m tcp --dport 22 -j ACCEPT',
        '-j REJECT --reject-with icmp-host-prohibited',
      ]);
    }

    const after = runFw('--check');
    expect(after.status, after.stderr).toBe(0);

    // Second --apply must be a pure no-op.
    writeFileSync(opLog, '');
    expect(runFw('--apply').status).toBe(0);
    expect(readFileSync(opLog, 'utf8')).toBe('');

    // Reversing DROP before ESTABLISHED,RELATED RETURN must fail --check and be repaired by --apply without stale leftovers.
    const misordered = [v4Lines[3], v4Lines[0], v4Lines[1], v4Lines[2], ...v4Lines.slice(4)];
    writeFileSync(v4State, misordered.join('\n') + '\n');
    const badCheck = runFw('--check');
    expect(badCheck.status).toBe(1);
    expect(badCheck.stderr).toContain('misordered:');

    const repaired = runFw('--apply');
    expect(repaired.status, repaired.stderr).toBe(0);
    expect(runFw('--check').status).toBe(0);
    const repairedLines = readFileSync(v4State, 'utf8').split('\n').filter(Boolean);
    expect(repairedLines).toEqual(v4Lines);
  }, 15_000);

  it('ignores EASYCONVERT_EGRESS_SUBNET and EGRESS_SUBNET from the environment and enforces the compose egress literal', () => {
    const composeEgressSubnet = compose.networks.egress.ipam?.config?.[0]?.subnet;
    expect(composeEgressSubnet).toBe('172.30.240.0/24');
    expect(read('deploy/oci/docker-user-firewall.sh')).not.toContain('EASYCONVERT_EGRESS_SUBNET');

    const hostileEnv = { EASYCONVERT_EGRESS_SUBNET: '10.99.0.0/24', EGRESS_SUBNET: '10.98.0.0/24' };
    const applied = runFw('--apply', hostileEnv);
    expect(applied.status, applied.stderr).toBe(0);
    const v4Text = readFileSync(v4State, 'utf8');
    expect(v4Text).not.toContain('10.99.0.0/24');
    expect(v4Text).not.toContain('10.98.0.0/24');
    expect(v4Text).toContain(`-s ${composeEgressSubnet} -m conntrack --ctstate RELATED,ESTABLISHED`);
    expect(v4Text).toContain(`-s ${composeEgressSubnet} -d 172.16.0.0/12`);

    const checked = runFw('--check', hostileEnv);
    expect(checked.status, checked.stderr).toBe(0);
  }, 15_000);
});
