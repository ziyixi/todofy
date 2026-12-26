package observer

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/ziyixi/todofy/platform/go/fakes"
	"github.com/ziyixi/todofy/platform/go/systemd"
	telemetry "github.com/ziyixi/todofy/proto/fleet/telemetry/v1"
	"google.golang.org/protobuf/types/known/timestamppb"
)

const (
	receiptKey    = "fleet " + receiptRoute
	runtimeKey    = "runtime /api/v1/nodeStatus"
	engineKey     = "newsletter /internal/monitoring/status"
	dailyKey      = "newsletter /internal/monitoring/daily-run"
	engineCluster = "kubernetes /apis/apps/v1/namespaces/personal-cloud/deployments/newsletter"
	engineNodes   = "kubernetes /api/v1/nodes"
	enginePods    = "kubernetes /api/v1/namespaces/personal-cloud/pods"
)

var (
	secret = strings.Repeat("a5", 32)
	sha    = strings.Repeat("1", 40)
)

func engine() fakes.Object {
	return fakes.Object{
		"version": 2, "worker_healthy": true, "drain_state": "active", "queued_count": 4, "inflight_count": 0, "unknown_count": 2,
		"build_source_sha": nil, "release_request_id": nil, "unknown_revision": 7,
		"unknown_by_kind": fakes.Object{
			"delivery": 1, "interrupted_activities": 0, "packets": 0, "page_writes": 1, "workflow_attempts": 0,
		},
		"latest_delivery": fakes.Object{"state": "provider_accepted", "time": "2026-10-03T00:00:00.123456Z"},
	}
}

func daemon(at time.Time) fakes.Object {
	when := at.UTC().Format(time.RFC3339)
	release := fakes.Object{"state": "unknown", "desired": nil, "actual": nil, "observed_at": when}
	return fakes.Object{
		"name": "nodeStatus", "node_key": "vps", "state": "unknown", "observed_at": when,
		"workloads": []any{fakes.Object{
			"name": "workloads/" + service, "workload_key": service, "process_state": "running", "admission_state": "unsupported",
			"health_state": "healthy", "observed_at": when, "release": release,
		}},
	}
}

// station is a server with an observer on it, and the Fleet it reports to.
type station struct {
	*fakes.Services
	directory string
	reports   [][]byte
	// refuse is the status Fleet answers with, 0 to take the report.
	refuse int
}

func install(t *testing.T) *station {
	t.Helper()
	made := &station{directory: filepath.Join(t.TempDir(), "observer")}
	node := fakes.Object{"status": fakes.Object{
		"conditions": []any{fakes.Object{"type": "Ready", "status": "True"}}, "nodeInfo": fakes.Object{"kubeletVersion": "v1.36.0+k3s1"},
	}}
	made.Services = fakes.Serve(t, map[string]any{
		receiptKey: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { made.receive(t, w, r) }),
		engineKey:  engine(), dailyKey: fakes.Object{"version": 1, "run": fakes.Object{"issue_date": "2026-01-02", "state": "ready", "reason": "", "failed_steps": 0}},
		runtimeKey: daemon(time.Now()), engineCluster: deployment(), engineNodes: list(node), enginePods: list(pod()),
		deploymentsKey: list(deployment()), currentKey: list(pod()), cronJobsKey: list(), failedKey: list(), succeededKey: list(),
		metricsKey: list(usage(service, [2]string{"1m", "1Mi"})),
	})
	t.Setenv("FLEET_REPORT_URL", os.Getenv("FLEET_REPORT_URL")+receiptRoute)
	t.Setenv("FLEET_REPORT_HMAC_KEY", secret)
	t.Setenv("FLEET_STATE_DIR", made.directory)
	t.Setenv("FLEET_EXPECTED_DAEMONS", `["k3s","ssh"]`)
	t.Setenv("NEWSLETTER_MONITOR_TOKEN", "synthetic")
	host0, pinned0 := ThisHost, PinnedK3s
	t.Cleanup(func() { ThisHost, PinnedK3s = host0, pinned0 })
	ThisHost, PinnedK3s = host(t, nil), "v1.36.1+k3s1"
	fakes.BuiltFrom(t, sha)
	made.keep(t, stateFile, `{"sequence":0}`)
	return made
}

func (s *station) receive(t *testing.T, w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(r.Body)
	key, _ := hex.DecodeString(secret)
	mac := hmac.New(sha256.New, key)
	_, _ = mac.Write(raw)
	if r.Method != http.MethodPost || r.Header.Get("X-Fleet-Key-Id") != "primary" ||
		r.Header.Get("X-Fleet-Signature") != hex.EncodeToString(mac.Sum(nil)) {
		t.Errorf("%s with %v", r.Method, r.Header)
	}
	s.reports = append(s.reports, raw)
	if s.refuse != 0 {
		w.WriteHeader(s.refuse)
		return
	}
	var report struct {
		Sequence int `json:"sequence"`
	}
	_ = json.Unmarshal(raw, &report)
	_, _ = fmt.Fprintf(w, `{"version":"fleet-receipt-v1","accepted":%v,"sequence":%d}`, len(s.reports)%2 == 1, report.Sequence)
}

func (s *station) state(t *testing.T) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(s.directory, stateFile))
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func (s *station) keep(t *testing.T, name, text string) {
	t.Helper()
	if err := os.MkdirAll(s.directory, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(s.directory, name), []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
}

func run(t *testing.T) {
	t.Helper()
	if _, err := Run(context.Background()); err != nil {
		t.Fatal(err)
	}
}

func (s *station) last(t *testing.T) fakes.Object {
	t.Helper()
	var report fakes.Object
	if err := json.Unmarshal(s.reports[len(s.reports)-1], &report); err != nil {
		t.Fatal(err)
	}
	return report
}

func TestSendsOneReportOfEverything(t *testing.T) {
	station := install(t)
	run(t)
	report := station.last(t)
	for field, want := range map[string]any{
		"version": "fleet-report-v1", "host_key": "vps", "epoch": 1.0, "sequence": 1.0, "observer_source_sha": sha, "memory_used_percent": 43.8,
	} {
		if report[field] != want {
			t.Errorf("%s is %v", field, report[field])
		}
	}
	for path, want := range map[string]any{
		"cluster.state": ready, "cluster.restart_count": 3.0, "newsletter.state": "healthy", "newsletter.queued_count": 4.0,
		"newsletter.unknown_revision": 7.0, "newsletter.latest_delivery_time": "2026-10-03T00:00:00.123Z",
		"newsletter.daily_run.state": "ready", "runtime.node_key": "vps", "metrics.boot_id": bootID, "workload_inventory.state": observed,
		"daemons.k3s.state": unknown, "configured_daemons.ssh.state": unknown,
	} {
		var at any = report
		for step := range strings.SplitSeq(path, ".") {
			section, _ := at.(fakes.Object)
			at = section[step]
		}
		if at != want {
			t.Errorf("%s is %v", path, at)
		}
	}
	if part := report["host_components"].([]any)[0].(fakes.Object); part["component"] != "k3s" || part["state"] != "outdated" {
		t.Errorf("components %v", part)
	}
	if station.state(t) != `{"sequence":1}` {
		t.Errorf("state %s", station.state(t))
	}
}

func TestAnUnsentReportIsSentAgainAsItIs(t *testing.T) {
	station := install(t)
	station.refuse = http.StatusServiceUnavailable
	if _, err := Run(context.Background()); err == nil {
		t.Fatal("a refused report counts as sent")
	}
	if !strings.HasPrefix(station.state(t), `{"sequence":1,"pending":"`) {
		t.Errorf("state %s", station.state(t))
	}
	station.refuse = 0
	asked := len(station.Asked())
	run(t)
	if !bytes.Equal(station.reports[0], station.reports[1]) || len(station.Asked()) != asked+1 {
		t.Error("the second try is another report")
	}
	run(t)
	if number := station.last(t)["sequence"]; number != 2.0 || station.state(t) != `{"sequence":2}` {
		t.Errorf("then number %v, state %s", number, station.state(t))
	}
}

func TestANewDiskGoesOnAfterTheLostOne(t *testing.T) {
	station := install(t)
	// The lost disk's: one report every five minutes since it was new.
	installed := time.Now().Add(-1000 * time.Hour)
	last := float64(installed.Unix()/60 + 1000*60/5)
	if err := os.Remove(filepath.Join(station.directory, stateFile)); err != nil {
		t.Fatal(err)
	}
	run(t)
	first, _ := station.last(t)["sequence"].(float64)
	if first <= last {
		t.Errorf("number %v after the lost disk's %v", first, last)
	}
	run(t)
	if second := station.last(t)["sequence"]; second != first+1 {
		t.Errorf("then number %v", second)
	}
}

func TestAnOldReportIsDroppedAndItsNumberIsNotUsedAgain(t *testing.T) {
	station := install(t)
	stale := time.Now().Add(-maxPending - time.Second).UTC().Format(time.RFC3339)
	pending, _ := json.Marshal(fmt.Sprintf(`{"sequence":4,"observation_time":%q}`, stale))
	station.keep(t, stateFile, fmt.Sprintf(`{"sequence":4,"pending":%s}`, pending))
	run(t)
	if len(station.reports) != 1 || station.last(t)["sequence"] != 5.0 {
		t.Errorf("sent %s", station.reports)
	}
}

func TestAnAcceptedResponseCannotAcknowledgeTheReport(t *testing.T) {
	station := install(t)
	station.Set(receiptKey, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusAccepted)
		_, _ = w.Write([]byte(`{"version":"fleet-receipt-v1","accepted":true,"sequence":1}`))
	}))
	if _, err := Run(t.Context()); err == nil || !strings.Contains(station.state(t), "pending") {
		t.Errorf("expected a pending report after HTTP 202, got %v, state %s", err, station.state(t))
	}
}

func TestOnlyFleetsReceiptForThisReportCounts(t *testing.T) {
	station := install(t)
	for _, receipt := range []string{
		`{"version":"fleet-receipt-v1","accepted":true,"sequence":true}`, `{"version":"fleet-receipt-v1","accepted":true,"sequence":2}`,
		`{"version":"fleet-receipt-v2","accepted":true,"sequence":1}`, `{"version":"fleet-receipt-v1","accepted":1,"sequence":1}`,
		`{"version":"fleet-receipt-v1","accepted":true,"sequence":1,"more":1}`, `<html>`,
	} {
		station.Set(receiptKey, receipt)
		if _, err := Run(context.Background()); err == nil || !strings.Contains(station.state(t), "pending") {
			t.Errorf("%s: %v, state %s", receipt, err, station.state(t))
		}
	}
}

func TestStopsWithoutAUsableStateOrSettings(t *testing.T) {
	station := install(t)
	for _, kept := range []string{fmt.Sprintf(`{"sequence":%d}`, math.MaxInt32), `{"sequence":-1}`, `{}`, `{`} {
		station.keep(t, stateFile, kept)
		if _, err := Run(context.Background()); err == nil {
			t.Errorf("went on from %s", kept)
		}
	}
	unlock, err := lock(filepath.Join(station.directory, "observer.lock"))
	if err != nil {
		t.Fatal(err)
	}
	station.keep(t, stateFile, `{"sequence":1}`)
	if _, err := Run(context.Background()); err == nil {
		t.Error("two observers at once")
	}
	unlock()
	for _, change := range [][2]string{
		{"FLEET_REPORT_URL", ""}, {"FLEET_REPORT_URL", "http://fleet.example.com" + receiptRoute},
		{"FLEET_REPORT_URL", "https://user@fleet.example.com" + receiptRoute}, {"FLEET_REPORT_URL", "https://fleet.example.com/other"},
		{"FLEET_REPORT_HMAC_KEY", "short"}, {"FLEET_HOST_EPOCH", "x"}, {"FLEET_KUBE_NAMESPACE", "../other"},
		{"FLEET_EXPECTED_DAEMONS", `["k3s"]`}, {"FLEET_EXPECTED_DAEMONS", `["k3s","ssh","cron"]`},
	} {
		t.Run(change[0], func(t *testing.T) {
			t.Setenv(change[0], change[1])
			if _, err := Run(context.Background()); err == nil {
				t.Errorf("ran with %q", change[1])
			}
		})
	}
	if len(station.reports) != 0 {
		t.Errorf("sent %s", station.reports)
	}
}

func TestReportsWhatItCanWithoutTheRest(t *testing.T) {
	station := install(t)
	for _, key := range []string{engineKey, dailyKey, runtimeKey, engineCluster, deploymentsKey, metricsKey} {
		station.Set(key, http.StatusInternalServerError)
	}
	ThisHost = Host{Proc: "/absent", Meminfo: "/absent", NetDev: "/absent"}
	PinnedK3s = ""
	t.Setenv("SERVICE_BUILD_INFO", "/absent")
	run(t)
	report := station.last(t)
	cluster, engine := report["cluster"].(fakes.Object), report["newsletter"].(fakes.Object)
	if cluster["state"] != unavailable || engine["state"] != unavailable || engine["drain_state"] != unknown ||
		report["runtime"] != nil || report["observer_source_sha"] != nil || report["disk_used_percent"] != nil ||
		report["workload_inventory"].(fakes.Object)["state"] != unavailable {
		t.Errorf("report %v", report)
	}
	for _, field := range []string{"metrics", "host_components"} {
		if value, there := report[field]; there && value != nil {
			t.Errorf("%s is %v", field, value)
		}
	}
}

func TestRemembersARecoveryBetweenRuns(t *testing.T) {
	const recovered = "2026-12-20T00:45:00Z"
	station := install(t)
	station.Set(cronJobsKey, list(cronJob(fakes.Object{"lastScheduleTime": "2026-12-18T19:29:00Z"})))
	// The list can be out of order. The last container alone doesn't tell us the Pod succeeded.
	station.Set(succeededKey, list(
		ended("Failed", "2026-12-20T00:46:00Z", fakes.Object{"exitCode": 0, "finishedAt": "2026-12-20T00:48:00Z"}),
		ended("Succeeded", "2026-12-20T00:40:00Z", fakes.Object{"exitCode": 0, "finishedAt": recovered}),
		ended("Succeeded", "2026-12-20T00:10:00Z", fakes.Object{"exitCode": 0, "finishedAt": "2026-12-20T00:30:00Z"}),
	))
	kept := func() map[string]string {
		run(t)
		return remembered(station.directory, recoveries)
	}
	want := map[string]string{nightly: recovered}
	if kept := kept(); !maps.Equal(kept, want) {
		t.Fatalf("remembers %v", kept)
	}
	station.Set(succeededKey, list())
	if kept := kept(); !maps.Equal(kept, want) {
		t.Errorf("without the Pod it remembers %v", kept)
	}
	// An inventory that is not whole says nothing about what is remembered.
	station.Set(cronJobsKey, 403)
	if kept := kept(); !maps.Equal(kept, want) {
		t.Errorf("without the schedules it remembers %v", kept)
	}
	station.Set(cronJobsKey, list(cronJob(fakes.Object{"lastScheduleTime": recovered, "lastSuccessfulTime": recovered})))
	if kept := kept(); len(kept) != 0 {
		t.Errorf("after the next turn it remembers %v", kept)
	}
}

func TestReportsARefusedDeliveryOnceTwoReportsSawIt(t *testing.T) {
	station := install(t)
	reported := func(kustomizations any) string {
		station.Set(kustomizationsKey, kustomizations)
		run(t)
		rows, _ := station.last(t)["workload_inventory"].(fakes.Object)["jobs"].([]any)
		if len(rows) != 1 {
			return ""
		}
		return rows[0].(fakes.Object)["state"].(string)
	}
	refused, arrived := list(kustomizationOf(delivery, "False", applied)), list(kustomizationOf(delivery, "True", applied))
	for step, want := range []struct {
		list  any
		state string
		kept  int
	}{{refused, starting, 1}, {403, "", 1}, {refused, degraded, 1}, {arrived, ready, 0}, {refused, starting, 1}} {
		if state := reported(want.list); state != want.state || len(remembered(station.directory, refusals)) != want.kept {
			t.Errorf("step %d: %q, remembers %v", step, state, remembered(station.directory, refusals))
		}
	}
}

func TestTheRuntimesAnswerIsOfThisHostAndFresh(t *testing.T) {
	station := install(t)
	good := daemon(time.Now())
	first := good["workloads"].([]any)[0]
	if run(t); station.last(t)["runtime"] == nil {
		t.Fatal("a good answer is left out")
	}
	// A daemon of a later release may say more; it stays out of the report.
	station.Set(runtimeKey, fakes.With(good, "logs", "private"))
	if run(t); station.last(t)["runtime"] == nil || bytes.Contains(station.reports[1], []byte("private")) {
		t.Errorf("a field more: %s", station.reports[1])
	}
	for name, answer := range map[string]fakes.Object{
		"another host":   fakes.With(good, "node_key", "other"),
		"an old one":     daemon(time.Now().Add(-2 * time.Minute)),
		"from later on":  daemon(time.Now().Add(3 * time.Minute)),
		"a row twice":    fakes.With(good, "workloads", []any{first, first}),
		"another's name": fakes.With(good, "workloads.0.name", "workloads/other"),
	} {
		station.Set(runtimeKey, answer)
		run(t)
		if section := station.last(t)["runtime"]; section != nil {
			t.Errorf("%s: %v", name, section)
		}
	}
}

func TestTheEnginesConfigurationIsReportedInItsForm(t *testing.T) {
	station := install(t)
	revision, commit := strings.Repeat("a", 40), strings.Repeat("c", 40)
	section := func(config any) any {
		station.Set(engineKey, fakes.With(engine(), "config_sync", config))
		run(t)
		return station.last(t)["newsletter"].(fakes.Object)["config_sync"]
	}
	sync := section(fakes.Object{
		"active_revision": revision, "wanted_commit": commit, "pinned_digest": nil, "last_attempt": 1793254787.3939369, "error": nil,
	}).(fakes.Object)
	if sync["active_revision"] != revision || sync["wanted_commit"] != commit || sync["last_attempt_time"] != "2026-10-29T06:19:47.393Z" ||
		sync["error"] != nil {
		t.Errorf("configuration %v", sync)
	}
	for _, config := range []any{
		[]any{}, fakes.Object{"error": "synthetic private text"}, fakes.Object{"active_revision": "not one"}, fakes.Object{"last_attempt": true},
		fakes.Object{"last_success": -1}, fakes.Object{"body": "synthetic private text"},
	} {
		if sync := section(config).(fakes.Object); sync["error"] != "CONFIG_STATUS_UNAVAILABLE" {
			t.Errorf("%v: %v", config, sync)
		}
	}
	if sync := section(nil); sync != nil {
		t.Errorf("no configuration: %v", sync)
	}
}

func TestTheDailyRunSaysWhyThereIsNoEdition(t *testing.T) {
	station := install(t)
	blocked := fakes.Object{
		"issue_date": "2026-01-02", "state": "blocked", "reason": "no_publishable_content", "step_error": "invalid_output", "failed_steps": 9,
	}
	section := func(answer any) any {
		station.Set(dailyKey, answer)
		run(t)
		return station.last(t)["newsletter"].(fakes.Object)["daily_run"]
	}
	if run := section(fakes.Object{"version": 1, "run": blocked}).(fakes.Object); run["reason"] != "no_publishable_content" {
		t.Errorf("run %v", run)
	}
	for _, answer := range []any{
		404, []any{}, fakes.Object{"version": 1, "run": nil}, fakes.Object{"version": 1, "run": fakes.With(blocked, "reason", "Synthetic private text")},
		fakes.Object{"version": 1, "run": fakes.With(blocked, "body", "synthetic")}, fakes.Object{"version": 1, "run": fakes.Object{"state": "blocked"}},
	} {
		if run := section(answer); run != nil {
			t.Errorf("%v: %v", answer, run)
		}
	}
}

func TestComparesK3sWithTheImagesPin(t *testing.T) {
	for want, kubelets := range map[string][]string{
		"current":  {"v1.36.1+k3s1", "v1.36.2+k3s1"},
		"outdated": {"v1.36.1+k3s1", "v1.35.9+k3s2"},
		unknown:    {"v1.36.0+k3s1", "v1.36"},
	} {
		if got := components("v1.36.1+k3s1", kubelets)[0].GetState(); got != want {
			t.Errorf("%v: %s, want %s", kubelets, got, want)
		}
	}
	if got := components("v1.36.1+k3s1", nil)[0].GetState(); got != unknown {
		t.Errorf("no node: %s", got)
	}
}

func TestALongReportLosesItsOptionalPartsOneByOne(t *testing.T) {
	at := timestamppb.New(time.Date(2026, 10, 1, 12, 0, 0, 0, time.UTC)) // The current time's text is not always as long.
	stage := func(limit int) string {
		report := &telemetry.HostReport{
			Version: "fleet-report-v1", HostKey: "vps", Epoch: 1, Sequence: 1, ReceiptId: receiptID(), ObservationTime: at,
			Daemons: systemd.AllDaemons(nil), Cluster: &telemetry.Cluster{State: unknown},
			Newsletter: &telemetry.Newsletter{State: unavailable, DrainState: unknown},
			WorkloadInventory: &telemetry.WorkloadInventory{
				State: observed, Workloads: []*telemetry.WorkloadObservation{{WorkloadKey: service, State: ready}},
			},
			Metrics: &telemetry.NodeMetrics{BootId: bootID, UptimeSeconds: 1, Workloads: []*telemetry.WorkloadUsage{{WorkloadKey: service}}},
		}
		raw, err := encode(report, limit)
		switch {
		case err != nil:
			return "refused"
		case len(raw) > limit:
			return "too long"
		case report.GetMetrics() == nil:
			return "no metrics"
		case report.GetMetrics().GetWorkloads() == nil:
			return "no use"
		case report.GetWorkloadInventory() == nil:
			return "no inventory"
		case report.GetWorkloadInventory().GetState() == truncated:
			return "no rows"
		}
		return "whole"
	}
	var stages []string
	for limit := 2 << 10; limit > 0; limit-- {
		if now := stage(limit); len(stages) == 0 || stages[len(stages)-1] != now {
			stages = append(stages, now)
		}
	}
	if !slices.Equal(stages, []string{"whole", "no rows", "no inventory", "no use", "no metrics", "refused"}) {
		t.Errorf("stages %v", stages)
	}
}
