// Package auth implements dual-ingress authentication: Cloudflare Access JWT (public) and constant-time Bearer token
// isolation mapping each `kv_<secret>` strictly to one server-owned namespace.
package auth

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"regexp"
	"strings"

	"github.com/ziyixi/todofy/kv-store/go/engine"
	goaccess "github.com/ziyixi/todofy/packages/go-access"
)

const (
	TokenPrefix           = "kv_"
	kvBearerInfoPrefix    = "todofy kv-store bearer v1:"
	PrimaryBuildInfoPath  = "/opt/kv-store/build-info.json"
	FallbackBuildInfoPath = "/opt/kv-store/app/kv_store/build-info.json"
)

var (
	namespacePattern = regexp.MustCompile(`\A[a-z][a-z0-9_-]{0,63}\z`)
	sha256Pattern    = regexp.MustCompile(`\A[0-9a-f]{64}\z`)
	reportKeyPattern = regexp.MustCompile(`\A[0-9a-fA-F]{64}\z`)
	sourceSHAPattern = regexp.MustCompile(`\A[0-9a-f]{40}\z`)
)

// DeriveNamespaceToken deterministically derives a single-namespace Bearer token (`kv_<64-hex>`) via RFC 5869 HKDF-SHA256.
func DeriveNamespaceToken(reportKey, namespace string) (string, error) {
	if !reportKeyPattern.MatchString(reportKey) {
		return "", errors.New("report_key_invalid")
	}
	if !namespacePattern.MatchString(namespace) {
		return "", fmt.Errorf("Invalid namespace: %q", namespace)
	}
	keyBytes, err := hex.DecodeString(reportKey)
	if err != nil {
		return "", errors.New("report_key_invalid")
	}
	extract := hmac.New(sha256.New, make([]byte, 32))
	extract.Write(keyBytes)
	prk := extract.Sum(nil)

	expand := hmac.New(sha256.New, prk)
	expand.Write([]byte(kvBearerInfoPrefix))
	expand.Write([]byte(namespace))
	expand.Write([]byte{0x01})
	okm := expand.Sum(nil)
	return TokenPrefix + hex.EncodeToString(okm), nil
}

// NamespaceGrant configures accepted SHA-256 token digests and an optional byte quota for one namespace.
type NamespaceGrant struct {
	Namespace     string
	TokenSHA256s  []string
	QuotaBytes    int64
	HasQuotaBytes bool
}

type digestPair struct {
	digest    string
	namespace string
}

// TokenPolicy verifies `Bearer kv_<token>` in constant time across all configured digests.
type TokenPolicy struct {
	pairs  []digestPair
	Quotas map[string]int64
}

// NewTokenPolicy validates grants and constructs a TokenPolicy.
func NewTokenPolicy(grants []NamespaceGrant) (*TokenPolicy, error) {
	p := &TokenPolicy{
		Quotas: make(map[string]int64),
	}
	seen := make(map[string]bool)
	for _, grant := range grants {
		if !namespacePattern.MatchString(grant.Namespace) {
			return nil, fmt.Errorf("Invalid namespace: %q", grant.Namespace)
		}
		if grant.HasQuotaBytes {
			p.Quotas[grant.Namespace] = grant.QuotaBytes
		}
		for _, digest := range grant.TokenSHA256s {
			norm := strings.ToLower(digest)
			if !sha256Pattern.MatchString(norm) {
				return nil, fmt.Errorf("Invalid token SHA-256 for namespace %q", grant.Namespace)
			}
			if seen[norm] {
				return nil, errors.New("Duplicate token SHA-256 across namespaces")
			}
			seen[norm] = true
			p.pairs = append(p.pairs, digestPair{digest: norm, namespace: grant.Namespace})
		}
	}
	return p, nil
}

type policyDoc struct {
	Namespaces map[string]json.RawMessage `json:"namespaces"`
}

type nsPolicyEntry struct {
	TokenSHA256  string   `json:"token_sha256"`
	TokenSHA256s []string `json:"token_sha256s"`
	QuotaBytes   *int64   `json:"quota_bytes"`
}

// PolicyFromJSON parses a JSON object with a `"namespaces"` mapping into a TokenPolicy.
func PolicyFromJSON(raw []byte) (*TokenPolicy, error) {
	var top map[string]json.RawMessage
	if err := json.Unmarshal(raw, &top); err != nil {
		return nil, err
	}
	nsRaw, ok := top["namespaces"]
	if !ok {
		return nil, errors.New("Token policy must be a JSON object with a 'namespaces' mapping")
	}
	var doc policyDoc
	doc.Namespaces = make(map[string]json.RawMessage)
	if err := json.Unmarshal(nsRaw, &doc.Namespaces); err != nil || doc.Namespaces == nil {
		return nil, errors.New("Token policy must be a JSON object with a 'namespaces' mapping")
	}
	grants := make([]NamespaceGrant, 0, len(doc.Namespaces))
	for ns, cfgRaw := range doc.Namespaces {
		var cfg nsPolicyEntry
		if err := json.Unmarshal(cfgRaw, &cfg); err != nil {
			return nil, fmt.Errorf("Invalid namespace config for %q", ns)
		}
		var digests []string
		if cfg.TokenSHA256 != "" {
			digests = append(digests, cfg.TokenSHA256)
		}
		for _, item := range cfg.TokenSHA256s {
			if item != "" {
				digests = append(digests, item)
			}
		}
		if len(digests) == 0 {
			return nil, fmt.Errorf("Namespace %q has no token_sha256", ns)
		}
		g := NamespaceGrant{Namespace: ns, TokenSHA256s: digests}
		if cfg.QuotaBytes != nil {
			g.QuotaBytes = *cfg.QuotaBytes
			g.HasQuotaBytes = true
		}
		grants = append(grants, g)
	}
	return NewTokenPolicy(grants)
}

// PolicyFromFile reads a JSON policy file from disk.
func PolicyFromFile(path string) (*TokenPolicy, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	return PolicyFromJSON(raw)
}

// PolicyFromDerivedNamespaces builds a TokenPolicy with HKDF-SHA256 tokens derived from reportKey (and optional previous).
func PolicyFromDerivedNamespaces(
	reportKey string,
	namespaces []string,
	previousReportKey string,
	quotas map[string]int64,
) (*TokenPolicy, error) {
	prev := strings.TrimSpace(previousReportKey)
	usePrev := prev != "" && prev != reportKey
	seen := make(map[string]bool)
	grants := make([]NamespaceGrant, 0, len(namespaces))
	for _, raw := range namespaces {
		ns := strings.TrimSpace(raw)
		if ns == "" || seen[ns] {
			continue
		}
		seen[ns] = true
		token, err := DeriveNamespaceToken(reportKey, ns)
		if err != nil {
			return nil, err
		}
		sum := sha256.Sum256([]byte(token))
		digests := []string{hex.EncodeToString(sum[:])}
		if usePrev {
			prevTok, err := DeriveNamespaceToken(prev, ns)
			if err != nil {
				return nil, err
			}
			prevSum := sha256.Sum256([]byte(prevTok))
			prevDigest := hex.EncodeToString(prevSum[:])
			if prevDigest != digests[0] {
				digests = append(digests, prevDigest)
			}
		}
		g := NamespaceGrant{Namespace: ns, TokenSHA256s: digests}
		if quotas != nil {
			if q, ok := quotas[ns]; ok {
				g.QuotaBytes = q
				g.HasQuotaBytes = true
			}
		}
		grants = append(grants, g)
	}
	if len(grants) == 0 {
		return nil, errors.New("No namespaces configured for derived token policy")
	}
	return NewTokenPolicy(grants)
}

// AuthenticateBearer verifies `Bearer kv_<token>` in constant time across every configured digest and returns namespace.
func (p *TokenPolicy) AuthenticateBearer(authorization string) (string, *engine.KvError) {
	if authorization == "" {
		return "", engine.NewKvError("UNAUTHENTICATED", "KV_AUTH_REQUIRED", "Bearer token required")
	}
	scheme, rest, found := strings.Cut(authorization, " ")
	if !found || !strings.EqualFold(scheme, "bearer") {
		return "", engine.NewKvError("UNAUTHENTICATED", "KV_AUTH_INVALID", "Use Bearer authentication")
	}
	token := strings.TrimSpace(rest)
	if !strings.HasPrefix(token, TokenPrefix) || len(token) < len(TokenPrefix)+16 {
		return "", engine.NewKvError("UNAUTHENTICATED", "KV_AUTH_INVALID", "Invalid KV token format")
	}
	sum := sha256.Sum256([]byte(token))
	candidate := hex.EncodeToString(sum[:])
	matched := ""
	// Compare every configured digest to avoid leaking namespace existence via timing.
	for _, pair := range p.pairs {
		if subtle.ConstantTimeCompare([]byte(candidate), []byte(pair.digest)) == 1 {
			matched = pair.namespace
		}
	}
	if matched == "" {
		return "", engine.NewKvError("UNAUTHENTICATED", "KV_AUTH_INVALID", "Invalid KV token")
	}
	return matched, nil
}

// ResolveBuildInfoPath locates the baked build-info.json file.
func ResolveBuildInfoPath() string {
	if env := strings.TrimSpace(os.Getenv("KV_BUILD_INFO_FILE")); env != "" {
		return env
	}
	if _, err := os.Stat(PrimaryBuildInfoPath); err == nil {
		return PrimaryBuildInfoPath
	}
	return FallbackBuildInfoPath
}

// BakedSourceSHA reads source_sha from build-info.json, returning "" if absent or malformed.
func BakedSourceSHA(infoFile string) string {
	if infoFile == "" {
		infoFile = ResolveBuildInfoPath()
	}
	raw, err := os.ReadFile(infoFile)
	if err != nil {
		return ""
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return ""
	}
	sha, ok := doc["source_sha"].(string)
	if !ok || !sourceSHAPattern.MatchString(sha) {
		return ""
	}
	return sha
}

// BakedAccessVerifier loads the service-token Access verifier from build-info.json.
func BakedAccessVerifier(infoFile string) (*goaccess.Verifier, *engine.KvError) {
	if infoFile == "" {
		infoFile = ResolveBuildInfoPath()
	}
	v, ok := goaccess.PolicyVerifier(infoFile, goaccess.CallerService)
	if !ok {
		return nil, engine.NewKvError("UNAVAILABLE", "KV_ACCESS_NOT_CONFIGURED", "Public Access policy is not configured")
	}
	return v, nil
}
