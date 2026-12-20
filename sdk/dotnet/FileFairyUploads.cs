using System.Globalization;
using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;

namespace FileFairy.Sdk;

public sealed record TusUploadResult(string UploadId, string? StorageKey, string Location);

public sealed record MultipartUploadResult(string StorageKey, string UploadId);

public sealed partial class FileFairyClient
{
    public async Task<TusUploadResult> UploadTusAsync(
        byte[] data,
        string filename = "upload.bin",
        string? mimeType = null,
        int chunkSize = DefaultTusChunkSize,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(data);
        if (chunkSize <= 0)
        {
            throw new ArgumentOutOfRangeException(nameof(chunkSize), "Invalid TUS chunkSize");
        }

        var resolvedName = string.IsNullOrEmpty(filename) ? "upload.bin" : filename;
        var metadata = new List<string>
        {
            "filename " + Convert.ToBase64String(Encoding.UTF8.GetBytes(resolvedName)),
        };
        if (!string.IsNullOrEmpty(mimeType))
        {
            metadata.Add("filetype " + Convert.ToBase64String(Encoding.UTF8.GetBytes(mimeType)));
        }

        using var initReq = CreateAuthorizedRequest(HttpMethod.Post, "/api/v1/uploads");
        initReq.Headers.TryAddWithoutValidation("Tus-Resumable", "1.0.0");
        initReq.Headers.TryAddWithoutValidation("Upload-Length", data.Length.ToString(CultureInfo.InvariantCulture));
        initReq.Headers.TryAddWithoutValidation("Upload-Metadata", string.Join(',', metadata));

        using var initRes = await SendWithTimeoutAsync(initReq, _timeout, cancellationToken).ConfigureAwait(false);
        if (initRes.StatusCode != HttpStatusCode.Created && !initRes.IsSuccessStatusCode)
        {
            var errBody = await initRes.Content.ReadAsByteArrayAsync(cancellationToken).ConfigureAwait(false);
            throw CreateApiException(initRes.StatusCode, errBody);
        }

        var location = initRes.Headers.Location?.ToString()
            ?? (initRes.Headers.TryGetValues("Location", out var locs) ? locs.FirstOrDefault() : null)
            ?? string.Empty;
        if (string.IsNullOrEmpty(location))
        {
            throw new InvalidOperationException("TUS upload initialization missing Location header");
        }
        var uploadId = location.TrimEnd('/').Split('/').LastOrDefault() ?? string.Empty;
        var storageKey = ExtractTusStorageKey(initRes.Headers);

        var offset = 0;
        while (offset < data.Length)
        {
            var len = Math.Min(chunkSize, data.Length - offset);
            var patchUri = ResolveUri(location);
            using var patchReq = new HttpRequestMessage(HttpMethod.Patch, patchUri);
            if (NormalizeOrigin(patchUri) == _baseOrigin)
            {
                patchReq.Headers.Authorization = _authHeader;
            }
            patchReq.Headers.TryAddWithoutValidation("Tus-Resumable", "1.0.0");
            patchReq.Headers.TryAddWithoutValidation("Upload-Offset", offset.ToString(CultureInfo.InvariantCulture));
            var content = new ByteArrayContent(data, offset, len);
            content.Headers.ContentType = new MediaTypeHeaderValue("application/offset+octet-stream");
            patchReq.Content = content;

            using var patchRes = await SendWithTimeoutAsync(patchReq, _timeout, cancellationToken).ConfigureAwait(false);
            if (patchRes.StatusCode != HttpStatusCode.NoContent && !patchRes.IsSuccessStatusCode)
            {
                var errBody = await patchRes.Content.ReadAsByteArrayAsync(cancellationToken).ConfigureAwait(false);
                throw CreateApiException(patchRes.StatusCode, errBody);
            }

            var nextOffset = offset + len;
            if (patchRes.Headers.TryGetValues("Upload-Offset", out var offVals))
            {
                var rawOff = offVals.FirstOrDefault();
                if (!string.IsNullOrEmpty(rawOff))
                {
                    if (!int.TryParse(rawOff.Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out nextOffset))
                    {
                        throw new InvalidOperationException($"Invalid TUS Upload-Offset header: {rawOff}");
                    }
                }
            }
            if (nextOffset <= offset || nextOffset > data.Length)
            {
                throw new InvalidOperationException($"Invalid TUS Upload-Offset progression: {nextOffset} from {offset}");
            }
            offset = nextOffset;
            var patchKey = ExtractTusStorageKey(patchRes.Headers);
            if (!string.IsNullOrEmpty(patchKey))
            {
                storageKey = patchKey;
            }
        }

        return new TusUploadResult(uploadId, storageKey, location);
    }

    public async Task<MultipartUploadResult> UploadMultipartAsync(
        byte[] data,
        string filename = "upload.bin",
        string? mimeType = null,
        int? requestedPartSize = null,
        CancellationToken cancellationToken = default,
        string? idempotencyKey = null)
    {
        ArgumentNullException.ThrowIfNull(data);
        if (requestedPartSize.HasValue && requestedPartSize.Value <= 0)
        {
            throw new ArgumentOutOfRangeException(nameof(requestedPartSize), "Invalid multipart partSize");
        }

        var baseKey = ResolveIdempotencyKey(idempotencyKey);
        var initPayload = new Dictionary<string, object?>
        {
            ["filename"] = string.IsNullOrEmpty(filename) ? "upload.bin" : filename,
            ["totalSize"] = data.Length,
        };
        if (!string.IsNullOrEmpty(mimeType)) initPayload["mimeType"] = mimeType;
        if (requestedPartSize.HasValue) initPayload["partSize"] = requestedPartSize.Value;

        var initData = await JsonRequestAsync(
            HttpMethod.Post,
            "/api/v1/uploads/direct",
            initPayload,
            baseKey is not null ? $"{baseKey}:init" : null,
            _timeout,
            cancellationToken).ConfigureAwait(false);
        if (!initData.TryGetProperty("uploadId", out var uploadIdProp) ||
            uploadIdProp.ValueKind != JsonValueKind.String ||
            string.IsNullOrEmpty(uploadIdProp.GetString()))
        {
            throw new InvalidOperationException("Missing or invalid multipart uploadId");
        }
        var uploadId = uploadIdProp.GetString()!;
        var partSize = RequirePositiveJsonInt(initData, "partSize");
        var storageKey = TryGetNonEmptyString(initData, "key") ?? TryGetNonEmptyString(initData, "storageKey");

        var rawParts = new List<JsonElement>();
        JsonElement partsProp = default;
        var hasParts = (initData.TryGetProperty("parts", out partsProp) && partsProp.ValueKind != JsonValueKind.Null)
            || (initData.TryGetProperty("partUrls", out partsProp) && partsProp.ValueKind != JsonValueKind.Null);
        if (hasParts)
        {
            if (partsProp.ValueKind != JsonValueKind.Array)
            {
                throw new InvalidOperationException("Invalid multipart parts list");
            }
            foreach (var item in partsProp.EnumerateArray())
            {
                rawParts.Add(item);
            }
        }
        if (rawParts.Count > MaxMultipartParts)
        {
            throw new InvalidOperationException($"Multipart upload initialization returned {rawParts.Count} parts, exceeding cap {MaxMultipartParts}");
        }

        var declaredTotalParts = ParseOptionalTotalParts(initData);
        if (!declaredTotalParts.HasValue && rawParts.Count == 0)
        {
            throw new InvalidOperationException("Multipart upload initialization returned no parts");
        }

        var pregenerated = CollectPregeneratedParts(rawParts, declaredTotalParts);
        var totalParts = declaredTotalParts ?? rawParts.Count;

        var completedParts = new List<Dictionary<string, object>>(totalParts);
        for (var partNum = 1; partNum <= totalParts; partNum++)
        {
            string targetUrl;
            if (pregenerated.TryGetValue(partNum, out var entry) && !entry.IsExpired())
            {
                if (string.IsNullOrEmpty(entry.Url))
                {
                    throw new InvalidOperationException($"Missing upload URL for multipart part {partNum}");
                }
                targetUrl = entry.Url;
            }
            else
            {
                targetUrl = await PresignMultipartPartAsync(uploadId, storageKey, partNum, cancellationToken).ConfigureAwait(false);
            }

            long start = (long)(partNum - 1) * partSize;
            var len = start < data.Length ? (int)Math.Min(partSize, data.Length - start) : 0;
            using var putReq = new HttpRequestMessage(HttpMethod.Put, ResolveUri(targetUrl))
            {
                Content = len > 0 ? new ByteArrayContent(data, (int)start, len) : new ByteArrayContent(Array.Empty<byte>()),
            };
            using var putRes = await SendWithTimeoutAsync(putReq, _timeout, cancellationToken).ConfigureAwait(false);
            if ((int)putRes.StatusCode >= 400)
            {
                throw new FileFairyApiException((int)putRes.StatusCode);
            }
            var etag = putRes.Headers.ETag?.Tag
                ?? (putRes.Headers.TryGetValues("ETag", out var etags) ? etags.FirstOrDefault() : null)
                ?? $"\"{partNum}\"";
            completedParts.Add(new Dictionary<string, object>
            {
                ["partNumber"] = partNum,
                ["etag"] = etag,
            });
        }

        var completeData = await JsonRequestAsync(
            HttpMethod.Post,
            "/api/v1/uploads/direct/complete",
            new Dictionary<string, object> { ["uploadId"] = uploadId, ["parts"] = completedParts },
            baseKey is not null ? $"{baseKey}:complete" : null,
            _timeout,
            cancellationToken).ConfigureAwait(false);

        var finalKey = TryGetNonEmptyString(completeData, "storageKey")
            ?? TryGetNonEmptyString(completeData, "key")
            ?? storageKey
            ?? string.Empty;
        return new MultipartUploadResult(finalKey, uploadId);
    }

    private async Task<string> PresignMultipartPartAsync(
        string uploadId,
        string? storageKey,
        int partNumber,
        CancellationToken cancellationToken)
    {
        var payload = new Dictionary<string, object?> { ["uploadId"] = uploadId, ["partNumber"] = partNumber };
        if (!string.IsNullOrEmpty(storageKey)) payload["key"] = storageKey;
        var data = await JsonRequestAsync(HttpMethod.Post, "/api/v1/uploads?action=presign", payload, null, _timeout, cancellationToken).ConfigureAwait(false);
        var url = TryGetNonEmptyString(data, "url") ?? TryGetNonEmptyString(data, "uploadUrl");
        if (string.IsNullOrEmpty(url))
        {
            throw new InvalidOperationException($"Missing upload URL for multipart part {partNumber}");
        }
        return url;
    }

    private static string? ExtractTusStorageKey(HttpResponseHeaders headers)
    {
        foreach (var name in new[] { "EasyConvert-Storage-Key", "X-Storage-Key", "Storage-Key" })
        {
            if (headers.TryGetValues(name, out var values))
            {
                var first = values.FirstOrDefault();
                if (!string.IsNullOrEmpty(first))
                {
                    return first;
                }
            }
        }
        return null;
    }

    private static string? TryGetNonEmptyString(JsonElement obj, string name)
    {
        if (obj.TryGetProperty(name, out var prop) && prop.ValueKind == JsonValueKind.String)
        {
            var s = prop.GetString();
            return string.IsNullOrEmpty(s) ? null : s;
        }
        return null;
    }

    private static int RequirePositiveJsonInt(JsonElement obj, string name)
    {
        if (!obj.TryGetProperty(name, out var prop) || prop.ValueKind != JsonValueKind.Number || !prop.TryGetInt32(out var val) || val <= 0)
        {
            throw new InvalidOperationException($"Invalid multipart {name}");
        }
        return val;
    }

    private static int? ParseOptionalTotalParts(JsonElement obj)
    {
        if (!obj.TryGetProperty("totalParts", out var prop) || prop.ValueKind == JsonValueKind.Null)
        {
            return null;
        }
        if (prop.ValueKind != JsonValueKind.Number || !prop.TryGetInt32(out var val) || val < 1 || val > MaxMultipartParts)
        {
            throw new InvalidOperationException("Invalid multipart totalParts");
        }
        return val;
    }

    private static Dictionary<int, PregeneratedPart> CollectPregeneratedParts(List<JsonElement> rawParts, int? declaredTotalParts)
    {
        var outMap = new Dictionary<int, PregeneratedPart>(rawParts.Count);
        foreach (var entry in rawParts)
        {
            if (entry.ValueKind != JsonValueKind.Object)
            {
                throw new InvalidOperationException("Invalid multipart part entry");
            }
            if (!entry.TryGetProperty("partNumber", out var pnProp) ||
                pnProp.ValueKind != JsonValueKind.Number ||
                !pnProp.TryGetInt32(out var partNum) ||
                partNum < 1 ||
                partNum > MaxMultipartParts)
            {
                throw new InvalidOperationException("Invalid multipart partNumber");
            }
            if (declaredTotalParts.HasValue && partNum > declaredTotalParts.Value)
            {
                throw new InvalidOperationException($"Multipart partNumber {partNum} exceeds totalParts {declaredTotalParts.Value}");
            }
            if (outMap.ContainsKey(partNum))
            {
                throw new InvalidOperationException($"Duplicate multipart partNumber: {partNum}");
            }

            string? url = null;
            if (entry.TryGetProperty("uploadUrl", out var u1) && u1.ValueKind != JsonValueKind.Null)
            {
                if (u1.ValueKind != JsonValueKind.String) throw new InvalidOperationException($"Invalid upload URL for multipart part {partNum}");
                url = u1.GetString();
            }
            else if (entry.TryGetProperty("url", out var u2) && u2.ValueKind != JsonValueKind.Null)
            {
                if (u2.ValueKind != JsonValueKind.String) throw new InvalidOperationException($"Invalid upload URL for multipart part {partNum}");
                url = u2.GetString();
            }

            long? expiresAtMs = null;
            if (entry.TryGetProperty("expiresAt", out var expProp) && expProp.ValueKind == JsonValueKind.Number && expProp.TryGetDouble(out var expVal) && double.IsFinite(expVal))
            {
                expiresAtMs = expVal <= 0 ? 0 : (expVal < ExpirySecondsThreshold ? (long)(expVal * 1000.0) : (long)expVal);
            }
            outMap[partNum] = new PregeneratedPart(url, expiresAtMs);
        }

        if (!declaredTotalParts.HasValue)
        {
            for (var p = 1; p <= rawParts.Count; p++)
            {
                if (!outMap.ContainsKey(p))
                {
                    throw new InvalidOperationException($"Multipart parts list is missing contiguous partNumber {p}");
                }
            }
        }
        return outMap;
    }

    private sealed record PregeneratedPart(string? Url, long? ExpiresAtMs)
    {
        public bool IsExpired() =>
            ExpiresAtMs.HasValue && DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() >= ExpiresAtMs.Value - PresignExpiryLeewayMs;
    }
}
