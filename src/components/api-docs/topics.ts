import type { HttpMethod } from './openapi-types';

export interface ApiDocOperationRef {
  readonly anchor: string;
  readonly method: HttpMethod;
  readonly path: string;
}

export type ApiDocGroup = 'gettingStarted' | 'reference';

interface ApiDocTopicEntry {
  readonly slug: string;
  readonly group: ApiDocGroup;
  readonly operations: readonly ApiDocOperationRef[];
}

export const API_DOC_TOPICS = [
  { slug: 'introduction', group: 'gettingStarted', operations: [] },
  { slug: 'quickstart', group: 'gettingStarted', operations: [] },
  {
    slug: 'convert',
    group: 'reference',
    operations: [{ anchor: 'convert-a-file', method: 'post', path: '/api/v1/convert' }],
  },
  {
    slug: 'jobs',
    group: 'reference',
    operations: [
      { anchor: 'create-a-job', method: 'post', path: '/api/v1/jobs' },
      { anchor: 'show-a-job', method: 'get', path: '/api/v1/jobs/{id}' },
      { anchor: 'list-jobs', method: 'get', path: '/api/v1/jobs' },
      { anchor: 'cancel-a-job', method: 'delete', path: '/api/v1/jobs/{id}' },
      { anchor: 'wait-for-a-job', method: 'get', path: '/api/v1/jobs/{id}/wait' },
      { anchor: 'retry-a-job', method: 'post', path: '/api/v1/jobs/{id}/retry' },
      { anchor: 'cancel-a-job-node', method: 'post', path: '/api/v1/jobs/{id}/nodes/{nodeId}/cancel' },
      { anchor: 'retry-a-job-node', method: 'post', path: '/api/v1/jobs/{id}/nodes/{nodeId}/retry' },
    ],
  },
  {
    slug: 'presets',
    group: 'reference',
    operations: [
      { anchor: 'create-a-preset', method: 'post', path: '/api/v1/presets' },
      { anchor: 'list-presets', method: 'get', path: '/api/v1/presets' },
      { anchor: 'show-a-preset', method: 'get', path: '/api/v1/presets/{id}' },
      { anchor: 'update-a-preset', method: 'patch', path: '/api/v1/presets/{id}' },
      { anchor: 'delete-a-preset', method: 'delete', path: '/api/v1/presets/{id}' },
    ],
  },
  {
    slug: 'watched-sources',
    group: 'reference',
    operations: [
      { anchor: 'create-a-watched-source', method: 'post', path: '/api/v1/watched-sources' },
      { anchor: 'list-watched-sources', method: 'get', path: '/api/v1/watched-sources' },
      { anchor: 'show-a-watched-source', method: 'get', path: '/api/v1/watched-sources/{id}' },
      { anchor: 'update-a-watched-source', method: 'patch', path: '/api/v1/watched-sources/{id}' },
      { anchor: 'delete-a-watched-source', method: 'delete', path: '/api/v1/watched-sources/{id}' },
      { anchor: 'poll-a-watched-source', method: 'post', path: '/api/v1/watched-sources/{id}/poll' },
    ],
  },
  {
    slug: 'storage-credentials',
    group: 'reference',
    operations: [
      { anchor: 'create-storage-credentials', method: 'post', path: '/api/v1/storage/credentials' },
      { anchor: 'list-storage-credentials', method: 'get', path: '/api/v1/storage/credentials' },
      { anchor: 'delete-storage-credentials', method: 'delete', path: '/api/v1/storage/credentials/{id}' },
    ],
  },
  {
    slug: 'signed-urls',
    group: 'reference',
    operations: [
      { anchor: 'list-signed-urls', method: 'get', path: '/api/v1/signed-urls' },
      { anchor: 'create-a-signed-url', method: 'post', path: '/api/v1/signed-urls' },
      { anchor: 'show-a-signed-url', method: 'get', path: '/api/v1/signed-urls/{id}' },
      { anchor: 'delete-a-signed-url', method: 'delete', path: '/api/v1/signed-urls/{id}' },
      { anchor: 'run-a-signed-url', method: 'get', path: '/api/v1/signed-urls/{id}/run' },
      { anchor: 'head-a-signed-url', method: 'head', path: '/api/v1/signed-urls/{id}/run' },
    ],
  },
  {
    slug: 'sandbox',
    group: 'reference',
    operations: [
      { anchor: 'list-sandbox-hashes', method: 'get', path: '/api/v1/sandbox/hashes' },
      { anchor: 'register-a-sandbox-hash', method: 'post', path: '/api/v1/sandbox/hashes' },
      { anchor: 'delete-a-sandbox-hash', method: 'delete', path: '/api/v1/sandbox/hashes/{hash}' },
    ],
  },
  {
    slug: 'webhooks',
    group: 'reference',
    operations: [
      { anchor: 'create-a-webhook-subscription', method: 'post', path: '/api/v1/webhooks' },
      { anchor: 'list-webhook-subscriptions', method: 'get', path: '/api/v1/webhooks' },
      { anchor: 'show-a-webhook-subscription', method: 'get', path: '/api/v1/webhooks/{id}' },
      { anchor: 'update-a-webhook-subscription', method: 'patch', path: '/api/v1/webhooks/{id}' },
      { anchor: 'delete-a-webhook-subscription', method: 'delete', path: '/api/v1/webhooks/{id}' },
      { anchor: 'send-a-test-webhook', method: 'post', path: '/api/v1/webhooks/{id}/test' },
      { anchor: 'list-webhook-subscription-deliveries', method: 'get', path: '/api/v1/webhooks/{id}/deliveries' },
      { anchor: 'list-webhook-deliveries', method: 'get', path: '/api/webhooks/deliveries' },
      { anchor: 'rotate-webhook-secret', method: 'post', path: '/api/v1/webhooks/secrets/rotate' },
    ],
  },
  {
    slug: 'uploads',
    group: 'reference',
    operations: [
      { anchor: 'start-a-direct-upload', method: 'post', path: '/api/v1/uploads/direct' },
      { anchor: 'upload-a-part', method: 'put', path: '/api/v1/uploads/direct/part' },
      { anchor: 'complete-a-direct-upload', method: 'post', path: '/api/v1/uploads/direct/complete' },
      { anchor: 'abort-a-direct-upload', method: 'delete', path: '/api/v1/uploads/direct/{id}' },
      { anchor: 'create-a-resumable-upload', method: 'post', path: '/api/v1/uploads' },
      { anchor: 'append-a-chunk', method: 'patch', path: '/api/v1/uploads/{id}' },
      { anchor: 'read-the-upload-offset', method: 'head', path: '/api/v1/uploads/{id}' },
      { anchor: 'terminate-a-resumable-upload', method: 'delete', path: '/api/v1/uploads/{id}' },
      { anchor: 'discover-the-upload-capabilities', method: 'options', path: '/api/v1/uploads' },
    ],
  },
  {
    slug: 'downloads',
    group: 'reference',
    operations: [{ anchor: 'download-a-file', method: 'get', path: '/api/storage/file/{key}' }],
  },
  {
    slug: 'formats',
    group: 'reference',
    operations: [
      { anchor: 'list-formats', method: 'get', path: '/api/formats' },
      { anchor: 'list-operations', method: 'get', path: '/api/v1/operations' },
    ],
  },
  {
    slug: 'ocr-languages',
    group: 'reference',
    operations: [{ anchor: 'list-ocr-languages', method: 'get', path: '/api/v1/ocr/languages' }],
  },
  {
    slug: 'archives',
    group: 'reference',
    operations: [{ anchor: 'inspect-an-archive', method: 'post', path: '/api/v1/archives/inspect' }],
  },
  {
    slug: 'usage',
    group: 'reference',
    operations: [{ anchor: 'show-the-daily-allowance', method: 'get', path: '/api/keys/usage' }],
  },
  { slug: 'errors', group: 'reference', operations: [] },
] as const satisfies readonly ApiDocTopicEntry[];

export type ApiDocTopic = (typeof API_DOC_TOPICS)[number];
export type ApiDocTopicSlug = ApiDocTopic['slug'];
export type ApiDocAnchor = ApiDocTopic['operations'][number]['anchor'];

export const API_DOC_SUBPAGES = API_DOC_TOPICS.filter((topic) => topic.slug !== 'introduction');

export function apiDocsHref(slug: ApiDocTopicSlug): string {
  return slug === 'introduction' ? '/api-docs' : `/api-docs/${slug}`;
}

export function findApiDocTopic(slug: string): ApiDocTopic | undefined {
  return API_DOC_TOPICS.find((topic) => topic.slug === slug);
}

export const API_DOC_TOPIC_BY_SLUG = Object.fromEntries(API_DOC_TOPICS.map((topic) => [topic.slug, topic])) as Readonly<
  Record<ApiDocTopicSlug, ApiDocTopic>
>;
