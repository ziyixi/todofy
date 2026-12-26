package tracing

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	gojobkit "github.com/ziyixi/todofy/packages/go-jobkit"
	goservice "github.com/ziyixi/todofy/packages/go-service"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/sdk/resource"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
	"go.opentelemetry.io/otel/trace"
	nooptrace "go.opentelemetry.io/otel/trace/noop"
)

const (
	callerTrace = "0af7651916cd43dd8448eb211c80319c"
	callerSpan  = "b7ad6b7169203331"
	// synthetic is the token of the key that is ab, 32 times.
	synthetic = "trc_OZGzUAXV3uEAKesR3DNEtHN7e44pcPU1QE3K1VSldsg"
)

var storage = goservice.DependencySpec{ID: "storage"}

// fakeStore keeps the exports it is sent, or answers with a status of its own.
type fakeStore struct {
	bodies []string
	status int
}

func (f *fakeStore) send(_ context.Context, request goservice.Request) (gojobkit.Response, error) {
	f.bodies = append(f.bodies, string(request.Body))
	return gojobkit.Response{Status: f.status}, nil
}

func (f *fakeStore) spans(t *testing.T) []span {
	t.Helper()
	var found []span
	for _, body := range f.bodies {
		var sent document
		if err := json.Unmarshal([]byte(body), &sent); err != nil {
			t.Fatal(err)
		}
		for _, entry := range sent.ResourceSpans {
			for _, scope := range entry.ScopeSpans {
				found = append(found, scope.Spans...)
			}
		}
	}
	return found
}

func traced(t *testing.T, store sender) (stop func()) {
	t.Helper()
	t.Cleanup(func() { otel.SetTracerProvider(nooptrace.NewTracerProvider()) })
	return start("newsletter", store)
}

// service answers POST /v1/items/{id} after one step and one call to another service.
func service(downstream gojobkit.Transport) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(http.ResponseWriter, *http.Request) {})
	mux.HandleFunc("POST /v1/items/{id}", func(w http.ResponseWriter, r *http.Request) {
		err := Step(r.Context(), "item.store", []string{"item_12345678", "who@example.test"}, func(ctx context.Context) error {
			call := Transport(storage, downstream)
			if call(gojobkit.RequestSpec{Context: ctx, URL: "https://storage.example.test/secret-path?q=1", Method: http.MethodPut}).Status != http.StatusOK {
				return errors.New("a message with who@example.test")
			}
			return nil
		})
		if err != nil {
			w.WriteHeader(http.StatusBadGateway)
		}
	})
	return mux
}

func post(handler http.Handler, path string) int {
	method := http.MethodPost
	if path == "/healthz" {
		method = http.MethodGet
	}
	request := httptest.NewRequest(method, path, strings.NewReader("a private body"))
	request.Header.Set("Traceparent", "00-"+callerTrace+"-"+callerSpan+"-01")
	request.Header.Set("User-Agent", "a private agent")
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, request)
	return recorder.Code
}

func TestAPolledPathIsRecordedOnlyInItsCallersTrace(t *testing.T) {
	store := &fakeStore{status: http.StatusOK}
	stop := traced(t, store.send)
	healthy := func(gojobkit.RequestSpec) gojobkit.Response { return gojobkit.Response{Status: http.StatusOK} }
	handler := Handler(service(healthy), "/v1/items/polled")
	alone := func(path string) {
		handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, path, http.NoBody))
	}
	alone("/v1/items/polled")
	post(handler, "/v1/items/polled")
	alone("/v1/items/other")
	stop()

	inCallers, others := 0, 0
	for _, found := range store.spans(t) {
		if found.TraceID == callerTrace {
			inCallers++
		} else {
			others++
		}
	}
	// Each recorded request has its step and its call.
	if inCallers != 3 || others != 3 {
		t.Errorf("%d spans in the caller's trace and %d in others, want 3 and 3", inCallers, others)
	}
}

func TestRequestStepAndCallAreOneTrace(t *testing.T) {
	store := &fakeStore{status: http.StatusOK}
	stop := traced(t, store.send)
	var passedOn string
	handler := Handler(service(func(spec gojobkit.RequestSpec) gojobkit.Response {
		passedOn = spec.Headers["traceparent"]
		return gojobkit.Response{Status: http.StatusOK}
	}))
	if code := post(handler, "/v1/items/private-item?q=secret"); code != http.StatusOK {
		t.Fatalf("answered %d", code)
	}
	post(handler, "/healthz")
	stop()

	spans := map[string]span{}
	for _, found := range store.spans(t) {
		if found.TraceID != callerTrace {
			t.Errorf("%s is in another trace", found.Name)
		}
		spans[found.Name] = found
	}
	if len(spans) != 3 {
		t.Fatalf("want the request, its step and its call, got %v", spans)
	}
	request, step, call := spans["POST.v1.items.id"], spans["item.store"], spans["call.storage"]
	if request.Parent != callerSpan || step.Parent != request.SpanID || call.Parent != step.SpanID {
		t.Errorf("wrong parents: %+v", spans)
	}
	if passedOn != "00-"+callerTrace+"-"+call.SpanID+"-01" {
		t.Errorf("the called service got %q", passedOn)
	}
	for _, private := range []string{"private", "secret", "who@example.test", "example.test"} {
		if strings.Contains(strings.Join(store.bodies, ""), private) {
			t.Errorf("an export holds %q", private)
		}
	}
}

func TestEachTryOfAJobIsAStepWithItsCalls(t *testing.T) {
	store := &fakeStore{status: http.StatusOK}
	stop := traced(t, store.send)
	slot := time.Date(2026, 12, 22, 11, 20, 0, 0, time.UTC)
	var deadline time.Time
	for _, status := range []int{http.StatusBadGateway, http.StatusOK} {
		_ = Try(t.Context(), "newsletter-backup", slot, func(ctx context.Context) error {
			send := Within(ctx)(storage, func(spec gojobkit.RequestSpec) gojobkit.Response {
				deadline, _ = spec.Context.Deadline()
				return gojobkit.Response{Status: status}
			})
			own, cancel := context.WithDeadline(context.Background(), slot)
			defer cancel()
			send(gojobkit.RequestSpec{Context: own})
			if send(gojobkit.RequestSpec{}).Status != http.StatusOK {
				return errors.New("a message")
			}
			return nil
		})
	}
	stop()

	steps, calls := map[string]string{}, map[string]int{}
	for _, found := range store.spans(t) {
		if found.Name == "call.storage" {
			calls[found.Parent]++
			continue
		}
		for _, field := range found.Attributes {
			if field.Key == string(workKey) {
				steps[found.SpanID] = found.Name + " " + *field.Value.Text
			}
		}
	}
	if len(steps) != 2 || len(calls) != 2 {
		t.Fatalf("want two steps with calls, got %v and %v", steps, calls)
	}
	for id, step := range steps {
		if step != "job.newsletter-backup newsletter-backup:20261222T1120" || calls[id] != 2 {
			t.Errorf("the step %q has %d calls", step, calls[id])
		}
	}
	if !deadline.IsZero() {
		t.Errorf("a call without a context got the deadline %v", deadline)
	}
}

func TestFailuresAreMarkedWithoutTheirMessage(t *testing.T) {
	store := &fakeStore{status: http.StatusOK}
	stop := traced(t, store.send)
	code := post(Handler(service(func(gojobkit.RequestSpec) gojobkit.Response { return gojobkit.Response{} })), "/v1/items/1")
	stop()
	if code != http.StatusBadGateway {
		t.Fatalf("answered %d", code)
	}
	for _, found := range store.spans(t) {
		if found.Status == nil || found.Status.Code != statusError {
			t.Errorf("%s is not marked failed", found.Name)
		}
	}
	if strings.Contains(strings.Join(store.bodies, ""), "a message") {
		t.Error("an export holds the error's message")
	}
}

func TestAStoreThatRefusesOrNeverAnswersCostsNothing(t *testing.T) {
	release := make(chan struct{})
	defer close(release)
	for name, store := range map[string]sender{
		"refuses": (&fakeStore{status: http.StatusUnauthorized}).send,
		"never answers": func(context.Context, goservice.Request) (gojobkit.Response, error) {
			<-release
			return gojobkit.Response{}, errNotStored
		},
	} {
		stop := traced(t, store)
		healthy := func(gojobkit.RequestSpec) gojobkit.Response { return gojobkit.Response{Status: http.StatusOK} }
		began := time.Now()
		for range 3_000 {
			if code := post(Handler(service(healthy)), "/v1/items/1"); code != http.StatusOK {
				t.Fatalf("%s: answered %d", name, code)
			}
		}
		if spent := time.Since(began); spent > 3*time.Second {
			t.Errorf("%s: 3,000 requests took %s", name, spent)
		}
		began = time.Now()
		stop()
		if spent := time.Since(began); spent > stopGrace+time.Second {
			t.Errorf("%s: stopping took %s", name, spent)
		}
	}
}

func TestStartSendsToTheDeclaredStoreWithTheToken(t *testing.T) {
	asked := make(chan string, 2)
	server := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		asked <- strings.Join([]string{r.Method, r.URL.Path, r.Header.Get("Authorization"), r.Header.Get("Content-Type")}, " ")
	}))
	defer server.Close()
	t.Cleanup(func() { otel.SetTracerProvider(nooptrace.NewTracerProvider()) })
	t.Setenv("TRACES_ORIGIN", server.URL)
	declared := goservice.DependencySpec{
		ID: "traces", OriginVariable: "TRACES_ORIGIN", Attempt: time.Second, Deadline: time.Second, Attempts: 1,
	}
	healthy := func(gojobkit.RequestSpec) gojobkit.Response { return gojobkit.Response{Status: http.StatusOK} }

	record := func(store goservice.DependencySpec) {
		stop := Start("newsletter", store)
		post(Handler(service(healthy)), "/v1/items/1")
		stop()
	}
	record(declared)
	t.Setenv(reportKey, strings.Repeat("ab", 32))
	record(goservice.DependencySpec{})
	if len(asked) != 0 {
		t.Fatal("sent an export without a token or an origin")
	}
	// The service that holds the report key, then one that has only the file its deployment prepared.
	record(declared)
	t.Setenv(tokenFile, filepath.Join(t.TempDir(), "token"))
	if err := Prepare(nil); err != nil {
		t.Fatal(err)
	}
	t.Setenv(reportKey, "")
	record(declared)
	for range 2 {
		if got, want := <-asked, "POST /v1/traces Bearer "+synthetic+" application/json"; got != want {
			t.Errorf("asked %q, not %q", got, want)
		}
	}
}

func TestATokenThatCannotBePreparedKeepsNothingFromStarting(t *testing.T) {
	for _, key := range []string{"", "ab", strings.Repeat("ab", 32)} {
		t.Setenv(reportKey, key)
		t.Setenv(tokenFile, filepath.Join(t.TempDir(), "missing", "token"))
		if err := Prepare(nil); err != nil {
			t.Error(err)
		}
	}
}

// The value tools/cloud-config/tests/trace-export.test.mjs holds the release to.
func TestTokenIsTheOneTheStoreKnows(t *testing.T) {
	if got := derive(strings.Repeat("ab", 32)); got != synthetic {
		t.Errorf("derived another token")
	}
	for _, malformed := range []string{"", "ab", strings.Repeat("zz", 32)} {
		if derive(malformed) != "" {
			t.Errorf("derived a token from %d characters that are no key", len(malformed))
		}
	}
}

// The export's exact bytes, which the store's own test reads too (traces/worker/test/otlp.test.ts).
func TestExportIsTheDocumentTheStoreReads(t *testing.T) {
	context := func(id byte) trace.SpanContext {
		return trace.NewSpanContext(trace.SpanContextConfig{TraceID: trace.TraceID{0xab, 15: 1}, SpanID: trace.SpanID{7: id}})
	}
	began := time.Unix(1_797_000_000, 123_456_789)
	spans := tracetest.SpanStubs{
		{
			Name: "POST /v1/blobs/{digest}", SpanContext: context(1), SpanKind: trace.SpanKindServer,
			StartTime: began, EndTime: began.Add(42 * time.Millisecond),
			Attributes: []attribute.KeyValue{statusKey.Int(503), attribute.String("url.path", "/v1/blobs/private")},
			Links:      []sdktrace.Link{{SpanContext: context(9)}},
			Status:     sdktrace.Status{Code: codes.Error, Description: "private"},
		},
		{
			Name: "backup.upload", SpanContext: context(2), Parent: context(1), SpanKind: trace.SpanKindInternal,
			StartTime: began, EndTime: began.Add(time.Millisecond),
			Attributes: []attribute.KeyValue{stepKey.String("backup.upload"), workKey.String("backup-20261222")},
		},
	}
	for i := range spans {
		spans[i].Resource = resource.NewSchemaless(attribute.String("service.name", "newsletter"))
	}
	got, err := json.MarshalIndent(encode(spans.Snapshots()), "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	file, err := os.Open("testdata/export.json")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	want, err := io.ReadAll(file)
	if err != nil {
		t.Fatal(err)
	}
	if string(got)+"\n" != string(want) {
		t.Errorf("the export changed:\n%s", got)
	}
}
