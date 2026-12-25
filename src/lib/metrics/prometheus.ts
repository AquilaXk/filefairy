/**
 * Minimal zero-dependency Prometheus Exposition Format 0.0.4 registry and instruments
 * (`Counter`, `Gauge`, `Histogram`, and Node.js default process metrics).
 */

type MetricType = 'counter' | 'gauge' | 'histogram';
type LabelMap<TLabel extends string> = Partial<Record<TLabel, string>>;

export interface MetricSampleJson {
  metricName?: string;
  labels: Record<string, string>;
  value: number;
}

export interface MetricJson {
  name: string;
  help: string;
  type: MetricType;
  values: MetricSampleJson[];
}

interface MetricCollector {
  readonly name: string;
  readonly help: string;
  readonly type: MetricType;
  readonly isDefault?: boolean;
  collect(): MetricSampleJson[];
  reset(): void;
}

const PROMETHEUS_TEXT_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';
const US_PER_SECOND = 1_000_000;
const MS_PER_SECOND = 1_000;

function escapeHelp(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\n/g, '\\n');
}

function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

function formatNumber(value: number): string {
  if (Number.isNaN(value)) return 'NaN';
  if (value === Number.POSITIVE_INFINITY) return '+Inf';
  if (value === Number.NEGATIVE_INFINITY) return '-Inf';
  return String(value);
}

function formatLabels(labels: Record<string, string>): string {
  const entries = Object.entries(labels);
  if (entries.length === 0) return '';
  const rendered = entries.map(([key, value]) => `${key}="${escapeLabelValue(value)}"`).join(',');
  return `{${rendered}}`;
}

function canonicalizeLabels(labelNames: readonly string[], raw?: Record<string, string | undefined>): { key: string; labels: Record<string, string> } {
  const labels: Record<string, string> = {};
  if (!raw || labelNames.length === 0) {
    return { key: '', labels };
  }
  const parts: string[] = [];
  for (const name of labelNames) {
    const val = raw[name];
    if (val !== undefined) {
      labels[name] = String(val);
      parts.push(`${name}\u0000${labels[name]}`);
    }
  }
  return { key: parts.join('\u0001'), labels };
}

export interface MetricConfig<TLabel extends string = never> {
  name: string;
  help: string;
  labelNames?: readonly TLabel[];
  registers?: readonly Registry[];
}

export interface HistogramConfig<TLabel extends string = never> extends MetricConfig<TLabel> {
  buckets?: readonly number[];
}

export class Registry {
  public readonly contentType = PROMETHEUS_TEXT_CONTENT_TYPE;
  private readonly metricsList: MetricCollector[] = [];
  private readonly byName = new Map<string, MetricCollector>();

  registerMetric(metric: MetricCollector): void {
    if (this.byName.has(metric.name)) {
      const idx = this.metricsList.indexOf(this.byName.get(metric.name)!);
      if (idx >= 0) this.metricsList[idx] = metric;
    } else {
      this.metricsList.push(metric);
    }
    this.byName.set(metric.name, metric);
  }

  resetMetrics(): void {
    for (const metric of this.metricsList) {
      if (!metric.isDefault) metric.reset();
    }
  }

  async getMetricsAsJSON(): Promise<MetricJson[]> {
    return this.metricsList.map((metric) => ({
      name: metric.name,
      help: metric.help,
      type: metric.type,
      values: metric.collect(),
    }));
  }

  async metrics(): Promise<string> {
    const blocks: string[] = [];
    for (const metric of this.metricsList) {
      const lines = [
        `# HELP ${metric.name} ${escapeHelp(metric.help)}`,
        `# TYPE ${metric.name} ${metric.type}`,
      ];
      for (const sample of metric.collect()) {
        const seriesName = sample.metricName ?? metric.name;
        lines.push(`${seriesName}${formatLabels(sample.labels)} ${formatNumber(sample.value)}`);
      }
      blocks.push(lines.join('\n'));
    }
    return blocks.length > 0 ? `${blocks.join('\n\n')}\n` : '';
  }
}

export class Counter<TLabel extends string = never> implements MetricCollector {
  public readonly name: string;
  public readonly help: string;
  public readonly type: MetricType = 'counter';
  private readonly labelNames: readonly string[];
  private readonly series = new Map<string, { labels: Record<string, string>; value: number }>();

  constructor(config: MetricConfig<TLabel>) {
    this.name = config.name;
    this.help = config.help;
    this.labelNames = config.labelNames ?? [];
    for (const reg of config.registers ?? []) reg.registerMetric(this);
  }

  inc(value?: number): void;
  inc(labels: LabelMap<TLabel>, value?: number): void;
  inc(labelsOrValue?: LabelMap<TLabel> | number, maybeValue?: number): void {
    const hasLabels = typeof labelsOrValue === 'object' && labelsOrValue !== null;
    const delta = hasLabels ? (maybeValue ?? 1) : (labelsOrValue ?? 1);
    if (delta < 0) {
      throw new Error(`Counter ${this.name} cannot be decreased by ${delta}`);
    }
    const { key, labels } = canonicalizeLabels(this.labelNames, hasLabels ? (labelsOrValue as Record<string, string>) : undefined);
    const existing = this.series.get(key);
    if (existing) {
      existing.value += delta;
    } else {
      this.series.set(key, { labels, value: delta });
    }
  }

  reset(): void {
    this.series.clear();
  }

  collect(): MetricSampleJson[] {
    if (this.series.size === 0 && this.labelNames.length === 0) {
      return [{ labels: {}, value: 0 }];
    }
    return [...this.series.values()].map(({ labels, value }) => ({ labels: { ...labels }, value }));
  }

  async get(): Promise<MetricJson> {
    return { name: this.name, help: this.help, type: this.type, values: this.collect() };
  }
}

export class Gauge<TLabel extends string = never> implements MetricCollector {
  public readonly name: string;
  public readonly help: string;
  public readonly type: MetricType = 'gauge';
  private readonly labelNames: readonly string[];
  private readonly series = new Map<string, { labels: Record<string, string>; value: number }>();

  constructor(config: MetricConfig<TLabel>) {
    this.name = config.name;
    this.help = config.help;
    this.labelNames = config.labelNames ?? [];
    for (const reg of config.registers ?? []) reg.registerMetric(this);
  }

  set(value: number): void;
  set(labels: LabelMap<TLabel>, value: number): void;
  set(labelsOrValue: LabelMap<TLabel> | number, maybeValue?: number): void {
    const hasLabels = typeof labelsOrValue === 'object' && labelsOrValue !== null;
    const nextValue = hasLabels ? (maybeValue as number) : labelsOrValue;
    const { key, labels } = canonicalizeLabels(this.labelNames, hasLabels ? (labelsOrValue as Record<string, string>) : undefined);
    this.series.set(key, { labels, value: nextValue });
  }

  remove(labels: LabelMap<TLabel>): void {
    const { key } = canonicalizeLabels(this.labelNames, labels as Record<string, string>);
    this.series.delete(key);
  }

  reset(): void {
    this.series.clear();
  }

  collect(): MetricSampleJson[] {
    return [...this.series.values()].map(({ labels, value }) => ({ labels: { ...labels }, value }));
  }

  async get(): Promise<MetricJson> {
    return { name: this.name, help: this.help, type: this.type, values: this.collect() };
  }
}

interface HistogramEntry {
  labels: Record<string, string>;
  bucketCounts: number[];
  sum: number;
  count: number;
}

const DEFAULT_HISTOGRAM_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

export class Histogram<TLabel extends string = never> implements MetricCollector {
  public readonly name: string;
  public readonly help: string;
  public readonly type: MetricType = 'histogram';
  private readonly labelNames: readonly string[];
  private readonly buckets: readonly number[];
  private readonly series = new Map<string, HistogramEntry>();

  constructor(config: HistogramConfig<TLabel>) {
    this.name = config.name;
    this.help = config.help;
    this.labelNames = config.labelNames ?? [];
    this.buckets = [...(config.buckets ?? DEFAULT_HISTOGRAM_BUCKETS)].sort((a, b) => a - b);
    for (const reg of config.registers ?? []) reg.registerMetric(this);
  }

  observe(value: number): void;
  observe(labels: LabelMap<TLabel>, value: number): void;
  observe(labelsOrValue: LabelMap<TLabel> | number, maybeValue?: number): void {
    const hasLabels = typeof labelsOrValue === 'object' && labelsOrValue !== null;
    const observed = hasLabels ? (maybeValue as number) : labelsOrValue;
    const { key, labels } = canonicalizeLabels(this.labelNames, hasLabels ? (labelsOrValue as Record<string, string>) : undefined);

    let entry = this.series.get(key);
    if (!entry) {
      entry = {
        labels,
        bucketCounts: new Array<number>(this.buckets.length).fill(0),
        sum: 0,
        count: 0,
      };
      this.series.set(key, entry);
    }

    for (let i = 0; i < this.buckets.length; i += 1) {
      if (observed <= this.buckets[i]) {
        entry.bucketCounts[i] += 1;
      }
    }
    entry.sum += observed;
    entry.count += 1;
  }

  reset(): void {
    this.series.clear();
  }

  collect(): MetricSampleJson[] {
    const samples: MetricSampleJson[] = [];
    for (const entry of this.series.values()) {
      for (let i = 0; i < this.buckets.length; i += 1) {
        samples.push({
          metricName: `${this.name}_bucket`,
          labels: { le: String(this.buckets[i]), ...entry.labels },
          value: entry.bucketCounts[i],
        });
      }
      samples.push({
        metricName: `${this.name}_bucket`,
        labels: { le: '+Inf', ...entry.labels },
        value: entry.count,
      });
      samples.push({
        metricName: `${this.name}_sum`,
        labels: { ...entry.labels },
        value: entry.sum,
      });
      samples.push({
        metricName: `${this.name}_count`,
        labels: { ...entry.labels },
        value: entry.count,
      });
    }
    return samples;
  }

  async get(): Promise<MetricJson> {
    return { name: this.name, help: this.help, type: this.type, values: this.collect() };
  }
}

class DynamicCollector implements MetricCollector {
  public readonly isDefault = true;

  constructor(
    public readonly name: string,
    public readonly help: string,
    public readonly type: MetricType,
    private readonly reader: () => MetricSampleJson[]
  ) {}

  collect(): MetricSampleJson[] {
    return this.reader();
  }

  reset(): void {
    // Process/runtime gauges are read live at scrape time.
  }
}

/** Registers standard process and Node.js runtime collectors on `register`. */
export function collectDefaultMetrics(options: { register: Registry }): void {
  const { register } = options;
  const startTimeSeconds = Math.round(Date.now() / MS_PER_SECOND - process.uptime());
  const versionParts = process.version.replace(/^v/, '').split('.');

  register.registerMetric(
    new DynamicCollector(
      'process_start_time_seconds',
      'Start time of the process since unix epoch in seconds.',
      'gauge',
      () => [{ labels: {}, value: startTimeSeconds }]
    )
  );
  register.registerMetric(
    new DynamicCollector(
      'process_cpu_user_seconds_total',
      'Total user CPU time spent in seconds.',
      'counter',
      () => [{ labels: {}, value: process.cpuUsage().user / US_PER_SECOND }]
    )
  );
  register.registerMetric(
    new DynamicCollector(
      'process_cpu_system_seconds_total',
      'Total system CPU time spent in seconds.',
      'counter',
      () => [{ labels: {}, value: process.cpuUsage().system / US_PER_SECOND }]
    )
  );
  register.registerMetric(
    new DynamicCollector(
      'process_cpu_seconds_total',
      'Total user and system CPU time spent in seconds.',
      'counter',
      () => {
        const usage = process.cpuUsage();
        return [{ labels: {}, value: (usage.user + usage.system) / US_PER_SECOND }];
      }
    )
  );
  register.registerMetric(
    new DynamicCollector(
      'process_resident_memory_bytes',
      'Resident memory size in bytes.',
      'gauge',
      () => [{ labels: {}, value: process.memoryUsage().rss }]
    )
  );
  register.registerMetric(
    new DynamicCollector(
      'nodejs_heap_size_total_bytes',
      'Process heap size from Node.js in bytes.',
      'gauge',
      () => [{ labels: {}, value: process.memoryUsage().heapTotal }]
    )
  );
  register.registerMetric(
    new DynamicCollector(
      'nodejs_heap_size_used_bytes',
      'Process heap size used from Node.js in bytes.',
      'gauge',
      () => [{ labels: {}, value: process.memoryUsage().heapUsed }]
    )
  );
  register.registerMetric(
    new DynamicCollector(
      'nodejs_external_memory_bytes',
      'Node.js external memory size in bytes.',
      'gauge',
      () => [{ labels: {}, value: process.memoryUsage().external }]
    )
  );
  register.registerMetric(
    new DynamicCollector(
      'nodejs_version_info',
      'Node.js version info.',
      'gauge',
      () => [
        {
          labels: {
            version: process.version,
            major: versionParts[0] ?? '0',
            minor: versionParts[1] ?? '0',
            patch: versionParts[2] ?? '0',
          },
          value: 1,
        },
      ]
    )
  );
}
