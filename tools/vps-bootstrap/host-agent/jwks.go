package main

import (
	"bytes"
	"context"
	"crypto/rsa"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"io"
	"math/big"
	"net"
	"net/http"
	"strings"
	"time"
)

// GitHub's key set (contract "Token" check 3; fixtures/jwks-cases.json).

// Details of INTENT_KEYS_UNAVAILABLE: the fetch failed, or the key set it gave cannot be used.
const (
	DetailFetch  = "fetch"
	DetailKeySet = "jwks"
)

// Usable keys' sizes and exponent.
const (
	minKeyBits  = 2048
	maxKeyBits  = 4096
	keyExponent = 65537
)

// exponentBytes is keyExponent as strict base64url decodes it ("AQAB").
var exponentBytes = []byte{0x01, 0x00, 0x01}

// KeySet holds the usable keys by kid.
type KeySet map[string]*rsa.PublicKey

// ParseJWKS reads a key set of at most MaxJWKSBytes and MaxJWKSKeys keys. A body that is not one JSON object with a
// "keys" list, or that names a kid twice, is INTENT_KEYS_UNAVAILABLE. Keys that are not RSA, carry an alg other than
// RS256 or a use other than sig, have a modulus outside 2048 to 4096 bits (or an even one) or an exponent other than
// 65537, whose n or e is not strict base64url, or that are not an object with a string kid, are skipped.
func ParseJWKS(raw []byte) (KeySet, error) {
	unavailable := refuse(CodeKeysUnavailable, DetailKeySet)
	if len(raw) > MaxJWKSBytes {
		return nil, unavailable
	}
	var body struct {
		Keys *[]json.RawMessage `json:"keys"`
	}
	if decodeOne(raw, &body, false) != nil || body.Keys == nil || len(*body.Keys) > MaxJWKSKeys {
		return nil, unavailable
	}
	keys := KeySet{}
	kids := map[string]bool{}
	for _, entry := range *body.Keys {
		fields, err := decodeObject(entry)
		if err != nil {
			continue // not a key at all, so not a usable one
		}
		var kid string
		if kidRaw, ok := fields["kid"]; !ok || !decodeJSONString(kidRaw, &kid) {
			continue
		}
		if kids[kid] {
			return nil, unavailable
		}
		kids[kid] = true
		if key := usableKey(fields); key != nil && kid != "" {
			keys[kid] = key
		}
	}
	return keys, nil
}

// usableKey is the key's RSA public key when every rule holds, else nil.
func usableKey(fields map[string]json.RawMessage) *rsa.PublicKey {
	if !requiredString(fields, "kty", "RSA") || !optionalString(fields, "alg", "RS256") ||
		!optionalString(fields, "use", "sig") {
		return nil
	}
	var encodedN, encodedE string
	if !decodeJSONString(fields["n"], &encodedN) || !decodeJSONString(fields["e"], &encodedE) {
		return nil
	}
	modulus, errN := decodeSegment(encodedN)
	exponent, errE := decodeSegment(encodedE)
	if errN != nil || errE != nil || !bytes.Equal(exponent, exponentBytes) {
		return nil
	}
	n := new(big.Int).SetBytes(modulus)
	if n.BitLen() < minKeyBits || n.BitLen() > maxKeyBits || n.Bit(0) == 0 {
		return nil
	}
	return &rsa.PublicKey{N: n, E: keyExponent}
}

// requiredString reports whether fields holds key as the JSON string want.
func requiredString(fields map[string]json.RawMessage, key, want string) bool {
	var value string
	raw, ok := fields[key]
	return ok && decodeJSONString(raw, &value) && value == want
}

// optionalString reports whether fields lacks key or holds it as the JSON string want.
func optionalString(fields map[string]json.RawMessage, key, want string) bool {
	if _, ok := fields[key]; !ok {
		return true
	}
	return requiredString(fields, key, want)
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

// The transport's own bounds; each fetch's context bounds the whole exchange to its timeout as well.
const (
	fetchDialTimeout   = 10 * time.Second
	fetchHeaderTimeout = 10 * time.Second
	fetchHeaderBytes   = 16 << 10
)

// errRedirect refuses every redirect: the key set is read from its one URL.
var errRedirect = errors.New("redirect refused")

// NewHTTPKeyFetcher is the host's key fetcher.
func NewHTTPKeyFetcher() KeyFetcher {
	return newHTTPKeyFetcher(nil)
}

// newHTTPKeyFetcher trusts roots, or the system roots when roots is nil (tests pass their server's certificate).
func newHTTPKeyFetcher(roots *x509.CertPool) httpKeyFetcher {
	dialer := &net.Dialer{Timeout: fetchDialTimeout}
	transport := &http.Transport{
		Proxy:                  nil,
		DialContext:            dialer.DialContext,
		TLSClientConfig:        &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: roots},
		TLSHandshakeTimeout:    fetchDialTimeout,
		ResponseHeaderTimeout:  fetchHeaderTimeout,
		MaxResponseHeaderBytes: fetchHeaderBytes,
		DisableKeepAlives:      true,
		DisableCompression:     true,
	}
	client := &http.Client{
		Transport:     transport,
		CheckRedirect: func(*http.Request, []*http.Request) error { return errRedirect },
	}
	return httpKeyFetcher{client: client}
}

// Fetch reads at most MaxJWKSBytes+1 bytes of url within timeout; any failure is INTENT_KEYS_UNAVAILABLE.
func (f httpKeyFetcher) Fetch(ctx context.Context, url string, timeout time.Duration) ([]byte, error) {
	unavailable := refuse(CodeKeysUnavailable, DetailFetch)
	if !strings.HasPrefix(url, "https://") || timeout <= 0 {
		return nil, unavailable
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, unavailable
	}
	request.Header.Set("Accept", "application/json")
	response, err := f.client.Do(request)
	if err != nil {
		return nil, unavailable
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil, unavailable
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, MaxJWKSBytes+1))
	if err != nil || len(body) > MaxJWKSBytes {
		return nil, unavailable
	}
	return body, nil
}
