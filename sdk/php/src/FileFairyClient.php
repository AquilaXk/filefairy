<?php

declare(strict_types=1);

namespace FileFairy;

use InvalidArgumentException;
use RuntimeException;

/**
 * Official zero-dependency PHP 8.1+ client for the FileFairy REST API.
 */
final class FileFairyClient
{
    public const DEFAULT_BASE_URL = 'https://convert.aquilaxk.site';
    public const DEFAULT_TIMEOUT_SECONDS = 30.0;
    public const DEFAULT_POLL_INTERVAL_SECONDS = 1.0;
    public const DEFAULT_WAIT_TIMEOUT_SECONDS = 300.0;
    public const DEFAULT_TUS_CHUNK_SIZE = 5242880;
    public const MAX_MULTIPART_PARTS = 10000;
    public const PRESIGN_EXPIRY_LEEWAY_MS = 10000.0;
    public const EXPIRY_SECONDS_THRESHOLD = 1000000000000.0;

    private const TERMINAL_JOB_STATUSES = ['completed', 'failed', 'cancelled'];
    private const RETRYABLE_HTTP_STATUSES = [409, 429, 502, 503, 504];
    private const DEFAULT_RETRY_BASE_DELAY_SECONDS = 0.25;
    private const MAX_RETRY_DELAY_SECONDS = 30.0;

    private string $baseUrl;
    private string $baseScheme;
    private string $baseOrigin;
    private string $authorization;
    private float $timeoutSeconds;
    private TransportInterface $transport;
    private int $maxRetries;
    private bool $autoIdempotencyKey;
    private float $retryBaseDelaySeconds;
    private bool $lastIdempotentReplayed = false;

    public function __construct(
        string $apiKey,
        string $baseUrl = self::DEFAULT_BASE_URL,
        float $timeoutSeconds = self::DEFAULT_TIMEOUT_SECONDS,
        ?TransportInterface $transport = null,
        int $maxRetries = 0,
        ?bool $autoIdempotencyKey = null,
        float $retryBaseDelaySeconds = self::DEFAULT_RETRY_BASE_DELAY_SECONDS,
    ) {
        $trimmedKey = trim($apiKey);
        if ($trimmedKey === '') {
            throw new InvalidArgumentException('FileFairyClient needs an API key');
        }
        $this->baseUrl = rtrim(trim($baseUrl), '/');
        $this->baseOrigin = self::normalizeOrigin($this->baseUrl);
        $scheme = parse_url($this->baseUrl, PHP_URL_SCHEME);
        $this->baseScheme = is_string($scheme) ? strtolower($scheme) : 'https';
        $this->authorization = 'Bearer ' . $trimmedKey;
        $this->timeoutSeconds = $timeoutSeconds > 0 ? $timeoutSeconds : self::DEFAULT_TIMEOUT_SECONDS;
        $this->transport = $transport ?? new CurlTransport();
        $this->maxRetries = max(0, $maxRetries);
        $this->autoIdempotencyKey = $autoIdempotencyKey ?? ($this->maxRetries > 0);
        $this->retryBaseDelaySeconds = max(0.0, $retryBaseDelaySeconds);
    }

    public function wasLastIdempotentReplayed(): bool
    {
        return $this->lastIdempotentReplayed;
    }

    /**
     * Converts a file synchronously or asynchronously (HTTP 202). Returns raw string bytes when `raw => true` and HTTP 200.
     *
     * @param array<string, mixed> $params
     * @return array<string, mixed>|string
     */
    public function convert(array $params): array|string
    {
        if (!isset($params['file']) || !is_string($params['file'])) {
            throw new InvalidArgumentException('convert requires file bytes string');
        }
        $form = $this->buildUploadForm($params);
        $raw = (bool) ($params['raw'] ?? false);
        $path = $raw ? '/api/v1/convert?raw=true' : '/api/v1/convert';
        $headers = ['Content-Type' => $form->contentType()];
        if (!empty($params['respondAsync'])) {
            $headers['Prefer'] = 'respond-async';
        }
        $explicitKey = isset($params['idempotencyKey']) && is_string($params['idempotencyKey']) ? $params['idempotencyKey'] : null;
        $resolvedKey = $this->resolveIdempotencyKey($explicitKey);
        if ($resolvedKey !== null) {
            $headers['Idempotency-Key'] = $resolvedKey;
        }

        $res = $this->requestAuthorized('POST', $path, $headers, $form->build());
        if ($res->status >= 400) {
            throw self::apiError($res);
        }
        if ($res->status === 202) {
            $accepted = self::parseJsonObject($res->body);
            $accepted['status'] = 'accepted';
            return $accepted;
        }
        if ($raw) {
            return $res->body;
        }
        return self::parseJsonObject($res->body);
    }

    /**
     * Queues a conversion job from file bytes or a remote sourceUrl.
     *
     * @param array<string, mixed> $params
     * @return array<string, mixed>
     */
    public function createJob(array $params): array
    {
        $explicitKey = isset($params['idempotencyKey']) && is_string($params['idempotencyKey']) ? $params['idempotencyKey'] : null;
        $idempotencyKey = $this->resolveIdempotencyKey($explicitKey);
        if (!isset($params['file']) && isset($params['sourceUrl']) && is_string($params['sourceUrl'])) {
            $payload = ['sourceUrl' => $params['sourceUrl']];
            foreach (['targetFormat', 'presetId', 'sourceFormat', 'options', 'webhookUrl', 'webhookSecret'] as $field) {
                if (isset($params[$field])) {
                    $payload[$field] = $params[$field];
                }
            }
            return $this->jsonRequest('POST', '/api/v1/jobs', $payload, $idempotencyKey);
        }
        if (!isset($params['file']) || !is_string($params['file'])) {
            throw new InvalidArgumentException('createJob requires either file or sourceUrl');
        }
        $form = $this->buildUploadForm($params);
        $headers = ['Content-Type' => $form->contentType()];
        if ($idempotencyKey !== null && $idempotencyKey !== '') {
            $headers['Idempotency-Key'] = $idempotencyKey;
        }
        $res = $this->requestAuthorized('POST', '/api/v1/jobs', $headers, $form->build());
        if ($res->status >= 400) {
            throw self::apiError($res);
        }
        return self::parseJsonObject($res->body);
    }

    /**
     * Queues a graph or named-tasks DAG job.
     *
     * @param array<string, mixed> $params
     * @return array<string, mixed>
     */
    public function createGraphJob(array $params): array
    {
        if (!isset($params['graph']) && !isset($params['tasks'])) {
            throw new InvalidArgumentException('createGraphJob requires either graph or tasks');
        }
        $payload = [];
        if (isset($params['graph'])) {
            $payload['graph'] = is_string($params['graph']) ? self::parseJsonObject($params['graph']) : $params['graph'];
        }
        if (isset($params['tasks'])) {
            $payload['tasks'] = is_string($params['tasks']) ? self::parseJsonObject($params['tasks']) : $params['tasks'];
        }
        foreach (['tag', 'webhookUrl', 'webhookSecret'] as $field) {
            if (isset($params[$field])) {
                $payload[$field] = $params[$field];
            }
        }
        $explicitKey = isset($params['idempotencyKey']) && is_string($params['idempotencyKey']) ? $params['idempotencyKey'] : null;
        $idempotencyKey = $this->resolveIdempotencyKey($explicitKey);
        return $this->jsonRequest('POST', '/api/v1/jobs', $payload, $idempotencyKey);
    }

    /**
     * @param array<string, mixed> $tasks
     * @param array<string, mixed> $options
     * @return array<string, mixed>
     */
    public function createNamedTasksJob(array $tasks, array $options = []): array
    {
        return $this->createGraphJob(array_merge($options, ['tasks' => $tasks]));
    }

    /** @return array<string, mixed> */
    public function getJob(string $jobId): array
    {
        return $this->jsonRequest('GET', '/api/v1/jobs/' . rawurlencode($jobId));
    }

    /**
     * @param array{status?: string, limit?: int, tag?: string, cursor?: string} $params
     * @return array<string, mixed>
     */
    public function listJobs(array $params = []): array
    {
        $query = [];
        foreach (['status', 'limit', 'tag', 'cursor'] as $key) {
            if (isset($params[$key]) && $params[$key] !== '') {
                $query[$key] = (string) $params[$key];
            }
        }
        $path = '/api/v1/jobs';
        if ($query !== []) {
            $path .= '?' . http_build_query($query, '', '&', PHP_QUERY_RFC3986);
        }
        return $this->jsonRequest('GET', $path);
    }

    /** @return array<string, mixed> */
    public function cancelJob(string $jobId): array
    {
        return $this->jsonRequest('DELETE', '/api/v1/jobs/' . rawurlencode($jobId));
    }

    /** @return array<string, mixed> */
    public function waitForJobServer(string $jobId, ?int $timeoutSeconds = null): array
    {
        $path = '/api/v1/jobs/' . rawurlencode($jobId) . '/wait';
        if ($timeoutSeconds !== null) {
            $path .= '?timeout=' . $timeoutSeconds;
        }
        $reqTimeout = max($this->timeoutSeconds, (float) (($timeoutSeconds ?? 30) + 10));
        return $this->jsonRequest('GET', $path, null, null, $reqTimeout);
    }

    /** @return array<string, mixed> */
    public function waitForJob(
        string $jobId,
        float $intervalSeconds = self::DEFAULT_POLL_INTERVAL_SECONDS,
        float $timeoutSeconds = self::DEFAULT_WAIT_TIMEOUT_SECONDS,
    ): array {
        $deadline = microtime(true) + $timeoutSeconds;
        while (true) {
            $job = $this->getJob($jobId);
            $status = is_string($job['status'] ?? null) ? $job['status'] : '';
            if (in_array($status, self::TERMINAL_JOB_STATUSES, true)) {
                return $job;
            }
            if (microtime(true) + $intervalSeconds > $deadline) {
                throw new RuntimeException("Job {$jobId} did not finish within {$timeoutSeconds} s (status {$status})");
            }
            usleep(max(1, (int) round($intervalSeconds * 1_000_000)));
        }
    }

    /**
     * Downloads result bytes, sending Authorization only to the base URL origin.
     */
    public function download(string $downloadUrl): string
    {
        $target = $this->resolveUrl($downloadUrl);
        $headers = self::normalizeOrigin($target) === $this->baseOrigin
            ? ['Authorization' => $this->authorization]
            : [];
        $res = $this->transport->request('GET', $target, $headers, null, $this->timeoutSeconds);
        if ($res->status >= 400) {
            throw self::apiError($res);
        }
        return $res->body;
    }

    /**
     * Streams result chunks via callback, sending Authorization only to the base URL origin.
     *
     * @param callable(string): void $onChunk
     */
    public function downloadStream(string $downloadUrl, callable $onChunk): void
    {
        $target = $this->resolveUrl($downloadUrl);
        $headers = self::normalizeOrigin($target) === $this->baseOrigin
            ? ['Authorization' => $this->authorization]
            : [];
        $res = $this->transport->stream('GET', $target, $headers, $onChunk, $this->timeoutSeconds);
        if ($res->status >= 400) {
            throw self::apiError($res);
        }
    }

    /**
     * @param array<string, mixed> $params
     * @return array<string, mixed>
     */
    public function rotateWebhookSecret(array $params): array
    {
        $explicitKey = isset($params['idempotencyKey']) && is_string($params['idempotencyKey']) ? $params['idempotencyKey'] : null;
        unset($params['idempotencyKey']);
        return $this->jsonRequest('POST', '/api/v1/webhooks/secrets/rotate', $params, $this->resolveIdempotencyKey($explicitKey));
    }

    /**
     * Resumable upload via TUS 1.0 protocol in chunks.
     *
     * @return array{uploadId: string, storageKey?: string, location: string}
     */
    public function uploadTus(
        string $data,
        string $filename = 'upload.bin',
        ?string $mimeType = null,
        int $chunkSize = self::DEFAULT_TUS_CHUNK_SIZE,
    ): array {
        if ($chunkSize <= 0) {
            throw new InvalidArgumentException("Invalid TUS chunkSize: {$chunkSize}");
        }
        $totalSize = strlen($data);
        $meta = ['filename ' . base64_encode($filename)];
        if ($mimeType !== null && $mimeType !== '') {
            $meta[] = 'filetype ' . base64_encode($mimeType);
        }

        $initRes = $this->requestAuthorized('POST', '/api/v1/uploads', [
            'Tus-Resumable' => '1.0.0',
            'Upload-Length' => (string) $totalSize,
            'Upload-Metadata' => implode(',', $meta),
        ]);
        if ($initRes->status !== 201 && ($initRes->status < 200 || $initRes->status >= 300)) {
            throw self::apiError($initRes);
        }
        $location = $initRes->getHeader('Location') ?? '';
        if ($location === '') {
            throw new RuntimeException('TUS upload initialization missing Location header');
        }
        $parts = explode('/', rtrim($location, '/'));
        $uploadId = end($parts) ?: '';
        $storageKey = self::extractTusStorageKey($initRes);

        $offset = 0;
        while ($offset < $totalSize) {
            $chunk = substr($data, $offset, $chunkSize);
            $patchUrl = $this->resolveUrl($location);
            $patchHeaders = [
                'Tus-Resumable' => '1.0.0',
                'Upload-Offset' => (string) $offset,
                'Content-Type' => 'application/offset+octet-stream',
            ];
            if (self::normalizeOrigin($patchUrl) === $this->baseOrigin) {
                $patchHeaders['Authorization'] = $this->authorization;
            }
            $patchRes = $this->transport->request('PATCH', $patchUrl, $patchHeaders, $chunk, $this->timeoutSeconds);
            if ($patchRes->status !== 204 && ($patchRes->status < 200 || $patchRes->status >= 300)) {
                throw self::apiError($patchRes);
            }
            $nextOffsetHeader = $patchRes->getHeader('Upload-Offset');
            if ($nextOffsetHeader !== null) {
                $trimmedOffset = trim($nextOffsetHeader);
                if (!preg_match('/^[0-9]+$/', $trimmedOffset)) {
                    throw new RuntimeException("Invalid TUS Upload-Offset header: {$nextOffsetHeader}");
                }
                $nextOffset = (int) $trimmedOffset;
            } else {
                $nextOffset = $offset + strlen($chunk);
            }
            if ($nextOffset <= $offset || $nextOffset > $totalSize) {
                throw new RuntimeException("Invalid TUS Upload-Offset progression: {$nextOffset} from {$offset}");
            }
            $offset = $nextOffset;
            $patchKey = self::extractTusStorageKey($patchRes);
            if ($patchKey !== null) {
                $storageKey = $patchKey;
            }
        }

        $out = ['uploadId' => $uploadId, 'location' => $location];
        if ($storageKey !== null) {
            $out['storageKey'] = $storageKey;
        }
        return $out;
    }

    /**
     * Direct multipart upload via presigned / direct URLs with strict part bounds and expiry refresh.
     *
     * @return array{storageKey: string, uploadId: string}
     */
    public function uploadMultipart(
        string $data,
        string $filename = 'upload.bin',
        ?string $mimeType = null,
        ?int $partSize = null,
        ?string $idempotencyKey = null,
    ): array {
        if ($partSize !== null && $partSize <= 0) {
            throw new InvalidArgumentException("Invalid multipart partSize: {$partSize}");
        }
        $totalSize = strlen($data);
        $baseKey = $this->resolveIdempotencyKey($idempotencyKey);
        $initPayload = ['filename' => $filename, 'totalSize' => $totalSize];
        if ($mimeType !== null && $mimeType !== '') {
            $initPayload['mimeType'] = $mimeType;
        }
        if ($partSize !== null) {
            $initPayload['partSize'] = $partSize;
        }

        $initData = $this->jsonRequest(
            'POST',
            '/api/v1/uploads/direct',
            $initPayload,
            $baseKey !== null ? "{$baseKey}:init" : null,
        );
        $uploadId = $initData['uploadId'] ?? null;
        if (!is_string($uploadId) || $uploadId === '') {
            throw new RuntimeException('Missing or invalid multipart uploadId');
        }
        $actualPartSize = self::requirePositiveInt($initData['partSize'] ?? null, 'partSize');
        $rawKey = (isset($initData['key']) && is_string($initData['key']) && $initData['key'] !== '')
            ? $initData['key']
            : ($initData['storageKey'] ?? null);
        $storageKey = (is_string($rawKey) && $rawKey !== '') ? $rawKey : null;

        $rawParts = $initData['parts'] ?? $initData['partUrls'] ?? [];
        if (!is_array($rawParts) || ($rawParts !== [] && !array_is_list($rawParts))) {
            throw new RuntimeException('Invalid multipart parts list');
        }
        if (count($rawParts) > self::MAX_MULTIPART_PARTS) {
            throw new RuntimeException('Multipart upload initialization returned ' . count($rawParts) . ' parts, exceeding cap ' . self::MAX_MULTIPART_PARTS);
        }

        $declaredTotalParts = self::parseOptionalTotalParts($initData['totalParts'] ?? null);
        if ($declaredTotalParts === null && $rawParts === []) {
            throw new RuntimeException('Multipart upload initialization returned no parts');
        }

        $pregenerated = self::collectPregeneratedParts($rawParts, $declaredTotalParts);
        $totalParts = $declaredTotalParts ?? count($rawParts);

        $completedParts = [];
        for ($partNum = 1; $partNum <= $totalParts; $partNum++) {
            $entry = $pregenerated[$partNum] ?? null;
            if ($entry !== null && !self::isPresignExpired($entry['expiresAtMs'])) {
                $targetUrl = $entry['url'];
                if ($targetUrl === null || $targetUrl === '') {
                    throw new RuntimeException("Missing upload URL for multipart part {$partNum}");
                }
            } else {
                $targetUrl = $this->presignMultipartPart($uploadId, $storageKey, $partNum);
            }

            $start = ($partNum - 1) * $actualPartSize;
            $chunk = $start < $totalSize ? substr($data, $start, $actualPartSize) : '';
            $putUrl = $this->resolveUrl($targetUrl);
            $putRes = $this->transport->request(
                'PUT',
                $putUrl,
                ['Content-Length' => (string) strlen($chunk)],
                $chunk,
                $this->timeoutSeconds,
            );
            if ($putRes->status >= 400) {
                throw new ApiException($putRes->status, null);
            }
            $etag = $putRes->getHeader('ETag') ?? "\"{$partNum}\"";
            $completedParts[] = ['partNumber' => $partNum, 'etag' => $etag];
        }

        $completeData = $this->jsonRequest(
            'POST',
            '/api/v1/uploads/direct/complete',
            [
                'uploadId' => $uploadId,
                'parts' => $completedParts,
            ],
            $baseKey !== null ? "{$baseKey}:complete" : null,
        );
        $compKey = (isset($completeData['storageKey']) && is_string($completeData['storageKey']) && $completeData['storageKey'] !== '')
            ? $completeData['storageKey']
            : ($completeData['key'] ?? null);
        $finalKey = (is_string($compKey) && $compKey !== '') ? $compKey : ($storageKey ?? '');
        return ['storageKey' => $finalKey, 'uploadId' => $uploadId];
    }

    /**
     * @param array{file?: string, storageKey?: string, filename?: string, password?: string} $params
     * @return array<string, mixed>
     */
    public function inspectArchive(array $params): array
    {
        if (isset($params['file']) && is_string($params['file'])) {
            $form = new MultipartForm();
            $form->addFile('file', $params['filename'] ?? 'archive.zip', $params['file']);
            if (isset($params['password']) && is_string($params['password']) && $params['password'] !== '') {
                $form->addText('password', $params['password']);
            }
            $res = $this->requestAuthorized('POST', '/api/v1/archives/inspect', ['Content-Type' => $form->contentType()], $form->build());
            if ($res->status >= 400) {
                throw self::apiError($res);
            }
            return self::parseJsonObject($res->body);
        }
        if (isset($params['storageKey']) && is_string($params['storageKey']) && $params['storageKey'] !== '') {
            $payload = ['storageKey' => $params['storageKey']];
            if (isset($params['filename'])) {
                $payload['filename'] = $params['filename'];
            }
            if (isset($params['password'])) {
                $payload['password'] = $params['password'];
            }
            return $this->jsonRequest('POST', '/api/v1/archives/inspect', $payload);
        }
        throw new InvalidArgumentException('inspectArchive requires either file or storageKey');
    }

    /**
     * @param array<string, mixed> $credentials
     * @return array<string, mixed>
     */
    public function createCredential(
        string $providerType,
        array $credentials,
        ?string $name = null,
        ?int $ttlSeconds = null,
        ?string $idempotencyKey = null,
    ): array {
        $payload = ['providerType' => $providerType, 'credentials' => $credentials];
        if ($name !== null) {
            $payload['name'] = $name;
        }
        if ($ttlSeconds !== null) {
            $payload['ttlSeconds'] = $ttlSeconds;
        }
        return $this->jsonRequest('POST', '/api/v1/storage/credentials', $payload, $this->resolveIdempotencyKey($idempotencyKey));
    }

    /** @return array<string, mixed> */
    public function listCredentials(): array
    {
        return $this->jsonRequest('GET', '/api/v1/storage/credentials');
    }

    public function deleteCredential(string $id): void
    {
        $this->deleteRequest('/api/v1/storage/credentials/' . rawurlencode($id));
    }

    /**
     * @param array<string, mixed> $payload
     * @return array<string, mixed>
     */
    public function createPreset(array $payload, ?string $idempotencyKey = null): array
    {
        return $this->jsonRequest('POST', '/api/v1/presets', $payload, $this->resolveIdempotencyKey($idempotencyKey));
    }

    /** @return array<string, mixed> */
    public function listPresets(): array
    {
        return $this->jsonRequest('GET', '/api/v1/presets');
    }

    /** @return array<string, mixed> */
    public function getPreset(string $id): array
    {
        return $this->jsonRequest('GET', '/api/v1/presets/' . rawurlencode($id));
    }

    /**
     * @param array<string, mixed> $payload
     * @return array<string, mixed>
     */
    public function updatePreset(string $id, array $payload): array
    {
        return $this->jsonRequest('PATCH', '/api/v1/presets/' . rawurlencode($id), $payload);
    }

    public function deletePreset(string $id): void
    {
        $this->deleteRequest('/api/v1/presets/' . rawurlencode($id));
    }

    /**
     * @param array<string, mixed> $payload
     * @return array<string, mixed>
     */
    public function createWatchedSource(array $payload, ?string $idempotencyKey = null): array
    {
        return $this->jsonRequest('POST', '/api/v1/watched-sources', $payload, $this->resolveIdempotencyKey($idempotencyKey));
    }

    /** @return array<string, mixed> */
    public function listWatchedSources(): array
    {
        return $this->jsonRequest('GET', '/api/v1/watched-sources');
    }

    /** @return array<string, mixed> */
    public function getWatchedSource(string $id): array
    {
        return $this->jsonRequest('GET', '/api/v1/watched-sources/' . rawurlencode($id));
    }

    /**
     * @param array<string, mixed> $payload
     * @return array<string, mixed>
     */
    public function updateWatchedSource(string $id, array $payload): array
    {
        return $this->jsonRequest('PATCH', '/api/v1/watched-sources/' . rawurlencode($id), $payload);
    }

    public function deleteWatchedSource(string $id): void
    {
        $this->deleteRequest('/api/v1/watched-sources/' . rawurlencode($id));
    }

    /** @return array<string, mixed> */
    public function pollWatchedSource(string $id): array
    {
        return $this->jsonRequest('POST', '/api/v1/watched-sources/' . rawurlencode($id) . '/poll');
    }

    /** @return array<string, mixed> */
    public function listSignedUrls(): array
    {
        return $this->jsonRequest('GET', '/api/v1/signed-urls');
    }

    /**
     * @param array<string, mixed> $payload
     * @return array<string, mixed>
     */
    public function createSignedUrl(array $payload, ?string $idempotencyKey = null): array
    {
        return $this->jsonRequest('POST', '/api/v1/signed-urls', $payload, $this->resolveIdempotencyKey($idempotencyKey));
    }

    public function deleteSignedUrl(string $id): void
    {
        $this->deleteRequest('/api/v1/signed-urls/' . rawurlencode($id));
    }

    /** @return array<string, mixed> */
    public function listSandboxHashes(): array
    {
        return $this->jsonRequest('GET', '/api/v1/sandbox/hashes');
    }

    /** @return array<string, mixed> */
    public function registerSandboxHash(string $hash, ?string $label = null, ?string $idempotencyKey = null): array
    {
        $payload = ['hash' => $hash];
        if ($label !== null) {
            $payload['label'] = $label;
        }
        return $this->jsonRequest('POST', '/api/v1/sandbox/hashes', $payload, $this->resolveIdempotencyKey($idempotencyKey));
    }

    public function deleteSandboxHash(string $hash): void
    {
        $this->deleteRequest('/api/v1/sandbox/hashes/' . rawurlencode($hash));
    }

    /** @return array<string, mixed> */
    public function listOcrLanguages(): array
    {
        return $this->jsonRequest('GET', '/api/v1/ocr/languages');
    }

    /** @return array<string, mixed> */
    public function listFormats(
        ?string $source = null,
        ?string $target = null,
        ?string $category = null,
        ?string $engine = null,
    ): array {
        $query = [];
        if ($category !== null && $category !== '') {
            $query['category'] = $category;
        }
        if ($source !== null && $source !== '') {
            $query['source'] = $source;
        }
        if ($target !== null && $target !== '') {
            $query['target'] = $target;
        }
        if ($engine !== null && $engine !== '') {
            $query['engine'] = $engine;
        }
        $path = '/api/formats';
        if ($query !== []) {
            $path .= '?' . http_build_query($query, '', '&', PHP_QUERY_RFC3986);
        }
        return $this->jsonRequest('GET', $path);
    }

    /**
     * Returns the account's credits, window limits, and recent charges (`GET /api/keys/usage`).
     *
     * @return array<string, mixed>
     */
    public function getUsage(): array
    {
        return $this->jsonRequest('GET', '/api/keys/usage');
    }

    /**
     * Lists failed webhook deliveries from the account's dead-letter queue (`GET /api/webhooks/dlq`).
     *
     * @return array<string, mixed>
     */
    public function listDlqEntries(?int $limit = null, ?int $offset = null): array
    {
        if ($limit !== null && $limit < 1) {
            throw new InvalidArgumentException("Invalid DLQ limit: {$limit}");
        }
        if ($offset !== null && $offset < 0) {
            throw new InvalidArgumentException("Invalid DLQ offset: {$offset}");
        }
        $query = [];
        if ($limit !== null) {
            $query['limit'] = (string) $limit;
        }
        if ($offset !== null) {
            $query['offset'] = (string) $offset;
        }
        $path = '/api/webhooks/dlq';
        if ($query !== []) {
            $path .= '?' . http_build_query($query, '', '&', PHP_QUERY_RFC3986);
        }
        return $this->jsonRequest('GET', $path);
    }

    /**
     * Returns one dead-lettered webhook entry and its delivery attempts (`GET /api/webhooks/dlq/{id}`).
     *
     * @return array<string, mixed>
     */
    public function getDlqEntry(string $id): array
    {
        if (trim($id) === '') {
            throw new InvalidArgumentException('DLQ entry ID is required');
        }
        return $this->jsonRequest('GET', '/api/webhooks/dlq/' . rawurlencode($id));
    }

    /**
     * Replays one dead-lettered webhook with a fresh signature (`POST /api/webhooks/dlq/{id}/replay`).
     *
     * @return array<string, mixed>
     */
    public function replayDlqEntry(string $id): array
    {
        if (trim($id) === '') {
            throw new InvalidArgumentException('DLQ entry ID is required');
        }
        return $this->jsonRequest('POST', '/api/webhooks/dlq/' . rawurlencode($id) . '/replay');
    }

    /** Deletes one dead-lettered webhook entry (`DELETE /api/webhooks/dlq/{id}`). */
    public function deleteDlqEntry(string $id): void
    {
        if (trim($id) === '') {
            throw new InvalidArgumentException('DLQ entry ID is required');
        }
        $this->deleteRequest('/api/webhooks/dlq/' . rawurlencode($id));
    }

    /**
     * Purges every dead-lettered webhook entry of the account (`DELETE /api/webhooks/dlq`).
     *
     * @return array<string, mixed>
     */
    public function clearDlq(): array
    {
        return $this->jsonRequest('DELETE', '/api/webhooks/dlq');
    }

    /**
     * Queries HEAD /api/v1/uploads/{id} and returns the received byte offset.
     *
     * @return array{offset: int, length?: int}
     */
    public function getTusUploadOffset(string $uploadId): array
    {
        $res = $this->requestAuthorized(
            'HEAD',
            '/api/v1/uploads/' . rawurlencode($uploadId),
            ['Tus-Resumable' => '1.0.0'],
            null,
            $this->timeoutSeconds,
        );
        if ($res->status >= 400) {
            throw self::apiError($res);
        }
        $rawOffset = trim($res->getHeader('Upload-Offset') ?? '');
        if ($rawOffset === '' || preg_match('/^[0-9]+$/', $rawOffset) !== 1) {
            throw new RuntimeException("Invalid Upload-Offset header: {$rawOffset}");
        }
        $out = ['offset' => (int) $rawOffset];
        $rawLength = trim($res->getHeader('Upload-Length') ?? '');
        if ($rawLength !== '' && preg_match('/^[0-9]+$/', $rawLength) === 1) {
            $out['length'] = (int) $rawLength;
        }
        return $out;
    }

    /** Terminates a resumable TUS upload via DELETE /api/v1/uploads/{id}. */
    public function terminateTusUpload(string $uploadId): void
    {
        $res = $this->requestAuthorized(
            'DELETE',
            '/api/v1/uploads/' . rawurlencode($uploadId),
            ['Tus-Resumable' => '1.0.0'],
            null,
            $this->timeoutSeconds,
        );
        if ($res->status >= 400) {
            throw self::apiError($res);
        }
    }

    /** Aborts a direct multipart upload via DELETE /api/v1/uploads/direct/{id}. */
    public function abortMultipartUpload(string $uploadId): void
    {
        $this->deleteRequest('/api/v1/uploads/direct/' . rawurlencode($uploadId));
    }

    /**
     * Computes a FileFairy Signed URL locally with HMAC-SHA256 without transmitting the signing secret.
     *
     * @param array<string, mixed>|string $job
     * @return array{url: string, baseId: string, signature: string, cacheKey?: string, exp?: int}
     */
    public static function signUrl(
        string $baseId,
        string $secret,
        array|string $job,
        string $baseUrl = self::DEFAULT_BASE_URL,
        ?string $cacheKey = null,
        int|string|null $exp = null,
        bool $inline = false,
    ): array {
        if ($baseId === '') {
            throw new InvalidArgumentException('signUrl requires baseId');
        }
        if ($secret === '') {
            throw new InvalidArgumentException('signUrl requires secret');
        }
        $cleanBase = rtrim(trim($baseUrl), '/');
        $jobJson = is_string($job) ? $job : json_encode($job, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES);
        $rawJobParam = rtrim(strtr(base64_encode($jobJson), '+/', '-_'), '=');
        $normCacheKey = ($cacheKey !== null && $cacheKey !== '') ? $cacheKey : null;
        $rawExp = ($exp !== null && (string) $exp !== '') ? (string) $exp : null;
        if ($rawExp !== null && !preg_match('/^[0-9]+$/', $rawExp)) {
            throw new InvalidArgumentException('signUrl exp must be a non-negative Unix epoch timestamp in seconds');
        }

        $canonical = $rawExp !== null
            ? "{$baseId}\n{$rawJobParam}\n" . ($normCacheKey ?? '') . "\n{$rawExp}"
            : "{$baseId}\n{$rawJobParam}\n" . ($normCacheKey ?? '');
        $signature = hash_hmac('sha256', $canonical, $secret);

        $query = ['job' => $rawJobParam, 's' => $signature];
        if ($normCacheKey !== null) {
            $query['cache_key'] = $normCacheKey;
        }
        if ($rawExp !== null) {
            $query['exp'] = $rawExp;
        }
        if ($inline) {
            $query['inline'] = '1';
        }
        $url = $cleanBase . '/api/v1/signed-urls/' . rawurlencode($baseId) . '/run?' . http_build_query($query, '', '&', PHP_QUERY_RFC3986);
        $result = ['url' => $url, 'baseId' => $baseId, 'signature' => $signature];
        if ($normCacheKey !== null) {
            $result['cacheKey'] = $normCacheKey;
        }
        if ($rawExp !== null) {
            $result['exp'] = (int) $rawExp;
        }
        return $result;
    }

    /**
     * Verifies Standard Webhooks (`v1,<base64>`) and legacy hex HMAC-SHA256 webhook signatures.
     * For a standard `whsec_` secret the HMAC key is the base64-decoded bytes after the prefix;
     * legacy values without that encoding use their exact UTF-8 bytes.
     */
    public static function verifyWebhookSignature(
        string $payload,
        string $signature,
        int $timestamp,
        string $secret,
        int $toleranceSeconds = 300,
        ?string $deliveryId = null,
    ): bool {
        if ($secret === '' || $toleranceSeconds < 0) {
            return false;
        }
        if (abs(time() - $timestamp) > $toleranceSeconds) {
            return false;
        }
        $trimmed = trim($signature);
        $tokens = $trimmed === '' ? [] : (preg_split('/\s+/', $trimmed) ?: []);
        $hasStandardToken = false;
        foreach ($tokens as $tok) {
            if (str_starts_with($tok, 'v1,')) {
                $hasStandardToken = true;
                break;
            }
        }
        $isStandard = ($deliveryId !== null && $deliveryId !== '') || $hasStandardToken;
        $key = self::webhookSigningKey($secret);
        if ($isStandard) {
            if ($deliveryId === null || $deliveryId === '') {
                return false;
            }
            $digest = hash_hmac('sha256', "{$deliveryId}.{$timestamp}.{$payload}", $key, true);
            $expected = 'v1,' . base64_encode($digest);
            $matched = false;
            foreach ($tokens as $tok) {
                if (hash_equals($expected, $tok)) {
                    $matched = true;
                }
            }
            return $matched;
        }

        $cleanSig = str_starts_with($trimmed, 'sha256=') ? trim(substr($trimmed, 7)) : $trimmed;
        $expectedHex = hash_hmac('sha256', "{$timestamp}.{$payload}", $key);
        return hash_equals($expectedHex, $cleanSig);
    }

    private static function webhookSigningKey(string $secret): string
    {
        $trimmed = trim($secret);
        if (str_starts_with($trimmed, 'whsec_')) {
            $encoded = substr($trimmed, strlen('whsec_'));
            if ($encoded !== '' && strlen($encoded) % 4 === 0 && preg_match('/^[A-Za-z0-9+\/]+={0,2}$/', $encoded) === 1) {
                $decoded = base64_decode($encoded, true);
                if ($decoded !== false && strlen($decoded) >= 24 && strlen($decoded) <= 64) {
                    return $decoded;
                }
            }
        }
        return $secret;
    }

    /**
     * @param array<string, mixed> $params
     */
    private function buildUploadForm(array $params): MultipartForm
    {
        $form = new MultipartForm();
        $filename = is_string($params['filename'] ?? null) ? $params['filename'] : 'upload.bin';
        $contentType = is_string($params['contentType'] ?? null) ? $params['contentType'] : 'application/octet-stream';
        $form->addFile('file', $filename, (string) $params['file'], $contentType);
        foreach (['targetFormat', 'presetId', 'sourceFormat', 'webhookUrl', 'webhookSecret'] as $field) {
            if (isset($params[$field]) && is_string($params[$field])) {
                $form->addText($field, $params[$field]);
            }
        }
        if (isset($params['options'])) {
            $optJson = is_string($params['options'])
                ? $params['options']
                : json_encode($params['options'], JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES);
            $form->addText('options', $optJson);
        }
        return $form;
    }

    private function presignMultipartPart(string $uploadId, ?string $storageKey, int $partNumber): string
    {
        $payload = ['uploadId' => $uploadId, 'partNumber' => $partNumber];
        if ($storageKey !== null && $storageKey !== '') {
            $payload['key'] = $storageKey;
        }
        $data = $this->jsonRequest('POST', '/api/v1/uploads?action=presign', $payload);
        $url = (isset($data['url']) && is_string($data['url']) && $data['url'] !== '')
            ? $data['url']
            : ($data['uploadUrl'] ?? null);
        if (!is_string($url) || $url === '') {
            throw new RuntimeException("Missing upload URL for multipart part {$partNumber}");
        }
        return $url;
    }

    /**
     * @param array<string, mixed>|null $body
     * @return array<string, mixed>
     */
    private function jsonRequest(
        string $method,
        string $path,
        ?array $body = null,
        ?string $idempotencyKey = null,
        ?float $timeoutSeconds = null,
    ): array {
        $headers = [];
        if ($idempotencyKey !== null && $idempotencyKey !== '') {
            $headers['Idempotency-Key'] = $idempotencyKey;
        }
        $rawBody = null;
        if ($body !== null) {
            $headers['Content-Type'] = 'application/json';
            $rawBody = json_encode($body, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES);
        }
        $res = $this->requestAuthorized($method, $path, $headers, $rawBody, $timeoutSeconds);
        if ($res->status >= 400) {
            throw self::apiError($res);
        }
        return self::parseJsonObject($res->body);
    }

    private function deleteRequest(string $path): void
    {
        $res = $this->requestAuthorized('DELETE', $path);
        if ($res->status >= 400) {
            throw self::apiError($res);
        }
    }

    private function resolveIdempotencyKey(?string $explicit): ?string
    {
        if ($explicit !== null && trim($explicit) !== '') {
            return trim($explicit);
        }
        if (!$this->autoIdempotencyKey) {
            return null;
        }
        return bin2hex(random_bytes(16));
    }

    private function parseRetryDelaySeconds(?string $retryAfter, int $attempt): float
    {
        if ($retryAfter !== null) {
            $trimmed = trim($retryAfter);
            if ($trimmed !== '' && preg_match('/^\d+$/', $trimmed) === 1) {
                return min(self::MAX_RETRY_DELAY_SECONDS, max(0.0, (float) ((int) $trimmed)));
            }
            $ts = strtotime($trimmed);
            if ($ts !== false) {
                return min(self::MAX_RETRY_DELAY_SECONDS, max(0.0, (float) ($ts - time())));
            }
        }
        $shift = min($attempt, 10);
        return min(self::MAX_RETRY_DELAY_SECONDS, $this->retryBaseDelaySeconds * (2 ** $shift));
    }

    /**
     * @param array<string, string> $headers
     */
    private function requestAuthorized(
        string $method,
        string $path,
        array $headers = [],
        ?string $body = null,
        ?float $timeoutSeconds = null,
    ): HttpResponse {
        $headers['Authorization'] = $this->authorization;
        $retryable = $this->maxRetries > 0 && (strtoupper($method) === 'GET' || isset($headers['Idempotency-Key']));
        $attempts = $retryable ? ($this->maxRetries + 1) : 1;
        $url = $this->resolveUrl($path);
        $timeout = $timeoutSeconds ?? $this->timeoutSeconds;

        for ($attempt = 0; $attempt < $attempts; $attempt++) {
            try {
                $res = $this->transport->request($method, $url, $headers, $body, $timeout);
                $replayedHeader = $res->getHeader('Idempotent-Replayed');
                $this->lastIdempotentReplayed = $replayedHeader !== null && strtolower(trim($replayedHeader)) === 'true';
                if (
                    !$retryable
                    || $res->status < 400
                    || !in_array($res->status, self::RETRYABLE_HTTP_STATUSES, true)
                    || $attempt + 1 >= $attempts
                ) {
                    return $res;
                }
                $delay = $this->parseRetryDelaySeconds($res->getHeader('Retry-After'), $attempt);
                if ($delay > 0.0) {
                    usleep((int) round($delay * 1_000_000));
                }
            } catch (RuntimeException $err) {
                if (!$retryable || $attempt + 1 >= $attempts) {
                    throw $err;
                }
                $delay = $this->parseRetryDelaySeconds(null, $attempt);
                if ($delay > 0.0) {
                    usleep((int) round($delay * 1_000_000));
                }
            }
        }

        throw new RuntimeException('Unreachable retry loop exit');
    }

    private function resolveUrl(string $pathOrUrl): string
    {
        $trimmed = trim($pathOrUrl);
        if (preg_match('#^https?://#i', $trimmed) === 1) {
            return $trimmed;
        }
        if (str_starts_with($trimmed, '//')) {
            return $this->baseScheme . ':' . $trimmed;
        }
        $prefix = str_starts_with($trimmed, '/') ? '' : '/';
        return $this->baseUrl . $prefix . $trimmed;
    }

    private static function normalizeOrigin(string $url): string
    {
        $parsed = parse_url($url);
        if (!is_array($parsed) || !isset($parsed['scheme'], $parsed['host'])) {
            throw new InvalidArgumentException("Invalid URL: {$url}");
        }
        $scheme = strtolower($parsed['scheme']);
        if ($scheme !== 'http' && $scheme !== 'https') {
            throw new InvalidArgumentException("Invalid URL scheme: {$url}");
        }
        $host = strtolower($parsed['host']);
        $port = $parsed['port'] ?? ($scheme === 'https' ? 443 : 80);
        return "{$scheme}://{$host}:{$port}";
    }

    private static function extractTusStorageKey(HttpResponse $res): ?string
    {
        return $res->getHeader('EasyConvert-Storage-Key')
            ?? $res->getHeader('X-Storage-Key')
            ?? $res->getHeader('Storage-Key');
    }

    /** @return array<string, mixed> */
    private static function parseJsonObject(string $body): array
    {
        if (trim($body) === '') {
            return [];
        }
        $decoded = json_decode($body, true, 64, JSON_THROW_ON_ERROR);
        if (!is_array($decoded) || ($decoded !== [] && array_is_list($decoded))) {
            throw new RuntimeException('Expected JSON object response');
        }
        return $decoded;
    }

    private static function apiError(HttpResponse $res): ApiException
    {
        $problem = null;
        if (trim($res->body) !== '') {
            try {
                $decoded = json_decode($res->body, true, 64, JSON_THROW_ON_ERROR);
                if (is_array($decoded) && !array_is_list($decoded)) {
                    $problem = $decoded;
                }
            } catch (\JsonException) {
                $problem = null;
            }
        }
        return new ApiException($res->status, $problem);
    }

    private static function requirePositiveInt(mixed $value, string $label): int
    {
        if (!is_int($value) || $value <= 0) {
            throw new RuntimeException("Invalid multipart {$label}");
        }
        return $value;
    }

    private static function parseOptionalTotalParts(mixed $value): ?int
    {
        if ($value === null) {
            return null;
        }
        if (!is_int($value) || $value < 1 || $value > self::MAX_MULTIPART_PARTS) {
            throw new RuntimeException('Invalid multipart totalParts');
        }
        return $value;
    }

    private static function normalizePresignExpiryMs(mixed $expiresAt): ?float
    {
        if (!is_int($expiresAt) && !is_float($expiresAt)) {
            return null;
        }
        $val = (float) $expiresAt;
        if (!is_finite($val)) {
            return null;
        }
        if ($val <= 0.0) {
            return 0.0;
        }
        return $val < self::EXPIRY_SECONDS_THRESHOLD ? $val * 1000.0 : $val;
    }

    private static function isPresignExpired(?float $expiresAtMs): bool
    {
        if ($expiresAtMs === null) {
            return false;
        }
        return (microtime(true) * 1000.0) >= ($expiresAtMs - self::PRESIGN_EXPIRY_LEEWAY_MS);
    }

    /**
     * @param list<mixed> $rawParts
     * @return array<int, array{url: ?string, expiresAtMs: ?float}>
     */
    private static function collectPregeneratedParts(array $rawParts, ?int $declaredTotalParts): array
    {
        $out = [];
        foreach ($rawParts as $entry) {
            if (!is_array($entry)) {
                throw new RuntimeException('Invalid multipart part entry');
            }
            $partNum = $entry['partNumber'] ?? null;
            if (!is_int($partNum) || $partNum < 1 || $partNum > self::MAX_MULTIPART_PARTS) {
                throw new RuntimeException('Invalid multipart partNumber');
            }
            if ($declaredTotalParts !== null && $partNum > $declaredTotalParts) {
                throw new RuntimeException("Multipart partNumber {$partNum} exceeds totalParts {$declaredTotalParts}");
            }
            if (array_key_exists($partNum, $out)) {
                throw new RuntimeException("Duplicate multipart partNumber: {$partNum}");
            }
            $rawUrl = array_key_exists('uploadUrl', $entry) ? $entry['uploadUrl'] : ($entry['url'] ?? null);
            if ($rawUrl !== null && !is_string($rawUrl)) {
                throw new RuntimeException("Invalid upload URL for multipart part {$partNum}");
            }
            $out[$partNum] = [
                'url' => $rawUrl,
                'expiresAtMs' => self::normalizePresignExpiryMs($entry['expiresAt'] ?? null),
            ];
        }
        if ($declaredTotalParts === null) {
            for ($expected = 1; $expected <= count($rawParts); $expected++) {
                if (!array_key_exists($expected, $out)) {
                    throw new RuntimeException("Multipart parts list is missing contiguous partNumber {$expected}");
                }
            }
        }
        return $out;
    }
}
