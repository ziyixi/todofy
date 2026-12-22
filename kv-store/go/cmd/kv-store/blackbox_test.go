package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ziyixi/todofy/kv-store/go/auth"
	"github.com/ziyixi/todofy/kv-store/go/engine"
	kvsync "github.com/ziyixi/todofy/kv-store/go/sync"
	gojobkit "github.com/ziyixi/todofy/packages/go-jobkit"
)

const (
	bbReportKey     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	bbPrevReportKey = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
)

// runfile is the absolute path of a file that Bazel names in an environment variable.
func runfile(t *testing.T, name string) string {
	t.Helper()
	raw := os.Getenv(name)
	if raw == "" {
		t.Fatalf("%s is required", name)
	}
	if !filepath.IsAbs(raw) {
		if srcdir, ws := os.Getenv("TEST_SRCDIR"), os.Getenv("TEST_WORKSPACE"); srcdir != "" && ws != "" {
			raw = filepath.Join(srcdir, ws, raw)
		}
	}
	abs, err := filepath.Abs(raw)
	if err != nil {
		t.Fatalf("abs path of %s: %v", name, err)
	}
	return abs
}

func freeTCPPort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer func() { _ = ln.Close() }()
	return ln.Addr().(*net.TCPAddr).Port
}

type loopbackStorage struct {
	expectedKey string
	mu          sync.Mutex
	objects     map[string][]byte
	revisions   map[string]string
	seq         int
	srv         *httptest.Server
}

func newLoopbackStorage(expectedKey string) *loopbackStorage {
	ls := &loopbackStorage{
		expectedKey: expectedKey,
		objects:     make(map[string][]byte),
		revisions:   make(map[string]string),
	}
	ls.srv = httptest.NewServer(http.HandlerFunc(ls.serveHTTP))
	return ls
}

func (l *loopbackStorage) close() { l.srv.Close() }

func (l *loopbackStorage) serveHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("Authorization") != "Bearer "+l.expectedKey {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	if r.Method == http.MethodPost && r.URL.Path == "/api/storage/v1/content" {
		l.handlePut(w, r)
		return
	}
	if r.Method == http.MethodPost && r.URL.Path == "/api/storage/v1/list" {
		l.handleList(w, r)
		return
	}
	if r.Method == http.MethodGet && r.URL.Path == "/api/storage/v1/content" {
		l.handleGet(w, r)
		return
	}
	w.WriteHeader(http.StatusNotFound)
}

func (l *loopbackStorage) handlePut(w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(r.Body)
	var batch struct {
		Objects []struct {
			Key       string `json:"key"`
			SizeBytes int    `json:"size_bytes"`
		} `json:"objects"`
	}
	_ = json.Unmarshal([]byte(r.Header.Get("X-Storage-Batch")), &batch)
	l.mu.Lock()
	defer l.mu.Unlock()
	offset := 0
	for _, item := range batch.Objects {
		chunk := append([]byte(nil), raw[offset:offset+item.SizeBytes]...)
		offset += item.SizeBytes
		if _, exists := l.objects[item.Key]; exists {
			w.WriteHeader(http.StatusConflict)
			return
		}
		l.seq++
		l.objects[item.Key] = chunk
		l.revisions[item.Key] = fmt.Sprintf("rev%d", l.seq)
	}
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte("{}"))
}

func (l *loopbackStorage) handleList(w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(r.Body)
	var req struct {
		Prefix string `json:"prefix"`
	}
	_ = json.Unmarshal(raw, &req)
	l.mu.Lock()
	keys := make([]string, 0, len(l.objects))
	for k := range l.objects {
		if strings.HasPrefix(k, req.Prefix) {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	items := make([]gojobkit.ObjectMeta, 0, len(keys))
	for _, k := range keys {
		items = append(items, gojobkit.ObjectMeta{
			Key:         k,
			Revision:    l.revisions[k],
			SizeBytes:   int64(len(l.objects[k])),
			ContentHash: gojobkit.ContentHash(l.objects[k]),
		})
	}
	l.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"objects": items, "next_cursor": ""})
}

func (l *loopbackStorage) handleGet(w http.ResponseWriter, r *http.Request) {
	key := r.URL.Query().Get("key")
	l.mu.Lock()
	data, ok := l.objects[key]
	l.mu.Unlock()
	if !ok {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}

func bbEnv(storageOrigin string, extra ...string) []string {
	env := []string{
		"PATH=" + os.Getenv("PATH"),
		"KV_STORAGE_ORIGIN=" + storageOrigin,
		"FLEET_REPORT_HMAC_KEY=" + bbReportKey,
		"FLEET_REPORT_HMAC_KEY_PREVIOUS=" + bbPrevReportKey,
		"KV_DERIVED_NAMESPACES=alpha,beta",
		"KV_STORE_RELEASE_REQUEST_ID=req-go-blackbox",
	}
	return append(env, extra...)
}

func startKVServer(t *testing.T, bin, dataDir string, env []string) (string, string, func()) {
	t.Helper()
	pubPort := freeTCPPort(t)
	intPort := freeTCPPort(t)
	cmd := exec.Command(
		bin, "serve",
		"--data-dir", dataDir,
		"--public-port", fmt.Sprintf("%d", pubPort),
		"--internal-port", fmt.Sprintf("%d", intPort),
	)
	cmd.Env = env
	if err := cmd.Start(); err != nil {
		t.Fatalf("start kv-store: %v", err)
	}
	pubURL := fmt.Sprintf("http://127.0.0.1:%d", pubPort)
	intURL := fmt.Sprintf("http://127.0.0.1:%d", intPort)
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		resp, err := http.Get(intURL + "/healthz")
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				return pubURL, intURL, func() {
					_ = cmd.Process.Kill()
					_ = cmd.Wait()
				}
			}
		}
		time.Sleep(30 * time.Millisecond)
	}
	_ = cmd.Process.Kill()
	_ = cmd.Wait()
	t.Fatalf("kv-store did not become ready on /healthz")
	return "", "", nil
}

func runCLICommand(t *testing.T, bin string, env []string, args ...string) map[string]any {
	t.Helper()
	cmd := exec.Command(bin, args...)
	cmd.Env = env
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("cli %v failed: %v\n%s", args, err, string(out))
	}
	var doc map[string]any
	if err := json.Unmarshal(bytes.TrimSpace(out), &doc); err != nil {
		t.Fatalf("parse cli json %q: %v", string(out), err)
	}
	return doc
}

func runJobCommand(bin, dataDir string, env []string, args ...string) (string, error) {
	cmd := exec.Command(bin, append([]string{"job"}, args...)...)
	cmd.Env = append(slices.Clone(env), "KV_DATA_DIR="+dataDir)
	out, err := cmd.CombinedOutput()
	return string(out), err
}

func postJSON(t *testing.T, url, bearer string, body []byte) (int, []byte) {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do request %s: %v", url, err)
	}
	defer func() { _ = resp.Body.Close() }()
	raw, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, raw
}

func TestBlackboxCLIServeSyncRestoreAndProbe(t *testing.T) {
	bin := runfile(t, "KV_STORE_BIN")
	storageKey, err := kvsync.KvStorageKey(bbReportKey)
	if err != nil {
		t.Fatalf("storage key: %v", err)
	}
	alphaTok, err := auth.DeriveNamespaceToken(bbReportKey, "alpha")
	if err != nil {
		t.Fatalf("alpha token: %v", err)
	}
	prevTok, err := auth.DeriveNamespaceToken(bbPrevReportKey, "alpha")
	if err != nil {
		t.Fatalf("prev token: %v", err)
	}
	betaTok, err := auth.DeriveNamespaceToken(bbReportKey, "beta")
	if err != nil {
		t.Fatalf("beta token: %v", err)
	}

	storage := newLoopbackStorage(storageKey)
	defer storage.close()
	root := t.TempDir()
	srcDir := filepath.Join(root, "src")
	dstDir := filepath.Join(root, "dst")
	env := bbEnv(storage.srv.URL)

	pubURL, intURL, stop := startKVServer(t, bin, srcDir, env)
	stPub, _ := postJSON(t, pubURL+"/api/kv/v1/batch-get", alphaTok, []byte(`{"keys":["k1"]}`))
	if stPub != http.StatusUnauthorized {
		stop()
		t.Fatalf("expected 401 on public ingress without Access JWT, got %d", stPub)
	}
	bigBlob := bytes.Repeat([]byte("G"), engine.InlineLimitBytes+2048)
	putBody, _ := json.Marshal(map[string]any{
		"entries": []map[string]any{
			{"key": "k/1", "value_base64": base64.StdEncoding.EncodeToString([]byte("v1")), "fts_text": "alpha blackbox"},
			{"key": "k/big", "value_base64": base64.StdEncoding.EncodeToString(bigBlob)},
		},
	})
	if st, body := postJSON(t, intURL+"/api/kv/v1/batch-put", alphaTok, putBody); st != http.StatusOK {
		stop()
		t.Fatalf("batch-put failed: %d %s", st, string(body))
	}
	if st, body := postJSON(t, intURL+"/api/kv/v1/batch-get", prevTok, []byte(`{"keys":["k/1"]}`)); st != http.StatusOK || !strings.Contains(string(body), `"key":"k/1"`) {
		stop()
		t.Fatalf("previous rotation token failed: %d %s", st, string(body))
	}
	if st, body := postJSON(t, intURL+"/api/kv/v1/batch-get", betaTok, []byte(`{"keys":["k/1"]}`)); st != http.StatusOK || !strings.Contains(string(body), `"missing_keys":["k/1"]`) {
		stop()
		t.Fatalf("beta isolation failed: %d %s", st, string(body))
	}
	stop()

	if out, err := runJobCommand(bin, srcDir, env, "kv-store-backup", "--now"); err != nil ||
		!strings.Contains(out, `"state":"done"`) {
		t.Fatalf("job kv-store-backup: %v\n%s", err, out)
	}
	if out, err := runJobCommand(bin, srcDir, env, "no-such-job"); err == nil {
		t.Fatalf("an unknown job must fail, got %s", out)
	}
	for _, args := range [][]string{{"kv-store-flush"}, {"kv-store-backup", "--now"}} {
		if out, err := runJobCommand(bin, dstDir, env, args...); err == nil {
			t.Fatalf("job %v before the restore must fail, got %s", args, out)
		}
	}
	restoreRes := runCLICommand(t, bin, env, "restore", "--data-dir", dstDir)
	if restoreRes["status"] != "restored" || restoreRes["integrity"] != "ok" {
		t.Fatalf("restore: %+v", restoreRes)
	}

	_, intURL2, stop2 := startKVServer(t, bin, dstDir, env)
	defer stop2()
	if st, body := postJSON(t, intURL2+"/api/kv/v1/search", alphaTok, []byte(`{"query":"blackbox","limit":5}`)); st != http.StatusOK || !strings.Contains(string(body), `"key":"k/1"`) {
		t.Fatalf("restored search failed: %d %s", st, string(body))
	}

	verifyIdentityAndProbeSubcommands(t, bin, root)
}

func verifyIdentityAndProbeSubcommands(t *testing.T, bin, root string) {
	t.Helper()
	sha := strings.Repeat("1", 40)
	infoPath := filepath.Join(root, "build-info.json")
	raw, _ := json.Marshal(map[string]string{
		"source_sha":      sha,
		"access_issuer":   "https://synthetic.cloudflareaccess.com",
		"access_audience": strings.Repeat("a", 64),
	})
	if err := os.WriteFile(infoPath, raw, 0o644); err != nil {
		t.Fatalf("write build-info: %v", err)
	}
	env := append(os.Environ(), "SERVICE_BUILD_INFO="+infoPath, "EXPECTED_SHA="+sha)
	ident := runCLICommand(t, bin, env, "identity")
	if ident["source_sha"] != sha {
		t.Fatalf("identity mismatch: %+v", ident)
	}
	cmd := exec.Command(bin, "probe")
	cmd.Env = env
	out, err := cmd.CombinedOutput()
	if err != nil || !strings.Contains(string(out), "KV image acceptance passed") {
		t.Fatalf("probe failed: err=%v out=%s", err, string(out))
	}
}
