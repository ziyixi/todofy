package gojobkit_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	gojobkit "github.com/ziyixi/todofy/packages/go-jobkit"
)

const (
	testOrigin = "https://storage.example.test"
	testKey    = "sto_kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk"
)

type jobkitVectors struct {
	Origins []struct {
		Origin string `json:"origin"`
		Valid  bool   `json:"valid"`
	} `json:"origins"`
	Codes []struct {
		Code    string `json:"code"`
		Meaning string `json:"meaning"`
		Valid   bool   `json:"valid"`
	} `json:"codes"`
	RetryDelays []struct {
		Status        int    `json:"status"`
		RetryAfter    string `json:"retry_after"`
		Attempt       int    `json:"attempt"`
		MaxDelay      int    `json:"max_delay"`
		ExpectSeconds int    `json:"expect_seconds"`
	} `json:"retry_delays"`
	ContentHashes []struct {
		Name      string `json:"name"`
		Fill      string `json:"fill"`
		Repeat    int    `json:"repeat"`
		ExpectHex string `json:"expect_hex"`
	} `json:"content_hashes"`
	StorageKeys []struct {
		ReportKey  string `json:"report_key"`
		Info       string `json:"info"`
		ExpectKey  string `json:"expect_key"`
		ExpectCode string `json:"expect_code"`
	} `json:"storage_keys"`
	StorageErrors []struct {
		Op         string `json:"op"`
		Statuses   []int  `json:"statuses"`
		ExpectCode string `json:"expect_code"`
	} `json:"storage_errors"`
}

func loadVectors(t *testing.T) jobkitVectors {
	t.Helper()
	path := os.Getenv("JOBKIT_CASES")
	if path == "" {
		path = filepath.Join("..", "py-jobkit", "testdata", "jobkit-cases.json")
	} else if !filepath.IsAbs(path) && os.Getenv("TEST_SRCDIR") != "" {
		path = filepath.Join(os.Getenv("TEST_SRCDIR"), os.Getenv("TEST_WORKSPACE"), path)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read jobkit vectors: %v", err)
	}
	var vec jobkitVectors
	if err := json.Unmarshal(raw, &vec); err != nil {
		t.Fatalf("parse jobkit vectors: %v", err)
	}
	return vec
}

type fakeStorage struct {
	statuses     []int
	page         int
	provenBackup string
	objects      map[string][]byte
	batches      [][]string
	headers      []map[string]string
}

func newFakeStorage(statuses []int, page int, proven string) *fakeStorage {
	if page <= 0 {
		page = 3
	}
	return &fakeStorage{
		statuses:     slices.Clone(statuses),
		page:         page,
		provenBackup: proven,
		objects:      make(map[string][]byte),
	}
}

func (f *fakeStorage) transport(spec gojobkit.RequestSpec) gojobkit.Response {
	lowerHeaders := make(map[string]string, len(spec.Headers))
	for k, v := range spec.Headers {
		lowerHeaders[strings.ToLower(k)] = v
	}
	f.headers = append(f.headers, lowerHeaders)
	status := http.StatusOK
	if len(f.statuses) > 0 {
		status = f.statuses[0]
		f.statuses = f.statuses[1:]
	}
	if status != http.StatusOK {
		hdr := map[string]string{}
		if status == http.StatusTooManyRequests {
			hdr["retry-after"] = "1"
		}
		return gojobkit.Response{Status: status, Headers: hdr}
	}
	u, _ := url.Parse(spec.URL)
	switch {
	case spec.Method == http.MethodPost && u.Path == "/api/storage/v1/content":
		return f.handlePutContent(lowerHeaders["x-storage-batch"], spec.Body)
	case spec.Method == http.MethodPost && u.Path == "/api/storage/v1/list":
		return f.handleList(spec.Body)
	case spec.Method == http.MethodGet && u.Path == "/api/storage/v1/content":
		return f.handleGetContent(u.Query().Get("key"), spec.Limit)
	default:
		return gojobkit.Response{Status: 405}
	}
}

func (f *fakeStorage) handlePutContent(batchHeader string, body []byte) gojobkit.Response {
	var manifest struct {
		Objects []struct {
			Key         string `json:"key"`
			SizeBytes   int    `json:"size_bytes"`
			ContentHash string `json:"content_hash"`
		} `json:"objects"`
		ContentHash string `json:"content_hash"`
	}
	if err := json.Unmarshal([]byte(batchHeader), &manifest); err != nil {
		return gojobkit.Response{Status: 400}
	}
	offset := 0
	var keys []string
	for _, entry := range manifest.Objects {
		seg := body[offset : offset+entry.SizeBytes]
		if gojobkit.ContentHash(seg) != entry.ContentHash {
			return gojobkit.Response{Status: 400}
		}
		f.objects[entry.Key] = slices.Clone(seg)
		keys = append(keys, entry.Key)
		offset += entry.SizeBytes
	}
	if offset != len(body) || gojobkit.ContentHash(body) != manifest.ContentHash {
		return gojobkit.Response{Status: 400}
	}
	f.batches = append(f.batches, keys)
	return gojobkit.Response{Status: 200, Body: []byte("{}")}
}

func (f *fakeStorage) handleList(reqBody []byte) gojobkit.Response {
	var q struct {
		Prefix string `json:"prefix"`
		Cursor string `json:"cursor"`
	}
	_ = json.Unmarshal(reqBody, &q)
	var matched []string
	for k := range f.objects {
		if strings.HasPrefix(k, q.Prefix) {
			matched = append(matched, k)
		}
	}
	sort.Strings(matched)
	start, _ := strconv.Atoi(q.Cursor)
	end := min(start+f.page, len(matched))
	objs := make([]map[string]any, 0, end-start)
	for i, k := range matched[start:end] {
		objs = append(objs, map[string]any{
			"key":          k,
			"revision":     fmt.Sprintf("rev%d", i),
			"size_bytes":   len(f.objects[k]),
			"content_hash": gojobkit.ContentHash(f.objects[k]),
		})
	}
	nextCursor := ""
	if end < len(matched) {
		nextCursor = strconv.Itoa(end)
	}
	body, _ := json.Marshal(map[string]any{"objects": objs, "next_cursor": nextCursor})
	hdr := map[string]string{}
	if f.provenBackup != "" {
		hdr["x-storage-proven-backup"] = f.provenBackup
	}
	return gojobkit.Response{Status: 200, Headers: hdr, Body: body}
}

func (f *fakeStorage) handleGetContent(key string, limit int) gojobkit.Response {
	data, ok := f.objects[key]
	if !ok {
		return gojobkit.Response{Status: 404}
	}
	if len(data) > limit+1 {
		data = data[:limit+1]
	}
	return gojobkit.Response{Status: 200, Body: data}
}

func TestSharedJobkitVectors(t *testing.T) {
	vec := loadVectors(t)
	noopSleep := func(time.Duration) {}

	t.Run("origins", func(t *testing.T) {
		for _, tc := range vec.Origins {
			_, err := gojobkit.NewStorageObjects(tc.Origin, testKey, gojobkit.StorageOptions{})
			if tc.Valid && err != nil {
				t.Fatalf("origin %q: expected valid, got %v", tc.Origin, err)
			}
			if !tc.Valid && err == nil {
				t.Fatalf("origin %q: expected invalid", tc.Origin)
			}
		}
	})

	t.Run("codes", func(t *testing.T) {
		for _, tc := range vec.Codes {
			err := gojobkit.DeclareCodes(map[string]string{tc.Code: tc.Meaning})
			if tc.Valid && err != nil {
				t.Fatalf("code %q: expected valid, got %v", tc.Code, err)
			}
			if !tc.Valid && err == nil {
				t.Fatalf("code %q: expected invalid", tc.Code)
			}
		}
	})

	t.Run("retry_delays", func(t *testing.T) {
		for _, tc := range vec.RetryDelays {
			hdr := map[string]string{}
			if tc.RetryAfter != "" {
				hdr["retry-after"] = tc.RetryAfter
			}
			got := gojobkit.RetryDelay(gojobkit.Response{Status: tc.Status, Headers: hdr}, tc.Attempt, time.Duration(tc.MaxDelay)*time.Second)
			want := time.Duration(tc.ExpectSeconds) * time.Second
			if got != want {
				t.Fatalf("RetryDelay(status=%d, after=%q, attempt=%d)=%v, want %v", tc.Status, tc.RetryAfter, tc.Attempt, got, want)
			}
		}
	})

	t.Run("content_hashes", func(t *testing.T) {
		for _, tc := range vec.ContentHashes {
			data := bytes.Repeat([]byte(tc.Fill), tc.Repeat)
			got := gojobkit.ContentHash(data)
			if got != tc.ExpectHex {
				t.Fatalf("ContentHash(%s)=%s, want %s", tc.Name, got, tc.ExpectHex)
			}
		}
	})

	t.Run("storage_errors", func(t *testing.T) {
		for _, tc := range vec.StorageErrors {
			fake := newFakeStorage(tc.Statuses, 3, "")
			store, err := gojobkit.NewStorageObjects(testOrigin, testKey, gojobkit.StorageOptions{
				Transport: fake.transport,
				Sleep:     noopSleep,
			})
			if err != nil {
				t.Fatal(err)
			}
			var gotErr error
			switch tc.Op {
			case "put_alone":
				gotErr = store.PutAlone("b/manifest.json", []byte("{}"))
			case "keys":
				_, gotErr = store.Keys("a/")
			case "read":
				_, gotErr = store.Read("a/missing", 10)
			default:
				t.Fatalf("unknown op %q", tc.Op)
			}
			var je *gojobkit.JobError
			if !errors.As(gotErr, &je) || je.Code != tc.ExpectCode {
				t.Fatalf("op=%s statuses=%v: got %v, want code %s", tc.Op, tc.Statuses, gotErr, tc.ExpectCode)
			}
		}
	})
}

func TestStorageBatching(t *testing.T) {
	fake := newFakeStorage(nil, 2, "manifests/2026-12-01T040000Z-base.json")
	store, err := gojobkit.NewStorageObjects(testOrigin, testKey, gojobkit.StorageOptions{
		Transport: fake.transport,
		Sleep:     func(time.Duration) {},
	})
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 40; i++ {
		if err := store.Put(fmt.Sprintf("b/%05d", i), fmt.Appendf(nil, "part %d", i)); err != nil {
			t.Fatal(err)
		}
	}
	if err := store.Put("b/big", bytes.Repeat([]byte("x"), gojobkit.BatchMaxBytes-10)); err != nil {
		t.Fatal(err)
	}
	if err := store.PutAlone("b/manifest.json", []byte("{}")); err != nil {
		t.Fatal(err)
	}
	gotLens := make([]int, len(fake.batches))
	for i, b := range fake.batches {
		gotLens[i] = len(b)
	}
	if !slices.Equal(gotLens, []int{32, 8, 1, 1}) {
		t.Fatalf("batch counts=%v, want [32 8 1 1]", gotLens)
	}
	if store.Objects != 42 || store.Batches != 4 {
		t.Fatalf("objects=%d batches=%d, want 42/4", store.Objects, store.Batches)
	}
	// Two objects a page: the listing goes on until its last one.
	keys, err := store.Keys("b/")
	if err != nil || len(keys) != 42 || keys[0] != "b/00000" || keys[41] != "b/manifest.json" {
		t.Fatalf("%d keys, %v", len(keys), err)
	}
}

func TestStorageListReadAndCleanup(t *testing.T) {
	fake := newFakeStorage(nil, 2, "manifests/2026-12-01T040000Z-base.json")
	store, err := gojobkit.NewStorageObjects(testOrigin, testKey, gojobkit.StorageOptions{
		Transport: fake.transport,
		Sleep:     func(time.Duration) {},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := store.PutAlone("b/manifest.json", []byte("{}")); err != nil {
		t.Fatal(err)
	}
	keys, err := store.Keys("b/manifest")
	if err != nil || !slices.Equal(keys, []string{"b/manifest.json"}) {
		t.Fatalf("Keys=%v err=%v", keys, err)
	}
	if store.ProvenBackup != "manifests/2026-12-01T040000Z-base.json" {
		t.Fatalf("ProvenBackup=%q", store.ProvenBackup)
	}
	metas, err := store.ListObjects("b/manifest")
	if err != nil || len(metas) != 1 || metas[0].SizeBytes != 2 {
		t.Fatalf("ListObjects=%v err=%v", metas, err)
	}
	data, err := store.Read("b/manifest.json", 10)
	if err != nil || string(data) != "{}" {
		t.Fatalf("Read=%q err=%v", data, err)
	}
	if _, err := store.Read("b/manifest.json", 1); err == nil || err.Error() != "object_too_large" {
		t.Fatalf("expected object_too_large, got %v", err)
	}
	cleanupKey, err := store.SubmitCleanupManifest(gojobkit.CleanupManifest{
		ManifestID: "kv-rolling-20261214t000000z",
		Namespace:  "kv-copies",
		CreatedAt:  "2026-12-14T00:00:00Z",
		Roots:      []gojobkit.CleanupRoot{{Namespace: "kv-copies", Key: "b/manifest.json", Revision: "rev0"}},
		Entries:    metas,
	})
	if err != nil || cleanupKey != ".storage-cleanup/kv-rolling-20261214t000000z.json" {
		t.Fatalf("SubmitCleanupManifest=%q err=%v", cleanupKey, err)
	}
}

func TestRunEventsAndSecret(t *testing.T) {
	var out bytes.Buffer
	ticks := []time.Time{time.Unix(10, 0), time.Unix(10, 250_000_000)}
	idx := 0
	code, err := gojobkit.Run("test-job", func() (map[string]any, error) {
		return map[string]any{"rows": 7}, nil
	}, gojobkit.RunOptions{
		Out: &out,
		Clock: func() time.Time {
			v := ticks[idx]
			idx++
			return v
		},
	})
	if err != nil || code != 0 {
		t.Fatalf("Run=%d err=%v", code, err)
	}
	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	if len(lines) != 2 || !strings.Contains(lines[1], `"rows":7`) || !strings.Contains(lines[1], `"duration_ms":250`) {
		t.Fatalf("unexpected events:\n%s", out.String())
	}

	out.Reset()
	code, err = gojobkit.Run("sigterm-job", func() (map[string]any, error) {
		_ = syscall.Kill(syscall.Getpid(), syscall.SIGTERM)
		time.Sleep(2 * time.Second)
		return nil, nil
	}, gojobkit.RunOptions{Out: &out})
	if err != nil || code != 1 || !strings.Contains(out.String(), `"code":"deadline"`) {
		t.Fatalf("expected deadline on SIGTERM, code=%d err=%v out=%s", code, err, out.String())
	}

	dir := t.TempDir()
	secretPath := filepath.Join(dir, "tok")
	if err := os.WriteFile(secretPath, []byte("from-file\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	got, err := gojobkit.Secret("TOK", func(k string) (string, bool) {
		if k == "TOK_FILE" {
			return secretPath, true
		}
		return "", false
	})
	if err != nil || got != "from-file" {
		t.Fatalf("Secret=%q err=%v", got, err)
	}
}

func TestLoopbackTransportBoundsBodiesAndKeepsResponseHeaders(t *testing.T) {
	var agents []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		agents = append(agents, r.Header.Get("User-Agent"))
		switch r.URL.Path {
		case "/cut":
			w.Header().Set("Content-Length", "12")
			_, _ = w.Write([]byte("short"))
		case "/big":
			_, _ = w.Write(bytes.Repeat([]byte("x"), 100))
		case "/moved":
			w.Header().Set("Location", "/big")
			w.WriteHeader(http.StatusFound)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	resp, err := gojobkit.RequestContext(t.Context(), srv.URL+"/big", gojobkit.RequestOptions{Limit: 10, Attempts: 1})
	if err != nil || len(resp.Body) != 11 {
		t.Fatalf("bounded body len=%d err=%v", len(resp.Body), err)
	}
	resp, err = gojobkit.RequestContext(t.Context(), srv.URL+"/moved", gojobkit.RequestOptions{Attempts: 1})
	if err != nil || resp.Status != http.StatusFound || resp.Headers["location"] != "/big" {
		t.Fatalf("expected 302 without redirect, got %d err=%v", resp.Status, err)
	}
	resp, err = gojobkit.RequestContext(t.Context(), srv.URL+"/cut", gojobkit.RequestOptions{Attempts: 1})
	if err != nil || resp.Status != 0 || len(resp.Body) != 0 {
		t.Fatalf("truncated response: %+v, %v", resp, err)
	}
	if !slices.Equal(agents, []string{gojobkit.UserAgent, gojobkit.UserAgent, gojobkit.UserAgent}) {
		t.Fatalf("agents=%v", agents)
	}
}

func TestUnexpectedFailuresAreReportedByCode(t *testing.T) {
	// A regression in panic recovery must fail this case without killing the rest of the suite.
	if os.Getenv("JOBKIT_PANIC_TEST") == "" {
		cmd := exec.Command(os.Args[0], "-test.run=^TestUnexpectedFailuresAreReportedByCode$")
		cmd.Env = append(os.Environ(), "JOBKIT_PANIC_TEST=1")
		if output, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("unhandled job failure: %v\n%s", err, output)
		}
		return
	}
	for _, crash := range []bool{false, true} {
		var out bytes.Buffer
		code, err := gojobkit.Run("broken-job", func() (map[string]any, error) {
			if crash {
				panic("synthetic detail")
			}
			return nil, errors.New("synthetic detail")
		}, gojobkit.RunOptions{Out: &out})
		if err != nil || code != 1 || !strings.Contains(out.String(), `"code":"internal"`) || strings.Contains(out.String(), "synthetic detail") {
			t.Fatalf("panic=%v, code=%d err=%v events=%s", crash, code, err, out.String())
		}
	}
}

func TestStopOnlyCountsAsCleanWithinGrace(t *testing.T) {
	var out bytes.Buffer
	release := make(chan struct{})
	defer close(release)
	code, err := gojobkit.RunContext("stalled-job", 10*time.Millisecond, func(ctx context.Context) (map[string]any, error) {
		_ = syscall.Kill(syscall.Getpid(), syscall.SIGTERM)
		<-ctx.Done()
		// A stuck job finishes cleanly only long after its grace. Normally the test releases it first.
		select {
		case <-release:
		case <-time.After(time.Second):
		}
		return nil, nil
	}, gojobkit.RunOptions{Out: &out, StopIsClean: true})
	if err != nil || code != 1 || !strings.Contains(out.String(), `"code":"deadline"`) {
		t.Fatalf("late shutdown: code=%d err=%v events=%s", code, err, out.String())
	}
}

func TestAStoppedJobUnwindsBeforeItRecordsItsEnd(t *testing.T) {
	var out bytes.Buffer
	unwound := false
	code, err := gojobkit.RunContext("stopped-job", time.Minute, func(ctx context.Context) (map[string]any, error) {
		_ = syscall.Kill(syscall.Getpid(), syscall.SIGTERM)
		<-ctx.Done()
		unwound = true
		return nil, ctx.Err()
	}, gojobkit.RunOptions{Out: &out})
	if err != nil || code != 1 || !unwound || !strings.Contains(out.String(), `"code":"deadline"`) {
		t.Fatalf("a stopped job: code=%d err=%v unwound=%v out=%s", code, err, unwound, out.String())
	}
}

func TestRequestRepeatsOnlyTheNamedStatusesAndStopsWithItsContext(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	statuses := []int{503, 429, 200}
	sent := 0
	options := gojobkit.RequestOptions{
		Timeout:   3 * time.Second,
		Retryable: []int{0, 503},
		Transport: func(spec gojobkit.RequestSpec) gojobkit.Response {
			if spec.Timeout != 3*time.Second {
				t.Errorf("attempt timeout %s", spec.Timeout)
			}
			sent++
			return gojobkit.Response{Status: statuses[sent-1]}
		},
		Sleep: func(delay time.Duration) {
			if delay != 4*time.Second {
				t.Errorf("first delay %s", delay)
			}
		},
	}
	resp, err := gojobkit.RequestContext(ctx, testOrigin, options)
	if err != nil || resp.Status != 429 || sent != 2 {
		t.Fatalf("RequestContext=%d err=%v after %d attempts", resp.Status, err, sent)
	}

	sent = 0
	options.Sleep = func(time.Duration) { cancel() }
	if _, err := gojobkit.RequestContext(ctx, testOrigin, options); !errors.Is(err, context.Canceled) || sent != 1 {
		t.Fatalf("a cancelled wait: err=%v after %d attempts", err, sent)
	}

	srv := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) { <-r.Context().Done() }))
	defer srv.Close()
	ended, stop := context.WithTimeout(t.Context(), 20*time.Millisecond)
	defer stop()
	if _, err := gojobkit.RequestContext(ended, srv.URL, gojobkit.RequestOptions{}); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("an attempt past its context: %v", err)
	}
}
