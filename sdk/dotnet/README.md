# FileFairy .NET SDK

.NET 8.0 or newer. Uses only the .NET base class library (`System.Net.Http`, `System.Text.Json`, `System.Security.Cryptography`) with zero external NuGet dependencies.

## Install

```bash
dotnet add package FileFairy.Sdk
```

## Quickstart

```csharp
using System.Text;
using FileFairy.Sdk;

using var client = new FileFairyClient("ec_live_...");
var csv = Encoding.UTF8.GetBytes("name,age\nAda,36\n");
var job = await client.CreateJobAsync(new UploadParams
{
    File = csv,
    Filename = "people.csv",
    TargetFormat = "json",
});
var done = await client.WaitForJobAsync(job.JobId);
var downloadUrl = done.GetProperty("result").GetProperty("downloadUrl").GetString()!;
byte[] output = await client.DownloadAsync(downloadUrl);
```

## Capabilities

- Synchronous and asynchronous file conversion (`ConvertAsync`, `ConvertRawAsync`, `CreateJobAsync`, `CreateGraphJobAsync`, `CreateNamedTasksJobAsync`)
- Job lifecycle management (`GetJobAsync`, `ListJobsAsync`, `CancelJobAsync`, `WaitForJobAsync`, `WaitForJobServerAsync`)
- Origin-isolated result downloads (`DownloadAsync`, `DownloadStreamAsync`)
- Resumable TUS 1.0 uploads (`UploadTusAsync`) and bounded direct multipart uploads (`UploadMultipartAsync`)
- Archive inspection, storage credentials, conversion presets, watched sources, signed URLs, sandbox hashes, OCR languages, formats, account usage (`GetUsageAsync`), and webhook DLQ (`ListDlqEntriesAsync`, `GetDlqEntryAsync`, `ReplayDlqEntryAsync`, `DeleteDlqEntryAsync`, `ClearDlqAsync`)
- Local HMAC-SHA256 Signed URL generation (`FileFairyClient.SignUrl`) and Standard Webhooks / legacy signature verification (`FileFairyClient.VerifyWebhookSignature`)
