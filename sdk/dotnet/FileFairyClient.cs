using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;

namespace FileFairy.Sdk;

public sealed record UploadParams
{
    public byte[]? File { get; init; }
    public string Filename { get; init; } = "upload.bin";
    public string ContentType { get; init; } = "application/octet-stream";
    public string? SourceUrl { get; init; }
    public string? TargetFormat { get; init; }
    public string? PresetId { get; init; }
    public string? SourceFormat { get; init; }
    public IDictionary<string, object?>? Options { get; init; }
    public string? WebhookUrl { get; init; }
    public string? WebhookSecret { get; init; }
    public string? IdempotencyKey { get; init; }
    public bool RespondAsync { get; init; }
}

public sealed record ConvertRawResult(bool Accepted, byte[]? Bytes, JsonElement? AcceptedPayload);

public sealed record JobRef(string JobId, string StatusUrl, JsonElement Raw);

public sealed record ListJobsParams
{
    public string? Status { get; init; }
    public int? Limit { get; init; }
    public string? Tag { get; init; }
    public string? Cursor { get; init; }
}

/// <summary>
/// Official zero-dependency .NET 8 client for the FileFairy REST API.
/// </summary>
public sealed partial class FileFairyClient : IDisposable
{
    public const string DefaultBaseUrl = "https://convert.aquilaxk.site";
    public static readonly TimeSpan DefaultTimeout = TimeSpan.FromSeconds(30);
    public static readonly TimeSpan DefaultPollInterval = TimeSpan.FromSeconds(1);
    public static readonly TimeSpan DefaultWaitTimeout = TimeSpan.FromMinutes(5);
    public const int DefaultTusChunkSize = 5 * 1024 * 1024;
    public const int MaxMultipartParts = 10_000;
    public const long PresignExpiryLeewayMs = 10_000;
    public const long ExpirySecondsThreshold = 1_000_000_000_000;

    private static readonly HashSet<string> TerminalJobStatuses = new(StringComparer.Ordinal)
    {
        "completed",
        "failed",
        "cancelled",
    };

    private static readonly HashSet<int> RetryableHttpStatuses = new()
    {
        409,
        429,
        502,
        503,
        504,
    };

    private static readonly TimeSpan DefaultRetryBaseDelay = TimeSpan.FromMilliseconds(250);
    private static readonly TimeSpan MaxRetryDelay = TimeSpan.FromSeconds(30);

    private readonly string _baseUrl;
    private readonly string _baseScheme;
    private readonly string _baseOrigin;
    private readonly AuthenticationHeaderValue _authHeader;
    private readonly TimeSpan _timeout;
    private readonly HttpClient _httpClient;
    private readonly bool _ownsHttpClient;
    private readonly int _maxRetries;
    private readonly bool _autoIdempotencyKey;
    private readonly TimeSpan _retryBaseDelay;
    private volatile bool _lastIdempotentReplayed;

    /// <summary>True when the most recent API response carried <c>Idempotent-Replayed: true</c>.</summary>
    public bool LastIdempotentReplayed => _lastIdempotentReplayed;

    public FileFairyClient(
        string apiKey,
        string baseUrl = DefaultBaseUrl,
        TimeSpan? timeout = null,
        HttpClient? httpClient = null,
        int maxRetries = 0,
        bool? autoIdempotencyKey = null,
        TimeSpan? retryBaseDelay = null)
    {
        var trimmedKey = apiKey?.Trim() ?? string.Empty;
        if (string.IsNullOrEmpty(trimmedKey))
        {
            throw new ArgumentException("FileFairyClient needs an API key", nameof(apiKey));
        }

        _baseUrl = (baseUrl ?? DefaultBaseUrl).Trim().TrimEnd('/');
        var parsedBase = new Uri(_baseUrl, UriKind.Absolute);
        var scheme = parsedBase.Scheme.ToLowerInvariant();
        if ((scheme != "http" && scheme != "https") || string.IsNullOrEmpty(parsedBase.Host))
        {
            throw new ArgumentException($"Invalid baseUrl: {baseUrl}", nameof(baseUrl));
        }
        _baseScheme = scheme;
        _baseOrigin = NormalizeOrigin(parsedBase);
        _authHeader = new AuthenticationHeaderValue("Bearer", trimmedKey);
        _timeout = timeout is { TotalMilliseconds: > 0 } ? timeout.Value : DefaultTimeout;
        _maxRetries = Math.Max(0, maxRetries);
        _autoIdempotencyKey = autoIdempotencyKey ?? (_maxRetries > 0);
        _retryBaseDelay = retryBaseDelay is { TotalMilliseconds: >= 0 } ? retryBaseDelay.Value : DefaultRetryBaseDelay;
        if (httpClient is not null)
        {
            _httpClient = httpClient;
            _ownsHttpClient = false;
        }
        else
        {
            _httpClient = new HttpClient(new SocketsHttpHandler { AllowAutoRedirect = false }, disposeHandler: true)
            {
                Timeout = Timeout.InfiniteTimeSpan,
            };
            _ownsHttpClient = true;
        }
    }

    public void Dispose()
    {
        if (_ownsHttpClient)
        {
            _httpClient.Dispose();
        }
    }

    public async Task<JsonElement> ConvertAsync(UploadParams parameters, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(parameters);
        if (parameters.File is null)
        {
            throw new ArgumentException("ConvertAsync requires File bytes", nameof(parameters));
        }

        var resolvedKey = ResolveIdempotencyKey(parameters.IdempotencyKey);
        using var res = await SendWithRetryAsync(
            () =>
            {
                var req = CreateAuthorizedRequest(HttpMethod.Post, "/api/v1/convert");
                req.Content = BuildUploadForm(parameters);
                if (parameters.RespondAsync)
                {
                    req.Headers.TryAddWithoutValidation("Prefer", "respond-async");
                }
                if (!string.IsNullOrEmpty(resolvedKey))
                {
                    req.Headers.TryAddWithoutValidation("Idempotency-Key", resolvedKey);
                }
                return req;
            },
            retryable: !string.IsNullOrEmpty(resolvedKey),
            _timeout,
            cancellationToken).ConfigureAwait(false);
        var raw = await res.Content.ReadAsByteArrayAsync(cancellationToken).ConfigureAwait(false);
        if ((int)res.StatusCode >= 400)
        {
            throw CreateApiException(res.StatusCode, raw);
        }
        var element = ParseJsonObject(raw);
        if (res.StatusCode == HttpStatusCode.Accepted)
        {
            return WithAcceptedStatus(element);
        }
        return element;
    }

    public async Task<ConvertRawResult> ConvertRawAsync(UploadParams parameters, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(parameters);
        if (parameters.File is null)
        {
            throw new ArgumentException("ConvertRawAsync requires File bytes", nameof(parameters));
        }

        var resolvedKey = ResolveIdempotencyKey(parameters.IdempotencyKey);
        using var res = await SendWithRetryAsync(
            () =>
            {
                var req = CreateAuthorizedRequest(HttpMethod.Post, "/api/v1/convert?raw=true");
                req.Content = BuildUploadForm(parameters);
                if (parameters.RespondAsync)
                {
                    req.Headers.TryAddWithoutValidation("Prefer", "respond-async");
                }
                if (!string.IsNullOrEmpty(resolvedKey))
                {
                    req.Headers.TryAddWithoutValidation("Idempotency-Key", resolvedKey);
                }
                return req;
            },
            retryable: !string.IsNullOrEmpty(resolvedKey),
            _timeout,
            cancellationToken).ConfigureAwait(false);
        var raw = await res.Content.ReadAsByteArrayAsync(cancellationToken).ConfigureAwait(false);
        if ((int)res.StatusCode >= 400)
        {
            throw CreateApiException(res.StatusCode, raw);
        }
        if (res.StatusCode == HttpStatusCode.Accepted)
        {
            return new ConvertRawResult(true, null, WithAcceptedStatus(ParseJsonObject(raw)));
        }
        return new ConvertRawResult(false, raw, null);
    }

    public async Task<JobRef> CreateJobAsync(UploadParams parameters, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(parameters);
        var resolvedKey = ResolveIdempotencyKey(parameters.IdempotencyKey);
        if (parameters.File is null && !string.IsNullOrEmpty(parameters.SourceUrl))
        {
            var payload = new Dictionary<string, object?> { ["sourceUrl"] = parameters.SourceUrl };
            if (parameters.TargetFormat is not null) payload["targetFormat"] = parameters.TargetFormat;
            if (parameters.PresetId is not null) payload["presetId"] = parameters.PresetId;
            if (parameters.SourceFormat is not null) payload["sourceFormat"] = parameters.SourceFormat;
            if (parameters.Options is not null) payload["options"] = parameters.Options;
            if (parameters.WebhookUrl is not null) payload["webhookUrl"] = parameters.WebhookUrl;
            if (parameters.WebhookSecret is not null) payload["webhookSecret"] = parameters.WebhookSecret;
            var json = await JsonRequestAsync(HttpMethod.Post, "/api/v1/jobs", payload, resolvedKey, _timeout, cancellationToken).ConfigureAwait(false);
            return ToJobRef(json);
        }
        if (parameters.File is null)
        {
            throw new ArgumentException("CreateJobAsync requires either File or SourceUrl", nameof(parameters));
        }

        using var res = await SendWithRetryAsync(
            () =>
            {
                var req = CreateAuthorizedRequest(HttpMethod.Post, "/api/v1/jobs");
                req.Content = BuildUploadForm(parameters);
                if (!string.IsNullOrEmpty(resolvedKey))
                {
                    req.Headers.TryAddWithoutValidation("Idempotency-Key", resolvedKey);
                }
                return req;
            },
            retryable: !string.IsNullOrEmpty(resolvedKey),
            _timeout,
            cancellationToken).ConfigureAwait(false);
        var raw = await res.Content.ReadAsByteArrayAsync(cancellationToken).ConfigureAwait(false);
        if ((int)res.StatusCode >= 400)
        {
            throw CreateApiException(res.StatusCode, raw);
        }
        return ToJobRef(ParseJsonObject(raw));
    }

    public async Task<JobRef> CreateGraphJobAsync(
        object? graph = null,
        object? tasks = null,
        string? tag = null,
        string? webhookUrl = null,
        string? webhookSecret = null,
        string? idempotencyKey = null,
        CancellationToken cancellationToken = default)
    {
        if (graph is null && tasks is null)
        {
            throw new ArgumentException("CreateGraphJobAsync requires either graph or tasks");
        }
        var payload = new Dictionary<string, object?>();
        if (graph is not null) payload["graph"] = graph is string graphJson ? ParseJsonObject(Encoding.UTF8.GetBytes(graphJson)) : graph;
        if (tasks is not null) payload["tasks"] = tasks is string tasksJson ? ParseJsonObject(Encoding.UTF8.GetBytes(tasksJson)) : tasks;
        if (tag is not null) payload["tag"] = tag;
        if (webhookUrl is not null) payload["webhookUrl"] = webhookUrl;
        if (webhookSecret is not null) payload["webhookSecret"] = webhookSecret;
        var json = await JsonRequestAsync(HttpMethod.Post, "/api/v1/jobs", payload, ResolveIdempotencyKey(idempotencyKey), _timeout, cancellationToken).ConfigureAwait(false);
        return ToJobRef(json);
    }

    public Task<JobRef> CreateNamedTasksJobAsync(
        object tasks,
        string? tag = null,
        string? webhookUrl = null,
        string? webhookSecret = null,
        string? idempotencyKey = null,
        CancellationToken cancellationToken = default)
    {
        return CreateGraphJobAsync(null, tasks, tag, webhookUrl, webhookSecret, idempotencyKey, cancellationToken);
    }

    public Task<JsonElement> GetJobAsync(string jobId, CancellationToken cancellationToken = default) =>
        JsonRequestAsync(HttpMethod.Get, $"/api/v1/jobs/{Uri.EscapeDataString(jobId)}", null, null, _timeout, cancellationToken);

    public Task<JsonElement> ListJobsAsync(ListJobsParams? parameters = null, CancellationToken cancellationToken = default)
    {
        var path = "/api/v1/jobs";
        if (parameters is not null)
        {
            var query = new List<string>();
            if (!string.IsNullOrEmpty(parameters.Status)) query.Add($"status={Uri.EscapeDataString(parameters.Status)}");
            if (parameters.Limit.HasValue) query.Add($"limit={parameters.Limit.Value}");
            if (!string.IsNullOrEmpty(parameters.Tag)) query.Add($"tag={Uri.EscapeDataString(parameters.Tag)}");
            if (!string.IsNullOrEmpty(parameters.Cursor)) query.Add($"cursor={Uri.EscapeDataString(parameters.Cursor)}");
            if (query.Count > 0) path += "?" + string.Join('&', query);
        }
        return JsonRequestAsync(HttpMethod.Get, path, null, null, _timeout, cancellationToken);
    }

    public Task<JsonElement> CancelJobAsync(string jobId, CancellationToken cancellationToken = default) =>
        JsonRequestAsync(HttpMethod.Delete, $"/api/v1/jobs/{Uri.EscapeDataString(jobId)}", null, null, _timeout, cancellationToken);

    public Task<JsonElement> WaitForJobServerAsync(
        string jobId,
        int? timeoutSeconds = null,
        CancellationToken cancellationToken = default)
    {
        var path = $"/api/v1/jobs/{Uri.EscapeDataString(jobId)}/wait";
        if (timeoutSeconds.HasValue)
        {
            path += $"?timeout={timeoutSeconds.Value}";
        }
        var waitDuration = TimeSpan.FromSeconds((timeoutSeconds ?? 30) + 10);
        var reqTimeout = waitDuration > _timeout ? waitDuration : _timeout;
        return JsonRequestAsync(HttpMethod.Get, path, null, null, reqTimeout, cancellationToken);
    }

    public async Task<JsonElement> WaitForJobAsync(
        string jobId,
        TimeSpan? interval = null,
        TimeSpan? timeout = null,
        CancellationToken cancellationToken = default)
    {
        var pollInterval = interval ?? DefaultPollInterval;
        var waitTimeout = timeout ?? DefaultWaitTimeout;
        var deadline = DateTimeOffset.UtcNow + waitTimeout;
        while (true)
        {
            var job = await GetJobAsync(jobId, cancellationToken).ConfigureAwait(false);
            var status = job.TryGetProperty("status", out var statusProp) && statusProp.ValueKind == JsonValueKind.String
                ? statusProp.GetString()
                : null;
            if (status is not null && TerminalJobStatuses.Contains(status))
            {
                return job;
            }
            if (DateTimeOffset.UtcNow + pollInterval > deadline)
            {
                throw new TimeoutException($"Job {jobId} did not finish within {waitTimeout.TotalMilliseconds:F0} ms (status {status ?? "unknown"})");
            }
            await Task.Delay(pollInterval, cancellationToken).ConfigureAwait(false);
        }
    }

    /// <summary>
    /// Downloads result bytes, sending Authorization only when downloadUrl shares the base URL origin.
    /// </summary>
    public async Task<byte[]> DownloadAsync(string downloadUrl, CancellationToken cancellationToken = default)
    {
        var target = ResolveUri(downloadUrl);
        using var req = new HttpRequestMessage(HttpMethod.Get, target);
        if (NormalizeOrigin(target) == _baseOrigin)
        {
            req.Headers.Authorization = _authHeader;
        }
        using var res = await SendWithTimeoutAsync(req, _timeout, cancellationToken).ConfigureAwait(false);
        var bytes = await res.Content.ReadAsByteArrayAsync(cancellationToken).ConfigureAwait(false);
        if ((int)res.StatusCode >= 400)
        {
            throw CreateApiException(res.StatusCode, bytes);
        }
        return bytes;
    }

    /// <summary>
    /// Streams result bytes without full buffering; strips Authorization on cross-origin URLs.
    /// </summary>
    public async Task<Stream> DownloadStreamAsync(string downloadUrl, CancellationToken cancellationToken = default)
    {
        var target = ResolveUri(downloadUrl);
        using var req = new HttpRequestMessage(HttpMethod.Get, target);
        if (NormalizeOrigin(target) == _baseOrigin)
        {
            req.Headers.Authorization = _authHeader;
        }
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        cts.CancelAfter(_timeout);
        var res = await _httpClient.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, cts.Token).ConfigureAwait(false);
        if ((int)res.StatusCode >= 400)
        {
            try
            {
                var errBytes = await res.Content.ReadAsByteArrayAsync(cts.Token).ConfigureAwait(false);
                throw CreateApiException(res.StatusCode, errBytes);
            }
            finally
            {
                res.Dispose();
            }
        }
        try
        {
            var inner = await res.Content.ReadAsStreamAsync(cancellationToken).ConfigureAwait(false);
            return new ResponseOwnedStream(res, inner);
        }
        catch
        {
            res.Dispose();
            throw;
        }
    }

    public Task<JsonElement> RotateWebhookSecretAsync(
        object payload,
        CancellationToken cancellationToken = default,
        string? idempotencyKey = null) =>
        JsonRequestAsync(HttpMethod.Post, "/api/v1/webhooks/secrets/rotate", payload, ResolveIdempotencyKey(idempotencyKey), _timeout, cancellationToken);

    public async Task<JsonElement> InspectArchiveAsync(
        byte[]? file = null,
        string? storageKey = null,
        string filename = "archive.zip",
        string? password = null,
        CancellationToken cancellationToken = default)
    {
        if (file is not null)
        {
            using var form = new MultipartFormDataContent();
            var fileContent = new ByteArrayContent(file);
            fileContent.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
            form.Add(fileContent, "file", SanitizeFilename(filename));
            if (!string.IsNullOrEmpty(password))
            {
                form.Add(new StringContent(password, Encoding.UTF8), "password");
            }
            using var req = CreateAuthorizedRequest(HttpMethod.Post, "/api/v1/archives/inspect");
            req.Content = form;
            using var res = await SendWithTimeoutAsync(req, _timeout, cancellationToken).ConfigureAwait(false);
            var raw = await res.Content.ReadAsByteArrayAsync(cancellationToken).ConfigureAwait(false);
            if ((int)res.StatusCode >= 400)
            {
                throw CreateApiException(res.StatusCode, raw);
            }
            return ParseJsonObject(raw);
        }
        if (!string.IsNullOrEmpty(storageKey))
        {
            var payload = new Dictionary<string, object?> { ["storageKey"] = storageKey, ["filename"] = filename };
            if (password is not null) payload["password"] = password;
            return await JsonRequestAsync(HttpMethod.Post, "/api/v1/archives/inspect", payload, null, _timeout, cancellationToken).ConfigureAwait(false);
        }
        throw new ArgumentException("InspectArchiveAsync requires either file or storageKey");
    }

    public Task<JsonElement> CreateCredentialAsync(
        string providerType,
        IDictionary<string, object?> credentials,
        string? name = null,
        int? ttlSeconds = null,
        CancellationToken cancellationToken = default,
        string? idempotencyKey = null)
    {
        var payload = new Dictionary<string, object?> { ["providerType"] = providerType, ["credentials"] = credentials };
        if (name is not null) payload["name"] = name;
        if (ttlSeconds.HasValue) payload["ttlSeconds"] = ttlSeconds.Value;
        return JsonRequestAsync(HttpMethod.Post, "/api/v1/storage/credentials", payload, ResolveIdempotencyKey(idempotencyKey), _timeout, cancellationToken);
    }

    public Task<JsonElement> ListCredentialsAsync(CancellationToken cancellationToken = default) =>
        JsonRequestAsync(HttpMethod.Get, "/api/v1/storage/credentials", null, null, _timeout, cancellationToken);

    public Task DeleteCredentialAsync(string id, CancellationToken cancellationToken = default) =>
        DeleteRequestAsync($"/api/v1/storage/credentials/{Uri.EscapeDataString(id)}", cancellationToken);

    public Task<JsonElement> CreatePresetAsync(object payload, CancellationToken cancellationToken = default, string? idempotencyKey = null) =>
        JsonRequestAsync(HttpMethod.Post, "/api/v1/presets", payload, ResolveIdempotencyKey(idempotencyKey), _timeout, cancellationToken);

    public Task<JsonElement> ListPresetsAsync(CancellationToken cancellationToken = default) =>
        JsonRequestAsync(HttpMethod.Get, "/api/v1/presets", null, null, _timeout, cancellationToken);

    public Task<JsonElement> GetPresetAsync(string id, CancellationToken cancellationToken = default) =>
        JsonRequestAsync(HttpMethod.Get, $"/api/v1/presets/{Uri.EscapeDataString(id)}", null, null, _timeout, cancellationToken);

    public Task<JsonElement> UpdatePresetAsync(string id, object payload, CancellationToken cancellationToken = default) =>
        JsonRequestAsync(HttpMethod.Patch, $"/api/v1/presets/{Uri.EscapeDataString(id)}", payload, null, _timeout, cancellationToken);

    public Task DeletePresetAsync(string id, CancellationToken cancellationToken = default) =>
        DeleteRequestAsync($"/api/v1/presets/{Uri.EscapeDataString(id)}", cancellationToken);

    public Task<JsonElement> CreateWatchedSourceAsync(object payload, CancellationToken cancellationToken = default, string? idempotencyKey = null) =>
        JsonRequestAsync(HttpMethod.Post, "/api/v1/watched-sources", payload, ResolveIdempotencyKey(idempotencyKey), _timeout, cancellationToken);

    public Task<JsonElement> ListWatchedSourcesAsync(CancellationToken cancellationToken = default) =>
        JsonRequestAsync(HttpMethod.Get, "/api/v1/watched-sources", null, null, _timeout, cancellationToken);

    public Task<JsonElement> GetWatchedSourceAsync(string id, CancellationToken cancellationToken = default) =>
        JsonRequestAsync(HttpMethod.Get, $"/api/v1/watched-sources/{Uri.EscapeDataString(id)}", null, null, _timeout, cancellationToken);

    public Task<JsonElement> UpdateWatchedSourceAsync(string id, object payload, CancellationToken cancellationToken = default) =>
        JsonRequestAsync(HttpMethod.Patch, $"/api/v1/watched-sources/{Uri.EscapeDataString(id)}", payload, null, _timeout, cancellationToken);

    public Task DeleteWatchedSourceAsync(string id, CancellationToken cancellationToken = default) =>
        DeleteRequestAsync($"/api/v1/watched-sources/{Uri.EscapeDataString(id)}", cancellationToken);

    public Task<JsonElement> PollWatchedSourceAsync(string id, CancellationToken cancellationToken = default) =>
        JsonRequestAsync(HttpMethod.Post, $"/api/v1/watched-sources/{Uri.EscapeDataString(id)}/poll", null, null, _timeout, cancellationToken);

    public Task<JsonElement> ListSignedUrlsAsync(CancellationToken cancellationToken = default) =>
        JsonRequestAsync(HttpMethod.Get, "/api/v1/signed-urls", null, null, _timeout, cancellationToken);

    public Task<JsonElement> CreateSignedUrlAsync(object payload, CancellationToken cancellationToken = default, string? idempotencyKey = null) =>
        JsonRequestAsync(HttpMethod.Post, "/api/v1/signed-urls", payload, ResolveIdempotencyKey(idempotencyKey), _timeout, cancellationToken);

    public Task DeleteSignedUrlAsync(string id, CancellationToken cancellationToken = default) =>
        DeleteRequestAsync($"/api/v1/signed-urls/{Uri.EscapeDataString(id)}", cancellationToken);

    public Task<JsonElement> ListSandboxHashesAsync(CancellationToken cancellationToken = default) =>
        JsonRequestAsync(HttpMethod.Get, "/api/v1/sandbox/hashes", null, null, _timeout, cancellationToken);

    public Task<JsonElement> RegisterSandboxHashAsync(string hash, string? label = null, CancellationToken cancellationToken = default, string? idempotencyKey = null)
    {
        var payload = new Dictionary<string, object?> { ["hash"] = hash };
        if (label is not null) payload["label"] = label;
        return JsonRequestAsync(HttpMethod.Post, "/api/v1/sandbox/hashes", payload, ResolveIdempotencyKey(idempotencyKey), _timeout, cancellationToken);
    }

    public Task DeleteSandboxHashAsync(string hash, CancellationToken cancellationToken = default) =>
        DeleteRequestAsync($"/api/v1/sandbox/hashes/{Uri.EscapeDataString(hash)}", cancellationToken);

    public Task<JsonElement> ListOcrLanguagesAsync(CancellationToken cancellationToken = default) =>
        JsonRequestAsync(HttpMethod.Get, "/api/v1/ocr/languages", null, null, _timeout, cancellationToken);

    public Task<JsonElement> ListFormatsAsync(
        string? source = null,
        string? target = null,
        string? category = null,
        string? engine = null,
        CancellationToken cancellationToken = default)
    {
        var path = "/api/formats";
        var query = new List<string>();
        if (!string.IsNullOrEmpty(category)) query.Add($"category={Uri.EscapeDataString(category)}");
        if (!string.IsNullOrEmpty(source)) query.Add($"source={Uri.EscapeDataString(source)}");
        if (!string.IsNullOrEmpty(target)) query.Add($"target={Uri.EscapeDataString(target)}");
        if (!string.IsNullOrEmpty(engine)) query.Add($"engine={Uri.EscapeDataString(engine)}");
        if (query.Count > 0) path += "?" + string.Join('&', query);
        return JsonRequestAsync(HttpMethod.Get, path, null, null, _timeout, cancellationToken);
    }

    /// <summary>Returns the account's credits, window limits, and recent charges (<c>GET /api/keys/usage</c>).</summary>
    public Task<JsonElement> GetUsageAsync(CancellationToken cancellationToken = default) =>
        JsonRequestAsync(HttpMethod.Get, "/api/keys/usage", null, null, _timeout, cancellationToken);

    /// <summary>Lists failed webhook deliveries from the account's dead-letter queue (<c>GET /api/webhooks/dlq</c>).</summary>
    public Task<JsonElement> ListDlqEntriesAsync(
        int? limit = null,
        int? offset = null,
        CancellationToken cancellationToken = default)
    {
        if (limit is < 1)
        {
            throw new ArgumentOutOfRangeException(nameof(limit), limit, "Invalid DLQ limit");
        }
        if (offset is < 0)
        {
            throw new ArgumentOutOfRangeException(nameof(offset), offset, "Invalid DLQ offset");
        }
        var path = "/api/webhooks/dlq";
        var query = new List<string>();
        if (limit.HasValue) query.Add($"limit={limit.Value}");
        if (offset.HasValue) query.Add($"offset={offset.Value}");
        if (query.Count > 0) path += "?" + string.Join('&', query);
        return JsonRequestAsync(HttpMethod.Get, path, null, null, _timeout, cancellationToken);
    }

    /// <summary>Returns one dead-lettered webhook entry and its delivery attempts (<c>GET /api/webhooks/dlq/{id}</c>).</summary>
    public Task<JsonElement> GetDlqEntryAsync(string id, CancellationToken cancellationToken = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(id);
        return JsonRequestAsync(HttpMethod.Get, $"/api/webhooks/dlq/{Uri.EscapeDataString(id)}", null, null, _timeout, cancellationToken);
    }

    /// <summary>Replays one dead-lettered webhook with a fresh signature (<c>POST /api/webhooks/dlq/{id}/replay</c>).</summary>
    public Task<JsonElement> ReplayDlqEntryAsync(string id, CancellationToken cancellationToken = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(id);
        return JsonRequestAsync(HttpMethod.Post, $"/api/webhooks/dlq/{Uri.EscapeDataString(id)}/replay", null, null, _timeout, cancellationToken);
    }

    /// <summary>Deletes one dead-lettered webhook entry (<c>DELETE /api/webhooks/dlq/{id}</c>).</summary>
    public Task DeleteDlqEntryAsync(string id, CancellationToken cancellationToken = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(id);
        return DeleteRequestAsync($"/api/webhooks/dlq/{Uri.EscapeDataString(id)}", cancellationToken);
    }

    /// <summary>Purges every dead-lettered webhook entry of the account (<c>DELETE /api/webhooks/dlq</c>).</summary>
    public Task<JsonElement> ClearDlqAsync(CancellationToken cancellationToken = default) =>
        JsonRequestAsync(HttpMethod.Delete, "/api/webhooks/dlq", null, null, _timeout, cancellationToken);

    public async Task<long> GetTusUploadOffsetAsync(string uploadId, CancellationToken cancellationToken = default)
    {
        using var res = await SendWithRetryAsync(
            () =>
            {
                var req = CreateAuthorizedRequest(HttpMethod.Head, $"/api/v1/uploads/{Uri.EscapeDataString(uploadId)}");
                req.Headers.TryAddWithoutValidation("Tus-Resumable", "1.0.0");
                return req;
            },
            retryable: true,
            _timeout,
            cancellationToken).ConfigureAwait(false);
        if ((int)res.StatusCode >= 400)
        {
            var errRaw = await res.Content.ReadAsByteArrayAsync(cancellationToken).ConfigureAwait(false);
            throw CreateApiException(res.StatusCode, errRaw);
        }
        var rawOffset = res.Headers.TryGetValues("Upload-Offset", out var offVals)
            ? (offVals.FirstOrDefault()?.Trim() ?? string.Empty)
            : string.Empty;
        if (!long.TryParse(rawOffset, System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out var offset))
        {
            throw new InvalidOperationException($"Invalid Upload-Offset header: {rawOffset}");
        }
        return offset;
    }

    public async Task TerminateTusUploadAsync(string uploadId, CancellationToken cancellationToken = default)
    {
        using var req = CreateAuthorizedRequest(HttpMethod.Delete, $"/api/v1/uploads/{Uri.EscapeDataString(uploadId)}");
        req.Headers.TryAddWithoutValidation("Tus-Resumable", "1.0.0");
        using var res = await SendWithTimeoutAsync(req, _timeout, cancellationToken).ConfigureAwait(false);
        if ((int)res.StatusCode >= 400)
        {
            var errRaw = await res.Content.ReadAsByteArrayAsync(cancellationToken).ConfigureAwait(false);
            throw CreateApiException(res.StatusCode, errRaw);
        }
    }

    public Task AbortMultipartUploadAsync(string uploadId, CancellationToken cancellationToken = default) =>
        DeleteRequestAsync($"/api/v1/uploads/direct/{Uri.EscapeDataString(uploadId)}", cancellationToken);

    public static SignUrlResult SignUrl(SignUrlParams parameters) => FileFairyCrypto.SignUrl(parameters);

    public static bool VerifyWebhookSignature(
        string payload,
        string signature,
        long timestamp,
        string secret,
        long toleranceSeconds = 300,
        string? deliveryId = null) =>
        FileFairyCrypto.VerifyWebhookSignature(payload, signature, timestamp, secret, toleranceSeconds, deliveryId);

    private MultipartFormDataContent BuildUploadForm(UploadParams parameters)
    {
        var form = new MultipartFormDataContent();
        var fileContent = new ByteArrayContent(parameters.File!);
        fileContent.Headers.ContentType = MediaTypeHeaderValue.Parse(
            string.IsNullOrEmpty(parameters.ContentType) ? "application/octet-stream" : parameters.ContentType);
        form.Add(fileContent, "file", SanitizeFilename(parameters.Filename));
        if (parameters.TargetFormat is not null) form.Add(new StringContent(parameters.TargetFormat, Encoding.UTF8), "targetFormat");
        if (parameters.PresetId is not null) form.Add(new StringContent(parameters.PresetId, Encoding.UTF8), "presetId");
        if (parameters.SourceFormat is not null) form.Add(new StringContent(parameters.SourceFormat, Encoding.UTF8), "sourceFormat");
        if (parameters.Options is not null) form.Add(new StringContent(JsonSerializer.Serialize(parameters.Options), Encoding.UTF8), "options");
        if (parameters.WebhookUrl is not null) form.Add(new StringContent(parameters.WebhookUrl, Encoding.UTF8), "webhookUrl");
        if (parameters.WebhookSecret is not null) form.Add(new StringContent(parameters.WebhookSecret, Encoding.UTF8), "webhookSecret");
        return form;
    }

    private string? ResolveIdempotencyKey(string? explicitKey)
    {
        if (!string.IsNullOrWhiteSpace(explicitKey))
        {
            return explicitKey.Trim();
        }
        return _autoIdempotencyKey ? Guid.NewGuid().ToString("D") : null;
    }

    private TimeSpan ParseRetryDelay(HttpResponseHeaders? headers, int attempt)
    {
        if (headers?.RetryAfter is not null)
        {
            if (headers.RetryAfter.Delta.HasValue)
            {
                var delta = headers.RetryAfter.Delta.Value;
                if (delta < TimeSpan.Zero) return TimeSpan.Zero;
                return delta > MaxRetryDelay ? MaxRetryDelay : delta;
            }
            if (headers.RetryAfter.Date.HasValue)
            {
                var delta = headers.RetryAfter.Date.Value - DateTimeOffset.UtcNow;
                if (delta < TimeSpan.Zero) return TimeSpan.Zero;
                return delta > MaxRetryDelay ? MaxRetryDelay : delta;
            }
        }
        var shift = Math.Min(attempt, 10);
        var delayMs = _retryBaseDelay.TotalMilliseconds * (1 << shift);
        return TimeSpan.FromMilliseconds(Math.Min(MaxRetryDelay.TotalMilliseconds, Math.Max(0, delayMs)));
    }

    private void RecordReplayHeader(HttpResponseMessage response)
    {
        var replayed = false;
        if (response.Headers.TryGetValues("Idempotent-Replayed", out var values))
        {
            foreach (var v in values)
            {
                if (string.Equals(v.Trim(), "true", StringComparison.OrdinalIgnoreCase))
                {
                    replayed = true;
                    break;
                }
            }
        }
        _lastIdempotentReplayed = replayed;
    }

    private async Task<HttpResponseMessage> SendWithRetryAsync(
        Func<HttpRequestMessage> requestFactory,
        bool retryable,
        TimeSpan timeout,
        CancellationToken cancellationToken)
    {
        var attempts = (retryable && _maxRetries > 0) ? _maxRetries + 1 : 1;
        for (var attempt = 0; attempt < attempts; attempt++)
        {
            using var req = requestFactory();
            try
            {
                var res = await SendWithTimeoutAsync(req, timeout, cancellationToken).ConfigureAwait(false);
                RecordReplayHeader(res);
                if (!retryable || (int)res.StatusCode < 400 || !RetryableHttpStatuses.Contains((int)res.StatusCode) || attempt + 1 >= attempts)
                {
                    return res;
                }
                var delay = ParseRetryDelay(res.Headers, attempt);
                res.Dispose();
                if (delay > TimeSpan.Zero)
                {
                    await Task.Delay(delay, cancellationToken).ConfigureAwait(false);
                }
            }
            catch (Exception ex) when (
                (ex is HttpRequestException || ex is TaskCanceledException)
                && retryable
                && attempt + 1 < attempts
                && !cancellationToken.IsCancellationRequested)
            {
                var delay = ParseRetryDelay(null, attempt);
                if (delay > TimeSpan.Zero)
                {
                    await Task.Delay(delay, cancellationToken).ConfigureAwait(false);
                }
            }
        }
        throw new InvalidOperationException("Unreachable retry loop exit");
    }

    private async Task<JsonElement> JsonRequestAsync(
        HttpMethod method,
        string path,
        object? body,
        string? idempotencyKey,
        TimeSpan requestTimeout,
        CancellationToken cancellationToken)
    {
        var serializedBody = body is not null ? JsonSerializer.Serialize(body) : null;
        var retryable = method == HttpMethod.Get || !string.IsNullOrEmpty(idempotencyKey);
        using var res = await SendWithRetryAsync(
            () =>
            {
                var req = CreateAuthorizedRequest(method, path);
                if (!string.IsNullOrEmpty(idempotencyKey))
                {
                    req.Headers.TryAddWithoutValidation("Idempotency-Key", idempotencyKey);
                }
                if (serializedBody is not null)
                {
                    req.Content = new StringContent(serializedBody, Encoding.UTF8, "application/json");
                }
                return req;
            },
            retryable,
            requestTimeout,
            cancellationToken).ConfigureAwait(false);
        var raw = await res.Content.ReadAsByteArrayAsync(cancellationToken).ConfigureAwait(false);
        if ((int)res.StatusCode >= 400)
        {
            throw CreateApiException(res.StatusCode, raw);
        }
        return ParseJsonObject(raw);
    }

    private async Task DeleteRequestAsync(string path, CancellationToken cancellationToken)
    {
        using var req = CreateAuthorizedRequest(HttpMethod.Delete, path);
        using var res = await SendWithTimeoutAsync(req, _timeout, cancellationToken).ConfigureAwait(false);
        if ((int)res.StatusCode >= 400)
        {
            var raw = await res.Content.ReadAsByteArrayAsync(cancellationToken).ConfigureAwait(false);
            throw CreateApiException(res.StatusCode, raw);
        }
    }

    private HttpRequestMessage CreateAuthorizedRequest(HttpMethod method, string path)
    {
        var req = new HttpRequestMessage(method, ResolveUri(path));
        req.Headers.Authorization = _authHeader;
        return req;
    }

    private async Task<HttpResponseMessage> SendWithTimeoutAsync(
        HttpRequestMessage request,
        TimeSpan timeout,
        CancellationToken cancellationToken)
    {
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        cts.CancelAfter(timeout);
        return await _httpClient.SendAsync(request, cts.Token).ConfigureAwait(false);
    }

    private Uri ResolveUri(string pathOrUrl)
    {
        var trimmed = pathOrUrl.Trim();
        if (trimmed.StartsWith("http://", StringComparison.OrdinalIgnoreCase) ||
            trimmed.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
        {
            return new Uri(trimmed, UriKind.Absolute);
        }
        if (trimmed.StartsWith("//", StringComparison.Ordinal))
        {
            return new Uri($"{_baseScheme}:{trimmed}", UriKind.Absolute);
        }
        var prefix = trimmed.StartsWith('/') ? string.Empty : "/";
        return new Uri(_baseUrl + prefix + trimmed, UriKind.Absolute);
    }

    private static string NormalizeOrigin(Uri uri)
    {
        var scheme = uri.Scheme.ToLowerInvariant();
        var host = uri.Host.ToLowerInvariant();
        var port = uri.IsDefaultPort ? (scheme == "https" ? 443 : scheme == "http" ? 80 : uri.Port) : uri.Port;
        return $"{scheme}://{host}:{port}";
    }

    private static string SanitizeFilename(string filename)
    {
        var clean = string.IsNullOrEmpty(filename) ? "upload.bin" : filename;
        return clean.Replace("\r", string.Empty, StringComparison.Ordinal)
            .Replace("\n", string.Empty, StringComparison.Ordinal)
            .Replace("\"", string.Empty, StringComparison.Ordinal);
    }

    private static JsonElement ParseJsonObject(byte[] raw)
    {
        if (raw.Length == 0)
        {
            using var emptyDoc = JsonDocument.Parse("{}");
            return emptyDoc.RootElement.Clone();
        }
        using var doc = JsonDocument.Parse(raw);
        if (doc.RootElement.ValueKind != JsonValueKind.Object)
        {
            throw new InvalidOperationException("Expected JSON object response");
        }
        return doc.RootElement.Clone();
    }

    private static JsonElement WithAcceptedStatus(JsonElement accepted)
    {
        var dict = new Dictionary<string, JsonElement>();
        foreach (var prop in accepted.EnumerateObject())
        {
            dict[prop.Name] = prop.Value.Clone();
        }
        using var statusDoc = JsonDocument.Parse("\"accepted\"");
        dict["status"] = statusDoc.RootElement.Clone();
        var bytes = JsonSerializer.SerializeToUtf8Bytes(dict);
        return ParseJsonObject(bytes);
    }

    private static FileFairyApiException CreateApiException(HttpStatusCode statusCode, byte[] raw)
    {
        JsonElement? problem = null;
        if (raw.Length > 0)
        {
            try
            {
                using var doc = JsonDocument.Parse(raw);
                if (doc.RootElement.ValueKind == JsonValueKind.Object)
                {
                    problem = doc.RootElement.Clone();
                }
            }
            catch (JsonException)
            {
                problem = null;
            }
        }
        return new FileFairyApiException((int)statusCode, problem);
    }

    private static JobRef ToJobRef(JsonElement data)
    {
        var jobId = data.TryGetProperty("jobId", out var j) && j.ValueKind == JsonValueKind.String ? j.GetString() ?? string.Empty : string.Empty;
        var statusUrl = data.TryGetProperty("statusUrl", out var s) && s.ValueKind == JsonValueKind.String ? s.GetString() ?? string.Empty : string.Empty;
        return new JobRef(jobId, statusUrl, data);
    }

    private sealed class ResponseOwnedStream : Stream
    {
        private readonly HttpResponseMessage _response;
        private readonly Stream _inner;

        public ResponseOwnedStream(HttpResponseMessage response, Stream inner)
        {
            _response = response;
            _inner = inner;
        }

        public override bool CanRead => _inner.CanRead;
        public override bool CanSeek => _inner.CanSeek;
        public override bool CanWrite => _inner.CanWrite;
        public override long Length => _inner.Length;
        public override long Position { get => _inner.Position; set => _inner.Position = value; }
        public override void Flush() => _inner.Flush();
        public override int Read(byte[] buffer, int offset, int count) => _inner.Read(buffer, offset, count);
        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) => _inner.ReadAsync(buffer, offset, count, cancellationToken);
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default) => _inner.ReadAsync(buffer, cancellationToken);
        public override Task CopyToAsync(Stream destination, int bufferSize, CancellationToken cancellationToken) => _inner.CopyToAsync(destination, bufferSize, cancellationToken);
        public override long Seek(long offset, SeekOrigin origin) => _inner.Seek(offset, origin);
        public override void SetLength(long value) => _inner.SetLength(value);
        public override void Write(byte[] buffer, int offset, int count) => _inner.Write(buffer, offset, count);

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                _inner.Dispose();
                _response.Dispose();
            }
            base.Dispose(disposing);
        }

        public override async ValueTask DisposeAsync()
        {
            await _inner.DisposeAsync().ConfigureAwait(false);
            _response.Dispose();
            await base.DisposeAsync().ConfigureAwait(false);
        }
    }
}
