package goservice

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	runtimev1 "github.com/ziyixi/todofy/proto/platform/runtime/v1"
)

var errUnknown = errors.New("a secret detail")

// echo serves one rpc that answers what it was asked, and one binary route.
func echo(t *testing.T, call func(context.Context, *runtimev1.GetWorkloadRequest) (*runtimev1.GetWorkloadRequest, error)) *httptest.Server {
	t.Helper()
	mux := NewMux(Options{
		Name: "Echo", Domain: "echo.example.com", ReasonPrefix: "ECHO_", MaxBodyBytes: 64,
		Authorize: func(r *http.Request) (context.Context, error) {
			if r.Header.Get("Authorization") != "Bearer token" {
				return nil, NewError(Unauthenticated, "ECHO_UNAUTHENTICATED", "Sign in")
			}
			return r.Context(), nil
		},
	})
	Unary(mux, "POST /echo", func() *runtimev1.GetWorkloadRequest { return new(runtimev1.GetWorkloadRequest) }, call)
	mux.Raw(RawRoute{
		Pattern: "PUT /raw", ContentType: "application/octet-stream", MaxBodyBytes: 4,
		Serve: func(_ context.Context, _ *http.Request, body []byte) (*Raw, error) { return &Raw{Body: body}, nil },
	})
	mux.Health("notes", func() (map[string]any, error) { return map[string]any{"status": "ok"}, nil })
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	return server
}

type answered struct {
	status int
	reason string
	body   string
	header http.Header
}

func send(t *testing.T, request *http.Request) answered {
	t.Helper()
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = response.Body.Close() }()
	raw, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	var body statusBody
	reason := ""
	if json.Unmarshal(raw, &body) == nil && len(body.Error.Details) == 1 {
		reason = body.Error.Details[0].Reason
	}
	return answered{status: response.StatusCode, reason: reason, body: string(raw), header: response.Header}
}

func ask(t *testing.T, method, url, contentType, body string) *http.Request {
	t.Helper()
	request, err := http.NewRequest(method, url, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Authorization", "Bearer token")
	request.Header.Set("Content-Type", contentType)
	return request
}

func same(_ context.Context, asked *runtimev1.GetWorkloadRequest) (*runtimev1.GetWorkloadRequest, error) {
	return asked, nil
}

func TestUnaryAnswersWireJSON(t *testing.T) {
	server := echo(t, same)
	answer := send(t, ask(t, "POST", server.URL+"/echo", "application/json; charset=utf-8", `{"name":"workloads/a"}`))
	if answer.status != 200 || answer.body != `{"name":"workloads/a"}` {
		t.Errorf("answered %+v", answer)
	}
	if answer.header.Get("Cache-Control") != "no-store" || answer.header.Get("X-Content-Type-Options") != "nosniff" {
		t.Errorf("headers %v", answer.header)
	}
}

func TestMuxRefusesBeforeTheHandler(t *testing.T) {
	server := echo(t, func(context.Context, *runtimev1.GetWorkloadRequest) (*runtimev1.GetWorkloadRequest, error) {
		t.Error("the handler ran")
		return nil, errUnknown
	})
	stranger := ask(t, "POST", server.URL+"/echo", "application/json", `{"name":"workloads/a"}`)
	stranger.Header.Del("Authorization")
	raw := ask(t, "PUT", server.URL+"/raw", "application/octet-stream", "12345")
	raw.Header.Del("Authorization")
	cases := []struct {
		reason  string
		request *http.Request
		status  int
	}{
		{"ECHO_UNAUTHENTICATED", stranger, 401},
		{"ECHO_UNAUTHENTICATED", raw, 401},
		{"ECHO_INVALID_CONTENT_TYPE", ask(t, "POST", server.URL+"/echo", "text/plain", "{}"), 400},
		{"ECHO_INVALID_REQUEST", ask(t, "POST", server.URL+"/echo", "application/json", "{"), 400},
		{"ECHO_INVALID_REQUEST", ask(t, "POST", server.URL+"/echo?name=a", "application/json", "{}"), 400},
		{"ECHO_BODY_TOO_LARGE", ask(t, "PUT", server.URL+"/raw", "application/octet-stream", "12345"), 400},
	}
	for _, c := range cases {
		if answer := send(t, c.request); answer.status != c.status || answer.reason != c.reason {
			t.Errorf("%s: answered %+v", c.reason, answer)
		}
	}
}

func TestUnknownErrorsStayInside(t *testing.T) {
	server := echo(t, func(context.Context, *runtimev1.GetWorkloadRequest) (*runtimev1.GetWorkloadRequest, error) {
		return nil, errUnknown
	})
	answer := send(t, ask(t, "POST", server.URL+"/echo", "application/json", `{"name":"workloads/a"}`))
	if answer.status != 500 || answer.reason != "ECHO_INTERNAL_ERROR" || strings.Contains(answer.body, "secret") {
		t.Errorf("answered %+v", answer)
	}
}

func TestRawAndHealth(t *testing.T) {
	t.Setenv("NOTES_RELEASE_REQUEST_ID", "request-1")
	server := echo(t, same)
	raw := send(t, ask(t, "PUT", server.URL+"/raw", "application/octet-stream", "1234"))
	if raw.status != 200 || raw.body != "1234" || raw.header.Get("Content-Type") != "application/octet-stream" {
		t.Errorf("raw %+v", raw)
	}
	request := ask(t, "GET", server.URL+"/healthz", "", "")
	request.Header.Del("Authorization")
	// Which release is running, whatever the facts say.
	want := `{"release_request_id":"request-1","service":"notes","source_sha":null,"status":"ok"}`
	if health := send(t, request); health.status != 200 || health.body != want {
		t.Errorf("health %+v", health)
	}
}

func TestCodesHaveTheirHTTPStatus(t *testing.T) {
	for code, status := range map[Code]int{Unavailable: 503, Aborted: 409, FailedPrecondition: 400, "NEW": 500} {
		if got := code.HTTPStatus(); got != status {
			t.Errorf("%s is %d", code, got)
		}
	}
}

func TestServeFinishesTheRequestUnderWayWhenItIsStopped(t *testing.T) {
	free, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := free.Addr().(*net.TCPAddr).Port
	_ = free.Close()
	entered, release, ended := make(chan struct{}), make(chan struct{}), make(chan error, 1)
	slow := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		close(entered)
		<-release
		_, _ = w.Write([]byte("the whole answer"))
	})
	go func() { ended <- Serve(Listener{Port: port, Handler: slow}) }()
	answer := make(chan string, 1)
	go func() {
		url := fmt.Sprintf("http://127.0.0.1:%d/", port)
		var response *http.Response
		err := errUnknown
		for range 200 {
			if response, err = http.Get(url); err == nil {
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
		if err != nil {
			answer <- err.Error()
			return
		}
		defer func() { _ = response.Body.Close() }()
		body, err := io.ReadAll(response.Body)
		if err != nil {
			answer <- err.Error()
			return
		}
		answer <- string(body)
	}()
	within := time.After(10 * time.Second)
	select {
	case <-entered:
	case <-within:
		t.Fatal("no request reached the service")
	}
	// The request is under way, so Serve listens for the signal already.
	if err := syscall.Kill(syscall.Getpid(), syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-ended:
		t.Fatalf("the service ended with a request under way: %v", err)
	case <-time.After(200 * time.Millisecond):
	}
	close(release)
	select {
	case got := <-answer:
		if got != "the whole answer" {
			t.Errorf("answered %q", got)
		}
	case <-within:
		t.Fatal("the request got no answer")
	}
	select {
	case err := <-ended:
		if err != nil {
			t.Errorf("a stopped service ended with %v", err)
		}
	case <-within:
		t.Fatal("a stopped service goes on")
	}
}

func TestServeEndsWithTheListenerThatFailed(t *testing.T) {
	taken, err := net.Listen("tcp", "0.0.0.0:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = taken.Close() }()
	ended := make(chan error, 1)
	go func() {
		ended <- Serve(Listener{Port: 0, Handler: http.NotFoundHandler()}, Listener{Port: taken.Addr().(*net.TCPAddr).Port})
	}()
	select {
	case err := <-ended:
		if err == nil {
			t.Error("a service without one of its ports ended as if it had been stopped")
		}
	case <-time.After(10 * time.Second):
		t.Error("a service without one of its ports goes on")
	}
}

func TestServeDrainsAnActiveRequestOnTermination(t *testing.T) {
	// Signal just the child. A missing signal handler must not stop the rest of the tests.
	if os.Getenv("SERVICE_DRAIN_CHILD") == "" {
		ctx, cancel := context.WithTimeout(t.Context(), shutdownGrace)
		defer cancel()
		cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestServeDrainsAnActiveRequestOnTermination$")
		cmd.Env = append(os.Environ(), "SERVICE_DRAIN_CHILD=1")
		if output, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("drain: %v\n%s", err, output)
		}
		return
	}

	probe, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := probe.Addr().(*net.TCPAddr).Port
	if err := probe.Close(); err != nil {
		t.Fatal(err)
	}
	addr := net.JoinHostPort("127.0.0.1", strconv.Itoa(port))
	ended := make(chan error, 1)
	handler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if err := syscall.Kill(syscall.Getpid(), syscall.SIGTERM); err != nil {
			t.Error(err)
			return
		}
		// Shutdown first closes the listening socket, keeping this request open until we answer.
		for {
			conn, err := net.Dial("tcp", addr)
			if err != nil {
				break
			}
			_ = conn.Close()
			time.Sleep(time.Millisecond)
		}
		_, _ = io.WriteString(w, "finished")
	})
	go func() { ended <- Serve(Listener{Port: port, Handler: handler}) }()
	for {
		response, err := http.Get("http://" + addr + "/")
		if errors.Is(err, syscall.ECONNREFUSED) {
			select {
			case err := <-ended:
				t.Fatalf("listener failed: %v", err)
			case <-time.After(time.Millisecond):
				continue
			}
		}
		if err != nil {
			t.Fatal(err)
		}
		body, err := io.ReadAll(response.Body)
		_ = response.Body.Close()
		if err != nil || string(body) != "finished" {
			t.Fatalf("unfinished request: %q, %v", body, err)
		}
		break
	}
	if err := <-ended; err != nil {
		t.Fatal(err)
	}
}
