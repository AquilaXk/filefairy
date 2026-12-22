import { execFile, execFileSync } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolvePythonGeneratorVenv } from '../scripts/lib/sdk-venv';
import { verifySignedUrlSignature } from '../src/lib/signed-urls/verify';

/**
 * The Python SDK (sdk/python/filefairy: the generated package plus the hand-written client) against a stub server, run by a real
 * interpreter with `-I`. The package needs httpx2 and attrs, which the virtual environment of `npm run sdk:generate` has; CI sets
 * EASYCONVERT_SDK_PYTHON_REQUIRED so a missing interpreter fails the test instead of skipping it.
 */

const ROOT = path.resolve(__dirname, '..');
const SDK_PYTHON_DIR = path.join(ROOT, 'sdk', 'python');
const VENV_INFO = resolvePythonGeneratorVenv(ROOT);
const API_KEY = 'ec_live_test_dummy_key_1234567890';
const RESULT_BYTES = Buffer.from([1, 2, 3]);

function usablePython(): string | undefined {
  for (const python of [VENV_INFO.pythonBin, VENV_INFO.legacyPythonBin, 'python3']) {
    try {
      execFileSync(python, ['-I', '-c', 'import httpx2, attrs'], { stdio: 'pipe' });
      return python;
    } catch {
      continue;
    }
  }
  return undefined;
}

// skip-ok: mode selection. The shards have no virtual environment of the SDK generator; the SDK step of the checks job installs it and sets EASYCONVERT_SDK_PYTHON_REQUIRED.
const python = usablePython();
if (python === undefined && process.env.EASYCONVERT_SDK_PYTHON_REQUIRED) throw new Error('No Python with httpx2 and attrs for the SDK test');

const SCRIPT = `
import json, sys
sys.path.insert(0, sys.argv[1])
from filefairy import EasyConvertApiError, EasyConvertClient, FileFairyApiError, FileFairyClient
assert EasyConvertClient is FileFairyClient
assert EasyConvertApiError is FileFairyApiError

client = FileFairyClient(api_key=sys.argv[3], base_url=sys.argv[2])
other_origin = sys.argv[4]
converted = client.convert(b"a,b\\n1,2\\n", "json", filename="a.csv", options={"quality": 80})
queued = client.convert(b"x", "json", respond_async=True, webhook_url="https://hooks.example.test/in", webhook_secret="whsec_test")
job = client.create_job(b"x", "json", filename="a.csv")
done = client.wait_for_job(job.job_id, interval=0.01)
data = client.download(done.result.download_url)
foreign = client.download(other_origin + "/api/storage/file/out-key")
try:
    client.get_job("missing")
    failure = None
except FileFairyApiError as error:
    failure = [error.status_code, error.problem.detail]
print(json.dumps({
    "converted": [converted.file_id, converted.target_format],
    "queued": [queued.job_id, queued.status_url],
    "job": [job.job_id, done.status.value, done.result.download_url],
    "download": list(data),
    "foreign_download": list(foreign),
    "failure": failure,
}))
`;

const requests: { url: string; headers: http.IncomingHttpHeaders; body: string }[] = [];
/** The requests that reached a second server: another port is another origin, however alike the address. */
const foreignRequests: http.IncomingHttpHeaders[] = [];
let otherServer: http.Server;
let otherOrigin: string;
let jobPolls = 0;
let server: http.Server;
let baseUrl: string;

function reply(res: http.ServerResponse, status: number, body: unknown, contentType = 'application/json'): void {
  res.writeHead(status, { 'content-type': contentType });
  res.end(Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function route(req: http.IncomingMessage, res: http.ServerResponse): void {
  const { pathname } = new URL(req.url ?? '/', 'http://stub');
  if (pathname === '/api/v1/convert' && req.headers.prefer === 'respond-async') {
    return reply(res, 202, { success: true, status: 'accepted', jobId: 'job_1', statusUrl: '/api/v1/jobs/job_1' });
  }
  if (pathname === '/api/v1/convert') return reply(res, 200, { success: true, fileId: 'f1', targetFormat: 'json' });
  if (pathname === '/api/v1/jobs') return reply(res, 202, { success: true, jobId: 'job_1', status: 'waiting', statusUrl: '/api/v1/jobs/job_1' });
  if (pathname === '/api/v1/jobs/job_1') {
    jobPolls += 1;
    const result = { downloadUrl: '/api/storage/file/out-key' };
    return reply(res, 200, jobPolls < 2 ? { jobId: 'job_1', status: 'active' } : { jobId: 'job_1', status: 'completed', result });
  }
  if (pathname === '/api/storage/file/out-key') return reply(res, 200, RESULT_BYTES, 'application/octet-stream');
  return reply(res, 404, { type: 'about:blank', title: 'Not Found', status: 404, detail: 'No such job.', instance: '/api/v1/jobs/missing' }, 'application/problem+json');
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      requests.push({ url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString('latin1') });
      route(req, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  otherServer = http.createServer((req, res) => {
    foreignRequests.push(req.headers);
    reply(res, 200, RESULT_BYTES, 'application/octet-stream');
  });
  await new Promise<void>((resolve) => otherServer.listen(0, '127.0.0.1', resolve));
  otherOrigin = `http://127.0.0.1:${(otherServer.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => otherServer.close(() => resolve()));
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe.skipIf(python === undefined)('the Python client over a stub server', () => {
  it('converts, queues, polls and downloads through the generated package', async () => {
    const { stdout } = await promisify(execFile)(python!, ['-I', '-B', '-c', SCRIPT, SDK_PYTHON_DIR, baseUrl, API_KEY, otherOrigin]);
    expect(JSON.parse(stdout)).toEqual({
      converted: ['f1', 'json'],
      queued: ['job_1', '/api/v1/jobs/job_1'],
      job: ['job_1', 'completed', '/api/storage/file/out-key'],
      download: [...RESULT_BYTES],
      foreign_download: [...RESULT_BYTES],
      failure: [404, 'No such job.'],
    });
    const [sync, queued] = requests;
    expect(sync.headers.authorization).toBe(`Bearer ${API_KEY}`);
    expect(sync.body).toContain('name="targetFormat"');
    expect(sync.body).toContain('filename="a.csv"');
    expect(sync.body).toContain('{"quality": 80}');
    expect(queued.headers.prefer).toBe('respond-async');
    expect(queued.body).toContain('whsec_test');
    expect(requests.find((request) => request.url === '/api/storage/file/out-key')?.headers.authorization).toBe(`Bearer ${API_KEY}`);
    expect(foreignRequests).toHaveLength(1);
    expect(foreignRequests[0]).not.toHaveProperty('authorization');
  }, 60_000);

  it('streams TUS and multipart uploads in chunks, inspects archives, streams downloads, and verifies Standard Webhooks', async () => {
    const helperScript = `
import base64, hashlib, hmac, io, json, sys, time
sys.path.insert(0, sys.argv[1])
import httpx2
from filefairy.client import DEFAULT_BASE_URL, FileFairyClient

assert DEFAULT_BASE_URL == "https://convert.aquilaxk.site"

class BoundedStream(io.RawIOBase):
    def __init__(self, data: bytes):
        self._data = data
        self._pos = 0
        self.reads = []
    def readable(self): return True
    def seekable(self): return True
    def seek(self, off, whence=io.SEEK_SET):
        if whence == io.SEEK_END: self._pos = len(self._data) + off
        elif whence == io.SEEK_CUR: self._pos += off
        else: self._pos = off
        return self._pos
    def tell(self): return self._pos
    def read(self, size=-1):
        assert size is not None and size > 0
        self.reads.append(size)
        out = self._data[self._pos:self._pos + size]
        self._pos += len(out)
        return out

def handler(req: httpx2.Request) -> httpx2.Response:
    if req.method == "POST" and req.url.path == "/api/v1/uploads":
        return httpx2.Response(201, headers={"Location": "/api/v1/uploads/tus_1", "Tus-Resumable": "1.0.0"})
    if req.method == "PATCH" and req.url.path == "/api/v1/uploads/tus_1":
        off = int(req.headers["upload-offset"]) + len(req.content)
        hdrs = {"Tus-Resumable": "1.0.0", "Upload-Offset": str(off)}
        if off == 9: hdrs["EasyConvert-Storage-Key"] = "uploads/tus_1/doc.pdf"
        return httpx2.Response(204, headers=hdrs)
    if req.method == "POST" and req.url.path == "/api/v1/archives/inspect":
        return httpx2.Response(200, json={"format": "zip", "entries": []})
    if req.method == "GET" and req.url.path == "/dl":
        return httpx2.Response(200, content=b"stream-bytes")
    return httpx2.Response(404)

client = FileFairyClient(api_key="ec_live_test", base_url="https://convert.aquilaxk.site")
client.generated.set_httpx_client(httpx2.Client(base_url="https://convert.aquilaxk.site", transport=httpx2.MockTransport(handler)))
s = BoundedStream(b"123456789")
tus = client.upload_tus(s, filename="한글.pdf", chunk_size=4)
arc = client.inspect_archive(storage_key="uploads/tus_1/doc.pdf")
dl = b"".join(client.download_stream("/dl", chunk_size=4))
secret = "wh_sec_1"
payload = '{"ok":true}'
ts = int(time.time())
msg_id = "msg_1"
sig = "v1," + base64.b64encode(hmac.new(secret.encode(), f"{msg_id}.{ts}.{payload}".encode(), hashlib.sha256).digest()).decode()
ok = FileFairyClient.verify_webhook_signature(payload, f"v1,bad {sig}", ts, secret, delivery_id=msg_id)
print(json.dumps({"tus": tus["storageKey"], "reads": s.reads, "arc": arc["format"], "dl": dl.decode(), "ok": ok}))
`;
    const { stdout } = await promisify(execFile)(python!, ['-I', '-B', '-c', helperScript, SDK_PYTHON_DIR]);
    expect(JSON.parse(stdout)).toEqual({
      tus: 'uploads/tus_1/doc.pdf',
      reads: [4, 4, 1],
      arc: 'zip',
      dl: 'stream-bytes',
      ok: true,
    });
  }, 60_000);

  it('lists and cancels jobs, rotates webhook secrets, and handles wait_for_job timeout/terminal states and 429 errors', async () => {
    const lifecycleScript = `
import json, sys
sys.path.insert(0, sys.argv[1])
import httpx2
from filefairy import FileFairyApiError, FileFairyClient

def handler(req: httpx2.Request) -> httpx2.Response:
    if req.method == "GET" and req.url.path == "/api/v1/jobs":
        assert req.url.params.get("status") == "waiting,active"
        assert req.url.params.get("limit") == "10"
        return httpx2.Response(200, json={"jobs": [{"jobId": "job_a", "status": "waiting"}], "count": 1})
    if req.method == "DELETE" and req.url.path == "/api/v1/jobs/job_a":
        return httpx2.Response(200, json={"jobId": "job_a", "status": "cancelled", "message": "Job cancelled"})
    if req.method == "POST" and req.url.path == "/api/v1/jobs/job_failed/retry":
        return httpx2.Response(202, json={
            "success": True,
            "jobId": "job_retried",
            "status": "waiting",
            "statusUrl": "/api/v1/jobs/job_retried",
            "retriedFrom": "job_failed",
        })
    if req.method == "POST" and req.url.path == "/api/v1/webhooks/secrets/rotate":
        body = json.loads(req.content.decode())
        assert body["apiKeyId"] == "key_1"
        assert body["graceSeconds"] == 3600
        return httpx2.Response(200, json={
            "success": True,
            "secret": "whsec_new_123",
            "graceSeconds": 3600,
            "expiresAt": 1799999999000,
        })
    if req.method == "GET" and req.url.path == "/api/v1/jobs/job_failed":
        return httpx2.Response(200, json={"jobId": "job_failed", "status": "failed", "error": "corrupt"})
    if req.method == "GET" and req.url.path == "/api/v1/jobs/job_slow":
        return httpx2.Response(200, json={"jobId": "job_slow", "status": "active"})
    if req.method == "GET" and req.url.path == "/api/v1/jobs/job_rate":
        return httpx2.Response(
            429,
            headers={"content-type": "application/problem+json", "retry-after": "5"},
            json={"type": "https://convert.aquilaxk.site/api-docs/errors#rate-limited", "title": "Too Many Requests", "status": 429, "detail": "Slow down", "instance": "/api/v1/jobs/job_rate"},
        )
    return httpx2.Response(404)

client = FileFairyClient(api_key="ec_live_test", base_url="https://convert.aquilaxk.site")
client.generated.set_httpx_client(httpx2.Client(base_url="https://convert.aquilaxk.site", transport=httpx2.MockTransport(handler)))

listed = client.list_jobs(status="waiting,active", limit=10)
cancelled = client.cancel_job("job_a")
retried = client.retry_job("job_failed")
rotated = client.rotate_webhook_secret(api_key_id="key_1", grace_seconds=3600)
failed_job = client.wait_for_job("job_failed", interval=0.01, timeout=1.0)
timed_out = False
try:
    client.wait_for_job("job_slow", interval=0.05, timeout=0.02)
except TimeoutError:
    timed_out = True
rate_err = None
try:
    client.get_job("job_rate")
except FileFairyApiError as err:
    rate_err = [err.status_code, err.problem.detail if err.problem else None]

print(json.dumps({
    "listed_count": len(listed.jobs) if listed.jobs else 0,
    "cancelled_status": cancelled.status,
    "retried": [retried.job_id, retried.status, retried.retried_from],
    "rotated_secret": rotated.secret,
    "failed_status": failed_job.status.value,
    "timed_out": timed_out,
    "rate_err": rate_err,
}))
`;
    const { stdout } = await promisify(execFile)(python!, ['-I', '-B', '-c', lifecycleScript, SDK_PYTHON_DIR]);
    expect(JSON.parse(stdout)).toEqual({
      listed_count: 1,
      cancelled_status: 'cancelled',
      retried: ['job_retried', 'waiting', 'job_failed'],
      rotated_secret: 'whsec_new_123',
      failed_status: 'failed',
      timed_out: true,
      rate_err: [429, 'Slow down'],
    });
  }, 60_000);

  it('polls a running graph job to completion and deserializes per-node engine/version and webhook node metadata', async () => {
    const graphScript = `
import json, sys
sys.path.insert(0, sys.argv[1])
import httpx2
from filefairy import FileFairyClient
from filefairy._generated.models.graph_node_report import GraphNodeReport

polls = 0
def handler(req: httpx2.Request) -> httpx2.Response:
    global polls
    if req.method == "GET" and req.url.path == "/api/v1/jobs/graph_1":
        polls += 1
        if polls == 1:
            return httpx2.Response(200, json={
                "success": True,
                "jobId": "graph_1",
                "status": "running",
                "progress": 33,
                "nodes": {
                    "up": {"status": "completed", "outputs": ["uploads/u/a.csv"]},
                    "to-json": {"status": "active", "outputs": []},
                },
            })
        return httpx2.Response(200, json={
            "success": True,
            "jobId": "graph_1",
            "status": "completed",
            "progress": 100,
            "nodes": {
                "up": {"status": "completed", "outputs": ["uploads/u/a.csv"]},
                "to-json": {
                    "status": "completed",
                    "outputs": ["intermediate/graph_1/to-json/0/a.json"],
                    "engine": "easyconvert",
                    "engineVersion": "0.1.0",
                },
            },
            "tasks": {
                "up": {"operation": "import/upload", "status": "completed"},
                "to-json": {
                    "operation": "convert",
                    "status": "completed",
                    "input": ["up"],
                    "engine": "easyconvert",
                    "engineVersion": "0.1.0",
                },
            },
        })
    return httpx2.Response(404)

client = FileFairyClient(api_key="ec_live_test", base_url="https://convert.aquilaxk.site")
client.generated.set_httpx_client(httpx2.Client(base_url="https://convert.aquilaxk.site", transport=httpx2.MockTransport(handler)))

done = client.wait_for_job("graph_1", interval=0.01, timeout=2.0)
node = done.nodes["to-json"]
task = done.tasks["to-json"]
wh_node = GraphNodeReport.from_dict({
    "id": "to-json",
    "op": "convert",
    "status": "completed",
    "outputs": ["k"],
    "engine": "libreoffice",
    "engineVersion": "26.8.3.1",
    "startedAt": 100,
    "finishedAt": 200,
})
print(json.dumps({
    "polls": polls,
    "status": done.status.value,
    "node_engine": node.engine,
    "node_version": node.engine_version,
    "task_engine": task.engine,
    "task_version": task.engine_version,
    "wh_engine": wh_node.engine,
    "wh_version": wh_node.engine_version,
    "wh_extra_keys": sorted(wh_node.additional_keys),
}))
`;
    const { stdout } = await promisify(execFile)(python!, ['-I', '-B', '-c', graphScript, SDK_PYTHON_DIR]);
    expect(JSON.parse(stdout)).toEqual({
      polls: 2,
      status: 'completed',
      node_engine: 'easyconvert',
      node_version: '0.1.0',
      task_engine: 'easyconvert',
      task_version: '0.1.0',
      wh_engine: 'libreoffice',
      wh_version: '26.8.3.1',
      wh_extra_keys: ['finishedAt', 'id', 'op', 'startedAt'],
    });
  }, 60_000);

  it('supports tag/cursor job listing, named tasks, server wait, signed URLs + local signing, sandbox hashes, and OCR languages', async () => {
    const futureExp = Math.floor(Date.now() / 1000) + 600;
    const extraScript = `
import json, sys
sys.path.insert(0, sys.argv[1])
import httpx2
from filefairy import FileFairyClient

exp_ts = int(sys.argv[2])

def handler(req: httpx2.Request) -> httpx2.Response:
    if req.method == "GET" and req.url.path == "/api/v1/jobs":
        assert req.url.params.get("tag") == "batch-py"
        assert req.url.params.get("cursor") == "cur_py"
        return httpx2.Response(200, json={"jobs": [{"jobId": "job_py_1", "status": "completed"}], "count": 1})
    if req.method == "POST" and req.url.path == "/api/v1/jobs":
        body = json.loads(req.content.decode())
        assert body["tag"] == "py-dag"
        assert "tasks" in body
        return httpx2.Response(202, json={"jobId": "job_py_dag", "statusUrl": "/api/v1/jobs/job_py_dag"})
    if req.method == "GET" and req.url.path == "/api/v1/jobs/job_py_dag/wait":
        assert req.url.params.get("timeout") == "15"
        return httpx2.Response(202, json={"jobId": "job_py_dag", "status": "active", "timedOut": True})
    if req.method == "GET" and req.url.path == "/api/v1/signed-urls":
        return httpx2.Response(200, json={"success": True, "signedUrls": [{"id": "su_py_1"}]})
    if req.method == "POST" and req.url.path == "/api/v1/signed-urls":
        return httpx2.Response(201, json={"success": True, "signedUrl": {"id": "su_py_2"}, "signingSecret": "py_sec"})
    if req.method == "DELETE" and req.url.path == "/api/v1/signed-urls/su_py_2":
        return httpx2.Response(204)
    if req.method == "GET" and req.url.path == "/api/v1/sandbox/hashes":
        return httpx2.Response(200, json={"success": True, "hashes": []})
    if req.method == "POST" and req.url.path == "/api/v1/sandbox/hashes":
        return httpx2.Response(201, json={"success": True, "entry": {"hash": "d41d8cd98f00b204e9800998ecf8427e"}})
    if req.method == "DELETE" and req.url.path.startswith("/api/v1/sandbox/hashes/"):
        return httpx2.Response(204)
    if req.method == "GET" and req.url.path == "/api/v1/ocr/languages":
        return httpx2.Response(200, json={"success": True, "languages": [{"code": "eng"}]})
    return httpx2.Response(404)

client = FileFairyClient(api_key="ec_live_test", base_url="https://convert.aquilaxk.site")
client.generated.set_httpx_client(httpx2.Client(base_url="https://convert.aquilaxk.site", transport=httpx2.MockTransport(handler)))

listed = client.list_jobs(tag="batch-py", cursor="cur_py")
named = client.create_named_tasks_job({"src": {"operation": "import/url", "url": "https://example.org/a.png"}}, tag="py-dag")
waited = client.wait_for_job_server("job_py_dag", timeout_seconds=15)
su_list = client.list_signed_urls()
su_created = client.create_signed_url({"name": "Py Base"})
client.delete_signed_url("su_py_2")
hashes = client.list_sandbox_hashes()
reg = client.register_sandbox_hash("d41d8cd98f00b204e9800998ecf8427e", label="empty")
client.delete_sandbox_hash("d41d8cd98f00b204e9800998ecf8427e")
ocr = client.list_ocr_languages()
signed = FileFairyClient.sign_url(
    base_id="su_py_local",
    secret="py-signing-secret-123",
    job={"tasks": {"src": {"operation": "import/url", "url": "https://example.org/a.png"}}},
    cache_key="py:v1",
    exp=exp_ts,
    inline=True,
)
signed_empty = FileFairyClient.sign_url(
    base_id="su_py_local",
    secret="py-signing-secret-123",
    job={"tasks": {"src": {"operation": "import/url", "url": "https://example.org/a.png"}}},
    cache_key="",
    exp="",
)
print(json.dumps({
    "listed": len(listed.jobs) if listed.jobs else 0,
    "named_id": named["jobId"],
    "timed_out": waited["timedOut"],
    "su_count": len(su_list["signedUrls"]),
    "su_secret": su_created["signingSecret"],
    "hashes": len(hashes["hashes"]),
    "reg_ok": reg["success"],
    "ocr_count": len(ocr["languages"]),
    "signed_url": signed["url"],
    "signed_empty_url": signed_empty["url"],
}))
`;
    const { stdout } = await promisify(execFile)(python!, ['-I', '-B', '-c', extraScript, SDK_PYTHON_DIR, String(futureExp)]);
    const parsed = JSON.parse(stdout) as {
      listed: number;
      named_id: string;
      timed_out: boolean;
      su_count: number;
      su_secret: string;
      hashes: number;
      reg_ok: boolean;
      ocr_count: number;
      signed_url: string;
      signed_empty_url: string;
    };
    expect(parsed).toMatchObject({
      listed: 1,
      named_id: 'job_py_dag',
      timed_out: true,
      su_count: 1,
      su_secret: 'py_sec',
      hashes: 0,
      reg_ok: true,
      ocr_count: 1,
    });
    const signedUrl = new URL(parsed.signed_url);
    const verified = verifySignedUrlSignature({
      baseId: 'su_py_local',
      signingSecret: 'py-signing-secret-123',
      rawJobParam: signedUrl.searchParams.get('job'),
      signature: signedUrl.searchParams.get('s'),
      cacheKey: signedUrl.searchParams.get('cache_key'),
      exp: signedUrl.searchParams.get('exp'),
    });
    expect(verified.ok).toBe(true);
    const signedEmptyUrl = new URL(parsed.signed_empty_url);
    expect(signedEmptyUrl.searchParams.has('cache_key')).toBe(false);
    expect(signedEmptyUrl.searchParams.has('exp')).toBe(false);
    expect(
      verifySignedUrlSignature({
        baseId: 'su_py_local',
        signingSecret: 'py-signing-secret-123',
        rawJobParam: signedEmptyUrl.searchParams.get('job'),
        signature: signedEmptyUrl.searchParams.get('s'),
        cacheKey: signedEmptyUrl.searchParams.get('cache_key'),
        exp: signedEmptyUrl.searchParams.get('exp'),
      }).ok
    ).toBe(true);
  }, 60_000);

  it('exposes Retry-After helpers, usage/DLQ helpers, and stricter TUS offset guards', async () => {
    const helperScript = `
import json, sys
sys.path.insert(0, sys.argv[1])
import httpx2
from filefairy import FileFairyClient, compute_retry_delay_seconds, parse_retry_after_seconds

assert parse_retry_after_seconds("3") == 3.0
assert parse_retry_after_seconds("999") == 30.0
assert parse_retry_after_seconds("bogus") is None
assert compute_retry_delay_seconds("2", 3, 0.25) == 2.0
assert compute_retry_delay_seconds(None, 2, 0.25) == 1.0
assert compute_retry_delay_seconds("bogus", 10, 0.25) == 30.0

calls = []
attempts = {"usage": 0}

def handler(req):
    calls.append([req.method, req.url.path, dict(req.url.params)])
    if req.method == "GET" and req.url.path == "/api/keys/usage":
        attempts["usage"] += 1
        if attempts["usage"] == 1:
            return httpx2.Response(429, headers={"retry-after": "0"}, json={"title": "Too Many Requests", "status": 429})
        return httpx2.Response(200, json={"success": True, "usage": {"tier": "free", "remaining": 7}, "charges": []})
    if req.method == "GET" and req.url.path == "/api/webhooks/dlq":
        return httpx2.Response(200, json={"success": True, "total": 1, "entries": [{"id": "dlq_1"}]})
    if req.method == "GET" and req.url.path == "/api/webhooks/dlq/dlq_1":
        return httpx2.Response(200, json={"success": True, "entry": {"id": "dlq_1", "status": "failed"}})
    if req.method == "POST" and req.url.path == "/api/webhooks/dlq/dlq_1/replay":
        return httpx2.Response(200, json={"success": True, "deliveryId": "dlq_1", "statusCode": 200})
    if req.method == "DELETE" and req.url.path == "/api/webhooks/dlq/dlq_1":
        return httpx2.Response(200, json={"success": True, "message": "deleted"})
    if req.method == "DELETE" and req.url.path == "/api/webhooks/dlq":
        return httpx2.Response(200, json={"success": True, "message": "cleared"})
    return httpx2.Response(404, json={"title": "Not Found", "status": 404})

client = FileFairyClient(
    api_key="ec_live_test",
    base_url="https://convert.aquilaxk.site",
    max_retries=1,
    retry_base_delay=0,
)
client.generated.set_httpx_client(httpx2.Client(base_url="https://convert.aquilaxk.site", transport=httpx2.MockTransport(handler)))

usage = client.get_usage()
dlq = client.list_dlq_entries(limit=10, offset=5)
entry = client.get_dlq_entry("dlq_1")
replay = client.replay_dlq_entry("dlq_1")
client.delete_dlq_entry("dlq_1")
cleared = client.clear_dlq()

bad_limit = False
try:
    client.list_dlq_entries(limit=0)
except ValueError:
    bad_limit = True

bad_chunk = False
try:
    client.upload_tus(b"abc", chunk_size=0)
except ValueError:
    bad_chunk = True

def tus_handler(req):
    if req.method == "POST" and req.url.path == "/api/v1/uploads":
        return httpx2.Response(201, headers={"Location": "/api/v1/uploads/tus_skip", "Tus-Resumable": "1.0.0"})
    if req.method == "PATCH" and req.url.path == "/api/v1/uploads/tus_skip":
        return httpx2.Response(204, headers={"Tus-Resumable": "1.0.0", "Upload-Offset": "10"})
    return httpx2.Response(404)

tus_client = FileFairyClient(api_key="ec_live_test", base_url="https://convert.aquilaxk.site")
tus_client.generated.set_httpx_client(httpx2.Client(base_url="https://convert.aquilaxk.site", transport=httpx2.MockTransport(tus_handler)))
skip_rejected = False
try:
    tus_client.upload_tus(b"0123456789", chunk_size=4)
except ValueError:
    skip_rejected = True

print(json.dumps({
    "usage": usage["usage"]["remaining"],
    "dlq_total": dlq["total"],
    "entry": entry["entry"]["id"],
    "replay": replay["statusCode"],
    "cleared": cleared["message"],
    "usage_attempts": attempts["usage"],
    "list_params": [c for c in calls if c[1] == "/api/webhooks/dlq"][0][2],
    "methods": [c[0] + " " + c[1] for c in calls],
    "bad_limit": bad_limit,
    "bad_chunk": bad_chunk,
    "skip_rejected": skip_rejected,
}))
`;
    const { stdout } = await promisify(execFile)(python!, ['-I', '-B', '-c', helperScript, SDK_PYTHON_DIR]);
    const parsed = JSON.parse(stdout) as {
      usage: number;
      dlq_total: number;
      entry: string;
      replay: number;
      cleared: string;
      usage_attempts: number;
      list_params: Record<string, string>;
      methods: string[];
      bad_limit: boolean;
      bad_chunk: boolean;
      skip_rejected: boolean;
    };
    expect(parsed).toMatchObject({
      usage: 7,
      dlq_total: 1,
      entry: 'dlq_1',
      replay: 200,
      cleared: 'cleared',
      usage_attempts: 2,
      list_params: { limit: '10', offset: '5' },
      bad_limit: true,
      bad_chunk: true,
      skip_rejected: true,
    });
    expect(parsed.methods).toContain('POST /api/webhooks/dlq/dlq_1/replay');
    expect(parsed.methods).toContain('DELETE /api/webhooks/dlq');
  }, 60_000);
});
