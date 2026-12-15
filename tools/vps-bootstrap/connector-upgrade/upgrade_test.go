package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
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
	// What each slot's process runs: the binary its unit found when it last started.
	running map[string][]byte
	// Slots whose process answers nothing (a unit restarting in a crash loop, which systemd reports as running).
	down map[string]bool
	// The shared host lock, its owner as the run checks it, converge's working directory, and whether another party
	// could take the lock at each systemctl call (it never may: the run holds it).
	lock, convergeState string
	lockUID             int
	lockFree            []bool
}

type unitState struct{ enabled, active bool }

func (h *host) Run(verb, unit string) error {
	h.calls = append(h.calls, verb+" "+unit)
	h.lockFree = append(h.lockFree, h.lockTakable())
	state := h.unit(unit)
	switch verb {
	case "start":
		if !state.active {
			h.started(unit)
		}
		state.active = true
	case "restart":
		h.started(unit)
		state.active = true
	case "stop":
		state.active = false
		delete(h.running, slotOf(unit))
	case "enable":
		state.enabled = true
	case "disable":
		state.enabled = false
	}
	return nil
}

func (h *host) Active(unit string) bool { return h.unit(unit).active }

// started is a slot's process starting: it runs the slot's binary as the file is now.
func (h *host) started(unit string) {
	content, _ := os.ReadFile(filepath.Join(h.base, "slots", slotOf(unit), "cloudflared"))
	h.running[slotOf(unit)] = content
}

func slotOf(unit string) string {
	return strings.TrimSuffix(strings.TrimPrefix(unit, "cloudflared-platform@"), ".service")
}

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
	if h.down[slot] {
		return 0, ""
	}
	if strings.HasSuffix(url, "/ready") {
		return 200, ""
	}
	content, ok := h.running[slot]
	if !ok {
		content, _ = os.ReadFile(filepath.Join(h.base, "slots", slot, "cloudflared"))
	}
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
		t:             t,
		base:          filepath.Join(root, "libexec"),
		control:       filepath.Join(root, "connector-upgrade"),
		units:         map[string]*unitState{},
		weak:          map[string]bool{},
		builds:        map[string][]byte{},
		clock:         &testClock{},
		confirm:       true,
		running:       map[string][]byte{},
		down:          map[string]bool{},
		lock:          filepath.Join(root, "host.lock"),
		convergeState: filepath.Join(root, "converge"),
		lockUID:       os.Getuid(),
	}
	h.write(h.lock, nil, 0o644)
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
	h.running[slot] = build(version)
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
			HostLock:       h.lock,
			LockUID:        h.lockUID,
			ConvergeState:  h.convergeState,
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
		"restart cloudflared-platform@b.service",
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

func TestATargetSlotLeftRunningNeverAnswersTheGateForTheNewBuild(t *testing.T) {
	h := newHost(t)
	h.installed("a", "2026.8.2")
	// Slot b still runs a healthy earlier build (a put-back whose stop failed); the requested build fails the gate.
	h.write(filepath.Join(h.base, "slots", "b", "cloudflared"), build("2026.7.1"), 0o755)
	h.Run("start", SlotUnit("b"))
	h.calls = nil
	h.weak[string(build("2026.9.1"))] = true
	h.request("2026.9.1", "")
	status := h.run()
	if status.State != StateRolledBack || status.Code != "HEALTH_INSUFFICIENT_CONNECTIONS" || status.Attempts != 1 {
		t.Fatalf("the gate saw slot b's earlier process: %+v", status)
	}
	if h.calls[0] != "stop cloudflared-platform@b.service" || h.calls[1] != "restart cloudflared-platform@b.service" {
		t.Fatalf("calls %q", h.calls)
	}
	h.assertState(t, "a", map[string]unitState{
		SlotUnit("a"): {enabled: true, active: true},
		SlotUnit("b"): {enabled: false, active: false},
	})
	if h.slot("b") != string(build("2026.7.1")) {
		t.Fatalf("slot b %q", h.slot("b"))
	}
	// A good build in a slot that ran before is committed only as the process that serves it.
	h.Run("start", SlotUnit("b"))
	h.request("2026.10.1", "6f9a7c3e-2b1d-5e8f-9a4b-000000000002")
	if status := h.run(); status.State != StateCommitted || string(h.running["b"]) != string(build("2026.10.1")) {
		t.Fatalf("committed %+v, slot b runs %q", status, h.running["b"])
	}
}

func TestATargetSlotServingAloneIsRefusedUntouched(t *testing.T) {
	// The marker names slot a, but only slot b serves: stopping b would leave no connector. Slot a is stopped, or
	// restarts in a crash loop: systemd reports it activating, which counts as running, but it answers nothing.
	for _, previous := range []string{"stopped", "crash_looping"} {
		t.Run(previous, func(t *testing.T) {
			h := newHost(t)
			h.installed("a", "2026.8.2")
			h.write(filepath.Join(h.base, "slots", "b", "cloudflared"), build("2026.7.1"), 0o755)
			if previous == "stopped" {
				h.Run("stop", SlotUnit("a"))
			} else {
				h.down["a"] = true
			}
			h.Run("start", SlotUnit("b"))
			h.calls = nil
			h.request("2026.9.1", "")
			if status := h.run(); status.State != StateFailed || status.Code != "TARGET_SLOT_RUNNING" {
				t.Fatalf("status %+v", status)
			}
			if len(h.calls) != 0 || len(h.fetched) != 0 || !h.Active(SlotUnit("b")) {
				t.Fatalf("the host changed: calls %q, fetched %q", h.calls, h.fetched)
			}
			if h.slot("b") != string(build("2026.7.1")) {
				t.Fatalf("slot b %q", h.slot("b"))
			}
			if state, err := loadState(filepath.Join(h.control, "state", "run.json")); err != nil || state.Pending != nil {
				t.Fatalf("state %+v %v", state, err)
			}
		})
	}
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

// The run state a cut-off run leaves (run-pending.json, the helper's own bytes) and what the owner's converge makes of
// it (run-settled.json: the pending run dropped, the attempts and answers kept; cluster.settle_helper writes it).
func TestARunStateTheConvergeSettledPutsNothingBack(t *testing.T) {
	request, err := ParseRequest(fixture(t, "request.json"))
	if err != nil {
		t.Fatal(err)
	}
	recent, err := ParseStatus(fixture(t, "status-refused.json"))
	if err != nil {
		t.Fatal(err)
	}
	recent.RequestID = "6f9a7c3e-2b1d-5e8f-9a4b-000000000002"
	pending := runState{
		Attempts: []attemptCount{{Count: 1, SHA256: recent.SHA256, Version: recent.Version}},
		Pending:  &pendingRun{Phase: PhaseConfirming, Previous: "a", Request: request, Target: "b"},
		Recent:   []Status{recent},
	}
	path := filepath.Join(t.TempDir(), "run.json")
	if err = saveState(path, pending); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(path); !bytes.Equal(got, fixture(t, "run-pending.json")) {
		t.Fatalf("pending state %s", got)
	}
	if err = os.WriteFile(path, fixture(t, "run-settled.json"), 0o600); err != nil {
		t.Fatal(err)
	}
	settled, err := loadState(path)
	if err != nil || settled.Pending != nil || !reflect.DeepEqual(settled.Attempts, pending.Attempts) ||
		!reflect.DeepEqual(settled.Recent, pending.Recent) {
		t.Fatalf("settled %+v %v", settled, err)
	}
	// The converge put the pinned build in slot b. Its settled state leaves the next run nothing to undo; the pending
	// one would first put slot a back (and take slot b's binary for the interrupted candidate).
	for _, name := range []string{"run-settled.json", "run-pending.json"} {
		h := newHost(t)
		h.installed("b", "2026.9.1")
		h.write(filepath.Join(h.control, "state", "run.json"), fixture(t, name), 0o600)
		h.request("2026.9.1", "6f9a7c3e-2b1d-5e8f-9a4b-000000000003")
		status := h.run()
		untouched := len(h.calls) == 0 && status.Code == "ALREADY_ACTIVE" && status.ActiveSlot == "b"
		if untouched != (name == "run-settled.json") {
			t.Fatalf("%s: %+v, calls %q", name, status, h.calls)
		}
	}
}

// holdLock takes the host lock as another party (converge, the install, recovery) holds it; the func lets go.
func (h *host) holdLock() func() {
	h.t.Helper()
	file, err := os.Open(h.lock)
	if err != nil {
		h.t.Fatal(err)
	}
	if err := unix.Flock(int(file.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		h.t.Fatal(err)
	}
	return func() { file.Close() }
}

// lockTakable is whether another party could take the host lock now.
func (h *host) lockTakable() bool {
	file, err := os.Open(h.lock)
	if err != nil {
		return false
	}
	defer file.Close()
	return unix.Flock(int(file.Fd()), unix.LOCK_EX|unix.LOCK_NB) == nil
}

// files is every file of the connector and control directories with its content, the published status aside.
func (h *host) files() map[string]string {
	found := map[string]string{}
	for _, dir := range []string{h.base, h.control} {
		_ = filepath.WalkDir(dir, func(path string, entry fs.DirEntry, err error) error {
			if err == nil && entry.Type().IsRegular() && filepath.Dir(path) != filepath.Join(h.control, "status") {
				raw, _ := os.ReadFile(path)
				found[path] = string(raw)
			}
			return nil
		})
	}
	return found
}

func TestABusyHostIsAnsweredRetryablyWithNothingRead(t *testing.T) {
	h := newHost(t)
	h.installed("a", "2026.8.2")
	h.request("2026.9.1", "")
	if status := h.run(); status.Code != "SWITCHED" {
		t.Fatalf("first %+v", status)
	}
	h.request("2026.10.1", "6f9a7c3e-2b1d-5e8f-9a4b-00000000000b")
	before, calls := h.files(), len(h.calls)
	release := h.holdLock()
	held := h.run()
	release()
	if err := os.Mkdir(h.convergeState, 0o700); err != nil {
		t.Fatal(err)
	}
	converging := h.run()
	want := Status{Protocol: Protocol, State: StateRefused, Code: "HOST_BUSY"}
	for name, status := range map[string]Status{"lock held": held, "converge's working directory": converging} {
		if status != want {
			t.Errorf("%s: %+v", name, status)
		}
	}
	if got := h.status(); got != string(fixture(t, "status-busy.json")) {
		t.Fatalf("published %s", got)
	}
	// Nothing read or changed: no unit call, no download; the run state, history, slots and request as they were.
	if len(h.calls) != calls || len(h.fetched) != 1 || !reflect.DeepEqual(h.files(), before) {
		t.Fatalf("a busy run touched the host: %q %q", h.calls[calls:], h.fetched)
	}
	// Free again, the same request is answered.
	if err := os.Remove(h.convergeState); err != nil {
		t.Fatal(err)
	}
	if status := h.run(); status.Code != "SWITCHED" || status.Version != "2026.10.1" {
		t.Fatalf("after %+v", status)
	}
}

func TestTheRunHoldsTheHostLockAndLetsGoAtItsEnd(t *testing.T) {
	h := newHost(t)
	h.installed("a", "2026.8.2")
	h.request("2026.9.1", "")
	if status := h.run(); status.Code != "SWITCHED" || len(h.lockFree) == 0 {
		t.Fatalf("run %+v (%d calls)", status, len(h.lockFree))
	}
	for index, free := range h.lockFree {
		if free {
			t.Fatalf("the lock was free at %s", h.calls[index])
		}
	}
	if !h.lockTakable() {
		t.Fatal("the lock outlived the run")
	}
}

func TestAHostLockThatIsNotRootsRegularFileFailsTheRun(t *testing.T) {
	spoil := map[string]func(h *host) error{
		"missing": func(h *host) error { return os.Remove(h.lock) },
		"symlink": func(h *host) error {
			if err := os.Remove(h.lock); err != nil {
				return err
			}
			return os.Symlink(filepath.Join(h.control, "state", "committed.json"), h.lock)
		},
		"fifo": func(h *host) error {
			if err := os.Remove(h.lock); err != nil {
				return err
			}
			return unix.Mkfifo(h.lock, 0o644)
		},
		"directory": func(h *host) error {
			if err := os.Remove(h.lock); err != nil {
				return err
			}
			return os.Mkdir(h.lock, 0o755)
		},
		"another owner": func(h *host) error {
			h.lockUID = os.Getuid() + 1
			return nil
		},
	}
	for name, change := range spoil {
		t.Run(name, func(t *testing.T) {
			h := newHost(t)
			h.installed("a", "2026.8.2")
			h.request("2026.9.1", "")
			if err := change(h); err != nil {
				t.Fatal(err)
			}
			before := h.files()
			status := h.run()
			if status != (Status{Protocol: Protocol, State: StateFailed, Code: "HOST_LOCK_INVALID"}) {
				t.Fatalf("status %+v", status)
			}
			if len(h.calls) != 0 || !reflect.DeepEqual(h.files(), before) {
				t.Fatalf("calls %q", h.calls)
			}
		})
	}
}
