package main

import (
	"context"
	"encoding/base64"
	"strings"
	"testing"
	"time"
)

// tokenFixture reads fixtures/token-cases.json.
func tokenFixture(t testing.TB) tokenCases {
	t.Helper()
	var file tokenCases
	fixtureJSON(t, "token-cases.json", &file)
	if len(file.Cases) == 0 || file.Now == 0 {
		t.Fatal("no token cases")
	}
	return file
}

// Every case of fixtures/token-cases.json through TokenVerifier.Verify, with test-only-jwks.json as GitHub's key set
// and the clock at the fixture's now, then CheckManifestSource with the case's manifest source.
func TestTokenCases(t *testing.T) {
	file := tokenFixture(t)
	now := time.Unix(file.Now, 0).UTC()
	for _, tc := range file.Cases {
		t.Run(tc.Name, func(t *testing.T) {
			var urls []string
			keys := jwksFixtureFetcher{body: fixtureBytes(t, file.JWKS), urls: &urls}
			intent, err := ParseIntent([]byte(tc.Intent))
			if err != nil {
				t.Fatalf("intent: %v", err)
			}
			verifier := TokenVerifier{
				Policy:  parsedPolicyFixture(t, tc.Policy),
				Keys:    keys,
				Timeout: time.Second,
				Now:     func() time.Time { return now },
			}
			err = verifier.Verify(context.Background(), tc.Token, []byte(tc.Intent), intent)
			if err == nil {
				err = CheckManifestSource(Manifest{SourceSHA: tc.ManifestSourceSHA}, intent)
			}
			if got := errorCode(err); got != tc.Want {
				t.Fatalf("answer %+v, want %+v", got, tc.Want)
			}
			for _, url := range urls {
				if url != GitHubJWKSURL {
					t.Fatalf("fetched %s", url)
				}
			}
		})
	}
}

// A token the verifier accepts names its signing input and header exactly as received.
func TestParseJWTFields(t *testing.T) {
	for _, tc := range tokenFixture(t).Cases {
		if tc.Name != "accept_push" {
			continue
		}
		parsed, err := ParseJWT(tc.Token)
		if err != nil {
			t.Fatal(err)
		}
		segments := strings.Split(tc.Token, ".")
		if string(parsed.SigningInput) != segments[0]+"."+segments[1] || len(parsed.Signature) != 256 {
			t.Fatal("signing input or signature is not the token's")
		}
		if parsed.Header != (JWTHeader{Alg: "RS256", Kid: "test-only-1", Typ: "JWT"}) {
			t.Fatalf("header %+v", parsed.Header)
		}
		claims := parsed.Claims
		if claims.Ref != "refs/heads/main" || claims.IAT != 1797292740 || claims.EventName != "push" {
			t.Fatalf("claims %+v", claims)
		}
	}
}

// encodeTestToken is a compact token from raw header and payload JSON and an already encoded signature segment.
func encodeTestToken(header, payload, signature string) string {
	encode := base64.RawURLEncoding.EncodeToString
	return encode([]byte(header)) + "." + encode([]byte(payload)) + "." + signature
}

// Check 1's refusals beyond the fixtures: whitespace and other bytes outside the alphabet, empty segments, JSON that
// is not one object or repeats a key (also through an escape), claims of the wrong type, iat that is not a plain
// integer, and the size cap. What the check does not judge (whitespace inside the JSON, exp and nbf of any type, an
// empty signature) still parses.
func TestParseJWTStrict(t *testing.T) {
	header := `{"alg":"RS256","kid":"test-only-1"}`
	payload := `{"aud":"a","iat":1797292740}`
	valid := encodeTestToken(header, payload, "AAAA")
	spaced := encodeTestToken(`{ "alg" : "RS256" ,"kid":"k" }`, "{\n \"aud\": \"a\", \"iat\": 0\n}", "")
	oversize := encodeTestToken(header, `{"iat":1,"pad":"`+strings.Repeat("x", MaxTokenBytes)+`"}`, "AAAA")
	segments := strings.Split(valid, ".")
	cases := []struct {
		name  string
		token string
		ok    bool
	}{
		{"valid", valid, true},
		{"json_whitespace", spaced, true},
		{"exp_nbf_any_type", encodeTestToken(header, `{"exp":"soon","iat":1,"nbf":null}`, "AAAA"), true},
		{"empty_signature", segments[0] + "." + segments[1] + ".", true},
		{"trailing_newline", valid + "\n", false},
		{"leading_space", " " + valid, false},
		{"space_in_segment", segments[0] + " ." + segments[1] + "." + segments[2], false},
		{"carriage_return_in_segment", segments[0] + "." + segments[1][:4] + "\r\n" + segments[1][4:] + ".AAAA", false},
		{"empty_header", "." + segments[1] + ".AAAA", false},
		{"empty_payload", segments[0] + "..AAAA", false},
		{"header_null", encodeTestToken("null", payload, "AAAA"), false},
		{"payload_string", encodeTestToken(header, `"claims"`, "AAAA"), false},
		{"payload_trailing_object", encodeTestToken(header, payload+"{}", "AAAA"), false},
		{"payload_duplicate_escape", encodeTestToken(header, `{"iat":1,"\u0069at":2}`, "AAAA"), false},
		{"header_duplicate_escape", encodeTestToken(`{"alg":"RS256","\u0061lg":"none","kid":"k"}`, payload, ""), false},
		{"aud_list", encodeTestToken(header, `{"aud":["a"],"iat":1}`, "AAAA"), false},
		{"aud_null", encodeTestToken(header, `{"aud":null,"iat":1}`, "AAAA"), false},
		{"claim_object", encodeTestToken(header, `{"iat":1,"sha":{}}`, "AAAA"), false},
		{"iat_negative", encodeTestToken(header, `{"iat":-1}`, "AAAA"), false},
		{"iat_exponent", encodeTestToken(header, `{"iat":1e9}`, "AAAA"), false},
		{"iat_over_safe_integer", encodeTestToken(header, `{"iat":9007199254740992}`, "AAAA"), false},
		{"oversize", oversize, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := ParseJWT(tc.token)
			if tc.ok && err != nil {
				t.Fatalf("refused: %v", err)
			}
			if !tc.ok && errorCode(err) != (want{Code: CodeIntentInvalid, Detail: DetailTokenSyntax}) {
				t.Fatalf("answer %v", err)
			}
		})
	}
	parsed, err := ParseJWT(spaced)
	if err != nil || parsed.Header.Alg != "RS256" || parsed.Header.Kid != "k" || parsed.Claims.Aud != "a" {
		t.Fatalf("whitespace inside the JSON: %+v %v", parsed, err)
	}
}

// Strict base64url: its alphabet only, no padding, no stray trailing bits.
func TestDecodeSegment(t *testing.T) {
	for segment, ok := range map[string]bool{
		"": true, "QQ": true, "QUI": true, "QUJD": true, "_-8": true,
		"QR": false, "QQ==": false, "Q": false, "Q+": false, "Q/": false, "QQ\n": false, "Q Q": false,
	} {
		if _, err := decodeSegment(segment); (err == nil) != ok {
			t.Errorf("%q: %v", segment, err)
		}
	}
}

// Check 2 and the first half of check 3, in order: alg, then the forbidden headers, then kid.
func TestCheckHeader(t *testing.T) {
	cases := map[string]string{
		`{"alg":"RS256","kid":"k"}`:                       "",
		`{"alg":"RS256","kid":"k","typ":7}`:               "",
		`{"alg":256,"kid":"k"}`:                           DetailAlg,
		`{"alg":"rs256","kid":"k"}`:                       DetailAlg,
		`{"alg":"none","crit":[],"kid":""}`:               DetailAlg,
		`{"alg":"RS256","jku":null,"kid":"k"}`:            DetailHeader,
		`{"alg":"RS256","kid":"","x5c":[]}`:               DetailHeader,
		`{"alg":"RS256","kid":""}`:                        DetailKid,
		`{"alg":"RS256","kid":7}`:                         DetailKid,
		`{"alg":"RS256"}`:                                 DetailKid,
		`{"alg":"RS256","kid":"k","x5t":"dGVzdC1vbmx5"}`:  "",
		`{"alg":"RS256","jwk":{"kty":"RSA"},"kid":"k"}`:   DetailHeader,
		`{"alg":"RS256","kid":"k","x5u":"https://x.y/z"}`: DetailHeader,
	}
	for raw, detail := range cases {
		header, err := decodeObject([]byte(raw))
		if err != nil {
			t.Fatalf("%s: %v", raw, err)
		}
		fields, err := checkHeader(header)
		switch got := errorCode(err); {
		case detail == "" && (err != nil || fields.Alg != "RS256" || fields.Kid != "k"):
			t.Errorf("%s: %+v %v", raw, fields, err)
		case detail != "" && got != (want{Code: CodeIntentInvalid, Detail: detail}):
			t.Errorf("%s: %+v, want %s", raw, got, detail)
		}
	}
}

// A missing key or a key set that cannot be fetched stops verification at check 3, before the signature.
func TestVerifyKeyFailures(t *testing.T) {
	file := tokenFixture(t)
	token := file.Cases[0].Token
	intentRaw := []byte(file.Cases[0].Intent)
	intent, err := ParseIntent(intentRaw)
	if err != nil {
		t.Fatal(err)
	}
	policy := parsedPolicyFixture(t, "policy-production-test.json")
	for name, keys := range map[string]KeyFetcher{
		"no_fetcher": nil,
		"fetch":      jwksFixtureFetcher{err: refuse(CodeKeysUnavailable, DetailFetch)},
		"other_err":  jwksFixtureFetcher{err: context.DeadlineExceeded},
		"bad_set":    jwksFixtureFetcher{body: []byte("[]")},
	} {
		verifier := TokenVerifier{Policy: policy, Keys: keys}
		if got := errorCode(verifier.Verify(context.Background(), token, intentRaw, intent)); got.Code !=
			CodeKeysUnavailable {
			t.Errorf("%s: %+v", name, got)
		}
	}
	if got := errorCode(VerifySignature(JWT{}, nil)); got.Detail != DetailSignature {
		t.Fatalf("nil key: %+v", got)
	}
}
