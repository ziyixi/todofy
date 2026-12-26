package newsletter_test

import (
	"context"
	"encoding/json"
	"maps"
	"strings"
	"testing"

	"github.com/ziyixi/todofy/platform/go/fakes"
	"github.com/ziyixi/todofy/platform/go/newsletter"
)

const (
	statusPath = "newsletter /internal/monitoring/status"
	dailyPath  = "newsletter /internal/monitoring/daily-run"
)

// engine is a healthy engine's status in its second version, with changes; a nil value takes a field away.
func engine(changes map[string]any) map[string]any {
	status := map[string]any{
		"version": 2, "worker_healthy": true, "drain_state": "active", "queued_count": 1, "inflight_count": 2, "unknown_count": 3,
		"build_source_sha": strings.Repeat("a", 40), "release_request_id": "r1", "unknown_revision": 4,
		"unknown_by_kind": map[string]int{
			"delivery": 1, "interrupted_activities": 0, "page_writes": 2, "workflow_attempts": 0,
		},
		"latest_delivery": map[string]string{"state": "provider_accepted", "time": "2026-12-01T10:00:00.123Z"},
	}
	maps.Copy(status, changes)
	maps.DeleteFunc(status, func(_ string, value any) bool { return value == nil })
	return status
}

func monitor(t *testing.T) newsletter.Monitor {
	t.Helper()
	opened, err := newsletter.OpenMonitor("monitor-token")
	if err != nil {
		t.Fatal(err)
	}
	return opened
}

func TestWithoutATokenNeitherEndpointIsAsked(t *testing.T) {
	services := fakes.Serve(t, map[string]any{statusPath: engine(nil)})
	reader, err := newsletter.OpenMonitor("")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := reader.Status(t.Context()); err == nil {
		t.Error("read a status without a token")
	}
	if reader.DailyRun(t.Context()) != nil || len(services.Asked()) != 0 {
		t.Errorf("contacted the engine without a token: %v", services.Asked())
	}
}

func TestReadsBothVersionsOfTheStatus(t *testing.T) {
	services := fakes.Serve(t, map[string]any{statusPath: engine(map[string]any{"config_sync": map[string]any{"revision": 1}})})
	status, err := monitor(t).Status(context.Background())
	if err != nil || !status.WorkerHealthy || status.DrainState != "active" || status.Queued != 1 || status.Unknown != 3 ||
		string(status.ConfigSync()) != `{"revision":1}` {
		t.Fatalf("status %+v, %v", status, err)
	}
	outcomes, err := status.Outcomes()
	if err != nil || outcomes.UnknownByKind["page_writes"] != 2 || outcomes.UnknownRevision != 4 ||
		outcomes.DeliveryState != "provider_accepted" || outcomes.DeliveryTime.UnixMilli() != 1_796_119_200_123 {
		t.Errorf("outcomes %+v, %v", outcomes, err)
	}
	services.Set(statusPath, engine(map[string]any{
		"version": 1, "unknown_by_kind": nil, "unknown_revision": nil, "latest_delivery": nil,
	}))
	if status, err = monitor(t).Status(context.Background()); err != nil {
		t.Fatal(err)
	}
	if outcomes, err := status.Outcomes(); outcomes != nil || err != nil || status.ConfigSync() != nil {
		t.Errorf("the first version has outcomes %+v, %v", outcomes, err)
	}
}

func TestRefusesAStatusInAnotherForm(t *testing.T) {
	services := fakes.Serve(t, map[string]any{})
	for name, answer := range map[string]any{
		"refused": 401, "not JSON": "<html>", "an array": "[]", "another version": engine(map[string]any{"version": 3}),
		"a field more":   engine(map[string]any{"more": 1}),
		"a field less":   engine(map[string]any{"queued_count": nil}),
		"health as text": engine(map[string]any{"worker_healthy": "false"}),
		"a text":         engine(map[string]any{"queued_count": "1"}),
		"below zero":     engine(map[string]any{"inflight_count": -1}),
		"another state":  engine(map[string]any{"drain_state": "asleep"}),
	} {
		services.Set(statusPath, answer)
		if status, err := monitor(t).Status(context.Background()); err == nil {
			t.Errorf("%s: read as %+v", name, status)
		}
	}
	if _, err := (newsletter.Monitor{}).Status(context.Background()); err == nil {
		t.Error("an engine that is not configured has a status")
	}
}

func TestOutcomesMustAddUp(t *testing.T) {
	services := fakes.Serve(t, map[string]any{})
	kinds := func(changes string) json.RawMessage {
		return json.RawMessage(`{"delivery":1,"interrupted_activities":2` + changes + `}`)
	}
	for name, changes := range map[string]map[string]any{
		"another sum":             {"unknown_count": 4},
		"a kind less":             {"unknown_by_kind": kinds("")},
		"a kind without a code":   {"unknown_by_kind": kinds(`,"workflow_attempts":0,"A kind":0`)},
		"too many kinds":          {"unknown_by_kind": kinds(`,"workflow_attempts":0,"a":0,"b":0,"c":0,"d":0`)},
		"a kind below zero":       {"unknown_by_kind": kinds(`,"workflow_attempts":1,"more":-1`)},
		"a revision below zero":   {"unknown_revision": -1},
		"another delivery state":  {"latest_delivery": map[string]string{"state": "lost", "time": "2026-12-01T10:00:00Z"}},
		"a delivery without time": {"latest_delivery": map[string]string{"state": "unknown"}},
	} {
		services.Set(statusPath, engine(changes))
		status, err := monitor(t).Status(context.Background())
		if err != nil {
			t.Fatal(name, err)
		}
		if outcomes, err := status.Outcomes(); err == nil {
			t.Errorf("%s: read as %+v", name, outcomes)
		}
	}
}

func TestReadsTheDailyRun(t *testing.T) {
	services := fakes.Serve(t, map[string]any{dailyPath: `{"version":1,"run":{"state":"sent"}}`})
	if run := monitor(t).DailyRun(context.Background()); run.Text("state") != "sent" {
		t.Errorf("run %v", run)
	}
	for _, answer := range []any{404, `{"version":2,"run":{"state":"sent"}}`, `{"version":1,"run":null}`, `{"version":1}`} {
		services.Set(dailyPath, answer)
		if run := monitor(t).DailyRun(context.Background()); run != nil {
			t.Errorf("%v: run %v", answer, run)
		}
	}
}
