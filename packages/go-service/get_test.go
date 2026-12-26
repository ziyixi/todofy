package goservice

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	gojobkit "github.com/ziyixi/todofy/packages/go-jobkit"
	runtimev1 "github.com/ziyixi/todofy/proto/platform/runtime/v1"
	"google.golang.org/protobuf/proto"
)

// runtime serves GET rpcs that answer with what they were asked.
func runtime(t *testing.T) *httptest.Server {
	t.Helper()
	mux := NewMux(Options{
		Name: "Runtime", Domain: "runtime.example.com", ReasonPrefix: "RUNTIME_", BadRequest: "RUNTIME_BAD", MaxBodyBytes: 4,
		Authorize: func(r *http.Request) (context.Context, error) {
			if r.Header.Get("Authorization") != "Bearer token" {
				return nil, NewError(Unauthenticated, "RUNTIME_UNAUTHENTICATED", "Sign in")
			}
			return r.Context(), nil
		},
	})
	Get(mux, "/api/v1/{name=nodeStatus}", newOf[runtimev1.GetNodeStatusRequest], asked[*runtimev1.GetNodeStatusRequest])
	Get(mux, "/api/v1/workloads", newOf[runtimev1.ListWorkloadsRequest], asked[*runtimev1.ListWorkloadsRequest])
	Get(mux, "/api/v1/{name=workloads/*}", newOf[runtimev1.GetWorkloadRequest], asked[*runtimev1.GetWorkloadRequest])
	Unary(mux, "POST /api/v1/workloads", newOf[runtimev1.ListWorkloadsRequest], asked[*runtimev1.ListWorkloadsRequest])
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	return server
}

func newOf[T any]() *T { return new(T) }

func asked[Q proto.Message](_ context.Context, request Q) (Q, error) { return request, nil }

func TestGetReadsThePathAndTheQuery(t *testing.T) {
	server := runtime(t)
	for path, want := range map[string]string{
		"/api/v1/nodeStatus":                         `{"name":"nodeStatus"}`,
		"/api/v1/workloads/newsletter":               `{"name":"workloads/newsletter"}`,
		"/api/v1/workloads":                          `{}`,
		"/api/v1/workloads?page_size=4&page_token=a": `{"page_size":4,"page_token":"a"}`,
	} {
		if answer := send(t, ask(t, "GET", server.URL+path, "", "")); answer.status != 200 || answer.body != want {
			t.Errorf("%s: answered %+v", path, answer)
		}
	}
	for _, path := range []string{
		"/api/v1/nodeStatus?name=nodeStatus", "/api/v1/nodeStatus?view=full", "/api/v1/workloads?page_size=17",
		"/api/v1/workloads?page_size=04", "/api/v1/workloads?page_size=x", "/api/v1/workloads?page_token=a&page_token=b",
		"/api/v1/workloads?page_token=%zz", "/api/v1/workloads/KV",
	} {
		if answer := send(t, ask(t, "GET", server.URL+path, "", "")); answer.status != 400 || answer.reason != "RUNTIME_BAD" {
			t.Errorf("%s: answered %+v", path, answer)
		}
	}
	stranger := ask(t, "GET", server.URL+"/api/v1/nodeStatus?view=full", "", "")
	stranger.Header.Del("Authorization")
	if answer := send(t, stranger); answer.status != 401 || answer.reason != "RUNTIME_UNAUTHENTICATED" {
		t.Errorf("a stranger: %+v", answer)
	}
}

func TestAServiceNamesItsOwnReasonOfABadRequest(t *testing.T) {
	server := runtime(t)
	for name, request := range map[string]*http.Request{
		"content type": ask(t, "POST", server.URL+"/api/v1/workloads", "text/plain", "{}"),
		"no JSON":      ask(t, "POST", server.URL+"/api/v1/workloads", "application/json", "{"),
		"too large":    ask(t, "POST", server.URL+"/api/v1/workloads", "application/json", `{    }`),
	} {
		if answer := send(t, request); answer.status != 400 || answer.reason != "RUNTIME_BAD" {
			t.Errorf("%s: answered %+v", name, answer)
		}
	}
}

func TestAnUnknownPathTemplateIsRefusedAtStart(t *testing.T) {
	for _, path := range []string{"api", "/{name=a/*/b/*}", "/{name=a}:run", "/{name}"} {
		func() {
			defer func() {
				if recover() == nil {
					t.Errorf("%s was taken", path)
				}
			}()
			readTemplate(path)
		}()
	}
}

func TestDependencyGetSendsTheFieldsBack(t *testing.T) {
	t.Setenv("STORAGE_ORIGIN", runtime(t).URL)
	spec := limits
	spec.ID, spec.OriginVariable = "storage", "STORAGE_ORIGIN"
	dependency, err := spec.Open("token")
	if err != nil {
		t.Fatal(err)
	}
	workload, node := new(runtimev1.GetWorkloadRequest), new(runtimev1.GetNodeStatusRequest)
	list := &runtimev1.ListWorkloadsRequest{PageSize: 3, PageToken: "a-b"}
	for path, pair := range map[string][2]proto.Message{
		"/api/v1/{name=workloads/*}": {&runtimev1.GetWorkloadRequest{Name: "workloads/newsletter"}, workload},
		"/api/v1/{name=nodeStatus}":  {&runtimev1.GetNodeStatusRequest{Name: "nodeStatus"}, node},
		"/api/v1/workloads":          {list, new(runtimev1.ListWorkloadsRequest)},
	} {
		if err := dependency.Get(context.Background(), path, pair[0], pair[1]); err != nil || !proto.Equal(pair[0], pair[1]) {
			t.Errorf("%s: %v, %v", path, pair[1], err)
		}
	}
	err = dependency.Get(context.Background(), "/api/v1/unknown", list, list)
	if reasonOf(err) != "INTERNAL STORAGE_REFUSED" {
		t.Errorf("an unknown route: %v", err)
	}
}

func TestARouteMayAnswerWithAStatusThatIsAFailureElsewhere(t *testing.T) {
	upstream := &scripted{answers: []gojobkit.Response{{Status: 503, Body: []byte("why")}}}
	answer, err := open(t, limits, upstream).Do(context.Background(), Request{Method: http.MethodGet, Path: "/x", Answers: []int{503}})
	if err != nil || string(answer.Body) != "why" || len(upstream.sent) != 1 {
		t.Errorf("%d attempts, %+v, %v", len(upstream.sent), answer, err)
	}
}

func TestOpenAtTakesAnOriginTheServiceRead(t *testing.T) {
	spec := DependencySpec{ID: "storage", OriginVariable: "SERVICES", Attempt: time.Second, Deadline: time.Second, Attempts: 1}
	t.Setenv("SERVICES", "http://{name}:8080")
	upstream := &scripted{answers: []gojobkit.Response{{Status: 200}}}
	dependency, err := spec.OpenAt("http://newsletter:8080/", "", upstream.wrap)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := dependency.Do(context.Background(), Request{Method: http.MethodGet, Path: "/x"}); err != nil {
		t.Error(err)
	}
	if upstream.sent[0].URL != "http://newsletter:8080/x" {
		t.Errorf("sent %+v", upstream.sent)
	}
	if _, err := spec.OpenAt("newsletter", ""); err == nil || !strings.Contains(err.Error(), "SERVICES") {
		t.Errorf("no origin: %v", err)
	}
}
