# FileFairy TypeScript SDK

Node.js 24 or newer. Ships dual ESM and CommonJS entrypoints with TypeScript declarations.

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
