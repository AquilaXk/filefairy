package filefairy

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// SignURLParams configures local HMAC-SHA256 Signed URL generation.
type SignURLParams struct {
	BaseID   string
	Secret   string
	Job      any
	BaseURL  string
	CacheKey string
	Exp      string
	Inline   bool
}

// SignURLResult holds the locally signed URL and metadata.
type SignURLResult struct {
	URL       string `json:"url"`
	BaseID    string `json:"baseId"`
	Signature string `json:"signature"`
	CacheKey  string `json:"cacheKey,omitempty"`
	Exp       *int64 `json:"exp,omitempty"`
}

// VerifyWebhookOptions configures VerifyWebhookSignature.
// Set Tolerance (pointer) or ZeroTolerance=true to enforce an exact 0-second tolerance window;
// leaving both unset with ToleranceSeconds==0 defaults to 300 seconds.
type VerifyWebhookOptions struct {
	ToleranceSeconds int64
	Tolerance        *int64
	ZeroTolerance    bool
	DeliveryID       string
	WebhookID        string
}

// SignURL computes a FileFairy Signed URL locally with HMAC-SHA256 without transmitting the signing secret.
func SignURL(params SignURLParams) (*SignURLResult, error) {
	if params.BaseID == "" {
		return nil, errors.New("filefairy: SignURL requires BaseID")
	}
	if params.Secret == "" {
		return nil, errors.New("filefairy: SignURL requires Secret")
	}
	if params.Job == nil {
		return nil, errors.New("filefairy: SignURL requires Job")
	}
	baseURL := params.BaseURL
	if baseURL == "" {
		baseURL = DefaultBaseURL
	}
	cleanBase := strings.TrimRight(strings.TrimSpace(baseURL), "/")

	var jobJSON string
	if s, ok := params.Job.(string); ok {
		jobJSON = s
	} else {
		encoded, err := json.Marshal(params.Job)
		if err != nil {
			return nil, err
		}
		jobJSON = string(encoded)
	}
	rawJobParam := base64.RawURLEncoding.EncodeToString([]byte(jobJSON))

	if params.Exp != "" && !isASCIIDigits(params.Exp) {
		return nil, errors.New("filefairy: SignURL Exp must be a non-negative Unix epoch timestamp in seconds")
	}
	canonical := params.BaseID + "\n" + rawJobParam + "\n" + params.CacheKey
	if params.Exp != "" {
		canonical += "\n" + params.Exp
	}
	mac := hmac.New(sha256.New, []byte(params.Secret))
	mac.Write([]byte(canonical))
	signature := hex.EncodeToString(mac.Sum(nil))

	q := url.Values{}
	q.Set("job", rawJobParam)
	q.Set("s", signature)
	if params.CacheKey != "" {
		q.Set("cache_key", params.CacheKey)
	}
	if params.Exp != "" {
		q.Set("exp", params.Exp)
	}
	if params.Inline {
		q.Set("inline", "1")
	}
	signedURL := cleanBase + "/api/v1/signed-urls/" + url.PathEscape(params.BaseID) + "/run?" + q.Encode()
	res := &SignURLResult{
		URL:       signedURL,
		BaseID:    params.BaseID,
		Signature: signature,
		CacheKey:  params.CacheKey,
	}
	if params.Exp != "" {
		expVal, err := strconv.ParseInt(params.Exp, 10, 64)
		if err != nil {
			return nil, err
		}
		res.Exp = &expVal
	}
	return res, nil
}

// VerifyWebhookSignature verifies Standard Webhooks (v1,<base64>) and legacy hex HMAC-SHA256 webhook signatures.
// For a standard `whsec_` secret the HMAC key is the base64-decoded bytes after the prefix; legacy values without
// that encoding use their exact UTF-8 bytes.
func VerifyWebhookSignature(payload, signature string, timestamp int64, secret string, opts *VerifyWebhookOptions) bool {
	if secret == "" {
		return false
	}
	tolerance := int64(300)
	deliveryID := ""
	if opts != nil {
		if opts.Tolerance != nil {
			if *opts.Tolerance < 0 {
				return false
			}
			tolerance = *opts.Tolerance
		} else if opts.ZeroTolerance {
			tolerance = 0
		} else if opts.ToleranceSeconds < 0 {
			return false
		} else if opts.ToleranceSeconds > 0 {
			tolerance = opts.ToleranceSeconds
		}
		if opts.DeliveryID != "" {
			deliveryID = opts.DeliveryID
		} else if opts.WebhookID != "" {
			deliveryID = opts.WebhookID
		}
	}
	now := time.Now().Unix()
	var diff uint64
	if now >= timestamp {
		diff = uint64(now) - uint64(timestamp)
	} else {
		diff = uint64(timestamp) - uint64(now)
	}
	if diff > uint64(tolerance) {
		return false
	}

	trimmed := strings.TrimSpace(signature)
	tokens := strings.Fields(trimmed)
	isStandard := deliveryID != ""
	if !isStandard {
		for _, tok := range tokens {
			if strings.HasPrefix(tok, "v1,") {
				isStandard = true
				break
			}
		}
	}

	key := webhookSigningKey(secret)
	if isStandard {
		if deliveryID == "" {
			return false
		}
		mac := hmac.New(sha256.New, key)
		mac.Write([]byte(deliveryID + "." + strconv.FormatInt(timestamp, 10) + "." + payload))
		expected := []byte("v1," + base64.StdEncoding.EncodeToString(mac.Sum(nil)))
		matched := false
		for _, tok := range tokens {
			if hmac.Equal([]byte(tok), expected) {
				matched = true
			}
		}
		return matched
	}

	cleanSig := strings.TrimSpace(strings.TrimPrefix(trimmed, "sha256="))
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(strconv.FormatInt(timestamp, 10) + "." + payload))
	expectedHex := []byte(hex.EncodeToString(mac.Sum(nil)))
	return hmac.Equal([]byte(cleanSig), expectedHex)
}

func webhookSigningKey(secret string) []byte {
	trimmed := strings.TrimSpace(secret)
	if strings.HasPrefix(trimmed, "whsec_") {
		encoded := strings.TrimPrefix(trimmed, "whsec_")
		if len(encoded) > 0 && len(encoded)%4 == 0 && !strings.ContainsAny(encoded, "_-") {
			if decoded, err := base64.StdEncoding.DecodeString(encoded); err == nil && len(decoded) >= 24 && len(decoded) <= 64 {
				return decoded
			}
		}
	}
	return []byte(secret)
}

func isASCIIDigits(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}
