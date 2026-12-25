import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_BASE_URL,
  LATEST_PROTOCOL_VERSION,
  MCP_SERVER_NAME,
  MCP_SERVER_VERSION,
  CLI_USAGE,
  createMcpServer,
  handleJsonRpcMessage,
  parseCliArgs,
  redactMcpText,
  runCli,
  serveStdio,
  type JsonRpcResponse,
  type McpServer,
  type McpToolResult,
} from '../packages/filefairy-mcp/src/index';

const ROOT = path.resolve(__dirname, '..');
const PACKAGE_DIR = path.join(ROOT, 'packages', 'filefairy-mcp');

interface CapturedRequest {
  method: string;
  url: string;
  auth: string | undefined;
  idempotencyKey: string | undefined;
  prefer: string | undefined;
  contentType: string | undefined;
  bodyText: string;
}

type StubHandler = (req: http.IncomingMessage, res: http.ServerResponse, body: Buffer) => void | Promise<void>;

function makeOutput(): { stream: Writable; text: () => string } {
  let chunks = '';
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks += chunk.toString();
      callback();
    },
  });
  return { stream, text: () => chunks };
}

function expectSingleResponse(response: JsonRpcResponse | JsonRpcResponse[] | null): JsonRpcResponse {
  expect(Array.isArray(response)).toBe(false);
  expect(response === null).toBe(false);
  return response as JsonRpcResponse;
}

async function invokeTool(server: McpServer, name: string, args: Record<string, unknown> = {}): Promise<McpToolResult> {
  const response = expectSingleResponse(
    await handleJsonRpcMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, server)
  );
  expect(response.error).toBeUndefined();
  return response.result as McpToolResult;
}

function parseToolJson(result: McpToolResult): Record<string, unknown> {
  expect(result.isError).not.toBe(true);
  expect(result.content[0]?.type).toBe('text');
  const text = result.content[0]?.type === 'text' ? result.content[0].text : '';
  return JSON.parse(text) as Record<string, unknown>;
}

describe('FileFairy MCP server package and CLI surface', () => {
  it('follows standalone feature package conventions and keeps metadata in sync', async () => {
    const pkg = JSON.parse(await fs.readFile(path.join(PACKAGE_DIR, 'package.json'), 'utf8')) as {
      name: string;
      version: string;
      license: string;
      files: string[];
      sideEffects: string[];
      engines: Record<string, string>;
      bin: Record<string, string>;
      dependencies?: Record<string, string>;
      publishConfig: Record<string, unknown>;
    };
    expect(pkg.name).toBe(MCP_SERVER_NAME);
    expect(pkg.version).toBe(MCP_SERVER_VERSION);
    expect(pkg.license).toBe('Apache-2.0');
    expect(pkg.dependencies).toBeUndefined();
    expect(pkg.sideEffects).toEqual(['./bin/filefairy-mcp.mjs']);
    expect(pkg.engines.node).toBe('>=20.0.0');
    expect(pkg.files).toEqual(expect.arrayContaining(['bin', 'dist', 'CHANGELOG.md', 'README.md', 'LICENSE']));
    expect(pkg.bin['filefairy-mcp']).toBe('./bin/filefairy-mcp.mjs');
    expect(pkg.publishConfig).toEqual({
      access: 'public',
      provenance: true,
      registry: 'https://registry.npmjs.org/',
    });

    const manifest = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    expect(manifest.dependencies['filefairy-mcp']).toBe('*');
    expect(DEFAULT_BASE_URL).toBe('https://convert.aquilaxk.site');
    expect(LATEST_PROTOCOL_VERSION).toBe('2025-06-18');

    const readme = await fs.readFile(path.join(PACKAGE_DIR, 'README.md'), 'utf8');
    expect(readme).toContain('FILEFAIRY_API_KEY');
    expect(readme).toContain('list_formats');
    expect(readme).toContain('download_result');
    expect(readme).toContain('callTool');
    expect(readme).toContain('Node.js 20');
    expect(readme.toLowerCase()).not.toContain('easyconvert');
  });

  it('parses CLI flags, validates --timeout and missing values, and masks API keys in error text', async () => {
    expect(
      parseCliArgs(['--api-key', 'ff_test_key', '--base-url=https://api.example.test', '--timeout', '120000', '--help'])
    ).toEqual({
      help: true,
      version: false,
      apiKey: 'ff_test_key',
      baseUrl: 'https://api.example.test',
      timeoutMs: 120_000,
    });
    expect(parseCliArgs(['--timeout=45000'])).toEqual({ help: false, version: false, timeoutMs: 45_000 });
    expect(parseCliArgs(['--version'])).toEqual({ help: false, version: true });
    expect(() => parseCliArgs(['--unknown'])).toThrow('Unknown argument');

    // Reject missing, empty, or flag-like values for value-taking flags
    for (const badArgs of [
      ['--api-key'],
      ['--api-key', '--base-url', 'https://api.example.test'],
      ['--api-key='],
      ['--base-url'],
      ['--base-url', '--help'],
      ['--base-url='],
      ['--timeout'],
      ['--timeout', '--api-key', 'ff_key'],
      ['--timeout='],
    ]) {
      expect(() => parseCliArgs(badArgs), `expected rejection for ${badArgs.join(' ')}`).toThrow('Missing value');
    }

    // Reject non-positive, NaN, float, or non-numeric --timeout values
    for (const badTimeout of ['0', '-50', 'NaN', 'Infinity', 'abc', '12.5', '100ms']) {
      expect(() => parseCliArgs([`--timeout=${badTimeout}`]), `expected rejection for --timeout=${badTimeout}`).toThrow(
        'Invalid value for --timeout'
      );
    }

    const masked = redactMcpText('rejected token ff_secret_value', ['ff_secret_value']);
    expect(masked).toBe('rejected token ***');

    const stdout = makeOutput();
    const stderr = makeOutput();
    const helpCode = await runCli(['--help'], { stdout: stdout.stream, stderr: stderr.stream });
    expect(helpCode).toBe(0);
    expect(stdout.text()).toBe(CLI_USAGE);
    expect(stdout.text()).toContain('--timeout <ms>');
    expect(stderr.text()).toBe('');

    const versionOut = makeOutput();
    const versionCode = await runCli(['--version'], { stdout: versionOut.stream, stderr: makeOutput().stream });
    expect(versionCode).toBe(0);
    expect(versionOut.text()).toBe(`${MCP_SERVER_VERSION}\n`);

    const leakKey = 'ff_mcp_cli_secret_value';
    const failErr = makeOutput();
    const failCode = await runCli(['--api-key', leakKey, '--bad-flag'], {
      stdout: makeOutput().stream,
      stderr: failErr.stream,
    });
    expect(failCode).toBe(1);
    expect(failErr.text()).not.toContain(leakKey);
    expect(failErr.text()).toContain('Unknown argument');

    const missingFlagErr = makeOutput();
    const missingFlagCode = await runCli(['--api-key', '--base-url', 'https://api.example.test'], {
      stdout: makeOutput().stream,
      stderr: missingFlagErr.stream,
    });
    expect(missingFlagCode).toBe(1);
    expect(missingFlagErr.text()).toContain('Missing value for --api-key');
  });
});

describe('FileFairy MCP JSON-RPC protocol', () => {
  it('handles initialize, tools/list, ping, notifications, and protocol errors', async () => {
    const server = createMcpServer({ apiKey: 'ff_protocol_test_key' });

    const init = expectSingleResponse(
      await handleJsonRpcMessage(
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
        server
      )
    );
    expect(init.id).toBe(1);
    expect(init.result).toMatchObject({
      protocolVersion: '2024-11-05',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
    });

    const fallback = expectSingleResponse(
      await handleJsonRpcMessage(
        { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } },
        server
      )
    );
    expect((fallback.result as { protocolVersion: string }).protocolVersion).toBe(LATEST_PROTOCOL_VERSION);

    const initializedNotification = await handleJsonRpcMessage(
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      server
    );
    expect(initializedNotification).toBeNull();

    const tools = expectSingleResponse(
      await handleJsonRpcMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }, server)
    );
    const toolList = (tools.result as { tools: Array<{ name: string; inputSchema: { type: string } }> }).tools;
    expect(toolList.map((tool) => tool.name)).toEqual([
      'list_formats',
      'convert_file',
      'create_job',
      'get_job',
      'wait_for_job',
      'list_jobs',
      'cancel_job',
      'download_result',
    ]);
    for (const tool of toolList) {
      expect(tool.inputSchema.type).toBe('object');
    }

    const ping = expectSingleResponse(
      await handleJsonRpcMessage({ jsonrpc: '2.0', id: 4, method: 'ping' }, server)
    );
    expect(ping.result).toEqual({});

    const unknownMethod = expectSingleResponse(
      await handleJsonRpcMessage({ jsonrpc: '2.0', id: 5, method: 'does/not/exist' }, server)
    );
    expect(unknownMethod.error?.code).toBe(-32601);

    const unknownTool = expectSingleResponse(
      await handleJsonRpcMessage(
        { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'missing_tool', arguments: {} } },
        server
      )
    );
    expect(unknownTool.error?.code).toBe(-32602);

    const invalidRequest = expectSingleResponse(
      await handleJsonRpcMessage({ jsonrpc: '1.0', id: 7, method: 'ping' }, server)
    );
    expect(invalidRequest.error?.code).toBe(-32600);

    // Malformed objects lacking id must return -32600 with id: null (JSON-RPC 2.0)
    for (const malformed of [{}, { jsonrpc: '2.0' }, { jsonrpc: '1.0', method: 'ping' }, { jsonrpc: '2.0', method: '' }]) {
      const malformedRes = expectSingleResponse(await handleJsonRpcMessage(malformed, server));
      expect(malformedRes).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32600 } });
    }

    // Valid notifications without id still return null
    expect(await handleJsonRpcMessage({ jsonrpc: '2.0', method: 'notifications/cancelled' }, server)).toBeNull();

    // create_job inputSchema must not require filePath and must accept object or array tasks
    const createJobTool = server.getTools().find((t) => t.name === 'create_job');
    expect(createJobTool).toBeDefined();
    expect(createJobTool?.inputSchema.required).toBeUndefined();
    const createJobProps = createJobTool?.inputSchema.properties as Record<string, unknown>;
    expect(createJobProps.storageKey).toBeDefined();
    expect(createJobProps.uploadId).toBeDefined();
    expect(createJobProps.tasks).toMatchObject({
      oneOf: [{ type: 'object' }, { type: 'array' }],
    });

    const noTools = expectSingleResponse(
      await handleJsonRpcMessage({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: {} }, server)
    );
    expect(noTools.error?.code).toBe(-32602);
  });

  it('isolates per-line stdio errors and enforces stdio line buffer caps without stalling subsequent requests', async () => {
    // 1. Poison-pill resilience: throwing on the 1st write must not break the 2nd request
    let writeCalls = 0;
    const poisonOut = makeOutput();
    const originalWrite = poisonOut.stream.write.bind(poisonOut.stream);
    poisonOut.stream.write = ((chunk: unknown, ...rest: unknown[]) => {
      writeCalls += 1;
      if (writeCalls === 1) {
        throw new Error('simulated transient stdout failure');
      }
      return (originalWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof poisonOut.stream.write;
    const poisonInput = Readable.from([
      '{"jsonrpc":"2.0","id":1,"method":"ping"}\n',
      '{"jsonrpc":"2.0","id":2,"method":"ping"}\n',
    ]);
    await serveStdio({ apiKey: 'ff_poison_test_key' }, { stdin: poisonInput, stdout: poisonOut.stream });
    const parsedPoisonOut = poisonOut
      .text()
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as JsonRpcResponse);
    expect(parsedPoisonOut.some((r) => r.error?.code === -32603)).toBe(true);
    expect(parsedPoisonOut.some((r) => r.id === 2 && r.error === undefined)).toBe(true);

    // 2. Stdio line buffer cap: oversized lines (single-chunk and multi-chunk) return -32600 and recovery works
    const capStdout = makeOutput();
    const oversizedPayload = `{"jsonrpc":"2.0","id":9,"method":"ping","pad":"${'x'.repeat(200)}"}`;
    const capInput = Readable.from([
      `${oversizedPayload}\n`,
      '{"jsonrpc":"2.0","id":10,"method":"ping"}\n',
      oversizedPayload.slice(0, 90),
      oversizedPayload.slice(90),
      '\n{"jsonrpc":"2.0","id":11,"method":"ping"}\n',
    ]);
    await serveStdio(
      { apiKey: 'ff_cap_test_key', maxStdioLineBytes: 128 },
      { stdin: capInput, stdout: capStdout.stream }
    );
    const capResponses = capStdout
      .text()
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as JsonRpcResponse);
    expect(capResponses).toHaveLength(4);
    expect(capResponses[0]).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32600 } });
    expect(capResponses[0].error?.message).toContain('128 bytes');
    expect(capResponses[1]).toEqual({ jsonrpc: '2.0', id: 10, result: {} });
    expect(capResponses[2]).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32600 } });
    expect(capResponses[3]).toEqual({ jsonrpc: '2.0', id: 11, result: {} });
  });

  it('serves newline-delimited stdio JSON-RPC and reports parse errors', async () => {
    const stdout = makeOutput();
    const input = Readable.from([
      '{"jsonrpc":"2.0","id":1,"method":"ping"}\n',
      '{not valid json}\n',
      '{"jsonrpc":"2.0","method":"notifications/initialized"}\n',
      '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}\n',
    ]);
    await serveStdio({ apiKey: 'ff_stdio_test_key' }, { stdin: input, stdout: stdout.stream });
    const responses = stdout
      .text()
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as JsonRpcResponse);
    expect(responses).toHaveLength(3);
    expect(responses[0]).toEqual({ jsonrpc: '2.0', id: 1, result: {} });
    expect(responses[1]).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32700 } });
    expect(responses[2].id).toBe(2);
    expect((responses[2].result as { tools: unknown[] }).tools).toHaveLength(8);
  });
});

describe('FileFairy MCP tools against HTTP endpoints', () => {
  let tmpDir = '';
  let primary: http.Server | undefined;
  let secondary: http.Server | undefined;
  let primaryUrl = '';
  let secondaryUrl = '';
  const requests: CapturedRequest[] = [];
  const secondaryRequests: CapturedRequest[] = [];

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ff-mcp-test-'));
    requests.length = 0;
    secondaryRequests.length = 0;
  });

  afterEach(async () => {
    for (const server of [primary, secondary]) {
      if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    primary = undefined;
    secondary = undefined;
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function startPrimary(handler: StubHandler): Promise<string> {
    primary = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks);
      requests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        auth: req.headers.authorization,
        idempotencyKey: typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'] : undefined,
        prefer: typeof req.headers.prefer === 'string' ? req.headers.prefer : undefined,
        contentType: typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined,
        bodyText: body.toString('utf8'),
      });
      await handler(req, res, body);
    });
    await new Promise<void>((resolve) => primary!.listen(0, '127.0.0.1', resolve));
    primaryUrl = `http://127.0.0.1:${(primary.address() as AddressInfo).port}`;
    return primaryUrl;
  }

  async function startSecondary(handler: StubHandler): Promise<string> {
    secondary = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks);
      secondaryRequests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        auth: req.headers.authorization,
        idempotencyKey: undefined,
        prefer: undefined,
        contentType: typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined,
        bodyText: body.toString('utf8'),
      });
      await handler(req, res, body);
    });
    await new Promise<void>((resolve) => secondary!.listen(0, '127.0.0.1', resolve));
    secondaryUrl = `http://127.0.0.1:${(secondary.address() as AddressInfo).port}`;
    return secondaryUrl;
  }

  function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  }

  it('exposes formats, job lifecycle, conversion, and result download tools with API key auth', async () => {
    const apiKey = `ff_mcp_test_token_${Math.random().toString(36).slice(2)}`;
    const inputPath = path.join(tmpDir, 'sample.csv');
    const outputPath = path.join(tmpDir, 'out', 'result.webp');
    const inlineSavedPath = path.join(tmpDir, 'sync-result.txt');
    await fs.writeFile(inputPath, 'name,age\nAda,36\n', 'utf8');
    let convertMode: 'accepted' | 'inline' = 'accepted';
    let jobDownloadUrl = '/api/storage/file/result-key';

    const baseUrl = await startPrimary((req, res) => {
      const url = new URL(req.url ?? '/', 'http://stub.local');
      if (req.method === 'GET' && url.pathname === '/api/formats') {
        sendJson(res, 200, { success: true, count: 1, query: url.search, formats: [{ id: 'png' }] });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/jobs') {
        sendJson(res, 202, { success: true, jobId: 'job_1', statusUrl: '/api/v1/jobs/job_1' });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/jobs/job_1') {
        sendJson(res, 200, {
          jobId: 'job_1',
          status: 'completed',
          result: { downloadUrl: jobDownloadUrl, filename: 'result.webp', mimeType: 'image/webp' },
        });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/jobs/job_1/wait') {
        sendJson(res, 200, { jobId: 'job_1', status: 'completed', timeout: url.searchParams.get('timeout') });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/jobs') {
        sendJson(res, 200, { jobs: [{ jobId: 'job_1', status: 'completed' }], count: 1, query: url.search });
        return;
      }
      if (req.method === 'DELETE' && url.pathname === '/api/v1/jobs/job_1') {
        sendJson(res, 200, { success: true, deleted: true });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/storage/file/result-key') {
        res.writeHead(200, { 'Content-Type': 'image/webp' });
        res.end(Buffer.from([1, 2, 3, 4]));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/convert') {
        if (convertMode === 'inline') {
          const payload = Buffer.from('converted text', 'utf8').toString('base64');
          sendJson(res, 200, { success: true, dataUri: `data:text/plain;base64,${payload}` });
        } else {
          sendJson(res, 202, { status: 'accepted', jobId: 'job_conv' });
        }
        return;
      }
      sendJson(res, 404, { title: 'Not Found', detail: `${req.method} ${url.pathname}` });
    });

    const server = createMcpServer({ apiKey, baseUrl });

    const listFormatsResult = parseToolJson(await invokeTool(server, 'list_formats', { category: 'image', source: 'png' }));
    expect(listFormatsResult).toEqual({
      success: true,
      count: 1,
      query: '?category=image&source=png',
      formats: [{ id: 'png' }],
    });
    expect(requests[0].url).toBe('/api/formats?category=image&source=png');
    expect(requests[0].auth).toBe(`Bearer ${apiKey}`);

    const createResult = parseToolJson(
      await invokeTool(server, 'create_job', {
        filePath: inputPath,
        targetFormat: 'webp',
        sourceFormat: 'csv',
        options: { quality: 80 },
        tag: 'batch',
        idempotencyKey: 'idem-1',
      })
    );
    expect(createResult).toEqual({ success: true, jobId: 'job_1', statusUrl: '/api/v1/jobs/job_1' });
    const jobRequest = requests.find((request) => request.method === 'POST' && request.url === '/api/v1/jobs');
    expect(jobRequest?.auth).toBe(`Bearer ${apiKey}`);
    expect(jobRequest?.idempotencyKey).toBe('idem-1');
    expect(jobRequest?.contentType).toContain('multipart/form-data');
    expect(jobRequest?.bodyText).toContain('filename="sample.csv"');
    expect(jobRequest?.bodyText).toContain('name,age');
    expect(jobRequest?.bodyText).toContain('name="targetFormat"');
    expect(jobRequest?.bodyText).toContain('webp');
    expect(jobRequest?.bodyText).toContain('{"quality":80}');
    expect(jobRequest?.bodyText).toContain('name="tag"');

    const getResult = parseToolJson(await invokeTool(server, 'get_job', { jobId: 'job_1' }));
    expect(getResult).toMatchObject({ jobId: 'job_1', status: 'completed' });

    const waitResult = parseToolJson(await invokeTool(server, 'wait_for_job', { jobId: 'job_1', timeoutSeconds: 5 }));
    expect(waitResult).toEqual({ jobId: 'job_1', status: 'completed', timeout: '5' });
    const waitRequest = requests.find((request) => request.url.startsWith('/api/v1/jobs/job_1/wait'));
    expect(waitRequest?.url).toBe('/api/v1/jobs/job_1/wait?timeout=5');
    expect(waitRequest?.auth).toBe(`Bearer ${apiKey}`);

    const listJobsResult = parseToolJson(
      await invokeTool(server, 'list_jobs', { status: 'completed', limit: 5, tag: 'batch' })
    );
    expect(listJobsResult).toEqual({
      jobs: [{ jobId: 'job_1', status: 'completed' }],
      count: 1,
      query: '?status=completed&limit=5&tag=batch',
    });

    const cancelResult = parseToolJson(await invokeTool(server, 'cancel_job', { jobId: 'job_1' }));
    expect(cancelResult).toEqual({ success: true, deleted: true });

    const downloadResult = parseToolJson(
      await invokeTool(server, 'download_result', { jobId: 'job_1', outputPath })
    );
    expect(downloadResult).toMatchObject({
      success: true,
      jobId: 'job_1',
      bytes: 4,
      contentType: 'image/webp',
      filename: 'result.webp',
      outputPath: path.resolve(outputPath),
    });
    const saved = await fs.readFile(outputPath);
    expect([...saved]).toEqual([1, 2, 3, 4]);
    const downloadRequest = requests.find(
      (request) => request.method === 'GET' && request.url === '/api/storage/file/result-key'
    );
    expect(downloadRequest?.auth).toBe(`Bearer ${apiKey}`);

    const inlineResult = await invokeTool(server, 'download_result', { jobId: 'job_1' });
    expect(inlineResult.isError).not.toBe(true);
    expect(inlineResult.content).toHaveLength(2);
    expect(parseToolJson(inlineResult)).toMatchObject({ success: true, inline: true, bytes: 4 });
    const resourceContent = inlineResult.content[1];
    expect(resourceContent).toMatchObject({
      type: 'resource',
      resource: {
        mimeType: 'image/webp',
        blob: Buffer.from([1, 2, 3, 4]).toString('base64'),
      },
    });

    const acceptedResult = parseToolJson(
      await invokeTool(server, 'convert_file', { filePath: inputPath, targetFormat: 'pdf', respondAsync: true })
    );
    expect(acceptedResult).toEqual({ status: 'accepted', jobId: 'job_conv' });
    const convertRequest = requests.find((request) => request.method === 'POST' && request.url === '/api/v1/convert');
    expect(convertRequest?.prefer).toBe('respond-async');
    expect(convertRequest?.auth).toBe(`Bearer ${apiKey}`);
    expect(convertRequest?.bodyText).toContain('name="file"');

    convertMode = 'inline';
    const syncResult = parseToolJson(
      await invokeTool(server, 'convert_file', { filePath: inputPath, targetFormat: 'txt', outputPath: inlineSavedPath })
    );
    expect(syncResult).toMatchObject({ success: true, savedTo: path.resolve(inlineSavedPath), bytes: 14 });
    expect(await fs.readFile(inlineSavedPath, 'utf8')).toBe('converted text');

    const secondaryBase = await startSecondary((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('external result');
    });
    jobDownloadUrl = `${secondaryBase}/external-result`;
    const crossOrigin = await invokeTool(server, 'download_result', { jobId: 'job_1' });
    expect(parseToolJson(crossOrigin)).toMatchObject({ success: true, bytes: 15, contentType: 'text/plain' });
    expect(secondaryRequests).toHaveLength(1);
    expect(secondaryRequests[0].auth).toBeUndefined();
  });

  it('rejects missing API keys, redacts echoed keys, and reports tool input errors', async () => {
    const apiKey = `ff_mcp_error_token_${Math.random().toString(36).slice(2)}`;
    const baseUrl = await startPrimary((_req, res) => {
      sendJson(res, 401, { title: 'Unauthorized', detail: `Rejected token ${apiKey}` });
    });

    const noKeyServer = createMcpServer({ baseUrl });
    const authError = await invokeTool(noKeyServer, 'list_formats');
    expect(authError.isError).toBe(true);
    expect(authError.content[0]?.type).toBe('text');
    const authText = authError.content[0]?.type === 'text' ? authError.content[0].text : '';
    expect(authText).toContain('Authentication required');
    expect(requests).toHaveLength(0);

    const server = createMcpServer({ apiKey, baseUrl });
    const redactedError = await invokeTool(server, 'get_job', { jobId: 'job_1' });
    expect(redactedError.isError).toBe(true);
    const redactedText = redactedError.content[0]?.type === 'text' ? redactedError.content[0].text : '';
    expect(redactedText).not.toContain(apiKey);
    expect(redactedText).toContain('***');
    expect(redactedText).toContain('401');

    const missingInput = await invokeTool(server, 'create_job', { targetFormat: 'pdf' });
    expect(missingInput.isError).toBe(true);
    const missingText = missingInput.content[0]?.type === 'text' ? missingInput.content[0].text : '';
    expect(missingText).toContain('filePath is required');

    const missingJobArg = await invokeTool(server, 'get_job', {});
    expect(missingJobArg.isError).toBe(true);
    const badTimeout = await invokeTool(server, 'wait_for_job', { jobId: 'job_1', timeoutSeconds: 0 });
    expect(badTimeout.isError).toBe(true);
  });

  it('uses 95s convert_file default timeout, honors --timeout override, preserves baseUrl path prefixes, accepts array tasks/fileless graph, enforces upload & inline download caps, and redacts nested secrets', async () => {
    const apiKey = 'ff_hardening_key_999';
    const smallFile = path.join(tmpDir, 'small.txt');
    const largeFile = path.join(tmpDir, 'large.txt');
    const savedDownload = path.join(tmpDir, 'saved-download.bin');
    await fs.writeFile(smallFile, 'hello', 'utf8');
    await fs.writeFile(largeFile, 'x'.repeat(64), 'utf8');

    const baseUrl = await startPrimary((req, res) => {
      const url = new URL(req.url ?? '/', 'http://stub.local');
      if (req.method === 'GET' && url.pathname === '/sub/prefix/api/formats') {
        sendJson(res, 200, { ok: true, path: url.pathname });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/sub/prefix/api/v1/convert') {
        sendJson(res, 200, { success: true });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/sub/prefix/api/v1/jobs') {
        sendJson(res, 202, { jobId: 'job_prefixed', status: 'queued' });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/sub/prefix/api/v1/jobs/job_err') {
        sendJson(res, 400, {
          detail: 'failed with top_pw, usr_pw, own_pw, nested_sec, nested_key, wh_sec, tok_val',
        });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/sub/prefix/api/v1/jobs/err_nested') {
        sendJson(res, 400, { detail: 'error' });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/dl/content-length') {
        const body = Buffer.alloc(64, 0x41);
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(body.length) });
        res.end(body);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/dl/chunked') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.write(Buffer.alloc(24, 0x42));
        res.end(Buffer.alloc(24, 0x43));
        return;
      }
      sendJson(res, 404, { detail: `unexpected ${req.method} ${url.pathname}` });
    });

    const prefixedBaseUrl = `${baseUrl}/sub/prefix`;

    // 1. Verify default 95s convert_file timeout vs 30s list_formats timeout + path prefix preservation
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    try {
      const server = createMcpServer({
        apiKey,
        baseUrl: `${prefixedBaseUrl}/`,
        maxUploadBytes: 32,
        maxInlineDownloadBytes: 32,
      });

      const fmtRes = parseToolJson(await invokeTool(server, 'list_formats'));
      expect(fmtRes).toEqual({ ok: true, path: '/sub/prefix/api/formats' });
      expect(timeoutSpy).toHaveBeenLastCalledWith(30_000);

      const convRes = parseToolJson(await invokeTool(server, 'convert_file', { filePath: smallFile, targetFormat: 'pdf' }));
      expect(convRes).toEqual({ success: true });
      expect(timeoutSpy).toHaveBeenLastCalledWith(95_000);

      // 2. Fileless create_job with array tasks and graph
      const taskArrayJob = parseToolJson(
        await invokeTool(server, 'create_job', {
          tasks: [{ op: 'import/url', url: 'https://example.test/a.png' }, { op: 'convert', targetFormat: 'webp' }],
        })
      );
      expect(taskArrayJob).toEqual({ jobId: 'job_prefixed', status: 'queued' });
      const taskReq = requests[requests.length - 1];
      expect(taskReq.url).toBe('/sub/prefix/api/v1/jobs');
      expect(taskReq.bodyText).toContain('[{"op":"import/url"');

      const graphJob = parseToolJson(
        await invokeTool(server, 'create_job', {
          graph: { nodes: { src: { type: 'storage', key: 'k1' } } },
        })
      );
      expect(graphJob).toEqual({ jobId: 'job_prefixed', status: 'queued' });

      // 3. Upload size cap rejects oversized file fail-closed without issuing HTTP request
      const reqCountBeforeOversized = requests.length;
      const oversizedUpload = await invokeTool(server, 'convert_file', { filePath: largeFile, targetFormat: 'pdf' });
      expect(oversizedUpload.isError).toBe(true);
      const oversizedText = oversizedUpload.content[0]?.type === 'text' ? oversizedUpload.content[0].text : '';
      expect(oversizedText).toContain('exceeds maximum upload size of 32 bytes');
      expect(requests.length).toBe(reqCountBeforeOversized);

      // 4. Inline base64 download cap (both Content-Length and chunked) fails with actionable outputPath hint
      for (const dlPath of ['/dl/content-length', '/dl/chunked']) {
        const inlineFail = await invokeTool(server, 'download_result', { downloadUrl: `${baseUrl}${dlPath}` });
        expect(inlineFail.isError).toBe(true);
        const failMsg = inlineFail.content[0]?.type === 'text' ? inlineFail.content[0].text : '';
        expect(failMsg).toContain('inline base64 limit of 32 bytes');
        expect(failMsg).toContain('outputPath');
      }

      // Passing outputPath allows saving payloads larger than the inline base64 cap
      const savedOk = parseToolJson(
        await invokeTool(server, 'download_result', {
          downloadUrl: `${baseUrl}/dl/content-length`,
          outputPath: savedDownload,
        })
      );
      expect(savedOk).toMatchObject({ success: true, bytes: 64, outputPath: path.resolve(savedDownload) });
      expect((await fs.readFile(savedDownload)).byteLength).toBe(64);

      // 5. Nested secret redaction across password, userPassword, ownerPassword, secret, apiKey, webhookSecret, token
      const nestedErrServer = createMcpServer({
        apiKey,
        baseUrl: prefixedBaseUrl,
        fetch: async () =>
          new Response(
            JSON.stringify({
              detail:
                'leaked pw=top_pw upw=usr_pw opw=own_pw sec=nested_sec key=nested_key wh=wh_sec tok=tok_val',
            }),
            { status: 400, headers: { 'Content-Type': 'application/json' } }
          ),
      });
      const nestedErr = await nestedErrServer.callTool('create_job', {
        storageKey: 'k1',
        webhookSecret: 'wh_sec',
        options: {
          password: 'top_pw',
          userPassword: 'usr_pw',
          ownerPassword: 'own_pw',
          nested: { secret: 'nested_sec', apiKey: 'nested_key' },
        },
        tasks: [{ auth: { token: 'tok_val' } }],
      });
      expect(nestedErr.isError).toBe(true);
      const nestedErrText = nestedErr.content[0]?.type === 'text' ? nestedErr.content[0].text : '';
      for (const secret of ['top_pw', 'usr_pw', 'own_pw', 'nested_sec', 'nested_key', 'wh_sec', 'tok_val']) {
        expect(nestedErrText, `secret ${secret} must be redacted`).not.toContain(secret);
      }
      expect(nestedErrText).toContain('***');

      // 6. CLI --timeout override threads through runCli -> serveStdio -> convert_file
      const cliOut = makeOutput();
      const cliIn = Readable.from([
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 99,
          method: 'tools/call',
          params: { name: 'convert_file', arguments: { filePath: smallFile, targetFormat: 'pdf' } },
        })}\n`,
      ]);
      const cliCode = await runCli(
        ['--api-key', apiKey, '--base-url', prefixedBaseUrl, '--timeout', '12345'],
        { stdin: cliIn, stdout: cliOut.stream, stderr: makeOutput().stream }
      );
      expect(cliCode).toBe(0);
      expect(timeoutSpy).toHaveBeenLastCalledWith(12_345);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it('preserves baseUrl path prefixes when resolving relative downloadUrl values', async () => {
    let seenUrl = '';
    let seenAuth = '';
    const server = createMcpServer({
      apiKey: 'ff_prefix_download_key',
      baseUrl: 'https://api.example.test/v1-proxy',
      fetch: async (input, init) => {
        seenUrl = input instanceof URL ? input.toString() : String(input);
        const headers = new Headers(init?.headers);
        seenAuth = headers.get('authorization') ?? '';
        return new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '4' },
        });
      },
    });

    const res = await server.callTool('download_result', {
      downloadUrl: 'downloads/result.bin',
    });
    expect(res.isError).toBeUndefined();
    expect(seenUrl).toBe('https://api.example.test/v1-proxy/downloads/result.bin');
    expect(seenAuth).toBe('Bearer ff_prefix_download_key');
  });
});
