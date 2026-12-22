package durable

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	jobsv1 "github.com/ziyixi/todofy/proto/common/jobs/v1"
	"github.com/ziyixi/todofy/proto/go/wirejson"
)

// left is what a look leaves for the cluster, read as the platform's observer reads it.
func (w *world) left(job Job) (string, *jobsv1.Job) {
	w.t.Helper()
	path := filepath.Join(w.t.TempDir(), "termination-log")
	if err := os.WriteFile(path, []byte("what an earlier program left"), 0o600); err != nil {
		w.t.Fatal(err)
	}
	leaveRecord(path, job, w.options(new(bytes.Buffer)))
	raw, err := os.ReadFile(path)
	if err != nil {
		w.t.Fatal(err)
	}
	told := new(jobsv1.Job)
	if _, err := wirejson.Unmarshal(raw, told, wirejson.ReadOptions{Strict: true}); err != nil {
		w.t.Fatalf("%s: %v", raw, err)
	}
	return string(raw), told
}

func TestALookLeavesTheJobsRecord(t *testing.T) {
	w := newWorld(t, "2026-12-20T11:35:00Z")
	w.look(daily, w.steps("copy"))
	w.now = at("2026-12-21T11:35:00Z")
	w.look(daily, func(*Run) (map[string]any, error) { return nil, os.ErrPermission })
	raw, told := w.left(daily)
	want := `"next_run_time":"2026-12-22T11:35:00Z","expected_run_time":"2026-12-20T11:35:00Z"`
	if !strings.HasPrefix(raw, `{"name":"jobs/`+daily.ID+`",`+want) || told.GetLate() {
		t.Errorf("record %s, want %s and not late", raw, want)
	}
	failed, done := told.GetRecentRuns()[0], told.GetRecentRuns()[1]
	if failed.GetState().String() != "STATE_RUNNING" || !failed.GetError().GetRetryable() || failed.GetEndTime() != nil {
		t.Errorf("a slot that is tried again: %v", failed)
	}
	if done.GetState().String() != "STATE_SUCCEEDED" || done.GetError() != nil || done.GetEndTime() == nil ||
		done.GetName() != "operations/"+daily.ID+"-20261220t1135" {
		t.Errorf("a slot that is done: %v", done)
	}
}

// Kubernetes keeps 4096 bytes; more would cut the record in the middle.
func TestTheLongestRecordFits(t *testing.T) {
	w := newWorld(t, "2026-12-01T11:35:00Z")
	job := daily
	job.ID = "a-job-with-a-name-as-long-as-any-of-them-has"
	for day := range 12 {
		w.now = at("2026-12-01T11:35:00Z").AddDate(0, 0, day)
		w.look(job, func(*Run) (map[string]any, error) { return nil, os.ErrPermission })
	}
	raw, told := w.left(job)
	if len(raw) > 4096 || len(told.GetRecentRuns()) != recentSlots || !told.GetLate() {
		t.Errorf("%d bytes with %d runs, late %t", len(raw), len(told.GetRecentRuns()), told.GetLate())
	}
}

func TestOutsideTheClusterNothingIsWritten(t *testing.T) {
	w := newWorld(t, "2026-12-20T11:35:00Z")
	path := filepath.Join(t.TempDir(), "termination-log")
	leaveRecord(path, daily, w.options(new(bytes.Buffer)))
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Errorf("a file was made: %v", err)
	}
}
