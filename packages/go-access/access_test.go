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
	"sync/atomic"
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

func TestJWKSCacheAndOutage(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	jwksBody, err := json.Marshal(map[string]any{
		"keys": []map[string]any{{
			"kty": "RSA",
			"kid": "k1",
			"n":   base64.RawURLEncoding.EncodeToString(key.PublicKey.N.Bytes()),
			"e":   base64.RawURLEncoding.EncodeToString(big.NewInt(int64(key.PublicKey.E)).Bytes()),
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(jwksBody)
	}))
	defer srv.Close()

	now := time.Unix(1765670400, 0).UTC()
	issuer := "https://synthetic.cloudflareaccess.com"
	audience := strings.Repeat("a", 64)
	verifier, err := goaccess.NewVerifier(issuer, audience, goaccess.CallerIdentity, goaccess.Options{
		Now: func() time.Time { return now },
		FetchKeys: func(string) (map[string]*rsa.PublicKey, error) {
			resp, err := http.Get(srv.URL)
			if err != nil {
				return nil, err
			}
			defer resp.Body.Close()
			var buf [4096]byte
			n, _ := resp.Body.Read(buf[:])
			return goaccess.ParseJWKS(buf[:n])
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	token := signJWT(t, key, map[string]any{"alg": "RS256", "kid": "k1"}, map[string]any{
		"iss": issuer, "aud": []string{audience}, "iat": now.Unix() - 5, "exp": now.Unix() + 60,
		"type": "app", "sub": "u1", "email": "owner@example.test",
	})
	if err := verifier.Verify(token); err != nil {
		t.Fatalf("first verify failed: %v", err)
	}
	if err := verifier.Verify(token); err != nil {
		t.Fatalf("second verify failed: %v", err)
	}
	if hits.Load() != 1 {
		t.Fatalf("expected 1 cached JWKS fetch, got %d", hits.Load())
	}

	down, err := goaccess.NewVerifier(issuer, audience, goaccess.CallerIdentity, goaccess.Options{
		Now: func() time.Time { return now },
		FetchKeys: func(string) (map[string]*rsa.PublicKey, error) {
			return nil, errors.New("synthetic-private-upstream")
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	err = down.Verify(token)
	if !errors.Is(err, goaccess.ErrAccessKeysUnavailable) {
		t.Fatalf("expected ErrAccessKeysUnavailable, got %v", err)
	}
	if strings.Contains(err.Error(), "synthetic-private-upstream") {
		t.Fatalf("error must not leak upstream text: %v", err)
	}
}
