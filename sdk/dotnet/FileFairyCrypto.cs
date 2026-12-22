using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace FileFairy.Sdk;

public sealed record SignUrlParams
{
    public required string BaseId { get; init; }
    public required string Secret { get; init; }
    public required object Job { get; init; }
    public string BaseUrl { get; init; } = FileFairyClient.DefaultBaseUrl;
    public string? CacheKey { get; init; }
    public string? Exp { get; init; }
    public bool Inline { get; init; }
}

public sealed record SignUrlResult(
    string Url,
    string BaseId,
    string Signature,
    string? CacheKey,
    long? Exp);

/// <summary>
/// Local HMAC-SHA256 Signed URL signing and webhook signature verification.
/// </summary>
public static class FileFairyCrypto
{
    public static SignUrlResult SignUrl(SignUrlParams parameters)
    {
        ArgumentNullException.ThrowIfNull(parameters);
        if (string.IsNullOrEmpty(parameters.BaseId))
        {
            throw new ArgumentException("SignUrl requires BaseId", nameof(parameters));
        }
        if (string.IsNullOrEmpty(parameters.Secret))
        {
            throw new ArgumentException("SignUrl requires Secret", nameof(parameters));
        }
        if (parameters.Job is null)
        {
            throw new ArgumentException("SignUrl requires Job", nameof(parameters));
        }

        var cleanBase = (parameters.BaseUrl ?? FileFairyClient.DefaultBaseUrl).Trim().TrimEnd('/');
        var jobJson = parameters.Job is string s ? s : JsonSerializer.Serialize(parameters.Job);
        var rawJobParam = Base64UrlEncode(Encoding.UTF8.GetBytes(jobJson));
        var normCacheKey = string.IsNullOrEmpty(parameters.CacheKey) ? null : parameters.CacheKey;
        var rawExp = string.IsNullOrEmpty(parameters.Exp) ? null : parameters.Exp;
        if (rawExp is not null && !IsAsciiDigits(rawExp))
        {
            throw new ArgumentException("SignUrl Exp must be a non-negative Unix epoch timestamp in seconds", nameof(parameters));
        }

        var canonical = rawExp is not null
            ? $"{parameters.BaseId}\n{rawJobParam}\n{normCacheKey ?? string.Empty}\n{rawExp}"
            : $"{parameters.BaseId}\n{rawJobParam}\n{normCacheKey ?? string.Empty}";
        var digest = HMACSHA256.HashData(Encoding.UTF8.GetBytes(parameters.Secret), Encoding.UTF8.GetBytes(canonical));
        var signature = Convert.ToHexString(digest).ToLowerInvariant();

        var queryParts = new List<string>
        {
            $"job={Uri.EscapeDataString(rawJobParam)}",
            $"s={Uri.EscapeDataString(signature)}",
        };
        if (normCacheKey is not null)
        {
            queryParts.Add($"cache_key={Uri.EscapeDataString(normCacheKey)}");
        }
        if (rawExp is not null)
        {
            queryParts.Add($"exp={Uri.EscapeDataString(rawExp)}");
        }
        if (parameters.Inline)
        {
            queryParts.Add("inline=1");
        }

        var url = $"{cleanBase}/api/v1/signed-urls/{Uri.EscapeDataString(parameters.BaseId)}/run?{string.Join('&', queryParts)}";
        long? parsedExp = rawExp is not null ? long.Parse(rawExp, System.Globalization.CultureInfo.InvariantCulture) : null;
        return new SignUrlResult(url, parameters.BaseId, signature, normCacheKey, parsedExp);
    }

    /// <summary>
    /// Verifies Standard Webhooks (<c>v1,&lt;base64&gt;</c>) and legacy hex HMAC-SHA256 webhook signatures.
    /// For a standard <c>whsec_</c> secret the HMAC key is the base64-decoded bytes after the prefix;
    /// legacy values without that encoding use their exact UTF-8 bytes.
    /// </summary>
    public static bool VerifyWebhookSignature(
        string payload,
        string signature,
        long timestamp,
        string secret,
        long toleranceSeconds = 300,
        string? deliveryId = null)
    {
        if (payload is null || signature is null || string.IsNullOrEmpty(secret) || toleranceSeconds < 0)
        {
            return false;
        }
        var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        if (now >= timestamp)
        {
            if (timestamp < now - toleranceSeconds)
            {
                return false;
            }
        }
        else if (now < timestamp - toleranceSeconds)
        {
            return false;
        }

        var trimmed = signature.Trim();
        var tokens = trimmed.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
        var isStandard = !string.IsNullOrEmpty(deliveryId) || tokens.Any(tok => tok.StartsWith("v1,", StringComparison.Ordinal));
        var key = WebhookSigningKey(secret);
        if (isStandard)
        {
            if (string.IsNullOrEmpty(deliveryId))
            {
                return false;
            }
            var digest = HMACSHA256.HashData(
                key,
                Encoding.UTF8.GetBytes($"{deliveryId}.{timestamp}.{payload}"));
            var expectedBytes = Encoding.UTF8.GetBytes("v1," + Convert.ToBase64String(digest));
            var matched = false;
            foreach (var token in tokens)
            {
                var tokenBytes = Encoding.UTF8.GetBytes(token);
                if (tokenBytes.Length == expectedBytes.Length &&
                    CryptographicOperations.FixedTimeEquals(tokenBytes, expectedBytes))
                {
                    matched = true;
                }
            }
            return matched;
        }

        var cleanSig = trimmed.StartsWith("sha256=", StringComparison.Ordinal)
            ? trimmed["sha256=".Length..].Trim()
            : trimmed;
        var legacyDigest = HMACSHA256.HashData(
            key,
            Encoding.UTF8.GetBytes($"{timestamp}.{payload}"));
        var expectedHexBytes = Encoding.UTF8.GetBytes(Convert.ToHexString(legacyDigest).ToLowerInvariant());
        var cleanSigBytes = Encoding.UTF8.GetBytes(cleanSig);
        return cleanSigBytes.Length == expectedHexBytes.Length &&
            CryptographicOperations.FixedTimeEquals(cleanSigBytes, expectedHexBytes);
    }

    private static byte[] WebhookSigningKey(string secret)
    {
        var trimmed = secret.Trim();
        if (trimmed.StartsWith("whsec_", StringComparison.Ordinal))
        {
            var encoded = trimmed["whsec_".Length..];
            if (encoded.Length > 0 && encoded.Length % 4 == 0)
            {
                try
                {
                    var decoded = Convert.FromBase64String(encoded);
                    if (Convert.ToBase64String(decoded) == encoded && decoded.Length >= 24 && decoded.Length <= 64)
                    {
                        return decoded;
                    }
                }
                catch (FormatException)
                {
                    // Non-standard test or legacy secret: use its UTF-8 bytes.
                }
            }
        }
        return Encoding.UTF8.GetBytes(secret);
    }

    private static string Base64UrlEncode(byte[] bytes)
    {
        return Convert.ToBase64String(bytes)
            .Replace('+', '-')
            .Replace('/', '_')
            .TrimEnd('=');
    }

    private static bool IsAsciiDigits(string value)
    {
        if (value.Length == 0)
        {
            return false;
        }
        foreach (var ch in value)
        {
            if (ch < '0' || ch > '9')
            {
                return false;
            }
        }
        return true;
    }
}
