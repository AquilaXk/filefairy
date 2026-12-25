# FileFairy Ruby SDK

Ruby 2.6 or newer. Uses only the Ruby standard library (`net/http`, `json`, `openssl`, `base64`, `uri`) with zero external runtime gems.

## Install

```bash
gem install filefairy-sdk
```

Or add to your `Gemfile`:

```ruby
gem "filefairy-sdk", "~> 2.0"
```

## Quickstart

```ruby
require "filefairy"

client = FileFairy::Client.new(api_key: "ec_live_...")
job = client.create_job(
  file: "name,age\nAda,36\n",
  filename: "people.csv",
  target_format: "json"
)
done = client.wait_for_job(job["jobId"])
output = client.download(done.dig("result", "downloadUrl"))
```

## Capabilities

- Synchronous and asynchronous file conversion (`convert`, `create_job`, `create_graph_job`, `create_named_tasks_job`)
- Job lifecycle management (`get_job`, `list_jobs`, `cancel_job`, `wait_for_job`, `wait_for_job_server`)
- Origin-isolated result downloads (`download`, `download_stream`)
- Resumable TUS 1.0 uploads (`upload_tus`) and bounded direct multipart uploads (`upload_multipart`)
- Archive inspection, storage credentials, conversion presets, watched sources, signed URLs, sandbox hashes, OCR languages, formats, account usage (`get_usage`), and webhook DLQ (`list_dlq_entries`, `get_dlq_entry`, `replay_dlq_entry`, `delete_dlq_entry`, `clear_dlq`)
- Local HMAC-SHA256 Signed URL generation (`FileFairy::Client.sign_url`) and Standard Webhooks / legacy signature verification (`FileFairy::Client.verify_webhook_signature`)
