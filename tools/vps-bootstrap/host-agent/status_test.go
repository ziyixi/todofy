package main

import (
	"bytes"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// statusTestClock is the fixtures' time.
type statusTestClock struct{}

func (statusTestClock) Now() time.Time { return time.Date(2026, 12, 15, 0, 0, 0, 0, time.UTC) }

func (statusTestClock) After(time.Duration) <-chan time.Time { return make(chan time.Time) }

// statusTestPublisher publishes under a temporary host as the test's uid, in the test's own group as the daemon's.
func statusTestPublisher(t *testing.T) Publisher {
	t.Helper()
	paths := PathsUnder(t.TempDir())
	if err := os.MkdirAll(paths.StatusDir, 0o755); err != nil {
		t.Fatal(err)
	}
	return Publisher{Paths: paths, IDs: testIDs(), Clock: statusTestClock{}}
}

// statusFixtureNames are the fixtures' status-*.json files.
func statusFixtureNames(t *testing.T) []string {
	t.Helper()
	paths, _ := filepath.Glob(filepath.Join(fixtureDir(t), "status-*.json"))
	if len(paths) == 0 {
		t.Fatal("no status fixtures")
	}
	names := make([]string, 0, len(paths))
	for _, path := range paths {
		if base := filepath.Base(path); base != "status.schema.json" {
			names = append(names, base)
		}
	}
	return names
}

func TestPublishStatus(t *testing.T) {
	for _, name := range statusFixtureNames(t) {
		t.Run(strings.TrimSuffix(name, ".json"), func(t *testing.T) {
			var status Status
			fixtureJSON(t, name, &status)
			publisher := statusTestPublisher(t)
			status.Updated, status.Protocol = "", ""
			if status.Code != "" {
				status.State = ""
			}
			if err := publisher.Publish(status); err != nil {
				t.Fatal(err)
			}
			raw, _ := os.ReadFile(publisher.Paths.Status)
			if !bytes.Equal(raw, fixtureBytes(t, name)) {
				t.Fatalf("published %s", raw)
			}
			var stat unix.Stat_t
			if err := unix.Stat(publisher.Paths.Status, &stat); err != nil {
				t.Fatal(err)
			}
			if stat.Mode&0o7777 != 0o644 || int(stat.Gid) != os.Getgid() || int(stat.Uid) != os.Getuid() {
				t.Fatalf("mode %o owner %d:%d", stat.Mode&0o7777, stat.Uid, stat.Gid)
			}
		})
	}
}

// A stored answer is published again with its own time: the replay is the same bytes.
func TestPublishKeepsAStoredTime(t *testing.T) {
	var status Status
	fixtureJSON(t, "status-converged.json", &status)
	status.Updated = "2026-01-02T03:04:05Z"
	publisher := statusTestPublisher(t)
	if err := publisher.Publish(status); err != nil {
		t.Fatal(err)
	}
	if raw, _ := os.ReadFile(publisher.Paths.Status); !bytes.Equal(raw, Encode(status)) {
		t.Fatalf("published %s", raw)
	}
}

// StatusFor and Progress give the fixtures' statuses from the answers they describe.
func TestStatusFromAnswers(t *testing.T) {
	var intent Intent
	fixtureJSON(t, "intent.json", &intent)
	var retry, locked, received Status
	fixtureJSON(t, "status-retry.json", &retry)
	fixtureJSON(t, "status-locked.json", &locked)
	fixtureJSON(t, "status-received.json", &received)
	answer := Answer{Code: retry.Code, RequestID: retry.RequestID, Intent: &intent, Target: retry.Target}
	lockedAnswer := Answer{Code: locked.Code, RequestID: locked.RequestID, Lockout: locked.Lockout}
	for name, pair := range map[string][2]Status{
		"retry":    {StatusFor(answer, retry.RetryStreak), retry},
		"locked":   {StatusFor(lockedAnswer, 0), locked},
		"received": {Progress(StateReceived, Answer{}, ""), received},
	} {
		got := pair[0]
		got.Updated = pair[1].Updated
		if !bytes.Equal(Encode(got), Encode(pair[1])) {
			t.Errorf("%s: %s", name, Encode(got))
		}
	}
	echoing := Progress(StateEchoing, answer, strings.Repeat("ab", 16))
	if echoing.RootNonce != strings.Repeat("ab", 16) || echoing.Code != "" || echoing.Epoch != intent.Epoch {
		t.Fatalf("echoing %+v", echoing)
	}
}

// shapeTestAnswers are answers with good and bad request fields.
func shapeTestAnswers(t *testing.T) []Answer {
	t.Helper()
	var intent Intent
	fixtureJSON(t, "intent.json", &intent)
	odd := Intent{Epoch: math.MaxInt64, Sequence: math.MaxInt64, SourceSHA: "NOT-A-SHA"}
	negative := Intent{Epoch: -1, Sequence: -5, SourceSHA: intent.SourceSHA}
	return []Answer{
		{},
		{RequestID: "6f1c2a4e-8b3d-4c5e-9f70-1a2b3c4d5e6f", Intent: &intent, Target: strings.Repeat("c", 64)},
		{RequestID: "not-a-uuid", Detail: "has spaces and /", Target: "short", Intent: &odd, Lockout: CodeHostBusy},
		{RequestID: strings.Repeat("6", 100), Detail: strings.Repeat("d", 65), Intent: &negative},
		{Detail: "stage_write", Lockout: CodeStageMissing},
	}
}

func TestStatusShape(t *testing.T) {
	schema := loadSchema(t, "status.schema.json")
	if len(schema.Required) != 13 {
		t.Fatalf("schema requires %d keys", len(schema.Required))
	}
	publisher := Publisher{Clock: statusTestClock{}}
	var statuses []Status
	for _, answer := range shapeTestAnswers(t) {
		for code, info := range Codes {
			if info.Side != "root" {
				continue
			}
			answer.Code = code
			statuses = append(statuses, StatusFor(answer, 3), StatusFor(answer, -1))
		}
		for _, state := range []string{StateReceived, StateEchoing, StateConverging, StateConfirming} {
			statuses = append(statuses, Progress(state, answer, strings.Repeat("0", 32)), Progress(state, answer, "x"))
		}
	}
	for _, status := range statuses {
		raw := Encode(publisher.complete(status))
		if problem := schemaProblem(schema, raw); problem != "" {
			t.Fatalf("%s: %s", raw, problem)
		}
	}
	for _, name := range statusFixtureNames(t) {
		if problem := schemaProblem(schema, fixtureBytes(t, name)); problem != "" {
			t.Errorf("%s: %s", name, problem)
		}
	}
}
