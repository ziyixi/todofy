package auth

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func hashStr(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func TestDerivedTokensAndRotation(t *testing.T) {
	reportKey := strings.Repeat("a", 64)
	tokArchive, err := DeriveNamespaceToken(reportKey, "private-archive")
	if err != nil {
		t.Fatalf("derive archive: %v", err)
	}
	tokDefault, err := DeriveNamespaceToken(reportKey, "default")
	if err != nil {
		t.Fatalf("derive default: %v", err)
	}
	if !strings.HasPrefix(tokArchive, "kv_") || len(tokArchive) != 67 || tokArchive == tokDefault {
		t.Fatalf("unexpected derived tokens: %q %q", tokArchive, tokDefault)
	}

	prevKey := strings.Repeat("b", 64)
	prevTok, err := DeriveNamespaceToken(prevKey, "private-archive")
	if err != nil {
		t.Fatalf("derive prev: %v", err)
	}
	policy, err := PolicyFromDerivedNamespaces(reportKey, []string{"private-archive", "default"}, prevKey, nil)
	if err != nil {
		t.Fatalf("policy: %v", err)
	}
	if ns, kvErr := policy.AuthenticateBearer("Bearer " + tokArchive); kvErr != nil || ns != "private-archive" {
		t.Fatalf("current token failed: ns=%q err=%v", ns, kvErr)
	}
	if ns, kvErr := policy.AuthenticateBearer("Bearer " + prevTok); kvErr != nil || ns != "private-archive" {
		t.Fatalf("previous token failed: ns=%q err=%v", ns, kvErr)
	}
	if ns, kvErr := policy.AuthenticateBearer("Bearer " + tokDefault); kvErr != nil || ns != "default" {
		t.Fatalf("default token failed: ns=%q err=%v", ns, kvErr)
	}
	if _, kvErr := policy.AuthenticateBearer("Bearer kv_" + strings.Repeat("0", 64)); kvErr == nil || kvErr.Reason != "KV_AUTH_INVALID" {
		t.Fatalf("expected KV_AUTH_INVALID, got %v", kvErr)
	}
	if _, kvErr := policy.AuthenticateBearer(""); kvErr == nil || kvErr.Reason != "KV_AUTH_REQUIRED" {
		t.Fatalf("expected KV_AUTH_REQUIRED, got %v", kvErr)
	}
}

func TestPolicyFromJSONAndBuildInfo(t *testing.T) {
	tok := "kv_alpha_secret_token_0123456789abcdef"
	raw, _ := json.Marshal(map[string]any{
		"namespaces": map[string]any{
			"alpha": map[string]any{
				"token_sha256": hashStr(tok),
				"quota_bytes":  1024,
			},
		},
	})
	p, err := PolicyFromJSON(raw)
	if err != nil {
		t.Fatalf("from json: %v", err)
	}
	if p.Quotas["alpha"] != 1024 {
		t.Fatalf("expected quota 1024, got %d", p.Quotas["alpha"])
	}
	if ns, kvErr := p.AuthenticateBearer("Bearer " + tok); kvErr != nil || ns != "alpha" {
		t.Fatalf("auth failed: ns=%q err=%v", ns, kvErr)
	}

	infoPath := filepath.Join(t.TempDir(), "build-info.json")
	sha := strings.Repeat("1", 40)
	infoBytes, _ := json.Marshal(map[string]string{
		"source_sha":      sha,
		"access_issuer":   "https://synthetic.cloudflareaccess.com",
		"access_audience": strings.Repeat("a", 64),
	})
	if err := os.WriteFile(infoPath, infoBytes, 0o644); err != nil {
		t.Fatalf("write info: %v", err)
	}
	if got := BakedSourceSHA(infoPath); got != sha {
		t.Fatalf("BakedSourceSHA=%q want=%q", got, sha)
	}
	if v, kvErr := BakedAccessVerifier(infoPath); kvErr != nil || v == nil {
		t.Fatalf("BakedAccessVerifier failed: %v", kvErr)
	}
}
