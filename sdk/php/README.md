# FileFairy PHP SDK

PHP 8.1 or newer with `ext-curl`, `ext-hash`, and `ext-json`. Ships with zero external Composer dependencies and PSR-4 autoloading under the `FileFairy\\` namespace.

## Install

```bash
composer require filefairy/sdk
```

## Quickstart

```php
<?php

use FileFairy\FileFairyClient;

$client = new FileFairyClient('ec_live_...');
$job = $client->createJob([
    'file' => "name,age\nAda,36\n",
    'filename' => 'people.csv',
    'targetFormat' => 'json',
]);
$done = $client->waitForJob($job['jobId']);
$output = $client->download($done['result']['downloadUrl']);
```

## Capabilities

- Synchronous and asynchronous file conversion (`convert`, `createJob`, `createGraphJob`, `createNamedTasksJob`)
- Job lifecycle management (`getJob`, `listJobs`, `cancelJob`, `waitForJob`, `waitForJobServer`)
- Origin-isolated result downloads (`download`, `downloadStream`)
- Resumable TUS 1.0 uploads (`uploadTus`) and bounded direct multipart uploads (`uploadMultipart`)
- Archive inspection, storage credentials, conversion presets, watched sources, signed URLs, sandbox hashes, OCR languages, formats, account usage (`getUsage`), and webhook DLQ (`listDlqEntries`, `getDlqEntry`, `replayDlqEntry`, `deleteDlqEntry`, `clearDlq`)
- Local HMAC-SHA256 Signed URL generation (`FileFairyClient::signUrl`) and Standard Webhooks / legacy signature verification (`FileFairyClient::verifyWebhookSignature`)
