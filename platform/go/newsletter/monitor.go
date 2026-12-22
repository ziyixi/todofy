// Package newsletter calls the Newsletter engine's machine routes, which are versioned JSON of the engine's own.
package newsletter

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"slices"
	"time"

	goservice "github.com/ziyixi/todofy/packages/go-service"
	tracing "github.com/ziyixi/todofy/packages/go-tracing"
	"github.com/ziyixi/todofy/platform/go/answer"
	"github.com/ziyixi/todofy/platform/go/declared"
)

const (
	maxStatus   = 16 << 10
	maxDailyRun = 1 << 10
	// maxKinds is how many kinds a host report carries.
	maxKinds = 6
)

// ErrInvalid is an answer in another form than the versions this reader knows.
var ErrInvalid = errors.New("the engine answered something else")

var (
	statusFields   = []string{"version", "worker_healthy", "drain_state", "queued_count", "inflight_count", "unknown_count", "build_source_sha", "release_request_id"}
	outcomeFields  = []string{"unknown_by_kind", "unknown_revision", "latest_delivery"}
	// outcomeKinds are in every answer; an engine that counts another kind names it alike.
	outcomeKinds   = []string{"delivery", "interrupted_activities", "packets", "workflow_attempts"}
	drainStates    = []string{"active", "draining", "frozen"}
	deliveryStates = []string{"provider_accepted", "rejected", "unknown"}
)

var kindPattern = regexp.MustCompile(`\A[a-z][a-z0-9_]{0,39}\z`)

// Monitor reads the engine's monitoring routes.
type Monitor struct{ engine *goservice.Dependency }

// OpenMonitor prepares a reader with the monitoring token. Without a token or an origin the engine is unavailable.
func OpenMonitor(token string) (Monitor, error) {
	if token == "" {
		return Monitor{}, nil
	}
	engine, err := declared.Newsletter.Open(token, tracing.Transport)
	return Monitor{engine: engine}, err
}

// Status is the engine's own account of its worker and queues.
type Status struct {
	WorkerHealthy bool
	// DrainState is active, draining or frozen.
	DrainState string
	Queued     int32
	Inflight   int32
	Unknown    int32
	// SourceSHA and RequestID are what the engine says it was built from and released by, "" when it does not say.
	SourceSHA string
	RequestID string

	raw answer.Object
}

// Status reads the engine's status.
func (m Monitor) Status(ctx context.Context) (*Status, error) {
	object, err := answer.Get(ctx, m.engine, "/internal/monitoring/status", maxStatus)
	if err != nil {
		return nil, err
	}
	version, _ := answer.Field[int](object, "version")
	fields := slices.Clone(statusFields)
	if version == 2 {
		fields = append(fields, outcomeFields...)
		if _, ok := object["config_sync"]; ok {
			fields = append(fields, "config_sync")
		}
	}
	if !object.Has(fields...) || (version != 1 && version != 2) {
		return nil, ErrInvalid
	}
	status := &Status{
		DrainState: object.Text("drain_state"),
		SourceSHA:  object.Text("build_source_sha"),
		RequestID:  object.Text("release_request_id"),
	}
	if version == 2 {
		status.raw = object
	}
	var healthy, queued, inflight, unknown bool
	status.WorkerHealthy, healthy = answer.Field[bool](object, "worker_healthy")
	status.Queued, queued = count(object, "queued_count")
	status.Inflight, inflight = count(object, "inflight_count")
	status.Unknown, unknown = count(object, "unknown_count")
	if !healthy || !queued || !inflight || !unknown || !slices.Contains(drainStates, status.DrainState) {
		return nil, ErrInvalid
	}
	return status, nil
}

func count(object answer.Object, name string) (int32, bool) {
	value, ok := answer.Field[int32](object, name)
	return value, ok && value >= 0
}

// Outcomes are the provider results that need another look and the newest delivery.
type Outcomes struct {
	UnknownByKind   map[string]int32
	UnknownRevision int32
	// DeliveryState is "" before the first delivery.
	DeliveryState string
	DeliveryTime  time.Time
}

// Outcomes reads the second version's fields; nil from an engine of the first.
func (s *Status) Outcomes() (*Outcomes, error) {
	if s.raw == nil {
		return nil, nil
	}
	kinds, _ := answer.Field[answer.Object](s.raw, "unknown_by_kind")
	revision, ok := count(s.raw, "unknown_revision")
	if !ok || len(kinds) > maxKinds {
		return nil, ErrInvalid
	}
	outcomes := &Outcomes{UnknownByKind: map[string]int32{}, UnknownRevision: revision}
	total := int64(0)
	for kind := range kinds {
		if outcomes.UnknownByKind[kind], ok = count(kinds, kind); !ok || !kindPattern.MatchString(kind) {
			return nil, ErrInvalid
		}
		total += int64(outcomes.UnknownByKind[kind])
	}
	for _, kind := range outcomeKinds {
		if _, ok = kinds[kind]; !ok {
			return nil, ErrInvalid
		}
	}
	if total != int64(s.Unknown) {
		return nil, ErrInvalid
	}
	if string(s.raw["latest_delivery"]) == "null" {
		return outcomes, nil
	}
	delivery, _ := answer.Field[answer.Object](s.raw, "latest_delivery")
	at, err := time.Parse(time.RFC3339, delivery.Text("time"))
	outcomes.DeliveryState, outcomes.DeliveryTime = delivery.Text("state"), at
	if err != nil || !delivery.Has("state", "time") || !slices.Contains(deliveryStates, outcomes.DeliveryState) {
		return nil, ErrInvalid
	}
	return outcomes, nil
}

// ConfigSync is what the engine's configuration poller says, nil when it says nothing.
func (s *Status) ConfigSync() json.RawMessage {
	if raw := s.raw["config_sync"]; string(raw) != "null" {
		return raw
	}
	return nil
}

// DailyRun is how the newest scheduled run ended, in the engine's fields; nil when there is none or it cannot be read.
func (m Monitor) DailyRun(ctx context.Context) answer.Object {
	object, err := answer.Get(ctx, m.engine, "/internal/monitoring/daily-run", maxDailyRun)
	if version, _ := answer.Field[int](object, "version"); err != nil || version != 1 || !object.Has("version", "run") {
		return nil
	}
	run, _ := answer.Field[answer.Object](object, "run")
	return run
}
