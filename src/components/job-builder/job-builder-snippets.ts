import type { NamedTask, NamedTaskMap } from '@/lib/jobs/named-tasks';
import { PUBLIC_DEFAULT_ORIGIN } from '@/lib/public-origin';
import { buildExtendedSdkSnippet, type ExtendedSdkSnippetLanguage } from './job-builder-sdk-snippets';

export type BuilderOperationGroup = 'import' | 'process' | 'export';

export type BuilderStorageProvider = 's3' | 'gcs' | 'azure-blob' | 'sftp' | 'webdav' | 'swift';

export type BuilderStorageStyle = 'bucketPrefix' | 'pathDir' | 'bucketImport' | 'pathImport';

export interface SavedStorageCredentialOption {
  id: string;
  providerType: string;
  name?: string;
}

export interface BuilderOperationSpec {
  id: string;
  group: BuilderOperationGroup;
  needsUrl?: boolean;
  needsInlineFile?: boolean;
  needsUpload?: boolean;
  acceptsInput?: boolean;
  multiInput?: boolean;
  acceptsOutputFormat?: boolean;
  acceptsFilename?: boolean;
  acceptsOptions?: boolean;
  acceptsEntries?: boolean;
  storageStyle?: BuilderStorageStyle;
  providerType?: BuilderStorageProvider;
}

export const BUILDER_OPERATIONS: readonly BuilderOperationSpec[] = [
  { id: 'import/url', group: 'import', needsUrl: true, acceptsFilename: true },
  { id: 'import/upload', group: 'import', needsUpload: true, acceptsFilename: true },
  { id: 'import/base64', group: 'import', needsInlineFile: true, acceptsFilename: true },
  { id: 'import/raw', group: 'import', needsInlineFile: true, acceptsFilename: true },
  { id: 'import/s3', group: 'import', storageStyle: 'bucketImport', providerType: 's3' },
  { id: 'import/gcs', group: 'import', storageStyle: 'bucketImport', providerType: 'gcs' },
  { id: 'import/azure-blob', group: 'import', storageStyle: 'bucketImport', providerType: 'azure-blob' },
  { id: 'import/sftp', group: 'import', storageStyle: 'pathImport', providerType: 'sftp' },
  { id: 'import/webdav', group: 'import', storageStyle: 'pathImport', providerType: 'webdav' },
  { id: 'import/swift', group: 'import', storageStyle: 'bucketImport', providerType: 'swift' },
  { id: 'capture/website', group: 'import', needsUrl: true, acceptsOutputFormat: true, acceptsFilename: true, acceptsOptions: true },
  { id: 'convert', group: 'process', acceptsInput: true, acceptsOutputFormat: true, acceptsFilename: true, acceptsOptions: true },
  { id: 'optimize', group: 'process', acceptsInput: true, acceptsFilename: true, acceptsOptions: true },
  { id: 'watermark', group: 'process', acceptsInput: true, acceptsFilename: true, acceptsOptions: true },
  { id: 'ocr', group: 'process', acceptsInput: true, acceptsFilename: true, acceptsOptions: true },
  { id: 'merge', group: 'process', acceptsInput: true, multiInput: true, acceptsOutputFormat: true, acceptsFilename: true, acceptsOptions: true },
  { id: 'metadata', group: 'process', acceptsInput: true, acceptsFilename: true },
  { id: 'metadata/write', group: 'process', acceptsInput: true, acceptsFilename: true, acceptsOptions: true },
  { id: 'thumbnail', group: 'process', acceptsInput: true, acceptsOutputFormat: true, acceptsFilename: true, acceptsOptions: true },
  { id: 'media.package', group: 'process', acceptsInput: true, acceptsFilename: true, acceptsOptions: true },
  { id: 'archive/create', group: 'process', acceptsInput: true, multiInput: true, acceptsOutputFormat: true, acceptsFilename: true, acceptsOptions: true },
  { id: 'archive/extract', group: 'process', acceptsInput: true, acceptsEntries: true, acceptsOptions: true },
  { id: 'pdf.watermark', group: 'process', acceptsInput: true, acceptsFilename: true, acceptsOptions: true },
  { id: 'pdf.protect', group: 'process', acceptsInput: true, acceptsFilename: true, acceptsOptions: true },
  { id: 'pdf.unlock', group: 'process', acceptsInput: true, acceptsFilename: true, acceptsOptions: true },
  { id: 'pdf.split-pages', group: 'process', acceptsInput: true, acceptsFilename: true, acceptsOptions: true },
  { id: 'pdf.extract-pages', group: 'process', acceptsInput: true, acceptsFilename: true, acceptsOptions: true },
  { id: 'pdf.delete-pages', group: 'process', acceptsInput: true, acceptsFilename: true, acceptsOptions: true },
  { id: 'pdf.reorder-pages', group: 'process', acceptsInput: true, acceptsFilename: true, acceptsOptions: true },
  { id: 'pdf.rotate-pages', group: 'process', acceptsInput: true, acceptsFilename: true, acceptsOptions: true },
  { id: 'pdf.sign', group: 'process', acceptsInput: true, acceptsFilename: true, acceptsOptions: true },
  { id: 'pdf.redact', group: 'process', acceptsInput: true, acceptsFilename: true, acceptsOptions: true },
  { id: 'export/url', group: 'export', acceptsInput: true, acceptsFilename: true },
  { id: 'export/s3', group: 'export', acceptsInput: true, storageStyle: 'bucketPrefix', providerType: 's3' },
  { id: 'export/gcs', group: 'export', acceptsInput: true, storageStyle: 'bucketPrefix', providerType: 'gcs' },
  { id: 'export/azure-blob', group: 'export', acceptsInput: true, storageStyle: 'bucketPrefix', providerType: 'azure-blob' },
  { id: 'export/sftp', group: 'export', acceptsInput: true, storageStyle: 'pathDir', providerType: 'sftp' },
  { id: 'export/webdav', group: 'export', acceptsInput: true, storageStyle: 'pathDir', providerType: 'webdav' },
  { id: 'export/swift', group: 'export', acceptsInput: true, storageStyle: 'bucketPrefix', providerType: 'swift' },
];

const OPERATION_MAP: ReadonlyMap<string, BuilderOperationSpec> = new Map(
  BUILDER_OPERATIONS.map((spec) => [spec.id, spec])
);
const DEFAULT_OPERATION_SPEC = OPERATION_MAP.get('convert')!;

export function operationSpecOf(operation: string): BuilderOperationSpec {
  return OPERATION_MAP.get(operation) ?? DEFAULT_OPERATION_SPEC;
}

/** Parses `GET /api/v1/storage/credentials` into selectable BYOS credential options. */
export function parseSavedCredentialsResponse(body: unknown): SavedStorageCredentialOption[] {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return [];
  const rawList = (body as { credentials?: unknown }).credentials;
  if (!Array.isArray(rawList)) return [];
  const items: SavedStorageCredentialOption[] = [];
  for (const entry of rawList) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.id !== 'string' || !record.id.trim()) continue;
    if (typeof record.providerType !== 'string' || !record.providerType.trim()) continue;
    items.push({
      id: record.id.trim(),
      providerType: record.providerType.trim(),
      ...(typeof record.name === 'string' && record.name.trim() ? { name: record.name.trim() } : {}),
    });
  }
  return items;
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
  upload_id?: string;
  storage_key?: string;
  key?: string;
  path?: string;
  max_objects?: string;
  entries?: string;
  ignore_error?: boolean;
  depends_on?: string[];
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

function parsePositiveInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function parseEntryList(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const parts = raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts : undefined;
}

function applyStorageFields(entry: NamedTask, task: BuilderTaskItem, style: BuilderStorageStyle): void {
  if (task.credential_ref.trim()) entry.credential_ref = task.credential_ref.trim();
  if (style === 'bucketPrefix') {
    if (task.prefix.trim()) entry.prefix = task.prefix.trim();
    return;
  }
  if (style === 'pathDir') {
    if (task.directory.trim()) entry.directory = task.directory.trim();
    return;
  }
  const maxObjects = parsePositiveInt(task.max_objects);
  if (maxObjects !== undefined) entry.max_objects = maxObjects;
  if (style === 'bucketImport') {
    if (task.key?.trim()) entry.key = task.key.trim();
    else if (task.prefix.trim()) entry.prefix = task.prefix.trim();
    return;
  }
  if (task.path?.trim()) entry.path = task.path.trim();
  else if (task.directory.trim()) entry.directory = task.directory.trim();
}

function parseDependsOn(
  raw: readonly string[] | undefined,
  selfName: string,
  validNames: ReadonlySet<string>
): string | string[] | undefined {
  if (!raw || raw.length === 0) return undefined;
  const seen = new Set<string>();
  const deps: string[] = [];
  for (const item of raw) {
    const trimmed = item.trim();
    if (!trimmed || trimmed === selfName || !validNames.has(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    deps.push(trimmed);
  }
  if (deps.length === 0) return undefined;
  return deps.length === 1 ? deps[0] : deps;
}

function buildNamedTaskEntry(
  task: BuilderTaskItem,
  taskName: string,
  validNames: ReadonlySet<string>
): NamedTask {
  const spec = operationSpecOf(task.operation);
  const entry: NamedTask = { operation: task.operation };

  if (spec.needsUrl && task.url.trim()) entry.url = task.url.trim();
  if (spec.needsInlineFile) entry.file = task.file;
  if (spec.needsUpload) {
    if (task.upload_id?.trim()) entry.upload_id = task.upload_id.trim();
    else if (task.storage_key?.trim()) entry.storage_key = task.storage_key.trim();
  }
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
  if (spec.acceptsEntries) {
    const entries = parseEntryList(task.entries);
    if (entries) entry.entries = entries;
  }
  if (spec.acceptsOptions) {
    const parsedOpts = parseTaskOptions(task.optionsJson);
    if (parsedOpts) entry.options = parsedOpts as NamedTask['options'];
  }
  if (spec.storageStyle) {
    applyStorageFields(entry, task, spec.storageStyle);
  }
  const dependsOn = parseDependsOn(task.depends_on, taskName, validNames);
  if (dependsOn !== undefined) entry.depends_on = dependsOn;
  if (task.ignore_error === true) entry.ignore_error = true;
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
  const resolvedNames = tasks.map((task, i) => task.name.trim() || `task-${i + 1}`);
  const validNames = new Set(resolvedNames);
  const map: NamedTaskMap = {};
  for (let i = 0; i < tasks.length; i++) {
    const name = resolvedNames[i];
    const task = tasks[i];
    if (name === undefined || !task) continue;
    map[name] = buildNamedTaskEntry(task, name, validNames);
  }
  return {
    tasks: map,
    ...(tag.trim() ? { tag: tag.trim() } : {}),
  };
}

export type BuilderSnippetLanguage = 'curl' | 'typescript' | 'python' | ExtendedSdkSnippetLanguage | 'cli';

function escapeSingleQuotedShell(value: string): string {
  return value.replaceAll("'", String.raw`'\''`);
}

export function buildJobSnippet(
  language: BuilderSnippetLanguage,
  payload: { tasks: NamedTaskMap; tag?: string },
  origin: string
): string {
  const cleanOrigin = origin.replace(/\/+$/, '') || PUBLIC_DEFAULT_ORIGIN;
  const prettyJson = JSON.stringify(payload, null, 2);

  if (language === 'curl') {
    const compact = escapeSingleQuotedShell(JSON.stringify(payload));
    return [
      `curl -sS -X POST "${cleanOrigin}/api/v1/jobs" \\`,
      `  -H "Authorization: Bearer $FILEFAIRY_API_KEY" \\`,
      `  -H "Content-Type: application/json" \\`,
      `  -d '${compact}'`,
    ].join('\n');
  }

  if (language === 'typescript') {
    const apiKeyExpr = ['process', 'env', 'FILEFAIRY_API_KEY'].join('.') + '!';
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
      `    api_key=os.environ["FILEFAIRY_API_KEY"],`,
      `    base_url="${cleanOrigin}",`,
      `)`,
      `payload = ${prettyJson.replaceAll(': true', ': True').replaceAll(': false', ': False').replaceAll(': null', ': None')}`,
      `res = client.generated.get_httpx_client().post("/api/v1/jobs", json=payload)`,
      `res.raise_for_status()`,
      `finished = client.wait_for_job(res.json()["jobId"])`,
      `print(finished)`,
    ].join('\n');
  }

  if (
    language === 'go' ||
    language === 'php' ||
    language === 'java' ||
    language === 'ruby' ||
    language === 'dotnet'
  ) {
    return buildExtendedSdkSnippet(language, payload, cleanOrigin);
  }

  return [
    `cat <<'EOF' > job.json`,
    prettyJson,
    `EOF`,
    ``,
    `# Uses $FILEFAIRY_API_KEY from your environment`,
    `JOB_ID=$(filefairy --base-url "${cleanOrigin}" --json jobs create --file job.json | node -e "const d = JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.jobId)")`,
    `filefairy --base-url "${cleanOrigin}" jobs wait "$JOB_ID"`,
  ].join('\n');
}
