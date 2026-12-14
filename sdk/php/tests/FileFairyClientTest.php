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
    private int $polls = 0;

    public function request(
        string $method,
        string $url,
        array $headers = [],
        ?string $body = null,
        float $timeoutSeconds = 30.0,
    ): HttpResponse {
        $this->requests[] = ['method' => $method, 'url' => $url, 'headers' => $headers, 'body' => $body];
        if (str_starts_with($url, 'https://cdn.other.test/')) {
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

echo "PHP_SDK_TESTS_OK\n";
