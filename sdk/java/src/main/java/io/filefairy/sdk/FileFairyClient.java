package io.filefairy.sdk;

import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpHeaders;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.time.ZonedDateTime;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;

/**
 * Official zero-dependency Java 11+ client for the FileFairy REST API.
 */
public final class FileFairyClient {
    public static final String DEFAULT_BASE_URL = "https://convert.aquilaxk.site";
    public static final Duration DEFAULT_TIMEOUT = Duration.ofSeconds(30);
    public static final Duration DEFAULT_POLL_INTERVAL = Duration.ofSeconds(1);
    public static final Duration DEFAULT_WAIT_TIMEOUT = Duration.ofMinutes(5);
    public static final int DEFAULT_TUS_CHUNK_SIZE = 5 * 1024 * 1024;
    public static final int MAX_MULTIPART_PARTS = 10_000;
    public static final long PRESIGN_EXPIRY_LEEWAY_MS = 10_000L;
    public static final long EXPIRY_SECONDS_THRESHOLD = 1_000_000_000_000L;

    private static final Set<String> TERMINAL_JOB_STATUSES = Collections.unmodifiableSet(
            new HashSet<>(Arrays.asList("completed", "failed", "cancelled")));
    private static final Set<Integer> RETRYABLE_HTTP_STATUSES = Collections.unmodifiableSet(
            new HashSet<>(Arrays.asList(409, 429, 502, 503, 504)));
    private static final long DEFAULT_RETRY_BASE_DELAY_MS = 250L;
    private static final long MAX_RETRY_DELAY_MS = 30_000L;

    private final URI baseUri;
    private final String baseOrigin;
    private final String authorization;
    private final Duration timeout;
    private final HttpClient httpClient;
    private final int maxRetries;
    private final boolean autoIdempotencyKey;
    private final long retryBaseDelayMs;
    private volatile boolean lastIdempotentReplayed;

    private FileFairyClient(Builder builder) {
        String key = builder.apiKey == null ? "" : builder.apiKey.trim();
        if (key.isEmpty()) {
            throw new IllegalArgumentException("FileFairyClient needs an API key");
        }
        String rawBase = (builder.baseUrl == null ? DEFAULT_BASE_URL : builder.baseUrl).trim();
        while (rawBase.endsWith("/")) {
            rawBase = rawBase.substring(0, rawBase.length() - 1);
        }
        this.baseUri = URI.create(rawBase);
        String scheme = this.baseUri.getScheme() == null ? "" : this.baseUri.getScheme().toLowerCase(Locale.ROOT);
        if ((!"http".equals(scheme) && !"https".equals(scheme))
                || this.baseUri.getHost() == null || this.baseUri.getHost().isEmpty()) {
            throw new IllegalArgumentException("Invalid baseUrl: " + builder.baseUrl);
        }
        this.baseOrigin = normalizeOrigin(this.baseUri);
        this.authorization = "Bearer " + key;
        this.timeout = builder.timeout != null ? builder.timeout : DEFAULT_TIMEOUT;
        this.maxRetries = Math.max(0, builder.maxRetries);
        this.autoIdempotencyKey = builder.autoIdempotencyKey != null ? builder.autoIdempotencyKey : this.maxRetries > 0;
        this.retryBaseDelayMs = Math.max(0L, builder.retryBaseDelayMs);
        this.httpClient = builder.httpClient != null
                ? builder.httpClient
                : HttpClient.newBuilder().connectTimeout(this.timeout).build();
    }

    /** Returns true when the most recent API response carried `Idempotent-Replayed: true`. */
    public boolean isLastIdempotentReplayed() {
        return lastIdempotentReplayed;
    }

    public static Builder builder(String apiKey) {
        return new Builder(apiKey);
    }

    public static final class Builder {
        private final String apiKey;
        private String baseUrl = DEFAULT_BASE_URL;
        private Duration timeout = DEFAULT_TIMEOUT;
        private HttpClient httpClient;
        private int maxRetries = 0;
        private Boolean autoIdempotencyKey;
        private long retryBaseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS;

        private Builder(String apiKey) {
            this.apiKey = apiKey;
        }

        public Builder baseUrl(String baseUrl) {
            this.baseUrl = baseUrl;
            return this;
        }

        public Builder timeout(Duration timeout) {
            this.timeout = timeout;
            return this;
        }

        public Builder httpClient(HttpClient httpClient) {
            this.httpClient = httpClient;
            return this;
        }

        public Builder maxRetries(int maxRetries) {
            this.maxRetries = Math.max(0, maxRetries);
            return this;
        }

        public Builder autoIdempotencyKey(boolean autoIdempotencyKey) {
            this.autoIdempotencyKey = autoIdempotencyKey;
            return this;
        }

        public Builder retryBaseDelayMs(long retryBaseDelayMs) {
            this.retryBaseDelayMs = Math.max(0L, retryBaseDelayMs);
            return this;
        }

        public FileFairyClient build() {
            return new FileFairyClient(this);
        }
    }

    public static final class UploadParams {
        private byte[] file;
        private String filename = "upload.bin";
        private String contentType = "application/octet-stream";
        private String sourceUrl;
        private String targetFormat;
        private String presetId;
        private String sourceFormat;
        private Map<String, Object> options;
        private String webhookUrl;
        private String webhookSecret;
        private String idempotencyKey;
        private boolean respondAsync;

        public static UploadParams of(byte[] file, String filename, String targetFormat) {
            UploadParams p = new UploadParams();
            p.file = file;
            p.filename = filename;
            p.targetFormat = targetFormat;
            return p;
        }

        public static UploadParams fromUrl(String sourceUrl, String targetFormat) {
            UploadParams p = new UploadParams();
            p.sourceUrl = sourceUrl;
            p.targetFormat = targetFormat;
            return p;
        }

        public UploadParams file(byte[] file) { this.file = file; return this; }
        public UploadParams filename(String filename) { this.filename = filename; return this; }
        public UploadParams contentType(String contentType) { this.contentType = contentType; return this; }
        public UploadParams sourceUrl(String sourceUrl) { this.sourceUrl = sourceUrl; return this; }
        public UploadParams targetFormat(String targetFormat) { this.targetFormat = targetFormat; return this; }
        public UploadParams presetId(String presetId) { this.presetId = presetId; return this; }
        public UploadParams sourceFormat(String sourceFormat) { this.sourceFormat = sourceFormat; return this; }
        public UploadParams options(Map<String, Object> options) { this.options = options; return this; }
        public UploadParams webhookUrl(String webhookUrl) { this.webhookUrl = webhookUrl; return this; }
        public UploadParams webhookSecret(String webhookSecret) { this.webhookSecret = webhookSecret; return this; }
        public UploadParams idempotencyKey(String idempotencyKey) { this.idempotencyKey = idempotencyKey; return this; }
        public UploadParams respondAsync(boolean respondAsync) { this.respondAsync = respondAsync; return this; }
    }

    public static final class ConvertRawResult {
        private final boolean accepted;
        private final byte[] bytes;
        private final Map<String, Object> acceptedPayload;

        ConvertRawResult(boolean accepted, byte[] bytes, Map<String, Object> acceptedPayload) {
            this.accepted = accepted;
            this.bytes = bytes;
            this.acceptedPayload = acceptedPayload;
        }

        public boolean isAccepted() { return accepted; }
        public byte[] getBytes() { return bytes; }
        public Map<String, Object> getAcceptedPayload() { return acceptedPayload; }
    }

    public static final class ListJobsParams {
        private String status;
        private Integer limit;
        private String tag;
        private String cursor;

        public ListJobsParams status(String status) { this.status = status; return this; }
        public ListJobsParams limit(Integer limit) { this.limit = limit; return this; }
        public ListJobsParams tag(String tag) { this.tag = tag; return this; }
        public ListJobsParams cursor(String cursor) { this.cursor = cursor; return this; }
    }

    /** Converts a file and returns the JSON response (or queued 202 payload with status="accepted"). */
    public Map<String, Object> convert(UploadParams params) {
        if (params == null || params.file == null) {
            throw new IllegalArgumentException("convert requires file bytes");
        }
        MultipartFormBuilder form = buildUploadForm(params);
        HttpRequest.Builder req = newAuthorizedRequest("/api/v1/convert", timeout)
                .header("Content-Type", form.contentType())
                .POST(HttpRequest.BodyPublishers.ofByteArray(form.build()));
        if (params.respondAsync) {
            req.header("Prefer", "respond-async");
        }
        String resolvedKey = resolveIdempotencyKey(params.idempotencyKey);
        if (resolvedKey != null) {
            req.header("Idempotency-Key", resolvedKey);
        }
        HttpResponse<byte[]> res = sendBytes(req.build());
        if (res.statusCode() >= 400) {
            throw apiError(res);
        }
        Map<String, Object> data = parseObjectBody(res.body());
        if (res.statusCode() == 202) {
            Map<String, Object> accepted = new LinkedHashMap<>(data);
            accepted.put("status", "accepted");
            return accepted;
        }
        return data;
    }

    /** Converts a file with `?raw=true`, returning raw bytes on 200 or an accepted JSON map on 202. */
    public ConvertRawResult convertRaw(UploadParams params) {
        if (params == null || params.file == null) {
            throw new IllegalArgumentException("convertRaw requires file bytes");
        }
        MultipartFormBuilder form = buildUploadForm(params);
        HttpRequest.Builder req = newAuthorizedRequest("/api/v1/convert?raw=true", timeout)
                .header("Content-Type", form.contentType())
                .POST(HttpRequest.BodyPublishers.ofByteArray(form.build()));
        if (params.respondAsync) {
            req.header("Prefer", "respond-async");
        }
        String resolvedKey = resolveIdempotencyKey(params.idempotencyKey);
        if (resolvedKey != null) {
            req.header("Idempotency-Key", resolvedKey);
        }
        HttpResponse<byte[]> res = sendBytes(req.build());
        if (res.statusCode() >= 400) {
            throw apiError(res);
        }
        if (res.statusCode() == 202) {
            Map<String, Object> accepted = new LinkedHashMap<>(parseObjectBody(res.body()));
            accepted.put("status", "accepted");
            return new ConvertRawResult(true, null, accepted);
        }
        return new ConvertRawResult(false, res.body(), null);
    }

    /** Queues a conversion job from file bytes or a remote sourceUrl. */
    public Map<String, Object> createJob(UploadParams params) {
        if (params == null) {
            throw new IllegalArgumentException("createJob requires params");
        }
        if (params.file == null && params.sourceUrl != null) {
            Map<String, Object> payload = new LinkedHashMap<>();
            payload.put("sourceUrl", params.sourceUrl);
            if (params.targetFormat != null) payload.put("targetFormat", params.targetFormat);
            if (params.presetId != null) payload.put("presetId", params.presetId);
            if (params.sourceFormat != null) payload.put("sourceFormat", params.sourceFormat);
            if (params.options != null) payload.put("options", params.options);
            if (params.webhookUrl != null) payload.put("webhookUrl", params.webhookUrl);
            if (params.webhookSecret != null) payload.put("webhookSecret", params.webhookSecret);
            return jsonRequest("POST", "/api/v1/jobs", payload, resolveIdempotencyKey(params.idempotencyKey), timeout);
        }
        if (params.file == null) {
            throw new IllegalArgumentException("createJob requires either file or sourceUrl");
        }
        MultipartFormBuilder form = buildUploadForm(params);
        HttpRequest.Builder req = newAuthorizedRequest("/api/v1/jobs", timeout)
                .header("Content-Type", form.contentType())
                .POST(HttpRequest.BodyPublishers.ofByteArray(form.build()));
        String resolvedKey = resolveIdempotencyKey(params.idempotencyKey);
        if (resolvedKey != null) {
            req.header("Idempotency-Key", resolvedKey);
        }
        HttpResponse<byte[]> res = sendBytes(req.build());
        if (res.statusCode() >= 400) {
            throw apiError(res);
        }
        return parseObjectBody(res.body());
    }

    /** Queues a graph or named-tasks DAG job. */
    public Map<String, Object> createGraphJob(
            Map<String, Object> graph,
            Map<String, Object> tasks,
            String tag,
            String webhookUrl,
            String webhookSecret,
            String idempotencyKey) {
        if (graph == null && tasks == null) {
            throw new IllegalArgumentException("createGraphJob requires either graph or tasks");
        }
        Map<String, Object> body = new LinkedHashMap<>();
        if (graph != null) body.put("graph", graph);
        if (tasks != null) body.put("tasks", tasks);
        if (tag != null) body.put("tag", tag);
        if (webhookUrl != null) body.put("webhookUrl", webhookUrl);
        if (webhookSecret != null) body.put("webhookSecret", webhookSecret);
        return jsonRequest("POST", "/api/v1/jobs", body, resolveIdempotencyKey(idempotencyKey), timeout);
    }

    /** Queues a named-tasks DAG job (`{ tasks, tag? }`). */
    public Map<String, Object> createNamedTasksJob(
            Map<String, Object> tasks,
            String tag,
            String webhookUrl,
            String webhookSecret,
            String idempotencyKey) {
        return createGraphJob(null, tasks, tag, webhookUrl, webhookSecret, idempotencyKey);
    }

    public Map<String, Object> getJob(String jobId) {
        return jsonRequest("GET", "/api/v1/jobs/" + FileFairyCrypto.encodePathSegment(jobId), null, null, timeout);
    }

    public Map<String, Object> listJobs(ListJobsParams params) {
        StringBuilder path = new StringBuilder("/api/v1/jobs");
        if (params != null) {
            StringBuilder q = new StringBuilder();
            if (params.status != null) appendQuery(q, "status", params.status);
            if (params.limit != null) appendQuery(q, "limit", params.limit.toString());
            if (params.tag != null) appendQuery(q, "tag", params.tag);
            if (params.cursor != null) appendQuery(q, "cursor", params.cursor);
            if (q.length() > 0) {
                path.append('?').append(q);
            }
        }
        return jsonRequest("GET", path.toString(), null, null, timeout);
    }

    public Map<String, Object> listJobs() {
        return listJobs(null);
    }

    public Map<String, Object> cancelJob(String jobId) {
        return jsonRequest("DELETE", "/api/v1/jobs/" + FileFairyCrypto.encodePathSegment(jobId), null, null, timeout);
    }

    /** Waits server-side via `GET /api/v1/jobs/{id}/wait`. */
    public Map<String, Object> waitForJobServer(String jobId, Integer timeoutSeconds) {
        String path = "/api/v1/jobs/" + FileFairyCrypto.encodePathSegment(jobId) + "/wait";
        if (timeoutSeconds != null) {
            path += "?timeout=" + timeoutSeconds;
        }
        long waitSec = (timeoutSeconds != null ? timeoutSeconds : 30) + 10L;
        Duration reqTimeout = Duration.ofSeconds(waitSec).compareTo(timeout) > 0
                ? Duration.ofSeconds(waitSec)
                : timeout;
        return jsonRequest("GET", path, null, null, reqTimeout);
    }

    /** Polls `getJob` until a terminal status (`completed`, `failed`, `cancelled`) is reached. */
    public Map<String, Object> waitForJob(String jobId, Duration interval, Duration waitTimeout) {
        long intervalMs = (interval != null ? interval : DEFAULT_POLL_INTERVAL).toMillis();
        long timeoutMs = (waitTimeout != null ? waitTimeout : DEFAULT_WAIT_TIMEOUT).toMillis();
        long deadlineNanos = System.nanoTime() + timeoutMs * 1_000_000L;
        while (true) {
            Map<String, Object> job = getJob(jobId);
            Object status = job.get("status");
            if (status instanceof String && TERMINAL_JOB_STATUSES.contains(status)) {
                return job;
            }
            long remainingMs = (deadlineNanos - System.nanoTime()) / 1_000_000L;
            if (remainingMs < intervalMs) {
                throw new IllegalStateException("Job " + jobId + " did not finish within " + timeoutMs + " ms (status " + status + ")");
            }
            try {
                Thread.sleep(intervalMs);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException("Interrupted while waiting for job " + jobId, e);
            }
        }
    }

    public Map<String, Object> waitForJob(String jobId) {
        return waitForJob(jobId, DEFAULT_POLL_INTERVAL, DEFAULT_WAIT_TIMEOUT);
    }

    /**
     * Downloads a finished conversion result. Sends the API key only when `downloadUrl` shares the base URL origin.
     */
    public byte[] download(String downloadUrl) {
        URI target = resolveUri(downloadUrl);
        HttpRequest.Builder req = HttpRequest.newBuilder(target).timeout(timeout).GET();
        if (normalizeOrigin(target).equals(baseOrigin)) {
            req.header("Authorization", authorization);
        }
        HttpResponse<byte[]> res = sendBytes(req.build());
        if (res.statusCode() >= 400) {
            throw apiError(res);
        }
        return res.body();
    }

    /** Streams a finished conversion result without full buffering; strips Authorization on cross-origin URLs. */
    public InputStream downloadStream(String downloadUrl) {
        URI target = resolveUri(downloadUrl);
        HttpRequest.Builder req = HttpRequest.newBuilder(target).timeout(timeout).GET();
        if (normalizeOrigin(target).equals(baseOrigin)) {
            req.header("Authorization", authorization);
        }
        HttpResponse<InputStream> res = sendStream(req.build());
        if (res.statusCode() >= 400) {
            byte[] errBody;
            try (InputStream is = res.body()) {
                errBody = is != null ? is.readAllBytes() : new byte[0];
            } catch (IOException ignored) {
                errBody = new byte[0];
            }
            throw new FileFairyApiException(res.statusCode(), tryParseProblem(errBody));
        }
        return res.body();
    }

    public Map<String, Object> rotateWebhookSecret(Map<String, Object> params) {
        return rotateWebhookSecret(params, null);
    }

    public Map<String, Object> rotateWebhookSecret(Map<String, Object> params, String idempotencyKey) {
        return jsonRequest("POST", "/api/v1/webhooks/secrets/rotate", params, resolveIdempotencyKey(idempotencyKey), timeout);
    }

    /** Resumable upload via TUS 1.0 protocol in bounded chunks. */
    public Map<String, Object> uploadTus(byte[] data, String filename, String mimeType, int chunkSize) {
        if (data == null) {
            throw new IllegalArgumentException("uploadTus requires data");
        }
        if (chunkSize <= 0) {
            throw new IllegalArgumentException("Invalid TUS chunkSize: " + chunkSize);
        }
        String resolvedName = (filename == null || filename.isEmpty()) ? "upload.bin" : filename;
        StringBuilder metadata = new StringBuilder();
        metadata.append("filename ").append(Base64.getEncoder().encodeToString(resolvedName.getBytes(StandardCharsets.UTF_8)));
        if (mimeType != null && !mimeType.isEmpty()) {
            metadata.append(",filetype ").append(Base64.getEncoder().encodeToString(mimeType.getBytes(StandardCharsets.UTF_8)));
        }

        HttpRequest initReq = newAuthorizedRequest("/api/v1/uploads", timeout)
                .header("Tus-Resumable", "1.0.0")
                .header("Upload-Length", Integer.toString(data.length))
                .header("Upload-Metadata", metadata.toString())
                .POST(HttpRequest.BodyPublishers.noBody())
                .build();
        HttpResponse<byte[]> initRes = sendBytes(initReq);
        if (initRes.statusCode() != 201 && (initRes.statusCode() < 200 || initRes.statusCode() >= 300)) {
            throw apiError(initRes);
        }
        String location = initRes.headers().firstValue("Location").orElse("");
        if (location.isEmpty()) {
            throw new IllegalStateException("TUS upload initialization missing Location header");
        }
        String trimmedLoc = location.endsWith("/") ? location.substring(0, location.length() - 1) : location;
        int lastSlash = trimmedLoc.lastIndexOf('/');
        String uploadId = lastSlash >= 0 ? trimmedLoc.substring(lastSlash + 1) : trimmedLoc;
        String storageKey = extractTusStorageKey(initRes.headers());

        int offset = 0;
        while (offset < data.length) {
            int end = (int) Math.min((long) offset + chunkSize, (long) data.length);
            byte[] chunk = Arrays.copyOfRange(data, offset, end);
            URI patchUri = resolveUri(location);
            HttpRequest.Builder patchBuilder = HttpRequest.newBuilder(patchUri)
                    .timeout(timeout)
                    .header("Tus-Resumable", "1.0.0")
                    .header("Upload-Offset", Integer.toString(offset))
                    .header("Content-Type", "application/offset+octet-stream")
                    .method("PATCH", HttpRequest.BodyPublishers.ofByteArray(chunk));
            if (normalizeOrigin(patchUri).equals(baseOrigin)) {
                patchBuilder.header("Authorization", authorization);
            }
            HttpResponse<byte[]> patchRes = sendBytes(patchBuilder.build());
            if (patchRes.statusCode() != 204 && (patchRes.statusCode() < 200 || patchRes.statusCode() >= 300)) {
                throw apiError(patchRes);
            }
            Optional<String> nextOffsetHeader = patchRes.headers().firstValue("Upload-Offset");
            int nextOffset;
            if (nextOffsetHeader.isPresent()) {
                String rawOff = nextOffsetHeader.get().trim();
                if (!FileFairyCrypto.isAsciiDigits(rawOff)) {
                    throw new IllegalStateException("Invalid TUS Upload-Offset header: " + nextOffsetHeader.get());
                }
                nextOffset = Integer.parseInt(rawOff);
            } else {
                nextOffset = end;
            }
            if (nextOffset <= offset || nextOffset > data.length) {
                throw new IllegalStateException("Invalid TUS Upload-Offset progression: " + nextOffset + " from " + offset);
            }
            offset = nextOffset;
            String patchKey = extractTusStorageKey(patchRes.headers());
            if (patchKey != null) {
                storageKey = patchKey;
            }
        }

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("uploadId", uploadId);
        if (storageKey != null) {
            out.put("storageKey", storageKey);
        }
        out.put("location", location);
        return out;
    }

    /** Direct multipart upload via presigned / direct URLs with strict bounds and expiry refresh. */
    public Map<String, Object> uploadMultipart(byte[] data, String filename, String mimeType, Integer requestedPartSize) {
        return uploadMultipart(data, filename, mimeType, requestedPartSize, null);
    }

    /** Direct multipart upload via presigned / direct URLs with optional Idempotency-Key support. */
    public Map<String, Object> uploadMultipart(
            byte[] data,
            String filename,
            String mimeType,
            Integer requestedPartSize,
            String idempotencyKey) {
        if (data == null) {
            throw new IllegalArgumentException("uploadMultipart requires data");
        }
        if (requestedPartSize != null && requestedPartSize <= 0) {
            throw new IllegalArgumentException("Invalid multipart partSize: " + requestedPartSize);
        }
        String resolvedName = (filename == null || filename.isEmpty()) ? "upload.bin" : filename;
        String baseKey = resolveIdempotencyKey(idempotencyKey);
        Map<String, Object> initPayload = new LinkedHashMap<>();
        initPayload.put("filename", resolvedName);
        if (mimeType != null && !mimeType.isEmpty()) {
            initPayload.put("mimeType", mimeType);
        }
        initPayload.put("totalSize", data.length);
        if (requestedPartSize != null) {
            initPayload.put("partSize", requestedPartSize);
        }

        Map<String, Object> initData = jsonRequest(
                "POST",
                "/api/v1/uploads/direct",
                initPayload,
                baseKey != null ? baseKey + ":init" : null,
                timeout);
        String uploadId = asNonEmptyString(initData.get("uploadId"));
        if (uploadId == null) {
            throw new IllegalStateException("Missing or invalid multipart uploadId");
        }
        int partSize = requirePositiveInt(initData.get("partSize"), "partSize");
        String storageKey = asNonEmptyString(initData.get("key"));
        if (storageKey == null) {
            storageKey = asNonEmptyString(initData.get("storageKey"));
        }

        Object rawPartsObj = initData.get("parts");
        if (rawPartsObj == null) {
            rawPartsObj = initData.get("partUrls");
        }
        List<?> rawParts;
        if (rawPartsObj == null) {
            rawParts = Collections.emptyList();
        } else if (rawPartsObj instanceof List<?>) {
            rawParts = (List<?>) rawPartsObj;
        } else {
            throw new IllegalStateException("Invalid multipart parts list");
        }
        if (rawParts.size() > MAX_MULTIPART_PARTS) {
            throw new IllegalStateException("Multipart upload initialization returned " + rawParts.size() + " parts, exceeding cap " + MAX_MULTIPART_PARTS);
        }

        Integer declaredTotalParts = parseOptionalTotalParts(initData.get("totalParts"));
        if (declaredTotalParts == null && rawParts.isEmpty()) {
            throw new IllegalStateException("Multipart upload initialization returned no parts");
        }

        Map<Integer, PregeneratedPart> pregenerated = collectPregeneratedParts(rawParts, declaredTotalParts);
        int totalParts = declaredTotalParts != null ? declaredTotalParts : rawParts.size();

        List<Map<String, Object>> completedParts = new ArrayList<>(totalParts);
        for (int partNum = 1; partNum <= totalParts; partNum++) {
            PregeneratedPart entry = pregenerated.get(partNum);
            String targetUrl;
            if (entry != null && !entry.isExpired()) {
                if (entry.url == null || entry.url.isEmpty()) {
                    throw new IllegalStateException("Missing upload URL for multipart part " + partNum);
                }
                targetUrl = entry.url;
            } else {
                targetUrl = presignMultipartPart(uploadId, storageKey, partNum);
            }

            long start = (long) (partNum - 1) * (long) partSize;
            byte[] chunk;
            if (start < data.length) {
                int end = (int) Math.min(start + partSize, (long) data.length);
                chunk = Arrays.copyOfRange(data, (int) start, end);
            } else {
                chunk = new byte[0];
            }

            URI putUri = resolveUri(targetUrl);
            HttpRequest putReq = HttpRequest.newBuilder(putUri)
                    .timeout(timeout)
                    .PUT(HttpRequest.BodyPublishers.ofByteArray(chunk))
                    .build();
            HttpResponse<byte[]> putRes = sendBytes(putReq);
            if (putRes.statusCode() >= 400) {
                throw new FileFairyApiException(putRes.statusCode(), null);
            }
            String etag = putRes.headers().firstValue("ETag").orElse("\"" + partNum + "\"");
            Map<String, Object> partRef = new LinkedHashMap<>();
            partRef.put("partNumber", partNum);
            partRef.put("etag", etag);
            completedParts.add(partRef);
        }

        Map<String, Object> completePayload = new LinkedHashMap<>();
        completePayload.put("uploadId", uploadId);
        completePayload.put("parts", completedParts);
        Map<String, Object> completeData = jsonRequest(
                "POST",
                "/api/v1/uploads/direct/complete",
                completePayload,
                baseKey != null ? baseKey + ":complete" : null,
                timeout);
        String finalKey = asNonEmptyString(completeData.get("storageKey"));
        if (finalKey == null) {
            finalKey = asNonEmptyString(completeData.get("key"));
        }
        if (finalKey == null) {
            finalKey = storageKey != null ? storageKey : "";
        }
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("storageKey", finalKey);
        result.put("uploadId", uploadId);
        return result;
    }

    /** Inspects archive structure and encryption from file bytes or a storageKey. */
    public Map<String, Object> inspectArchive(byte[] file, String storageKey, String filename, String password) {
        if (file != null) {
            MultipartFormBuilder form = new MultipartFormBuilder();
            form.addFile("file", filename != null ? filename : "archive.zip", file, "application/octet-stream");
            if (password != null && !password.isEmpty()) {
                form.addText("password", password);
            }
            HttpRequest req = newAuthorizedRequest("/api/v1/archives/inspect", timeout)
                    .header("Content-Type", form.contentType())
                    .POST(HttpRequest.BodyPublishers.ofByteArray(form.build()))
                    .build();
            HttpResponse<byte[]> res = sendBytes(req);
            if (res.statusCode() >= 400) {
                throw apiError(res);
            }
            return parseObjectBody(res.body());
        }
        if (storageKey != null && !storageKey.isEmpty()) {
            Map<String, Object> payload = new LinkedHashMap<>();
            payload.put("storageKey", storageKey);
            if (filename != null) payload.put("filename", filename);
            if (password != null) payload.put("password", password);
            return jsonRequest("POST", "/api/v1/archives/inspect", payload, null, timeout);
        }
        throw new IllegalArgumentException("inspectArchive requires either file or storageKey");
    }

    public Map<String, Object> createCredential(String providerType, Map<String, Object> credentials, String name, Integer ttlSeconds) {
        return createCredential(providerType, credentials, name, ttlSeconds, null);
    }

    public Map<String, Object> createCredential(
            String providerType,
            Map<String, Object> credentials,
            String name,
            Integer ttlSeconds,
            String idempotencyKey) {
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("providerType", providerType);
        payload.put("credentials", credentials);
        if (name != null) payload.put("name", name);
        if (ttlSeconds != null) payload.put("ttlSeconds", ttlSeconds);
        return jsonRequest("POST", "/api/v1/storage/credentials", payload, resolveIdempotencyKey(idempotencyKey), timeout);
    }

    public Map<String, Object> listCredentials() {
        return jsonRequest("GET", "/api/v1/storage/credentials", null, null, timeout);
    }

    public void deleteCredential(String id) {
        deleteRequest("/api/v1/storage/credentials/" + FileFairyCrypto.encodePathSegment(id));
    }

    public Map<String, Object> createPreset(Map<String, Object> params) {
        return createPreset(params, null);
    }

    public Map<String, Object> createPreset(Map<String, Object> params, String idempotencyKey) {
        return jsonRequest("POST", "/api/v1/presets", params, resolveIdempotencyKey(idempotencyKey), timeout);
    }

    public Map<String, Object> listPresets() {
        return jsonRequest("GET", "/api/v1/presets", null, null, timeout);
    }

    public Map<String, Object> getPreset(String id) {
        return jsonRequest("GET", "/api/v1/presets/" + FileFairyCrypto.encodePathSegment(id), null, null, timeout);
    }

    public Map<String, Object> updatePreset(String id, Map<String, Object> params) {
        return jsonRequest("PATCH", "/api/v1/presets/" + FileFairyCrypto.encodePathSegment(id), params, null, timeout);
    }

    public void deletePreset(String id) {
        deleteRequest("/api/v1/presets/" + FileFairyCrypto.encodePathSegment(id));
    }

    public Map<String, Object> createWatchedSource(Map<String, Object> params) {
        return createWatchedSource(params, null);
    }

    public Map<String, Object> createWatchedSource(Map<String, Object> params, String idempotencyKey) {
        return jsonRequest("POST", "/api/v1/watched-sources", params, resolveIdempotencyKey(idempotencyKey), timeout);
    }

    public Map<String, Object> listWatchedSources() {
        return jsonRequest("GET", "/api/v1/watched-sources", null, null, timeout);
    }

    public Map<String, Object> getWatchedSource(String id) {
        return jsonRequest("GET", "/api/v1/watched-sources/" + FileFairyCrypto.encodePathSegment(id), null, null, timeout);
    }

    public Map<String, Object> updateWatchedSource(String id, Map<String, Object> params) {
        return jsonRequest("PATCH", "/api/v1/watched-sources/" + FileFairyCrypto.encodePathSegment(id), params, null, timeout);
    }

    public void deleteWatchedSource(String id) {
        deleteRequest("/api/v1/watched-sources/" + FileFairyCrypto.encodePathSegment(id));
    }

    public Map<String, Object> pollWatchedSource(String id) {
        return jsonRequest("POST", "/api/v1/watched-sources/" + FileFairyCrypto.encodePathSegment(id) + "/poll", null, null, timeout);
    }

    public Map<String, Object> listSignedUrls() {
        return jsonRequest("GET", "/api/v1/signed-urls", null, null, timeout);
    }

    public Map<String, Object> createSignedUrl(Map<String, Object> params) {
        return createSignedUrl(params, null);
    }

    public Map<String, Object> createSignedUrl(Map<String, Object> params, String idempotencyKey) {
        return jsonRequest("POST", "/api/v1/signed-urls", params, resolveIdempotencyKey(idempotencyKey), timeout);
    }

    public void deleteSignedUrl(String id) {
        deleteRequest("/api/v1/signed-urls/" + FileFairyCrypto.encodePathSegment(id));
    }

    public Map<String, Object> listSandboxHashes() {
        return jsonRequest("GET", "/api/v1/sandbox/hashes", null, null, timeout);
    }

    public Map<String, Object> registerSandboxHash(String hash, String label) {
        return registerSandboxHash(hash, label, null);
    }

    public Map<String, Object> registerSandboxHash(String hash, String label, String idempotencyKey) {
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("hash", hash);
        if (label != null) payload.put("label", label);
        return jsonRequest("POST", "/api/v1/sandbox/hashes", payload, resolveIdempotencyKey(idempotencyKey), timeout);
    }

    public void deleteSandboxHash(String hash) {
        deleteRequest("/api/v1/sandbox/hashes/" + FileFairyCrypto.encodePathSegment(hash));
    }

    public Map<String, Object> listOcrLanguages() {
        return jsonRequest("GET", "/api/v1/ocr/languages", null, null, timeout);
    }

    public Map<String, Object> listFormats(String source, String target) {
        return listFormats(source, target, null, null);
    }

    public Map<String, Object> listFormats(String source, String target, String category, String engine) {
        StringBuilder path = new StringBuilder("/api/formats");
        StringBuilder q = new StringBuilder();
        if (category != null && !category.isEmpty()) appendQuery(q, "category", category);
        if (source != null && !source.isEmpty()) appendQuery(q, "source", source);
        if (target != null && !target.isEmpty()) appendQuery(q, "target", target);
        if (engine != null && !engine.isEmpty()) appendQuery(q, "engine", engine);
        if (q.length() > 0) {
            path.append('?').append(q);
        }
        return jsonRequest("GET", path.toString(), null, null, timeout);
    }

    /** Returns the account's credits, window limits, and recent charges (`GET /api/keys/usage`). */
    public Map<String, Object> getUsage() {
        return jsonRequest("GET", "/api/keys/usage", null, null, timeout);
    }

    /** Lists failed webhook deliveries from the account's dead-letter queue (`GET /api/webhooks/dlq`). */
    public Map<String, Object> listDlqEntries() {
        return listDlqEntries(null, null);
    }

    /** Lists failed webhook deliveries from the dead-letter queue with optional pagination (`GET /api/webhooks/dlq`). */
    public Map<String, Object> listDlqEntries(Integer limit, Integer offset) {
        if (limit != null && limit < 1) {
            throw new IllegalArgumentException("Invalid DLQ limit: " + limit);
        }
        if (offset != null && offset < 0) {
            throw new IllegalArgumentException("Invalid DLQ offset: " + offset);
        }
        StringBuilder path = new StringBuilder("/api/webhooks/dlq");
        StringBuilder q = new StringBuilder();
        if (limit != null) appendQuery(q, "limit", limit.toString());
        if (offset != null) appendQuery(q, "offset", offset.toString());
        if (q.length() > 0) {
            path.append('?').append(q);
        }
        return jsonRequest("GET", path.toString(), null, null, timeout);
    }

    /** Returns one dead-lettered webhook entry and its delivery attempts (`GET /api/webhooks/dlq/{id}`). */
    public Map<String, Object> getDlqEntry(String id) {
        if (id == null || id.trim().isEmpty()) {
            throw new IllegalArgumentException("DLQ entry ID is required");
        }
        return jsonRequest("GET", "/api/webhooks/dlq/" + FileFairyCrypto.encodePathSegment(id), null, null, timeout);
    }

    /** Replays one dead-lettered webhook with a fresh signature (`POST /api/webhooks/dlq/{id}/replay`). */
    public Map<String, Object> replayDlqEntry(String id) {
        if (id == null || id.trim().isEmpty()) {
            throw new IllegalArgumentException("DLQ entry ID is required");
        }
        return jsonRequest("POST", "/api/webhooks/dlq/" + FileFairyCrypto.encodePathSegment(id) + "/replay", null, null, timeout);
    }

    /** Deletes one dead-lettered webhook entry (`DELETE /api/webhooks/dlq/{id}`). */
    public void deleteDlqEntry(String id) {
        if (id == null || id.trim().isEmpty()) {
            throw new IllegalArgumentException("DLQ entry ID is required");
        }
        deleteRequest("/api/webhooks/dlq/" + FileFairyCrypto.encodePathSegment(id));
    }

    /** Purges every dead-lettered webhook entry of the account (`DELETE /api/webhooks/dlq`). */
    public Map<String, Object> clearDlq() {
        return jsonRequest("DELETE", "/api/webhooks/dlq", null, null, timeout);
    }

    public long getTusUploadOffset(String uploadId) {
        HttpRequest req = newAuthorizedRequest("/api/v1/uploads/" + FileFairyCrypto.encodePathSegment(uploadId), timeout)
                .header("Tus-Resumable", "1.0.0")
                .method("HEAD", HttpRequest.BodyPublishers.noBody())
                .build();
        HttpResponse<byte[]> res = sendBytes(req);
        if (res.statusCode() >= 400) {
            throw apiError(res);
        }
        String rawOffset = res.headers().firstValue("Upload-Offset").orElse("").trim();
        if (rawOffset.isEmpty() || !FileFairyCrypto.isAsciiDigits(rawOffset)) {
            throw new IllegalStateException("Invalid Upload-Offset header: " + rawOffset);
        }
        return Long.parseLong(rawOffset);
    }

    public void terminateTusUpload(String uploadId) {
        HttpRequest req = newAuthorizedRequest("/api/v1/uploads/" + FileFairyCrypto.encodePathSegment(uploadId), timeout)
                .header("Tus-Resumable", "1.0.0")
                .DELETE()
                .build();
        HttpResponse<byte[]> res = sendBytes(req);
        if (res.statusCode() >= 400) {
            throw apiError(res);
        }
    }

    public void abortMultipartUpload(String uploadId) {
        deleteRequest("/api/v1/uploads/direct/" + FileFairyCrypto.encodePathSegment(uploadId));
    }

    public static FileFairyCrypto.SignUrlResult signUrl(FileFairyCrypto.SignUrlParams params) {
        return FileFairyCrypto.signUrl(params);
    }

    public static boolean verifyWebhookSignature(
            String payload,
            String signature,
            long timestamp,
            String secret) {
        return FileFairyCrypto.verifyWebhookSignature(payload, signature, timestamp, secret);
    }

    public static boolean verifyWebhookSignature(
            String payload,
            String signature,
            long timestamp,
            String secret,
            long toleranceSeconds) {
        return FileFairyCrypto.verifyWebhookSignature(payload, signature, timestamp, secret, toleranceSeconds);
    }

    public static boolean verifyWebhookSignature(
            String payload,
            String signature,
            long timestamp,
            String secret,
            long toleranceSeconds,
            String deliveryId) {
        return FileFairyCrypto.verifyWebhookSignature(payload, signature, timestamp, secret, toleranceSeconds, deliveryId);
    }

    private String presignMultipartPart(String uploadId, String key, int partNumber) {
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("uploadId", uploadId);
        if (key != null && !key.isEmpty()) {
            payload.put("key", key);
        }
        payload.put("partNumber", partNumber);
        Map<String, Object> data = jsonRequest("POST", "/api/v1/uploads?action=presign", payload, null, timeout);
        String url = asNonEmptyString(data.get("url"));
        if (url == null) {
            url = asNonEmptyString(data.get("uploadUrl"));
        }
        if (url == null) {
            throw new IllegalStateException("Missing upload URL for multipart part " + partNumber);
        }
        return url;
    }

    private MultipartFormBuilder buildUploadForm(UploadParams params) {
        MultipartFormBuilder form = new MultipartFormBuilder();
        form.addFile("file", params.filename, params.file, params.contentType);
        if (params.targetFormat != null) form.addText("targetFormat", params.targetFormat);
        if (params.presetId != null) form.addText("presetId", params.presetId);
        if (params.sourceFormat != null) form.addText("sourceFormat", params.sourceFormat);
        if (params.options != null) form.addText("options", JsonCodec.stringify(params.options));
        if (params.webhookUrl != null) form.addText("webhookUrl", params.webhookUrl);
        if (params.webhookSecret != null) form.addText("webhookSecret", params.webhookSecret);
        return form;
    }

    private Map<String, Object> jsonRequest(
            String method,
            String path,
            Map<String, Object> body,
            String idempotencyKey,
            Duration requestTimeout) {
        HttpRequest.Builder req = newAuthorizedRequest(path, requestTimeout);
        if (idempotencyKey != null && !idempotencyKey.isEmpty()) {
            req.header("Idempotency-Key", idempotencyKey);
        }
        if (body != null) {
            req.header("Content-Type", "application/json");
            req.method(method, HttpRequest.BodyPublishers.ofString(JsonCodec.stringify(body), StandardCharsets.UTF_8));
        } else {
            req.method(method, HttpRequest.BodyPublishers.noBody());
        }
        HttpResponse<byte[]> res = sendBytes(req.build());
        if (res.statusCode() >= 400) {
            throw apiError(res);
        }
        return parseObjectBody(res.body());
    }

    private void deleteRequest(String path) {
        HttpRequest req = newAuthorizedRequest(path, timeout).DELETE().build();
        HttpResponse<byte[]> res = sendBytes(req);
        if (res.statusCode() >= 400) {
            throw apiError(res);
        }
    }

    private HttpRequest.Builder newAuthorizedRequest(String path, Duration requestTimeout) {
        return HttpRequest.newBuilder(resolveUri(path))
                .timeout(requestTimeout)
                .header("Authorization", authorization);
    }

    private URI resolveUri(String pathOrUrl) {
        String trimmed = pathOrUrl == null ? "" : pathOrUrl.trim();
        String lower = trimmed.toLowerCase(Locale.ROOT);
        if (lower.startsWith("http://") || lower.startsWith("https://")) {
            return URI.create(trimmed);
        }
        if (trimmed.startsWith("//")) {
            return URI.create(baseUri.getScheme() + ":" + trimmed);
        }
        String prefix = trimmed.startsWith("/") ? "" : "/";
        return URI.create(baseUri.toString() + prefix + trimmed);
    }

    private String resolveIdempotencyKey(String explicit) {
        if (explicit != null && !explicit.trim().isEmpty()) {
            return explicit.trim();
        }
        return autoIdempotencyKey ? UUID.randomUUID().toString() : null;
    }

    private long parseRetryAfterMs(HttpHeaders headers, int attempt) {
        if (headers != null) {
            Optional<String> raw = headers.firstValue("Retry-After");
            if (raw.isPresent()) {
                String trimmed = raw.get().trim();
                if (FileFairyCrypto.isAsciiDigits(trimmed)) {
                    try {
                        return Math.min(MAX_RETRY_DELAY_MS, Math.max(0L, Long.parseLong(trimmed) * 1000L));
                    } catch (NumberFormatException ignored) {
                        // Fall through to backoff.
                    }
                }
                try {
                    Instant target = ZonedDateTime.parse(trimmed, DateTimeFormatter.RFC_1123_DATE_TIME).toInstant();
                    return Math.min(MAX_RETRY_DELAY_MS, Math.max(0L, target.toEpochMilli() - System.currentTimeMillis()));
                } catch (RuntimeException ignored) {
                    // Fall through to backoff.
                }
            }
        }
        long shift = Math.min(attempt, 10);
        return Math.min(MAX_RETRY_DELAY_MS, retryBaseDelayMs * (1L << shift));
    }

    private HttpResponse<byte[]> sendBytes(HttpRequest request) {
        boolean retryable = maxRetries > 0
                && ("GET".equalsIgnoreCase(request.method()) || request.headers().firstValue("Idempotency-Key").isPresent());
        int attempts = retryable ? (maxRetries + 1) : 1;
        for (int attempt = 0; attempt < attempts; attempt++) {
            try {
                HttpResponse<byte[]> res = httpClient.send(request, HttpResponse.BodyHandlers.ofByteArray());
                this.lastIdempotentReplayed = res.headers()
                        .firstValue("Idempotent-Replayed")
                        .map(v -> "true".equalsIgnoreCase(v.trim()))
                        .orElse(false);
                if (!retryable || res.statusCode() < 400 || !RETRYABLE_HTTP_STATUSES.contains(res.statusCode()) || attempt + 1 >= attempts) {
                    return res;
                }
                long delayMs = parseRetryAfterMs(res.headers(), attempt);
                if (delayMs > 0L) {
                    Thread.sleep(delayMs);
                }
            } catch (IOException e) {
                if (!retryable || attempt + 1 >= attempts) {
                    throw new IllegalStateException("HTTP request failed: " + e.getMessage(), e);
                }
                long delayMs = parseRetryAfterMs(null, attempt);
                if (delayMs > 0L) {
                    try {
                        Thread.sleep(delayMs);
                    } catch (InterruptedException ie) {
                        Thread.currentThread().interrupt();
                        throw new IllegalStateException("HTTP request interrupted", ie);
                    }
                }
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException("HTTP request interrupted", e);
            }
        }
        throw new IllegalStateException("Unreachable retry exit");
    }

    private HttpResponse<InputStream> sendStream(HttpRequest request) {
        try {
            return httpClient.send(request, HttpResponse.BodyHandlers.ofInputStream());
        } catch (IOException e) {
            throw new IllegalStateException("HTTP request failed: " + e.getMessage(), e);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("HTTP request interrupted", e);
        }
    }

    private static FileFairyApiException apiError(HttpResponse<byte[]> res) {
        return new FileFairyApiException(res.statusCode(), tryParseProblem(res.body()));
    }

    private static Map<String, Object> tryParseProblem(byte[] body) {
        if (body == null || body.length == 0) {
            return null;
        }
        try {
            return JsonCodec.parseObject(new String(body, StandardCharsets.UTF_8));
        } catch (RuntimeException ignored) {
            return null;
        }
    }

    private static Map<String, Object> parseObjectBody(byte[] body) {
        if (body == null || body.length == 0) {
            return Collections.emptyMap();
        }
        return JsonCodec.parseObject(new String(body, StandardCharsets.UTF_8));
    }

    private static String normalizeOrigin(URI uri) {
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
        String host = uri.getHost() == null ? "" : uri.getHost().toLowerCase(Locale.ROOT);
        int port = uri.getPort();
        if (port == -1) {
            port = "https".equals(scheme) ? 443 : "http".equals(scheme) ? 80 : -1;
        }
        return scheme + "://" + host + ":" + port;
    }

    private static String extractTusStorageKey(HttpHeaders headers) {
        return headers.firstValue("EasyConvert-Storage-Key")
                .or(() -> headers.firstValue("X-Storage-Key"))
                .or(() -> headers.firstValue("Storage-Key"))
                .orElse(null);
    }

    private static void appendQuery(StringBuilder q, String key, String value) {
        if (q.length() > 0) {
            q.append('&');
        }
        q.append(FileFairyCrypto.encodeQueryValue(key)).append('=').append(FileFairyCrypto.encodeQueryValue(value));
    }

    private static String asNonEmptyString(Object value) {
        return (value instanceof String && !((String) value).isEmpty()) ? (String) value : null;
    }

    private static int requirePositiveInt(Object value, String fieldName) {
        if (!(value instanceof Long)) {
            throw new IllegalStateException("Invalid multipart " + fieldName + ": " + value);
        }
        long v = (Long) value;
        if (v <= 0 || v > Integer.MAX_VALUE) {
            throw new IllegalStateException("Invalid multipart " + fieldName + ": " + value);
        }
        return (int) v;
    }

    private static Integer parseOptionalTotalParts(Object value) {
        if (value == null) {
            return null;
        }
        if (!(value instanceof Long)) {
            throw new IllegalStateException("Invalid multipart totalParts: " + value);
        }
        long v = (Long) value;
        if (v < 1 || v > MAX_MULTIPART_PARTS) {
            throw new IllegalStateException("Invalid multipart totalParts: " + value);
        }
        return (int) v;
    }

    private static Long normalizePresignExpiryMs(Object value) {
        if (!(value instanceof Number)) {
            return null;
        }
        double d = ((Number) value).doubleValue();
        if (!Double.isFinite(d)) {
            return null;
        }
        if (d <= 0) {
            return 0L;
        }
        return d < EXPIRY_SECONDS_THRESHOLD ? (long) (d * 1000.0) : (long) d;
    }

    private static Map<Integer, PregeneratedPart> collectPregeneratedParts(List<?> rawParts, Integer declaredTotalParts) {
        Map<Integer, PregeneratedPart> out = new HashMap<>();
        for (Object item : rawParts) {
            if (!(item instanceof Map<?, ?>)) {
                throw new IllegalStateException("Invalid multipart part entry");
            }
            Map<?, ?> entry = (Map<?, ?>) item;
            Object rawPartNum = entry.get("partNumber");
            if (!(rawPartNum instanceof Long)) {
                throw new IllegalStateException("Invalid multipart partNumber: " + rawPartNum);
            }
            long partNumLong = (Long) rawPartNum;
            if (partNumLong < 1 || partNumLong > MAX_MULTIPART_PARTS) {
                throw new IllegalStateException("Invalid multipart partNumber: " + rawPartNum);
            }
            int partNum = (int) partNumLong;
            if (declaredTotalParts != null && partNum > declaredTotalParts) {
                throw new IllegalStateException("Multipart partNumber " + partNum + " exceeds totalParts " + declaredTotalParts);
            }
            if (out.containsKey(partNum)) {
                throw new IllegalStateException("Duplicate multipart partNumber: " + partNum);
            }
            Object rawUrl = entry.get("uploadUrl");
            if (rawUrl == null) {
                rawUrl = entry.get("url");
            }
            if (rawUrl != null && !(rawUrl instanceof String)) {
                throw new IllegalStateException("Invalid upload URL for multipart part " + partNum);
            }
            out.put(partNum, new PregeneratedPart((String) rawUrl, normalizePresignExpiryMs(entry.get("expiresAt"))));
        }
        if (declaredTotalParts == null) {
            for (int p = 1; p <= rawParts.size(); p++) {
                if (!out.containsKey(p)) {
                    throw new IllegalStateException("Multipart parts list is missing contiguous partNumber " + p);
                }
            }
        }
        return out;
    }

    private static final class PregeneratedPart {
        final String url;
        final Long expiresAtMs;

        PregeneratedPart(String url, Long expiresAtMs) {
            this.url = url;
            this.expiresAtMs = expiresAtMs;
        }

        boolean isExpired() {
            return expiresAtMs != null && System.currentTimeMillis() >= expiresAtMs - PRESIGN_EXPIRY_LEEWAY_MS;
        }
    }
}
