# filefairy-mcp

Zero-dependency Model Context Protocol (MCP) server for the FileFairy conversion API. It exposes tools for listing supported formats, creating conversion jobs, checking job status, waiting for completion, cancelling jobs, and downloading results over stdio JSON-RPC or Streamable HTTP (`POST`/`DELETE` `/mcp`).

Ships dual ESM and CommonJS entrypoints with TypeScript declarations. Requires Node.js 20 or newer.

## Install

```bash
npm install filefairy-mcp
```

## Authentication

Set `FILEFAIRY_API_KEY` in the environment (or pass `--api-key <key>`):

```bash
export FILEFAIRY_API_KEY="YOUR_API_KEY"
```

Optionally override the API endpoint with `FILEFAIRY_BASE_URL` or `--base-url <url>`. The server sends the key as `Authorization: Bearer <key>` only to the configured API origin. When running with `--transport http`, callers can also supply a per-request `Authorization: Bearer <key>` or `X-API-Key: <key>` header (falling back to the server's configured key).

## Usage

### stdio Transport (default)

Configure an MCP client to launch the stdio server:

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

Run the built binary directly during development:

```bash
npm --prefix packages/filefairy-mcp run build
FILEFAIRY_API_KEY="YOUR_API_KEY" node packages/filefairy-mcp/bin/filefairy-mcp.mjs
```

### Streamable HTTP Transport

Start the MCP `2025-03-26` / `2025-06-18` Streamable HTTP server on loopback (`127.0.0.1:3001/mcp` by default):

```bash
FILEFAIRY_API_KEY="YOUR_API_KEY" npx -y filefairy-mcp \
  --transport http \
  --host 127.0.0.1 \
  --port 3001 \
  --allowed-origins https://app.example.com
```

HTTP transport security invariants:
- `POST /mcp` requires `Content-Type: application/json` and an `Accept` header containing `application/json` or `text/event-stream` (`406` otherwise).
- `initialize` mints a cryptographically random `Mcp-Session-Id` UUID; subsequent requests require a valid active `Mcp-Session-Id` (`400` if missing/malformed, `404` if unknown/expired/terminated).
- `DELETE /mcp` terminates an active session (`204`). `GET /mcp` returns `405 Method Not Allowed`.
- `Origin` validation blocks DNS-rebinding attacks (`403`): only loopback origins (`localhost`, `127.0.0.1`, `[::1]`) or origins listed in `--allowed-origins` are permitted.
- JSON request bodies are capped at 1 MiB (`413 Payload Too Large` on overflow).

## Tools

- `list_formats`: list supported formats, categories, and engines. Optional filters: `category`, `source`, `target`, `engine`.
- `convert_file`: upload a local file to the synchronous conversion endpoint. Optional `outputPath` saves the result when the response contains a download URL or inline data URI.
- `create_job`: upload a local file and enqueue an asynchronous conversion job. Supports `targetFormat`, `presetId`, `sourceFormat`, `options`, `tasks`, `graph`, `export`, `webhookUrl`, `webhookSecret`, `tag`, and `idempotencyKey`.
- `get_job`: fetch the current state and result metadata of a job.
- `wait_for_job`: long-poll a job until it reaches a terminal state or the timeout elapses.
- `list_jobs`: list jobs with optional `status`, `limit`, `tag`, and `cursor` filters.
- `cancel_job`: cancel an active job or delete a finished job record.
- `download_result`: download a finished result by `jobId` or `downloadUrl`. With `outputPath` the bytes are written to disk; otherwise the bytes are returned as an embedded base64 resource.

## API

- `createMcpServer(config)`: creates a server with `handleMessage(message)`, `callTool(name, args?)`, and `getTools()`.
- `handleJsonRpcMessage(message, server)`: handles one JSON-RPC request or notification.
- `serveStdio(config, io?)`: serves newline-delimited JSON-RPC over readable/writable stdio streams.
- `createStreamableHttpHandler(config?)`: creates a Node `http.RequestListener` for MCP Streamable HTTP (`POST`/`DELETE` `/mcp`).
- `serveStreamableHttp(config?)`: starts a Streamable HTTP server and returns a handle with `url`, `port`, `activeSessionCount()`, and `close()`.
- `runCli(argv, io?)`: runs the CLI entrypoint (`stdio` or `http`) with injectable IO and fetch for tests.
- `parseCliArgs(argv)`: parses `--transport`, `--host`, `--port`, `--allowed-origins`, `--api-key`, `--base-url`, `--timeout`, `--help`, and `--version`.
- `redactMcpText(text, secrets)`: masks API keys and other secrets before text leaves the server.
- Constants: `MCP_SERVER_NAME`, `MCP_SERVER_VERSION`, `SUPPORTED_PROTOCOL_VERSIONS`, `LATEST_PROTOCOL_VERSION`, `DEFAULT_BASE_URL`, `DEFAULT_HTTP_HOST`, `DEFAULT_HTTP_PORT`, `DEFAULT_HTTP_PATH`, `DEFAULT_HTTP_MAX_BODY_BYTES`.

```ts
import { createMcpServer, handleJsonRpcMessage } from 'filefairy-mcp';

export async function listMcpTools() {
  const server = createMcpServer({
    apiKey: process.env.FILEFAIRY_API_KEY,
    baseUrl: 'https://convert.aquilaxk.site',
  });

  return handleJsonRpcMessage(
    { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    server
  );
}
```

## License

Apache-2.0
