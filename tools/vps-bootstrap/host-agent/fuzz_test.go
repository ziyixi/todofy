package main

import (
	"bytes"
	"context"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"
)

// Fuzz tests seeded from the fixtures: the parsers never panic, and what they accept keeps their rules.

// FuzzParseIntent: ParseIntent never panics, accepts only canonical bytes and refuses with INTENT_INVALID/intent.
func FuzzParseIntent(f *testing.F) {
	for _, tc := range intentCases(f) {
		f.Add([]byte(tc.Intent))
	}
	f.Fuzz(func(t *testing.T, raw []byte) {
		intent, err := ParseIntent(raw)
		if err != nil {
			if errorCode(err) != (want{Code: CodeIntentInvalid, Detail: DetailIntent}) {
				t.Fatalf("refusal %v", err)
			}
			return
		}
		if !bytes.Equal(CanonicalIntent(intent), raw) || !intentInRange(intent) || intent.Epoch < 1 ||
			intent.Sequence < 1 || intent.BundleBytes < 1 {
			t.Fatalf("accepted %q as %+v", raw, intent)
		}
	})
}

// tokenDetails are the details the token checks answer with.
var tokenDetails = []string{
	DetailTokenSyntax, DetailAlg, DetailHeader, DetailKid, DetailSignature, DetailSourceSHA, DetailIAT, "iss", "aud",
	"repository_id", "repository", "job_workflow_ref", "workflow_ref", "ref", "ref_type", "environment", "event_name",
	"runner_environment",
}

// FuzzParseJWT: ParseJWT never panics, keeps the signing input as received, and refuses only with token_syntax; the
// whole verification (test-only key set, production test policy) answers only the token checks' codes and details.
func FuzzParseJWT(f *testing.F) {
	file := tokenFixture(f)
	for _, tc := range file.Cases {
		f.Add(tc.Token)
	}
	intentRaw := fixtureBytes(f, "intent.json")
	intent, err := ParseIntent(intentRaw)
	if err != nil {
		f.Fatal(err)
	}
	verifier := TokenVerifier{
		Policy: parsedPolicyFixture(f, "policy-production-test.json"),
		Keys:   jwksFixtureFetcher{body: fixtureBytes(f, file.JWKS)},
		Now:    func() time.Time { return time.Unix(file.Now, 0) },
	}
	f.Fuzz(func(t *testing.T, token string) {
		parsed, err := ParseJWT(token)
		if err == nil {
			segments := strings.Split(token, ".")
			if len(segments) != 3 || string(parsed.SigningInput) != segments[0]+"."+segments[1] {
				t.Fatalf("signing input of %q", token)
			}
		} else if errorCode(err) != (want{Code: CodeIntentInvalid, Detail: DetailTokenSyntax}) {
			t.Fatalf("parse refusal %v", err)
		}
		answer := errorCode(verifier.Verify(context.Background(), token, intentRaw, intent))
		switch {
		case answer.Code == "" && err != nil:
			t.Fatalf("verified a token that does not parse: %q", token)
		case answer.Code == CodeIntentKeyUnknown && answer.Detail == DetailKid:
		case answer.Code == CodeIntentInvalid && slices.Contains(tokenDetails, answer.Detail):
		case answer.Code != "":
			t.Fatalf("answer %+v", answer)
		}
	})
}

// FuzzParsePolicy: ParsePolicy never panics, refuses only with POLICY_INVALID, and what it accepts is valid and
// parses again to itself.
func FuzzParsePolicy(f *testing.F) {
	for _, tc := range policyCases(f) {
		f.Add([]byte(tc.Policy))
	}
	f.Add(fixtureBytes(f, "policy-production-test.json"))
	f.Add(fixtureBytes(f, "policy-drill-test.json"))
	f.Fuzz(func(t *testing.T, raw []byte) {
		policy, err := ParsePolicy(raw)
		if err != nil {
			if errorCode(err).Code != CodePolicyInvalid {
				t.Fatalf("refusal %v", err)
			}
			return
		}
		again, err := ParsePolicy(Encode(policy))
		if policy.Validate() != nil || err != nil || !reflect.DeepEqual(again, policy) {
			t.Fatalf("accepted %q as %+v", raw, policy)
		}
	})
}

// FuzzParseJWKS: ParseJWKS never panics, refuses only with INTENT_KEYS_UNAVAILABLE, and every key it returns is RSA
// of 2048 to 4096 bits, odd, with exponent 65537.
func FuzzParseJWKS(f *testing.F) {
	f.Add(fixtureBytes(f, "test-only-jwks.json"))
	var file struct {
		Cases []jwksCase `json:"cases"`
	}
	fixtureJSON(f, "jwks-cases.json", &file)
	for _, tc := range file.Cases {
		f.Add(buildKeySet(f, tc))
	}
	f.Fuzz(func(t *testing.T, raw []byte) {
		keys, err := ParseJWKS(raw)
		if err != nil {
			if errorCode(err) != (want{Code: CodeKeysUnavailable, Detail: DetailKeySet}) {
				t.Fatalf("refusal %v", err)
			}
			return
		}
		for kid, key := range keys {
			bits := key.N.BitLen()
			if kid == "" || key.E != keyExponent || bits < minKeyBits || bits > maxKeyBits || key.N.Bit(0) != 1 {
				t.Fatalf("unusable key %q", kid)
			}
		}
	})
}
