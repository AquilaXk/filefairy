# FileFairy TypeScript SDK

Node.js 20 or newer. Ships dual ESM and CommonJS entrypoints with TypeScript declarations.

## Install

```bash
npm install filefairy-sdk
```

- `src/generated` is written by `npm run sdk:generate` (`openapi-typescript`, from `GET /api/v1/openapi.json`). It holds the generated OpenAPI paths, operations, and component schemas. `npm run sdk:check` fails when it is out of date.
- `src/client.ts` is hand-written: upload a file, poll a job, download the result, and verify webhook signatures. `client.api` is the authenticated `openapi-fetch` client for every other operation.

```ts
import { FileFairyClient } from 'filefairy-sdk';

const client = new FileFairyClient({ apiKey: 'ec_live_...' });
const job = await client.createJob({
  file: new Blob(['name,age\nAda,36\n'], { type: 'text/csv' }),
  filename: 'people.csv',
  targetFormat: 'json',
});
const done = await client.waitForJob(job.jobId);
if (!done.result?.downloadUrl) {
  throw new Error(`Job did not produce a download URL (status: ${done.status ?? 'unknown'})`);
}
const output = await client.download(done.result.downloadUrl);
```

## Retries, usage, and webhook DLQ

Set `maxRetries` (and optionally `retryBaseDelayMs`) to retry idempotent requests on `409/429/502/503/504` and network failures. Responses that send `Retry-After` (delta-seconds or HTTP-date) wait for that bounded delay; otherwise the client uses capped exponential backoff. `parseRetryAfterMs(header, attempt, baseDelayMs)` and `parseRetryAfterHeaderMs(header)` are exported for custom retry loops.

```ts
const usage = await client.getUsage();
const dlq = await client.listDlqEntries({ limit: 50 });
if (dlq.entries?.[0]?.id) {
  await client.replayDlqEntry(dlq.entries[0].id);
}
```

`getDlqEntry(id)`, `replayDlqEntry(id)`, `deleteDlqEntry(id)`, and `clearDlq()` cover the rest of the webhook dead-letter queue.
