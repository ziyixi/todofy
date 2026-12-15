package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
)

// Shared test helpers: the contract's fixtures, read in place (go test) or from Bazel's runfiles.

// fixturesRead are the fixtures this run has read, for TestMain's check that every fixture is some test's input.
var fixturesRead sync.Map

// TestMain runs the tests; a whole run (no -run, -skip or -fuzz) then fails if a fixture went unread, so a fixture
// that no test consumes cannot sit in the contract.
func TestMain(m *testing.M) {
	flag.Parse()
	code := m.Run()
	if code == 0 && wholeRun() {
		if unread := unreadFixtures(); len(unread) > 0 {
			fmt.Fprintf(os.Stderr, "fixtures no test read: %v\n", unread)
			code = 1
		}
	}
	os.Exit(code)
}

// wholeRun reports whether this run runs every test.
func wholeRun() bool {
	for _, name := range []string{"test.run", "test.skip", "test.fuzz", "test.list"} {
		if value := flag.Lookup(name); value != nil && value.Value.String() != "" {
			return false
		}
	}
	return true
}

// unreadFixtures are the fixtures in the directory that no test read.
func unreadFixtures() []string {
	entries, err := os.ReadDir(fixturePath())
	if err != nil {
		return []string{err.Error()}
	}
	var unread []string
	for _, entry := range entries {
		if _, ok := fixturesRead.Load(entry.Name()); !ok {
			unread = append(unread, entry.Name())
		}
	}
	return slices.Sorted(slices.Values(unread))
}

// fixtureDir is contracts/host-converge-v1/fixtures.
func fixtureDir(t testing.TB) string {
	t.Helper()
	return fixturePath()
}

func fixturePath() string {
	path := os.Getenv("HOST_CONVERGE_FIXTURES")
	if path == "" {
		return filepath.Join("..", "..", "..", "contracts", "host-converge-v1", "fixtures")
	}
	if !filepath.IsAbs(path) && os.Getenv("TEST_SRCDIR") != "" {
		path = filepath.Join(os.Getenv("TEST_SRCDIR"), os.Getenv("TEST_WORKSPACE"), path)
	}
	return filepath.Dir(path)
}

// fixtureBytes reads one fixture.
func fixtureBytes(t testing.TB, name string) []byte {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(fixtureDir(t), name))
	if err != nil {
		t.Fatalf("fixture %s: %v", name, err)
	}
	fixturesRead.Store(name, true)
	return raw
}

// fixtureJSON decodes one fixture into value.
func fixtureJSON(t testing.TB, name string, value any) {
	t.Helper()
	if err := json.Unmarshal(fixtureBytes(t, name), value); err != nil {
		t.Fatalf("fixture %s: %v", name, err)
	}
}

// want is the answer a case expects.
type want struct {
	Code   string `json:"code"`
	Detail string `json:"detail"`
}

// errorCode is the code and detail of err ("" for nil) for comparing with a case's want.
func errorCode(err error) want {
	if err == nil {
		return want{}
	}
	code, detail := codeOf(err)
	return want{Code: code, Detail: detail}
}

// testIDs are the test's own uid as root's and the daemon's user, and its own gid as both groups: every owner the
// agent sets is one the test can set without privileges.
func testIDs() IDs {
	uid, gid := os.Getuid(), os.Getgid()
	return IDs{Root: uid, Daemon: uid, RootGroup: gid, DaemonGroup: gid}
}

func TestProtocolMarker(t *testing.T) {
	if got := string(fixtureBytes(t, "protocol")); got != Protocol+"\n" {
		t.Fatalf("protocol marker %q", got)
	}
}

// Root's files and the daemon's are the fixtures' bytes when decoded into this package's types and encoded again:
// the types have exactly the contract's keys, in key order.
func TestFilesRoundTrip(t *testing.T) {
	cases := map[string]func() any{
		"armed.json":                  func() any { return &ArmMarker{} },
		"arm.json":                    func() any { return &ArmReport{} },
		"arm-baseline.json":           func() any { return &ArmBaseline{} },
		"arm-refusal.json":            func() any { return &ArmRefusal{} },
		"echo.json":                   func() any { return &Echo{} },
		"installed.json":              func() any { return &Installed{} },
		"policy-drill-test.json":      func() any { return &Policy{} },
		"policy-production-test.json": func() any { return &Policy{} },
		"request.json":                func() any { return &Request{} },
		"sequence.json":               func() any { return &Sequence{} },
	}
	statuses, err := filepath.Glob(filepath.Join(fixtureDir(t), "status-*.json"))
	if err != nil || len(statuses) < 10 {
		t.Fatalf("status fixtures: %v %d", err, len(statuses))
	}
	for _, path := range statuses {
		cases[filepath.Base(path)] = func() any { return &Status{} }
	}
	for name, make := range cases {
		t.Run(name, func(t *testing.T) {
			raw := fixtureBytes(t, name)
			value := make()
			if err := decodeOne(raw, value, true); err != nil {
				t.Fatalf("decode: %v", err)
			}
			if got := Encode(value); !bytes.Equal(got, raw) {
				t.Fatalf("encoded\n%s\nwant\n%s", got, raw)
			}
		})
	}
}

// The intent fixture is its own canonical bytes (no trailing newline), and the request carries exactly those bytes.
func TestIntentFixture(t *testing.T) {
	raw := fixtureBytes(t, "intent.json")
	var intent Intent
	if err := decodeOne(raw, &intent, true); err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(intent)
	if err != nil || !bytes.Equal(encoded, raw) {
		t.Fatalf("intent is not canonical: %s", encoded)
	}
	var request Request
	fixtureJSON(t, "request.json", &request)
	if request.Intent != string(raw) || !requestIDPattern.MatchString(request.RequestID) {
		t.Fatal("request does not carry the intent")
	}
	var echo Echo
	fixtureJSON(t, "echo.json", &echo)
	if echo.RequestID != request.RequestID || !noncePattern.MatchString(echo.Nonce) {
		t.Fatal("echo does not answer the request")
	}
}

// Every status fixture is one of the contract's states, with a code exactly when the state is final, and that code
// published with its state.
func TestStatusFixtures(t *testing.T) {
	intermediate := map[string]bool{StateReceived: true, StateEchoing: true, StateConverging: true, StateConfirming: true}
	statuses, _ := filepath.Glob(filepath.Join(fixtureDir(t), "status-*.json"))
	for _, path := range statuses {
		var status Status
		fixtureJSON(t, filepath.Base(path), &status)
		name := strings.TrimSuffix(filepath.Base(path), ".json")
		switch {
		case intermediate[status.State] && status.Code != "":
			t.Errorf("%s: intermediate state with a code", name)
		case !intermediate[status.State] && StateOf(status.Code) != status.State:
			t.Errorf("%s: %s published as %s", name, status.Code, status.State)
		case status.Lockout != "" && ClassOf(status.Lockout) != ClassLockout:
			t.Errorf("%s: lockout %s", name, status.Lockout)
		}
	}
}

// The layout's paths are where the contract puts them.
func TestPathsUnder(t *testing.T) {
	paths := PathsUnder("/host")
	for got, want := range map[string]string{
		paths.Status:        "/host/var/lib/personal-cloud/host-converge/status/status.json",
		paths.Marker:        "/host/var/lib/personal-cloud/host-converge/status/protocol",
		paths.AgentState:    "/host/var/lib/personal-cloud/host-converge/state/agent.json",
		paths.Stage("x"):    "/host/var/lib/personal-cloud/host-converge/state/stage/x",
		paths.HostLock:      "/host/var/lib/personal-cloud/host.lock",
		paths.ConvergeState: "/host/var/lib/personal-cloud/converge",
		paths.AgentBinary:   "/host/usr/local/libexec/personal-cloud/host-agent",
		paths.AgentPolicy:   "/host/usr/local/libexec/personal-cloud/host-agent-policy.json",
	} {
		if got != want {
			t.Errorf("path %s, want %s", got, want)
		}
	}
	if layout := paths.Layout(HostIDs); len(layout) != 4 || layout[2].UID != DaemonUID || layout[3].GID != DaemonUID {
		t.Fatalf("layout %+v", layout)
	}
}
