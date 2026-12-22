package sync

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"

	"github.com/ziyixi/todofy/kv-store/go/engine"
	gojobkit "github.com/ziyixi/todofy/packages/go-jobkit"
)

type fakeStorage struct {
	expectedKey  string
	provenBackup string
	objects      map[string][]byte
	revisions    map[string]string
	revSeq       int
	calls        [][2]string
}

func newFakeStorage(expectedKey string) *fakeStorage {
	return &fakeStorage{
		expectedKey: expectedKey,
		objects:     make(map[string][]byte),
		revisions:   make(map[string]string),
	}
}

func (f *fakeStorage) transport(spec gojobkit.RequestSpec) gojobkit.Response {
	f.calls = append(f.calls, [2]string{spec.Method, spec.URL})
	if spec.Headers["Authorization"] != "Bearer "+f.expectedKey {
		return gojobkit.Response{Status: 401, Body: []byte("unauthorized")}
	}
	if spec.Method == "POST" && strings.HasSuffix(spec.URL, "/api/storage/v1/content") {
		return f.handlePut(spec)
	}
	if spec.Method == "POST" && strings.HasSuffix(spec.URL, "/api/storage/v1/list") {
		return f.handleList(spec)
	}
	if spec.Method == "GET" && strings.Contains(spec.URL, "/api/storage/v1/content?key=") {
		return f.handleGet(spec)
	}
	return gojobkit.Response{Status: 404, Body: []byte("not_found")}
}

func (f *fakeStorage) handlePut(spec gojobkit.RequestSpec) gojobkit.Response {
	var batch struct {
		Objects []struct {
			Key       string `json:"key"`
			SizeBytes int    `json:"size_bytes"`
		} `json:"objects"`
	}
	_ = json.Unmarshal([]byte(spec.Headers["X-Storage-Batch"]), &batch)
	offset := 0
	for _, item := range batch.Objects {
		chunk := append([]byte(nil), spec.Body[offset:offset+item.SizeBytes]...)
		offset += item.SizeBytes
		if _, exists := f.objects[item.Key]; exists {
			return gojobkit.Response{Status: 409, Body: []byte("exists")}
		}
		f.revSeq++
		f.objects[item.Key] = chunk
		f.revisions[item.Key] = fmt.Sprintf("rev%d", f.revSeq)
	}
	return gojobkit.Response{Status: 200, Body: []byte("{}")}
}

func (f *fakeStorage) handleList(spec gojobkit.RequestSpec) gojobkit.Response {
	var req struct {
		Prefix string `json:"prefix"`
	}
	_ = json.Unmarshal(spec.Body, &req)
	keys := make([]string, 0, len(f.objects))
	for k := range f.objects {
		if strings.HasPrefix(k, req.Prefix) {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	matched := make([]gojobkit.ObjectMeta, 0, len(keys))
	for _, k := range keys {
		rev := f.revisions[k]
		if rev == "" {
			rev = "rev0"
			f.revisions[k] = rev
		}
		matched = append(matched, gojobkit.ObjectMeta{
			Key:         k,
			Revision:    rev,
			SizeBytes:   int64(len(f.objects[k])),
			ContentHash: gojobkit.ContentHash(f.objects[k]),
		})
	}
	headers := map[string]string{}
	if f.provenBackup != "" {
		headers["x-storage-proven-backup"] = f.provenBackup
	}
	body, _ := json.Marshal(map[string]any{"objects": matched, "next_cursor": ""})
	return gojobkit.Response{Status: 200, Headers: headers, Body: body}
}

func (f *fakeStorage) handleGet(spec gojobkit.RequestSpec) gojobkit.Response {
	u, err := url.Parse(spec.URL)
	if err != nil {
		return gojobkit.Response{Status: 400}
	}
	key := u.Query().Get("key")
	data, ok := f.objects[key]
	if !ok {
		return gojobkit.Response{Status: 404, Body: []byte("missing")}
	}
	return gojobkit.Response{Status: 200, Body: append([]byte(nil), data...)}
}

func mustOK(t *testing.T, msg string, err error) {
	t.Helper()
	if err != nil {
		t.Fatalf("%s: %v", msg, err)
	}
}

func verifyRestoredState(t *testing.T, restoredDir string, storage *gojobkit.StorageObjects, bigBlob []byte) {
	t.Helper()
	bigSHA := sha256Hex(bigBlob)
	restored, err := engine.Open(restoredDir, engine.Options{})
	mustOK(t, "open restored", err)
	defer restored.Close()

	items, missing, err := restored.BatchGet("alpha", []string{"k1", "k2", "big1"})
	mustOK(t, "restored batch_get", err)
	if len(missing) != 1 || missing[0] != "k1" || len(items) != 2 {
		t.Fatalf("restored batch_get mismatch: items=%+v missing=%v", items, missing)
	}
	if string(items[0].Value) != "two" {
		t.Fatalf("expected k2=two, got %q", string(items[0].Value))
	}
	hits, err := restored.SearchText("alpha", "second delta", "", 10)
	mustOK(t, "restored fts5", err)
	if len(hits) != 1 || hits[0].Key != "k2" {
		t.Fatalf("restored fts5 mismatch: %+v", hits)
	}
	fetched, err := restored.GetBlob(bigSHA, "", func(digest string) ([]byte, error) {
		return storage.Read("objects/"+digest, engine.MaxBlobBytes)
	})
	mustOK(t, "restored lazy fetch", err)
	if !bytes.Equal(fetched, bigBlob) {
		t.Fatalf("restored lazy fetch bytes mismatch")
	}
}

func TestBackupDeltaRestoreAndRollingCleanup(t *testing.T) {
	key, err := KvStorageKey(strings.Repeat("ab", 32))
	mustOK(t, "kv storage key", err)
	if !strings.HasPrefix(key, "sto_") {
		t.Fatalf("unexpected key prefix: %q", key)
	}
	fake := newFakeStorage(key)
	storage, err := gojobkit.NewStorageObjects("https://storage.example.com", key, gojobkit.StorageOptions{
		Transport: fake.transport,
	})
	mustOK(t, "storage client", err)

	nowMs := int64(1_797_000_000_000)
	root := t.TempDir()
	eng, err := engine.Open(filepath.Join(root, "src"), engine.Options{
		ClockMs: func() int64 { nowMs += 1000; return nowMs },
	})
	mustOK(t, "open", err)

	clean, err := FlushDelta(eng, storage, FlushOptions{NowSec: 1_797_000_000})
	mustOK(t, "clean flush", err)
	if clean["status"] != "clean" || len(fake.calls) != 0 {
		t.Fatalf("expected clean zero-req flush: %+v calls=%d", clean, len(fake.calls))
	}

	bigBlob := bytes.Repeat([]byte("Z"), engine.InlineLimitBytes+4096)
	_, _, err = eng.BatchPut("alpha", []engine.PutSpec{
		{Key: "k1", Value: []byte("one"), FTSText: "alpha first record"},
		{Key: "big1", Value: bigBlob, FTSText: "large archive payload"},
	})
	mustOK(t, "put", err)

	baseRes, err := FlushDelta(eng, storage, FlushOptions{NowSec: 1_797_000_100})
	mustOK(t, "first flush base", err)
	if baseRes["status"] != "base_uploaded" {
		t.Fatalf("expected base_uploaded, got %+v", baseRes)
	}
	baseManifest := baseRes["manifest"].(string)
	if _, ok := fake.objects["objects/"+sha256Hex(bigBlob)]; !ok {
		t.Fatalf("expected big blob uploaded")
	}

	callsAfterBase := len(fake.calls)
	clean2, err := FlushDelta(eng, storage, FlushOptions{NowSec: 1_797_000_200})
	mustOK(t, "clean flush 2", err)
	if clean2["status"] != "clean" || len(fake.calls) != callsAfterBase {
		t.Fatalf("expected zero-req clean flush after base: %+v", clean2)
	}

	_, _, err = eng.BatchPut("alpha", []engine.PutSpec{{Key: "k2", Value: []byte("two"), FTSText: "second delta record"}})
	mustOK(t, "put k2", err)
	_, _, err = eng.BatchDelete("alpha", []string{"k1"})
	mustOK(t, "delete k1", err)
	deltaRes, err := FlushDelta(eng, storage, FlushOptions{NowSec: 1_797_003_700})
	mustOK(t, "delta flush", err)
	if deltaRes["status"] != "delta_uploaded" || deltaRes["base_manifest"] != baseManifest {
		t.Fatalf("delta flush: %+v", deltaRes)
	}
	_ = eng.Close()

	restoredDir := filepath.Join(root, "restored")
	res, err := RestoreFromStorage(restoredDir, storage, false)
	mustOK(t, "restore", err)
	if res["status"] != "restored" || res["integrity"] != "ok" || res["deltas_applied"] != 1 {
		t.Fatalf("restore: %+v", res)
	}
	verifyRestoredState(t, restoredDir, storage, bigBlob)
}

func TestManifestGraceCheck(t *testing.T) {
	now := 1_797_000_000.0
	if !ManifestOldEnough("manifests/2026-12-09T143900Z-base.json", now, CleanupGraceSeconds) {
		t.Fatalf("expected old manifest eligible")
	}
	if ManifestOldEnough("manifests/2026-12-09T144100Z-delta.json", now, CleanupGraceSeconds) {
		t.Fatalf("expected young manifest retained")
	}
	if ManifestOldEnough("manifests/latest.json", now, CleanupGraceSeconds) {
		t.Fatalf("expected unstamped manifest retained")
	}
}

func TestRollingCleanupGraceAndBoundedDrain(t *testing.T) {
	key, _ := KvStorageKey(strings.Repeat("c", 64))
	fake := newFakeStorage(key)
	storage, _ := gojobkit.NewStorageObjects("https://storage.example.test", key, gojobkit.StorageOptions{
		Transport: fake.transport,
	})
	dataDir := filepath.Join(t.TempDir(), "rolling-data")
	eng, err := engine.Open(dataDir, engine.Options{})
	mustOK(t, "open", err)
	defer eng.Close()

	for day := 1; day <= 9; day++ {
		blob := bytes.Repeat([]byte(fmt.Sprintf("day-%d-blob-", day)), 6000)
		_, _, err = eng.BatchPut("alpha", []engine.PutSpec{{Key: "active-doc", Value: blob}})
		mustOK(t, "put day", err)
		res, err := SnapshotBase(eng, storage, SnapshotOptions{NowSec: float64(1_797_000_000 + day*86_400)})
		mustOK(t, "snapshot day", err)
		if day == 1 {
			fake.provenBackup = res["manifest"].(string)
		}
	}

	for idx := 0; idx < 1050; idx++ {
		objKey := fmt.Sprintf("objects/%064x", idx+10_000)
		fake.objects[objKey] = []byte("orphan")
		fake.revisions[objKey] = fmt.Sprintf("rev-orphan-%d", idx)
	}
	seen, err := SnapshotBase(eng, storage, SnapshotOptions{NowSec: float64(1_797_000_000 + 10*86_400)})
	mustOK(t, "seen snapshot", err)
	if seen["cleanup_manifest"] != nil {
		raw := fake.objects[*seen["cleanup_manifest"].(*string)]
		if strings.Contains(string(raw), "objects/0000") {
			t.Fatalf("fresh orphan should not be retired on first sight")
		}
	}
	_, err = os.Stat(filepath.Join(dataDir, UnreferencedLedger))
	mustOK(t, "ledger missing", err)

	drain1, err := SnapshotBase(eng, storage, SnapshotOptions{NowSec: float64(1_797_000_000 + 12*86_400)})
	mustOK(t, "drain1", err)
	if drain1["cleanup_entries"] != 1000 {
		t.Fatalf("expected 1000 bounded cleanup entries, got %+v", drain1)
	}
	manifestKey := *drain1["cleanup_manifest"].(*string)
	var doc gojobkit.CleanupManifest
	mustOK(t, "unmarshal cleanup", json.Unmarshal(fake.objects[manifestKey], &doc))
	for _, entry := range doc.Entries {
		delete(fake.objects, entry.Key)
	}
	drain2, err := SnapshotBase(eng, storage, SnapshotOptions{NowSec: float64(1_797_000_000 + 13*86_400)})
	mustOK(t, "drain2", err)
	count := drain2["cleanup_entries"].(int)
	if count <= 0 || count >= 200 {
		t.Fatalf("expected second drain in (0,200), got %d", count)
	}
}
