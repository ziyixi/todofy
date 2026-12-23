package sync

import (
	"bytes"
	"fmt"
	"testing"

	"github.com/ziyixi/todofy/kv-store/go/engine"
	"github.com/ziyixi/todofy/packages/go-jobkit/durable"
)

// copiedStore is a store with its base in Storage and three pages of writes since, one of them a new large value.
func copiedStore(t *testing.T, s *jobStorage) string {
	t.Helper()
	dir := t.TempDir()
	eng, err := engine.Open(dir, engine.Options{})
	mustOK(t, "open", err)
	putRow(t, eng, "row-0", []byte("first"))
	mustOK(t, "close", eng.Close())
	if _, line := s.look(t, backupJob, dir, "2026-12-22T11:35:00Z", 0); line["state"] != durable.StateDone {
		t.Fatalf("base: %v", line)
	}
	eng, err = engine.Open(dir, engine.Options{})
	mustOK(t, "open", err)
	defer eng.Close()
	for i := range 20 {
		putRow(t, eng, fmt.Sprintf("row-%d", i), []byte("second"))
	}
	putRow(t, eng, "big", bytes.Repeat([]byte("large value "), 8000))
	return dir
}

func TestDeltaKilledAtAnyRequestIsFinishedByTheNextLook(t *testing.T) {
	whole := newJobStorage(t)
	dir := copiedStore(t, whole)
	_, done := whole.look(t, flushJob, dir, "2026-12-22T12:17:00Z", 0)
	if done["ops"] != 21.0 || done["delta_chunks"] != 3.0 || done["referenced_blobs"] != 1.0 {
		t.Fatalf("undisturbed run: %v", done)
	}
	for killAt := 1; killAt <= whole.requests; killAt++ {
		t.Run(fmt.Sprintf("request %d of %d", killAt, whole.requests), func(t *testing.T) {
			t.Parallel()
			s := newJobStorage(t)
			dir := copiedStore(t, s)
			if ended, line := s.look(t, flushJob, dir, "2026-12-22T12:17:00Z", killAt); ended {
				t.Fatalf("the process was not killed: %v", line)
			}
			_, done := s.look(t, flushJob, dir, "2026-12-22T12:47:00Z", 0)
			if done["state"] != durable.StateDone || done["slot"] != "2026-12-22T12:17Z" || done["ops"] != 21.0 {
				t.Fatalf("second look: %v", done)
			}
			if len(s.conflicts) > 0 || len(s.manifests()) != 2 {
				t.Fatalf("conflicts %v, manifests %v", s.conflicts, s.manifests())
			}
			if rows := s.restoredRows(t); rows != 21 {
				t.Fatalf("restored %d rows", rows)
			}
			if _, line := s.look(t, flushJob, dir, "2026-12-22T13:17:00Z", 0); line["ops"] != 0.0 || s.requests != 0 {
				t.Fatalf("a run with nothing written: %v with %d requests", line, s.requests)
			}
		})
	}
}

// The service goes on writing while a copy is under way: what the copy does not hold must be in the next one.
func TestAWriteDuringACopyIsInTheNextOne(t *testing.T) {
	later := func(t *testing.T, dir string) {
		t.Helper()
		eng, err := engine.Open(dir, engine.Options{})
		mustOK(t, "open", err)
		defer eng.Close()
		putRow(t, eng, "later", []byte("written during the copy"))
	}
	whole := newJobStorage(t)
	whole.look(t, flushJob, copiedStore(t, whole), "2026-12-22T12:17:00Z", 0)
	for _, copied := range []struct {
		job    string
		fill   func(t *testing.T, s *jobStorage) string
		killAt int
	}{
		{backupJob, func(t *testing.T, _ *jobStorage) string { t.Helper(); dir := t.TempDir(); jobData(t, dir); return dir }, 3},
		{flushJob, copiedStore, whole.requests}, // its manifest, after its last page
	} {
		t.Run(copied.job, func(t *testing.T) {
			s := newJobStorage(t)
			dir := copied.fill(t, s)
			s.look(t, copied.job, dir, "2026-12-22T12:17:00Z", copied.killAt)
			later(t, dir)
			if _, line := s.look(t, copied.job, dir, "2026-12-22T12:47:00Z", 0); line["state"] != durable.StateDone {
				t.Fatalf("the copy: %v", line)
			}
			if _, line := s.look(t, flushJob, dir, "2026-12-22T13:17:00Z", 0); line["ops"] != 1.0 {
				t.Fatalf("the next copy: %v", line)
			}
			if rows := s.restoredRows(t); rows != 22 {
				t.Fatalf("restored %d rows: the later one is lost", rows)
			}
		})
	}
}

// What a cut-off delta had planned is in the base that was made since; going on would put its rows on the wrong base.
func TestDeltaStartsOverOnANewBase(t *testing.T) {
	s := newJobStorage(t)
	dir := copiedStore(t, s)
	s.look(t, flushJob, dir, "2026-12-23T11:17:00Z", 2)
	if _, line := s.look(t, backupJob, dir, "2026-12-23T11:35:00Z", 0); line["state"] != durable.StateDone {
		t.Fatalf("new base: %v", line)
	}
	eng, err := engine.Open(dir, engine.Options{})
	mustOK(t, "open", err)
	putRow(t, eng, "later", []byte("written after the new base"))
	mustOK(t, "close", eng.Close())
	if _, line := s.look(t, flushJob, dir, "2026-12-23T11:47:00Z", 0); line["ops"] != 1.0 {
		t.Fatalf("second look: %v", line)
	}
	if rows := s.restoredRows(t); rows != 22 || len(s.manifests()) != 3 {
		t.Fatalf("restored %d rows, manifests %v", rows, s.manifests())
	}
}
