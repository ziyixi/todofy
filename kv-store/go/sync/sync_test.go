package sync

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/ziyixi/todofy/kv-store/go/engine"
	gojobkit "github.com/ziyixi/todofy/packages/go-jobkit"
	"github.com/ziyixi/todofy/packages/go-jobkit/durable"
)

type fakeStorage struct {
	expectedKey  string
	provenBackup string
	objects      map[string][]byte
	revisions    map[string]string
	revSeq       int
	calls        [][2]string
	refused      map[string]bool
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
		if stored, exists := f.objects[item.Key]; exists {
			if !bytes.Equal(stored, chunk) {
				return gojobkit.Response{Status: 409, Body: []byte("exists")}
			}
			continue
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
	if f.refused[key] {
		return gojobkit.Response{Status: 503}
	}
	data, ok := f.objects[key]
	if !ok {
		return gojobkit.Response{Status: 404, Body: []byte("missing")}
	}
	return gojobkit.Response{Status: 200, Body: append([]byte(nil), data...)}
}

func newSyncFixture(t *testing.T) (*fakeStorage, *gojobkit.StorageObjects) {
	t.Helper()
	key, err := KvStorageKey(strings.Repeat("d", 64))
	mustOK(t, "kv storage key", err)
	fake := newFakeStorage(key)
	storage, err := gojobkit.NewStorageObjects("https://storage.example.test", key, gojobkit.StorageOptions{
		Transport: fake.transport,
		Sleep:     func(time.Duration) {},
	})
	mustOK(t, "storage client", err)
	return fake, storage
}

func mustOK(t *testing.T, msg string, err error) {
	t.Helper()
	if err != nil {
		t.Fatalf("%s: %v", msg, err)
	}
}

// copyAt runs one of the store's jobs at a time, once more than its schedule asks, and returns what the look says.
func copyAt(t *testing.T, eng *engine.Engine, storage *gojobkit.StorageObjects, id string, nowSec int64) map[string]any {
	t.Helper()
	handler := BackupJob(eng, storage, SnapshotChunkBytes)
	if id == flushJob {
		handler = DeltaJob(eng, storage, DeltaPageRows, SnapshotChunkBytes)
	}
	var out bytes.Buffer
	_, err := durable.Execute(declaredJob(id), handler, durable.Options{
		Dir: JobsDir(eng.DataDir), Extra: true, Out: &out, Now: func() time.Time { return time.Unix(nowSec, 0) },
	})
	mustOK(t, id, err)
	said := lastLine(t, out.String())
	if said["state"] != durable.StateDone {
		t.Fatalf("%s: %v", id, said)
	}
	return said
}

// newest is the last key Storage has with this in it, or none.
func (f *fakeStorage) newest(part string) string {
	last := ""
	for key := range f.objects {
		if strings.Contains(key, part) && key > last {
			last = key
		}
	}
	return last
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

	clean := copyAt(t, eng, storage, flushJob, 1_797_000_000)
	if clean["ops"] != 0.0 || len(fake.calls) != 0 {
		t.Fatalf("expected clean zero-req flush: %+v calls=%d", clean, len(fake.calls))
	}

	bigBlob := bytes.Repeat([]byte("Z"), engine.InlineLimitBytes+4096)
	_, _, err = eng.BatchPut("alpha", []engine.PutSpec{
		{Key: "k1", Value: []byte("one"), FTSText: "alpha first record"},
		{Key: "big1", Value: bigBlob, FTSText: "large archive payload"},
	})
	mustOK(t, "put", err)

	baseRes := copyAt(t, eng, storage, flushJob, 1_797_000_100)
	baseManifest := fake.newest("-base.json")
	if baseRes["snapshot_chunks"] != 1.0 || baseManifest == "" {
		t.Fatalf("a store without a base must get one, got %+v", baseRes)
	}
	if _, ok := fake.objects["objects/"+sha256Hex(bigBlob)]; !ok {
		t.Fatalf("expected big blob uploaded")
	}

	callsAfterBase := len(fake.calls)
	clean2 := copyAt(t, eng, storage, flushJob, 1_797_000_200)
	if clean2["ops"] != 0.0 || len(fake.calls) != callsAfterBase {
		t.Fatalf("expected zero-req clean flush after base: %+v", clean2)
	}

	_, _, err = eng.BatchPut("alpha", []engine.PutSpec{{Key: "k2", Value: []byte("two"), FTSText: "second delta record"}})
	mustOK(t, "put k2", err)
	_, _, err = eng.BatchDelete("alpha", []string{"k1"})
	mustOK(t, "delete k1", err)
	deltaRes := copyAt(t, eng, storage, flushJob, 1_797_003_700)
	delta := string(fake.objects[fake.newest("-delta.json")])
	if deltaRes["ops"] != 2.0 || !strings.Contains(delta, `"base_manifest":"`+baseManifest+`"`) {
		t.Fatalf("delta flush: %+v %s", deltaRes, delta)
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
		copyAt(t, eng, storage, backupJob, 1_797_000_000+int64(day)*86_400)
		if day == 1 {
			fake.provenBackup = fake.newest("-base.json")
		}
	}

	for idx := 0; idx < 1050; idx++ {
		objKey := fmt.Sprintf("objects/%064x", idx+10_000)
		fake.objects[objKey] = []byte("orphan")
		fake.revisions[objKey] = fmt.Sprintf("rev-orphan-%d", idx)
	}
	copyAt(t, eng, storage, backupJob, 1_797_000_000+10*86_400)
	if strings.Contains(string(fake.objects[fake.newest(".storage-cleanup/")]), "objects/0000") {
		t.Fatalf("fresh orphan should not be retired on first sight")
	}
	_, err = os.Stat(filepath.Join(dataDir, UnreferencedLedger))
	mustOK(t, "ledger missing", err)

	drain1 := copyAt(t, eng, storage, backupJob, 1_797_000_000+12*86_400)
	if drain1["cleanup_entries"] != 1000.0 {
		t.Fatalf("expected 1000 bounded cleanup entries, got %+v", drain1)
	}
	var doc gojobkit.CleanupManifest
	mustOK(t, "unmarshal cleanup", json.Unmarshal(fake.objects[fake.newest(".storage-cleanup/")], &doc))
	for _, entry := range doc.Entries {
		delete(fake.objects, entry.Key)
	}
	count := copyAt(t, eng, storage, backupJob, 1_797_000_000+13*86_400)["cleanup_entries"].(float64)
	if count <= 0 || count >= 200 {
		t.Fatalf("expected second drain in (0,200), got %v", count)
	}
}

// Storage keeps the first bytes it gets under a hash, so a damaged value stored once could never be restored.
func TestADamagedValueIsNeverBackedUp(t *testing.T) {
	_, storage := newSyncFixture(t)
	eng, err := engine.Open(filepath.Join(t.TempDir(), "data"), engine.Options{})
	mustOK(t, "open", err)
	defer eng.Close()
	value := bytes.Repeat([]byte("large value "), 8000)
	sha := sha256Hex(value)
	_, err = eng.PutBlob(sha, value, "alpha", false)
	mustOK(t, "put", err)
	mustOK(t, "damage", os.WriteFile(filepath.Join(eng.BlobsDir, sha[:2], sha), value[:100], 0o600))
	_, _, err = uploadMissingBlobs(eng, storage, []string{sha}, map[string]bool{})
	var refused *engine.KvError
	if !errors.As(err, &refused) || refused.Reason != "KV_BACKUP_BLOB_UNAVAILABLE" {
		t.Fatalf("a damaged value was backed up: %v", err)
	}
}

func putKeys(t *testing.T, eng *engine.Engine, keys ...string) {
	t.Helper()
	for _, key := range keys {
		_, _, err := eng.BatchPut("alpha", []engine.PutSpec{{Key: key, Value: []byte(key)}})
		mustOK(t, "put "+key, err)
	}
}

func missingKeys(t *testing.T, dataDir string, keys ...string) []string {
	t.Helper()
	eng, err := engine.Open(dataDir, engine.Options{})
	mustOK(t, "open for reading", err)
	defer eng.Close()
	_, missing, err := eng.BatchGet("alpha", keys)
	mustOK(t, "batch_get", err)
	return missing
}

// uploadBaseAndDeltas stores one base ("base") and two hourly deltas ("delta-1" with two writes, "delta-2").
func uploadBaseAndDeltas(t *testing.T, fake *fakeStorage, storage *gojobkit.StorageObjects) (string, []string) {
	t.Helper()
	eng, err := engine.Open(filepath.Join(t.TempDir(), "src"), engine.Options{})
	mustOK(t, "open source", err)
	defer eng.Close()
	putKeys(t, eng, "base")
	copyAt(t, eng, storage, backupJob, 1_797_000_000)
	var deltas []string
	for i, keys := range [][]string{{"delta-1a", "delta-1b"}, {"delta-2"}} {
		putKeys(t, eng, keys...)
		copyAt(t, eng, storage, flushJob, 1_797_003_600+int64(i)*3600)
		deltas = append(deltas, fake.newest("-delta.json"))
	}
	return fake.newest("-base.json"), deltas
}

func TestInterruptedRestoreStartsOver(t *testing.T) {
	fake, storage := newSyncFixture(t)
	base, deltas := uploadBaseAndDeltas(t, fake, storage)
	for _, force := range []bool{false, true} {
		dataDir := filepath.Join(t.TempDir(), "volume")
		if force {
			eng, err := engine.Open(dataDir, engine.Options{})
			mustOK(t, "open old store", err)
			putKeys(t, eng, "old")
			mustOK(t, "close old store", eng.Close())
		}
		fake.refused = map[string]bool{deltas[1]: true}
		if res, err := RestoreFromStorage(dataDir, storage, force); err == nil {
			t.Fatalf("expected the refused delta to fail the restore, got %+v", res)
		}
		if _, err := os.Stat(filepath.Join(dataDir, "kv.db")); os.IsNotExist(err) != !force {
			t.Fatalf("force=%v: an interrupted restore must leave kv.db as it was: %v", force, err)
		}
		if force {
			if missing := missingKeys(t, dataDir, "old"); len(missing) != 0 {
				t.Fatalf("an interrupted forced restore lost the store in place")
			}
		}
		fake.refused = nil
		res, err := RestoreFromStorage(dataDir, storage, force)
		mustOK(t, "second attempt", err)
		if res["status"] != "restored" || res["base_manifest"] != base || res["deltas_applied"] != 2 {
			t.Fatalf("second attempt: %+v", res)
		}
		if missing := missingKeys(t, dataDir, "base", "delta-1a", "delta-1b", "delta-2"); len(missing) != 0 {
			t.Fatalf("restored store misses %v", missing)
		}
		if left, _ := filepath.Glob(filepath.Join(dataDir, ".tmp-*")); len(left) != 0 {
			t.Fatalf("left behind: %v", left)
		}
		if res, err := RestoreFromStorage(dataDir, storage, false); err != nil || res["status"] != "already_present" {
			t.Fatalf("a finished restore must be kept: %+v %v", res, err)
		}
	}
}

func TestARestoreFailsOnADeltaItCannotRead(t *testing.T) {
	fake, storage := newSyncFixture(t)
	_, deltas := uploadBaseAndDeltas(t, fake, storage)
	whole := fake.objects[deltas[0]]
	for name, damaged := range map[string][]byte{"cut short": whole[:len(whole)/2], "of no known format": []byte(`{"format":"other"}`)} {
		fake.objects[deltas[0]] = damaged
		dataDir := filepath.Join(t.TempDir(), "volume")
		if res, err := RestoreFromStorage(dataDir, storage, false); err == nil {
			t.Errorf("a delta %s: the restore must not call itself complete without its writes: %+v", name, res)
		}
	}
}

func TestWritesAfterARestoreAreFlushedAndRestoredAgain(t *testing.T) {
	fake, storage := newSyncFixture(t)
	base, _ := uploadBaseAndDeltas(t, fake, storage)
	first := filepath.Join(t.TempDir(), "first")
	restored, err := RestoreFromStorage(first, storage, false)
	mustOK(t, "restore", err)

	eng, err := engine.Open(first, engine.Options{})
	mustOK(t, "open restored", err)
	defer eng.Close()
	_, seq, err := eng.BatchPut("alpha", []engine.PutSpec{{Key: "after-restore", Value: []byte("x")}})
	mustOK(t, "put after restore", err)
	if seq <= restored["dirty_seq"].(int64) {
		t.Fatalf("a new write got sequence %d, not after the restored %v", seq, restored["dirty_seq"])
	}
	flushed := copyAt(t, eng, storage, flushJob, 1_797_014_400)
	delta := string(fake.objects[fake.newest("-delta.json")])
	if flushed["ops"] != 1.0 || !strings.Contains(delta, `"base_manifest":"`+base+`"`) {
		t.Fatalf("the first write after a restore was not uploaded: %+v %s", flushed, delta)
	}

	second := filepath.Join(t.TempDir(), "second")
	_, err = RestoreFromStorage(second, storage, false)
	mustOK(t, "second restore", err)
	if missing := missingKeys(t, second, "base", "delta-1a", "delta-1b", "delta-2", "after-restore"); len(missing) != 0 {
		t.Fatalf("second restore misses %v", missing)
	}
}

func TestARestoredStoreKnowsOnlyTheBlobsStorageHas(t *testing.T) {
	_, storage := newSyncFixture(t)
	eng, err := engine.Open(filepath.Join(t.TempDir(), "src"), engine.Options{})
	mustOK(t, "open source", err)
	defer eng.Close()
	named, staged := bytes.Repeat([]byte("n"), 100_000), bytes.Repeat([]byte("s"), 100_000)
	_, _, err = eng.BatchPut("alpha", []engine.PutSpec{{Key: "named", Value: named}, {Key: "replaced", Value: named[1:]}})
	mustOK(t, "put", err)
	_, err = eng.PutBlob(sha256Hex(staged), staged, "alpha", false)
	mustOK(t, "stage", err)
	_, err = eng.PutBlob(sha256Hex(named), named, "beta", false)
	mustOK(t, "stage the same bytes in another namespace", err)
	copyAt(t, eng, storage, backupJob, 1_797_000_000)
	putKeys(t, eng, "replaced")
	copyAt(t, eng, storage, flushJob, 1_797_003_600)

	restoredDir := filepath.Join(t.TempDir(), "restored")
	_, err = RestoreFromStorage(restoredDir, storage, false)
	mustOK(t, "restore", err)
	restored, err := engine.Open(restoredDir, engine.Options{})
	mustOK(t, "open restored", err)
	defer restored.Close()
	for _, namespace := range []string{"alpha", ""} {
		stats, err := restored.StatBlobs([]string{sha256Hex(named), sha256Hex(named[1:]), sha256Hex(staged)}, namespace)
		mustOK(t, "stat", err)
		if !stats[0].Known || stats[1].Known || stats[2].Known {
			t.Fatalf("namespace %q: only the named value is in Storage: %+v", namespace, stats)
		}
	}
	stagedOnly, err := restored.StatBlobs([]string{sha256Hex(named)}, "beta")
	mustOK(t, "stat other namespace", err)
	if stagedOnly[0].Known {
		t.Fatal("a namespace retained an upload it never named")
	}
	reference := []engine.PutSpec{{Key: "late", BlobSHA256: sha256Hex(staged)}}
	if _, _, err := restored.BatchPut("alpha", reference); err == nil {
		t.Fatal("an entry took bytes that are nowhere")
	}
	_, err = restored.PutBlob(sha256Hex(staged), staged, "alpha", false)
	mustOK(t, "stage again", err)
	_, _, err = restored.BatchPut("alpha", reference)
	mustOK(t, "name it", err)
	copyAt(t, restored, storage, flushJob, 1_797_007_200)
}

func TestCleanupPlansNothingWhileAManifestCannotBeRead(t *testing.T) {
	fake, storage := newSyncFixture(t)
	eng, err := engine.Open(filepath.Join(t.TempDir(), "data"), engine.Options{})
	mustOK(t, "open", err)
	defer eng.Close()
	snapshot := func(day int) map[string]any {
		putKeys(t, eng, fmt.Sprintf("day-%d", day))
		return copyAt(t, eng, storage, backupJob, 1_797_000_000+int64(day)*86_400)
	}
	for day := 1; day <= 5; day++ {
		snapshot(day)
	}
	snapshot(6)
	kept := fake.newest("-base.json")
	snapshot(7)
	snapshot(8)

	fake.refused = map[string]bool{kept: true}
	refused := snapshot(9)
	if refused["cleanup_skipped"] != "read_refused" || refused["cleanup_entries"] != 0.0 {
		t.Fatalf("expected the cleanup to be skipped: %+v", refused)
	}

	fake.refused = nil
	fake.objects[kept] = []byte("{}")
	snapshot(10)
	raw := string(fake.objects[fake.newest(".storage-cleanup/")])
	if !strings.Contains(raw, kept) {
		t.Fatalf("a manifest that was read and is malformed still leaves: %s", raw)
	}
}
