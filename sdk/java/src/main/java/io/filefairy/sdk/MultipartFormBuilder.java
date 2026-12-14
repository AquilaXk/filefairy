package io.filefairy.sdk;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;

/**
 * RFC 7578 multipart/form-data request body builder with header-safe parameter escaping.
 */
final class MultipartFormBuilder {
    private static final SecureRandom RANDOM = new SecureRandom();
    private final String boundary;
    private final ByteArrayOutputStream out = new ByteArrayOutputStream();

    MultipartFormBuilder() {
        byte[] rnd = new byte[16];
        RANDOM.nextBytes(rnd);
        StringBuilder sb = new StringBuilder("----FileFairyBoundary");
        for (byte b : rnd) {
            sb.append(String.format("%02x", b & 0xff));
        }
        this.boundary = sb.toString();
    }

    String contentType() {
        return "multipart/form-data; boundary=" + boundary;
    }

    MultipartFormBuilder addText(String name, String value) {
        if (value == null) {
            return this;
        }
        writeAscii("--" + boundary + "\r\n");
        writeAscii("Content-Disposition: form-data; name=\"" + sanitizeParam(name) + "\"\r\n\r\n");
        writeUtf8(value);
        writeAscii("\r\n");
        return this;
    }

    MultipartFormBuilder addFile(String name, String filename, byte[] bytes, String contentType) {
        String safeFile = sanitizeParam(filename == null || filename.isEmpty() ? "upload.bin" : filename);
        String safeMime = sanitizeHeaderValue(contentType == null || contentType.isEmpty() ? "application/octet-stream" : contentType);
        writeAscii("--" + boundary + "\r\n");
        writeAscii("Content-Disposition: form-data; name=\"" + sanitizeParam(name) + "\"; filename=\"" + safeFile + "\"\r\n");
        writeAscii("Content-Type: " + safeMime + "\r\n\r\n");
        out.write(bytes, 0, bytes.length);
        writeAscii("\r\n");
        return this;
    }

    byte[] build() {
        writeAscii("--" + boundary + "--\r\n");
        return out.toByteArray();
    }

    private void writeAscii(String s) {
        byte[] bytes = s.getBytes(StandardCharsets.ISO_8859_1);
        out.write(bytes, 0, bytes.length);
    }

    private void writeUtf8(String s) {
        byte[] bytes = s.getBytes(StandardCharsets.UTF_8);
        out.write(bytes, 0, bytes.length);
    }

    private static String sanitizeParam(String value) {
        return value.replace("\r", "").replace("\n", "").replace("\\", "\\\\").replace("\"", "\\\"");
    }

    private static String sanitizeHeaderValue(String value) {
        return value.replace("\r", "").replace("\n", "");
    }
}
