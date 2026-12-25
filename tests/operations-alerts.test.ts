import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { instruments } from '../src/lib/metrics/instruments';

const ROOT = path.resolve(__dirname, '..');
const read = (file: string): string => readFileSync(path.join(ROOT, file), 'utf-8');

interface AlertRule {
  alert: string;
  expr: string;
  for: string;
  labels: Record<string, string>;
  annotations: {
    summary: string;
    description: string;
    runbook: string;
  };
}

interface AlertRuleGroup {
  name: string;
  interval?: string;
  rules: AlertRule[];
}

interface AlertRulesDocument {
  groups: AlertRuleGroup[];
}

const normalizePromql = (expr: string): string => expr.replace(/\s+/g, ' ').trim();

describe('deploy/oci/prometheus-alerts.yml and runbook links', () => {
  const doc = parse(read('deploy/oci/prometheus-alerts.yml')) as AlertRulesDocument;
  const group = doc.groups.find((entry) => entry.name === 'easyconvert');
  const rulesByName = new Map((group?.rules ?? []).map((rule) => [rule.alert, rule]));

  it('defines the easyconvert rule group with the fifteen paging alerts', () => {
    expect(group).toBeDefined();
    expect(group?.rules.map((rule) => rule.alert)).toEqual([
      'EasyConvertErrorBudgetBurn',
      'EasyConvertQueueAgeHigh',
      'EasyConvertWorkerRestarts',
      'EasyConvertBillingUnmatched',
      'EasyConvertAuthMailBudgetWarning',
      'EasyConvertAuthMailBudgetReached',
      'EasyConvertRedisBackupFailed',
      'EasyConvertRedisBackupStale',
      'EasyConvertWebDown',
      'EasyConvertWebRestarts',
      'EasyConvertRedisDown',
      'EasyConvertRedisMemoryHigh',
      'EasyConvertRedisAofError',
      'EasyConvertHostDiskHigh',
      'EasyConvertClientErrorSpike',
    ]);
    for (const rule of group?.rules ?? []) {
      expect(rule.labels).toEqual({ severity: 'page' });
      expect(rule.annotations.summary.length).toBeGreaterThan(10);
      expect(rule.annotations.description.length).toBeGreaterThan(20);
    }
  });

  it('evaluates multi-window 14.4x error budget burn across HTTP requests and queue jobs by family', () => {
    const rule = rulesByName.get('EasyConvertErrorBudgetBurn');
    expect(rule).toBeDefined();
    expect(rule?.for).toBe('5m');
    expect(rule?.annotations.runbook).toBe('docs/operations/alerts.md#alert-error-budget-burn');
    expect(normalizePromql(rule?.expr ?? '')).toBe(
      normalizePromql(`(
        sum by (family) (
          increase(easyconvert_http_requests_total{outcome=~"failed|timed_out"}[1h])
          or increase(easyconvert_jobs_total{outcome=~"failed|timed_out"}[1h])
        )
        /
        clamp_min(
          sum by (family) (
            increase(easyconvert_http_requests_total{outcome=~"ok|failed|timed_out"}[1h])
            or increase(easyconvert_jobs_total{outcome=~"ok|failed|timed_out"}[1h])
          ),
          1
        ) > 0.072
        and
        sum by (family) (
          increase(easyconvert_http_requests_total{outcome=~"ok|failed|timed_out"}[1h])
          or increase(easyconvert_jobs_total{outcome=~"ok|failed|timed_out"}[1h])
        ) >= 20
        and
        sum by (family) (
          increase(easyconvert_http_requests_total{outcome=~"failed|timed_out"}[6h])
          or increase(easyconvert_jobs_total{outcome=~"failed|timed_out"}[6h])
        )
        /
        clamp_min(
          sum by (family) (
            increase(easyconvert_http_requests_total{outcome=~"ok|failed|timed_out"}[6h])
            or increase(easyconvert_jobs_total{outcome=~"ok|failed|timed_out"}[6h])
          ),
          1
        ) > 0.072
      )`)
    );
  });

  it('pages when the oldest waiting job in any queue exceeds 300s or no worker target is up', () => {
    const rule = rulesByName.get('EasyConvertQueueAgeHigh');
    expect(rule).toBeDefined();
    expect(rule?.for).toBe('5m');
    expect(rule?.annotations.runbook).toBe('docs/operations/alerts.md#alert-queue-age');
    expect(normalizePromql(rule?.expr ?? '')).toBe(
      normalizePromql(`
        max by (queue) (easyconvert_queue_oldest_waiting_age_seconds) > 300
        or max(up{job="easyconvert-worker"}) == 0
      `)
    );
  });

  it('pages when a worker restarts 3 or more times within 15 minutes', () => {
    const rule = rulesByName.get('EasyConvertWorkerRestarts');
    expect(rule).toBeDefined();
    expect(rule?.for).toBe('0m');
    expect(rule?.annotations.runbook).toBe('docs/operations/alerts.md#alert-worker-restarts');
    expect(normalizePromql(rule?.expr ?? '')).toBe(
      'changes(process_start_time_seconds{job="easyconvert-worker"}[15m]) >= 3'
    );
  });

  it('pages when a subscription change or a listed subscription belongs to no account', () => {
    const rule = rulesByName.get('EasyConvertBillingUnmatched');
    expect(rule).toBeDefined();
    expect(rule?.for).toBe('0m');
    expect(rule?.annotations.runbook).toBe('docs/operations/alerts.md#alert-billing-unmatched');
    expect(normalizePromql(rule?.expr ?? '')).toBe(
      'sum by (source, result) (increase(easyconvert_billing_events_total{result=~"unattributed|unknown_user"}[1h])) > 0'
    );
  });

  it('pages when the daily authentication mail budget reaches the warn threshold', () => {
    const rule = rulesByName.get('EasyConvertAuthMailBudgetWarning');
    expect(rule).toBeDefined();
    expect(rule?.for).toBe('0m');
    expect(rule?.annotations.runbook).toBe('docs/operations/alerts.md#alert-auth-mail-budget-warn');
    expect(normalizePromql(rule?.expr ?? '')).toBe(
      'sum by (level) (increase(easyconvert_auth_mail_budget_events_total{level="warn"}[1h])) > 0'
    );
  });

  it('pages when the daily authentication mail budget reaches verify_cap or hard_cap', () => {
    const rule = rulesByName.get('EasyConvertAuthMailBudgetReached');
    expect(rule).toBeDefined();
    expect(rule?.for).toBe('0m');
    expect(rule?.annotations.runbook).toBe('docs/operations/alerts.md#alert-auth-mail-budget');
    expect(normalizePromql(rule?.expr ?? '')).toBe(
      'sum by (level) (increase(easyconvert_auth_mail_budget_events_total{level=~"verify_cap|hard_cap"}[1h])) > 0'
    );
  });

  it('pages when a Redis backup run fails', () => {
    const rule = rulesByName.get('EasyConvertRedisBackupFailed');
    expect(rule).toBeDefined();
    expect(rule?.for).toBe('0m');
    expect(rule?.labels).toEqual({ severity: 'page' });
    expect(rule?.annotations.runbook).toBe('docs/operations/alerts.md#alert-redis-backup-failed');
    expect(normalizePromql(rule?.expr ?? '')).toBe(
      'max(easyconvert_redis_backup_last_run_success{job="easyconvert-redis-backup"}) == 0'
    );
  });

  it('pages when no successful encrypted off-host backup is younger than 7 hours or its metric is absent', () => {
    const rule = rulesByName.get('EasyConvertRedisBackupStale');
    expect(rule).toBeDefined();
    expect(rule?.for).toBe('5m');
    expect(rule?.labels).toEqual({ severity: 'page' });
    expect(rule?.annotations.runbook).toBe('docs/operations/alerts.md#alert-redis-backup-stale');
    expect(normalizePromql(rule?.expr ?? '')).toBe(
      normalizePromql(`
        time() - max(easyconvert_redis_backup_last_success_timestamp_seconds{job="easyconvert-redis-backup",target="offhost"}) > 25200
        or
        absent(easyconvert_redis_backup_last_success_timestamp_seconds{job="easyconvert-redis-backup",target="offhost"})
      `)
    );
  });

  it('pages when the web target is down or a web process restarts 3 or more times within 15 minutes', () => {
    const down = rulesByName.get('EasyConvertWebDown');
    expect(down).toBeDefined();
    expect(down?.for).toBe('1m');
    expect(down?.annotations.runbook).toBe('docs/operations/alerts.md#alert-web-down');
    expect(normalizePromql(down?.expr ?? '')).toBe(
      normalizePromql(`
        up{job="easyconvert-web"} == 0
        or
        absent(up{job="easyconvert-web"})
      `)
    );

    const restarts = rulesByName.get('EasyConvertWebRestarts');
    expect(restarts).toBeDefined();
    expect(restarts?.for).toBe('0m');
    expect(restarts?.annotations.runbook).toBe('docs/operations/alerts.md#alert-web-restarts');
    expect(normalizePromql(restarts?.expr ?? '')).toBe(
      'changes(process_start_time_seconds{job="easyconvert-web"}[15m]) >= 3'
    );
  });

  it('pages when Redis is unreachable or its memory stays above 85 percent of maxmemory', () => {
    const down = rulesByName.get('EasyConvertRedisDown');
    expect(down).toBeDefined();
    expect(down?.for).toBe('2m');
    expect(down?.annotations.runbook).toBe('docs/operations/alerts.md#alert-redis-down');
    expect(normalizePromql(down?.expr ?? '')).toBe(
      normalizePromql(`
        min(easyconvert_redis_up{job=~"easyconvert-web|easyconvert-worker"}) == 0
        or
        absent(easyconvert_redis_up{job=~"easyconvert-web|easyconvert-worker"})
      `)
    );

    const memory = rulesByName.get('EasyConvertRedisMemoryHigh');
    expect(memory).toBeDefined();
    expect(memory?.for).toBe('5m');
    expect(memory?.annotations.runbook).toBe('docs/operations/alerts.md#alert-redis-memory-high');
    expect(normalizePromql(memory?.expr ?? '')).toBe(
      normalizePromql(`
        (
          max by (role) (easyconvert_redis_used_memory_bytes{job=~"easyconvert-web|easyconvert-worker"})
          /
          clamp_min(max by (role) (easyconvert_redis_maxmemory_bytes{job=~"easyconvert-web|easyconvert-worker"}), 1)
        ) > 0.85
        and
        max by (role) (easyconvert_redis_maxmemory_bytes{job=~"easyconvert-web|easyconvert-worker"}) > 0
      `)
    );

    const aof = rulesByName.get('EasyConvertRedisAofError');
    expect(aof).toBeDefined();
    expect(aof?.for).toBe('1m');
    expect(aof?.annotations.runbook).toBe('docs/operations/alerts.md#alert-redis-aof-error');
    expect(normalizePromql(aof?.expr ?? '')).toBe(
      normalizePromql(`
        min by (role) (easyconvert_redis_aof_last_write_ok{job=~"easyconvert-web|easyconvert-worker"}) == 0
        or
        min by (role) (easyconvert_redis_aof_last_bgrewrite_ok{job=~"easyconvert-web|easyconvert-worker"}) == 0
      `)
    );
  });

  it('pages when a host mount stays at 90 percent or more, or browser crash reports spike', () => {
    const disk = rulesByName.get('EasyConvertHostDiskHigh');
    expect(disk).toBeDefined();
    expect(disk?.for).toBe('5m');
    expect(disk?.annotations.runbook).toBe('docs/operations/alerts.md#alert-host-disk');
    expect(normalizePromql(disk?.expr ?? '')).toBe('max by (mount) (easyconvert_host_disk_used_percent) >= 90');

    const crash = rulesByName.get('EasyConvertClientErrorSpike');
    expect(crash).toBeDefined();
    expect(crash?.for).toBe('5m');
    expect(crash?.annotations.runbook).toBe('docs/operations/alerts.md#alert-client-error-spike');
    expect(normalizePromql(crash?.expr ?? '')).toBe(
      'sum by (kind) (increase(easyconvert_client_errors_total[15m])) >= 10'
    );
  });

  it('references only easyconvert_* metrics that are registered on the process registry or emitted by the host scripts', async () => {
    const registered = new Set((await instruments().registry.getMetricsAsJSON()).map((metric) => metric.name));
    const backupScript = read('deploy/oci/redis-backup.sh');
    const hostScript = read('deploy/oci/host-metrics.sh');
    const referenced = new Set<string>();
    for (const rule of group?.rules ?? []) {
      for (const match of rule.expr.matchAll(/\beasyconvert_[a-z0-9_]+\b/g)) {
        referenced.add(match[0]);
      }
    }
    expect([...referenced].sort()).toEqual([
      'easyconvert_auth_mail_budget_events_total',
      'easyconvert_billing_events_total',
      'easyconvert_client_errors_total',
      'easyconvert_host_disk_used_percent',
      'easyconvert_http_requests_total',
      'easyconvert_jobs_total',
      'easyconvert_queue_oldest_waiting_age_seconds',
      'easyconvert_redis_aof_last_bgrewrite_ok',
      'easyconvert_redis_aof_last_write_ok',
      'easyconvert_redis_backup_last_run_success',
      'easyconvert_redis_backup_last_success_timestamp_seconds',
      'easyconvert_redis_maxmemory_bytes',
      'easyconvert_redis_up',
      'easyconvert_redis_used_memory_bytes',
    ]);
    for (const metricName of referenced) {
      if (metricName.startsWith('easyconvert_redis_backup_')) expect(backupScript, metricName).toContain(metricName);
      else if (metricName.startsWith('easyconvert_host_')) expect(hostScript, metricName).toContain(metricName);
      else expect(registered.has(metricName), metricName).toBe(true);
    }
    expect(registered.has('process_start_time_seconds')).toBe(true);
  });

  it('links each alert runbook annotation to an explicit anchor in docs/operations/alerts.md and cross-references the rule file from docs/slo.md', () => {
    const runbookDoc = read('docs/operations/alerts.md');
    const sloDoc = read('docs/slo.md');
    expect(runbookDoc).toContain('deploy/oci/prometheus-alerts.yml');
    expect(sloDoc).toContain('deploy/oci/prometheus-alerts.yml');

    const anchors = new Set([...runbookDoc.matchAll(/<a id="([^"]+)"><\/a>/g)].map((match) => match[1]));
    for (const rule of group?.rules ?? []) {
      const [filePath, anchor] = rule.annotations.runbook.split('#');
      expect(filePath).toBe('docs/operations/alerts.md');
      expect(anchor).toBeTruthy();
      expect(anchors.has(anchor), `anchor #${anchor} in docs/operations/alerts.md`).toBe(true);
      expect(runbookDoc).toContain(rule.annotations.runbook);
      expect(sloDoc).toContain(rule.alert);
      expect(sloDoc).toContain(`operations/alerts.md#${anchor}`);
    }
  });

  it('wires deploy/oci/prometheus.yml and deploy/oci/alertmanager.yml to web:9464, worker:9465 and the alert rule file', () => {
    const promConfig = parse(read('deploy/oci/prometheus.yml')) as {
      rule_files?: string[];
      alerting?: { alertmanagers?: Array<{ static_configs?: Array<{ targets?: string[] }> }> };
      scrape_configs?: Array<{
        job_name: string;
        metrics_path?: string;
        static_configs?: Array<{ targets?: string[] }>;
        dns_sd_configs?: Array<{ names?: string[]; type?: string; port?: number }>;
      }>;
    };
    expect(promConfig.rule_files).toEqual(['/etc/prometheus/prometheus-alerts.yml']);
    expect(promConfig.alerting?.alertmanagers?.[0]?.static_configs?.[0]?.targets).toEqual(['alertmanager:9093']);

    const webJob = promConfig.scrape_configs?.find((job) => job.job_name === 'easyconvert-web');
    expect(webJob?.static_configs?.[0]?.targets).toEqual(['web:9464']);

    const workerJob = promConfig.scrape_configs?.find((job) => job.job_name === 'easyconvert-worker');
    expect(workerJob?.dns_sd_configs?.[0]).toMatchObject({
      type: 'A',
      port: 9465,
      names: expect.arrayContaining(['worker', 'worker-light', 'worker-cpu', 'worker-memory', 'worker-gpu']),
    });

    const backupJob = promConfig.scrape_configs?.find((job) => job.job_name === 'easyconvert-redis-backup');
    expect(backupJob?.metrics_path).toBe('/metrics');
    expect(backupJob?.static_configs?.[0]?.targets).toEqual(['redis-backup-metrics:9100']);

    const compose = parse(read('docker-compose.prod.yml'), { merge: true }) as {
      services: Record<string, {
        profiles?: string[];
        image?: string;
        read_only?: boolean;
        cap_drop?: string[];
        user?: string;
        command?: string[];
        networks?: string[];
        volumes?: Array<{ type?: string; source?: string; target?: string; read_only?: boolean; bind?: { create_host_path?: boolean } }>;
      }>;
    };
    const exporter = compose.services['redis-backup-metrics'];
    expect(exporter.profiles).toEqual(['monitoring']);
    expect(exporter.image).toMatch(/^prom\/node-exporter:v[0-9.]+@sha256:[0-9a-f]{64}$/);
    expect(exporter.read_only).toBe(true);
    expect(exporter.cap_drop).toEqual(['ALL']);
    expect(exporter.user).toBe('65534:65534');
    expect(exporter.networks).toEqual(['backend']);
    expect(exporter.command).toEqual([
      '--collector.disable-defaults',
      '--collector.textfile',
      '--collector.textfile.directory=/textfile',
    ]);
    expect(exporter.volumes).toEqual([
      {
        type: 'bind',
        source: '/var/lib/filefairy-data/easyconvert/redis-backup-metrics',
        target: '/textfile',
        read_only: true,
        bind: { create_host_path: false },
      },
    ]);

    const amConfig = parse(read('deploy/oci/alertmanager.yml')) as {
      route?: { receiver?: string; routes?: Array<{ matchers?: string[]; receiver?: string }> };
      receivers?: Array<{ name: string; webhook_configs?: Array<{ url_file?: string; url?: string }> }>;
    };
    expect(amConfig.route?.receiver).toBe('paging-webhook');
    expect(amConfig.route?.routes?.[0]).toMatchObject({
      matchers: ['severity = "page"'],
      receiver: 'paging-webhook',
    });
    expect(amConfig.receivers?.[0]).toMatchObject({
      name: 'paging-webhook',
      webhook_configs: [{ url_file: '/tmp/webhook_url', send_resolved: true }],
    });
    expect(amConfig.receivers?.[0]?.webhook_configs?.[0]?.url).toBeUndefined();
  });
});
