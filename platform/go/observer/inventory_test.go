package observer

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/ziyixi/todofy/platform/go/fakes"
	"github.com/ziyixi/todofy/platform/go/kube"
	telemetry "github.com/ziyixi/todofy/proto/fleet/telemetry/v1"
)

const (
	service = "new-service"
	nightly = "nightly-job"

	deploymentsKey = "kubernetes /apis/apps/v1/deployments"
	cronJobsKey    = "kubernetes /apis/batch/v1/cronjobs"
	metricsKey     = "kubernetes /apis/metrics.k8s.io/v1beta1/pods"
	labelled       = "labelSelector=fleet.ziyixi.science%2Fworkload&limit=64"
	currentKey     = "kubernetes /api/v1/pods?fieldSelector=status.phase%21%3DSucceeded%2Cstatus.phase%21%3DFailed&" + labelled
	failedKey      = "kubernetes /api/v1/pods?fieldSelector=status.phase%3DFailed&" + labelled
	succeededKey   = "kubernetes /api/v1/pods?fieldSelector=status.phase%3DSucceeded&" + labelled
)

func list(items ...any) fakes.Object {
	return fakes.Object{"metadata": fakes.Object{}, "items": append([]any{}, items...)}
}

// meta names an object as nobody outside the cluster may read it, and its alias.
func meta(kind, namespace, key string) fakes.Object {
	return fakes.Object{
		"name": "internal-" + kind + "-" + key, "namespace": namespace, "generation": 2, "labels": fakes.Object{kube.WorkloadLabel: key},
	}
}

func deploymentIn(namespace, key string) fakes.Object {
	return fakes.Object{
		"metadata": meta("deployment", namespace, key),
		"spec": fakes.Object{"replicas": 1, "template": fakes.Object{"spec": fakes.Object{
			"containers": []any{fakes.Object{"name": "main", "readinessProbe": fakes.Object{"httpGet": fakes.Object{"path": "/ready"}}}},
		}}},
		"status": fakes.Object{"observedGeneration": 2, "readyReplicas": 1, "conditions": []any{}},
	}
}

func podIn(namespace, key, phase string) fakes.Object {
	return fakes.Object{
		"metadata": meta("pod", namespace, key),
		"status": fakes.Object{
			"phase": phase, "conditions": []any{fakes.Object{"type": "Ready", "status": "True"}},
			"containerStatuses": []any{fakes.Object{"ready": true, "restartCount": 3, "state": fakes.Object{}}},
		},
	}
}

func deployment() fakes.Object { return deploymentIn("private-space", service) }
func pod() fakes.Object        { return podIn("private-space", service, "Running") }

func cronJob(status fakes.Object) fakes.Object {
	return fakes.Object{
		"metadata": meta("cronjob", "private-space", nightly), "spec": fakes.Object{"suspend": false}, "status": status,
	}
}

// ended is a Pod of the CronJob that is over; terminated is what its container left.
func ended(phase, started string, terminated fakes.Object) fakes.Object {
	return fakes.With(fakes.With(podIn("private-space", nightly, phase), "status.startTime", started),
		"status.containerStatuses", []any{fakes.Object{"restartCount": 0, "state": fakes.Object{"terminated": terminated}}})
}

// cluster is one with these lists; the ones left out are empty.
func cluster(t *testing.T, lists map[string]any) *kube.Client {
	t.Helper()
	answers := map[string]any{
		deploymentsKey: list(), currentKey: list(), cronJobsKey: list(), failedKey: list(), succeededKey: list(), metricsKey: list(),
	}
	maps.Copy(answers, lists)
	fakes.Serve(t, answers)
	client, err := kube.Open("personal-cloud")
	if err != nil {
		t.Fatal(err)
	}
	return client
}

func inventoryOf(t *testing.T, lists map[string]any, remembered map[string]string) (*telemetry.WorkloadInventory, map[string]string) {
	t.Helper()
	found, _, recovered := readWorkloads(context.Background(), cluster(t, lists)).inventory(remembered)
	return found, recovered
}

func TestReportsAliasesAndNothingElseOfTheCluster(t *testing.T) {
	const app = "metadata.labels.app"
	labels := func(object fakes.Object, app string) fakes.Object {
		object["metadata"].(fakes.Object)["labels"].(fakes.Object)[partOfLabel] = app
		return object
	}
	found, _ := inventoryOf(t, map[string]any{
		deploymentsKey: list(labels(deploymentIn("private-space", "z-service"), "notes"), labels(deploymentIn("other-space", "a-service"), "Not An App")),
		currentKey:     list(podIn("private-space", "z-service", "Running"), podIn("other-space", "a-service", "Running")),
		cronJobsKey:    list(cronJob(fakes.Object{})),
	}, nil)
	raw, err := json.Marshal(found)
	if err != nil || strings.Contains(string(raw), "internal-") || strings.Contains(string(raw), "-space") || strings.Contains(string(raw), "/ready") {
		t.Errorf("%s: %s, %v", app, raw, err)
	}
	rows := found.GetWorkloads()
	if found.GetState() != observed || len(rows) != 2 || len(found.GetJobs()) != 1 || rows[0].App != nil || rows[1].GetApp() != "notes" {
		t.Fatalf("inventory %v", found)
	}
	one, three := int32(1), int32(3)
	same(t, "a service", rows[0], &telemetry.WorkloadObservation{
		WorkloadKey: "a-service", State: ready, DesiredCount: &one, ReadyCount: &one, RestartCount: &three, ReadinessProbe: true,
	})
}

func TestADeploymentsStateIsItsRolloutAndItsPods(t *testing.T) {
	pending, dying := podIn("private-space", service, "Pending"), fakes.With(pod(), "metadata.deletionTimestamp", "2026-11-08T00:00:00Z")
	dying = fakes.With(dying, "metadata.name", "old")
	unready := fakes.With(pod(), "status.conditions", []any{fakes.Object{"type": "Ready", "status": "False"}})
	failed := func(kind, status string) fakes.Object {
		return fakes.With(deployment(), "status.conditions", []any{fakes.Object{"type": kind, "status": status}})
	}
	for name, c := range map[string]struct {
		deployment fakes.Object
		pods       []any
		want       string
	}{
		"ready":               {deployment(), []any{pod()}, ready},
		"no Pod yet":          {fakes.With(deployment(), "status.readyReplicas", 0), nil, starting},
		"waiting for a place": {deployment(), []any{pending}, starting},
		"not ready":           {deployment(), []any{unready}, degraded},
		"scaled to nothing":   {fakes.With(deployment(), "spec.replicas", 0), nil, stopped},
		"not seen yet":        {fakes.With(deployment(), "status.observedGeneration", 1), []any{pod()}, starting},
		"no progress":         {failed("Progressing", "False"), []any{pending}, degraded},
		"no replica":          {failed("ReplicaFailure", "True"), nil, degraded},
		"no generation":       {fakes.With(deployment(), "status.observedGeneration", fakes.Gone), []any{pod()}, unknown},
		"an impossible count": {fakes.With(deployment(), "status.readyReplicas", -1), []any{pod()}, unknown},
		"another phase":       {deployment(), []any{podIn("private-space", service, "Unknown")}, unknown},
		"an old Pod is going": {deployment(), []any{dying, pending}, starting},
	} {
		found, _ := inventoryOf(t, map[string]any{deploymentsKey: list(c.deployment), currentKey: list(c.pods...)}, nil)
		if len(found.GetWorkloads()) != 1 || found.GetWorkloads()[0].GetState() != c.want {
			t.Errorf("%s: %v, want %s", name, found, c.want)
		}
	}
	unprobed := fakes.With(deployment(), "spec.template.spec.containers", []any{fakes.Object{"name": "main"}})
	if found, _ := inventoryOf(t, map[string]any{deploymentsKey: list(unprobed)}, nil); found.GetWorkloads()[0].GetReadinessProbe() {
		t.Error("a container without a probe is probed")
	}
}

func TestSaysThatAnImageCannotBePulled(t *testing.T) {
	waiting := func(key, statuses, why string) fakes.Object {
		object := fakes.With(podIn("private-space", key, "Pending"), "status.containerStatuses", []any{})
		return fakes.With(object, "status."+statuses, []any{fakes.Object{"state": fakes.Object{"waiting": fakes.Object{"reason": why}}}})
	}
	for why, want := range map[string]bool{"ImagePullBackOff": true, "ErrImagePull": true, "ContainerCreating": false} {
		found, _ := inventoryOf(t, map[string]any{
			deploymentsKey: list(deployment()), cronJobsKey: list(cronJob(fakes.Object{"active": []any{fakes.Object{}}})),
			currentKey: list(waiting(service, "containerStatuses", why), waiting(nightly, "initContainerStatuses", why)),
		}, nil)
		row, job := found.GetWorkloads()[0], found.GetJobs()[0]
		if row.GetState() != starting || job.GetState() != starting || row.GetImagePullFailed() != want || job.GetImagePullFailed() != want {
			t.Errorf("%s: %v", why, found)
		}
	}
}

func TestAnAliasBelongsToOneObject(t *testing.T) {
	elsewhere := podIn("another-space", service, "Running")
	schedule := cronJob(fakes.Object{})
	for name, lists := range map[string]map[string]any{
		"two namespaces":              {deploymentsKey: list(deployment(), deploymentIn("another-space", service))},
		"twice in one":                {deploymentsKey: list(deployment(), deployment())},
		"a Pod elsewhere":             {deploymentsKey: list(deployment()), currentKey: list(elsewhere)},
		"Pods in two":                 {currentKey: list(pod(), elsewhere)},
		"a Deployment and a schedule": {deploymentsKey: list(deploymentIn("private-space", nightly)), cronJobsKey: list(schedule)},
		"no alias":                    {deploymentsKey: list(deploymentIn("private-space", "Bad/Key"))},
	} {
		found, pods, _ := readWorkloads(context.Background(), cluster(t, lists)).inventory(nil)
		same(t, name, found, incomplete(unavailable))
		if pods != nil {
			t.Errorf("%s: counts the use of %v", name, pods)
		}
	}
}

func TestTheInventoryIsBounded(t *testing.T) {
	many := func(count int, one func(key string) fakes.Object) fakes.Object {
		items := []any{}
		for i := range count {
			items = append(items, one(fmt.Sprintf("app-%02d", i)))
		}
		return list(items...)
	}
	services := func(key string) fakes.Object { return deploymentIn("private-space", key) }
	schedules := func(key string) fakes.Object {
		return fakes.With(cronJob(fakes.Object{}), "metadata", meta("cronjob", "private-space", "job-"+key))
	}
	more := fakes.With(list(deployment()), "metadata.continue", "next")
	for name, c := range map[string]struct {
		lists          map[string]any
		state          string
		services, jobs int
	}{
		"as many as fit":           {map[string]any{deploymentsKey: many(16, services), cronJobsKey: many(32, schedules)}, observed, 16, 32},
		"a service more":           {map[string]any{deploymentsKey: many(17, services)}, truncated, 16, 0},
		"a schedule more":          {map[string]any{cronJobsKey: many(33, schedules)}, truncated, 0, 32},
		"more services on a page":  {map[string]any{deploymentsKey: more}, truncated, 0, 0},
		"more Pods than may be":    {map[string]any{currentKey: many(65, func(key string) fakes.Object { return podIn("private-space", key, "Running") })}, truncated, 0, 0},
		"schedules not readable":   {map[string]any{deploymentsKey: list(deployment()), cronJobsKey: 403}, truncated, 1, 0},
		"Deployments not readable": {map[string]any{deploymentsKey: 403}, unavailable, 0, 0},
		"Pods not readable":        {map[string]any{deploymentsKey: list(deployment()), currentKey: 500}, unavailable, 0, 0},
	} {
		found, _ := inventoryOf(t, c.lists, nil)
		if found.GetState() != c.state || len(found.GetWorkloads()) != c.services || len(found.GetJobs()) != c.jobs {
			t.Errorf("%s: %s with %d services and %d jobs", name, found.GetState(), len(found.GetWorkloads()), len(found.GetJobs()))
		}
	}
}

func TestAScheduleIsJudgedByItsLastRun(t *testing.T) {
	const earlier, later, done = "2026-12-10T03:00:00Z", "2026-12-11T03:00:00Z", "2026-12-10T03:04:10Z"
	paused := fakes.With(cronJob(fakes.Object{"lastSuccessfulTime": earlier}), "spec.suspend", true)
	for name, c := range map[string]struct {
		schedule fakes.Object
		want     string
	}{
		"never ran":              {cronJob(fakes.Object{}), ready},
		"succeeded":              {cronJob(fakes.Object{"lastScheduleTime": earlier, "lastSuccessfulTime": done}), ready},
		"failed":                 {cronJob(fakes.Object{"lastScheduleTime": later, "lastSuccessfulTime": done}), degraded},
		"never succeeded":        {cronJob(fakes.Object{"lastScheduleTime": later}), degraded},
		"running":                {cronJob(fakes.Object{"lastScheduleTime": later, "active": []any{fakes.Object{}}}), starting},
		"paused":                 {paused, stopped},
		"paused after a failure": {fakes.With(paused, "status.lastScheduleTime", later), degraded},
		"no time":                {cronJob(fakes.Object{"lastScheduleTime": "yesterday"}), unknown},
	} {
		found, _ := inventoryOf(t, map[string]any{cronJobsKey: list(c.schedule), failedKey: 500, succeededKey: 500}, nil)
		if row := found.GetJobs()[0]; found.GetState() != observed || row.GetState() != c.want || row.LastFailure != nil {
			t.Errorf("%s: %v, want %s", name, found, c.want)
		}
	}
}

// A look that had nothing to do succeeds too, so the job's own record says how the job goes: the newest one that a look
// left, whether the look succeeded or not.
func TestAJobsRecordIsWhatItsNewestLookLeft(t *testing.T) {
	const started = "2026-12-11T03:00:00Z"
	left := func(phase, finished, message string) fakes.Object {
		return ended(phase, started, fakes.Object{"exitCode": 0, "finishedAt": finished, "message": message})
	}
	told := func(late string) string { return `{"name":"jobs/` + nightly + `","late":` + late + `}` }
	schedule := cronJob(fakes.Object{"lastScheduleTime": started, "lastSuccessfulTime": started})
	for name, c := range map[string]struct {
		failed, succeeded any
		want              string
	}{
		"nothing left":       {list(), list(left("Succeeded", "2026-12-11T03:01:00Z", "")), ""},
		"a killed look":      {list(left("Failed", "2026-12-11T04:01:00Z", "")), list(left("Succeeded", "2026-12-11T03:01:00Z", told("false"))), "false"},
		"a failed one":       {list(left("Failed", "2026-12-11T04:01:00Z", told("true"))), list(left("Succeeded", "2026-12-11T03:01:00Z", told("false"))), "true"},
		"an older failure":   {list(left("Failed", "2026-12-11T02:01:00Z", told("true"))), list(left("Succeeded", "2026-12-11T03:01:00Z", told("false"))), "false"},
		"another program":    {list(), list(left("Succeeded", "2026-12-11T03:01:00Z", `{"code":"OBSERVER_ACCEPTED"}`)), ""},
		"another job's name": {list(), list(left("Succeeded", "2026-12-11T03:01:00Z", `{"name":"jobs/other"}`)), ""},
	} {
		found, _ := inventoryOf(t, map[string]any{cronJobsKey: list(schedule), failedKey: c.failed, succeededKey: c.succeeded}, nil)
		job, got := found.GetJobs()[0].GetJob(), ""
		if job != nil {
			got = strconv.FormatBool(job.GetLate())
		}
		if got != c.want {
			t.Errorf("%s: record %v, want late %q", name, job, c.want)
		}
	}
}

// A daily job that looks again every hour fails each time until it can go on: it has not recovered while it looks.
func TestTheLastRunThatEndedCountsWhileTheNextOneGoes(t *testing.T) {
	const before, last, now = "2026-12-24T17:00:00Z", "2026-12-24T18:00:03Z", "2026-12-24T19:00:00Z"
	running := cronJob(fakes.Object{"lastScheduleTime": now, "lastSuccessfulTime": before, "active": []any{fakes.Object{}}})
	failed := func(started string) any { return ended("Failed", started, fakes.Object{"exitCode": 3}) }
	byHand := ended("Succeeded", "2026-12-24T18:20:00Z", fakes.Object{"exitCode": 0, "finishedAt": "2026-12-24T18:21:00Z"})
	for name, c := range map[string]struct {
		failed, succeeded fakes.Object
		want              string
		code              int32
	}{
		"the one before failed":         {list(failed(last)), list(), degraded, 3},
		"it failed before a success":    {list(failed("2026-12-24T16:00:03Z")), list(), starting, 0},
		"one by hand succeeded since":   {list(failed(last)), list(byHand), starting, 0},
		"only its own first try failed": {list(failed("2026-12-24T19:00:02Z")), list(), starting, 0},
	} {
		found, _ := inventoryOf(t, map[string]any{cronJobsKey: list(running), failedKey: c.failed, succeededKey: c.succeeded}, nil)
		if row := found.GetJobs()[0]; row.GetState() != c.want || row.GetLastExitCode() != c.code || row.GetActiveCount() != 1 {
			t.Errorf("%s: %v, want %s", name, row, c.want)
		}
	}
}

func TestAFailedScheduleSaysWhyItsNewestRunEnded(t *testing.T) {
	const run, before = "2026-12-13T12:50:02Z", "2026-12-12T12:00:00Z"
	schedule := cronJob(fakes.Object{"lastScheduleTime": "2026-12-13T12:50:00Z", "lastSuccessfulTime": "2026-12-12T12:58:00Z"})
	memory := fakes.Object{"exitCode": 137, "reason": "OOMKilled"}
	because := func(why, started string, terminated fakes.Object) fakes.Object {
		return fakes.With(ended("Failed", started, terminated), "status.reason", why)
	}
	elsewhere := fakes.With(because("Evicted", "2026-12-14T00:00:00Z", nil), "metadata.namespace", "other-space")
	for name, c := range map[string]struct {
		pods []any
		why  string
		code int32
	}{
		"its memory":         {[]any{ended("Failed", run, memory)}, "oom_killed", 137},
		"its deadline":       {[]any{because("DeadlineExceeded", run, nil)}, "deadline_exceeded", 0},
		"evicted":            {[]any{because("Evicted", run, fakes.Object{"exitCode": 1, "reason": "Error"})}, "evicted", 1},
		"another exit":       {[]any{ended("Failed", run, fakes.Object{"exitCode": 3})}, "error", 3},
		"an impossible code": {[]any{ended("Failed", run, fakes.Object{"exitCode": 999})}, "error", 0},
		"the newest counts": {[]any{
			ended("Failed", run, fakes.Object{"exitCode": 2}), ended("Failed", "2026-12-13T13:10:00Z", memory),
			because("DeadlineExceeded", before, nil), elsewhere,
		}, "oom_killed", 137},
		"before the success": {[]any{ended("Failed", before, memory)}, "", 0},
		"no time":            {[]any{ended("Failed", "yesterday", memory)}, "", 0},
	} {
		found, _ := inventoryOf(t, map[string]any{cronJobsKey: list(schedule), failedKey: list(c.pods...)}, nil)
		if row := found.GetJobs()[0]; row.GetState() != degraded || row.GetLastFailure() != c.why || row.GetLastExitCode() != c.code {
			t.Errorf("%s: %v", name, row)
		}
	}
}

func TestARunByHandRecoversAScheduleUntilItsNextTurn(t *testing.T) {
	const scheduled, recovered, next = "2026-12-18T19:29:00Z", "2026-12-20T00:45:00Z", "2027-01-03T19:29:00Z"
	const earlier = "2026-12-03T19:30:00Z"
	failed := func(started string) any { return ended("Failed", started, fakes.Object{"exitCode": 1}) }
	byHand := ended("Succeeded", "2026-12-20T00:40:00Z", fakes.Object{"exitCode": 0, "finishedAt": recovered})
	remembered := map[string]string{nightly: recovered}
	schedule := cronJob(fakes.Object{"lastScheduleTime": scheduled, "lastSuccessfulTime": earlier})
	for name, c := range map[string]struct {
		schedule          fakes.Object
		failed, succeeded fakes.Object
		remembered        map[string]string
		state             string
		keeps             bool
	}{
		"succeeded by hand":        {schedule, list(failed("2026-12-18T19:29:05Z")), list(byHand), nil, ready, true},
		"its Pod is gone":          {schedule, list(), list(), remembered, ready, true},
		"failed again since":       {schedule, list(failed("2026-12-20T01:00:00Z")), list(byHand), nil, degraded, false},
		"the next turn failed":     {fakes.With(schedule, "status.lastScheduleTime", next), list(), list(), remembered, degraded, false},
		"the next turn succeeded":  {cronJob(fakes.Object{"lastScheduleTime": next, "lastSuccessfulTime": "2027-01-03T19:35:00Z"}), list(), list(), remembered, ready, false},
		"it did not succeed":       {schedule, list(), list(fakes.With(byHand, "status.containerStatuses", []any{fakes.Object{"state": fakes.Object{"terminated": fakes.Object{"exitCode": 1, "finishedAt": recovered}}}})), nil, degraded, false},
		"what is kept is no time":  {schedule, list(), list(), map[string]string{nightly: "9999"}, degraded, false},
		"nothing says it did work": {schedule, list(), list(), nil, degraded, false},
	} {
		found, kept := inventoryOf(t, map[string]any{cronJobsKey: list(c.schedule), failedKey: c.failed, succeededKey: c.succeeded}, c.remembered)
		row := found.GetJobs()[0]
		if row.GetState() != c.state || (kept[nightly] == recovered) != c.keeps || len(kept) > 1 {
			t.Errorf("%s: %v, remembers %v", name, row, kept)
		}
		if c.keeps && row.GetLastSuccessTime().AsTime().Format("2006-01-02T15:04:05Z") != recovered {
			t.Errorf("%s: last success %v", name, row.GetLastSuccessTime())
		}
	}
}

func usage(key string, containers ...[2]string) fakes.Object {
	used := []any{}
	for _, container := range containers {
		used = append(used, fakes.Object{"name": "main", "usage": fakes.Object{"cpu": container[0], "memory": container[1]}})
	}
	return fakes.Object{"metadata": fakes.Object{"name": "internal-pod-" + key, "namespace": "private-space"}, "containers": used}
}

func TestSumsTheUseOfAWorkloadsPods(t *testing.T) {
	second := fakes.With(podIn("private-space", service, "Running"), "metadata.name", "second")
	secondUse := fakes.With(usage(service, [2]string{"1m", "1Mi"}), "metadata.name", "second")
	stray := usage("unselected", [2]string{"1", "1Gi"})
	measured := func(t *testing.T, metrics any, pods ...any) []*telemetry.WorkloadUsage {
		t.Helper()
		client := cluster(t, map[string]any{currentKey: list(pods...), metricsKey: metrics})
		_, current, _ := readWorkloads(context.Background(), client).inventory(nil)
		return measure(context.Background(), client, current)
	}
	rows := measured(t, list(usage(service, [2]string{"1000000n", "100Mi"}, [2]string{"500000n", "28Mi"}), secondUse, stray), pod(), second)
	if len(rows) != 1 {
		t.Fatalf("rows %v", rows)
	}
	same(t, "the sum", rows[0], &telemetry.WorkloadUsage{WorkloadKey: service, CpuCores: 0.0025, MemoryBytes: 135_266_304})
	for name, metrics := range map[string]any{
		"no number":        list(usage(service, [2]string{"1m", "lots"})),
		"a Pod twice":      list(usage(service, [2]string{"1m", "1Mi"}), usage(service, [2]string{"1m", "1Mi"})),
		"more on a page":   fakes.With(list(usage(service, [2]string{"1m", "1Mi"})), "metadata.continue", "next"),
		"no metrics there": 404,
	} {
		if rows := measured(t, metrics, pod()); rows != nil {
			t.Errorf("%s: %v", name, rows)
		}
	}
	var pods, uses []any
	for i := range 20 {
		key := fmt.Sprintf("app-%02d", i)
		pods, uses = append(pods, podIn("private-space", key, "Running")), append(uses, usage(key, [2]string{"1m", fmt.Sprint(i+1, "Mi")}))
	}
	keys := []string{}
	for _, row := range measured(t, list(uses...), pods...) {
		keys = append(keys, row.GetWorkloadKey())
	}
	if len(keys) != maxUsage || !slices.IsSorted(keys) || keys[0] != "app-04" {
		t.Errorf("the largest are %v", keys)
	}
}
