package goservice

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRunFindsTheCommandAndKeepsItsExitCode(t *testing.T) {
	var got []string
	commands := Commands{
		"serve": Command(func(args []string) error { got = args; return nil }),
		"job":   func([]string) (int, error) { return 3, nil },
		"probe": Command(func([]string) error { return errors.New("not ready") }),
	}
	if code, err := run(commands, []string{"serve", "--port", "1"}, nil); code != 0 || err != nil || len(got) != 2 {
		t.Fatalf("serve: %d %v %v", code, err, got)
	}
	if code, err := run(commands, []string{"job"}, nil); code != 3 || err != nil {
		t.Fatalf("job: %d %v", code, err)
	}
	if _, err := run(commands, []string{"probe"}, nil); err == nil {
		t.Fatal("probe's error is lost")
	}
	for _, args := range [][]string{nil, {"rest"}} {
		if _, err := run(commands, args, nil); err == nil || !strings.Contains(err.Error(), "identity, job, probe, serve") {
			t.Fatalf("%v: %v", args, err)
		}
	}
}

func TestProbeAsksTheHealthPageAndAMuxWithoutCallersRefusesThem(t *testing.T) {
	var fault error
	mux := NewMux(Options{Name: "notes", Domain: "notes.example"})
	mux.Health("notes", func() (map[string]any, error) { return map[string]any{"ok": true}, fault })
	mux.Raw(RawRoute{Pattern: "GET /raw", Serve: func(context.Context, *http.Request, []byte) (*Raw, error) {
		t.Fatal("a caller nobody named got through")
		return nil, nil
	}})
	if err := Probe(mux); err != nil {
		t.Fatal(err)
	}
	fault = NewError(Unavailable, "NOT_READY", "not ready")
	if err := Probe(mux); err == nil || !strings.Contains(err.Error(), "503") {
		t.Fatalf("a failing health page: %v", err)
	}
	refused := httptest.NewRecorder()
	mux.ServeHTTP(refused, httptest.NewRequest(http.MethodGet, "/raw", http.NoBody))
	if refused.Code != http.StatusForbidden {
		t.Fatalf("no callers: %d", refused.Code)
	}
}

func TestIdentityIsWhatTheImageHolds(t *testing.T) {
	info := filepath.Join(t.TempDir(), "build-info.json")
	t.Setenv("SERVICE_BUILD_INFO", info)
	if _, err := run(nil, []string{"identity"}, nil); err == nil {
		t.Fatal("a program without an identity does not say so")
	}
	sha := strings.Repeat("a", 40)
	for content, want := range map[string]string{
		`{"source_sha":"` + sha + `"}`: sha, `{"source_sha":"HEAD"}`: "", `{"source_sha":1}`: "", "": "",
	} {
		if err := os.WriteFile(info, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		var out bytes.Buffer
		if _, err := run(nil, []string{"identity"}, &out); err != nil || out.String() != content {
			t.Fatalf("identity: %q %v", out.String(), err)
		}
		if got := SourceSHA(BuildInfoPath()); got != want {
			t.Fatalf("%s: %q", content, got)
		}
	}
}
