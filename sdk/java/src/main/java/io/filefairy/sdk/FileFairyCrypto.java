package io.filefairy.sdk;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.time.Instant;
import java.util.Base64;

/**
 * Local HMAC-SHA256 Signed URL signing and webhook signature verification.
 */
public final class FileFairyCrypto {
    private static final String HMAC_SHA256 = "HmacSHA256";
    private static final char[] HEX = "0123456789abcdef".toCharArray();

    private FileFairyCrypto() {
    }

    public static final class SignUrlParams {
        private final String baseId;
        private final String secret;
        private final Object job;
        private String baseUrl = FileFairyClient.DEFAULT_BASE_URL;
        private String cacheKey;
        private String exp;
        private boolean inline;

        public SignUrlParams(String baseId, String secret, Object job) {
            this.baseId = baseId;
            this.secret = secret;
            this.job = job;
        }

        public SignUrlParams baseUrl(String baseUrl) {
            this.baseUrl = baseUrl;
            return this;
        }

        public SignUrlParams cacheKey(String cacheKey) {
            this.cacheKey = cacheKey;
            return this;
        }

        public SignUrlParams exp(long expSeconds) {
            this.exp = Long.toString(expSeconds);
            return this;
        }

        public SignUrlParams exp(String expSeconds) {
            this.exp = expSeconds;
            return this;
        }

        public SignUrlParams inline(boolean inline) {
            this.inline = inline;
            return this;
        }
    }

    public static final class SignUrlResult {
        private final String url;
        private final String baseId;
        private final String signature;
        private final String cacheKey;
        private final Long exp;

        SignUrlResult(String url, String baseId, String signature, String cacheKey, Long exp) {
            this.url = url;
            this.baseId = baseId;
            this.signature = signature;
            this.cacheKey = cacheKey;
            this.exp = exp;
        }

        public String getUrl() {
            return url;
        }

        public String getBaseId() {
            return baseId;
        }

        public String getSignature() {
            return signature;
        }

        public String getCacheKey() {
            return cacheKey;
        }

        public Long getExp() {
            return exp;
        }
    }

    public static SignUrlResult signUrl(SignUrlParams params) {
        if (params == null || params.baseId == null || params.baseId.isEmpty()) {
            throw new IllegalArgumentException("signUrl requires baseId");
        }
        if (params.secret == null || params.secret.isEmpty()) {
            throw new IllegalArgumentException("signUrl requires secret");
        }
        if (params.job == null) {
            throw new IllegalArgumentException("signUrl requires job");
        }
        String cleanBase = (params.baseUrl == null ? FileFairyClient.DEFAULT_BASE_URL : params.baseUrl).trim();
        while (cleanBase.endsWith("/")) {
            cleanBase = cleanBase.substring(0, cleanBase.length() - 1);
        }
        String jobJson = (params.job instanceof String) ? (String) params.job : JsonCodec.stringify(params.job);
        String rawJobParam = Base64.getUrlEncoder().withoutPadding()
                .encodeToString(jobJson.getBytes(StandardCharsets.UTF_8));
        String normCacheKey = (params.cacheKey != null && !params.cacheKey.isEmpty()) ? params.cacheKey : null;
        String rawExp = (params.exp != null && !params.exp.isEmpty()) ? params.exp : null;
        if (rawExp != null && !isAsciiDigits(rawExp)) {
            throw new IllegalArgumentException("signUrl exp must be a non-negative Unix epoch timestamp in seconds");
        }
        String canonical = rawExp != null
                ? params.baseId + "\n" + rawJobParam + "\n" + (normCacheKey != null ? normCacheKey : "") + "\n" + rawExp
                : params.baseId + "\n" + rawJobParam + "\n" + (normCacheKey != null ? normCacheKey : "");
        String signature = toHex(hmacSha256(params.secret, canonical));

        StringBuilder query = new StringBuilder();
        appendQueryParam(query, "job", rawJobParam);
        appendQueryParam(query, "s", signature);
        if (normCacheKey != null) {
            appendQueryParam(query, "cache_key", normCacheKey);
        }
        if (rawExp != null) {
            appendQueryParam(query, "exp", rawExp);
        }
        if (params.inline) {
            appendQueryParam(query, "inline", "1");
        }
        String url = cleanBase + "/api/v1/signed-urls/" + encodePathSegment(params.baseId) + "/run?" + query;
        return new SignUrlResult(url, params.baseId, signature, normCacheKey, rawExp != null ? Long.parseLong(rawExp) : null);
    }

    /**
     * Verifies Standard Webhooks ({@code v1,<base64>}) and legacy hex HMAC-SHA256 webhook signatures.
     * For a standard {@code whsec_} secret the HMAC key is the base64-decoded bytes after the prefix;
     * legacy values without that encoding use their exact UTF-8 bytes.
     */
    public static boolean verifyWebhookSignature(
            String payload,
            String signature,
            long timestamp,
            String secret) {
        return verifyWebhookSignature(payload, signature, timestamp, secret, 300L, null);
    }

    public static boolean verifyWebhookSignature(
            String payload,
            String signature,
            long timestamp,
            String secret,
            long toleranceSeconds) {
        return verifyWebhookSignature(payload, signature, timestamp, secret, toleranceSeconds, null);
    }

    public static boolean verifyWebhookSignature(
            String payload,
            String signature,
            long timestamp,
            String secret,
            long toleranceSeconds,
            String deliveryId) {
        if (payload == null || signature == null || secret == null || secret.isEmpty() || toleranceSeconds < 0) {
            return false;
        }
        long now = Instant.now().getEpochSecond();
        if (now >= timestamp) {
            if (timestamp < now - toleranceSeconds) {
                return false;
            }
        } else if (now < timestamp - toleranceSeconds) {
            return false;
        }
        String trimmedSig = signature.trim();
        String[] tokens = trimmedSig.isEmpty() ? new String[0] : trimmedSig.split("\\s+");
        boolean hasStandardToken = false;
        for (String tok : tokens) {
            if (tok.startsWith("v1,")) {
                hasStandardToken = true;
                break;
            }
        }
        boolean standardMode = (deliveryId != null && !deliveryId.isEmpty()) || hasStandardToken;
        byte[] key = webhookSigningKey(secret);
        if (standardMode) {
            if (deliveryId == null || deliveryId.isEmpty()) {
                return false;
            }
            byte[] digest = hmacSha256(key, deliveryId + "." + timestamp + "." + payload);
            String expectedToken = "v1," + Base64.getEncoder().encodeToString(digest);
            byte[] expectedBytes = expectedToken.getBytes(StandardCharsets.UTF_8);
            boolean matched = false;
            for (String token : tokens) {
                if (MessageDigest.isEqual(token.getBytes(StandardCharsets.UTF_8), expectedBytes)) {
                    matched = true;
                }
            }
            return matched;
        }

        String cleanSig = trimmedSig.startsWith("sha256=") ? trimmedSig.substring("sha256=".length()).trim() : trimmedSig;
        String expectedHex = toHex(hmacSha256(key, timestamp + "." + payload));
        return MessageDigest.isEqual(
                cleanSig.getBytes(StandardCharsets.UTF_8),
                expectedHex.getBytes(StandardCharsets.UTF_8));
    }

    private static byte[] webhookSigningKey(String secret) {
        String trimmed = secret.trim();
        if (trimmed.startsWith("whsec_")) {
            String encoded = trimmed.substring("whsec_".length());
            if (!encoded.isEmpty() && encoded.length() % 4 == 0 && encoded.matches("[A-Za-z0-9+/]+={0,2}")) {
                try {
                    byte[] decoded = Base64.getDecoder().decode(encoded);
                    if (decoded.length >= 24 && decoded.length <= 64) {
                        return decoded;
                    }
                } catch (IllegalArgumentException ignored) {
                    // Non-standard test or legacy secret: use its UTF-8 bytes.
                }
            }
        }
        return secret.getBytes(StandardCharsets.UTF_8);
    }

    static byte[] hmacSha256(String secret, String message) {
        return hmacSha256(secret.getBytes(StandardCharsets.UTF_8), message);
    }

    static byte[] hmacSha256(byte[] key, String message) {
        try {
            Mac mac = Mac.getInstance(HMAC_SHA256);
            mac.init(new SecretKeySpec(key, HMAC_SHA256));
            return mac.doFinal(message.getBytes(StandardCharsets.UTF_8));
        } catch (GeneralSecurityException e) {
            throw new IllegalStateException("HMAC-SHA256 unavailable", e);
        }
    }

    static String toHex(byte[] bytes) {
        char[] out = new char[bytes.length * 2];
        for (int i = 0; i < bytes.length; i++) {
            int v = bytes[i] & 0xff;
            out[i * 2] = HEX[v >>> 4];
            out[i * 2 + 1] = HEX[v & 0x0f];
        }
        return new String(out);
    }

    static String encodePathSegment(String value) {
        return URLEncoder.encode(value, StandardCharsets.UTF_8).replace("+", "%20");
    }

    static String encodeQueryValue(String value) {
        return URLEncoder.encode(value, StandardCharsets.UTF_8).replace("+", "%20");
    }

    private static void appendQueryParam(StringBuilder query, String key, String value) {
        if (query.length() > 0) {
            query.append('&');
        }
        query.append(encodeQueryValue(key)).append('=').append(encodeQueryValue(value));
    }

    static boolean isAsciiDigits(String value) {
        if (value == null || value.isEmpty()) {
            return false;
        }
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (c < '0' || c > '9') {
                return false;
            }
        }
        return true;
    }
}
