<?php

declare(strict_types=1);

namespace FileFairy;

/**
 * Immutable HTTP response envelope returned by TransportInterface implementations.
 */
final class HttpResponse
{
    /** @var array<string, string> */
    private array $normalizedHeaders = [];

    /**
     * @param array<string, string> $headers
     */
    public function __construct(
        public readonly int $status,
        array $headers,
        public readonly string $body,
    ) {
        foreach ($headers as $name => $value) {
            $this->normalizedHeaders[strtolower($name)] = $value;
        }
    }

    public function getHeader(string $name): ?string
    {
        return $this->normalizedHeaders[strtolower($name)] ?? null;
    }
}
