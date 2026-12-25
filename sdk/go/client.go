package filefairy

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

const (
	DefaultBaseURL         = "https://convert.aquilaxk.site"
	DefaultTimeout         = 30 * time.Second
	DefaultPollInterval    = 1 * time.Second
	DefaultWaitTimeout     = 5 * time.Minute
	DefaultTusChunkSize    = 5 * 1024 * 1024
	MaxMultipartParts      = 10_000
	PresignExpiryLeeway    = 10 * time.Second
	ExpirySecondsThreshold = 1_000_000_000_000
	DefaultRetryBaseDelay  = 250 * time.Millisecond
	MaxRetryDelay          = 30 * time.Second
)

var terminalJobStatuses = map[string]struct{}{
	"completed": {},
	"failed":    {},
	"cancelled": {},
}

var retryableHTTPStatuses = map[int]struct{}{
	http.StatusConflict:           {},
	http.StatusTooManyRequests:    {},
	http.StatusBadGateway:         {},
	http.StatusServiceUnavailable: {},
	http.StatusGatewayTimeout:     {},
}

// ProblemDetails holds an RFC 7807 error payload returned by the FileFairy API.
type ProblemDetails struct {
	Type     string `json:"type,omitempty"`
	Title    string `json:"title,omitempty"`
	Status   int    `json:"status,omitempty"`
	Detail   string `json:"detail,omitempty"`
	Instance string `json:"instance,omitempty"`
}

// APIError is returned when the FileFairy API answers with an HTTP 4xx or 5xx status.
type APIError struct {
	Status  int
	Problem *ProblemDetails
}

func (e *APIError) Error() string {
	msg := "request failed"
	if e.Problem != nil {
		if e.Problem.Detail != "" {
			msg = e.Problem.Detail
		} else if e.Problem.Title != "" {
			msg = e.Problem.Title
		}
	}
	return fmt.Sprintf("FileFairy API error (%d): %s", e.Status, msg)
}

// Option customizes a Client created by NewClient.
type Option func(*clientConfig)

type clientConfig struct {
	baseURL            string
	timeout            time.Duration
	httpClient         *http.Client
	maxRetries         int
	autoIdempotencySet bool
	autoIdempotencyKey bool
	retryBaseDelay     time.Duration
}

// WithBaseURL sets the FileFairy API base URL.
func WithBaseURL(baseURL string) Option {
	return func(c *clientConfig) {
		c.baseURL = baseURL
	}
}

// WithTimeout sets the per-request HTTP timeout.
func WithTimeout(timeout time.Duration) Option {
	return func(c *clientConfig) {
		c.timeout = timeout
	}
}

// WithHTTPClient supplies a custom *http.Client.
func WithHTTPClient(httpClient *http.Client) Option {
	return func(c *clientConfig) {
		c.httpClient = httpClient
	}
}

// WithMaxRetries enables bounded retries on 409/429/502/503/504 and transient network errors.
func WithMaxRetries(maxRetries int) Option {
	return func(c *clientConfig) {
		if maxRetries < 0 {
			maxRetries = 0
		}
		c.maxRetries = maxRetries
	}
}

// WithAutoIdempotencyKey toggles automatic Idempotency-Key generation on mutating POST requests.
func WithAutoIdempotencyKey(enabled bool) Option {
	return func(c *clientConfig) {
		c.autoIdempotencySet = true
		c.autoIdempotencyKey = enabled
	}
}

// WithRetryBaseDelay sets the base backoff delay when Retry-After is absent.
func WithRetryBaseDelay(delay time.Duration) Option {
	return func(c *clientConfig) {
		if delay < 0 {
			delay = 0
		}
		c.retryBaseDelay = delay
	}
}

// Client is a concurrency-safe HTTP client for the FileFairy REST API.
type Client struct {
	baseURL                string
	baseURI                *url.URL
	baseOrigin             string
	authorization          string
	timeout                time.Duration
	httpClient             *http.Client
	maxRetries             int
	autoIdempotencyKey     bool
	retryBaseDelay         time.Duration
	lastIdempotentReplayed atomic.Bool
}

// LastIdempotentReplayed reports whether the most recent API response carried Idempotent-Replayed: true.
func (c *Client) LastIdempotentReplayed() bool {
	return c.lastIdempotentReplayed.Load()
}

// NewClient constructs a FileFairy API client.
func NewClient(apiKey string, opts ...Option) (*Client, error) {
	trimmedKey := strings.TrimSpace(apiKey)
	if trimmedKey == "" {
		return nil, errors.New("filefairy: Client needs an API key")
	}
	cfg := clientConfig{
		baseURL:        DefaultBaseURL,
		timeout:        DefaultTimeout,
		retryBaseDelay: DefaultRetryBaseDelay,
	}
	for _, opt := range opts {
		if opt != nil {
			opt(&cfg)
		}
	}
	cleanBase := strings.TrimRight(strings.TrimSpace(cfg.baseURL), "/")
	parsedBase, err := url.Parse(cleanBase)
	if err != nil || parsedBase == nil || parsedBase.Host == "" {
		return nil, fmt.Errorf("filefairy: invalid base URL %q", cfg.baseURL)
	}
	scheme := strings.ToLower(parsedBase.Scheme)
	if scheme != "http" && scheme != "https" {
		return nil, fmt.Errorf("filefairy: invalid base URL %q", cfg.baseURL)
	}
	baseOrigin := normalizeOrigin(parsedBase)
	timeout := cfg.timeout
	if timeout <= 0 {
		timeout = DefaultTimeout
	}
	hc := cfg.httpClient
	if hc == nil {
		hc = &http.Client{
			Timeout: timeout,
			CheckRedirect: func(req *http.Request, via []*http.Request) error {
				if len(via) >= 10 {
					return errors.New("stopped after 10 redirects")
				}
				if normalizeOrigin(req.URL) != baseOrigin {
					req.Header.Del("Authorization")
				}
				return nil
			},
		}
	}
	autoIdem := cfg.maxRetries > 0
	if cfg.autoIdempotencySet {
		autoIdem = cfg.autoIdempotencyKey
	}
	return &Client{
		baseURL:            cleanBase,
		baseURI:            parsedBase,
		baseOrigin:         baseOrigin,
		authorization:      "Bearer " + trimmedKey,
		timeout:            timeout,
		httpClient:         hc,
		maxRetries:         cfg.maxRetries,
		autoIdempotencyKey: autoIdem,
		retryBaseDelay:     cfg.retryBaseDelay,
	}, nil
}

// UploadParams configures Convert or CreateJob.
type UploadParams struct {
	File           []byte
	Filename       string
	ContentType    string
	SourceURL      string
	TargetFormat   string
	PresetID       string
	SourceFormat   string
	Options        map[string]any
	WebhookURL     string
	WebhookSecret  string
	IdempotencyKey string
	RespondAsync   bool
	Raw            bool
}

// ConvertResult holds the response from Convert: either JSON Data, RawBytes (when Raw=true and HTTP 200), or Accepted=true (HTTP 202).
type ConvertResult struct {
	Accepted bool
	Data     map[string]any
	RawBytes []byte
}

// JobRef holds the queued job identifier and status URL returned by CreateJob and graph job submissions.
type JobRef struct {
	JobID     string         `json:"jobId"`
	StatusURL string         `json:"statusUrl"`
	Raw       map[string]any `json:"-"`
}

// ListJobsParams filters GET /api/v1/jobs.
type ListJobsParams struct {
	Status string
	Limit  int
	Tag    string
	Cursor string
}

// WaitForJobOptions controls client-side polling in WaitForJob.
type WaitForJobOptions struct {
	Interval time.Duration
	Timeout  time.Duration
}

// RotateWebhookSecretParams configures POST /api/v1/webhooks/secrets/rotate.
type RotateWebhookSecretParams struct {
	EndpointID     string `json:"endpointId,omitempty"`
	APIKeyID       string `json:"apiKeyId,omitempty"`
	GraceSeconds   int    `json:"graceSeconds,omitempty"`
	IdempotencyKey string `json:"-"`
}

// Convert converts a file synchronously or asynchronously (HTTP 202).
func (c *Client) Convert(ctx context.Context, params UploadParams) (*ConvertResult, error) {
	if params.File == nil {
		return nil, errors.New("filefairy: Convert requires File bytes")
	}
	body, contentType, err := buildUploadForm(params)
	if err != nil {
		return nil, err
	}
	endpoint := "/api/v1/convert"
	if params.Raw {
		endpoint += "?raw=true"
	}
	headers := map[string]string{"Content-Type": contentType}
	if params.RespondAsync {
		headers["Prefer"] = "respond-async"
	}
	if resolvedKey := c.resolveIdempotencyKey(params.IdempotencyKey); resolvedKey != "" {
		headers["Idempotency-Key"] = resolvedKey
	}
	status, rawResp, _, err := c.doAuthorized(ctx, http.MethodPost, endpoint, headers, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	if status >= 400 {
		return nil, parseAPIError(status, rawResp)
	}
	if status == http.StatusAccepted {
		data, err := parseJSONObject(rawResp)
		if err != nil {
			return nil, err
		}
		data["status"] = "accepted"
		return &ConvertResult{Accepted: true, Data: data}, nil
	}
	if params.Raw {
		return &ConvertResult{RawBytes: rawResp}, nil
	}
	data, err := parseJSONObject(rawResp)
	if err != nil {
		return nil, err
	}
	return &ConvertResult{Data: data}, nil
}

// CreateJob queues a conversion job from uploaded file bytes or a remote SourceURL.
func (c *Client) CreateJob(ctx context.Context, params UploadParams) (*JobRef, error) {
	if params.File == nil && params.SourceURL != "" {
		payload := map[string]any{"sourceUrl": params.SourceURL}
		if params.TargetFormat != "" {
			payload["targetFormat"] = params.TargetFormat
		}
		if params.PresetID != "" {
			payload["presetId"] = params.PresetID
		}
		if params.SourceFormat != "" {
			payload["sourceFormat"] = params.SourceFormat
		}
		if params.Options != nil {
			payload["options"] = params.Options
		}
		if params.WebhookURL != "" {
			payload["webhookUrl"] = params.WebhookURL
		}
		if params.WebhookSecret != "" {
			payload["webhookSecret"] = params.WebhookSecret
		}
		headers := map[string]string{}
		if resolvedKey := c.resolveIdempotencyKey(params.IdempotencyKey); resolvedKey != "" {
			headers["Idempotency-Key"] = resolvedKey
		}
		data, err := c.jsonRequest(ctx, http.MethodPost, "/api/v1/jobs", payload, headers)
		if err != nil {
			return nil, err
		}
		return jobRefFromMap(data), nil
	}
	if params.File == nil {
		return nil, errors.New("filefairy: CreateJob requires either File or SourceURL")
	}
	body, contentType, err := buildUploadForm(params)
	if err != nil {
		return nil, err
	}
	headers := map[string]string{"Content-Type": contentType}
	if resolvedKey := c.resolveIdempotencyKey(params.IdempotencyKey); resolvedKey != "" {
		headers["Idempotency-Key"] = resolvedKey
	}
	status, rawResp, _, err := c.doAuthorized(ctx, http.MethodPost, "/api/v1/jobs", headers, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	if status >= 400 {
		return nil, parseAPIError(status, rawResp)
	}
	data, err := parseJSONObject(rawResp)
	if err != nil {
		return nil, err
	}
	return jobRefFromMap(data), nil
}

// CreateGraphJobParams configures CreateGraphJob and CreateNamedTasksJob.
type CreateGraphJobParams struct {
	Graph          map[string]any
	Tasks          map[string]any
	Tag            string
	WebhookURL     string
	WebhookSecret  string
	IdempotencyKey string
}

// CreateGraphJob queues a graph or named-tasks DAG job.
func (c *Client) CreateGraphJob(ctx context.Context, params CreateGraphJobParams) (*JobRef, error) {
	if params.Graph == nil && params.Tasks == nil {
		return nil, errors.New("filefairy: CreateGraphJob requires either Graph or Tasks")
	}
	payload := map[string]any{}
	if params.Graph != nil {
		payload["graph"] = params.Graph
	}
	if params.Tasks != nil {
		payload["tasks"] = params.Tasks
	}
	if params.Tag != "" {
		payload["tag"] = params.Tag
	}
	if params.WebhookURL != "" {
		payload["webhookUrl"] = params.WebhookURL
	}
	if params.WebhookSecret != "" {
		payload["webhookSecret"] = params.WebhookSecret
	}
	headers := map[string]string{}
	if resolvedKey := c.resolveIdempotencyKey(params.IdempotencyKey); resolvedKey != "" {
		headers["Idempotency-Key"] = resolvedKey
	}
	data, err := c.jsonRequest(ctx, http.MethodPost, "/api/v1/jobs", payload, headers)
	if err != nil {
		return nil, err
	}
	return jobRefFromMap(data), nil
}

// CreateNamedTasksJob queues a named-tasks DAG job.
func (c *Client) CreateNamedTasksJob(ctx context.Context, tasks map[string]any, tag, webhookURL, webhookSecret, idempotencyKey string) (*JobRef, error) {
	return c.CreateGraphJob(ctx, CreateGraphJobParams{
		Tasks:          tasks,
		Tag:            tag,
		WebhookURL:     webhookURL,
		WebhookSecret:  webhookSecret,
		IdempotencyKey: idempotencyKey,
	})
}

func (c *Client) GetJob(ctx context.Context, jobID string) (map[string]any, error) {
	return c.jsonRequest(ctx, http.MethodGet, "/api/v1/jobs/"+url.PathEscape(jobID), nil, nil)
}

func (c *Client) ListJobs(ctx context.Context, params *ListJobsParams) (map[string]any, error) {
	endpoint := "/api/v1/jobs"
	if params != nil {
		q := url.Values{}
		if params.Status != "" {
			q.Set("status", params.Status)
		}
		if params.Limit > 0 {
			q.Set("limit", strconv.Itoa(params.Limit))
		}
		if params.Tag != "" {
			q.Set("tag", params.Tag)
		}
		if params.Cursor != "" {
			q.Set("cursor", params.Cursor)
		}
		if encoded := q.Encode(); encoded != "" {
			endpoint += "?" + encoded
		}
	}
	return c.jsonRequest(ctx, http.MethodGet, endpoint, nil, nil)
}

func (c *Client) CancelJob(ctx context.Context, jobID string) (map[string]any, error) {
	return c.jsonRequest(ctx, http.MethodDelete, "/api/v1/jobs/"+url.PathEscape(jobID), nil, nil)
}

// WaitForJobServer waits server-side via GET /api/v1/jobs/{id}/wait.
func (c *Client) WaitForJobServer(ctx context.Context, jobID string, timeoutSeconds int) (map[string]any, error) {
	endpoint := "/api/v1/jobs/" + url.PathEscape(jobID) + "/wait"
	if timeoutSeconds > 0 {
		endpoint += "?timeout=" + strconv.Itoa(timeoutSeconds)
	}
	waitSec := 30
	if timeoutSeconds > 0 {
		waitSec = timeoutSeconds
	}
	reqTimeout := time.Duration(waitSec+10) * time.Second
	if reqTimeout < c.timeout {
		reqTimeout = c.timeout
	}
	waitCtx, cancel := context.WithTimeout(ctx, reqTimeout)
	defer cancel()
	return c.jsonRequestWithClient(waitCtx, c.clientForTimeout(reqTimeout), http.MethodGet, endpoint, nil, nil)
}

// WaitForJob polls GetJob until a terminal status (completed, failed, cancelled) is reached.
func (c *Client) WaitForJob(ctx context.Context, jobID string, opts *WaitForJobOptions) (map[string]any, error) {
	interval := DefaultPollInterval
	waitTimeout := DefaultWaitTimeout
	if opts != nil {
		if opts.Interval > 0 {
			interval = opts.Interval
		}
		if opts.Timeout > 0 {
			waitTimeout = opts.Timeout
		}
	}
	deadline := time.Now().Add(waitTimeout)
	for {
		job, err := c.GetJob(ctx, jobID)
		if err != nil {
			return nil, err
		}
		status, _ := job["status"].(string)
		if _, done := terminalJobStatuses[status]; done {
			return job, nil
		}
		if time.Now().Add(interval).After(deadline) {
			return nil, fmt.Errorf("filefairy: job %s did not finish within %s (status %s)", jobID, waitTimeout, status)
		}
		timer := time.NewTimer(interval)
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil, ctx.Err()
		case <-timer.C:
		}
	}
}

// Download fetches result bytes, sending the Authorization header only when downloadURL shares the base URL origin.
func (c *Client) Download(ctx context.Context, downloadURL string) ([]byte, error) {
	rc, err := c.DownloadStream(ctx, downloadURL)
	if err != nil {
		return nil, err
	}
	defer rc.Close()
	return io.ReadAll(rc)
}

// DownloadStream opens a streaming result response; strips Authorization on cross-origin URLs.
func (c *Client) DownloadStream(ctx context.Context, downloadURL string) (io.ReadCloser, error) {
	target, err := c.resolveURL(downloadURL)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target.String(), nil)
	if err != nil {
		return nil, err
	}
	if normalizeOrigin(target) == c.baseOrigin {
		req.Header.Set("Authorization", c.authorization)
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode >= 400 {
		defer resp.Body.Close()
		errBody, _ := io.ReadAll(resp.Body)
		return nil, parseAPIError(resp.StatusCode, errBody)
	}
	return resp.Body, nil
}

func (c *Client) RotateWebhookSecret(ctx context.Context, params RotateWebhookSecretParams) (map[string]any, error) {
	return c.jsonRequest(ctx, http.MethodPost, "/api/v1/webhooks/secrets/rotate", params, c.idempotencyHeaders(params.IdempotencyKey))
}

func (c *Client) CreateCredential(ctx context.Context, providerType string, credentials map[string]any, name string, ttlSeconds int, idempotencyKey ...string) (map[string]any, error) {
	payload := map[string]any{
		"providerType": providerType,
		"credentials":  credentials,
	}
	if name != "" {
		payload["name"] = name
	}
	if ttlSeconds > 0 {
		payload["ttlSeconds"] = ttlSeconds
	}
	return c.jsonRequest(ctx, http.MethodPost, "/api/v1/storage/credentials", payload, c.idempotencyHeaders(firstString(idempotencyKey)))
}

func (c *Client) ListCredentials(ctx context.Context) (map[string]any, error) {
	return c.jsonRequest(ctx, http.MethodGet, "/api/v1/storage/credentials", nil, nil)
}

func (c *Client) DeleteCredential(ctx context.Context, id string) error {
	return c.deleteRequest(ctx, "/api/v1/storage/credentials/"+url.PathEscape(id))
}

func (c *Client) CreatePreset(ctx context.Context, payload map[string]any, idempotencyKey ...string) (map[string]any, error) {
	return c.jsonRequest(ctx, http.MethodPost, "/api/v1/presets", payload, c.idempotencyHeaders(firstString(idempotencyKey)))
}

func (c *Client) ListPresets(ctx context.Context) (map[string]any, error) {
	return c.jsonRequest(ctx, http.MethodGet, "/api/v1/presets", nil, nil)
}

func (c *Client) GetPreset(ctx context.Context, id string) (map[string]any, error) {
	return c.jsonRequest(ctx, http.MethodGet, "/api/v1/presets/"+url.PathEscape(id), nil, nil)
}

func (c *Client) UpdatePreset(ctx context.Context, id string, payload map[string]any) (map[string]any, error) {
	return c.jsonRequest(ctx, http.MethodPatch, "/api/v1/presets/"+url.PathEscape(id), payload, nil)
}

func (c *Client) DeletePreset(ctx context.Context, id string) error {
	return c.deleteRequest(ctx, "/api/v1/presets/"+url.PathEscape(id))
}

func (c *Client) CreateWatchedSource(ctx context.Context, payload map[string]any, idempotencyKey ...string) (map[string]any, error) {
	return c.jsonRequest(ctx, http.MethodPost, "/api/v1/watched-sources", payload, c.idempotencyHeaders(firstString(idempotencyKey)))
}

func (c *Client) ListWatchedSources(ctx context.Context) (map[string]any, error) {
	return c.jsonRequest(ctx, http.MethodGet, "/api/v1/watched-sources", nil, nil)
}

func (c *Client) GetWatchedSource(ctx context.Context, id string) (map[string]any, error) {
	return c.jsonRequest(ctx, http.MethodGet, "/api/v1/watched-sources/"+url.PathEscape(id), nil, nil)
}

func (c *Client) UpdateWatchedSource(ctx context.Context, id string, payload map[string]any) (map[string]any, error) {
	return c.jsonRequest(ctx, http.MethodPatch, "/api/v1/watched-sources/"+url.PathEscape(id), payload, nil)
}

func (c *Client) DeleteWatchedSource(ctx context.Context, id string) error {
	return c.deleteRequest(ctx, "/api/v1/watched-sources/"+url.PathEscape(id))
}

func (c *Client) PollWatchedSource(ctx context.Context, id string) (map[string]any, error) {
	return c.jsonRequest(ctx, http.MethodPost, "/api/v1/watched-sources/"+url.PathEscape(id)+"/poll", nil, nil)
}

func (c *Client) ListSignedURLs(ctx context.Context) (map[string]any, error) {
	return c.jsonRequest(ctx, http.MethodGet, "/api/v1/signed-urls", nil, nil)
}

func (c *Client) CreateSignedURL(ctx context.Context, payload map[string]any, idempotencyKey ...string) (map[string]any, error) {
	return c.jsonRequest(ctx, http.MethodPost, "/api/v1/signed-urls", payload, c.idempotencyHeaders(firstString(idempotencyKey)))
}

func (c *Client) DeleteSignedURL(ctx context.Context, id string) error {
	return c.deleteRequest(ctx, "/api/v1/signed-urls/"+url.PathEscape(id))
}

func (c *Client) ListSandboxHashes(ctx context.Context) (map[string]any, error) {
	return c.jsonRequest(ctx, http.MethodGet, "/api/v1/sandbox/hashes", nil, nil)
}

func (c *Client) RegisterSandboxHash(ctx context.Context, fileHash, label string, idempotencyKey ...string) (map[string]any, error) {
	payload := map[string]any{"hash": fileHash}
	if label != "" {
		payload["label"] = label
	}
	return c.jsonRequest(ctx, http.MethodPost, "/api/v1/sandbox/hashes", payload, c.idempotencyHeaders(firstString(idempotencyKey)))
}

func (c *Client) DeleteSandboxHash(ctx context.Context, fileHash string) error {
	return c.deleteRequest(ctx, "/api/v1/sandbox/hashes/"+url.PathEscape(fileHash))
}

func (c *Client) ListOCRLanguages(ctx context.Context) (map[string]any, error) {
	return c.jsonRequest(ctx, http.MethodGet, "/api/v1/ocr/languages", nil, nil)
}

// ListFormatsParams filters GET /api/formats by category, source, target, and/or engine.
type ListFormatsParams struct {
	Category string
	Source   string
	Target   string
	Engine   string
}

func (c *Client) ListFormats(ctx context.Context, source, target string) (map[string]any, error) {
	return c.ListFormatsWithOptions(ctx, &ListFormatsParams{Source: source, Target: target})
}

func (c *Client) ListFormatsWithOptions(ctx context.Context, params *ListFormatsParams) (map[string]any, error) {
	endpoint := "/api/formats"
	if params != nil {
		q := url.Values{}
		if params.Category != "" {
			q.Set("category", params.Category)
		}
		if params.Source != "" {
			q.Set("source", params.Source)
		}
		if params.Target != "" {
			q.Set("target", params.Target)
		}
		if params.Engine != "" {
			q.Set("engine", params.Engine)
		}
		if encoded := q.Encode(); encoded != "" {
			endpoint += "?" + encoded
		}
	}
	return c.jsonRequest(ctx, http.MethodGet, endpoint, nil, nil)
}

// ListDLQParams filters GET /api/webhooks/dlq pagination.
type ListDLQParams struct {
	Limit  int
	Offset int
}

// GetUsage returns the account's credits, window limits, and recent charges (GET /api/keys/usage).
func (c *Client) GetUsage(ctx context.Context) (map[string]any, error) {
	return c.jsonRequest(ctx, http.MethodGet, "/api/keys/usage", nil, nil)
}

// ListDLQEntries lists failed webhook deliveries from the account's dead-letter queue (GET /api/webhooks/dlq).
func (c *Client) ListDLQEntries(ctx context.Context, params *ListDLQParams) (map[string]any, error) {
	endpoint := "/api/webhooks/dlq"
	if params != nil {
		if params.Limit < 0 {
			return nil, fmt.Errorf("filefairy: invalid DLQ limit %d", params.Limit)
		}
		if params.Offset < 0 {
			return nil, fmt.Errorf("filefairy: invalid DLQ offset %d", params.Offset)
		}
		q := url.Values{}
		if params.Limit > 0 {
			q.Set("limit", strconv.Itoa(params.Limit))
		}
		if params.Offset > 0 {
			q.Set("offset", strconv.Itoa(params.Offset))
		}
		if encoded := q.Encode(); encoded != "" {
			endpoint += "?" + encoded
		}
	}
	return c.jsonRequest(ctx, http.MethodGet, endpoint, nil, nil)
}

// GetDLQEntry fetches one dead-lettered webhook entry and its delivery attempts (GET /api/webhooks/dlq/{id}).
func (c *Client) GetDLQEntry(ctx context.Context, id string) (map[string]any, error) {
	if strings.TrimSpace(id) == "" {
		return nil, errors.New("filefairy: DLQ entry ID is required")
	}
	return c.jsonRequest(ctx, http.MethodGet, "/api/webhooks/dlq/"+url.PathEscape(id), nil, nil)
}

// ReplayDLQEntry replays one dead-lettered webhook with a fresh signature (POST /api/webhooks/dlq/{id}/replay).
func (c *Client) ReplayDLQEntry(ctx context.Context, id string) (map[string]any, error) {
	if strings.TrimSpace(id) == "" {
		return nil, errors.New("filefairy: DLQ entry ID is required")
	}
	return c.jsonRequest(ctx, http.MethodPost, "/api/webhooks/dlq/"+url.PathEscape(id)+"/replay", nil, nil)
}

// DeleteDLQEntry deletes one dead-lettered webhook entry (DELETE /api/webhooks/dlq/{id}).
func (c *Client) DeleteDLQEntry(ctx context.Context, id string) error {
	if strings.TrimSpace(id) == "" {
		return errors.New("filefairy: DLQ entry ID is required")
	}
	return c.deleteRequest(ctx, "/api/webhooks/dlq/"+url.PathEscape(id))
}

// ClearDLQ purges every dead-lettered webhook entry of the account (DELETE /api/webhooks/dlq).
func (c *Client) ClearDLQ(ctx context.Context) (map[string]any, error) {
	return c.jsonRequest(ctx, http.MethodDelete, "/api/webhooks/dlq", nil, nil)
}

// GetTusUploadOffset queries HEAD /api/v1/uploads/{id} and returns the received byte offset.
func (c *Client) GetTusUploadOffset(ctx context.Context, uploadID string) (int64, error) {
	status, rawResp, hdr, err := c.doAuthorized(ctx, http.MethodHead, "/api/v1/uploads/"+url.PathEscape(uploadID), map[string]string{
		"Tus-Resumable": "1.0.0",
	}, nil)
	if err != nil {
		return 0, err
	}
	if status >= 400 {
		return 0, parseAPIError(status, rawResp)
	}
	rawOff := strings.TrimSpace(hdr.Get("Upload-Offset"))
	off, err := strconv.ParseInt(rawOff, 10, 64)
	if err != nil || off < 0 {
		return 0, fmt.Errorf("filefairy: invalid Upload-Offset header %q", rawOff)
	}
	return off, nil
}

// TerminateTusUpload cancels a resumable TUS upload via DELETE /api/v1/uploads/{id}.
func (c *Client) TerminateTusUpload(ctx context.Context, uploadID string) error {
	status, rawResp, _, err := c.doAuthorized(ctx, http.MethodDelete, "/api/v1/uploads/"+url.PathEscape(uploadID), map[string]string{
		"Tus-Resumable": "1.0.0",
	}, nil)
	if err != nil {
		return err
	}
	if status >= 400 {
		return parseAPIError(status, rawResp)
	}
	return nil
}

// AbortMultipartUpload aborts a direct multipart upload via DELETE /api/v1/uploads/direct/{id}.
func (c *Client) AbortMultipartUpload(ctx context.Context, uploadID string) error {
	return c.deleteRequest(ctx, "/api/v1/uploads/direct/"+url.PathEscape(uploadID))
}

func (c *Client) jsonRequest(ctx context.Context, method, path string, body any, extraHeaders map[string]string) (map[string]any, error) {
	return c.jsonRequestWithClient(ctx, c.httpClient, method, path, body, extraHeaders)
}

func (c *Client) jsonRequestWithClient(ctx context.Context, hc *http.Client, method, path string, body any, extraHeaders map[string]string) (map[string]any, error) {
	headers := map[string]string{}
	for k, v := range extraHeaders {
		headers[k] = v
	}
	var reader io.Reader
	if body != nil {
		encoded, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		headers["Content-Type"] = "application/json"
		reader = bytes.NewReader(encoded)
	}
	status, rawResp, _, err := c.doAuthorizedWithClient(ctx, hc, method, path, headers, reader)
	if err != nil {
		return nil, err
	}
	if status >= 400 {
		return nil, parseAPIError(status, rawResp)
	}
	return parseJSONObject(rawResp)
}

func (c *Client) deleteRequest(ctx context.Context, path string) error {
	status, rawResp, _, err := c.doAuthorized(ctx, http.MethodDelete, path, nil, nil)
	if err != nil {
		return err
	}
	if status >= 400 {
		return parseAPIError(status, rawResp)
	}
	return nil
}

func (c *Client) clientForTimeout(reqTimeout time.Duration) *http.Client {
	if c.httpClient.Timeout > 0 && reqTimeout > c.httpClient.Timeout {
		hc := *c.httpClient
		hc.Timeout = reqTimeout
		return &hc
	}
	return c.httpClient
}

func (c *Client) doAuthorized(ctx context.Context, method, path string, headers map[string]string, body io.Reader) (int, []byte, http.Header, error) {
	return c.doAuthorizedWithClient(ctx, c.httpClient, method, path, headers, body)
}

func firstString(values []string) string {
	if len(values) == 0 {
		return ""
	}
	return values[0]
}

func generateIdempotencyKey() string {
	var buf [16]byte
	if _, err := rand.Read(buf[:]); err == nil {
		return hex.EncodeToString(buf[:])
	}
	return fmt.Sprintf("idem_%d", time.Now().UnixNano())
}

func (c *Client) resolveIdempotencyKey(explicit string) string {
	trimmed := strings.TrimSpace(explicit)
	if trimmed != "" {
		return trimmed
	}
	if c.autoIdempotencyKey {
		return generateIdempotencyKey()
	}
	return ""
}

func (c *Client) idempotencyHeaders(explicit string) map[string]string {
	key := c.resolveIdempotencyKey(explicit)
	if key == "" {
		return nil
	}
	return map[string]string{"Idempotency-Key": key}
}

func (c *Client) parseRetryAfter(header http.Header, attempt int) time.Duration {
	if header != nil {
		raw := strings.TrimSpace(header.Get("Retry-After"))
		if raw != "" {
			if secs, err := strconv.Atoi(raw); err == nil {
				if secs < 0 {
					secs = 0
				}
				d := time.Duration(secs) * time.Second
				if d > MaxRetryDelay {
					return MaxRetryDelay
				}
				return d
			}
			if parsed, err := http.ParseTime(raw); err == nil {
				d := time.Until(parsed)
				if d < 0 {
					d = 0
				}
				if d > MaxRetryDelay {
					return MaxRetryDelay
				}
				return d
			}
		}
	}
	shift := attempt
	if shift > 10 {
		shift = 10
	}
	d := c.retryBaseDelay * time.Duration(1<<shift)
	if d > MaxRetryDelay {
		return MaxRetryDelay
	}
	return d
}

func (c *Client) doAuthorizedWithClient(ctx context.Context, hc *http.Client, method, path string, headers map[string]string, body io.Reader) (int, []byte, http.Header, error) {
	target, err := c.resolveURL(path)
	if err != nil {
		return 0, nil, nil, err
	}
	hasIdempotency := headers != nil && strings.TrimSpace(headers["Idempotency-Key"]) != ""
	retryable := c.maxRetries > 0 && (strings.EqualFold(method, http.MethodGet) || hasIdempotency)
	var bodyBytes []byte
	if body != nil && retryable {
		bodyBytes, err = io.ReadAll(body)
		if err != nil {
			return 0, nil, nil, err
		}
	}
	attempts := 1
	if retryable {
		attempts = c.maxRetries + 1
	}
	for attempt := 0; attempt < attempts; attempt++ {
		var reqBody io.Reader
		if retryable && body != nil {
			reqBody = bytes.NewReader(bodyBytes)
		} else {
			reqBody = body
		}
		req, err := http.NewRequestWithContext(ctx, method, target.String(), reqBody)
		if err != nil {
			return 0, nil, nil, err
		}
		req.Header.Set("Authorization", c.authorization)
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		resp, err := hc.Do(req)
		if err != nil {
			if !retryable || attempt+1 >= attempts || ctx.Err() != nil {
				return 0, nil, nil, err
			}
			delay := c.parseRetryAfter(nil, attempt)
			if delay > 0 {
				select {
				case <-ctx.Done():
					return 0, nil, nil, ctx.Err()
				case <-time.After(delay):
				}
			}
			continue
		}
		rawResp, readErr := io.ReadAll(resp.Body)
		resp.Body.Close()
		c.lastIdempotentReplayed.Store(strings.EqualFold(strings.TrimSpace(resp.Header.Get("Idempotent-Replayed")), "true"))
		if readErr != nil {
			if !retryable || attempt+1 >= attempts || ctx.Err() != nil {
				return resp.StatusCode, nil, resp.Header, readErr
			}
			delay := c.parseRetryAfter(nil, attempt)
			if delay > 0 {
				select {
				case <-ctx.Done():
					return 0, nil, nil, ctx.Err()
				case <-time.After(delay):
				}
			}
			continue
		}
		_, isRetryableStatus := retryableHTTPStatuses[resp.StatusCode]
		if !retryable || resp.StatusCode < 400 || !isRetryableStatus || attempt+1 >= attempts {
			return resp.StatusCode, rawResp, resp.Header, nil
		}
		delay := c.parseRetryAfter(resp.Header, attempt)
		if delay > 0 {
			select {
			case <-ctx.Done():
				return 0, nil, nil, ctx.Err()
			case <-time.After(delay):
			}
		}
	}
	return 0, nil, nil, errors.New("filefairy: unreachable retry exit")
}

func (c *Client) resolveURL(pathOrURL string) (*url.URL, error) {
	trimmed := strings.TrimSpace(pathOrURL)
	lower := strings.ToLower(trimmed)
	if strings.HasPrefix(lower, "http://") || strings.HasPrefix(lower, "https://") {
		return url.Parse(trimmed)
	}
	if strings.HasPrefix(trimmed, "//") {
		return url.Parse(c.baseURI.Scheme + ":" + trimmed)
	}
	if !strings.HasPrefix(trimmed, "/") {
		trimmed = "/" + trimmed
	}
	return url.Parse(c.baseURL + trimmed)
}

func normalizeOrigin(u *url.URL) string {
	scheme := strings.ToLower(u.Scheme)
	host := strings.ToLower(u.Hostname())
	port := u.Port()
	if port == "" {
		switch scheme {
		case "https":
			port = "443"
		case "http":
			port = "80"
		}
	}
	return scheme + "://" + host + ":" + port
}

func parseJSONObject(raw []byte) (map[string]any, error) {
	if len(bytes.TrimSpace(raw)) == 0 {
		return map[string]any{}, nil
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, err
	}
	if out == nil {
		return nil, errors.New("filefairy: expected JSON object response")
	}
	return out, nil
}

func parseAPIError(status int, raw []byte) error {
	var problem ProblemDetails
	if len(raw) > 0 && json.Unmarshal(raw, &problem) == nil && (problem.Detail != "" || problem.Title != "" || problem.Type != "" || problem.Status != 0) {
		return &APIError{Status: status, Problem: &problem}
	}
	return &APIError{Status: status}
}

func jobRefFromMap(data map[string]any) *JobRef {
	jobID, _ := data["jobId"].(string)
	statusURL, _ := data["statusUrl"].(string)
	return &JobRef{JobID: jobID, StatusURL: statusURL, Raw: data}
}
