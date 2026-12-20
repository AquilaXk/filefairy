<?php

declare(strict_types=1);

namespace FileFairy;

use RuntimeException;

/**
 * Standard ext-curl HTTP transport with no external dependencies.
 */
final class CurlTransport implements TransportInterface
{
    public function request(
        string $method,
        string $url,
        array $headers = [],
        ?string $body = null,
        float $timeoutSeconds = 30.0,
    ): HttpResponse {
        $ch = curl_init($url);
        if ($ch === false) {
            throw new RuntimeException('Failed to initialize cURL handle');
        }
        $respHeaders = [];
        try {
            $this->configureCommon($ch, $method, $headers, $body, $timeoutSeconds, $respHeaders);
            curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
            $raw = curl_exec($ch);
            if ($raw === false) {
                throw new RuntimeException('HTTP request failed: ' . curl_error($ch));
            }
            $status = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
            return new HttpResponse($status, $respHeaders, is_string($raw) ? $raw : '');
        } finally {
            curl_close($ch);
        }
    }

    public function stream(
        string $method,
        string $url,
        array $headers,
        callable $onChunk,
        float $timeoutSeconds = 30.0,
    ): HttpResponse {
        $ch = curl_init($url);
        if ($ch === false) {
            throw new RuntimeException('Failed to initialize cURL handle');
        }
        $respHeaders = [];
        $errorBody = '';
        try {
            $this->configureCommon($ch, $method, $headers, null, $timeoutSeconds, $respHeaders);
            curl_setopt($ch, CURLOPT_RETURNTRANSFER, false);
            curl_setopt($ch, CURLOPT_WRITEFUNCTION, static function ($handle, string $chunk) use ($onChunk, &$errorBody): int {
                $code = (int) curl_getinfo($handle, CURLINFO_RESPONSE_CODE);
                if ($code >= 400) {
                    $errorBody .= $chunk;
                } else {
                    $onChunk($chunk);
                }
                return strlen($chunk);
            });
            $ok = curl_exec($ch);
            if ($ok === false) {
                throw new RuntimeException('HTTP stream request failed: ' . curl_error($ch));
            }
            $status = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
            return new HttpResponse($status, $respHeaders, $errorBody);
        } finally {
            curl_close($ch);
        }
    }

    /**
     * @param \CurlHandle $ch
     * @param array<string, string> $headers
     * @param array<string, string> $respHeaders
     */
    private function configureCommon(
        \CurlHandle $ch,
        string $method,
        array $headers,
        ?string $body,
        float $timeoutSeconds,
        array &$respHeaders,
    ): void {
        $headerLines = ['Expect:'];
        $hasContentType = false;
        foreach ($headers as $k => $v) {
            if (strtolower($k) === 'content-type') {
                $hasContentType = true;
            }
            $headerLines[] = "{$k}: {$v}";
        }
        if ($body !== null && !$hasContentType) {
            $headerLines[] = 'Content-Type:';
        }
        $upperMethod = strtoupper($method);
        if ($upperMethod === 'HEAD') {
            curl_setopt($ch, CURLOPT_NOBODY, true);
        } else {
            curl_setopt($ch, CURLOPT_CUSTOMREQUEST, $upperMethod);
        }
        curl_setopt($ch, CURLOPT_HTTPHEADER, $headerLines);
        curl_setopt($ch, CURLOPT_FOLLOWLOCATION, false);
        curl_setopt($ch, CURLOPT_TIMEOUT_MS, max(1, (int) round($timeoutSeconds * 1000)));
        curl_setopt($ch, CURLOPT_HEADERFUNCTION, static function ($handle, string $line) use (&$respHeaders): int {
            $len = strlen($line);
            $colon = strpos($line, ':');
            if ($colon !== false) {
                $name = trim(substr($line, 0, $colon));
                $value = trim(substr($line, $colon + 1));
                if ($name !== '') {
                    $respHeaders[$name] = $value;
                }
            }
            return $len;
        });
        if ($body !== null) {
            curl_setopt($ch, CURLOPT_POSTFIELDS, $body);
        }
    }
}
