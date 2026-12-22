# FileFairy Python SDK

Python 3.11 or newer.

## Install

```bash
pip install filefairy-sdk
```

The distribution name on PyPI is `filefairy-sdk`, and the Python import package is `filefairy`.

- `filefairy/_generated` is written by `npm run sdk:generate` (openapi-python-client, from `GET /api/v1/openapi.json`). It holds one
  module per operation under `api/default` and the attrs models under `models`. `npm run sdk:check` fails when it is out of date.
- `filefairy/client.py` is hand-written: upload a file, poll a job, download the result. `FileFairyClient.generated` is the
  authenticated generated client, for every other operation.

```python
from filefairy import FileFairyClient

client = FileFairyClient(api_key="ec_live_...")
job = client.create_job(open("report.docx", "rb"), "pdf", filename="report.docx")
done = client.wait_for_job(job.job_id)
pdf = client.download(done.result.download_url)
```

## Retries, usage, and webhook DLQ

Set `max_retries` (and optionally `retry_base_delay`) to retry idempotent requests on `409/429/502/503/504` and network failures. Responses that send `Retry-After` (delta-seconds or HTTP-date) wait for that bounded delay; otherwise the client uses capped exponential backoff. `parse_retry_after_seconds` and `compute_retry_delay_seconds` are exported from `filefairy` for custom retry loops.

```python
usage = client.get_usage()
dlq = client.list_dlq_entries(limit=50)
if dlq.get("entries"):
    client.replay_dlq_entry(dlq["entries"][0]["id"])
```

`get_dlq_entry`, `replay_dlq_entry`, `delete_dlq_entry`, and `clear_dlq` cover the rest of the webhook dead-letter queue.
