---
title: SDKs, CLI & MCP
description: Official clients in seven languages, the zero-dependency filefairy-cli, the filefairy-mcp server for AI agents, and standalone npm packages.
---

FileFairy ships seven official language SDKs, a zero-dependency CLI, a Model Context Protocol (MCP) server, and three standalone codec packages. Every client and package is distributed under the Apache License 2.0.

## Official SDKs and CLI

Eight official clients live under [sdk/](https://github.com/AquilaXk/filefairy/tree/main/sdk): seven language SDKs and `filefairy-cli`.

| Client | Directory | Package | Runtime |
| --- | --- | --- | --- |
| TypeScript / JavaScript | `sdk/typescript` | `filefairy-sdk` (npm) | Node.js 20+ |
| Python | `sdk/python` | `filefairy-sdk` (PyPI) | Python 3.11+ |
| Go | `sdk/go` | `github.com/AquilaXk/filefairy/sdk/go` | Go 1.22+ (zero deps) |
| PHP | `sdk/php` | `filefairy/sdk` (Packagist) | PHP 8.1+ (zero deps) |
| Java | `sdk/java` | `io.filefairy:filefairy-sdk` (Maven) | Java 11+ (zero deps) |
| Ruby | `sdk/ruby` | `filefairy-sdk` (RubyGems) | Ruby 2.6+ (zero deps) |
| .NET (C#) | `sdk/dotnet` | `FileFairy.Sdk` (NuGet) | .NET 8.0+ (zero deps) |
| CLI | `sdk/cli` | `filefairy-cli` (npm) | Node.js 20+ (zero deps) |

### Shared security and workflow invariants

All eight clients enforce the same rules:

- **Non-empty API key check**: client construction rejects blank API keys immediately.
- **Same-origin auth isolation**: result downloads send `Authorization` only to the configured API origin. Cross-origin storage URLs never receive your API key.
- **Bounded direct multipart uploads**: upload helpers enforce at most 10,000 parts, contiguous unique part numbers, on-demand presign pagination, and automatic expiry refresh.
- **Bounded tus 1.0.0 uploads**: chunked upload helpers verify forward progress on every `Upload-Offset` response.
- **Signed URLs and webhook verification**: local HMAC-SHA256 `signUrl` helpers and constant-time `verifyWebhookSignature` checks with timestamp replay protection.
- **Backoff, usage, webhook rotation, and DLQ helpers**: `Retry-After`-aware exponential backoff, usage status lookups (`getUsage` / `filefairy usage`), CLI webhook secret rotation (`filefairy webhooks secrets rotate`), and webhook dead-letter queue operations (`listDlqEntries`, `getDlqEntry`, `replayDlqEntry`, `deleteDlqEntry`, `clearDlq`, and `filefairy dlq`).

## MCP server (`filefairy-mcp`)

[`packages/filefairy-mcp`](https://github.com/AquilaXk/filefairy/tree/main/packages/filefairy-mcp) is a zero-dependency MCP server for Node.js 20 or newer. It ships dual ESM and CommonJS entrypoints with TypeScript declarations.

### Transports

- **stdio JSON-RPC (default)**: launch directly from an MCP client with `FILEFAIRY_API_KEY` set in the environment:

```json
{
  "mcpServers": {
    "filefairy": {
      "command": "npx",
      "args": ["-y", "filefairy-mcp"],
      "env": {
        "FILEFAIRY_API_KEY": "YOUR_API_KEY"
      }
    }
  }
}
```

- **Streamable HTTP (`POST` and `DELETE /mcp`)**: start a loopback HTTP server (`127.0.0.1:3001/mcp` by default):

```bash
FILEFAIRY_API_KEY="YOUR_API_KEY" npx -y filefairy-mcp \
  --transport http \
  --host 127.0.0.1 \
  --port 3001 \
  --allowed-origins https://app.example.com
```

HTTP transport security rules:

- `initialize` mints a random `Mcp-Session-Id` UUID. Follow-up requests must present an active `Mcp-Session-Id` (`400` if missing or malformed, `404` if unknown or closed).
- `DELETE /mcp` terminates an active session with `204`. `GET /mcp` returns `405`.
- `Origin` checks block DNS-rebinding attacks with `403`. Only loopback origins (`localhost`, `127.0.0.1`, `[::1]`) or origins in `--allowed-origins` pass.
- JSON request bodies are capped at 1 MiB (`413` on overflow). Callers can also supply a per-request `Authorization: Bearer` or `X-API-Key` header.

### Available MCP tools

| Tool | Purpose |
| --- | --- |
| `list_formats` | List supported formats, categories, and engines with optional `category`, `source`, `target`, and `engine` filters. |
| `convert_file` | Upload a local file for synchronous conversion and optionally save the output to `outputPath`. |
| `create_job` | Upload a local file and enqueue an asynchronous job, `tasks` pipeline, or `graph` DAG. |
| `get_job` | Fetch the current status and result metadata of a job. |
| `wait_for_job` | Long-poll a job until it finishes or the timeout elapses. |
| `list_jobs` | List jobs with optional `status`, `limit`, `tag`, and `cursor` filters. |
| `cancel_job` | Cancel an active job or remove a finished job record. |
| `download_result` | Download a finished result by `jobId` or `downloadUrl` to disk or as a base64 resource. |

## Standalone npm packages

Three reusable libraries live alongside `filefairy-mcp` under [packages/](https://github.com/AquilaXk/filefairy/tree/main/packages). Each requires Node.js 20 or newer and ships dual ESM and CommonJS entrypoints with TypeScript declarations.

- **[`filefairy-archive`](https://github.com/AquilaXk/filefairy/tree/main/packages/filefairy-archive)**: fail-closed in-process readers for ACE 1.0/2.0 (`.ace`), ALZ (`.alz`), SEA ARC (`.arc`), Classic HFS (`.hfs`, `.img`, `.dmg`), RZIP (`.rz`), and stored RAR 4.x (`.rar`). Enforces path-traversal rejection, archive-bomb limits, and CRC verification.
- **[`filefairy-format-signatures`](https://github.com/AquilaXk/filefairy/tree/main/packages/filefairy-format-signatures)**: zero-dependency magic-byte MIME sniffer, container signature matcher (ZIP/OOXML/ODF/EPUB/HWPX, ISO BMFF, RIFF, EBML, OLE2/CFBF, PDF, JPEG XL, DjVu, DGN, PalmDB, executables), and extension-spoof detector.
- **[`filefairy-subtitles`](https://github.com/AquilaXk/filefairy/tree/main/packages/filefairy-subtitles)**: zero-dependency parser, header sniffer, and cue counter for SubRip (`.srt`), WebVTT (`.vtt`), Advanced SubStation Alpha (`.ass`), SubStation Alpha (`.ssa`), and MicroDVD (`.sub`).
