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

# Generate a local HMAC-SHA256 Signed URL
filefairy signed-url sign --base-id <id> --secret <secret> --job '<json>'
```

Run `filefairy --help` for the full command reference.

## License

Apache-2.0
