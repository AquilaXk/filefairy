<?php

declare(strict_types=1);

require_once __DIR__ . '/../src/ApiException.php';
require_once __DIR__ . '/../src/HttpResponse.php';
require_once __DIR__ . '/../src/TransportInterface.php';
require_once __DIR__ . '/../src/MultipartForm.php';
require_once __DIR__ . '/../src/FileFairyClient.php';

use FileFairy\ApiException;
use FileFairy\FileFairyClient;
use FileFairy\HttpResponse;
use FileFairy\TransportInterface;

final class StubTransport implements TransportInterface
{
    /** @var list<array{method: string, url: string, headers: array<string, string>, body: ?string}> */
    public array $requests = [];
    /** @var list<int> */
    public array $presignedParts = [];
    /** @var list<string> */
    public array $putChunks = [];
    /** @var list<bool> */
    public array $putHadAuth = [];
    private int $polls = 0;

    public function request(
        string $method,
        string $url,
        array $headers = [],
        ?string $body = null,
        float $timeoutSeconds = 30.0,
    ): HttpResponse {
        $this->requests[] = ['method' => $method, 'url' => $url, 'headers' => $headers, 'body' => $body];
        if (preg_match('#^https?://cdn\.other\.test/#i', $url) === 1) {
            if ($method === 'PUT') {
                $this->putChunks[] = $body ?? '';
                $this->putHadAuth[] = isset($headers['Authorization']);
                $parts = explode('/', $url);
                $num = end($parts) ?: '1';
                return new HttpResponse(200, ['ETag' => "\"etag-{$num}\""], '');
            }
            return new HttpResponse(200, [], 'FOREIGN-BYTES');
        }
        if ($method === 'POST' && str_ends_with($url, '/api/v1/convert?raw=true')) {
            return new HttpResponse(200, [], 'RAW-OUT');
        }
        if ($method === 'POST' && str_ends_with($url, '/api/v1/jobs')) {
            return new HttpResponse(202, [], json_encode(['jobId' => 'job_php_1', 'statusUrl' => '/api/v1/jobs/job_php_1'], JSON_THROW_ON_ERROR));
        }
        if ($method === 'GET' && str_ends_with($url, '/api/v1/jobs/job_php_1')) {
            $this->polls++;
            $payload = $this->polls === 1
                ? ['jobId' => 'job_php_1', 'status' => 'active']
                : ['jobId' => 'job_php_1', 'status' => 'completed', 'result' => ['downloadUrl' => '/api/storage/file/out.bin']];
            return new HttpResponse(200, [], json_encode($payload, JSON_THROW_ON_ERROR));
        }
        if ($method === 'GET' && str_ends_with($url, '/api/storage/file/out.bin')) {
            return new HttpResponse(200, [], 'SAME-ORIGIN-BYTES');
        }
        if ($method === 'POST' && str_ends_with($url, '/api/v1/uploads?action=presign')) {
            $decoded = json_decode($body ?? '{}', true, 16, JSON_THROW_ON_ERROR);
            $partNum = (int) $decoded['partNumber'];
            $this->presignedParts[] = $partNum;
            return new HttpResponse(200, [], json_encode(['url' => "https://cdn.other.test/mp/{$partNum}"], JSON_THROW_ON_ERROR));
        }
        if ($method === 'POST' && str_ends_with($url, '/api/v1/uploads')) {
            $meta = $headers['Upload-Metadata'] ?? '';
            $id = str_contains($meta, base64_encode('stuck.bin'))
                ? 'tus_stuck'
                : (str_contains($meta, base64_encode('bad-offset.bin')) ? 'tus_bad_offset' : 'tus_ok');
            return new HttpResponse(201, ['Location' => "/api/v1/uploads/{$id}", 'Tus-Resumable' => '1.0.0'], '');
        }
        if ($method === 'PATCH' && str_ends_with($url, '/api/v1/uploads/tus_ok')) {
            $off = (int) ($headers['Upload-Offset'] ?? '0');
            $next = $off + strlen($body ?? '');
            $resHeaders = ['Tus-Resumable' => '1.0.0', 'Upload-Offset' => (string) $next];
            if ($next >= 9) {
                $resHeaders['EasyConvert-Storage-Key'] = 'uploads/tus_ok/doc.pdf';
            }
            return new HttpResponse(204, $resHeaders, '');
        }
        if ($method === 'PATCH' && str_ends_with($url, '/api/v1/uploads/tus_stuck')) {
            return new HttpResponse(204, ['Tus-Resumable' => '1.0.0', 'Upload-Offset' => $headers['Upload-Offset'] ?? '0'], '');
        }
        if ($method === 'PATCH' && str_ends_with($url, '/api/v1/uploads/tus_bad_offset')) {
            return new HttpResponse(204, ['Tus-Resumable' => '1.0.0', 'Upload-Offset' => '4abc'], '');
        }
        if ($method === 'POST' && str_ends_with($url, '/api/v1/uploads/direct')) {
            $decoded = json_decode($body ?? '{}', true, 16, JSON_THROW_ON_ERROR);
            $fname = $decoded['filename'] ?? '';
            if ($fname === 'too-many.bin') {
                return new HttpResponse(200, [], json_encode(['uploadId' => 'mp_h', 'key' => 'k', 'partSize' => 4, 'totalParts' => 10001, 'parts' => []], JSON_THROW_ON_ERROR));
            }
            if ($fname === 'dup-part.bin') {
                return new HttpResponse(200, [], json_encode([
                    'uploadId' => 'mp_dup', 'key' => 'k', 'partSize' => 2, 'totalParts' => 2,
                    'parts' => [
                        ['partNumber' => 1, 'uploadUrl' => 'https://cdn.other.test/mp/1'],
                        ['partNumber' => 1, 'uploadUrl' => 'https://cdn.other.test/mp/1b'],
                    ],
                ], JSON_THROW_ON_ERROR));
            }
            if ($fname === 'gap-part.bin') {
                return new HttpResponse(200, [], json_encode([
                    'uploadId' => 'mp_gap', 'key' => 'k', 'partSize' => 2,
                    'parts' => [
                        ['partNumber' => 1, 'uploadUrl' => 'https://cdn.other.test/mp/1'],
                        ['partNumber' => 3, 'uploadUrl' => 'https://cdn.other.test/mp/3'],
                    ],
                ], JSON_THROW_ON_ERROR));
            }
            $nowMs = (int) round(microtime(true) * 1000);
            return new HttpResponse(200, [], json_encode([
                'uploadId' => 'mp_php_1',
                'key' => 'uploads/mp_php_1/file.bin',
                'partSize' => 4,
                'totalParts' => 3,
                'parts' => [
                    ['partNumber' => 1, 'uploadUrl' => 'https://cdn.other.test/mp/1', 'expiresAt' => $nowMs + 900_000],
                    ['partNumber' => 2, 'uploadUrl' => 'https://cdn.other.test/stale/2', 'expiresAt' => $nowMs - 5_000],
                ],
            ], JSON_THROW_ON_ERROR));
        }
        if ($method === 'POST' && str_ends_with($url, '/api/v1/uploads/direct/complete')) {
            return new HttpResponse(200, [], json_encode(['storageKey' => 'uploads/mp_php_1/final.bin'], JSON_THROW_ON_ERROR));
        }
        if ($method === 'GET' && str_ends_with($url, '/api/keys/usage')) {
            return new HttpResponse(200, [], json_encode(['creditsRemaining' => 420, 'plan' => 'pro'], JSON_THROW_ON_ERROR));
        }
        if ($method === 'GET' && str_contains($url, '/api/webhooks/dlq?')) {
            $parsedQuery = [];
            parse_str((string) parse_url($url, PHP_URL_QUERY), $parsedQuery);
            return new HttpResponse(200, [], json_encode([
                'entries' => [['id' => 'dlq_1', 'event' => 'job.completed']],
                'total' => 1,
                'limit' => $parsedQuery['limit'] ?? null,
                'offset' => $parsedQuery['offset'] ?? null,
            ], JSON_THROW_ON_ERROR));
        }
        if ($method === 'GET' && str_ends_with($url, '/api/webhooks/dlq')) {
            return new HttpResponse(200, [], json_encode(['entries' => [['id' => 'dlq_1']], 'total' => 1], JSON_THROW_ON_ERROR));
        }
        if ($method === 'GET' && str_ends_with($url, '/api/webhooks/dlq/dlq_1')) {
            return new HttpResponse(200, [], json_encode(['entry' => ['id' => 'dlq_1', 'attempts' => 3]], JSON_THROW_ON_ERROR));
        }
        if ($method === 'POST' && str_ends_with($url, '/api/webhooks/dlq/dlq_1/replay')) {
            return new HttpResponse(200, [], json_encode(['replayed' => true, 'id' => 'dlq_1'], JSON_THROW_ON_ERROR));
        }
        if ($method === 'DELETE' && str_ends_with($url, '/api/webhooks/dlq/dlq_1')) {
            return new HttpResponse(204, [], '');
        }
        if ($method === 'DELETE' && str_ends_with($url, '/api/webhooks/dlq')) {
            return new HttpResponse(200, [], json_encode(['deleted' => 2], JSON_THROW_ON_ERROR));
        }
        return new HttpResponse(404, [], json_encode(['status' => 404, 'title' => 'Not Found', 'detail' => 'Missing'], JSON_THROW_ON_ERROR));
    }

    public function stream(
        string $method,
        string $url,
        array $headers,
        callable $onChunk,
        float $timeoutSeconds = 30.0,
    ): HttpResponse {
        $res = $this->request($method, $url, $headers, null, $timeoutSeconds);
        if ($res->status < 400) {
            $onChunk($res->body);
        }
        return new HttpResponse($res->status, [], $res->status >= 400 ? $res->body : '');
    }
}

$transport = new StubTransport();
$client = new FileFairyClient('ec_live_php_test', 'https://api.filefairy.test', 10.0, $transport);

$raw = $client->convert(['file' => "a,b\n1,2\n", 'filename' => 'a.csv', 'targetFormat' => 'json', 'raw' => true]);
assert($raw === 'RAW-OUT');

$job = $client->createJob(['file' => 'x', 'filename' => 'x.csv', 'targetFormat' => 'json']);
assert($job['jobId'] === 'job_php_1');

$done = $client->waitForJob('job_php_1', 0.001, 1.0);
assert($done['status'] === 'completed');

$same = $client->download('/api/storage/file/out.bin');
assert($same === 'SAME-ORIGIN-BYTES');

$foreign = $client->download('https://cdn.other.test/file.bin');
assert($foreign === 'FOREIGN-BYTES');
$foreignReq = end($transport->requests);
assert(!isset($foreignReq['headers']['Authorization']));

// Uppercase scheme and protocol-relative URLs must strip Authorization too
$upper = $client->download('HTTPS://cdn.other.test/upper.bin');
assert($upper === 'FOREIGN-BYTES');
$upperReq = end($transport->requests);
assert(!isset($upperReq['headers']['Authorization']));

$protoRel = $client->download('//cdn.other.test/rel.bin');
assert($protoRel === 'FOREIGN-BYTES');
$relReq = end($transport->requests);
assert(!isset($relReq['headers']['Authorization']));

$streamed = '';
$client->downloadStream('https://cdn.other.test/stream.bin', static function (string $chunk) use (&$streamed): void {
    $streamed .= $chunk;
});
assert($streamed === 'FOREIGN-BYTES');

// TUS 1.0 uploads and offset validation
$tus = $client->uploadTus('123456789', 'doc.pdf', 'application/pdf', 4);
assert(($tus['storageKey'] ?? '') === 'uploads/tus_ok/doc.pdf');

foreach (['stuck.bin', 'bad-offset.bin'] as $badTusFile) {
    $rejected = false;
    try {
        $client->uploadTus('1234', $badTusFile, null, 2);
    } catch (RuntimeException) {
        $rejected = true;
    }
    assert($rejected === true);
}

// Multipart upload bounds, expiry refresh, pagination, and auth isolation
$mp = $client->uploadMultipart('AAAABBBBCC', 'large.bin', null, 4);
assert($mp['storageKey'] === 'uploads/mp_php_1/final.bin');
assert($transport->presignedParts === [2, 3]);
assert($transport->putChunks === ['AAAA', 'BBBB', 'CC']);
assert($transport->putHadAuth === [false, false, false]);

foreach (['too-many.bin', 'dup-part.bin', 'gap-part.bin'] as $badMpFile) {
    $rejected = false;
    try {
        $client->uploadMultipart('ABCD', $badMpFile, null, 2);
    } catch (RuntimeException) {
        $rejected = true;
    }
    assert($rejected === true);
}

$caught = null;
try {
    $client->getJob('missing');
} catch (ApiException $e) {
    $caught = $e;
}
assert($caught instanceof ApiException && $caught->status === 404);

$signed = FileFairyClient::signUrl(
    baseId: 'su_php_1',
    secret: 'php-secret',
    job: ['tasks' => ['src' => ['operation' => 'import/url']]],
    cacheKey: 'k1',
    exp: 1893456000,
    inline: true,
);
assert(strlen($signed['signature']) === 64);

$now = time();
$payload = '{"event":"job.completed"}';
$secret = 'whsec_php';
$msgId = 'msg_php_1';
$sig = 'v1,' . base64_encode(hash_hmac('sha256', "{$msgId}.{$now}.{$payload}", $secret, true));
assert(FileFairyClient::verifyWebhookSignature($payload, "v1,bad {$sig}", $now, $secret, 300, $msgId) === true);
assert(FileFairyClient::verifyWebhookSignature($payload, $sig, $now - 600, $secret, 300, $msgId) === false);
assert(FileFairyClient::verifyWebhookSignature($payload, $sig, $now, $secret, -1, $msgId) === false);
assert(FileFairyClient::verifyWebhookSignature($payload, $sig, $now, '', 300, $msgId) === false);

// Usage and Webhook DLQ helpers
$usage = $client->getUsage();
assert(($usage['plan'] ?? null) === 'pro');
assert(($usage['creditsRemaining'] ?? null) === 420);

$dlqListed = $client->listDlqEntries(10, 5);
assert(($dlqListed['limit'] ?? null) === '10');
assert(($dlqListed['offset'] ?? null) === '5');
assert(($dlqListed['total'] ?? null) === 1);

$badLimitRejected = false;
try {
    $client->listDlqEntries(0);
} catch (InvalidArgumentException) {
    $badLimitRejected = true;
}
assert($badLimitRejected === true);

$badOffsetRejected = false;
try {
    $client->listDlqEntries(10, -1);
} catch (InvalidArgumentException) {
    $badOffsetRejected = true;
}
assert($badOffsetRejected === true);

$dlqEntry = $client->getDlqEntry('dlq_1');
assert(($dlqEntry['entry']['id'] ?? null) === 'dlq_1');

$dlqReplayed = $client->replayDlqEntry('dlq_1');
assert(($dlqReplayed['replayed'] ?? null) === true);

$client->deleteDlqEntry('dlq_1');

$blankDlqIdRejected = false;
try {
    $client->deleteDlqEntry('   ');
} catch (InvalidArgumentException) {
    $blankDlqIdRejected = true;
}
assert($blankDlqIdRejected === true);

$dlqCleared = $client->clearDlq();
assert(($dlqCleared['deleted'] ?? null) === 2);

echo "PHP_SDK_TESTS_OK\n";
