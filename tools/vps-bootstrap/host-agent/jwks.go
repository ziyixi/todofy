package main

import (
	"context"
	"crypto/rsa"
	"net/http"
	"time"
)

// GitHub's key set (contract "Token" check 3; fixtures/jwks-cases.json).

// KeySet holds the usable keys by kid.
type KeySet map[string]*rsa.PublicKey

// ParseJWKS reads a key set of at most MaxJWKSBytes and MaxJWKSKeys keys. A body that is not one JSON object with a
// "keys" list, or that names a kid twice, is INTENT_KEYS_UNAVAILABLE. Keys that are not RSA, carry an alg other than
// RS256 or a use other than sig, have a modulus outside 2048 to 4096 bits or an exponent other than 65537, or whose n
// or e is not strict base64url, are skipped.
func ParseJWKS(raw []byte) (KeySet, error) {
	// TODO(WP1)
	return nil, errNotImplemented
}

// Lookup is the key for kid, or INTENT_KEY_UNKNOWN (detail kid).
func (k KeySet) Lookup(kid string) (*rsa.PublicKey, error) {
	if key, ok := k[kid]; ok {
		return key, nil
	}
	return nil, refuse(CodeIntentKeyUnknown, DetailKid)
}

// httpKeyFetcher fetches over HTTPS with the system roots, no proxy and no redirects.
type httpKeyFetcher struct {
	client *http.Client
}

// NewHTTPKeyFetcher is the host's key fetcher.
func NewHTTPKeyFetcher() KeyFetcher {
	// TODO(WP1): an http.Transport with Proxy nil, TLS 1.2+, short dial/TLS/header timeouts; CheckRedirect refusing
	// every redirect.
	return httpKeyFetcher{client: &http.Client{}}
}

// Fetch reads at most MaxJWKSBytes+1 bytes of url within timeout; any failure is INTENT_KEYS_UNAVAILABLE.
func (f httpKeyFetcher) Fetch(ctx context.Context, url string, timeout time.Duration) ([]byte, error) {
	// TODO(WP1)
	return nil, refuse(CodeKeysUnavailable, "fetch")
}
