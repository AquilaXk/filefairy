<?php

declare(strict_types=1);

namespace FileFairy;

use RuntimeException;

/**
 * Exception thrown when the FileFairy API responds with an HTTP 4xx or 5xx status.
 */
final class ApiException extends RuntimeException
{
    /**
     * @param array<string, mixed>|null $problem
     */
    public function __construct(
        public readonly int $status,
        public readonly ?array $problem = null,
    ) {
        $detail = 'request failed';
        if (is_array($problem)) {
            if (isset($problem['detail']) && is_string($problem['detail']) && $problem['detail'] !== '') {
                $detail = $problem['detail'];
            } elseif (isset($problem['title']) && is_string($problem['title']) && $problem['title'] !== '') {
                $detail = $problem['title'];
            }
        }
        parent::__construct("FileFairy API error ({$status}): {$detail}", $status);
    }
}
