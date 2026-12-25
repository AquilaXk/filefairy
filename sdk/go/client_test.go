package filefairy

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestClientLifecycleAndDownloadOriginIsolation(t *testing.T) {
	foreignAuth := ""
	foreignServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		foreignAuth = r.Header.Get("Authorization")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("FOREIGN-BYTES"))
	}))
	defer foreignServer.Close()

	polls := 0
	sameOriginAuth := ""
	apiServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/convert" && r.URL.Query().Get("raw") == "true":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("RAW-OUT"))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/convert" && r.Header.Get("Prefer") == "respond-async":
			w.WriteHeader(http.StatusAccepted)
			_ = json.NewEncoder(w).Encode(map[string]any{"jobId": "job_go_202", "statusUrl": "/api/v1/jobs/job_go_202"})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/convert":
			_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "targetFormat": "json"})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/jobs":
			w.WriteHeader(http.StatusAccepted)
			_ = json.NewEncoder(w).Encode(map[string]any{"jobId": "job_go_1", "statusUrl": "/api/v1/jobs/job_go_1"})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/jobs/job_go_1":
			polls++
			if polls == 1 {
				_ = json.NewEncoder(w).Encode(map[string]any{"jobId": "job_go_1", "status": "active"})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jobId":  "job_go_1",
				"status": "completed",
				"result": map[string]any{"downloadUrl": "/api/storage/file/out.json"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/storage/file/out.json":
			sameOriginAuth = r.Header.Get("Authorization")
			_, _ = w.Write([]byte("SAME-ORIGIN-BYTES"))
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/jobs/missing":
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(map[string]any{"status": 404, "title": "Not Found", "detail": "No such job"})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer apiServer.Close()

	if _, err := NewClient("   "); err == nil {
		t.Fatal("expected error for blank API key")
	}
	client, err := NewClient("ec_live_go_test", WithBaseURL(apiServer.URL))
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	ctx := context.Background()

	syncRes, err := client.Convert(ctx, UploadParams{File: []byte("a,b\n1,2\n"), Filename: "a.csv", TargetFormat: "json"})
	if err != nil || syncRes.Data["targetFormat"] != "json" {
		t.Fatalf("sync Convert failed: %+v err=%v", syncRes, err)
	}
	rawRes, err := client.Convert(ctx, UploadParams{File: []byte("a,b\n1,2\n"), Filename: "a.csv", TargetFormat: "json", Raw: true})
	if err != nil || string(rawRes.RawBytes) != "RAW-OUT" {
		t.Fatalf("raw Convert failed: %+v err=%v", rawRes, err)
	}
	asyncRes, err := client.Convert(ctx, UploadParams{File: []byte("a"), Filename: "a.csv", TargetFormat: "json", RespondAsync: true})
	if err != nil || !asyncRes.Accepted || asyncRes.Data["status"] != "accepted" {
		t.Fatalf("async Convert failed: %+v err=%v", asyncRes, err)
	}

	job, err := client.CreateJob(ctx, UploadParams{File: []byte("x"), Filename: "x.csv", TargetFormat: "json"})
	if err != nil || job.JobID != "job_go_1" {
		t.Fatalf("CreateJob failed: %+v err=%v", job, err)
	}
	done, err := client.WaitForJob(ctx, job.JobID, &WaitForJobOptions{Interval: 5 * time.Millisecond, Timeout: time.Second})
	if err != nil || done["status"] != "completed" {
		t.Fatalf("WaitForJob failed: %+v err=%v", done, err)
	}

	sameBytes, err := client.Download(ctx, "/api/storage/file/out.json")
	if err != nil || string(sameBytes) != "SAME-ORIGIN-BYTES" || sameOriginAuth != "Bearer ec_live_go_test" {
		t.Fatalf("same-origin Download failed: bytes=%q auth=%q err=%v", sameBytes, sameOriginAuth, err)
	}
	foreignBytes, err := client.Download(ctx, foreignServer.URL+"/file.bin")
	if err != nil || string(foreignBytes) != "FOREIGN-BYTES" || foreignAuth != "" {
		t.Fatalf("cross-origin Download leaked auth or failed: bytes=%q auth=%q err=%v", foreignBytes, foreignAuth, err)
	}

	_, err = client.GetJob(ctx, "missing")
	var apiErr *APIError
	if !errors.As(err, &apiErr) || apiErr.Status != 404 || apiErr.Problem == nil || apiErr.Problem.Detail != "No such job" {
		t.Fatalf("expected 404 APIError, got %v", err)
	}
}

func TestSignURLAndVerifyWebhookSignature(t *testing.T) {
	signed, err := SignURL(SignURLParams{
		BaseURL:  "https://convert.aquilaxk.site",
		BaseID:   "su_go_1",
		Secret:   "go-secret-123",
		Job:      map[string]any{"tasks": map[string]any{"src": map[string]any{"operation": "import/url"}}},
		CacheKey: "k1",
		Exp:      "1893456000",
		Inline:   true,
	})
	if err != nil {
		t.Fatalf("SignURL failed: %v", err)
	}
	parsed, err := url.Parse(signed.URL)
	if err != nil {
		t.Fatalf("url.Parse: %v", err)
	}
	if parsed.Path != "/api/v1/signed-urls/su_go_1/run" || parsed.Query().Get("inline") != "1" || len(signed.Signature) != 64 {
		t.Fatalf("unexpected signed URL: %+v", signed)
	}
	if _, err := SignURL(SignURLParams{BaseID: "su_1", Secret: "sec", Job: "{}", Exp: "-1"}); err == nil {
		t.Fatal("expected error for invalid exp")
	}

	now := time.Now().Unix()
	payload := `{"event":"job.completed"}`
	secret := "whsec_go_test"
	msgID := "msg_go_1"

	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(msgID + "." + strconv.FormatInt(now, 10) + "." + payload))
	stdSig := "v1,bad v1," + base64.StdEncoding.EncodeToString(mac.Sum(nil))
	if !VerifyWebhookSignature(payload, stdSig, now, secret, &VerifyWebhookOptions{DeliveryID: msgID}) {
		t.Fatal("expected Standard Webhooks verification to succeed")
	}
	if VerifyWebhookSignature(payload, stdSig, now-600, secret, &VerifyWebhookOptions{DeliveryID: msgID, ToleranceSeconds: 300}) {
		t.Fatal("expected expired Standard Webhooks timestamp to fail")
	}

	legacyMac := hmac.New(sha256.New, []byte(secret))
	legacyMac.Write([]byte(strconv.FormatInt(now, 10) + "." + payload))
	legacySig := "sha256=" + hex.EncodeToString(legacyMac.Sum(nil))
	if !VerifyWebhookSignature(payload, legacySig, now, secret, nil) {
		t.Fatal("expected legacy webhook verification to succeed")
	}
	if VerifyWebhookSignature(strings.Replace(payload, "completed", "failed", 1), legacySig, now, secret, nil) {
		t.Fatal("expected tampered payload to fail")
	}
}

func TestUploadsAndBounds(t *testing.T) {
	putAuths := []string{}
	chunks := []string{}
	storageServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		putAuths = append(putAuths, r.Header.Get("Authorization"))
		body, _ := io.ReadAll(r.Body)
		chunks = append(chunks, string(body))
		parts := strings.Split(r.URL.Path, "/")
		w.Header().Set("ETag", `"`+parts[len(parts)-1]+`"`)
		w.WriteHeader(http.StatusOK)
	}))
	defer storageServer.Close()

	presignedParts := []int{}
	apiServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/uploads" && r.URL.Query().Get("action") == "presign":
			var body struct {
				PartNumber int `json:"partNumber"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			presignedParts = append(presignedParts, body.PartNumber)
			_ = json.NewEncoder(w).Encode(map[string]any{"url": storageServer.URL + "/part/" + strconv.Itoa(body.PartNumber)})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/uploads":
			id := "tus_ok"
			if strings.Contains(r.Header.Get("Upload-Metadata"), base64.StdEncoding.EncodeToString([]byte("stuck.bin"))) {
				id = "tus_stuck"
			}
			w.Header().Set("Location", "/api/v1/uploads/"+id)
			w.Header().Set("Tus-Resumable", "1.0.0")
			w.WriteHeader(http.StatusCreated)
		case r.Method == http.MethodPatch && r.URL.Path == "/api/v1/uploads/tus_ok":
			off, _ := strconv.Atoi(r.Header.Get("Upload-Offset"))
			body, _ := io.ReadAll(r.Body)
			next := off + len(body)
			w.Header().Set("Tus-Resumable", "1.0.0")
			w.Header().Set("Upload-Offset", strconv.Itoa(next))
			if next >= 9 {
				w.Header().Set("EasyConvert-Storage-Key", "uploads/tus_ok/doc.pdf")
			}
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodPatch && r.URL.Path == "/api/v1/uploads/tus_stuck":
			w.Header().Set("Tus-Resumable", "1.0.0")
			w.Header().Set("Upload-Offset", r.Header.Get("Upload-Offset"))
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/uploads/direct":
			var body struct {
				Filename string `json:"filename"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body.Filename == "huge.bin" {
				_ = json.NewEncoder(w).Encode(map[string]any{"uploadId": "mp_h", "key": "k", "partSize": 4, "totalParts": 10001, "parts": []any{}})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"uploadId":   "mp_go_1",
				"key":        "uploads/mp_go_1/f.bin",
				"partSize":   4,
				"totalParts": 3,
				"parts": []map[string]any{
					{"partNumber": 1, "uploadUrl": storageServer.URL + "/part/1", "expiresAt": time.Now().Add(15 * time.Minute).UnixMilli()},
					{"partNumber": 2, "uploadUrl": storageServer.URL + "/stale/2", "expiresAt": time.Now().Add(-5 * time.Second).UnixMilli()},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/uploads/direct/complete":
			_ = json.NewEncoder(w).Encode(map[string]any{"storageKey": "uploads/mp_go_1/final.bin"})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer apiServer.Close()

	client, err := NewClient("ec_live_go_upload", WithBaseURL(apiServer.URL))
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	ctx := context.Background()

	tusRes, err := client.UploadTus(ctx, []byte("123456789"), &TusUploadOptions{Filename: "doc.pdf", ChunkSize: 4})
	if err != nil || tusRes.StorageKey != "uploads/tus_ok/doc.pdf" {
		t.Fatalf("UploadTus failed: %+v err=%v", tusRes, err)
	}
	if _, err := client.UploadTus(ctx, []byte("1234"), &TusUploadOptions{Filename: "stuck.bin", ChunkSize: 2}); err == nil {
		t.Fatal("expected error when TUS Upload-Offset does not advance")
	}

	mpRes, err := client.UploadMultipart(ctx, []byte("AAAABBBBCC"), &MultipartUploadOptions{Filename: "f.bin", PartSize: 4})
	if err != nil || mpRes.StorageKey != "uploads/mp_go_1/final.bin" {
		t.Fatalf("UploadMultipart failed: %+v err=%v", mpRes, err)
	}
	if len(presignedParts) != 2 || presignedParts[0] != 2 || presignedParts[1] != 3 {
		t.Fatalf("unexpected presignedParts: %v", presignedParts)
	}
	if strings.Join(chunks, "|") != "AAAA|BBBB|CC" {
		t.Fatalf("unexpected chunks: %v", chunks)
	}
	for _, auth := range putAuths {
		if auth != "" {
			t.Fatalf("expected no Authorization header on presigned PUT, got %q", auth)
		}
	}
	if _, err := client.UploadMultipart(ctx, []byte("ABCD"), &MultipartUploadOptions{Filename: "huge.bin", PartSize: 4}); err == nil {
		t.Fatal("expected error when totalParts exceeds MaxMultipartParts")
	}
}

func TestSecurityAndEdgeCaseRegressions(t *testing.T) {
	// 1. WaitForJobServer must respect timeoutSeconds + 10s even when client timeout is shorter.
	slowServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(150 * time.Millisecond)
		_ = json.NewEncoder(w).Encode(map[string]any{"jobId": "job_slow_wait", "status": "completed"})
	}))
	defer slowServer.Close()
	shortClient, err := NewClient("ec_live_go_wait", WithBaseURL(slowServer.URL), WithTimeout(60*time.Millisecond))
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	res, err := shortClient.WaitForJobServer(context.Background(), "job_slow_wait", 2)
	if err != nil || res["status"] != "completed" {
		t.Fatalf("WaitForJobServer should exceed default client timeout: res=%+v err=%v", res, err)
	}

	// 2. Cross-origin 302 redirect (same host, different port) must strip Authorization.
	redirectAuth := "UNSET"
	foreignTarget := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		redirectAuth = r.Header.Get("Authorization")
		_, _ = w.Write([]byte("REDIRECTED-BYTES"))
	}))
	defer foreignTarget.Close()
	redirAPI := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/storage/file/redir" {
			http.Redirect(w, r, foreignTarget.URL+"/file.bin", http.StatusFound)
			return
		}
		if r.Method == http.MethodPost && r.URL.Path == "/api/v1/uploads" {
			w.Header().Set("Location", "/api/v1/uploads/tus_bad_off")
			w.WriteHeader(http.StatusCreated)
			return
		}
		if r.Method == http.MethodPatch && r.URL.Path == "/api/v1/uploads/tus_bad_off" {
			w.Header().Set("Upload-Offset", "+4")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if r.Method == http.MethodPost && r.URL.Path == "/api/v1/uploads/direct" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"uploadId":   "mp_large_ps",
				"key":        "k",
				"partSize":   1073741824,
				"totalParts": 3,
				"parts": []map[string]any{
					{"partNumber": 1, "uploadUrl": foreignTarget.URL + "/p1"},
					{"partNumber": 2, "uploadUrl": foreignTarget.URL + "/p2"},
					{"partNumber": 3, "uploadUrl": foreignTarget.URL + "/p3"},
				},
			})
			return
		}
		if r.Method == http.MethodPost && r.URL.Path == "/api/v1/uploads/direct/complete" {
			_ = json.NewEncoder(w).Encode(map[string]any{"storageKey": "k_done"})
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer redirAPI.Close()

	if _, err := NewClient("ec_live_k", WithBaseURL("ftp://bad.example")); err == nil {
		t.Fatal("expected invalid scheme baseURL to fail")
	}
	c, err := NewClient("ec_live_go_redir", WithBaseURL(redirAPI.URL))
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	got, err := c.Download(context.Background(), "/api/storage/file/redir")
	if err != nil || string(got) != "REDIRECTED-BYTES" || redirectAuth != "" {
		t.Fatalf("cross-origin redirect leaked Authorization or failed: got=%q auth=%q err=%v", got, redirectAuth, err)
	}

	// 3. Uppercase HTTP:// and protocol-relative // URLs must resolve as foreign origin.
	upperURL := "HTTP" + strings.TrimPrefix(foreignTarget.URL, "http") + "/upper.bin"
	redirectAuth = "UNSET"
	got, err = c.Download(context.Background(), upperURL)
	if err != nil || redirectAuth != "" {
		t.Fatalf("uppercase HTTP:// download leaked Authorization: auth=%q err=%v", redirectAuth, err)
	}
	protoRel := "//" + strings.TrimPrefix(foreignTarget.URL, "http://") + "/rel.bin"
	redirectAuth = "UNSET"
	got, err = c.Download(context.Background(), protoRel)
	if err != nil || redirectAuth != "" {
		t.Fatalf("protocol-relative download leaked Authorization: auth=%q err=%v", redirectAuth, err)
	}

	// 4. Signed Upload-Offset (+4) must be rejected; large partSize must not overflow slice math.
	if _, err := c.UploadTus(context.Background(), []byte("1234"), &TusUploadOptions{ChunkSize: 2}); err == nil {
		t.Fatal("expected error for non-digit Upload-Offset +4")
	}
	mpOut, err := c.UploadMultipart(context.Background(), []byte("ABCD"), nil)
	if err != nil || mpOut.StorageKey != "k_done" {
		t.Fatalf("large partSize UploadMultipart failed: %+v err=%v", mpOut, err)
	}

	// 5. Negative ToleranceSeconds and empty secret must fail closed.
	now := time.Now().Unix()
	payload := `{"ok":true}`
	secret := "whsec_neg"
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(strconv.FormatInt(now, 10) + "." + payload))
	sig := hex.EncodeToString(mac.Sum(nil))
	if VerifyWebhookSignature(payload, sig, now, secret, &VerifyWebhookOptions{ToleranceSeconds: -1}) {
		t.Fatal("expected negative ToleranceSeconds to fail closed")
	}
	if VerifyWebhookSignature(payload, sig, now, "", nil) {
		t.Fatal("expected empty secret to fail closed")
	}
}

func TestUsageAndWebhookDLQ(t *testing.T) {
	apiServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/keys/usage":
			_ = json.NewEncoder(w).Encode(map[string]any{"creditsRemaining": 420, "plan": "pro"})
		case r.Method == http.MethodGet && r.URL.Path == "/api/webhooks/dlq":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"entries": []map[string]any{{"id": "dlq_1", "event": "job.completed"}},
				"total":   1,
				"limit":   r.URL.Query().Get("limit"),
				"offset":  r.URL.Query().Get("offset"),
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/webhooks/dlq/dlq_1":
			_ = json.NewEncoder(w).Encode(map[string]any{"entry": map[string]any{"id": "dlq_1", "attempts": 3}})
		case r.Method == http.MethodPost && r.URL.Path == "/api/webhooks/dlq/dlq_1/replay":
			_ = json.NewEncoder(w).Encode(map[string]any{"replayed": true, "id": "dlq_1"})
		case r.Method == http.MethodDelete && r.URL.Path == "/api/webhooks/dlq/dlq_1":
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodDelete && r.URL.Path == "/api/webhooks/dlq":
			_ = json.NewEncoder(w).Encode(map[string]any{"deleted": 2})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer apiServer.Close()

	client, err := NewClient("ec_live_go_dlq", WithBaseURL(apiServer.URL))
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	ctx := context.Background()

	usage, err := client.GetUsage(ctx)
	if err != nil || usage["plan"] != "pro" {
		t.Fatalf("GetUsage failed: %+v err=%v", usage, err)
	}
	listed, err := client.ListDLQEntries(ctx, &ListDLQParams{Limit: 10, Offset: 5})
	if err != nil || listed["limit"] != "10" || listed["offset"] != "5" {
		t.Fatalf("ListDLQEntries failed: %+v err=%v", listed, err)
	}
	if _, err := client.ListDLQEntries(ctx, &ListDLQParams{Limit: -1}); err == nil {
		t.Fatal("expected error for negative DLQ limit")
	}
	if _, err := client.ListDLQEntries(ctx, &ListDLQParams{Offset: -1}); err == nil {
		t.Fatal("expected error for negative DLQ offset")
	}
	entry, err := client.GetDLQEntry(ctx, "dlq_1")
	if err != nil || entry["entry"] == nil {
		t.Fatalf("GetDLQEntry failed: %+v err=%v", entry, err)
	}
	replayed, err := client.ReplayDLQEntry(ctx, "dlq_1")
	if err != nil || replayed["replayed"] != true {
		t.Fatalf("ReplayDLQEntry failed: %+v err=%v", replayed, err)
	}
	if err := client.DeleteDLQEntry(ctx, "dlq_1"); err != nil {
		t.Fatalf("DeleteDLQEntry failed: %v", err)
	}
	if err := client.DeleteDLQEntry(ctx, "  "); err == nil {
		t.Fatal("expected error for blank DLQ entry ID")
	}
	cleared, err := client.ClearDLQ(ctx)
	if err != nil || cleared["deleted"] != float64(2) {
		t.Fatalf("ClearDLQ failed: %+v err=%v", cleared, err)
	}
}
