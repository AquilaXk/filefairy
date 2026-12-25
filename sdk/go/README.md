# FileFairy Go SDK

Go 1.22 or newer. Uses only the Go standard library (`net/http`, `mime/multipart`, `crypto/hmac`, `encoding/json`) with zero external module dependencies.

## Install

```bash
go get github.com/AquilaXk/filefairy/sdk/go
```

## Quickstart

```go
package main

import (
	"context"
	"fmt"
	"log"

	filefairy "github.com/AquilaXk/filefairy/sdk/go"
)

func main() {
	client, err := filefairy.NewClient("ec_live_...")
	if err != nil {
		log.Fatal(err)
	}
	ctx := context.Background()
	job, err := client.CreateJob(ctx, filefairy.UploadParams{
		File:         []byte("name,age\nAda,36\n"),
		Filename:     "people.csv",
		TargetFormat: "json",
	})
	if err != nil {
		log.Fatal(err)
	}
	done, err := client.WaitForJob(ctx, job.JobID, nil)
	if err != nil {
		log.Fatal(err)
	}
	result, _ := done["result"].(map[string]any)
	downloadURL, _ := result["downloadUrl"].(string)
	output, err := client.Download(ctx, downloadURL)
	if err != nil {
		log.Fatal(err)
	}
	fmt.Printf("downloaded %d bytes\n", len(output))
}
```

## Capabilities

- Synchronous and asynchronous file conversion (`Convert`, `CreateJob`, `CreateGraphJob`, `CreateNamedTasksJob`)
- Job lifecycle management (`GetJob`, `ListJobs`, `CancelJob`, `WaitForJob`, `WaitForJobServer`)
- Origin-isolated result downloads (`Download`, `DownloadStream`)
- Resumable TUS 1.0 uploads (`UploadTus`) and bounded direct multipart uploads (`UploadMultipart`)
- Archive inspection, storage credentials, conversion presets, watched sources, signed URLs, sandbox hashes, OCR languages, formats, account usage (`GetUsage`), and webhook DLQ (`ListDLQEntries`, `GetDLQEntry`, `ReplayDLQEntry`, `DeleteDLQEntry`, `ClearDLQ`)
- Local HMAC-SHA256 Signed URL generation (`SignURL`) and Standard Webhooks / legacy signature verification (`VerifyWebhookSignature`)
