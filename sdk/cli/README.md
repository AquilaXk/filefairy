# FileFairy CLI

Zero-dependency command-line client for the FileFairy file conversion API (`https://convert.aquilaxk.site`). Requires Node.js 20 or newer.

## Install

```bash
npm install -g filefairy-cli
```

Or run without installing globally:

```bash
npx filefairy-cli --help
```

## Authentication

Set `FILEFAIRY_API_KEY` in your environment (or pass `--api-key <key>`):

```bash
export FILEFAIRY_API_KEY="YOUR_API_KEY"
```

Optionally override the endpoint with `FILEFAIRY_BASE_URL` or `--base-url <url>`.

## Usage

```bash
# Convert a local file
filefairy convert input.png --to webp --out output.webp

# Inspect supported formats
filefairy formats --from pdf

# Manage asynchronous jobs
filefairy jobs status <job-id>
filefairy jobs wait <job-id>

# Check credits and usage
filefairy usage

# Inspect or replay failed webhook deliveries
filefairy dlq list --limit 50
filefairy dlq replay <entry-id>
filefairy dlq clear

# Rotate a webhook signing secret with a 24-hour dual-signature grace period
filefairy webhooks secrets rotate --endpoint-id <endpoint-id> --grace-hours 24 --json

# Generate a local HMAC-SHA256 Signed URL
filefairy signed-url sign --base-id <id> --secret <secret> --job '<json>'
```

Pass `--max-retries <n>` to retry `409/429/502/503/504` responses and network errors. `Retry-After` headers (delta-seconds or HTTP-date) are honored up to 30 seconds; otherwise retries use capped exponential backoff. `webhooks dlq list|get|replay|delete|clear` is an alias of `dlq`.

Run `filefairy --help` for the full command reference.

## License

Apache-2.0
