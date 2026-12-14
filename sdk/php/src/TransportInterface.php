<?php

declare(strict_types=1);

namespace FileFairy;

/**
 * Pluggable HTTP transport abstraction for FileFairyClient.
 */
interface TransportInterface
{
    /**
     * @param array<string, string> $headers
     */
    public function request(
        string $method,
        string $url,
        array $headers = [],
        ?string $body = null,
        float $timeoutSeconds = 30.0,
    ): HttpResponse;

    /**
     * @param array<string, string> $headers
     * @param callable(string): void $onChunk
     */
    public function stream(
        string $method,
        string $url,
        array $headers,
        callable $onChunk,
        float $timeoutSeconds = 30.0,
    ): HttpResponse;
}
