package main

import (
	"bytes"
	"context"
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"regexp"
	"strconv"
	"strings"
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

// segmentPattern is the base64url alphabet without padding. Go's decoder skips '\r' and '\n' even in strict mode,
// so the alphabet is checked before decoding.
var segmentPattern = regexp.MustCompile(`^[A-Za-z0-9_-]*$`)

// integerPattern is a JSON integer of 0 or more as plain digits (iat).
var integerPattern = regexp.MustCompile(`^(0|[1-9][0-9]{0,15})$`)

// ParseJWT splits a compact token and decodes it strictly (check 1, token_syntax): three segments of strict
// base64url without padding, a header and a payload that are each one JSON object without duplicate keys, the
// claims Claims names as strings, iat an integer. It keeps the signing input as received. Its Header holds the
// header's alg, kid and typ where they are strings; checkHeader (check 2) is what judges them.
func ParseJWT(token string) (JWT, error) {
	parsed, header, err := parseCompact(token)
	if err != nil {
		return JWT{}, err
	}
	readHeaderString(header, "alg", &parsed.Header.Alg)
	readHeaderString(header, "kid", &parsed.Header.Kid)
	readHeaderString(header, "typ", &parsed.Header.Typ)
	return parsed, nil
}

// parseCompact is check 1; it also gives the decoded header for check 2.
func parseCompact(token string) (JWT, map[string]json.RawMessage, error) {
	syntax := refuse(CodeIntentInvalid, DetailTokenSyntax)
	if len(token) == 0 || len(token) > MaxTokenBytes {
		return JWT{}, nil, syntax
	}
	segments := strings.Split(token, ".")
	if len(segments) != 3 {
		return JWT{}, nil, syntax
	}
	decoded := make([][]byte, len(segments))
	for index, segment := range segments {
		raw, err := decodeSegment(segment)
		if err != nil {
			return JWT{}, nil, syntax
		}
		decoded[index] = raw
	}
	header, err := decodeObject(decoded[0])
	if err != nil {
		return JWT{}, nil, syntax
	}
	payload, err := decodeObject(decoded[1])
	if err != nil {
		return JWT{}, nil, syntax
	}
	claims, err := claimsFrom(payload)
	if err != nil {
		return JWT{}, nil, err
	}
	parsed := JWT{
		Claims:       claims,
		SigningInput: []byte(segments[0] + "." + segments[1]),
		Signature:    decoded[2],
	}
	return parsed, header, nil
}

// readHeaderString sets *target to the header's value for key when it is a JSON string.
func readHeaderString(header map[string]json.RawMessage, key string, target *string) {
	if raw, ok := header[key]; ok {
		decodeJSONString(raw, target)
	}
}

// decodeSegment is strict base64url without padding: RawURLEncoding.Strict, and nothing outside its alphabet.
func decodeSegment(segment string) ([]byte, error) {
	if !segmentPattern.MatchString(segment) {
		return nil, refuse(CodeIntentInvalid, DetailTokenSyntax)
	}
	raw, err := base64.RawURLEncoding.Strict().DecodeString(segment)
	if err != nil {
		return nil, refuse(CodeIntentInvalid, DetailTokenSyntax)
	}
	return raw, nil
}

// errNotObject is decodeObject's one failure; callers map it to their own code.
var errNotObject = errors.New("not one JSON object without duplicate keys")

// decodeObject reads one JSON object and refuses duplicate keys at its top level (json.Decoder tokens).
func decodeObject(raw []byte) (map[string]json.RawMessage, error) {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	if open, err := decoder.Token(); err != nil || open != json.Delim('{') {
		return nil, errNotObject
	}
	object := map[string]json.RawMessage{}
	for decoder.More() {
		token, err := decoder.Token()
		key, isString := token.(string)
		if err != nil || !isString {
			return nil, errNotObject
		}
		if _, seen := object[key]; seen {
			return nil, errNotObject
		}
		var value json.RawMessage
		if err := decoder.Decode(&value); err != nil {
			return nil, errNotObject
		}
		object[key] = value
	}
	if closing, err := decoder.Token(); err != nil || closing != json.Delim('}') {
		return nil, errNotObject
	}
	if _, err := decoder.Token(); !errors.Is(err, io.EOF) {
		return nil, errNotObject
	}
	return object, nil
}

// claimsFrom reads the claims the policy checks: absent string claims are "", present ones must be strings; aud is a
// string; iat is a JSON integer.
func claimsFrom(payload map[string]json.RawMessage) (Claims, error) {
	syntax := refuse(CodeIntentInvalid, DetailTokenSyntax)
	var claims Claims
	texts := map[string]*string{
		"aud": &claims.Aud, "environment": &claims.Environment, "event_name": &claims.EventName,
		"iss": &claims.Iss, "job_workflow_ref": &claims.JobWorkflowRef, "job_workflow_sha": &claims.JobWorkflowSHA,
		"ref": &claims.Ref, "ref_type": &claims.RefType, "repository": &claims.Repository,
		"repository_id": &claims.RepositoryID, "runner_environment": &claims.RunnerEnvironment, "sha": &claims.SHA,
		"workflow_ref": &claims.WorkflowRef,
	}
	for name, target := range texts {
		if raw, ok := payload[name]; ok && !decodeJSONString(raw, target) {
			return Claims{}, syntax
		}
	}
	iat, ok := payload["iat"]
	if !ok || !integerPattern.Match(iat) {
		return Claims{}, syntax
	}
	value, err := strconv.ParseInt(string(iat), 10, 64)
	if err != nil || value > MaxSafeInteger {
		return Claims{}, syntax
	}
	claims.IAT = value
	return claims, nil
}

// checkHeader is checks 2 and 3's first half: alg is RS256 (alg), no forbiddenHeaders (header), a non-empty kid
// (kid).
func checkHeader(header map[string]json.RawMessage) (JWTHeader, error) {
	var fields JWTHeader
	if raw, ok := header["alg"]; !ok || !decodeJSONString(raw, &fields.Alg) || fields.Alg != "RS256" {
		return JWTHeader{}, refuse(CodeIntentInvalid, DetailAlg)
	}
	for _, name := range forbiddenHeaders {
		if _, present := header[name]; present {
			return JWTHeader{}, refuse(CodeIntentInvalid, DetailHeader)
		}
	}
	if raw, ok := header["kid"]; !ok || !decodeJSONString(raw, &fields.Kid) || fields.Kid == "" {
		return JWTHeader{}, refuse(CodeIntentInvalid, DetailKid)
	}
	readHeaderString(header, "typ", &fields.Typ)
	return fields, nil
}

// VerifySignature is check 4: RSASSA-PKCS1-v1_5 with SHA-256 over the signing input as received.
func VerifySignature(token JWT, key *rsa.PublicKey) error {
	if key == nil {
		return refuse(CodeIntentInvalid, DetailSignature)
	}
	digest := sha256.Sum256(token.SigningInput)
	if rsa.VerifyPKCS1v15(key, crypto.SHA256, digest[:], token.Signature) != nil {
		return refuse(CodeIntentInvalid, DetailSignature)
	}
	return nil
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
	parsed, header, err := parseCompact(token)
	if err != nil {
		return err
	}
	if parsed.Header, err = checkHeader(header); err != nil {
		return err
	}
	key, err := v.key(ctx, parsed.Header.Kid)
	if err != nil {
		return err
	}
	if err := VerifySignature(parsed, key); err != nil {
		return err
	}
	now := time.Now
	if v.Now != nil {
		now = v.Now
	}
	return CheckClaims(v.Policy, parsed.Claims, intent, Audience(intentRaw), now())
}

// key is check 3's second half: GitHub's key set, fetched now, and the key it names kid.
func (v TokenVerifier) key(ctx context.Context, kid string) (*rsa.PublicKey, error) {
	if v.Keys == nil {
		return nil, refuse(CodeKeysUnavailable, "fetch")
	}
	timeout := v.Timeout
	if timeout <= 0 {
		timeout = DefaultJWKSTimeout
	}
	body, err := v.Keys.Fetch(ctx, v.Policy.JWKSURL, timeout)
	if err != nil {
		return nil, refuse(CodeKeysUnavailable, "fetch")
	}
	keys, err := ParseJWKS(body)
	if err != nil {
		return nil, err
	}
	return keys.Lookup(kid)
}

// CheckManifestSource is the check after staging: the bundle's manifest names the intent's commit.
func CheckManifestSource(manifest Manifest, intent Intent) error {
	if manifest.SourceSHA != intent.SourceSHA {
		return refuse(CodeBundleInvalid, DetailManifestSourceSHA)
	}
	return nil
}
