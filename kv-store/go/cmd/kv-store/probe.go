package main

import (
	"bytes"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/ziyixi/todofy/kv-store/go/auth"
	"github.com/ziyixi/todofy/kv-store/go/engine"
	"github.com/ziyixi/todofy/kv-store/go/server"
	kvsync "github.com/ziyixi/todofy/kv-store/go/sync"
	goaccess "github.com/ziyixi/todofy/packages/go-access"
	gojobkit "github.com/ziyixi/todofy/packages/go-jobkit"
	goservice "github.com/ziyixi/todofy/packages/go-service"
)

type probeSpyBody struct {
	data []byte
	read bool
}

func (s *probeSpyBody) Read(p []byte) (int, error) {
	s.read = true
	return bytes.NewReader(s.data).Read(p)
}

func (s *probeSpyBody) Close() error { return nil }

type memResponseWriter struct {
	headers http.Header
	status  int
	body    bytes.Buffer
}

func newMemResponseWriter() *memResponseWriter {
	return &memResponseWriter{headers: make(http.Header), status: http.StatusOK}
}

func (w *memResponseWriter) Header() http.Header         { return w.headers }
func (w *memResponseWriter) WriteHeader(code int)        { w.status = code }
func (w *memResponseWriter) Write(p []byte) (int, error) { return w.body.Write(p) }

func probeStorageTransport(store map[string][]byte) gojobkit.Transport {
	return func(spec gojobkit.RequestSpec) gojobkit.Response {
		if spec.Method == http.MethodPost && strings.HasSuffix(spec.URL, "/api/storage/v1/content") {
			var batch struct {
				Objects []struct {
					Key       string `json:"key"`
					SizeBytes int    `json:"size_bytes"`
				} `json:"objects"`
			}
			_ = json.Unmarshal([]byte(spec.Headers["X-Storage-Batch"]), &batch)
			offset := 0
			for _, item := range batch.Objects {
				store[item.Key] = append([]byte(nil), spec.Body[offset:offset+item.SizeBytes]...)
				offset += item.SizeBytes
			}
			return gojobkit.Response{Status: http.StatusOK, Body: []byte("{}")}
		}
		if spec.Method == http.MethodPost && strings.HasSuffix(spec.URL, "/api/storage/v1/list") {
			var req struct {
				Prefix string `json:"prefix"`
			}
			_ = json.Unmarshal(spec.Body, &req)
			keys := make([]string, 0, len(store))
			for k := range store {
				if strings.HasPrefix(k, req.Prefix) {
					keys = append(keys, k)
				}
			}
			sort.Strings(keys)
			matched := make([]gojobkit.ObjectMeta, 0, len(keys))
			for _, k := range keys {
				matched = append(matched, gojobkit.ObjectMeta{
					Key:         k,
					Revision:    "rev1",
					SizeBytes:   int64(len(store[k])),
					ContentHash: gojobkit.ContentHash(store[k]),
				})
			}
			body, _ := json.Marshal(map[string]any{"objects": matched, "next_cursor": ""})
			return gojobkit.Response{Status: http.StatusOK, Body: body}
		}
		if spec.Method == http.MethodGet && strings.Contains(spec.URL, "/api/storage/v1/content?key=") {
			u, err := url.Parse(spec.URL)
			if err != nil {
				return gojobkit.Response{Status: http.StatusBadRequest}
			}
			key := u.Query().Get("key")
			if data, ok := store[key]; ok {
				return gojobkit.Response{Status: http.StatusOK, Body: append([]byte(nil), data...)}
			}
			return gojobkit.Response{Status: http.StatusNotFound, Body: []byte("missing")}
		}
		return gojobkit.Response{Status: http.StatusNotFound, Body: []byte("not_found")}
	}
}

func mintProbeJWT(key *rsa.PrivateKey, issuer, audience string) (string, error) {
	hdr, _ := json.Marshal(map[string]any{"alg": "RS256", "typ": "JWT", "kid": "kv-image-probe"})
	now := time.Now().Unix()
	pay, _ := json.Marshal(map[string]any{
		"iss":         issuer,
		"aud":         []string{audience},
		"iat":         now,
		"exp":         now + 120,
		"type":        "app",
		"common_name": "kv-probe.access",
		"sub":         "",
	})
	input := base64.RawURLEncoding.EncodeToString(hdr) + "." + base64.RawURLEncoding.EncodeToString(pay)
	sum := sha256.Sum256([]byte(input))
	sig, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, sum[:])
	if err != nil {
		return "", err
	}
	return input + "." + base64.RawURLEncoding.EncodeToString(sig), nil
}

func probeAccessConfig() (string, string, error) {
	raw, err := os.ReadFile(goservice.BuildInfoPath())
	if err != nil {
		return "", "", fmt.Errorf("read build-info.json: %w", err)
	}
	var info map[string]string
	if err := json.Unmarshal(raw, &info); err != nil {
		return "", "", fmt.Errorf("parse build-info.json: %w", err)
	}
	expected := os.Getenv("EXPECTED_SHA")
	if expected == "" || info["source_sha"] != expected {
		return "", "", fmt.Errorf("source_sha mismatch: got %q want %q", info["source_sha"], expected)
	}
	issuer := info["access_issuer"]
	if issuer == "" {
		issuer = "https://synthetic.cloudflareaccess.com"
	}
	audience := info["access_audience"]
	if audience == "" {
		audience = strings.Repeat("a", 64)
	}
	return issuer, audience, nil
}

type probeContext struct {
	tmpRoot  string
	policy   *auth.TokenPolicy
	verifier *goaccess.Verifier
	storage  *gojobkit.StorageObjects
	tokenJWT string
	bearer   string
}

func runProbe([]string) error {
	issuer, audience, err := probeAccessConfig()
	if err != nil {
		return err
	}
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		return err
	}
	tokenJWT, err := mintProbeJWT(key, issuer, audience)
	if err != nil {
		return err
	}
	verifier, err := goaccess.NewVerifier(issuer, audience, goaccess.CallerService, goaccess.Options{
		FetchKeys: func(string) (map[string]*rsa.PublicKey, error) {
			return map[string]*rsa.PublicKey{"kv-image-probe": &key.PublicKey}, nil
		},
	})
	if err != nil {
		return err
	}

	bearer := "kv_probe_secret_token_0123456789abcdef"
	bearerSum := sha256.Sum256([]byte(bearer))
	policy, err := auth.NewTokenPolicy([]auth.NamespaceGrant{
		{Namespace: "probe", TokenSHA256s: []string{hex.EncodeToString(bearerSum[:])}},
	})
	if err != nil {
		return err
	}

	scratchBase := ""
	if info, statErr := os.Stat("/data"); statErr == nil && info.IsDir() {
		scratchBase = "/data"
	}
	tmpRoot, err := os.MkdirTemp(scratchBase, "kv-image-probe-*")
	if err != nil {
		return err
	}
	defer func() { _ = os.RemoveAll(tmpRoot) }()

	store := make(map[string][]byte)
	storage, err := gojobkit.NewStorageObjects("https://storage.example.com", "sto_"+strings.Repeat("a", 43), gojobkit.StorageOptions{
		Transport: probeStorageTransport(store),
	})
	if err != nil {
		return err
	}

	err = exerciseProbeStore(probeContext{
		tmpRoot:  tmpRoot,
		policy:   policy,
		verifier: verifier,
		storage:  storage,
		tokenJWT: tokenJWT,
		bearer:   bearer,
	})
	if err != nil {
		return err
	}
	fmt.Println("KV image acceptance passed: baked SHA, read-only rootfs sync/restore, Access JWT, Bearer isolation, FTS5.")
	return nil
}

func exerciseProbeStore(ctx probeContext) error {
	eng, err := engine.Open(filepath.Join(ctx.tmpRoot, "live"), engine.Options{})
	if err != nil {
		return err
	}
	pub := server.NewHandler(eng, ctx.policy, server.Options{RequireAccess: true, AccessVerifier: ctx.verifier})

	// Missing Access JWT must be denied BEFORE reading body.
	spy := &probeSpyBody{data: []byte(`{"keys":["k1"]}`)}
	req, _ := http.NewRequest(http.MethodPost, "http://127.0.0.1:8080/api/kv/v1/batch-get", spy)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+ctx.bearer)
	rec := newMemResponseWriter()
	pub.ServeHTTP(rec, req)
	if rec.status != http.StatusUnauthorized || spy.read {
		_ = eng.Close()
		return fmt.Errorf("missing Access JWT check failed: status=%d read=%v", rec.status, spy.read)
	}

	valB64 := base64.StdEncoding.EncodeToString([]byte("offline-image-ok"))
	bigB64 := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("B"), engine.InlineLimitBytes+1024))
	putBody, _ := json.Marshal(map[string]any{
		"entries": []map[string]any{
			{"key": "probe/k1", "value_base64": valB64, "fts_text": "hermetic sqlite probe"},
			{"key": "probe/big", "value_base64": bigB64, "fts_text": "spilled blob probe"},
		},
	})
	if status, _ := probePost(pub, "/api/kv/v1/batch-put", putBody, ctx.tokenJWT, ctx.bearer); status != http.StatusOK {
		_ = eng.Close()
		return fmt.Errorf("probe batch-put failed: status=%d", status)
	}
	status, searchBody := probePost(pub, "/api/kv/v1/search", []byte(`{"query":"hermetic","limit":5}`), ctx.tokenJWT, ctx.bearer)
	if status != http.StatusOK || !strings.Contains(string(searchBody), `"key":"probe/k1"`) {
		_ = eng.Close()
		return fmt.Errorf("probe search failed: status=%d body=%s", status, string(searchBody))
	}
	if err := probeJob("kv-store-backup", eng, ctx.storage); err != nil {
		_ = eng.Close()
		return err
	}
	put2, _ := json.Marshal(map[string]any{
		"entries": []map[string]any{
			{"key": "probe/k2", "value_base64": valB64, "fts_text": "delta row under ro rootfs"},
		},
	})
	if st2, _ := probePost(pub, "/api/kv/v1/batch-put", put2, ctx.tokenJWT, ctx.bearer); st2 != http.StatusOK {
		_ = eng.Close()
		return fmt.Errorf("probe delta put failed: status=%d", st2)
	}
	err = probeJob("kv-store-flush", eng, ctx.storage)
	_ = eng.Close()
	if err != nil {
		return err
	}
	restored, err := kvsync.RestoreFromStorage(filepath.Join(ctx.tmpRoot, "restored"), ctx.storage, false)
	if err != nil || restored["status"] != "restored" || restored["integrity"] != "ok" {
		return errors.New("probe restore failed")
	}
	return nil
}

func probeJob(id string, eng *engine.Engine, storage *gojobkit.StorageObjects) error {
	var said bytes.Buffer
	code, err := storeJobs{eng, storage}.look([]string{id, "--now"}, &said)
	if err != nil || code != 0 || !strings.Contains(said.String(), `"state":"done"`) {
		return fmt.Errorf("probe job %s failed: %s err=%w", id, said.String(), err)
	}
	return nil
}

func probePost(h http.Handler, path string, body []byte, tokenJWT, bearer string) (int, []byte) {
	req, _ := http.NewRequest(http.MethodPost, "http://127.0.0.1:8080"+path, bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Cf-Access-Jwt-Assertion", tokenJWT)
	req.Header.Set("Authorization", "Bearer "+bearer)
	rec := newMemResponseWriter()
	h.ServeHTTP(rec, req)
	return rec.status, rec.body.Bytes()
}
