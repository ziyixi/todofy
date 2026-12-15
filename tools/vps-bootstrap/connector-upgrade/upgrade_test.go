package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const rootNonce = "a1b2c3d4e5f60718293a4b5c6d7e8f90"

var start = time.Date(2026, 12, 15, 0, 0, 0, 0, time.UTC)

func build(version string) []byte { return []byte("synthetic cloudflared " + version) }

type testClock struct {
	now     time.Duration
	slept   time.Duration
	onSleep func()
}

func (c *testClock) Now() time.Time { return start.Add(c.now) }
func (c *testClock) Sleep(d time.Duration) {
	c.now += d
	c.slept += d
	if c.onSleep != nil {
		c.onSleep()
	}
}

// host is a synthetic connector directory and control directory, with systemd, the slots' answers and the download
// faked. A slot answers healthy when its unit runs and its binary is not one of `weak` (one HA connection).
type host struct {
	t        *testing.T
	base     string
	control  string
	units    map[string]*unitState
	calls    []string
	weak     map[string]bool
	builds   map[string][]byte
	fetched  []string
	statuses []string
	clock    *testClock
	confirm  bool
}

type unitState struct{ enabled, active bool }

func (h *host) Run(verb, unit string) error {
	h.calls = append(h.calls, verb+" "+unit)
	state := h.unit(unit)
	switch verb {
	case "start":
		state.active = true
	case "stop":
		state.active = false
	case "enable":
		state.enabled = true
	case "disable":
		state.enabled = false
	}
	return nil
}

func (h *host) Active(unit string) bool { return h.unit(unit).active }

func (h *host) unit(name string) *unitState {
	if h.units[name] == nil {
		h.units[name] = &unitState{}
	}
	return h.units[name]
}

func (h *host) Get(url string) (int, string) {
	slot := "a"
	if strings.Contains(url, ":2002/") {
		slot = "b"
	}
	if strings.HasSuffix(url, "/ready") {
		return 200, ""
	}
	content, _ := os.ReadFile(filepath.Join(h.base, "slots", slot, "cloudflared"))
	if h.weak[string(content)] {
		return 200, "cloudflared_tunnel_ha_connections 1\n"
	}
	return 200, "cloudflared_tunnel_ha_connections 4\n"
}

func (h *host) Fetch(version string) (io.ReadCloser, error) {
	h.fetched = append(h.fetched, version)
	h.statuses = append(h.statuses, h.status())
	content, ok := h.builds[version]
	if !ok {
		return nil, errors.New("not found")
	}
	return io.NopCloser(bytes.NewReader(content)), nil
}

func (h *host) status() string {
	raw, _ := os.ReadFile(filepath.Join(h.control, "status", "status.json"))
	return string(raw)
}

func newHost(t *testing.T) *host {
	t.Helper()
	root := t.TempDir()
	h := &host{
		t:       t,
		base:    filepath.Join(root, "libexec"),
		control: filepath.Join(root, "connector-upgrade"),
		units:   map[string]*unitState{},
		weak:    map[string]bool{},
		builds:  map[string][]byte{},
		clock:   &testClock{},
		confirm: true,
	}
	for _, dir := range []string{"slots/a", "slots/b"} {
		h.mkdir(filepath.Join(h.base, dir))
	}
	for _, dir := range []string{"request", "status", "state"} {
		h.mkdir(filepath.Join(h.control, dir))
	}
	for _, version := range []string{"2026.7.1", "2026.8.2", "2026.9.1", "2026.10.1"} {
		h.builds[version] = build(version)
	}
	// The daemon: once the status asks for confirmation, it writes the request back with the root nonce.
	h.clock.onSleep = func() {
		status, err := ParseStatus([]byte(h.status()))
		if err != nil || status.Phase != PhaseConfirming {
			return
		}
		h.statuses = append(h.statuses, h.status())
		if h.confirm {
			request, _ := ParseRequest(h.read(filepath.Join(h.control, "request", "request.json")))
			request.Confirm = status.RootNonce
			h.write(filepath.Join(h.control, "request", "request.json"), Encode(request), 0o600)
		}
	}
	return h
}

func (h *host) mkdir(path string) {
	if err := os.MkdirAll(path, 0o755); err != nil {
		h.t.Fatal(err)
	}
}

func (h *host) write(path string, content []byte, mode os.FileMode) {
	if err := WriteAtomic(path, content, mode); err != nil {
		h.t.Fatal(err)
	}
}

func (h *host) read(path string) []byte {
	raw, err := os.ReadFile(path)
	if err != nil {
		h.t.Fatal(err)
	}
	return raw
}

// installed is the host an install or converge leaves: `version` active in `slot` and committed.
func (h *host) installed(slot, version string) {
	h.write(filepath.Join(h.base, "slots", slot, "cloudflared"), build(version), 0o755)
	h.write(filepath.Join(h.base, "cloudflared"), build(version), 0o755)
	h.write(filepath.Join(h.base, "active-slot"), []byte(slot+"\n"), 0o644)
	h.write(filepath.Join(h.control, "state", "committed.json"), Encode(History{}.With(h.build(version))), 0o600)
	*h.unit(SlotUnit(slot)) = unitState{enabled: true, active: true}
}

func (h *host) build(version string) Build {
	return Build{SHA256: FileSHA256Bytes(build(version)), Version: version}
}

// request writes the fixture's request (its id and nonce) for version.
func (h *host) request(version string, id string) {
	request, err := ParseRequest(fixture(h.t, "request.json"))
	if err != nil {
		h.t.Fatal(err)
	}
	request.Version, request.SHA256 = version, FileSHA256Bytes(build(version))
	if id != "" {
		request.RequestID = id
	}
	h.write(filepath.Join(h.control, "request", "request.json"), Encode(request), 0o600)
}

func (h *host) run() Status {
	upgrader := &Upgrader{
		Config: Config{
			Base:           h.base,
			Control:        h.control,
			RequestUID:     os.Getuid(),
			RequestLimit:   1024,
			ReadyTimeout:   5 * time.Second,
			Poll:           time.Second,
			MinConnections: 2,
			ConfirmTimeout: 60 * time.Second,
			Deadline:       420 * time.Second,
			MaxAttempts:    3,
		},
		Units: h,
		Probe: h,
		Fetch: h,
		Clock: h.clock,
		Nonce: func() string { return rootNonce },
	}
	return upgrader.Run()
}

func (h *host) slot(slot string) string {
	raw, err := os.ReadFile(filepath.Join(h.base, "slots", slot, "cloudflared"))
	if err != nil {
		return ""
	}
	return string(raw)
}

func (h *host) assertState(t *testing.T, active string, units map[string]unitState) {
	t.Helper()
	if got := strings.TrimSpace(string(h.read(filepath.Join(h.base, "active-slot")))); got != active {
		t.Errorf("active slot %s, want %s", got, active)
	}
	if got := string(h.read(filepath.Join(h.base, "cloudflared"))); got != h.slot(active) {
		t.Errorf("compatibility copy %q, active slot has %q", got, h.slot(active))
	}
	for name, want := range units {
		if got := *h.unit(name); got != want {
			t.Errorf("%s: %+v, want %+v", name, got, want)
		}
	}
	for _, slot := range []string{"a", "b"} {
		if exists(filepath.Join(h.base, "slots", slot, "cloudflared.previous")) {
			t.Errorf("slot %s keeps a previous binary after the run", slot)
		}
	}
}

func FileSHA256Bytes(content []byte) string {
	digest := sha256.Sum256(content)
	return hex.EncodeToString(digest[:])
}

func TestConfirmedUpgradeCommitsAndKeepsThePreviousBuild(t *testing.T) {
	h := newHost(t)
	h.installed("a", "2026.8.2")
	h.write(filepath.Join(h.base, "slots", "b", "cloudflared"), build("2026.7.1"), 0o755)
	h.request("2026.9.1", "")
	status := h.run()
	if got := Encode(status); !bytes.Equal(got, fixture(t, "status-committed.json")) {
		t.Fatalf("status %s", got)
	}
	if got := h.status(); got != string(fixture(t, "status-committed.json")) {
		t.Fatalf("status file %s", got)
	}
	// The daemon saw each phase as the contract's fixtures have it.
	if len(h.statuses) < 2 || h.statuses[0] != string(fixture(t, "status-staging.json")) ||
		h.statuses[1] != string(fixture(t, "status-confirming.json")) {
		t.Fatalf("phases %q", h.statuses)
	}
	h.assertState(t, "b", map[string]unitState{
		SlotUnit("a"): {enabled: false, active: false},
		SlotUnit("b"): {enabled: true, active: true},
	})
	if h.slot("b") != string(build("2026.9.1")) || h.slot("a") != string(build("2026.8.2")) {
		t.Fatalf("slots %q %q: the previous good build stays in slot a", h.slot("a"), h.slot("b"))
	}
	if got := h.read(filepath.Join(h.control, "state", "committed.json")); !bytes.Equal(got, fixture(t, "committed.json")) {
		t.Fatalf("history %s", got)
	}
	// New connection first: b passed the gate while a ran, a stopped before the confirmation, b enabled after it.
	want := []string{
		"start cloudflared-platform@b.service",
		"stop cloudflared-platform@a.service",
		"enable cloudflared-platform@b.service",
		"disable cloudflared-platform@a.service",
	}
	if strings.Join(h.calls, "|") != strings.Join(want, "|") {
		t.Fatalf("calls %q", h.calls)
	}
}

func TestUnconfirmedSwitchGoesBackWithoutSpendingAnAttempt(t *testing.T) {
	h := newHost(t)
	h.confirm = false
	h.installed("a", "2026.8.2")
	h.write(filepath.Join(h.base, "slots", "b", "cloudflared"), build("2026.7.1"), 0o755)
	h.request("2026.9.1", "")
	status := h.run()
	if status.State != StateRolledBack || status.Code != "UNCONFIRMED" || status.Attempts != 0 {
		t.Fatalf("status %+v", status)
	}
	h.assertState(t, "a", map[string]unitState{
		SlotUnit("a"): {enabled: true, active: true},
		SlotUnit("b"): {enabled: false, active: false},
	})
	// The slot gets back the build it had; the active build was never touched.
	if h.slot("b") != string(build("2026.7.1")) || h.slot("a") != string(build("2026.8.2")) {
		t.Fatalf("slots %q %q", h.slot("a"), h.slot("b"))
	}
	if h.clock.now > 420*time.Second {
		t.Fatalf("ran %v, past its deadline", h.clock.now)
	}
	// A later request for the same build (the next release) may try again.
	h.confirm = true
	h.request("2026.9.1", "6f9a7c3e-2b1d-5e8f-9a4b-000000000002")
	if status := h.run(); status.State != StateCommitted || status.Code != "SWITCHED" {
		t.Fatalf("retry %+v", status)
	}
}

func TestHealthGateRollbackSpendsTheBuildsAttempts(t *testing.T) {
	h := newHost(t)
	h.installed("a", "2026.8.2")
	h.weak[string(build("2026.9.1"))] = true
	h.request("2026.9.1", "")
	status := h.run()
	if got := Encode(status); !bytes.Equal(got, fixture(t, "status-rolled-back.json")) {
		t.Fatalf("status %s", got)
	}
	h.assertState(t, "a", map[string]unitState{
		SlotUnit("a"): {enabled: true, active: true},
		SlotUnit("b"): {enabled: false, active: false},
	})
	if h.slot("b") != "" {
		t.Fatalf("slot b had no build and keeps none: %q", h.slot("b"))
	}
	for attempt := 2; attempt <= 3; attempt++ {
		h.request("2026.9.1", fmt.Sprintf("6f9a7c3e-2b1d-5e8f-9a4b-00000000000%d", attempt))
		if status := h.run(); status.Attempts != attempt || status.State != StateRolledBack {
			t.Fatalf("attempt %d: %+v", attempt, status)
		}
	}
	h.request("2026.9.1", "6f9a7c3e-2b1d-5e8f-9a4b-000000000009")
	fetched := len(h.fetched)
	if status := h.run(); status.State != StateRefused || status.Code != "ATTEMPTS_EXHAUSTED" {
		t.Fatalf("budget %+v", status)
	}
	if len(h.fetched) != fetched {
		t.Fatal("an exhausted build is not downloaded again")
	}
	// A newer build has its own budget.
	h.request("2026.10.1", "6f9a7c3e-2b1d-5e8f-9a4b-00000000000a")
	if status := h.run(); status.State != StateCommitted {
		t.Fatalf("newer build %+v", status)
	}
}

func TestDowngradesAndConflictingBuildsAreRefused(t *testing.T) {
	h := newHost(t)
	h.installed("a", "2026.8.2")
	h.request("2026.7.1", "")
	if got := Encode(h.run()); !bytes.Equal(got, fixture(t, "status-refused.json")) {
		t.Fatalf("downgrade %s", got)
	}
	request, _ := ParseRequest(fixture(t, "request.json"))
	request.RequestID, request.Version = "6f9a7c3e-2b1d-5e8f-9a4b-000000000002", "2026.8.2"
	h.write(filepath.Join(h.control, "request", "request.json"), Encode(request), 0o600)
	if status := h.run(); status.State != StateRefused || status.Code != "SHA_CONFLICT" {
		t.Fatalf("same version, another build: %+v", status)
	}
	if len(h.fetched) != 0 || len(h.calls) != 0 {
		t.Fatalf("a refusal touched the host: %q %q", h.fetched, h.calls)
	}
}

func TestRepeatedRequestsAnswerTheSameAndTheActiveBuildIsANoop(t *testing.T) {
	h := newHost(t)
	h.installed("a", "2026.8.2")
	h.request("2026.9.1", "")
	first := h.run()
	calls := len(h.calls)
	// The daemon restarted and wrote the same request again: the recorded answer, nothing run.
	h.request("2026.9.1", "")
	if again := h.run(); again != first || len(h.calls) != calls || len(h.fetched) != 1 {
		t.Fatalf("replay %+v (%d calls)", again, len(h.calls))
	}
	// A new request for the build already active only says so.
	h.request("2026.9.1", "6f9a7c3e-2b1d-5e8f-9a4b-000000000002")
	if status := h.run(); status.State != StateCommitted || status.Code != "ALREADY_ACTIVE" || len(h.calls) != calls {
		t.Fatalf("noop %+v", status)
	}
}

func TestAFirstRequestSeedsAnEmptyHistory(t *testing.T) {
	h := newHost(t)
	h.installed("a", "2026.8.2")
	if err := os.Remove(filepath.Join(h.control, "state", "committed.json")); err != nil {
		t.Fatal(err)
	}
	h.request("2026.8.2", "")
	if status := h.run(); status.Code != "ALREADY_ACTIVE" || status.CommittedVersion != "2026.8.2" {
		t.Fatalf("seed %+v", status)
	}
	history, err := loadHistory(filepath.Join(h.control, "state", "committed.json"))
	if last, _ := history.Last(); err != nil || last.Version != "2026.8.2" {
		t.Fatalf("history %+v %v", history, err)
	}
}

func TestBadDownloadsAndUnsafeRequestsChangeNothing(t *testing.T) {
	h := newHost(t)
	h.installed("a", "2026.8.2")
	h.write(filepath.Join(h.base, "slots", "b", "cloudflared"), build("2026.7.1"), 0o755)
	h.builds["2026.9.1"] = []byte("not the pinned build")
	h.request("2026.9.1", "")
	if status := h.run(); status.State != StateFailed || status.Code != "CHECKSUM_MISMATCH" {
		t.Fatalf("checksum %+v", status)
	}
	if h.slot("b") != string(build("2026.7.1")) || len(h.calls) != 0 {
		t.Fatalf("slot b %q, calls %q", h.slot("b"), h.calls)
	}
	path := filepath.Join(h.control, "request", "request.json")
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(h.control, "state", "committed.json"), path); err != nil {
		t.Fatal(err)
	}
	if status := h.run(); status.State != StateRefused || status.Code != "REQUEST_UNSAFE" || status.RequestID != "" {
		t.Fatalf("symlink %+v", status)
	}
	h.write(path, bytes.Repeat([]byte(" "), 2048), 0o600)
	if status := h.run(); status.Code != "REQUEST_TOO_LARGE" {
		t.Fatalf("oversize %+v", status)
	}
	if len(h.calls) != 0 {
		t.Fatalf("calls %q", h.calls)
	}
}

func TestANewerRequestEndsTheWaitForConfirmation(t *testing.T) {
	h := newHost(t)
	h.installed("a", "2026.8.2")
	h.request("2026.9.1", "")
	h.clock.onSleep = func() {
		if status, err := ParseStatus([]byte(h.status())); err == nil && status.Phase == PhaseConfirming {
			h.request("2026.10.1", "6f9a7c3e-2b1d-5e8f-9a4b-000000000002")
		}
	}
	if status := h.run(); status.State != StateRolledBack || status.Code != "UNCONFIRMED" {
		t.Fatalf("superseded %+v", status)
	}
	h.assertState(t, "a", nil)
}

func TestAnInterruptedRunIsUndoneOrFinishedFirst(t *testing.T) {
	for _, phase := range []string{PhaseStaging, PhaseGating, PhaseConfirming, PhaseCommitting} {
		t.Run(phase, func(t *testing.T) {
			h := newHost(t)
			h.installed("a", "2026.8.2")
			// The run had moved slot b's build aside and staged the candidate, then stopped (a reboot, a timeout).
			h.write(filepath.Join(h.base, "slots", "b", "cloudflared.previous"), build("2026.7.1"), 0o755)
			h.write(filepath.Join(h.base, "slots", "b", "cloudflared"), build("2026.9.1"), 0o755)
			request, _ := ParseRequest(fixture(t, "request.json"))
			pending := runState{Pending: &pendingRun{Phase: phase, Previous: "a", Request: request, Target: "b"}}
			if err := saveState(filepath.Join(h.control, "state", "run.json"), pending); err != nil {
				t.Fatal(err)
			}
			h.request("2026.9.1", "")
			status := h.run()
			if phase == PhaseCommitting {
				if status.State != StateCommitted || status.Code != "SWITCHED" {
					t.Fatalf("finished %+v", status)
				}
				h.assertState(t, "b", map[string]unitState{SlotUnit("b"): {enabled: true, active: true}})
				return
			}
			if status.State != StateRolledBack || status.Code != "INTERRUPTED" {
				t.Fatalf("undone %+v", status)
			}
			h.assertState(t, "a", map[string]unitState{
				SlotUnit("a"): {enabled: true, active: true},
				SlotUnit("b"): {enabled: false, active: false},
			})
			if h.slot("b") != string(build("2026.7.1")) {
				t.Fatalf("slot b %q", h.slot("b"))
			}
		})
	}
}
