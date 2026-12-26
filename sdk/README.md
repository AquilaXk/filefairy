# FileFairy Official SDKs and CLI

Official clients for the FileFairy REST API (`https://convert.aquilaxk.site`), licensed under Apache-2.0.

| Language | Directory | Package | Runtime |
| --- | --- | --- | --- |
| TypeScript / JavaScript | `sdk/typescript` | `filefairy-sdk` (npm) | Node.js 20+ |
| Python | `sdk/python` | `filefairy-sdk` (PyPI) | Python 3.11+ |
| Go | `sdk/go` | `github.com/AquilaXk/filefairy/sdk/go` | Go 1.22+ (zero deps) |
| PHP | `sdk/php` | `filefairy/sdk` (Packagist) | PHP 8.1+ (zero deps) |
| Java | `sdk/java` | `io.filefairy:filefairy-sdk` (Maven) | Java 11+ (zero deps) |
| Ruby | `sdk/ruby` | `filefairy-sdk` (RubyGems) | Ruby 2.6+ (zero deps) |
| .NET (C#) | `sdk/dotnet` | `FileFairy.Sdk` (NuGet) | .NET 8.0+ (zero deps) |
| CLI | `sdk/cli` | `filefairy-cli` (npm) | Node.js 20+ (zero deps) |

Every SDK enforces the same security invariants:

- Non-empty API key validation on client construction.
- Same-origin `Authorization` header isolation on result downloads (cross-origin storage URLs never receive the API key).
- Bounded direct multipart uploads (`MAX_MULTIPART_PARTS = 10_000`, positive integer part size, contiguous/unique part numbers, on-demand presign pagination, 10 s expiry leeway refresh).
- Bounded TUS 1.0 chunked uploads with strict `Upload-Offset` forward-progress validation.
- Local HMAC-SHA256 Signed URL signing (`signUrl`) and constant-time Standard Webhooks / legacy signature verification (`verifyWebhookSignature`) with timestamp replay tolerance.
- Retry-After-aware exponential backoff helpers, plus account quota usage and webhook dead-letter queue helpers across all 7 language SDKs and the CLI (`getUsage` / `get_usage` / `GetUsage` / `GetUsageAsync`, `listDlqEntries`, `getDlqEntry`, `replayDlqEntry`, `deleteDlqEntry`, `clearDlq`, and `filefairy usage` / `filefairy dlq`).
