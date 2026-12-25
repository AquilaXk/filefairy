# FileFairy Java SDK

Java 11 or newer. Uses only the JDK standard library (`java.net.http.HttpClient` and `javax.crypto`) with zero external runtime dependencies.

## Install

Maven:

```xml
<dependency>
  <groupId>io.filefairy</groupId>
  <artifactId>filefairy-sdk</artifactId>
  <version>2.0.0</version>
</dependency>
```

Gradle:

```groovy
implementation 'io.filefairy:filefairy-sdk:2.0.0'
```

## Quickstart

```java
import io.filefairy.sdk.FileFairyClient;
import java.nio.charset.StandardCharsets;
import java.util.Map;

FileFairyClient client = FileFairyClient.builder("ec_live_...").build();
byte[] csv = "name,age\nAda,36\n".getBytes(StandardCharsets.UTF_8);

Map<String, Object> job = client.createJob(
    FileFairyClient.UploadParams.of(csv, "people.csv", "json"));
Map<String, Object> done = client.waitForJob((String) job.get("jobId"));
@SuppressWarnings("unchecked")
Map<String, Object> result = (Map<String, Object>) done.get("result");
byte[] output = client.download((String) result.get("downloadUrl"));
```

## Capabilities

- Synchronous and asynchronous file conversion (`convert`, `convertRaw`, `createJob`, `createGraphJob`, `createNamedTasksJob`)
- Job lifecycle management (`getJob`, `listJobs`, `cancelJob`, `waitForJob`, `waitForJobServer`)
- Origin-isolated result downloads (`download`, `downloadStream`)
- Resumable TUS 1.0 uploads (`uploadTus`) and bounded direct multipart uploads (`uploadMultipart`)
- Archive inspection, storage credentials, conversion presets, watched sources, signed URLs, sandbox hashes, OCR languages, formats, account usage (`getUsage`), and webhook DLQ (`listDlqEntries`, `getDlqEntry`, `replayDlqEntry`, `deleteDlqEntry`, `clearDlq`)
- Local HMAC-SHA256 Signed URL generation (`FileFairyClient.signUrl`) and Standard Webhooks / legacy signature verification (`FileFairyClient.verifyWebhookSignature`)
