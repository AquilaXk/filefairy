<?php

declare(strict_types=1);

namespace FileFairy;

/**
 * RFC 7578 multipart/form-data body encoder with header-safe parameter escaping.
 */
final class MultipartForm
{
    private string $boundary;
    private string $body = '';

    public function __construct()
    {
        $this->boundary = '----FileFairyBoundary' . bin2hex(random_bytes(16));
    }

    public function contentType(): string
    {
        return 'multipart/form-data; boundary=' . $this->boundary;
    }

    public function addText(string $name, string $value): self
    {
        $safeName = self::sanitizeParam($name);
        $this->body .= "--{$this->boundary}\r\n";
        $this->body .= "Content-Disposition: form-data; name=\"{$safeName}\"\r\n\r\n";
        $this->body .= $value . "\r\n";
        return $this;
    }

    public function addFile(
        string $name,
        string $filename,
        string $bytes,
        string $contentType = 'application/octet-stream',
    ): self {
        $safeName = self::sanitizeParam($name);
        $safeFile = self::sanitizeParam($filename !== '' ? $filename : 'upload.bin');
        $safeMime = self::sanitizeHeader($contentType !== '' ? $contentType : 'application/octet-stream');
        $this->body .= "--{$this->boundary}\r\n";
        $this->body .= "Content-Disposition: form-data; name=\"{$safeName}\"; filename=\"{$safeFile}\"\r\n";
        $this->body .= "Content-Type: {$safeMime}\r\n\r\n";
        $this->body .= $bytes . "\r\n";
        return $this;
    }

    public function build(): string
    {
        return $this->body . "--{$this->boundary}--\r\n";
    }

    private static function sanitizeParam(string $value): string
    {
        $clean = str_replace(["\r", "\n"], '', $value);
        return str_replace(['\\', '"'], ['\\\\', '\\"'], $clean);
    }

    private static function sanitizeHeader(string $value): string
    {
        return str_replace(["\r", "\n"], '', $value);
    }
}
