// Package goaccess verifies Cloudflare Access JWT assertions in Go VPS services using only the Go standard
// library (crypto/rsa, crypto/sha256, encoding/base64, encoding/json, net/http).
//
// Its Python twin is packages/py-access; both run the same shared test vectors in
// packages/py-access/testdata/access-cases.json.
package goaccess

import (
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"math"
	"math/big"
	"net/http"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"
)

// Caller selects which Cloudflare Access token shape a verifier admits.
type Caller string

const (
	CallerService  Caller = "service"
	CallerIdentity Caller = "identity"

	MaxAssertionBytes = 16384
	LeewaySeconds     = 60
	MaxPolicyBytes    = 1024
	maxJWKSBytes      = 1 << 20
	jwksTimeout       = 5 * time.Second
	jwksCacheTTL      = 5 * time.Minute
	jwksRefreshFloor  = 10 * time.Second
)

var (
	// ErrInvalidAccessToken indicates the assertion does not admit this caller. Never carries token or claim data.
	ErrInvalidAccessToken = errors.New("invalid access token")
	// ErrAccessKeysUnavailable indicates the issuer's signing keys could not be fetched.
	ErrAccessKeysUnavailable = errors.New("access keys unavailable")

	issuerPattern       = regexp.MustCompile(`\Ahttps://[a-z0-9][a-z0-9-]*\.cloudflareaccess\.com\z`)
	audiencePattern     = regexp.MustCompile(`\A[0-9a-f]{64}\z`)
	clientDigestPattern = regexp.MustCompile(`\A[0-9a-f]{64}\z`)
)

// KeyFetcher fetches a map of kid -> *rsa.PublicKey from an Access JWKS endpoint.
type KeyFetcher func(certsURL string) (map[string]*rsa.PublicKey, error)

// Options configures optional hooks (clock and key fetcher) on a Verifier.
type Options struct {
	ClientDigest string
	HasDigest    bool
	Now          func() time.Time
	FetchKeys    KeyFetcher
}

// Verifier checks RS256 Cloudflare Access assertions against one fixed issuer, audience and caller shape.
type Verifier struct {
	Issuer       string
	Audience     string
	Caller       Caller
	ClientDigest string

	certsURL  string
	now       func() time.Time
	fetchKeys KeyFetcher

	mu         sync.RWMutex
	keys       map[string]*rsa.PublicKey
	fetchedAt  time.Time
	hasFetched bool
	httpClient *http.Client
}

// NewVerifier validates policy parameters and constructs a Verifier with a cached rotating JWKS fetcher.
func NewVerifier(issuer, audience string, caller Caller, opts Options) (*Verifier, error) {
	if !issuerPattern.MatchString(issuer) {
		return nil, errors.New("Invalid Access issuer")
	}
	if !audiencePattern.MatchString(audience) {
		return nil, errors.New("Invalid Access audience")
	}
	if caller != CallerService && caller != CallerIdentity {
		return nil, errors.New("Invalid Access caller")
	}
	if opts.HasDigest || opts.ClientDigest != "" {
		if caller != CallerService || !clientDigestPattern.MatchString(opts.ClientDigest) {
			return nil, errors.New("Invalid Access client digest")
		}
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	v := &Verifier{
		Issuer:       issuer,
		Audience:     audience,
		Caller:       caller,
		ClientDigest: opts.ClientDigest,
		certsURL:     issuer + "/cdn-cgi/access/certs",
		now:          nowFn,
		httpClient: &http.Client{
			Timeout: jwksTimeout,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}
	if opts.FetchKeys != nil {
		v.fetchKeys = opts.FetchKeys
	} else {
		v.fetchKeys = v.fetchJWKS
	}
	return v, nil
}

// PolicyVerifier reads a baked policy JSON file (at most MaxPolicyBytes) and returns its Verifier, or (nil, false)
// when absent, oversized or invalid.
func PolicyVerifier(path string, caller Caller) (*Verifier, bool) {
	f, err := os.Open(path)
	if err != nil {
		return nil, false
	}
	defer f.Close()
	body, err := io.ReadAll(io.LimitReader(f, MaxPolicyBytes+1))
	if err != nil || len(body) > MaxPolicyBytes {
		return nil, false
	}
	var raw map[string]any
	if err := json.Unmarshal(body, &raw); err != nil {
		return nil, false
	}
	issuer, ok1 := raw["access_issuer"].(string)
	audience, ok2 := raw["access_audience"].(string)
	if !ok1 || !ok2 {
		return nil, false
	}
	opts := Options{}
	if rawDigest, present := raw["access_client_digest"]; present && rawDigest != nil {
		digest, ok := rawDigest.(string)
		if !ok {
			return nil, false
		}
		opts.ClientDigest = digest
		opts.HasDigest = true
	}
	v, err := NewVerifier(issuer, audience, caller, opts)
	if err != nil {
		return nil, false
	}
	return v, true
}

// Verify checks the RS256 signature, registered lifetime/issuer/audience claims and caller shape.
func (v *Verifier) Verify(assertion string) error {
	if assertion == "" || len(assertion) > MaxAssertionBytes {
		return ErrInvalidAccessToken
	}
	parts := strings.Split(assertion, ".")
	if len(parts) != 3 {
		return ErrInvalidAccessToken
	}
	kid, err := parseHeaderKID(parts[0])
	if err != nil {
		return ErrInvalidAccessToken
	}
	key, err := v.resolveKey(kid)
	if err != nil {
		return err
	}
	sig, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return ErrInvalidAccessToken
	}
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if err := rsa.VerifyPKCS1v15(key, crypto.SHA256, digest[:], sig); err != nil {
		return ErrInvalidAccessToken
	}
	payloadBytes, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return ErrInvalidAccessToken
	}
	var claims map[string]any
	if err := json.Unmarshal(payloadBytes, &claims); err != nil {
		return ErrInvalidAccessToken
	}
	return v.verifyClaims(claims)
}

func parseHeaderKID(encoded string) (string, error) {
	raw, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil {
		return "", ErrInvalidAccessToken
	}
	var hdr map[string]any
	if err := json.Unmarshal(raw, &hdr); err != nil {
		return "", ErrInvalidAccessToken
	}
	alg, _ := hdr["alg"].(string)
	kid, _ := hdr["kid"].(string)
	if alg != "RS256" || strings.TrimSpace(kid) == "" {
		return "", ErrInvalidAccessToken
	}
	return kid, nil
}

func (v *Verifier) resolveKey(kid string) (*rsa.PublicKey, error) {
	now := v.now()
	v.mu.RLock()
	if v.hasFetched && now.Sub(v.fetchedAt) < jwksCacheTTL {
		if k, ok := v.keys[kid]; ok {
			v.mu.RUnlock()
			return k, nil
		}
		if now.Sub(v.fetchedAt) < jwksRefreshFloor {
			v.mu.RUnlock()
			return nil, ErrInvalidAccessToken
		}
	}
	v.mu.RUnlock()

	v.mu.Lock()
	defer v.mu.Unlock()
	now = v.now()
	if v.hasFetched && now.Sub(v.fetchedAt) < jwksCacheTTL {
		if k, ok := v.keys[kid]; ok {
			return k, nil
		}
		if now.Sub(v.fetchedAt) < jwksRefreshFloor {
			return nil, ErrInvalidAccessToken
		}
	}
	keys, err := v.fetchKeys(v.certsURL)
	if err != nil {
		return nil, ErrAccessKeysUnavailable
	}
	v.keys = keys
	v.fetchedAt = now
	v.hasFetched = true
	k, ok := v.keys[kid]
	if !ok {
		return nil, ErrInvalidAccessToken
	}
	return k, nil
}

func (v *Verifier) fetchJWKS(certsURL string) (map[string]*rsa.PublicKey, error) {
	resp, err := v.httpClient.Get(certsURL)
	if err != nil {
		return nil, ErrAccessKeysUnavailable
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, ErrAccessKeysUnavailable
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxJWKSBytes+1))
	if err != nil || len(body) > maxJWKSBytes {
		return nil, ErrAccessKeysUnavailable
	}
	return ParseJWKS(body)
}

type jwksDoc struct {
	Keys []jwkEntry `json:"keys"`
}

type jwkEntry struct {
	Kty string `json:"kty"`
	Kid string `json:"kid"`
	N   string `json:"n"`
	E   string `json:"e"`
}

// ParseJWKS parses a Cloudflare Access JWKS JSON document into a kid -> RSA public key map.
func ParseJWKS(data []byte) (map[string]*rsa.PublicKey, error) {
	var doc jwksDoc
	if err := json.Unmarshal(data, &doc); err != nil {
		return nil, ErrAccessKeysUnavailable
	}
	out := make(map[string]*rsa.PublicKey, len(doc.Keys))
	for _, entry := range doc.Keys {
		if entry.Kty != "RSA" || strings.TrimSpace(entry.Kid) == "" {
			continue
		}
		nBytes, err := base64.RawURLEncoding.DecodeString(entry.N)
		if err != nil || len(nBytes) == 0 {
			continue
		}
		eBytes, err := base64.RawURLEncoding.DecodeString(entry.E)
		if err != nil || len(eBytes) == 0 {
			continue
		}
		eVal := new(big.Int).SetBytes(eBytes)
		if !eVal.IsInt64() || eVal.Int64() < 3 || eVal.Int64() > math.MaxInt32 {
			continue
		}
		out[entry.Kid] = &rsa.PublicKey{
			N: new(big.Int).SetBytes(nBytes),
			E: int(eVal.Int64()),
		}
	}
	return out, nil
}

func (v *Verifier) verifyClaims(claims map[string]any) error {
	iss, _ := claims["iss"].(string)
	if iss != v.Issuer {
		return ErrInvalidAccessToken
	}
	if !matchesAudience(claims["aud"], v.Audience) {
		return ErrInvalidAccessToken
	}
	typ, _ := claims["type"].(string)
	if typ != "app" {
		return ErrInvalidAccessToken
	}
	now := float64(v.now().Unix())
	exp, ok := finiteNumber(claims["exp"])
	if !ok || now > exp+LeewaySeconds {
		return ErrInvalidAccessToken
	}
	iat, ok := finiteNumber(claims["iat"])
	if !ok || iat > now+LeewaySeconds {
		return ErrInvalidAccessToken
	}
	if rawNbf, exists := claims["nbf"]; exists {
		nbf, ok := finiteNumber(rawNbf)
		if !ok || nbf > now+LeewaySeconds {
			return ErrInvalidAccessToken
		}
	}
	if !v.matchesShape(claims) {
		return ErrInvalidAccessToken
	}
	return nil
}

func matchesAudience(raw any, want string) bool {
	switch aud := raw.(type) {
	case string:
		return aud == want
	case []any:
		for _, item := range aud {
			if s, ok := item.(string); ok && s == want {
				return true
			}
		}
		return false
	default:
		return false
	}
}

func finiteNumber(raw any) (float64, bool) {
	v, ok := raw.(float64)
	if !ok || math.IsNaN(v) || math.IsInf(v, 0) {
		return 0, false
	}
	return v, true
}

func nonBlankString(raw any) (string, bool) {
	s, ok := raw.(string)
	if !ok || strings.TrimSpace(s) == "" {
		return "", false
	}
	return s, true
}

func (v *Verifier) matchesShape(claims map[string]any) bool {
	if v.Caller == CallerService {
		sub, ok := claims["sub"].(string)
		if !ok || sub != "" {
			return false
		}
		cn, ok := nonBlankString(claims["common_name"])
		if !ok {
			return false
		}
		if v.ClientDigest == "" {
			return true
		}
		sum := sha256.Sum256([]byte(cn))
		got := hex.EncodeToString(sum[:])
		return subtle.ConstantTimeCompare([]byte(got), []byte(v.ClientDigest)) == 1
	}
	if _, ok := nonBlankString(claims["sub"]); !ok {
		return false
	}
	if _, ok := nonBlankString(claims["email"]); !ok {
		return false
	}
	if cn, exists := claims["common_name"]; exists && cn != nil {
		if s, ok := cn.(string); !ok || s != "" {
			return false
		}
	}
	return true
}
