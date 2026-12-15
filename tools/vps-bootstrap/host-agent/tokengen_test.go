package main

import (
	"bytes"
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The token fixtures: token-cases.json holds each case's header and payload bytes and the token they sign to with
// the test-only key; request.json carries accept_push's token. This test checks that every token is what its case
// says, and with HOST_CONVERGE_WRITE_FIXTURES=1 (run in the package directory) writes them after a case changes.
// PKCS #1 v1.5 signatures are deterministic, so the fixtures are stable.

// tokenCase is one row of token-cases.json, in the file's key order.
type tokenCase struct {
	Name              string  `json:"name"`
	Policy            string  `json:"policy"`
	Intent            string  `json:"intent"`
	ManifestSourceSHA string  `json:"manifest_source_sha"`
	Header            string  `json:"header"`
	Payload           string  `json:"payload"`
	Signature         string  `json:"signature"`
	TokenOverride     *string `json:"token_override"`
	Token             string  `json:"token"`
	Want              want    `json:"want"`
}

// tokenCases is token-cases.json, in the file's key order.
type tokenCases struct {
	Description string      `json:"description"`
	Now         int64       `json:"now"`
	Key         string      `json:"key"`
	JWKS        string      `json:"jwks"`
	Cases       []tokenCase `json:"cases"`
}

// testSigningKey is the test-only RSA key of the fixtures. No policy of any host trusts it.
func testSigningKey(t testing.TB) *rsa.PrivateKey {
	t.Helper()
	var jwk map[string]string
	if err := json.Unmarshal(fixtureBytes(t, "test-only-signing-key.json"), &jwk); err != nil {
		t.Fatal(err)
	}
	number := func(name string) *big.Int {
		raw, err := base64.RawURLEncoding.DecodeString(jwk[name])
		if err != nil {
			t.Fatalf("key %s: %v", name, err)
		}
		return new(big.Int).SetBytes(raw)
	}
	key := &rsa.PrivateKey{
		PublicKey: rsa.PublicKey{N: number("n"), E: int(number("e").Int64())},
		D:         number("d"),
		Primes:    []*big.Int{number("p"), number("q")},
	}
	if err := key.Validate(); err != nil {
		t.Fatal(err)
	}
	key.Precompute()
	return key
}

// signInput signs a token's signing input with key (RS256).
func signInput(t testing.TB, key *rsa.PrivateKey, input string) []byte {
	t.Helper()
	digest := sha256.Sum256([]byte(input))
	signature, err := rsa.SignPKCS1v15(nil, key, crypto.SHA256, digest[:])
	if err != nil {
		t.Fatal(err)
	}
	return signature
}

// buildToken is a case's token from its header, payload and signature mode.
func buildToken(t testing.TB, key *rsa.PrivateKey, tc tokenCase, all []tokenCase) string {
	t.Helper()
	if tc.TokenOverride != nil {
		return *tc.TokenOverride
	}
	encode := base64.RawURLEncoding.EncodeToString
	input := encode([]byte(tc.Header)) + "." + encode([]byte(tc.Payload))
	var signature []byte
	switch {
	case tc.Signature == "test-key":
		signature = signInput(t, key, input)
	case tc.Signature == "flipped":
		signature = signInput(t, key, input)
		signature[len(signature)-1] ^= 0x01
	case tc.Signature == "empty":
	case strings.HasPrefix(tc.Signature, "borrow:"):
		for _, other := range all {
			if other.Name == strings.TrimPrefix(tc.Signature, "borrow:") {
				otherInput := encode([]byte(other.Header)) + "." + encode([]byte(other.Payload))
				signature = signInput(t, key, otherInput)
			}
		}
		if signature == nil {
			t.Fatalf("%s: no case to borrow from", tc.Name)
		}
	default:
		t.Fatalf("%s: signature %q", tc.Name, tc.Signature)
	}
	return input + "." + encode(signature)
}

// indentJSON is the fixtures' layout: two-space indent, no HTML escaping, a final newline.
func indentJSON(t testing.TB, value any) []byte {
	t.Helper()
	var out bytes.Buffer
	encoder := json.NewEncoder(&out)
	encoder.SetEscapeHTML(false)
	encoder.SetIndent("", "  ")
	if err := encoder.Encode(value); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

func TestTokenFixtures(t *testing.T) {
	raw := fixtureBytes(t, "token-cases.json")
	var cases tokenCases
	if err := decodeOne(raw, &cases, true); err != nil {
		t.Fatal(err)
	}
	key := testSigningKey(t)
	names := map[string]bool{}
	var acceptPush string
	for index, tc := range cases.Cases {
		if names[tc.Name] {
			t.Fatalf("%s: twice", tc.Name)
		}
		names[tc.Name] = true
		token := buildToken(t, key, tc, cases.Cases)
		cases.Cases[index].Token = token
		if tc.Token != token && os.Getenv("HOST_CONVERGE_WRITE_FIXTURES") != "1" {
			t.Errorf("%s: token is not what the case signs to (HOST_CONVERGE_WRITE_FIXTURES=1 writes it)", tc.Name)
		}
		if tc.Name == "accept_push" {
			acceptPush = token
		}
	}
	var request Request
	if err := decodeOne(fixtureBytes(t, "request.json"), &request, true); err != nil {
		t.Fatal(err)
	}
	if acceptPush == "" || len(acceptPush) > MaxTokenBytes || !tokenPattern.MatchString(acceptPush) {
		t.Fatal("accept_push's token does not fit a request")
	}
	written := request
	written.Token = acceptPush
	if os.Getenv("HOST_CONVERGE_WRITE_FIXTURES") == "1" {
		dir := fixtureDir(t)
		writeFixture(t, filepath.Join(dir, "token-cases.json"), indentJSON(t, cases))
		writeFixture(t, filepath.Join(dir, "request.json"), Encode(written))
		return
	}
	if !bytes.Equal(indentJSON(t, cases), raw) {
		t.Error("token-cases.json is not in the fixtures' layout")
	}
	if request.Token != acceptPush {
		t.Error("request.json does not carry accept_push's token")
	}
}

// writeFixture replaces one fixture file in the source tree.
func writeFixture(t testing.TB, path string, data []byte) {
	t.Helper()
	if err := os.WriteFile(path, data, 0o644); err != nil {
		t.Fatal(err)
	}
}

// The key set fixture holds the signing key's public half and nothing else.
func TestKeySetFixture(t *testing.T) {
	key := testSigningKey(t)
	var set struct {
		Keys []map[string]string `json:"keys"`
	}
	fixtureJSON(t, "test-only-jwks.json", &set)
	if len(set.Keys) != 1 || set.Keys[0]["kid"] != "test-only-1" || set.Keys[0]["alg"] != "RS256" {
		t.Fatalf("key set %v", set.Keys)
	}
	if set.Keys[0]["n"] != base64.RawURLEncoding.EncodeToString(key.N.Bytes()) || set.Keys[0]["e"] != "AQAB" {
		t.Fatal("the key set does not hold the test key's public half")
	}
	if _, private := set.Keys[0]["d"]; private || key.N.BitLen() != 2048 {
		t.Fatal("the key set must hold only a 2048-bit public key")
	}
}
