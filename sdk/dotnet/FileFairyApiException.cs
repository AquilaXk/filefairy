using System.Text.Json;

namespace FileFairy.Sdk;

/// <summary>
/// Exception thrown when the FileFairy API responds with an HTTP 4xx or 5xx status.
/// </summary>
public sealed class FileFairyApiException : Exception
{
    public int Status { get; }
    public JsonElement? Problem { get; }

    public FileFairyApiException(int status, JsonElement? problem = null)
        : base(FormatMessage(status, problem))
    {
        Status = status;
        Problem = problem;
    }

    private static string FormatMessage(int status, JsonElement? problem)
    {
        string? detail = null;
        if (problem.HasValue && problem.Value.ValueKind == JsonValueKind.Object)
        {
            if (problem.Value.TryGetProperty("detail", out var detailProp) && detailProp.ValueKind == JsonValueKind.String)
            {
                var candidate = detailProp.GetString();
                if (!string.IsNullOrEmpty(candidate))
                {
                    detail = candidate;
                }
            }
            if (detail is null && problem.Value.TryGetProperty("title", out var titleProp) && titleProp.ValueKind == JsonValueKind.String)
            {
                var candidate = titleProp.GetString();
                if (!string.IsNullOrEmpty(candidate))
                {
                    detail = candidate;
                }
            }
        }
        return $"FileFairy API error ({status}): {detail ?? "request failed"}";
    }
}
