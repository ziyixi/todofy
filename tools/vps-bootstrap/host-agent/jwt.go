package main

import (
	"context"
	"crypto/rsa"
	"encoding/json"
	"time"
)

// The token: parsing and verification in the contract's order (contract "Token"; fixtures/token-cases.json). Every
// failure is a codeError whose detail is the check's name.

// Token check names (the detail of INTENT_INVALID and the other token answers).
const (
	DetailTokenSyntax       = "token_syntax"
	DetailAlg               = "alg"
	DetailHeader            = "header"
	DetailKid               = "kid"
	DetailSignature         = "signature"
	DetailSourceSHA         = "source_sha"
	DetailIAT               = "iat"
	DetailManifestSourceSHA = "manifest_source_sha"
)

// forbiddenHeaders name keys a header must not carry.
var forbiddenHeaders = []string{"crit", "jku", "jwk", "x5c", "x5u"}

// ParseJWT splits a compact token and decodes it strictly (check 1, token_syntax): three segments of strict
// base64url without padding, a header and a payload that are each one JSON object without duplicate keys, the
// claims Claims names as strings, iat an integer. It keeps the signing input as received.
func ParseJWT(token string) (JWT, error) {
	// TODO(WP1): strings.Split into exactly 3; decodeSegment each; decodeObject (no duplicate keys) for header and
	// payload; claimsFrom(payload).
	return JWT{}, errNotImplemented
}

// decodeSegment is strict base64url without padding: RawURLEncoding.Strict, and nothing outside its alphabet.
func decodeSegment(segment string) ([]byte, error) {
	// TODO(WP1)
	return nil, errNotImplemented
}

// decodeObject reads one JSON object and refuses duplicate keys at its top level (json.Decoder tokens).
func decodeObject(raw []byte) (map[string]json.RawMessage, error) {
	// TODO(WP1)
	return nil, errNotImplemented
}

// claimsFrom reads the claims the policy checks: absent string claims are "", present ones must be strings; aud is a
// string; iat is a JSON integer.
func claimsFrom(payload map[string]json.RawMessage) (Claims, error) {
	// TODO(WP1)
	return Claims{}, errNotImplemented
}

// checkHeader is checks 2 and 3's first half: alg is RS256 (alg), no forbiddenHeaders (header), a non-empty kid
// (kid).
func checkHeader(header map[string]json.RawMessage) (JWTHeader, error) {
	// TODO(WP1)
	return JWTHeader{}, errNotImplemented
}

// VerifySignature is check 4: RSASSA-PKCS1-v1_5 with SHA-256 over the signing input as received.
func VerifySignature(token JWT, key *rsa.PublicKey) error {
	// TODO(WP1): rsa.VerifyPKCS1v15(key, crypto.SHA256, sha256(token.SigningInput), token.Signature).
	return errNotImplemented
}

// TokenVerifier verifies tokens against one policy, fetching GitHub's key set for each run.
type TokenVerifier struct {
	Policy  Policy
	Keys    KeyFetcher
	Timeout time.Duration
	Now     func() time.Time
}

// Verify runs checks 1 to 5 in order on token for the intent (its exact bytes and decoded form). The answer is nil
// or the first failing check: INTENT_INVALID, INTENT_KEY_UNKNOWN or INTENT_KEYS_UNAVAILABLE with its detail.
func (v TokenVerifier) Verify(ctx context.Context, token string, intentRaw []byte, intent Intent) error {
	// TODO(WP1): ParseJWT; checkHeader; v.Keys.Fetch(ctx, v.Policy.JWKSURL, v.Timeout) → ParseJWKS → Lookup(kid);
	// VerifySignature; CheckClaims(v.Policy, claims, intent, Audience(intentRaw), v.Now()).
	return errNotImplemented
}

// CheckManifestSource is the check after staging: the bundle's manifest names the intent's commit.
func CheckManifestSource(manifest Manifest, intent Intent) error {
	if manifest.SourceSHA != intent.SourceSHA {
		return refuse(CodeBundleInvalid, DetailManifestSourceSHA)
	}
	return nil
}
