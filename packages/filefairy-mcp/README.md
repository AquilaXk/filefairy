# filefairy-mcp

Zero-dependency Model Context Protocol (MCP) server for the FileFairy conversion API. It exposes tools for listing supported formats, creating conversion jobs, checking job status, waiting for completion, cancelling jobs, and downloading results over stdio JSON-RPC.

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

Optionally override the API endpoint with `FILEFAIRY_BASE_URL` or `--base-url <url>`. The server sends the key as `Authorization: Bearer <key>` only to the configured API origin.

## Usage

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
- `runCli(argv, io?)`: runs the CLI entrypoint with injectable IO and fetch for tests.
- `parseCliArgs(argv)`: parses `--api-key`, `--base-url`, `--timeout`, `--help`, and `--version`.
- `redactMcpText(text, secrets)`: masks API keys and other secrets before text leaves the server.
- Constants: `MCP_SERVER_NAME`, `MCP_SERVER_VERSION`, `SUPPORTED_PROTOCOL_VERSIONS`, `LATEST_PROTOCOL_VERSION`, `DEFAULT_BASE_URL`.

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
