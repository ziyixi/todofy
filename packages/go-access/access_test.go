package goaccess_test

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	goaccess "github.com/ziyixi/todofy/packages/go-access"
)

type accessVectors struct {
	Issuer           string                `json:"issuer"`
	Audience         string                `json:"audience"`
	ClientName       string                `json:"client_name"`
	PolicyValidation []policyValidationRow `json:"policy_validation"`
	PolicyFiles      []policyFileRow       `json:"policy_files"`
	TokenCases       []tokenCaseRow        `json:"token_cases"`
}

type policyValidationRow struct {
	Name         string  `json:"name"`
	Issuer       string  `json:"issuer"`
	Audience     string  `json:"audience"`
	Caller       string  `json:"caller"`
	ClientDigest *string `json:"client_digest"`
	Valid        bool    `json:"valid"`
}

type policyFileRow struct {
	Name    string `json:"name"`
	Caller  string `json:"caller"`
	Content string `json:"content"`
	Valid   bool   `json:"valid"`
}

type tokenCaseRow struct {
	Name            string         `json:"name"`
	Caller          string         `json:"caller"`
	TokenCaller     string         `json:"token_caller"`
	PinClientDigest bool           `json:"pin_client_digest"`
	Claims          map[string]any `json:"claims"`
	Drop            []string       `json:"drop"`
	WrongKey        bool           `json:"wrong_key"`
	Kid             *string        `json:"kid"`
	ExpOffset       *int64         `json:"exp_offset"`
	IatOffset       *int64         `json:"iat_offset"`
	NbfOffset       *int64         `json:"nbf_offset"`
	Expect          string         `json:"expect"`
}

func loadVectors(t *testing.T) accessVectors {
	t.Helper()
	path := os.Getenv("ACCESS_CASES")
	if path == "" {
		path = filepath.Join("..", "py-access", "testdata", "access-cases.json")
	} else if !filepath.IsAbs(path) && os.Getenv("TEST_SRCDIR") != "" {
		path = filepath.Join(os.Getenv("TEST_SRCDIR"), os.Getenv("TEST_WORKSPACE"), path)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read access vectors: %v", err)
	}
	var vec accessVectors
	if err := json.Unmarshal(raw, &vec); err != nil {
		t.Fatalf("parse access vectors: %v", err)
	}
	return vec
}

func signJWT(t *testing.T, key *rsa.PrivateKey, header, claims map[string]any) string {
	t.Helper()
	hBytes, err := json.Marshal(header)
	if err != nil {
		t.Fatal(err)
	}
	cBytes, err := json.Marshal(claims)
	if err != nil {
		t.Fatal(err)
	}
	hEnc := base64.RawURLEncoding.EncodeToString(hBytes)
	cEnc := base64.RawURLEncoding.EncodeToString(cBytes)
	signingInput := hEnc + "." + cEnc
	sum := sha256.Sum256([]byte(signingInput))
	sig, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, sum[:])
	if err != nil {
		t.Fatal(err)
	}
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(sig)
}

func TestSharedAccessVectors(t *testing.T) {
	vec := loadVectors(t)
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	otherKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	fixedNow := time.Unix(1765670400, 0).UTC()
	clientSum := sha256.Sum256([]byte(vec.ClientName))
	clientDigest := hex.EncodeToString(clientSum[:])

	t.Run("policy_validation", func(t *testing.T) {
		for _, tc := range vec.PolicyValidation {
			t.Run(tc.Name, func(t *testing.T) {
				opts := goaccess.Options{}
				if tc.ClientDigest != nil {
					opts.ClientDigest = *tc.ClientDigest
					opts.HasDigest = true
				}
				_, err := goaccess.NewVerifier(tc.Issuer, tc.Audience, goaccess.Caller(tc.Caller), opts)
				if tc.Valid && err != nil {
					t.Fatalf("expected valid policy, got %v", err)
				}
				if !tc.Valid && err == nil {
					t.Fatalf("expected invalid policy error, got nil")
				}
			})
		}
	})

	t.Run("policy_files", func(t *testing.T) {
		dir := t.TempDir()
		for _, tc := range vec.PolicyFiles {
			t.Run(tc.Name, func(t *testing.T) {
				p := filepath.Join(dir, "policy.json")
				if err := os.WriteFile(p, []byte(tc.Content), 0o600); err != nil {
					t.Fatal(err)
				}
				_, ok := goaccess.PolicyVerifier(p, goaccess.Caller(tc.Caller))
				if ok != tc.Valid {
					t.Fatalf("PolicyVerifier valid=%v, want %v", ok, tc.Valid)
				}
			})
		}
		// A reader that truncates instead of rejecting would accept this complete JSON prefix.
		policy := `{"access_issuer":"` + vec.Issuer + `","access_audience":"` + vec.Audience + `"}`
		exact := policy + strings.Repeat(" ", goaccess.MaxPolicyBytes-len(policy))
		boundary := filepath.Join(dir, "boundary.json")
		for _, text := range []string{exact, exact + " "} {
			if err := os.WriteFile(boundary, []byte(text), 0o600); err != nil {
				t.Fatal(err)
			}
			if _, ok := goaccess.PolicyVerifier(boundary, goaccess.CallerIdentity); ok != (len(text) == goaccess.MaxPolicyBytes) {
				t.Errorf("policy length=%d, accepted=%v", len(text), ok)
			}
		}
		oversized := filepath.Join(dir, "big.json")
		big := `{"access_issuer":"` + vec.Issuer + `","access_audience":"` + vec.Audience + `","pad":"` + strings.Repeat("x", goaccess.MaxPolicyBytes) + `"}`
		if err := os.WriteFile(oversized, []byte(big), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, ok := goaccess.PolicyVerifier(oversized, goaccess.CallerIdentity); ok {
			t.Fatal("oversized policy file should be refused")
		}
	})

	t.Run("token_cases", func(t *testing.T) {
		for _, tc := range vec.TokenCases {
			t.Run(tc.Name, func(t *testing.T) {
				opts := goaccess.Options{
					Now: func() time.Time { return fixedNow },
					FetchKeys: func(string) (map[string]*rsa.PublicKey, error) {
						return map[string]*rsa.PublicKey{"k1": &key.PublicKey}, nil
					},
				}
				if tc.PinClientDigest {
					opts.ClientDigest = clientDigest
					opts.HasDigest = true
				}
				verifier, err := goaccess.NewVerifier(vec.Issuer, vec.Audience, goaccess.Caller(tc.Caller), opts)
				if err != nil {
					t.Fatalf("new verifier: %v", err)
				}
				tokenCaller := tc.TokenCaller
				if tokenCaller == "" {
					tokenCaller = tc.Caller
				}
				claims := map[string]any{
					"iss":  vec.Issuer,
					"aud":  []string{vec.Audience},
					"iat":  fixedNow.Unix() - 10,
					"exp":  fixedNow.Unix() + 300,
					"type": "app",
				}
				if tokenCaller == "service" {
					claims["sub"] = ""
					claims["common_name"] = vec.ClientName
				} else {
					claims["sub"] = "synthetic-user"
					claims["email"] = "owner@example.test"
				}
				if tc.ExpOffset != nil {
					claims["exp"] = fixedNow.Unix() + *tc.ExpOffset
				}
				if tc.IatOffset != nil {
					claims["iat"] = fixedNow.Unix() + *tc.IatOffset
				}
				if tc.NbfOffset != nil {
					claims["nbf"] = fixedNow.Unix() + *tc.NbfOffset
				}
				for k, v := range tc.Claims {
					claims[k] = v
				}
				for _, k := range tc.Drop {
					delete(claims, k)
				}
				kid := "k1"
				if tc.Kid != nil {
					kid = *tc.Kid
				}
				header := map[string]any{"alg": "RS256", "kid": kid}
				signingKey := key
				if tc.WrongKey {
					signingKey = otherKey
				}
				token := signJWT(t, signingKey, header, claims)
				gotErr := verifier.Verify(token)
				if tc.Expect == "allow" && gotErr != nil {
					t.Fatalf("expected allow, got %v", gotErr)
				}
				if tc.Expect == "invalid" && !errors.Is(gotErr, goaccess.ErrInvalidAccessToken) {
					t.Fatalf("expected ErrInvalidAccessToken, got %v", gotErr)
				}
			})
		}
	})
}

func TestATokenHasThreePartsAndABoundedSize(t *testing.T) {
	key := newKey(t)
	verifier, err := goaccess.NewVerifier(issuer, audience, goaccess.CallerIdentity, goaccess.Options{
		Now: func() time.Time { return start },
		FetchKeys: func(string) (map[string]*rsa.PublicKey, error) {
			return map[string]*rsa.PublicKey{"k1": &key.PublicKey}, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	padded := func(size int) string {
		return signJWT(t, key, map[string]any{"alg": "RS256", "kid": "k1"}, map[string]any{
			"iss": issuer, "aud": audience, "iat": start.Unix(), "exp": start.Unix() + 60, "type": "app",
			"sub": "u1", "email": "owner@example.test", "padding": strings.Repeat("x", size),
		})
	}
	good := padded(8192)
	if err := verifier.Verify(good); err != nil {
		t.Fatalf("a token of %d bytes is refused: %v", len(good), err)
	}
	for _, token := range []string{"", good + ".more", good[:strings.LastIndex(good, ".")], padded(goaccess.MaxAssertionBytes)} {
		if err := verifier.Verify(token); !errors.Is(err, goaccess.ErrInvalidAccessToken) {
			t.Fatalf("a token of %d parts and %d bytes: %v", strings.Count(token, ".")+1, len(token), err)
		}
	}
}

func TestAKeyThatCannotBeUsedIsLeftOut(t *testing.T) {
	for _, tc := range []struct {
		name, kty, kid, n, e string
		taken                int
	}{
		{"a good one", "RSA", "k1", "wQ", "AQAB", 1},
		{"another kind", "EC", "k1", "wQ", "AQAB", 0},
		{"no name", "RSA", " ", "wQ", "AQAB", 0},
		{"no modulus", "RSA", "k1", "", "AQAB", 0},
		{"no exponent", "RSA", "k1", "wQ", "", 0},
		{"an exponent of 1, with which anyone can sign", "RSA", "k1", "wQ", "AQ", 0},
		{"an exponent past 31 bits", "RSA", "k1", "wQ", "gAAAAQ", 0},
	} {
		body, err := json.Marshal(map[string]any{
			"keys": []map[string]string{{"kty": tc.kty, "kid": tc.kid, "n": tc.n, "e": tc.e}},
		})
		if err != nil {
			t.Fatal(err)
		}
		if keys, err := goaccess.ParseJWKS(body); err != nil || len(keys) != tc.taken {
			t.Fatalf("%s: got %d keys and %v, want %d", tc.name, len(keys), err, tc.taken)
		}
	}
}

const (
	issuer   = "https://synthetic.cloudflareaccess.com"
	certsURL = issuer + "/cdn-cgi/access/certs"
)

var (
	audience = strings.Repeat("a", 64)
	start    = time.Unix(1765670400, 0).UTC()
)

func newKey(t *testing.T) *rsa.PrivateKey {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	return key
}

// login is an owner's assertion signed with key under the key ID kid, good for a day from start.
func login(t *testing.T, key *rsa.PrivateKey, kid string) string {
	t.Helper()
	return signJWT(t, key, map[string]any{"alg": "RS256", "kid": kid}, map[string]any{
		"iss": issuer, "aud": []string{audience}, "iat": start.Unix() - 5, "exp": start.Unix() + 86400,
		"type": "app", "sub": "u1", "email": "owner@example.test",
	})
}

func TestTheKeysFollowTheIssuer(t *testing.T) {
	old, next := newKey(t), newKey(t)
	first, second := login(t, old, "k1"), login(t, next, "k2")
	var published map[string]*rsa.PublicKey // nil while the issuer is out of reach
	now, fetches := start, 0
	verifier, err := goaccess.NewVerifier(issuer, audience, goaccess.CallerIdentity, goaccess.Options{
		Now: func() time.Time { return now },
		FetchKeys: func(string) (map[string]*rsa.PublicKey, error) {
			fetches++
			if published == nil {
				return nil, errors.New("synthetic-private-upstream")
			}
			return published, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	before := map[string]*rsa.PublicKey{"k1": &old.PublicKey}
	both := map[string]*rsa.PublicKey{"k1": &old.PublicKey, "k2": &next.PublicKey}
	after := map[string]*rsa.PublicKey{"k2": &next.PublicKey}
	invalid, unavailable := goaccess.ErrInvalidAccessToken, goaccess.ErrAccessKeysUnavailable
	for _, step := range []struct {
		name      string
		at        time.Duration
		published map[string]*rsa.PublicKey
		token     string
		want      error
		fetches   int
	}{
		{"no keys yet and none to be had", 0, nil, first, unavailable, 1},
		{"a failure is not kept", 0, before, first, nil, 2},
		{"the keys are", 0, before, first, nil, 2},
		{"an unknown key asks again only after a while", 9 * time.Second, both, second, invalid, 2},
		{"a new key is found then", 10 * time.Second, both, second, nil, 3},
		{"an outage", 30 * time.Second, nil, login(t, next, "k3"), unavailable, 4},
		{"leaves the keys in force", 30 * time.Second, nil, first, nil, 4},
		{"until they are five minutes old", 309 * time.Second, after, first, nil, 4},
		{"a withdrawn key is refused then", 310 * time.Second, after, first, invalid, 5},
		{"and its follower is not", 310 * time.Second, after, second, nil, 5},
		{"old keys are no fallback", 610 * time.Second, nil, second, unavailable, 6},
	} {
		now, published = start.Add(step.at), step.published
		got := verifier.Verify(step.token)
		if !errors.Is(got, step.want) || fetches != step.fetches {
			t.Fatalf("%s: got %v after %d fetches, want %v after %d", step.name, got, fetches, step.want, step.fetches)
		}
		if got != nil && strings.Contains(got.Error(), "synthetic-private-upstream") {
			t.Fatalf("%s: the error holds the upstream's text: %v", step.name, got)
		}
	}
}

// issuerFunc stands in for the network of the verifier's own HTTP client.
type issuerFunc func(*http.Request) *http.Response

func (f issuerFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r), nil }

func TestTheCertsComeFromTheIssuerAlone(t *testing.T) {
	key := newKey(t)
	token := login(t, key, "k1")
	certs := func(padding int) string {
		body, err := json.Marshal(map[string]any{
			"keys": []map[string]any{{
				"kty": "RSA",
				"kid": "k1",
				"n":   base64.RawURLEncoding.EncodeToString(key.PublicKey.N.Bytes()),
				"e":   base64.RawURLEncoding.EncodeToString(big.NewInt(int64(key.PublicKey.E)).Bytes()),
			}},
			"padding": strings.Repeat("x", padding),
		})
		if err != nil {
			t.Fatal(err)
		}
		return string(body)
	}
	transport := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = transport })
	for name, tc := range map[string]struct {
		status int
		body   string
		want   error
	}{
		"certs":           {http.StatusOK, certs(0), nil},
		"a redirect":      {http.StatusFound, certs(0), goaccess.ErrAccessKeysUnavailable},
		"an error page":   {http.StatusInternalServerError, certs(0), goaccess.ErrAccessKeysUnavailable},
		"no JSON":         {http.StatusOK, "<html>", goaccess.ErrAccessKeysUnavailable},
		"more than a MiB": {http.StatusOK, certs(1 << 20), goaccess.ErrAccessKeysUnavailable},
	} {
		t.Run(name, func(t *testing.T) {
			var asked []string
			http.DefaultTransport = issuerFunc(func(r *http.Request) *http.Response {
				asked = append(asked, r.URL.String())
				if limit, ok := r.Context().Deadline(); !ok || time.Until(limit) > 5*time.Second {
					t.Errorf("the issuer has until %v to answer", limit)
				}
				answer := httptest.NewRecorder()
				if len(asked) > 1 { // Where the redirect leads, a stranger's certs would be good.
					_, _ = answer.WriteString(certs(0))
					return answer.Result()
				}
				answer.Header().Set("Location", "https://elsewhere.example.com/certs")
				answer.WriteHeader(tc.status)
				_, _ = answer.WriteString(tc.body)
				return answer.Result()
			})
			verifier, err := goaccess.NewVerifier(issuer, audience, goaccess.CallerIdentity, goaccess.Options{
				Now: func() time.Time { return start },
			})
			if err != nil {
				t.Fatal(err)
			}
			if got := verifier.Verify(token); !errors.Is(got, tc.want) {
				t.Fatalf("got %v, want %v", got, tc.want)
			}
			if len(asked) != 1 || asked[0] != certsURL {
				t.Fatalf("asked %v, want only %s", asked, certsURL)
			}
		})
	}
}
