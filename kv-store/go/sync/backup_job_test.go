package sync

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"math/rand/v2"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	gosync "sync"
	"syscall"
	"testing"
	"time"

	"github.com/ziyixi/todofy/kv-store/go/engine"
	"github.com/ziyixi/todofy/kv-store/go/jobs"
	gojobkit "github.com/ziyixi/todofy/packages/go-jobkit"
	"github.com/ziyixi/todofy/packages/go-jobkit/durable"
)

// The job runs in a process of its own (this test binary, TestMain) against a Storage on the loopback, which can kill
// that process at any request: what a release, an eviction or a full memory does to it.

const (
	backupJob     = "kv-store-backup"
	flushJob      = "kv-store-flush"
	jobChild      = "KV_JOB_CHILD"
	jobPageRows   = 8
	jobChunkBytes = 16 * 1024
	jobKey        = "sto_test"
)

func TestMain(m *testing.M) {
	if dir := os.Getenv(jobChild); dir != "" {
		os.Exit(runJobChild(dir))
	}
	os.Exit(m.Run())
}

// declaredJob is a job as kv-store/app.toml declares it.
func declaredJob(id string) durable.Job {
	return jobs.Declared[slices.IndexFunc(jobs.Declared, func(job durable.Job) bool { return job.ID == id })]
}

func runJobChild(dir string) int {
	now, timeErr := time.Parse(time.RFC3339, os.Getenv("JOB_NOW"))
	eng, openErr := engine.Open(dir, engine.Options{})
	storage, err := gojobkit.NewStorageObjects(os.Getenv("STORAGE_ORIGIN"), jobKey, gojobkit.StorageOptions{Attempts: 1})
	if errors.Join(timeErr, openErr, err) != nil {
		return 3
	}
	handler := BackupJob(eng, storage, jobChunkBytes)
	if os.Getenv("JOB_ID") == flushJob {
		handler = DeltaJob(eng, storage, jobPageRows, jobChunkBytes)
	}
	code, err := durable.Execute(declaredJob(os.Getenv("JOB_ID")), handler, durable.Options{
		Dir: JobsDir(dir), Now: func() time.Time { return now },
	})
	if err != nil {
		return 3
	}
	return code
}

// jobStorage is Storage's machine routes: create-only, where the same bytes again are the same object.
type jobStorage struct {
	*httptest.Server
	mu        gosync.Mutex
	fake      *fakeStorage
	uploads   int
	requests  int
	killAt    int
	kill      func()
	refuse    bool
	conflicts []string
}

func newJobStorage(t *testing.T) *jobStorage {
	s := &jobStorage{fake: newFakeStorage(jobKey)}
	s.Server = httptest.NewServer(http.HandlerFunc(s.serve))
	t.Cleanup(s.Close)
	return s
}

func (s *jobStorage) serve(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	s.mu.Lock()
	defer s.mu.Unlock()
	s.requests++
	if s.refuse {
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	headers := map[string]string{"Authorization": r.Header.Get("Authorization"), "X-Storage-Batch": r.Header.Get("X-Storage-Batch")}
	if r.Method == http.MethodPost && r.URL.Path == "/api/storage/v1/content" {
		s.uploads++
	}
	answer := s.fake.transport(gojobkit.RequestSpec{Method: r.Method, URL: r.URL.String(), Headers: headers, Body: body})
	if answer.Status == http.StatusConflict {
		s.conflicts = append(s.conflicts, headers["X-Storage-Batch"])
	}
	s.answer(w, answer)
}

func (s *jobStorage) answer(w http.ResponseWriter, answer gojobkit.Response) {
	if s.requests == s.killAt {
		s.kill() // received and stored, but the answer never comes back
		panic(http.ErrAbortHandler)
	}
	for name, value := range answer.Headers {
		w.Header().Set(name, value)
	}
	w.WriteHeader(answer.Status)
	_, _ = w.Write(answer.Body)
}

func (s *jobStorage) manifests() []string {
	var out []string
	for _, key := range slices.Sorted(maps.Keys(s.fake.objects)) {
		if strings.HasPrefix(key, "manifests/") {
			out = append(out, key)
		}
	}
	return out
}

func (s *jobStorage) client(t *testing.T) *gojobkit.StorageObjects {
	t.Helper()
	client, err := gojobkit.NewStorageObjects(s.URL, jobKey, gojobkit.StorageOptions{Attempts: 1})
	mustOK(t, "storage client", err)
	return client
}

// look starts one process of a job at now; it says whether that ended by itself, and its last log line.
func (s *jobStorage) look(t *testing.T, id, dir, now string, killAt int) (bool, map[string]any) {
	t.Helper()
	cmd := exec.Command(os.Args[0])
	cmd.Env = append(os.Environ(), jobChild+"="+dir, "JOB_ID="+id, "JOB_NOW="+now, "STORAGE_ORIGIN="+s.URL)
	var out bytes.Buffer
	cmd.Stdout = &out
	s.mu.Lock()
	s.requests, s.uploads, s.killAt = 0, 0, killAt
	// Keep the request unanswered until the child exits. A disconnected client can still record cleanup as
	// skipped and the slot as done while SIGKILL is pending.
	exited := make(chan struct{})
	s.kill = func() {
		if err := cmd.Process.Signal(syscall.SIGKILL); err == nil {
			<-exited
		}
	}
	mustOK(t, "start", cmd.Start())
	s.mu.Unlock()
	_ = cmd.Wait()
	close(exited)
	if !cmd.ProcessState.Exited() {
		return false, nil
	}
	if cmd.ProcessState.ExitCode() > 1 {
		t.Fatal("the job could not be set up")
	}
	return true, lastLine(t, out.String())
}

func lastLine(t *testing.T, said string) map[string]any {
	t.Helper()
	lines := strings.Split(strings.TrimSpace(said), "\n")
	var last map[string]any
	mustOK(t, "log line of "+said, json.Unmarshal([]byte(lines[len(lines)-1]), &last))
	return last
}

// jobData fills a store with five chunks of rows that do not compress, and one large value.
func jobData(t *testing.T, dir string) {
	t.Helper()
	eng, err := engine.Open(dir, engine.Options{})
	mustOK(t, "open", err)
	defer eng.Close()
	noise := rand.NewChaCha8([32]byte{7})
	for i := range 20 {
		value := make([]byte, 1500)
		_, _ = noise.Read(value)
		putRow(t, eng, fmt.Sprintf("row-%d", i), value)
	}
	big := bytes.Repeat([]byte("large value "), 8000)
	sha := sha256Hex(big)
	_, err = eng.PutBlob(sha, big, "alpha", false)
	mustOK(t, "blob", err)
	_, _, err = eng.BatchPut("alpha", []engine.PutSpec{{Key: "big", BlobSHA256: sha}})
	mustOK(t, "blob row", err)
}

func putRow(t *testing.T, eng *engine.Engine, key string, value []byte) {
	t.Helper()
	_, _, err := eng.BatchPut("alpha", []engine.PutSpec{{Key: key, Value: value}})
	mustOK(t, "put "+key, err)
}

// restoredRows restores what Storage has into an empty directory and counts the rows, the large value included.
func (s *jobStorage) restoredRows(t *testing.T) int {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "restored")
	s.killAt = 0
	result, err := RestoreFromStorage(dir, s.client(t), false)
	mustOK(t, "restore", err)
	if result["status"] != "restored" || result["integrity"] != "ok" {
		t.Fatalf("restore: %v", result)
	}
	eng, err := engine.Open(dir, engine.Options{})
	mustOK(t, "open restored", err)
	defer eng.Close()
	keys := []string{"big", "later"}
	for i := range 20 {
		keys = append(keys, fmt.Sprintf("row-%d", i))
	}
	rows, _, err := eng.BatchGet("alpha", keys)
	mustOK(t, "read restored", err)
	for _, row := range rows {
		if row.Key != "big" {
			continue
		}
		value, err := eng.GetBlob(row.BlobSHA256, "alpha", func(digest string) ([]byte, error) {
			return s.client(t).Read("objects/"+digest, engine.MaxBlobBytes)
		})
		if err != nil || value == nil {
			t.Fatalf("the large value cannot be read back: %v", err)
		}
	}
	return len(rows)
}

func TestBackupSendsOnlyTheChunksStorageDoesNotHave(t *testing.T) {
	s := newJobStorage(t)
	dir := t.TempDir()
	jobData(t, dir)
	s.look(t, backupJob, dir, "2026-12-21T11:35:00Z", 0)
	stored := len(s.fake.objects)
	_, done := s.look(t, backupJob, dir, "2026-12-22T11:35:00Z", 0)
	// Nothing was written since but what the first backup noted for itself: those pages and the manifest are new.
	if added := len(s.fake.objects) - stored; s.uploads != added || added >= int(done["snapshot_chunks"].(float64)) {
		t.Errorf("%d uploads of which %d are new, with %v chunks", s.uploads, added, done["snapshot_chunks"])
	}
	if rows := s.restoredRows(t); rows != 21 {
		t.Errorf("restored %d rows", rows)
	}
}

func TestBackupKilledAtAnyRequestIsFinishedByTheNextLook(t *testing.T) {
	whole := newJobStorage(t)
	dir := t.TempDir()
	jobData(t, dir)
	_, done := whole.look(t, backupJob, dir, "2026-12-22T11:35:00Z", 0)
	if done["state"] != durable.StateDone || done["snapshot_chunks"].(float64) < 4 || done["referenced_blobs"] != 1.0 {
		t.Fatalf("undisturbed run: %v", done)
	}
	total, uploads := whole.requests, whole.uploads
	for killAt := 1; killAt <= total; killAt++ {
		t.Run(fmt.Sprintf("request %d of %d", killAt, total), func(t *testing.T) {
			t.Parallel()
			s := newJobStorage(t)
			dir := t.TempDir()
			jobData(t, dir)
			if ended, line := s.look(t, backupJob, dir, "2026-12-22T11:35:00Z", killAt); ended {
				t.Fatalf("the process was not killed: %v", line)
			}
			before := s.uploads
			_, done := s.look(t, backupJob, dir, "2026-12-22T12:35:00Z", 0)
			if done["state"] != durable.StateDone || done["slot"] != "2026-12-22T11:35Z" || done["tries"] != 2.0 {
				t.Fatalf("second look: %v", done)
			}
			if again := before + s.uploads - uploads; again > 1 {
				t.Fatalf("%d uploads were repeated", again)
			}
			if len(s.conflicts) > 0 || len(s.manifests()) != 1 {
				t.Fatalf("conflicts %v, manifests %v", s.conflicts, s.manifests())
			}
			if rows := s.restoredRows(t); rows != 21 {
				t.Fatalf("restored %d rows", rows)
			}
			if _, line := s.look(t, backupJob, dir, "2026-12-22T13:35:00Z", 0); line["state"] != "nothing_owed" || s.requests != 0 {
				t.Fatalf("third look: %v with %d requests", line, s.requests)
			}
		})
	}
}

func TestBackupWaitsOutAStorageThatRefuses(t *testing.T) {
	s := newJobStorage(t)
	dir := t.TempDir()
	jobData(t, dir)
	s.refuse = true
	for _, now := range []string{"2026-12-22T11:35:00Z", "2026-12-22T12:35:00Z", "2026-12-22T13:35:00Z"} {
		if _, line := s.look(t, backupJob, dir, now, 0); line["code"] != "list_refused" {
			t.Fatalf("refused look: %v", line)
		}
	}
	s.refuse = false
	_, done := s.look(t, backupJob, dir, "2026-12-22T14:35:00Z", 0)
	if done["state"] != durable.StateDone || done["tries"] != 4.0 || s.restoredRows(t) != 21 {
		t.Fatalf("after the outage: %v", done)
	}
}

func TestBackupWhoseManifestIsWrittenNeedsNoStorage(t *testing.T) {
	whole, s := newJobStorage(t), newJobStorage(t)
	dir := t.TempDir()
	jobData(t, dir)
	whole.look(t, backupJob, dir, "2026-12-22T11:35:00Z", 0)
	dir = t.TempDir()
	jobData(t, dir)
	cleanup := 1 + whole.uploads + 1 // its first request comes after the list and every upload, the manifest's last
	if ended, line := s.look(t, backupJob, dir, "2026-12-22T11:35:00Z", cleanup); ended || len(s.manifests()) != 1 {
		t.Fatalf("not cut off in its cleanup: %v, %v", line, s.manifests())
	}
	s.refuse = true
	if _, done := s.look(t, backupJob, dir, "2026-12-22T12:35:00Z", 0); done["state"] != durable.StateDone {
		t.Fatalf("second look: %v", done)
	}
}

func TestBackupNeverPutsAnOlderBaseBack(t *testing.T) {
	s := newJobStorage(t)
	dir := t.TempDir()
	jobData(t, dir)
	s.look(t, backupJob, dir, "2026-12-22T11:35:00Z", 3) // its snapshot is taken, its manifest is not written
	eng, err := engine.Open(dir, engine.Options{})
	mustOK(t, "open", err)
	putRow(t, eng, "later", []byte("written after the snapshot"))
	mustOK(t, "close", eng.Close())
	if _, line := s.look(t, flushJob, dir, "2026-12-22T12:17:00Z", 0); line["snapshot_chunks"] == nil {
		t.Fatalf("the hourly job makes the base that is missing: %v", line)
	}
	if _, done := s.look(t, backupJob, dir, "2026-12-22T12:35:00Z", 0); done["state"] != durable.StateDone {
		t.Fatalf("second look: %v", done)
	}
	if rows := s.restoredRows(t); rows != 22 {
		t.Fatalf("restored %d rows: the later one is lost", rows)
	}
}

// A restore takes the newest base and the deltas made on it. The snapshot of a cut-off backup is older than what the
// hourly job copied since, so finishing it as it is would hide those writes.
func TestBackupFinishedLateKeepsWhatWasCopiedSince(t *testing.T) {
	later := func(t *testing.T, dir string) {
		eng, err := engine.Open(dir, engine.Options{})
		mustOK(t, "open", err)
		putRow(t, eng, "later", []byte("written after the snapshot"))
		mustOK(t, "close", eng.Close())
	}
	finish := func(t *testing.T, s *jobStorage, dir string) {
		if _, done := s.look(t, backupJob, dir, "2026-12-22T12:35:00Z", 0); done["state"] != durable.StateDone {
			t.Fatalf("second look: %v", done)
		}
	}
	copied := func(t *testing.T) (*jobStorage, string) {
		s, dir := newJobStorage(t), t.TempDir()
		jobData(t, dir)
		s.look(t, backupJob, dir, "2026-12-21T11:35:00Z", 0)
		return s, dir
	}
	whole, dir := copied(t)
	whole.look(t, backupJob, dir, "2026-12-22T11:35:00Z", 0)
	for killAt := 1; killAt <= whole.requests; killAt++ {
		t.Run(fmt.Sprintf("a delta since, killed at request %d of %d", killAt, whole.requests), func(t *testing.T) {
			t.Parallel()
			s, dir := copied(t)
			s.look(t, backupJob, dir, "2026-12-22T11:35:00Z", killAt)
			later(t, dir)
			if _, line := s.look(t, flushJob, dir, "2026-12-22T12:17:00Z", 0); line["ops"] != 1.0 {
				t.Fatalf("hourly copy: %v", line)
			}
			finish(t, s, dir)
			if rows := s.restoredRows(t); rows != 22 {
				t.Fatalf("restored %d rows of %v: the later one is lost", rows, s.manifests())
			}
		})
	}
	t.Run("a base since, of the same writes", func(t *testing.T) {
		s := newJobStorage(t)
		dir := t.TempDir()
		jobData(t, dir)
		s.look(t, backupJob, dir, "2026-12-22T11:35:00Z", 3)
		s.look(t, flushJob, dir, "2026-12-22T12:17:00Z", 0)
		finish(t, s, dir)
		later(t, dir)
		s.look(t, flushJob, dir, "2026-12-22T13:17:00Z", 0)
		if rows := s.restoredRows(t); rows != 22 {
			t.Fatalf("restored %d rows of %v: the later one is lost", rows, s.manifests())
		}
	})
}

func TestBackupCutOffBeforeARestoreStartsOver(t *testing.T) {
	s := newJobStorage(t)
	dir := t.TempDir()
	jobData(t, dir)
	s.look(t, backupJob, dir, "2026-12-21T11:35:00Z", 0)
	eng, err := engine.Open(dir, engine.Options{})
	mustOK(t, "open", err)
	putRow(t, eng, "never-copied", []byte("x"))
	putRow(t, eng, "nor-this", []byte("x"))
	mustOK(t, "close", eng.Close())
	s.look(t, backupJob, dir, "2026-12-22T11:35:00Z", 3)
	s.killAt = 0
	_, err = RestoreFromStorage(dir, s.client(t), true)
	mustOK(t, "restore", err)
	// The restored store counts on from an older write than the cut-off run's snapshot: with that snapshot as its base,
	// this row would count as copied already.
	eng, err = engine.Open(dir, engine.Options{})
	mustOK(t, "open restored", err)
	putRow(t, eng, "later", []byte("written after the restore"))
	mustOK(t, "close", eng.Close())
	if _, done := s.look(t, backupJob, dir, "2026-12-22T12:35:00Z", 0); done["state"] != durable.StateDone {
		t.Fatalf("look after the restore: %v", done)
	}
	if rows := s.restoredRows(t); rows != 22 {
		t.Fatalf("restored %d rows: the later one is lost", rows)
	}
}
