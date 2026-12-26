package status

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/ziyixi/todofy/platform/go/fakes"
)

const (
	engineApp  = "newsletter"
	servedApp  = "codex-gateway"
	itself     = "platform-runtime"
	requestID  = "a233fd9a-19d5-4f61-960d-884e1a490b8a"
	enginePath = "newsletter /internal/monitoring/status"
	healthPath = "services /healthz"
)

var (
	sha       = strings.Repeat("a", 40)
	imageHash = "sha256:" + strings.Repeat("b", 64)
	image     = "ghcr.io/example/app@" + imageHash
)

func configMap(app string) string {
	return "kubernetes /api/v1/namespaces/personal-cloud/configmaps/" + app + "-release"
}

func deployed(app string) string {
	return "kubernetes /apis/apps/v1/namespaces/personal-cloud/deployments/" + app
}

func podsOf(app string) string {
	return "kubernetes /api/v1/namespaces/personal-cloud/pods?labelSelector=app%3D" + app + "&limit=20"
}

func release(phase any) fakes.Object {
	return fakes.Object{"data": fakes.Object{"request_id": requestID, "source_sha": sha, "image": image, "phase": phase}}
}

func deployment(app string) fakes.Object {
	return fakes.Object{
		"metadata": fakes.Object{"generation": 7},
		"spec": fakes.Object{
			"replicas": 1,
			"template": fakes.Object{"spec": fakes.Object{"containers": []any{fakes.Object{"name": app, "image": image}}}},
		},
		"status": fakes.Object{
			"observedGeneration": 7, "replicas": 1, "readyReplicas": 1, "updatedReplicas": 1, "availableReplicas": 1,
		},
	}
}

// notReady is the Deployment while its Pod is not ready: Kubernetes leaves out a count that is 0.
func notReady(app string) fakes.Object {
	return fakes.With(fakes.With(deployment(app), "status.readyReplicas", fakes.Gone), "status.availableReplicas", fakes.Gone)
}

func pods(app string) fakes.Object {
	return fakes.Object{"metadata": fakes.Object{}, "items": []any{fakes.Object{
		"metadata": fakes.Object{},
		"spec":     fakes.Object{"containers": []any{fakes.Object{"name": app, "image": image}}},
		"status": fakes.Object{
			"phase":      "Running",
			"conditions": []any{fakes.Object{"type": "Ready", "status": "True"}},
			"containerStatuses": []any{fakes.Object{
				"name": app, "ready": true, "imageID": "docker-pullable://" + image, "state": fakes.Object{"running": fakes.Object{}},
			}},
		},
	}}}
}

func engine() fakes.Object {
	return fakes.Object{
		"version": 1, "worker_healthy": true, "drain_state": "active", "queued_count": 0, "inflight_count": 3, "unknown_count": 2,
		"build_source_sha": sha, "release_request_id": requestID,
	}
}

func health() fakes.Object {
	return fakes.Object{"service": servedApp, "status": "ok", "source_sha": sha, "release_request_id": requestID}
}

func row(app, adapter string) fakes.Object {
	return fakes.Object{
		"workload_key": app, "deployment": app, "container": app, "release_configmap": app + "-release", "adapter": adapter,
	}
}

func settings() fakes.Object {
	return fakes.Object{
		"version": 1, "node_key": "vps", "namespace": "personal-cloud", "repository": "example/project", "expected_daemons": []any{"k3s", "ssh"},
		"workloads": []any{row(itself, byItself), row(engineApp, byNewsletter), row(servedApp, byService)},
	}
}

func configure(t *testing.T, settings any) {
	t.Helper()
	raw, err := json.Marshal(settings)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "runtime.json")
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PLATFORM_RUNTIME_CONFIG", path)
}

// node is a cluster in which everything runs what was released, and a daemon that observes it.
type node struct {
	*fakes.Services
	service *Service
	mux     http.Handler
}

func healthy(t *testing.T) node {
	t.Helper()
	answers := map[string]any{enginePath: engine(), healthPath: health()}
	for _, app := range []string{engineApp, servedApp, itself} {
		answers[configMap(app)], answers[deployed(app)], answers[podsOf(app)] = release("activated"), deployment(app), pods(app)
	}
	services := fakes.Serve(t, answers)
	configure(t, settings())
	t.Setenv("NEWSLETTER_MONITOR_TOKEN", strings.Repeat("m", 24))
	t.Setenv("PLATFORM_RELEASE_REQUEST_ID", requestID)
	fakes.BuiltFrom(t, sha)
	service, err := Open()
	if err != nil {
		t.Fatal(err)
	}
	return node{Services: services, service: service, mux: service.Mux()}
}

func (n node) get(t *testing.T, path string) (int, fakes.Object) {
	t.Helper()
	recorder := httptest.NewRecorder()
	n.mux.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, path, nil))
	var answer fakes.Object
	if err := json.Unmarshal(recorder.Body.Bytes(), &answer); err != nil {
		t.Fatalf("%s: %v in %s", path, err, recorder.Body)
	}
	return recorder.Code, answer
}

// workload observes anew and reads one.
func (n node) workload(t *testing.T, app string) fakes.Object {
	t.Helper()
	n.service.value = nil
	code, answer := n.get(t, "/api/v1/workloads/"+app)
	if code != http.StatusOK {
		t.Fatalf("%s: %d %v", app, code, answer)
	}
	return answer
}

func states(workload fakes.Object) [4]any {
	release := workload["release"].(fakes.Object)
	return [4]any{workload["process_state"], workload["admission_state"], workload["health_state"], release["state"]}
}

func TestEveryApplicationRunsWhatWasReleased(t *testing.T) {
	node := healthy(t)
	code, answer := node.get(t, "/api/v1/nodeStatus")
	if code != http.StatusOK || answer["state"] != "ready" || answer["node_key"] != "vps" {
		t.Errorf("%d %v", code, answer)
	}
	want := map[string][4]any{
		engineApp: {"running", "accepting", "healthy", "ready"},
		servedApp: {"running", "unsupported", "healthy", "ready"},
		itself:    {"running", "unsupported", "unsupported", "ready"},
	}
	for app, states4 := range want {
		workload := node.workload(t, app)
		if got := states(workload); got != states4 {
			t.Errorf("%s: %v", app, got)
		}
		actual := workload["release"].(fakes.Object)["actual"]
		if !reflect.DeepEqual(actual, fakes.Object{
			"workload_key": app, "source_sha": sha, "image_digest": imageHash, "request_id": requestID, "generation": 7.0,
		}) {
			t.Errorf("%s runs %v", app, actual)
		}
	}
	// Work whose outcome is unknown is the application's affair, not the release's.
	workload := node.workload(t, engineApp)
	if workload["active_count"] != 3.0 || workload["unknown_count"] != 2.0 {
		t.Errorf("counts of %v", workload)
	}
}

// change is one answer of the healthy cluster changed; want is the states it leaves, and runs whether the release that
// runs is still known.
type change struct {
	key  string
	to   any
	want [4]any
	runs bool
}

func (n node) check(t *testing.T, app string, cases map[string]change) {
	t.Helper()
	for name, change := range cases {
		before := n.Answer(change.key)
		n.Set(change.key, change.to)
		workload := n.workload(t, app)
		if got := states(workload); got != change.want {
			t.Errorf("%s: %v, want %v", name, got, change.want)
		}
		if actual := workload["release"].(fakes.Object)["actual"]; (actual != nil) != change.runs {
			t.Errorf("%s: the running release is %v", name, actual)
		}
		n.Set(change.key, before)
	}
}

func TestAReleaseIsReadyOnlyWhenItRunsAsWanted(t *testing.T) {
	const container = "items.0.status.containerStatuses.0."
	cluster := func(process, state string) [4]any { return [4]any{process, "accepting", "healthy", state} }
	running := pods(engineApp)
	two := fakes.With(running, "items", []any{running["items"].([]any)[0], running["items"].([]any)[0]})
	other := strings.Replace(image, "b", "c", 1)
	scaledToNothing := fakes.With(fakes.With(deployment(engineApp), "spec.replicas", 0), "status", fakes.Object{"observedGeneration": 7})
	healthy(t).check(t, engineApp, map[string]change{
		"being installed":         {configMap(engineApp), release("applying"), cluster("running", "pending"), true},
		"only wanted":             {configMap(engineApp), release("target"), cluster("running", "pending"), true},
		"phase in another form":   {configMap(engineApp), release([]any{}), [4]any{"unknown", "unknown", "unknown", "unknown"}, false},
		"another phase":           {configMap(engineApp), release("done"), cluster("running", "unknown"), true},
		"no release":              {configMap(engineApp), 404, cluster("running", "missing"), true},
		"request in another form": {configMap(engineApp), fakes.With(release("activated"), "data.request_id", "none"), cluster("running", "unknown"), true},
		"a tag, not a digest":     {configMap(engineApp), fakes.With(release("activated"), "data.image", "ghcr.io/example/app:latest"), cluster("running", "unknown"), true},
		"another image wanted":    {configMap(engineApp), fakes.With(release("activated"), "data.image", other), cluster("running", "degraded"), true},
		"no deployment":           {deployed(engineApp), 404, cluster("missing", "degraded"), false},
		"scaled to nothing":       {deployed(engineApp), scaledToNothing, cluster("stopped", "degraded"), false},
		"not rolled out":          {deployed(engineApp), fakes.With(deployment(engineApp), "status.observedGeneration", 6), cluster("starting", "degraded"), false},
		"no Pod counted as ready": {deployed(engineApp), notReady(engineApp), cluster("starting", "degraded"), false},
		"no wanted count":         {deployed(engineApp), fakes.With(deployment(engineApp), "spec.replicas", fakes.Gone), cluster("unknown", "unknown"), false},
		"a count below nothing":   {deployed(engineApp), fakes.With(deployment(engineApp), "status.readyReplicas", -1), cluster("unknown", "unknown"), false},
		"another container":       {deployed(engineApp), deployment("other"), cluster("unknown", "unknown"), false},
		"being deleted":           {podsOf(engineApp), fakes.With(running, "items.0.metadata.deletionTimestamp", "2026-10-02T12:00:00Z"), cluster("starting", "degraded"), false},
		"no Pod":                  {podsOf(engineApp), fakes.With(running, "items", []any{}), cluster("starting", "degraded"), false},
		"two Pods":                {podsOf(engineApp), two, cluster("starting", "degraded"), false},
		"more Pods than answered": {podsOf(engineApp), fakes.With(running, "metadata.continue", "more"), cluster("unknown", "unknown"), false},
		"only containerd's ID":    {podsOf(engineApp), fakes.With(running, container+"imageID", "containerd://"+imageHash), cluster("starting", "degraded"), false},
		"another image runs":      {podsOf(engineApp), fakes.With(running, container+"imageID", other), cluster("starting", "degraded"), false},
		"prepared at the second try": {podsOf(engineApp), fakes.With(running, "items.0.status.initContainerStatuses", []any{fakes.Object{
			"name": "prepare", "restartCount": 1, "state": fakes.Object{"terminated": fakes.Object{"exitCode": 0, "reason": "Completed"}},
		}}), cluster("running", "ready"), true},
	})
}

// A new version's Pod that is not ready: on its way, or one that will not come up.
func TestAReleaseThatDoesNotComeUpHasStopped(t *testing.T) {
	const pod, container = "items.0.status.", "items.0.status.containerStatuses.0."
	cluster := func(process, state string) [4]any { return [4]any{process, "accepting", "healthy", state} }
	waits := func(why string) fakes.Object { return fakes.Object{"waiting": fakes.Object{"reason": why}} }
	starts := fakes.With(pods(engineApp), pod+"conditions.0.status", "False")
	ends := fakes.With(fakes.With(starts, container+"restartCount", 3), container+"state", waits("CrashLoopBackOff"))
	gone := func(pods fakes.Object) fakes.Object {
		return fakes.With(pods, "items.0.metadata.deletionTimestamp", "2026-10-02T12:00:00Z")
	}
	// Until the main container ran, its status names no image.
	before := fakes.With(fakes.With(fakes.With(starts, pod+"phase", "Pending"), container+"imageID", ""), container+"state", waits("PodInitializing"))
	prepares := func(restarts int, state fakes.Object) fakes.Object {
		return fakes.With(before, pod+"initContainerStatuses", []any{fakes.Object{"name": "prepare", "restartCount": restarts, "state": state}})
	}
	node := healthy(t)
	node.Set(deployed(engineApp), notReady(engineApp))
	cases := map[string]change{}
	for name, one := range map[string]struct {
		pods           fakes.Object
		process, state string
	}{
		"starts":                       {starts, "starting", "degraded"},
		"waits":                        {fakes.With(starts, container+"state", fakes.Object{"waiting": fakes.Object{}}), "starting", "degraded"},
		"runs again":                   {fakes.With(starts, container+"restartCount", 3), "starting", "degraded"},
		"ends again and again":         {ends, "stopped", "degraded"},
		"ended and went":               {gone(ends), "starting", "degraded"},
		"ended":                        {fakes.With(starts, pod+"phase", "Failed"), "stopped", "degraded"},
		"prepares":                     {prepares(0, fakes.Object{"running": fakes.Object{}}), "unknown", "unknown"},
		"cannot be prepared":           {prepares(9, waits("CrashLoopBackOff")), "stopped", "degraded"},
		"was not prepared once more":   {prepares(2, fakes.Object{"terminated": fakes.Object{"exitCode": 1, "reason": "Error"}}), "stopped", "degraded"},
		"not prepared and went":        {gone(prepares(9, waits("CrashLoopBackOff"))), "unknown", "unknown"},
		"has no image":                 {fakes.With(before, container+"state", waits("ImagePullBackOff")), "stopped", "degraded"},
		"has no image to prepare with": {prepares(0, waits("ErrImagePull")), "stopped", "degraded"},
	} {
		cases[name] = change{podsOf(engineApp), one.pods, cluster(one.process, one.state), false}
	}
	node.check(t, engineApp, cases)
}

func TestAnApplicationSpeaksForItself(t *testing.T) {
	silent := [4]any{"running", "unknown", "unknown", "unknown"}
	node := healthy(t)
	node.check(t, engineApp, map[string]change{
		"draining":         {enginePath, fakes.With(engine(), "drain_state", "draining"), [4]any{"running", "draining", "healthy", "paused"}, true},
		"frozen":           {enginePath, fakes.With(engine(), "drain_state", "frozen"), [4]any{"running", "frozen", "healthy", "paused"}, true},
		"worker is down":   {enginePath, fakes.With(engine(), "worker_healthy", false), [4]any{"running", "accepting", "unhealthy", "degraded"}, true},
		"another source":   {enginePath, fakes.With(engine(), "build_source_sha", strings.Repeat("c", 40)), [4]any{"running", "accepting", "healthy", "degraded"}, true},
		"no source":        {enginePath, fakes.With(engine(), "build_source_sha", nil), [4]any{"running", "accepting", "healthy", "unknown"}, false},
		"no request":       {enginePath, fakes.With(engine(), "release_request_id", "pending"), [4]any{"running", "accepting", "healthy", "unknown"}, false},
		"too many":         {enginePath, fakes.With(engine(), "queued_count", 1001), silent, false},
		"another form":     {enginePath, fakes.With(engine(), "private", "text"), silent, false},
		"does not answer":  {enginePath, 503, silent, false},
		"answers no JSON":  {enginePath, "<html>", silent, false},
		"counts as a text": {enginePath, fakes.With(engine(), "unknown_count", "2"), silent, false},
	})
	silent[1] = "unsupported"
	node.check(t, servedApp, map[string]change{
		"login refused":   {healthPath, fakes.With(health(), "login_state", "invalid"), [4]any{"running", "unsupported", "degraded", "ready"}, true},
		"login works":     {healthPath, fakes.With(health(), "login_state", "ok"), [4]any{"running", "unsupported", "healthy", "ready"}, true},
		"built from none": {healthPath, fakes.With(health(), "source_sha", "dev"), [4]any{"running", "unsupported", "healthy", "unknown"}, false},
		"another service": {healthPath, fakes.With(health(), "service", "other"), silent, false},
		"says it fails":   {healthPath, fakes.With(health(), "status", "failed"), silent, false},
		"does not answer": {healthPath, 502, silent, false},
	})
}

func TestAReleaseThatChangesMeanwhileIsNotJudged(t *testing.T) {
	node := healthy(t)
	asked := 0
	node.Set(configMap(engineApp), http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		asked++
		_ = json.NewEncoder(w).Encode(release([]string{"activated", "target"}[(asked+1)%2]))
	}))
	if got := states(node.workload(t, engineApp)); got != [4]any{"unknown", "unknown", "unknown", "unknown"} {
		t.Errorf("states %v", got)
	}
}

func TestTheNodeIsAsGoodAsItsApplications(t *testing.T) {
	node := healthy(t)
	state := func() any {
		node.service.value = nil
		_, answer := node.get(t, "/api/v1/nodeStatus")
		return answer["state"]
	}
	apps := []string{engineApp, servedApp, itself}
	for _, step := range []struct {
		change func()
		want   string
	}{
		{func() { node.Set(enginePath, fakes.With(engine(), "worker_healthy", false)) }, "degraded"},
		{func() { node.Set(configMap(servedApp), 500) }, "unknown"},
		{func() {
			for _, app := range apps {
				node.Set(configMap(app), 500)
			}
		}, "unavailable"},
		{func() {
			for _, app := range apps {
				node.Set(configMap(app), 404)
				node.Set(deployed(app), 404)
			}
		}, "missing"},
	} {
		step.change()
		if got := state(); got != step.want {
			t.Errorf("state %v, want %s", got, step.want)
		}
	}
}

func TestTheFirstReaderLeavingDoesNotCancelTheSharedObservation(t *testing.T) {
	node := healthy(t)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	node.service.observed(ctx)
	asked := len(node.Asked())
	if _, status := node.get(t, "/api/v1/nodeStatus"); asked == 0 || status["state"] != "ready" || len(node.Asked()) != asked {
		t.Errorf("second reader got %v after %d requests", status["state"], asked)
	}
}

func TestManyReadersCostOneObservation(t *testing.T) {
	node := healthy(t)
	_, first := node.get(t, "/api/v1/nodeStatus")
	asked := len(node.Asked())
	if _, again := node.get(t, "/api/v1/nodeStatus"); !reflect.DeepEqual(first, again) || len(node.Asked()) != asked {
		t.Error("observed again at once")
	}
	node.service.read = time.Now().Add(-freshness)
	if node.get(t, "/api/v1/nodeStatus"); len(node.Asked()) == asked {
		t.Error("an old observation is still told")
	}
}

func TestListsPageByPage(t *testing.T) {
	node := healthy(t)
	var keys []any
	path := "/api/v1/workloads?page_size=2"
	for pages := 0; path != "" && pages < 3; pages++ {
		code, answer := node.get(t, path)
		if code != http.StatusOK {
			t.Fatal(code, answer)
		}
		for _, workload := range answer["workloads"].([]any) {
			keys = append(keys, workload.(fakes.Object)["workload_key"])
		}
		path = ""
		if token := answer["next_page_token"].(string); token != "" {
			path = "/api/v1/workloads?page_size=2&page_token=" + token
		}
	}
	if !slices.Equal(keys, []any{servedApp, engineApp, itself}) {
		t.Errorf("listed %v", keys)
	}
}

func TestRefusesWhatItDoesNotKnow(t *testing.T) {
	node := healthy(t)
	unversioned := base64.RawURLEncoding.EncodeToString([]byte("1"))
	for path, want := range map[string]int{
		"/api/v1/workloads/other":                                http.StatusNotFound,
		"/api/v1/workloads?page_size=17":                         http.StatusBadRequest,
		"/api/v1/workloads?page_token=" + unversioned:            http.StatusBadRequest,
		"/api/v1/workloads?page_token=" + pageToken(3):           http.StatusBadRequest,
		"/api/v1/workloads?page_token=" + pageToken(1)[1:]:       http.StatusBadRequest,
		"/api/v1/workloads?more=1":                               http.StatusBadRequest,
		"/api/v1/nodeStatus?force=true":                          http.StatusBadRequest,
		"/api/v1/workloads?page_token=" + pageToken(1) + "&a=b;": http.StatusBadRequest,
	} {
		if code, answer := node.get(t, path); code != want || answer["error"] == nil {
			t.Errorf("%s: %d %v", path, code, answer)
		}
	}
	if asked := node.Asked(); len(asked) != 0 {
		t.Errorf("observed for a refused request: %v", asked)
	}
}

func TestReadConfigRejectsAnInvalidNamespaceAndATrailingDocument(t *testing.T) {
	configure(t, fakes.With(settings(), "namespace", "has_a_separator"))
	path := os.Getenv("PLATFORM_RUNTIME_CONFIG")
	if _, err := readConfig(path); err == nil {
		t.Error("accepted an invalid namespace at load time")
	}
	raw, err := json.Marshal(settings())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, append(raw, ' ', '{', '}'), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := readConfig(path); err == nil {
		t.Error("accepted a second document")
	}
}

func TestTheConfigurationIsClosed(t *testing.T) {
	healthy(t)
	many := []any{}
	for _, key := range strings.Split("abcdefghijklmnopq", "") {
		many = append(many, row(key, byDeployment))
	}
	for name, given := range map[string]any{
		"another version":     fakes.With(settings(), "version", 2),
		"a host's name":       fakes.With(settings(), "node_key", "private.example.com"),
		"a path":              fakes.With(settings(), "namespace", "../secret"),
		"no owner":            fakes.With(settings(), "repository", "project"),
		"daemons as a text":   fakes.With(settings(), "expected_daemons", "k3s"),
		"no workload":         fakes.With(settings(), "workloads", []any{}),
		"too many workloads":  fakes.With(settings(), "workloads", many),
		"a workload twice":    fakes.With(settings(), "workloads", []any{row(engineApp, byNewsletter), row(engineApp, byNewsletter)}),
		"an unknown adapter":  fakes.With(settings(), "workloads.0.adapter", "other"),
		"a field more":        fakes.With(settings(), "credential", "x"),
		"not an object":       []any{},
		"larger than allowed": fakes.With(settings(), "repository", "a/"+strings.Repeat("b", maxConfig)),
	} {
		configure(t, given)
		if _, err := Open(); err == nil {
			t.Error("opened with " + name)
		}
	}
	configure(t, settings())
	t.Setenv("SERVICES_ORIGIN", "http://{service}:8080")
	if _, err := Open(); err == nil {
		t.Error("opened with an address that names no Deployment")
	}
}
