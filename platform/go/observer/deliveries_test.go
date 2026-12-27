package observer

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/ziyixi/todofy/platform/go/fakes"
	"github.com/ziyixi/todofy/platform/go/kube"
	telemetry "github.com/ziyixi/todofy/proto/fleet/telemetry/v1"
	"google.golang.org/protobuf/proto"
)

const (
	delivery = "sample-delivery"
	fluxAPI  = "kubernetes /apis/source.toolkit.fluxcd.io/v1/namespaces/flux-system/"

	kustomizationsKey = "kubernetes /apis/kustomize.toolkit.fluxcd.io/v1/namespaces/flux-system/kustomizations?" + labelled
	gitKey            = fluxAPI + "gitrepositories?limit=64"
	ociKey            = fluxAPI + "ocirepositories?limit=64"

	firstSeen = "2026-12-22T09:55:00Z"
	today     = "2026-12-22T10:00:00Z"
	appliedAt = "2026-12-20T08:00:00Z"
	triedAt   = "2026-12-22T09:00:00Z"
)

var (
	applied   = fakes.Object{"lastReconciledStatus": succeeded, "firstReconciled": appliedAt}
	unhealthy = fakes.Object{"lastReconciledStatus": "HealthCheckFailed", "firstReconciled": triedAt}
)

func conditions(ready string) []any {
	return []any{fakes.Object{"type": "Reconciling", "status": "True"}, fakes.Object{"type": "Ready", "status": ready}}
}

func kustomizationOf(key, ready string, history ...any) fakes.Object {
	metadata := meta("kustomization", "flux-system", key)
	metadata["labels"].(fakes.Object)[partOfLabel] = "sample"
	return fakes.Object{
		"metadata": metadata, "spec": fakes.Object{"sourceRef": fakes.Object{"kind": "GitRepository", "name": "internal-source"}},
		"status": fakes.Object{"observedGeneration": 2, "conditions": conditions(ready), "history": history},
	}
}

func sourceThatIs(ready string) fakes.Object {
	return list(fakes.Object{"metadata": fakes.Object{"name": "internal-source"}, "status": fakes.Object{"conditions": conditions(ready)}})
}

// delivered is what a report says of these Flux lists beside the CronJobs, and the refusals it remembers.
func delivered(t *testing.T, lists map[string]any, refused map[string]string) (*telemetry.WorkloadInventory, map[string]string) {
	t.Helper()
	sources := Sources{Cluster: cluster(t, lists)}
	found, _, after := sources.inventory(t.Context(), memory{refused: refused}, func() time.Time { return at(today).AsTime() })
	return found, after.refused
}

func oneDelivery(t *testing.T, item, source any, refused map[string]string) (*telemetry.WorkloadObservation, map[string]string) {
	t.Helper()
	found, still := delivered(t, map[string]any{kustomizationsKey: list(item), gitKey: source}, refused)
	if found.GetState() != observed || len(found.GetJobs()) != 1 {
		t.Fatalf("inventory %v", found)
	}
	return found.GetJobs()[0], still
}

func TestAWriteLockWaitsWithoutHidingSourceFailures(t *testing.T) {
	for _, readyState := range []string{"False", "Unknown"} {
		item := kustomizationOf(delivery, readyState, unhealthy, applied)
		cs := conditions(readyState)
		cs[1].(fakes.Object)["message"] = "denied request: UNIT_RELEASE_LOCKED"
		item = fakes.With(item, "status.conditions", cs)
		previouslyRefused := map[string]string{delivery: firstSeen}
		row, remembered := oneDelivery(t, item, sourceThatIs("True"), previouslyRefused)
		if row.GetState() != starting || len(remembered) != 0 || strings.Contains(row.String(), "UNIT_RELEASE_LOCKED") {
			t.Fatalf("lock reported as failure or message disclosed: %v", row)
		}
		row, _ = oneDelivery(t, item, sourceThatIs("False"), previouslyRefused)
		if row.GetState() != degraded {
			t.Fatalf("source failure masked: %v", row)
		}
		cs[1].(fakes.Object)["message"] = "UNIT_RELEASE_LOCKED_OTHER"
		row, _ = oneDelivery(t, fakes.With(item, "status.conditions", cs), sourceThatIs("True"), previouslyRefused)
		if row.GetState() != degraded {
			t.Fatal("partial code hid a failure")
		}
	}
}

func TestAnAppliedVersionIsARunThatSucceeded(t *testing.T) {
	row, still := oneDelivery(t, kustomizationOf(delivery, "True", applied), sourceThatIs("True"), nil)
	app, no, none := "sample", false, int32(0)
	same(t, "delivery", row, &telemetry.WorkloadObservation{
		WorkloadKey: delivery, App: &app, State: ready, Suspended: &no, ActiveCount: &none,
		LastScheduleTime: at(appliedAt), LastSuccessTime: at(appliedAt),
	})
	if raw, err := json.Marshal(row); err != nil || strings.Contains(string(raw), "internal") || len(still) != 0 {
		t.Errorf("%s, %v, remembers %v", raw, err, still)
	}
}

func TestAReleaseOnItsWayIsNoFailure(t *testing.T) {
	fresh := kustomizationOf(delivery, "True")
	delete(fresh, "status")
	for name, item := range map[string]fakes.Object{
		"being applied": kustomizationOf(delivery, "Unknown", applied),
		"not seen yet":  fakes.With(kustomizationOf(delivery, "True", applied), "metadata.generation", 3),
		"new":           fresh,
	} {
		row, still := oneDelivery(t, item, sourceThatIs("True"), map[string]string{delivery: firstSeen})
		if row.GetState() != starting || len(still) != 0 {
			t.Errorf("%s: %s, remembers %v", name, row.GetState(), still)
		}
	}
}

func TestARefusalCountsOnceTheReportBeforeSawItToo(t *testing.T) {
	for name, c := range map[string]struct{ item, source any }{
		"refused":        {kustomizationOf(delivery, "False", applied), sourceThatIs("True")},
		"no history yet": {kustomizationOf(delivery, "False"), list()},
		// The Kustomization stays ready on the version from before.
		"source": {kustomizationOf(delivery, "True", applied), sourceThatIs("False")},
		// A new try is under way for as long as its timeout: the last one that ended says how it stands.
		"tried again": {kustomizationOf(delivery, "Unknown", unhealthy, applied), sourceThatIs("True")},
	} {
		for _, step := range []struct {
			before      map[string]string
			state, kept string
		}{{nil, starting, today}, {map[string]string{delivery: firstSeen}, degraded, firstSeen}} {
			row, still := oneDelivery(t, c.item, c.source, step.before)
			if row.GetState() != step.state || !maps.Equal(still, map[string]string{delivery: step.kept}) {
				t.Errorf("%s after %v: %s, remembers %v", name, step.before, row.GetState(), still)
			}
			if name == "tried again" && (!proto.Equal(row.GetLastScheduleTime(), at(triedAt)) || !proto.Equal(row.GetLastSuccessTime(), at(appliedAt))) {
				t.Errorf("%s: %v", name, row)
			}
		}
	}
}

func TestASuspendedDeliveryIsStoppedAndOneWithoutAGenerationUnknown(t *testing.T) {
	refused := kustomizationOf(delivery, "False", applied)
	nameless := fakes.With(refused, "metadata.generation", nil)
	for want, item := range map[string]fakes.Object{stopped: fakes.With(refused, "spec.suspend", true), unknown: nameless} {
		row, still := oneDelivery(t, item, list(), map[string]string{delivery: firstSeen})
		if row.GetState() != want || row.GetSuspended() != (want == stopped) || len(still) != 0 {
			t.Errorf("%v, remembers %v; want %s", row, still, want)
		}
	}
}

func TestDeliveriesJoinTheCronJobsWithinTheBound(t *testing.T) {
	many := func(count int) fakes.Object {
		items := []any{}
		for i := range count {
			items = append(items, kustomizationOf(fmt.Sprintf("sample-%02d", i), "True", applied))
		}
		return list(items...)
	}
	of := func(keys ...string) fakes.Object {
		items := []any{}
		for _, key := range keys {
			items = append(items, kustomizationOf(key, "True", applied))
		}
		return list(items...)
	}
	for name, c := range map[string]struct {
		kustomizations any
		state          string
		jobs           int
	}{
		"beside them":       {of("z-delivery", "a-delivery"), observed, 3},
		"as many as fit":    {many(maxJobs - 1), observed, maxJobs},
		"one more":          {many(maxJobs), truncated, maxJobs},
		"a schedule's name": {of(nightly), truncated, 1},
		"not an alias":      {of("Not An Alias"), truncated, 1},
		"one name twice":    {of(delivery, delivery), truncated, 2},
	} {
		found, _ := delivered(t, map[string]any{kustomizationsKey: c.kustomizations, cronJobsKey: list(cronJob(fakes.Object{}))}, nil)
		keys := []string{}
		for _, row := range found.GetJobs() {
			keys = append(keys, row.GetWorkloadKey())
		}
		if found.GetState() != c.state || len(keys) != c.jobs || !slices.IsSorted(keys) || !slices.Contains(keys, nightly) {
			t.Errorf("%s: %s with %v", name, found.GetState(), keys)
		}
	}
}

func TestAnUnreadFluxListLeavesTheCronJobsAndTheMemory(t *testing.T) {
	good := list(kustomizationOf(delivery, "False", applied))
	before := map[string]string{delivery: firstSeen}
	for name, c := range map[string]struct {
		key    string
		answer any
	}{
		"not allowed":         {kustomizationsKey, 403},
		"more on a page":      {kustomizationsKey, fakes.With(good, "metadata.continue", "next")},
		"no list":             {kustomizationsKey, fakes.Object{}},
		"sources not allowed": {gitKey, 403},
		"images cut":          {ociKey, "{"},
		"broken history":      {kustomizationsKey, list(fakes.With(kustomizationOf(delivery, "True"), "status.history", 3))},
	} {
		lists := map[string]any{kustomizationsKey: good, cronJobsKey: list(cronJob(fakes.Object{}))}
		lists[c.key] = c.answer
		found, still := delivered(t, lists, before)
		if found.GetState() != truncated || len(found.GetJobs()) != 1 || found.GetJobs()[0].GetWorkloadKey() != nightly || still != nil {
			t.Errorf("%s: %v, remembers %v", name, found, still)
		}
	}
	found, still := delivered(t, map[string]any{kustomizationsKey: good, deploymentsKey: 403}, before)
	if found.GetState() != unavailable || len(found.GetJobs()) != 0 || still != nil {
		t.Errorf("without the services: %v, remembers %v", found, still)
	}
}

func TestReadsNothingOfFluxButThreeLists(t *testing.T) {
	services := fakes.Serve(t, map[string]any{kustomizationsKey: list(), gitKey: list()})
	client, err := kube.Open("personal-cloud")
	if err != nil {
		t.Fatal(err)
	}
	// The third list is a 404, as in a cluster without Flux.
	if read := readDeliveries(t.Context(), client); read == nil || len(read.kustomizations) != 0 {
		t.Errorf("read %v", read)
	}
	want := []string{}
	for _, key := range []string{kustomizationsKey, gitKey, ociKey} {
		want = append(want, strings.Replace(key, " ", " GET ", 1))
	}
	asked := services.Asked()
	slices.Sort(asked)
	slices.Sort(want)
	if !slices.Equal(asked, want) {
		t.Errorf("asked %v", asked)
	}
}
