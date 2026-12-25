import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';

/**
 * A local stand-in for the conversion service, with the routes the production probe calls: the catalogue, the readiness route,
 * the synchronous convert route (and its queued answer), the job status route and the stored results (download and delete). The
 * default answer to a convert request is a valid output of the target format; a test replaces it per pair.
 */

export interface FakeRequest {
  method: string;
  path: string;
  apiKey: string | null;
  prefer: string | null;
  accept: string | null;
}

export interface ConvertContext {
  pair: string;
  source: string;
  target: string;
  /** Number of convert requests the service has had, this one included. */
  count: number;
  sentBytes: number;
}

export interface FakeReply {
  status: number;
  headers?: Record<string, string>;
  json?: unknown;
  body?: Buffer;
}

export interface FakeFormat {
  id: string;
  category: string;
  targetFormats: string[];
}

export interface FakeOptions {
  formats: FakeFormat[];
  /** Replaces the answer to a convert request; return undefined for the default. */
  onConvert?: (context: ConvertContext) => FakeReply | undefined;
  /** Status of the readiness route, per call number from 1; defaults to 200. */
  health?: (call: number) => number;
  credits?: number;
  apiKey: string;
  /** Answer to the delete route; defaults to 200. */
  deleteStatus?: number;
}

export interface FakeService {
  url: string;
  requests: FakeRequest[];
  stored: Map<string, { bytes: Buffer; mimeType: string }>;
  deleted: string[];
  /** The answer of the job status route per job id, set by a test whose convert answer is a 202. */
  jobs: Map<string, FakeReply>;
  close(): Promise<void>;
}

/** The conversion time the fake service reports. */
export const CONVERT_MS = 40;

const MIME: Record<string, string> = { jpg: 'image/jpeg', png: 'image/png', pdf: 'application/pdf', txt: 'text/plain' };

export async function validOutput(target: string): Promise<Buffer> {
  if (target === 'jpg') return sharp({ create: { width: 8, height: 8, channels: 3, background: '#336699' } }).jpeg().toBuffer();
  if (target === 'png') return sharp({ create: { width: 8, height: 8, channels: 3, background: '#336699' } }).png().toBuffer();
  if (target === 'pdf') {
    const doc = await PDFDocument.create();
    doc.addPage([200, 200]);
    return Buffer.from(await doc.save());
  }
  return Buffer.from('plain words in a text output\n');
}

async function readBody(req: http.IncomingMessage): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const part of req) parts.push(part as Buffer);
  return Buffer.concat(parts);
}

function send(res: http.ServerResponse, reply: FakeReply): void {
  const headers = { ...(reply.json === undefined ? {} : { 'content-type': 'application/json' }), ...reply.headers };
  res.writeHead(reply.status, headers);
  res.end(reply.json === undefined ? reply.body : JSON.stringify(reply.json));
}

export async function startFakeService(options: FakeOptions): Promise<FakeService> {
  const requests: FakeRequest[] = [];
  const stored = new Map<string, { bytes: Buffer; mimeType: string }>();
  const deleted: string[] = [];
  const jobs = new Map<string, FakeReply>();
  let converts = 0;
  let healthCalls = 0;

  const convert = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const raw = await readBody(req);
    const form = await new Response(new Uint8Array(raw), { headers: { 'content-type': String(req.headers['content-type']) } }).formData();
    const source = String(form.get('sourceFormat'));
    const target = String(form.get('targetFormat'));
    converts += 1;
    const context: ConvertContext = { pair: `${source}->${target}`, source, target, count: converts, sentBytes: raw.length };
    const custom = options.onConvert?.(context);
    const rate = { 'x-ratelimit-remaining': String(options.credits ?? 1000) };
    if (custom !== undefined) {
      send(res, { ...custom, headers: { ...rate, ...custom.headers } });
      return;
    }
    const bytes = await validOutput(target);
    // The server's own time is measured by the handler, so the answer must not come back faster than it says it took.
    await new Promise((resolve) => setTimeout(resolve, CONVERT_MS + 10));
    const key = `conversions%2Fuser%2F${converts}_sample.${target}`;
    const mimeType = MIME[target] ?? 'application/octet-stream';
    stored.set(key, { bytes, mimeType });
    if (req.headers.accept === 'application/octet-stream') {
      send(res, {
        status: 200,
        headers: {
          ...rate,
          'content-type': mimeType,
          'content-length': String(bytes.length),
          'x-conversion-time-ms': String(CONVERT_MS),
          'x-file-id': `file_${converts}`,
        },
        body: bytes,
      });
      return;
    }
    send(res, { status: 200, headers: rate, json: { success: true, fileName: `sample.${target}`, mimeType, size: bytes.length, durationMs: CONVERT_MS, downloadUrl: `/api/storage/file/${key}` } });
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fake');
    const apiKey = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : null;
    requests.push({
      method: req.method ?? 'GET',
      path: url.pathname,
      apiKey,
      prefer: typeof req.headers.prefer === 'string' ? req.headers.prefer : null,
      accept: typeof req.headers.accept === 'string' ? req.headers.accept : null,
    });
    const handle = async (): Promise<void> => {
      if (url.pathname === '/api/formats') return send(res, { status: 200, json: { success: true, formats: options.formats.map((f) => ({ ...f, available: true })) } });
      if (url.pathname === '/api/health') {
        healthCalls += 1;
        return send(res, { status: options.health?.(healthCalls) ?? 200, json: { status: 'healthy' } });
      }
      if (apiKey !== options.apiKey) return send(res, { status: 401, json: { title: 'Unauthorized', detail: `bad key ${apiKey ?? ''}` } });
      if (url.pathname === '/api/v1/convert') return convert(req, res);
      const job = /^\/api\/v1\/jobs\/([\w.-]+)$/.exec(url.pathname);
      if (job) return send(res, jobs.get(job[1]) ?? { status: 404, json: { title: 'Not Found' } });
      const file = /^\/api\/storage\/file\/(.+)$/.exec(url.pathname);
      if (file) {
        const entry = stored.get(file[1]);
        if (req.method === 'DELETE') {
          if (entry) {
            stored.delete(file[1]);
            deleted.push(file[1]);
          }
          return send(res, { status: options.deleteStatus ?? 200, json: { success: true } });
        }
        return entry ? send(res, { status: 200, headers: { 'content-type': entry.mimeType }, body: entry.bytes }) : send(res, { status: 404, json: { success: false } });
      }
      return send(res, { status: 404, json: {} });
    };
    void handle();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    stored,
    deleted,
    jobs,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
