package goservice

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	gojobkit "github.com/ziyixi/todofy/packages/go-jobkit"
	runtimev1 "github.com/ziyixi/todofy/proto/platform/runtime/v1"
)

// scripted answers each attempt with the next answer and remembers what was sent.
type scripted struct {
	answers []gojobkit.Response
	sent    []gojobkit.RequestSpec
}

func (s *scripted) wrap(spec DependencySpec, _ gojobkit.Transport) gojobkit.Transport {
	return func(request gojobkit.RequestSpec) gojobkit.Response {
		request.Headers["X-Dependency"] = spec.ID
		s.sent = append(s.sent, request)
		return s.answers[min(len(s.sent), len(s.answers))-1]
	}
}

func open(t *testing.T, spec DependencySpec, upstream *scripted) *Dependency {
	t.Helper()
	t.Setenv("STORAGE_ORIGIN", "https://storage.example.com/")
	spec.ID, spec.OriginVariable = "storage", "STORAGE_ORIGIN"
	dependency, err := spec.Open("token", upstream.wrap)
	if err != nil {
		t.Fatal(err)
	}
	return dependency
}

var limits = DependencySpec{Attempt: time.Second, Deadline: 5 * time.Second, Attempts: 3}

func reasonOf(err error) string {
	var answer *Error
	if errors.As(err, &answer) {
		return string(answer.Code) + " " + answer.Reason
	}
	return ""
}

func TestDependencyRepeatsUntilARealAnswer(t *testing.T) {
	upstream := &scripted{answers: []gojobkit.Response{{Status: 0}, {Status: 503}, {Status: 404, Body: []byte("gone")}}}
	answer, err := open(t, limits, upstream).Do(context.Background(), Request{Method: http.MethodGet, Path: "/x", Query: "a=1"})
	if err != nil || answer.Status != 404 {
		t.Fatalf("answer %v, error %v", answer, err)
	}
	if len(upstream.sent) != 3 {
		t.Fatalf("sent %d attempts", len(upstream.sent))
	}
	sent := upstream.sent[2]
	if sent.URL != "https://storage.example.com/x?a=1" || sent.Timeout != time.Second ||
		sent.Headers["Authorization"] != "Bearer token" || sent.Headers["X-Dependency"] != "storage" {
		t.Errorf("sent %+v", sent)
	}
}

func TestDependencySendsOnceWhatMayNotRepeat(t *testing.T) {
	upstream := &scripted{answers: []gojobkit.Response{{Status: 503}}}
	dependency := open(t, DependencySpec{Attempt: time.Second, Deadline: 5 * time.Second, Attempts: 2}, upstream)
	_, err := dependency.Do(context.Background(), Request{Method: http.MethodPost, Path: "/x", Once: true})
	if reasonOf(err) != "UNAVAILABLE STORAGE_UNAVAILABLE" || len(upstream.sent) != 1 {
		t.Errorf("%d attempts, error %v", len(upstream.sent), err)
	}
	asked := &runtimev1.GetWorkloadRequest{Name: "workloads/a"}
	for mayRepeat, attempts := range map[bool]int{false: 1, true: 2} {
		upstream.sent = nil
		err := dependency.Call(context.Background(), "/x", mayRepeat, asked, new(runtimev1.GetWorkloadRequest))
		if reasonOf(err) != "UNAVAILABLE STORAGE_UNAVAILABLE" || len(upstream.sent) != attempts {
			t.Errorf("may repeat %t: %d attempts, error %v", mayRepeat, len(upstream.sent), err)
		}
	}
}

func TestDependencyGivesUpAtItsDeadline(t *testing.T) {
	for name, c := range map[string]struct {
		deadline time.Duration
		headers  map[string]string
	}{
		"backoff": {50 * time.Millisecond, nil},
		// The next attempt would have time, but not after the wait that was asked for.
		"retry-after": {5 * time.Second, map[string]string{"retry-after": "60"}},
	} {
		t.Run(name, func(t *testing.T) {
			upstream := &scripted{answers: []gojobkit.Response{{Status: 429, Headers: c.headers}}}
			spec := DependencySpec{Attempt: time.Second, Deadline: c.deadline, Attempts: 9}
			_, err := open(t, spec, upstream).Do(context.Background(), Request{Method: http.MethodGet, Path: "/x"})
			if reasonOf(err) != "UNAVAILABLE STORAGE_UNAVAILABLE" || len(upstream.sent) != 1 {
				t.Errorf("%d attempts, error %v", len(upstream.sent), err)
			}
		})
	}
}

func TestDependencyRefusesAnAnswerOverTheLimit(t *testing.T) {
	upstream := &scripted{answers: []gojobkit.Response{{Status: 200, Body: []byte("12345")}}}
	_, err := open(t, limits, upstream).Do(context.Background(), Request{Method: http.MethodGet, Path: "/x", Limit: 4})
	if reasonOf(err) != "INTERNAL STORAGE_ANSWER_TOO_LARGE" {
		t.Errorf("error %v", err)
	}
}

func TestOpenReadsTheOriginAndTheTimeScale(t *testing.T) {
	spec := DependencySpec{ID: "storage", OriginVariable: "STORAGE_ORIGIN", Attempt: time.Second, Deadline: time.Minute}
	if dependency, err := spec.Open(""); dependency != nil || err != nil {
		t.Errorf("without an origin: %v, %v", dependency, err)
	}
	t.Setenv("STORAGE_ORIGIN", "https://storage.example.com/path")
	if _, err := spec.Open(""); err == nil || !strings.Contains(err.Error(), "STORAGE_ORIGIN") {
		t.Errorf("an origin with a path: %v", err)
	}
	t.Setenv("STORAGE_ORIGIN", "http://127.0.0.1:8080")
	t.Setenv("SERVICE_TIME_SCALE", "0.01")
	dependency, err := spec.Open("")
	if err != nil || dependency.spec.Attempt != time.Second || dependency.spec.Deadline != 1590*time.Millisecond {
		t.Errorf("scaled: %+v, %v", dependency, err)
	}
	for _, scale := range []string{"0", "2", "-1", "x", "NaN"} {
		t.Setenv("SERVICE_TIME_SCALE", scale)
		if _, err := spec.Open(""); err == nil {
			t.Errorf("scale %q was taken", scale)
		}
	}
}

func TestTheStorageClientKeepsTheDeclaredLimits(t *testing.T) {
	spec := DependencySpec{ID: "storage", OriginVariable: "STORAGE_ORIGIN", Attempt: time.Minute, Deadline: 100 * time.Second, Attempts: 4}
	silent := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { <-silent }))
	defer server.Close()
	defer close(silent)
	t.Setenv("STORAGE_ORIGIN", server.URL+"/")
	t.Setenv("SERVICE_TIME_SCALE", "0.001")
	calls := 0
	storage, err := spec.OpenObjects("sto_key", func(_ DependencySpec, send gojobkit.Transport) gojobkit.Transport {
		return func(request gojobkit.RequestSpec) gojobkit.Response { calls++; return send(request) }
	})
	if err != nil || storage.Timeout != 1059*time.Millisecond || storage.Deadline != 1099*time.Millisecond || storage.Attempts != 4 {
		t.Fatalf("%+v, %v", storage, err)
	}
	if _, err := storage.Keys("backups/"); err == nil || err.Error() != "storage_unreachable" || calls != 1 {
		t.Errorf("%v after %d calls", err, calls)
	}
	// Prove the total deadline cuts the retry wait short, independently of the machine's load.
	synctest.Test(t, func(t *testing.T) {
		attempts := 0
		storage.Transport = func(request gojobkit.RequestSpec) gojobkit.Response {
			attempts++
			time.Sleep(request.Timeout)
			return gojobkit.Response{}
		}
		started := time.Now()
		_, err := storage.Keys("backups/")
		if elapsed := time.Since(started); err == nil || attempts != 1 || elapsed != storage.Deadline {
			t.Errorf("%v after %d attempts and %s", err, attempts, elapsed)
		}
	})
	t.Setenv("STORAGE_ORIGIN", "")
	if _, err := spec.OpenObjects("sto_key"); err == nil {
		t.Error("Storage without an origin was opened")
	}
}
