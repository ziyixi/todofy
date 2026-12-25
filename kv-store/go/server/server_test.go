package server

import (
	"bytes"
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ziyixi/todofy/kv-store/go/auth"
	"github.com/ziyixi/todofy/kv-store/go/engine"
	goaccess "github.com/ziyixi/todofy/packages/go-access"
	goservice "github.com/ziyixi/todofy/packages/go-service"
)

const (
	testTokenAlpha = "kv_alpha_secret_token_0123456789abcdef"
	testTokenBeta  = "kv_beta_secret_token_fedcba9876543210"
)

func shaHex(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

type spyBody struct {
	data []byte
	read bool
}

func (s *spyBody) Read(p []byte) (int, error) {
	s.read = true
	return bytes.NewReader(s.data).Read(p)
}

func (s *spyBody) Close() error { return nil }

func mintTestJWT(t *testing.T, key *rsa.PrivateKey, issuer, audience, kid string) string {
	t.Helper()
	hdrBytes, _ := json.Marshal(map[string]any{"alg": "RS256", "typ": "JWT", "kid": kid})
	now := time.Now().Unix()
	payBytes, _ := json.Marshal(map[string]any{
		"iss":         issuer,
		"aud":         []string{audience},
		"iat":         now,
		"exp":         now + 120,
		"type":        "app",
		"common_name": "kv-client.access",
		"sub":         "",
	})
	signingInput := base64.RawURLEncoding.EncodeToString(hdrBytes) + "." + base64.RawURLEncoding.EncodeToString(payBytes)
	digest := sha256.Sum256([]byte(signingInput))
	sig, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, digest[:])
	if err != nil {
		t.Fatalf("sign jwt: %v", err)
	}
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(sig)
}

func newTestPolicy(t *testing.T) *auth.TokenPolicy {
	t.Helper()
	p, err := auth.NewTokenPolicy([]auth.NamespaceGrant{
		{Namespace: "alpha", TokenSHA256s: []string{shaHex([]byte(testTokenAlpha))}},
		{Namespace: "beta", TokenSHA256s: []string{shaHex([]byte(testTokenBeta))}},
	})
	if err != nil {
		t.Fatalf("policy: %v", err)
	}
	return p
}

func TestPublicIngressVerifiesAccessBeforeReadingBody(t *testing.T) {
	eng, err := engine.Open(filepath.Join(t.TempDir(), "data"), engine.Options{})
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer eng.Close()

	key, _ := rsa.GenerateKey(rand.Reader, 2048)
	issuer := "https://team.cloudflareaccess.com"
	audience := strings.Repeat("a", 64)
	verifier, err := goaccess.NewVerifier(issuer, audience, goaccess.CallerService, goaccess.Options{
		FetchKeys: func(string) (map[string]*rsa.PublicKey, error) {
			return map[string]*rsa.PublicKey{"kv-test": &key.PublicKey}, nil
		},
	})
	if err != nil {
		t.Fatalf("verifier: %v", err)
	}

	h := NewHandler(eng, newTestPolicy(t), Options{RequireAccess: true, AccessVerifier: verifier})
	body := &spyBody{data: []byte(`{"keys":["k1"]}`)}
	req := httptest.NewRequest(http.MethodPost, "/api/kv/v1/batch-get", body)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+testTokenAlpha)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d (%s)", rec.Code, rec.Body.String())
	}
	if body.read {
		t.Fatalf("public ingress read request body before rejecting missing Access JWT")
	}
}

func TestDualIngressRoundtripIsolationAndSlowBlobDoesNotBlockHealthz(t *testing.T) {
	root := t.TempDir()
	eng, err := engine.Open(filepath.Join(root, "data"), engine.Options{})
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer eng.Close()

	key, _ := rsa.GenerateKey(rand.Reader, 2048)
	issuer := "https://team.cloudflareaccess.com"
	audience := strings.Repeat("a", 64)
	verifier, _ := goaccess.NewVerifier(issuer, audience, goaccess.CallerService, goaccess.Options{
		FetchKeys: func(string) (map[string]*rsa.PublicKey, error) {
			return map[string]*rsa.PublicKey{"kv-test": &key.PublicKey}, nil
		},
	})
	accessJWT := mintTestJWT(t, key, issuer, audience, "kv-test")
	policy := newTestPolicy(t)

	intH := NewHandler(eng, policy, Options{RequireAccess: false})
	pubH := NewHandler(eng, policy, Options{RequireAccess: true, AccessVerifier: verifier})

	// Put via internal ingress.
	valB64 := base64.StdEncoding.EncodeToString([]byte("secret-alpha-payload"))
	putBody, _ := json.Marshal(map[string]any{
		"entries": []map[string]any{{"key": "note/1", "value_base64": valB64, "fts_text": "quantum gravity"}},
	})
	req := httptest.NewRequest(http.MethodPost, "/api/kv/v1/batch-put", bytes.NewReader(putBody))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+testTokenAlpha)
	rec := httptest.NewRecorder()
	intH.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("batch-put failed: %d %s", rec.Code, rec.Body.String())
	}

	// Beta cannot see alpha's key.
	getReq := httptest.NewRequest(http.MethodPost, "/api/kv/v1/batch-get", strings.NewReader(`{"keys":["note/1"]}`))
	getReq.Header.Set("Content-Type", "application/json")
	getReq.Header.Set("Authorization", "Bearer "+testTokenBeta)
	getRec := httptest.NewRecorder()
	intH.ServeHTTP(getRec, getReq)
	if getRec.Code != http.StatusOK || !strings.Contains(getRec.Body.String(), `"missing_keys":["note/1"]`) {
		t.Fatalf("expected beta isolation, got %d %s", getRec.Code, getRec.Body.String())
	}

	// Public ingress with Access JWT + Bearer searches alpha.
	sReq := httptest.NewRequest(http.MethodPost, "/api/kv/v1/search", strings.NewReader(`{"query":"quantum","limit":10}`))
	sReq.Header.Set("Content-Type", "application/json")
	sReq.Header.Set("Cf-Access-Jwt-Assertion", accessJWT)
	sReq.Header.Set("Authorization", "Bearer "+testTokenAlpha)
	sRec := httptest.NewRecorder()
	pubH.ServeHTTP(sRec, sReq)
	if sRec.Code != http.StatusOK || !strings.Contains(sRec.Body.String(), `"key":"note/1"`) {
		t.Fatalf("public search failed: %d %s", sRec.Code, sRec.Body.String())
	}

	// Slow remote blob fetch must NEVER block /healthz.
	blobRaw := bytes.Repeat([]byte("C"), engine.InlineLimitBytes+2048)
	blobSHA := shaHex(blobRaw)
	if _, _, err := eng.BatchPut("alpha", []engine.PutSpec{{Key: "cold/1", Value: blobRaw}}); err != nil {
		t.Fatalf("put cold blob: %v", err)
	}
	_ = eng.MarkBlobsUploaded([]string{blobSHA})
	_ = os.Remove(filepath.Join(root, "data", "blobs", blobSHA[:2], blobSHA))

	entered := make(chan struct{})
	release := make(chan struct{})
	slowH := NewHandler(eng, policy, Options{
		RequireAccess: false,
		FetchBlob: func(context.Context, string) ([]byte, error) {
			close(entered)
			<-release
			return blobRaw, nil
		},
	})
	ts := httptest.NewServer(slowH)
	defer ts.Close()

	blobDone := make(chan int, 1)
	go func() {
		r, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/kv/v1/blobs/"+blobSHA, nil)
		r.Header.Set("Authorization", "Bearer "+testTokenAlpha)
		resp, err := http.DefaultClient.Do(r)
		if err != nil {
			blobDone <- 0
			return
		}
		_ = resp.Body.Close()
		blobDone <- resp.StatusCode
	}()

	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		t.Fatalf("slow fetcher never entered")
	}

	healthClient := &http.Client{Timeout: 500 * time.Millisecond}
	hResp, err := healthClient.Get(ts.URL + "/healthz")
	if err != nil || hResp.StatusCode != http.StatusOK {
		t.Fatalf("/healthz blocked during slow remote blob fetch: err=%v resp=%v", err, hResp)
	}
	_ = hResp.Body.Close()
	close(release)
	if status := <-blobDone; status != http.StatusOK {
		t.Fatalf("expected 200 from slow blob fetch, got %d", status)
	}
}

// Whoever asks for a blob must be able to tell one that is lost for good from a Storage that does not answer.
func TestBlobWhoseLocalFileIsGone(t *testing.T) {
	raw := bytes.Repeat([]byte("C"), engine.InlineLimitBytes+2048)
	digest := shaHex(raw)
	for name, test := range map[string]struct {
		status int
		body   string
		want   int
		reason string
	}{
		"gone in Storage":    {http.StatusNotFound, "", http.StatusNotFound, "KV_BLOB_NOT_FOUND"},
		"damaged in Storage": {http.StatusOK, "other bytes", http.StatusNotFound, "KV_REMOTE_BLOB_CORRUPT"},
		"a refused key":      {http.StatusForbidden, "", http.StatusInternalServerError, "KV_REMOTE_BLOB_REFUSED"},
		"Storage is down":    {http.StatusServiceUnavailable, "", http.StatusServiceUnavailable, "STORAGE_UNAVAILABLE"},
		"still in Storage":   {http.StatusOK, string(raw), http.StatusOK, ""},
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			eng, err := engine.Open(dir, engine.Options{})
			if err != nil {
				t.Fatal(err)
			}
			defer eng.Close()
			if _, _, err := eng.BatchPut("alpha", []engine.PutSpec{{Key: "text", Value: raw}}); err != nil {
				t.Fatal(err)
			}
			if err := os.Remove(filepath.Join(dir, "blobs", digest[:2], digest)); err != nil {
				t.Fatal(err)
			}
			remote := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(test.status)
				_, _ = w.Write([]byte(test.body))
			}))
			defer remote.Close()
			storage, err := goservice.DependencySpec{
				ID: "storage", Attempt: time.Second, Deadline: 3 * time.Second, Attempts: 1,
			}.OpenAt(remote.URL, "synthetic")
			if err != nil {
				t.Fatal(err)
			}
			req := httptest.NewRequest(http.MethodGet, "/api/kv/v1/blobs/"+digest, nil)
			req.Header.Set("Authorization", "Bearer "+testTokenAlpha)
			rec := httptest.NewRecorder()
			NewHandler(eng, newTestPolicy(t), Options{FetchBlob: RemoteBlobs(storage)}).ServeHTTP(rec, req)
			if rec.Code != test.want || !strings.Contains(rec.Body.String(), test.reason) {
				t.Fatalf("got %d %.300s", rec.Code, rec.Body.String())
			}
		})
	}
}
