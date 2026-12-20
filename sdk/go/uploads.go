package filefairy

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"strconv"
	"strings"
	"time"
)

// TusUploadOptions configures UploadTus.
type TusUploadOptions struct {
	Filename  string
	MimeType  string
	ChunkSize int
}

// TusUploadResult is returned by UploadTus.
type TusUploadResult struct {
	UploadID   string
	StorageKey string
	Location   string
}

// MultipartUploadOptions configures UploadMultipart.
type MultipartUploadOptions struct {
	Filename       string
	MimeType       string
	PartSize       int
	IdempotencyKey string
}

// MultipartUploadResult is returned by UploadMultipart.
type MultipartUploadResult struct {
	StorageKey string
	UploadID   string
}

// InspectArchiveParams configures InspectArchive.
type InspectArchiveParams struct {
	File       []byte
	StorageKey string
	Filename   string
	Password   string
}

// UploadTus performs a TUS 1.0 resumable chunked upload.
func (c *Client) UploadTus(ctx context.Context, data []byte, opts *TusUploadOptions) (*TusUploadResult, error) {
	filename := "upload.bin"
	mimeType := ""
	chunkSize := DefaultTusChunkSize
	if opts != nil {
		if opts.Filename != "" {
			filename = opts.Filename
		}
		mimeType = opts.MimeType
		if opts.ChunkSize != 0 {
			if opts.ChunkSize < 0 {
				return nil, fmt.Errorf("filefairy: invalid TUS chunkSize %d", opts.ChunkSize)
			}
			chunkSize = opts.ChunkSize
		}
	}
	metaParts := []string{"filename " + base64.StdEncoding.EncodeToString([]byte(filename))}
	if mimeType != "" {
		metaParts = append(metaParts, "filetype "+base64.StdEncoding.EncodeToString([]byte(mimeType)))
	}
	initHeaders := map[string]string{
		"Tus-Resumable":   "1.0.0",
		"Upload-Length":   strconv.Itoa(len(data)),
		"Upload-Metadata": strings.Join(metaParts, ","),
	}
	status, rawResp, respHeaders, err := c.doAuthorized(ctx, http.MethodPost, "/api/v1/uploads", initHeaders, nil)
	if err != nil {
		return nil, err
	}
	if status != http.StatusCreated && (status < 200 || status >= 300) {
		return nil, parseAPIError(status, rawResp)
	}
	location := respHeaders.Get("Location")
	if location == "" {
		return nil, errors.New("filefairy: TUS upload initialization missing Location header")
	}
	trimmedLoc := strings.TrimRight(location, "/")
	parts := strings.Split(trimmedLoc, "/")
	uploadID := parts[len(parts)-1]
	storageKey := extractTusStorageKey(respHeaders)

	offset := 0
	for offset < len(data) {
		end := offset + chunkSize
		if end > len(data) {
			end = len(data)
		}
		patchURI, err := c.resolveURL(location)
		if err != nil {
			return nil, err
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPatch, patchURI.String(), bytes.NewReader(data[offset:end]))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Tus-Resumable", "1.0.0")
		req.Header.Set("Upload-Offset", strconv.Itoa(offset))
		req.Header.Set("Content-Type", "application/offset+octet-stream")
		if normalizeOrigin(patchURI) == c.baseOrigin {
			req.Header.Set("Authorization", c.authorization)
		}
		resp, err := c.httpClient.Do(req)
		if err != nil {
			return nil, err
		}
		pBody, readErr := io.ReadAll(resp.Body)
		resp.Body.Close()
		if readErr != nil {
			return nil, readErr
		}
		if resp.StatusCode != http.StatusNoContent && (resp.StatusCode < 200 || resp.StatusCode >= 300) {
			return nil, parseAPIError(resp.StatusCode, pBody)
		}
		nextOffset := end
		if rawOff := resp.Header.Get("Upload-Offset"); rawOff != "" {
			if !isASCIIDigits(rawOff) {
				return nil, fmt.Errorf("filefairy: invalid TUS Upload-Offset header %q", rawOff)
			}
			parsedOff, convErr := strconv.Atoi(rawOff)
			if convErr != nil {
				return nil, fmt.Errorf("filefairy: invalid TUS Upload-Offset header %q", rawOff)
			}
			nextOffset = parsedOff
		}
		if nextOffset <= offset || nextOffset > len(data) {
			return nil, fmt.Errorf("filefairy: invalid TUS Upload-Offset progression %d from %d", nextOffset, offset)
		}
		offset = nextOffset
		if patchKey := extractTusStorageKey(resp.Header); patchKey != "" {
			storageKey = patchKey
		}
	}
	return &TusUploadResult{
		UploadID:   uploadID,
		StorageKey: storageKey,
		Location:   location,
	}, nil
}

type pregeneratedPart struct {
	url         string
	hasExpiry   bool
	expiresAtMs int64
}

func (p pregeneratedPart) isExpired() bool {
	if !p.hasExpiry {
		return false
	}
	return time.Now().UnixMilli() >= p.expiresAtMs-PresignExpiryLeeway.Milliseconds()
}

// UploadMultipart performs a bounded direct multipart upload with on-demand presign and expiry refresh.
func (c *Client) UploadMultipart(ctx context.Context, data []byte, opts *MultipartUploadOptions) (*MultipartUploadResult, error) {
	filename := "upload.bin"
	mimeType := ""
	requestedPartSize := 0
	explicitIdem := ""
	if opts != nil {
		if opts.Filename != "" {
			filename = opts.Filename
		}
		mimeType = opts.MimeType
		if opts.PartSize < 0 {
			return nil, fmt.Errorf("filefairy: invalid multipart partSize: %d", opts.PartSize)
		}
		requestedPartSize = opts.PartSize
		explicitIdem = opts.IdempotencyKey
	}
	baseKey := c.resolveIdempotencyKey(explicitIdem)
	var initHeaders map[string]string
	if baseKey != "" {
		initHeaders = map[string]string{"Idempotency-Key": baseKey + ":init"}
	}
	initPayload := map[string]any{
		"filename":  filename,
		"totalSize": len(data),
	}
	if mimeType != "" {
		initPayload["mimeType"] = mimeType
	}
	if requestedPartSize > 0 {
		initPayload["partSize"] = requestedPartSize
	}

	initData, err := c.jsonRequest(ctx, http.MethodPost, "/api/v1/uploads/direct", initPayload, initHeaders)
	if err != nil {
		return nil, err
	}
	uploadID, ok := initData["uploadId"].(string)
	if !ok || uploadID == "" {
		return nil, errors.New("filefairy: missing or invalid multipart uploadId")
	}
	partSize, err := requirePositiveJSONInt(initData["partSize"], "partSize")
	if err != nil {
		return nil, err
	}
	storageKey, _ := initData["key"].(string)
	if storageKey == "" {
		storageKey, _ = initData["storageKey"].(string)
	}

	rawPartsVal, exists := initData["parts"]
	if !exists || rawPartsVal == nil {
		rawPartsVal = initData["partUrls"]
	}
	var rawParts []any
	if rawPartsVal != nil {
		castParts, ok := rawPartsVal.([]any)
		if !ok {
			return nil, errors.New("filefairy: invalid multipart parts list")
		}
		rawParts = castParts
	}
	if len(rawParts) > MaxMultipartParts {
		return nil, fmt.Errorf("filefairy: multipart upload initialization returned %d parts, exceeding cap %d", len(rawParts), MaxMultipartParts)
	}

	declaredTotalParts, hasTotalParts, err := parseOptionalTotalParts(initData["totalParts"])
	if err != nil {
		return nil, err
	}
	if !hasTotalParts && len(rawParts) == 0 {
		return nil, errors.New("filefairy: multipart upload initialization returned no parts")
	}

	pregenerated, err := collectPregeneratedParts(rawParts, declaredTotalParts, hasTotalParts)
	if err != nil {
		return nil, err
	}
	totalParts := len(rawParts)
	if hasTotalParts {
		totalParts = declaredTotalParts
	}

	completed := make([]map[string]any, 0, totalParts)
	for partNum := 1; partNum <= totalParts; partNum++ {
		var targetURL string
		if entry, ok := pregenerated[partNum]; ok && !entry.isExpired() {
			if entry.url == "" {
				return nil, fmt.Errorf("filefairy: missing upload URL for multipart part %d", partNum)
			}
			targetURL = entry.url
		} else {
			presigned, err := c.presignMultipartPart(ctx, uploadID, storageKey, partNum)
			if err != nil {
				return nil, err
			}
			targetURL = presigned
		}

		start := int64(partNum-1) * int64(partSize)
		var chunk []byte
		if start < int64(len(data)) {
			end := start + int64(partSize)
			if end > int64(len(data)) {
				end = int64(len(data))
			}
			chunk = data[int(start):int(end)]
		}
		putURI, err := c.resolveURL(targetURL)
		if err != nil {
			return nil, err
		}
		putReq, err := http.NewRequestWithContext(ctx, http.MethodPut, putURI.String(), bytes.NewReader(chunk))
		if err != nil {
			return nil, err
		}
		putReq.ContentLength = int64(len(chunk))
		putResp, err := c.httpClient.Do(putReq)
		if err != nil {
			return nil, err
		}
		_, _ = io.Copy(io.Discard, putResp.Body)
		putResp.Body.Close()
		if putResp.StatusCode >= 400 {
			return nil, &APIError{Status: putResp.StatusCode}
		}
		etag := putResp.Header.Get("ETag")
		if etag == "" {
			etag = fmt.Sprintf(`"%d"`, partNum)
		}
		completed = append(completed, map[string]any{
			"partNumber": partNum,
			"etag":       etag,
		})
	}

	var completeHeaders map[string]string
	if baseKey != "" {
		completeHeaders = map[string]string{"Idempotency-Key": baseKey + ":complete"}
	}
	completeData, err := c.jsonRequest(ctx, http.MethodPost, "/api/v1/uploads/direct/complete", map[string]any{
		"uploadId": uploadID,
		"parts":    completed,
	}, completeHeaders)
	if err != nil {
		return nil, err
	}
	finalKey, _ := completeData["storageKey"].(string)
	if finalKey == "" {
		finalKey, _ = completeData["key"].(string)
	}
	if finalKey == "" {
		finalKey = storageKey
	}
	return &MultipartUploadResult{
		StorageKey: finalKey,
		UploadID:   uploadID,
	}, nil
}

// InspectArchive inspects archive entries and encryption from File bytes or a StorageKey.
func (c *Client) InspectArchive(ctx context.Context, params InspectArchiveParams) (map[string]any, error) {
	if params.File != nil {
		var buf bytes.Buffer
		writer := multipart.NewWriter(&buf)
		filename := params.Filename
		if filename == "" {
			filename = "archive.zip"
		}
		if err := writeFormFile(writer, "file", filename, "application/octet-stream", params.File); err != nil {
			return nil, err
		}
		if params.Password != "" {
			if err := writer.WriteField("password", params.Password); err != nil {
				return nil, err
			}
		}
		if err := writer.Close(); err != nil {
			return nil, err
		}
		status, rawResp, _, err := c.doAuthorized(ctx, http.MethodPost, "/api/v1/archives/inspect", map[string]string{
			"Content-Type": writer.FormDataContentType(),
		}, bytes.NewReader(buf.Bytes()))
		if err != nil {
			return nil, err
		}
		if status >= 400 {
			return nil, parseAPIError(status, rawResp)
		}
		return parseJSONObject(rawResp)
	}
	if params.StorageKey != "" {
		payload := map[string]any{"storageKey": params.StorageKey}
		if params.Filename != "" {
			payload["filename"] = params.Filename
		}
		if params.Password != "" {
			payload["password"] = params.Password
		}
		return c.jsonRequest(ctx, http.MethodPost, "/api/v1/archives/inspect", payload, nil)
	}
	return nil, errors.New("filefairy: InspectArchive requires either File or StorageKey")
}

func (c *Client) presignMultipartPart(ctx context.Context, uploadID, key string, partNumber int) (string, error) {
	payload := map[string]any{
		"uploadId":   uploadID,
		"partNumber": partNumber,
	}
	if key != "" {
		payload["key"] = key
	}
	data, err := c.jsonRequest(ctx, http.MethodPost, "/api/v1/uploads?action=presign", payload, nil)
	if err != nil {
		return "", err
	}
	targetURL, _ := data["url"].(string)
	if targetURL == "" {
		targetURL, _ = data["uploadUrl"].(string)
	}
	if targetURL == "" {
		return "", fmt.Errorf("filefairy: missing upload URL for multipart part %d", partNumber)
	}
	return targetURL, nil
}

func buildUploadForm(params UploadParams) ([]byte, string, error) {
	var buf bytes.Buffer
	writer := multipart.NewWriter(&buf)
	filename := params.Filename
	if filename == "" {
		filename = "upload.bin"
	}
	contentType := params.ContentType
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	if err := writeFormFile(writer, "file", filename, contentType, params.File); err != nil {
		return nil, "", err
	}
	if params.TargetFormat != "" {
		if err := writer.WriteField("targetFormat", params.TargetFormat); err != nil {
			return nil, "", err
		}
	}
	if params.PresetID != "" {
		if err := writer.WriteField("presetId", params.PresetID); err != nil {
			return nil, "", err
		}
	}
	if params.SourceFormat != "" {
		if err := writer.WriteField("sourceFormat", params.SourceFormat); err != nil {
			return nil, "", err
		}
	}
	if params.Options != nil {
		optJSON, err := json.Marshal(params.Options)
		if err != nil {
			return nil, "", err
		}
		if err := writer.WriteField("options", string(optJSON)); err != nil {
			return nil, "", err
		}
	}
	if params.WebhookURL != "" {
		if err := writer.WriteField("webhookUrl", params.WebhookURL); err != nil {
			return nil, "", err
		}
	}
	if params.WebhookSecret != "" {
		if err := writer.WriteField("webhookSecret", params.WebhookSecret); err != nil {
			return nil, "", err
		}
	}
	if err := writer.Close(); err != nil {
		return nil, "", err
	}
	return buf.Bytes(), writer.FormDataContentType(), nil
}

func writeFormFile(writer *multipart.Writer, field, filename, contentType string, data []byte) error {
	replacer := strings.NewReplacer("\r", "", "\n", "", "\\", "\\\\", `"`, `\"`)
	header := make(textproto.MIMEHeader)
	header.Set("Content-Disposition", fmt.Sprintf(`form-data; name="%s"; filename="%s"`, replacer.Replace(field), replacer.Replace(filename)))
	header.Set("Content-Type", strings.NewReplacer("\r", "", "\n", "").Replace(contentType))
	part, err := writer.CreatePart(header)
	if err != nil {
		return err
	}
	_, err = part.Write(data)
	return err
}

func extractTusStorageKey(h http.Header) string {
	if v := h.Get("EasyConvert-Storage-Key"); v != "" {
		return v
	}
	if v := h.Get("X-Storage-Key"); v != "" {
		return v
	}
	return h.Get("Storage-Key")
}

func requirePositiveJSONInt(v any, label string) (int, error) {
	f, ok := v.(float64)
	if !ok || math.IsNaN(f) || math.IsInf(f, 0) || f <= 0 || f != math.Trunc(f) || f > math.MaxInt32 {
		return 0, fmt.Errorf("filefairy: invalid multipart %s: %v", label, v)
	}
	return int(f), nil
}

func parseOptionalTotalParts(v any) (int, bool, error) {
	if v == nil {
		return 0, false, nil
	}
	f, ok := v.(float64)
	if !ok || math.IsNaN(f) || math.IsInf(f, 0) || f < 1 || f > MaxMultipartParts || f != math.Trunc(f) {
		return 0, false, fmt.Errorf("filefairy: invalid multipart totalParts: %v", v)
	}
	return int(f), true, nil
}

func collectPregeneratedParts(rawParts []any, declaredTotalParts int, hasTotalParts bool) (map[int]pregeneratedPart, error) {
	out := make(map[int]pregeneratedPart, len(rawParts))
	for _, rawEntry := range rawParts {
		entry, ok := rawEntry.(map[string]any)
		if !ok {
			return nil, errors.New("filefairy: invalid multipart part entry")
		}
		partNum, err := requirePositiveJSONInt(entry["partNumber"], "partNumber")
		if err != nil || partNum > MaxMultipartParts {
			return nil, fmt.Errorf("filefairy: invalid multipart partNumber: %v", entry["partNumber"])
		}
		if hasTotalParts && partNum > declaredTotalParts {
			return nil, fmt.Errorf("filefairy: multipart partNumber %d exceeds totalParts %d", partNum, declaredTotalParts)
		}
		if _, dup := out[partNum]; dup {
			return nil, fmt.Errorf("filefairy: duplicate multipart partNumber: %d", partNum)
		}
		var rawURL string
		if u, exists := entry["uploadUrl"]; exists && u != nil {
			s, ok := u.(string)
			if !ok {
				return nil, fmt.Errorf("filefairy: invalid upload URL for multipart part %d", partNum)
			}
			rawURL = s
		} else if u, exists := entry["url"]; exists && u != nil {
			s, ok := u.(string)
			if !ok {
				return nil, fmt.Errorf("filefairy: invalid upload URL for multipart part %d", partNum)
			}
			rawURL = s
		}
		part := pregeneratedPart{url: rawURL}
		if exp, ok := entry["expiresAt"].(float64); ok && !math.IsNaN(exp) && !math.IsInf(exp, 0) {
			part.hasExpiry = true
			if exp <= 0 {
				part.expiresAtMs = 0
			} else if exp < ExpirySecondsThreshold {
				part.expiresAtMs = int64(exp * 1000)
			} else {
				part.expiresAtMs = int64(exp)
			}
		}
		out[partNum] = part
	}
	if !hasTotalParts {
		for p := 1; p <= len(rawParts); p++ {
			if _, ok := out[p]; !ok {
				return nil, fmt.Errorf("filefairy: multipart parts list is missing contiguous partNumber %d", p)
			}
		}
	}
	return out, nil
}
