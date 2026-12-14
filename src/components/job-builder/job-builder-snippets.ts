import type { NamedTask, NamedTaskMap } from '@/lib/jobs/named-tasks';

export type BuilderOperationGroup = 'import' | 'process' | 'export';

export interface BuilderOperationSpec {
  id: string;
  group: BuilderOperationGroup;
  needsUrl?: boolean;
  needsInlineFile?: boolean;
  acceptsInput?: boolean;
  multiInput?: boolean;
  acceptsOutputFormat?: boolean;
  acceptsFilename?: boolean;
  acceptsOptions?: boolean;
  storageStyle?: 'bucketPrefix' | 'pathDir';
}

export const BUILDER_OPERATIONS: readonly BuilderOperationSpec[] = [
  { id: 'import/url', group: 'import', needsUrl: true, acceptsFilename: true },
  { id: 'import/base64', group: 'import', needsInlineFile: true, acceptsFilename: true },
  { id: 'import/raw', group: 'import', needsInlineFile: true, acceptsFilename: true },
  { id: 'capture/website', group: 'import', needsUrl: true, acceptsOutputFormat: true, acceptsFilename: true, acceptsOptions: true },
  { id: 'convert', group: 'process', acceptsInput: true, acceptsOutputFormat: true, acceptsFilename: true, acceptsOptions: true },
  { id: 'optimize', group: 'process', acceptsInput: true, acceptsFilename: true, acceptsOptions: true },
  { id: 'watermark', group: 'process', acceptsInput: true, acceptsFilename: true, acceptsOptions: true },
  { id: 'ocr', group: 'process', acceptsInput: true, acceptsFilename: true, acceptsOptions: true },
  { id: 'merge', group: 'process', acceptsInput: true, multiInput: true, acceptsOutputFormat: true, acceptsFilename: true, acceptsOptions: true },
  { id: 'metadata', group: 'process', acceptsInput: true, acceptsFilename: true },
  { id: 'metadata/write', group: 'process', acceptsInput: true, acceptsFilename: true, acceptsOptions: true },
  { id: 'thumbnail', group: 'process', acceptsInput: true, acceptsOutputFormat: true, acceptsFilename: true, acceptsOptions: true },
  { id: 'archive/create', group: 'process', acceptsInput: true, multiInput: true, acceptsOutputFormat: true, acceptsFilename: true, acceptsOptions: true },
  { id: 'export/url', group: 'export', acceptsInput: true, acceptsFilename: true },
  { id: 'export/s3', group: 'export', acceptsInput: true, storageStyle: 'bucketPrefix' },
  { id: 'export/gcs', group: 'export', acceptsInput: true, storageStyle: 'bucketPrefix' },
  { id: 'export/azure-blob', group: 'export', acceptsInput: true, storageStyle: 'bucketPrefix' },
  { id: 'export/sftp', group: 'export', acceptsInput: true, storageStyle: 'pathDir' },
  { id: 'export/webdav', group: 'export', acceptsInput: true, storageStyle: 'pathDir' },
  { id: 'export/swift', group: 'export', acceptsInput: true, storageStyle: 'bucketPrefix' },
];

const OPERATION_MAP: ReadonlyMap<string, BuilderOperationSpec> = new Map(
  BUILDER_OPERATIONS.map((spec) => [spec.id, spec])
);

export function operationSpecOf(operation: string): BuilderOperationSpec {
  return OPERATION_MAP.get(operation) ?? BUILDER_OPERATIONS[4];
}

export interface BuilderTaskItem {
  id: string;
  name: string;
  operation: string;
  input: string;
  output_format: string;
  filename: string;
  url: string;
  file: string;
  credential_ref: string;
  prefix: string;
  directory: string;
  optionsJson: string;
}

export const INITIAL_BUILDER_TASKS: readonly BuilderTaskItem[] = [
  {
    id: 'task-1',
    name: 'import-1',
    operation: 'import/url',
    input: '',
    output_format: '',
    filename: 'report.docx',
    url: 'https://example.com/report.docx',
    file: '',
    credential_ref: '',
    prefix: '',
    directory: '',
    optionsJson: '',
  },
  {
    id: 'task-2',
    name: 'convert-1',
    operation: 'convert',
    input: 'import-1',
    output_format: 'pdf',
    filename: '',
    url: '',
    file: '',
    credential_ref: '',
    prefix: '',
    directory: '',
    optionsJson: '',
  },
  {
    id: 'task-3',
    name: 'export-1',
    operation: 'export/url',
    input: 'convert-1',
    output_format: '',
    filename: '',
    url: '',
    file: '',
    credential_ref: '',
    prefix: '',
    directory: '',
    optionsJson: '',
  },
];

function parseTaskInput(rawInput: string, multiInput?: boolean): string | string[] | undefined {
  const parts = rawInput
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  if (parts.length === 0) return undefined;
  if (multiInput || parts.length > 1) return parts;
  return parts[0];
}

function parseTaskOptions(rawJson: string): Record<string, unknown> | undefined {
  const trimmed = rawJson.trim();
  if (!trimmed) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function buildNamedTaskEntry(task: BuilderTaskItem): NamedTask {
  const spec = operationSpecOf(task.operation);
  const entry: NamedTask = { operation: task.operation };

  if (spec.needsUrl && task.url.trim()) entry.url = task.url.trim();
  if (spec.needsInlineFile) entry.file = task.file;
  if (spec.acceptsInput) {
    const parsedInput = parseTaskInput(task.input, spec.multiInput);
    if (parsedInput !== undefined) entry.input = parsedInput;
  }
  if (spec.acceptsOutputFormat && task.output_format.trim()) {
    entry.output_format = task.output_format.trim().toLowerCase();
  }
  if (spec.acceptsFilename && task.filename.trim()) {
    entry.filename = task.filename.trim();
  }
  if (spec.acceptsOptions) {
    const parsedOpts = parseTaskOptions(task.optionsJson);
    if (parsedOpts) entry.options = parsedOpts as NamedTask['options'];
  }
  if (spec.storageStyle) {
    if (task.credential_ref.trim()) entry.credential_ref = task.credential_ref.trim();
    if (spec.storageStyle === 'bucketPrefix' && task.prefix.trim()) entry.prefix = task.prefix.trim();
    if (spec.storageStyle === 'pathDir' && task.directory.trim()) entry.directory = task.directory.trim();
  }
  return entry;
}

export interface JobDownloadItem {
  url: string;
  filename?: string;
}

function appendDownloadItem(
  items: JobDownloadItem[],
  seen: Set<string>,
  url: unknown,
  filename?: unknown
): void {
  if (typeof url !== 'string' || !url || seen.has(url)) return;
  seen.add(url);
  items.push({
    url,
    ...(typeof filename === 'string' && filename.trim() ? { filename: filename.trim() } : {}),
  });
}

function collectResultDownloads(
  result: unknown,
  items: JobDownloadItem[],
  seen: Set<string>
): void {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return;
  const record = result as Record<string, unknown>;
  appendDownloadItem(items, seen, record.downloadUrl, record.filename);
  if (!Array.isArray(record.files)) return;
  for (const fileEntry of record.files) {
    if (!fileEntry || typeof fileEntry !== 'object' || Array.isArray(fileEntry)) continue;
    const file = fileEntry as Record<string, unknown>;
    appendDownloadItem(items, seen, file.downloadUrl, file.filename);
  }
}

/** Collects deduplicated downloadable outputs from top-level `result` and named `tasks[name].result.files[]`. */
export function collectDownloadUrls(record: Record<string, unknown>): JobDownloadItem[] {
  const items: JobDownloadItem[] = [];
  const seen = new Set<string>();
  collectResultDownloads(record.result, items, seen);

  const tasks = record.tasks;
  if (tasks && typeof tasks === 'object') {
    const entries = Array.isArray(tasks) ? tasks : Object.values(tasks);
    for (const task of entries) {
      if (!task || typeof task !== 'object' || Array.isArray(task)) continue;
      collectResultDownloads((task as Record<string, unknown>).result, items, seen);
    }
  }
  return items;
}

export function buildJobPayload(
  tasks: readonly BuilderTaskItem[],
  tag: string
): { tasks: NamedTaskMap; tag?: string } {
  const map: NamedTaskMap = {};
  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i];
    const name = task.name.trim() || `task-${i + 1}`;
    map[name] = buildNamedTaskEntry(task);
  }
  return {
    tasks: map,
    ...(tag.trim() ? { tag: tag.trim() } : {}),
  };
}

export type BuilderSnippetLanguage = 'curl' | 'typescript' | 'python' | 'cli';

function escapeSingleQuotedShell(value: string): string {
  return value.replaceAll("'", String.raw`'\''`);
}

export function buildJobSnippet(
  language: BuilderSnippetLanguage,
  payload: { tasks: NamedTaskMap; tag?: string },
  origin: string
): string {
  const cleanOrigin = origin.replace(/\/+$/, '') || 'https://convert.aquilaxk.site';
  const prettyJson = JSON.stringify(payload, null, 2);

  if (language === 'curl') {
    const compact = escapeSingleQuotedShell(JSON.stringify(payload));
    return [
      `curl -sS -X POST "${cleanOrigin}/api/v1/jobs" \\`,
      `  -H "Authorization: Bearer $EASYCONVERT_API_KEY" \\`,
      `  -H "Content-Type: application/json" \\`,
      `  -d '${compact}'`,
    ].join('\n');
  }

  if (language === 'typescript') {
    const apiKeyExpr = ['process', 'env', 'EASYCONVERT_API_KEY'].join('.') + '!';
    return [
      `import { FileFairyClient } from 'filefairy-sdk';`,
      ``,
      `const client = new FileFairyClient({`,
      `  apiKey: ${apiKeyExpr},`,
      `  baseUrl: '${cleanOrigin}',`,
      `});`,
      ``,
      `const { data, error } = await client.api.POST('/api/v1/jobs', {`,
      `  body: ${prettyJson.replaceAll('\n', '\n  ')} as never,`,
      `});`,
      `if (error || !data) throw new Error('Job creation failed');`,
      ``,
      `const finished = await client.waitForJob(data.jobId);`,
      `console.log(finished);`,
    ].join('\n');
  }

  if (language === 'python') {
    return [
      `import os`,
      `from filefairy import FileFairyClient`,
      ``,
      `client = FileFairyClient(`,
      `    api_key=os.environ["EASYCONVERT_API_KEY"],`,
      `    base_url="${cleanOrigin}",`,
      `)`,
      `payload = ${prettyJson.replaceAll(': true', ': True').replaceAll(': false', ': False').replaceAll(': null', ': None')}`,
      `res = client.generated.get_httpx_client().post("/api/v1/jobs", json=payload)`,
      `res.raise_for_status()`,
      `finished = client.wait_for_job(res.json()["jobId"])`,
      `print(finished)`,
    ].join('\n');
  }

  return [
    `cat <<'EOF' > job.json`,
    prettyJson,
    `EOF`,
    ``,
    `JOB_ID=$(FILEFAIRY_API_KEY="$EASYCONVERT_API_KEY" filefairy --base-url "${cleanOrigin}" --json jobs create --file job.json | node -e "const d = JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.jobId)")`,
    `FILEFAIRY_API_KEY="$EASYCONVERT_API_KEY" filefairy --base-url "${cleanOrigin}" jobs wait "$JOB_ID"`,
  ].join('\n');
}
