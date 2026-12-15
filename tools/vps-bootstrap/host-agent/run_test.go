package main

import (
	"archive/tar"
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// The run's harness: a host under a temporary root, a request signed with the test-only key for a bundle built from
// tar-cases.json's base entries, and fakes for the clock, nonces, keys, converge and systemd.

// runRequestID is the request every harness request names (the fixtures' request_id).
const runRequestID = "6f1c2a4e-8b3d-4c5e-9f70-1a2b3c4d5e6f"

// Nonces the harness hands out: the pre-change echo's, then the confirmation's.
const (
	echoNonce    = "0123456789abcdef0123456789abcdef"
	confirmNonce = "fedcba9876543210fedcba9876543210"
)

// runClock is the fixtures' time (token-cases.json "now") with real waiting.
type runClock struct{ now time.Time }

func (c runClock) Now() time.Time                         { return c.now }
func (c runClock) After(d time.Duration) <-chan time.Time { return time.After(d) }

// fixtureNow is token-cases.json's clock; the status fixtures carry the same time.
func fixtureNow(t testing.TB) time.Time {
	t.Helper()
	var cases struct {
		Now int64 `json:"now"`
	}
	fixtureJSON(t, "token-cases.json", &cases)
	return time.Unix(cases.Now, 0).UTC()
}

// nonceList hands out its nonces in order, then the last again.
type nonceList struct {
	mu     sync.Mutex
	nonces []string
	next   int
}

func (n *nonceList) Nonce() (string, error) {
	n.mu.Lock()
	defer n.mu.Unlock()
	nonce := n.nonces[min(n.next, len(n.nonces)-1)]
	n.next++
	return nonce, nil
}

// jwksKeys serves a key set (or fails) and calls onFetch first.
type jwksKeys struct {
	body    []byte
	err     error
	onFetch func()
}

func (k jwksKeys) Fetch(context.Context, string, time.Duration) ([]byte, error) {
	if k.onFetch != nil {
		k.onFetch()
	}
	return k.body, k.err
}

// fallbackSystemd is the slice of systemd the connector fallback uses.
type fallbackSystemd struct {
	mu      sync.Mutex
	states  map[string]string
	started []string
	dialErr error
	dials   int
}

func (s *fallbackSystemd) dial(context.Context, string) (Systemd, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.dials++
	if s.dialErr != nil {
		return nil, s.dialErr
	}
	return s, nil
}

func (s *fallbackSystemd) Reload(context.Context) error           { return nil }
func (s *fallbackSystemd) Enable(context.Context, []string) error { return nil }
func (s *fallbackSystemd) Close()                                 {}

func (s *fallbackSystemd) Start(_ context.Context, unit string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.started = append(s.started, unit)
	return nil
}

func (s *fallbackSystemd) ActiveState(_ context.Context, unit string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if state, ok := s.states[unit]; ok {
		return state, nil
	}
	return "active", nil
}

func (s *fallbackSystemd) units() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string{}, s.started...)
}

// convergeScript is one fake converge: the lines it prints, whether it waits for the confirmation on fd 4 after its
// confirming line, and whether STATE is left when it exits. It creates STATE when it starts.
type convergeScript struct {
	lines      []string
	confirm    bool
	stateAfter bool
}

// scriptedRunner plays scripts in order, one per child, and records what each read on fd 4.
type scriptedRunner struct {
	childRunner
	mu        sync.Mutex
	scripts   []convergeScript
	confirmed []string
	onStart   func(spec ChildSpec)
}

func newScriptedRunner(t *testing.T, paths Paths, scripts ...convergeScript) *scriptedRunner {
	runner := &scriptedRunner{scripts: scripts}
	runner.start = func(spec ChildSpec) (Child, error) {
		if runner.onStart != nil {
			runner.onStart(spec)
		}
		index := len(runner.started()) - 1
		if index >= len(runner.scripts) {
			t.Errorf("child %d has no script", index)
			return nil, refuse(CodeHostStateInvalid, "script")
		}
		return runner.play(t, paths, runner.scripts[index], spec), nil
	}
	return runner
}

// play runs one script on its own goroutine: STATE is removed before the output ends when the script says so.
func (r *scriptedRunner) play(t *testing.T, paths Paths, script convergeScript, spec ChildSpec) Child {
	stdout, output := io.Pipe()
	if err := os.MkdirAll(paths.ConvergeState, 0o700); err != nil {
		t.Error(err)
	}
	go func() {
		defer output.Close()
		for _, line := range script.lines {
			if _, err := io.WriteString(output, line+"\n"); err != nil {
				t.Error(err)
				return
			}
			if script.confirm && strings.Contains(line, `"phase":"confirming"`) {
				r.readConfirmation(spec.EchoRead)
			}
		}
		if !script.stateAfter {
			if err := os.RemoveAll(paths.ConvergeState); err != nil {
				t.Error(err)
			}
		}
	}()
	return &scriptedChild{stdout: stdout}
}

// readConfirmation reads one line from fd 4 as converge would, within a bound.
func (r *scriptedRunner) readConfirmation(echo *os.File) {
	got := "<no pipe>"
	if echo != nil {
		_ = echo.SetReadDeadline(time.Now().Add(5 * time.Second))
		line, err := bufio.NewReader(echo).ReadString('\n')
		got = line
		if err != nil {
			got += "<" + err.Error() + ">"
		}
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.confirmed = append(r.confirmed, got)
}

func (r *scriptedRunner) confirmations() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string{}, r.confirmed...)
}

// runHost is one host under a temporary root.
type runHost struct {
	t         *testing.T
	paths     Paths
	ids       IDs
	clock     runClock
	nonces    *nonceList
	keys      jwksKeys
	runner    *scriptedRunner
	systemd   *fallbackSystemd
	stdout    bytes.Buffer
	signals   Signals
	config    Config
	tar       []byte
	intent    Intent
	intentRaw []byte
	request   Request
	mu        sync.Mutex
	log       []Status
}

// newRunHost lays out an armed host with the production test policy, an arm floor below the request's and a request
// for the base bundle, and skips while the other work packages' functions are the skeleton's.
func newRunHost(t *testing.T) *runHost {
	t.Helper()
	root := t.TempDir()
	uid := os.Getuid()
	h := &runHost{
		t: t, paths: PathsUnder(root), ids: IDs{Root: uid, Daemon: uid}, clock: runClock{now: fixtureNow(t)},
		nonces:  &nonceList{nonces: []string{echoNonce, confirmNonce}},
		systemd: &fallbackSystemd{states: map[string]string{}},
		config:  Config{EchoTimeout: 5 * time.Second, Poll: 2 * time.Millisecond, JWKSTimeout: time.Second},
	}
	h.keys = jwksKeys{body: fixtureBytes(t, "test-only-jwks.json"), onFetch: func() { h.observe() }}
	h.runner = newScriptedRunner(t, h.paths)
	for _, dir := range append(h.paths.Layout(h.ids), dirSpec{Path: h.paths.StageDir, Mode: 0o700},
		dirSpec{Path: h.paths.ConnectorBase, Mode: 0o755}) {
		h.mkdir(dir.Path, os.FileMode(dir.Mode))
	}
	h.write(h.paths.HostLock, nil, 0o644)
	h.write(h.paths.AgentPolicy, fixtureBytes(t, "policy-production-test.json"), 0o644)
	var armed ArmMarker
	fixtureJSON(t, "armed.json", &armed)
	armed.FloorEpoch, armed.FloorSequence = 1, 4200
	h.write(h.paths.Armed, Encode(armed), 0o600)
	h.tar = runBundleTar(t)
	h.intent, h.intentRaw = runIntent(t, h.tar)
	h.request = Request{Intent: string(h.intentRaw), Protocol: Protocol, RequestID: runRequestID,
		Token: signRunToken(t, h.intentRaw)}
	h.writeRequest(h.request)
	h.write(filepath.Join(h.paths.RequestDir, BundleFile), h.tar, 0o600)
	h.probe()
	return h
}

// probe skips the test while the functions it needs are the skeleton's, or when this user cannot give a file its
// own uid as group (status files are root's in the daemon's group; the test uses its uid for both).
func (h *runHost) probe() {
	h.t.Helper()
	_, errIntent := ParseIntent(h.intentRaw)
	_, errPolicy := ReadInstalledPolicy(h.paths, h.ids)
	_, errState := LoadState(h.paths, h.ids)
	_, errScan := tarScanner{CheckPolicy: CheckBundlePolicy}.Scan(bytes.NewReader(h.tar), h.intent, Policy{})
	_, errHash := FileSHA256(h.paths.AgentPolicy)
	errRehash := RehashStage(h.paths, "absent", strings.Repeat("0", 64))
	errWrite := WriteAtomic(filepath.Join(h.paths.StatusDir, ".probe"), nil, 0o644, h.ids.Root, h.ids.Daemon)
	needsWork(h.t, errIntent, errPolicy, errState, errScan, errHash, errRehash, errWrite)
	if errWrite != nil {
		h.t.Skipf("this user cannot write root's files with its uid as group: %v", errWrite)
	}
	_ = os.Remove(filepath.Join(h.paths.StatusDir, ".probe"))
}

func (h *runHost) mkdir(path string, mode os.FileMode) {
	h.t.Helper()
	if err := os.MkdirAll(path, 0o755); err != nil {
		h.t.Fatal(err)
	}
	if err := os.Chmod(path, mode); err != nil {
		h.t.Fatal(err)
	}
}

func (h *runHost) write(path string, data []byte, mode os.FileMode) {
	h.t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		h.t.Fatal(err)
	}
	_ = os.Remove(path)
	if err := os.WriteFile(path, data, mode); err != nil {
		h.t.Fatal(err)
	}
	if err := os.Chmod(path, mode); err != nil {
		h.t.Fatal(err)
	}
}

func (h *runHost) writeRequest(request Request) {
	h.write(filepath.Join(h.paths.RequestDir, RequestFile), Encode(request), 0o600)
}

func (h *runHost) agent() Agent {
	return Agent{
		Paths: h.paths, IDs: h.ids, Config: h.config, Clock: h.clock, Random: h.nonces, Keys: h.keys,
		Scanner: tarScanner{CheckPolicy: CheckBundlePolicy}, Runner: h.runner, Signals: h.signals,
		Dial: h.systemd.dial, Stdout: &h.stdout,
	}
}

// status is status/status.json as published.
func (h *runHost) status() (Status, []byte) {
	h.t.Helper()
	raw, err := os.ReadFile(h.paths.Status)
	if err != nil {
		h.t.Fatalf("status: %v", err)
	}
	var status Status
	if err := decodeOne(raw, &status, true); err != nil {
		h.t.Fatalf("status: %v", err)
	}
	return status, raw
}

// observe logs the published status (a hook calls it at a point the run passes).
func (h *runHost) observe() {
	raw, err := os.ReadFile(h.paths.Status)
	var status Status
	if err != nil || decodeOne(raw, &status, true) != nil {
		status = Status{State: "<unreadable>"}
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	h.log = append(h.log, status)
}

func (h *runHost) observed() []Status {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]Status{}, h.log...)
}

// daemon plays the daemon's side of the echo until ctx ends: for each echoing or confirming status with a new nonce,
// it logs the status and renames an echo of that nonce into request/.
func (h *runHost) daemon(ctx context.Context) {
	echoed := map[string]bool{}
	for ctx.Err() == nil {
		raw, err := os.ReadFile(h.paths.Status)
		var status Status
		if err == nil && decodeOne(raw, &status, true) == nil && status.RootNonce != "" && !echoed[status.RootNonce] {
			echoed[status.RootNonce] = true
			h.mu.Lock()
			h.log = append(h.log, status)
			h.mu.Unlock()
			h.writeEcho(Echo{Nonce: status.RootNonce, Protocol: Protocol, RequestID: status.RequestID})
		}
		time.Sleep(time.Millisecond)
	}
}

// writeEcho renames an echo into place, as the daemon does.
func (h *runHost) writeEcho(echo Echo) {
	temporary := filepath.Join(h.paths.RequestDir, ".echo.tmp")
	if err := os.WriteFile(temporary, Encode(echo), 0o600); err != nil {
		h.t.Error(err)
		return
	}
	if err := os.Rename(temporary, filepath.Join(h.paths.RequestDir, EchoFile)); err != nil {
		h.t.Error(err)
	}
}

// startDaemon runs daemon until the test ends.
func (h *runHost) startDaemon() {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		h.daemon(ctx)
	}()
	h.t.Cleanup(func() {
		cancel()
		<-done
	})
}

// state is state/agent.json as saved.
func (h *runHost) state() AgentState {
	h.t.Helper()
	state, err := LoadState(h.paths, h.ids)
	if err != nil {
		h.t.Fatalf("state: %v", err)
	}
	return state
}

func (h *runHost) saveState(state AgentState) {
	h.t.Helper()
	if err := SaveState(h.paths, h.ids, state); err != nil {
		h.t.Fatal(err)
	}
}

// readIfPresent is a file's bytes, or nil when it is absent.
func readIfPresent(t *testing.T, path string) []byte {
	t.Helper()
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

// runBundleTar is tar-cases.json's base bundle with its manifest, as that file describes it.
func runBundleTar(t *testing.T) []byte {
	t.Helper()
	var cases struct {
		Intent      Intent `json:"intent"`
		BaseEntries []struct {
			Name string `json:"name"`
			Type string `json:"type"`
			Mode int64  `json:"mode"`
			Body string `json:"body"`
		} `json:"base_entries"`
	}
	fixtureJSON(t, "tar-cases.json", &cases)
	var out bytes.Buffer
	writer := tar.NewWriter(&out)
	files := map[string]string{}
	add := func(header *tar.Header, body string) {
		if err := writer.WriteHeader(header); err != nil {
			t.Fatal(err)
		}
		if _, err := writer.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	for _, entry := range cases.BaseEntries {
		switch entry.Type {
		case "dir":
			add(&tar.Header{Name: entry.Name, Typeflag: tar.TypeDir, Mode: 0o755}, "")
		case "file":
			digest := sha256.Sum256([]byte(entry.Body))
			files[strings.TrimPrefix(entry.Name, BundlePrefix)] = hex.EncodeToString(digest[:])
			add(&tar.Header{Name: entry.Name, Typeflag: tar.TypeReg, Mode: entry.Mode, Size: int64(len(entry.Body))},
				entry.Body)
		default:
			t.Fatalf("base entry type %q", entry.Type)
		}
	}
	manifest, err := json.Marshal(map[string]any{
		"files": files, "images": map[string]any{}, "profile": map[string]any{}, "schema_version": 1,
		"source_sha": cases.Intent.SourceSHA,
	})
	if err != nil {
		t.Fatal(err)
	}
	add(&tar.Header{Name: BundlePrefix + "manifest.json", Typeflag: tar.TypeReg, Mode: 0o644,
		Size: int64(len(manifest))}, string(manifest))
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

// runIntent is tar-cases.json's intent for this tar's size and digest, and its canonical bytes.
func runIntent(t *testing.T, tarBytes []byte) (Intent, []byte) {
	t.Helper()
	var cases struct {
		Intent Intent `json:"intent"`
	}
	fixtureJSON(t, "tar-cases.json", &cases)
	intent := cases.Intent
	digest := sha256.Sum256(tarBytes)
	intent.BundleBytes, intent.BundleSHA256 = int64(len(tarBytes)), hex.EncodeToString(digest[:])
	raw, err := json.Marshal(intent)
	if err != nil {
		t.Fatal(err)
	}
	return intent, raw
}

// signRunToken is token-cases.json's accept_push token with its audience set to the intent's, signed with the
// test-only key.
func signRunToken(t *testing.T, intentRaw []byte) string {
	t.Helper()
	var cases tokenCases
	fixtureJSON(t, "token-cases.json", &cases)
	for _, tc := range cases.Cases {
		if tc.Name != "accept_push" {
			continue
		}
		var payload map[string]any
		if err := json.Unmarshal([]byte(tc.Payload), &payload); err != nil {
			t.Fatal(err)
		}
		digest := sha256.Sum256(intentRaw)
		payload["aud"] = AudiencePrefix + hex.EncodeToString(digest[:])
		body, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		encode := base64.RawURLEncoding.EncodeToString
		input := encode([]byte(tc.Header)) + "." + encode(body)
		return input + "." + encode(signInput(t, testSigningKey(t), input))
	}
	t.Fatal("no accept_push case")
	return ""
}

// Converge lines the run tests print.
const (
	lineProgress   = `{"event":"vps_host_converge","phase":"originals","status":"kept"}`
	lineConfirming = `{"event":"vps_host_converge","phase":"confirming","status":"waiting"}`
	lineConverged  = `{"event":"vps_host_converge","status":"converged"}`
	lineAlready    = `{"event":"vps_host_converge","status":"already_converged"}`
	lineRolledBack = `{"event":"vps_host_converge","status":"rolled_back"}`
	lineFailed     = `{"event":"vps_host_converge","status":"failed","error_code":"CONVERGE_SLOT_READY_NOT_200"}`
)

// TestRunConverged: a full run with fakes: received, echoing, converging, confirming, then CONVERGED; the floor, seen,
// the replay record, the kept stage and the journal line follow.
func TestRunConverged(t *testing.T) {
	h := newRunHost(t)
	h.runner.scripts = []convergeScript{{lines: []string{lineProgress, lineConfirming, lineConverged}, confirm: true}}
	lockHeld := false
	h.runner.onStart = func(spec ChildSpec) {
		h.observe()
		lockHeld = spec.LockFile != nil && sameFile(t, spec.LockFile, h.paths.HostLock)
	}
	h.startDaemon()
	if code := cmdRun(context.Background(), h.agent()); code != exitOK {
		t.Fatalf("exit %d", code)
	}
	final, raw := h.status()
	h.observe()
	var states []string
	for _, status := range h.observed() {
		states = append(states, status.State+"/"+status.Code+"/"+status.RootNonce)
	}
	wantStates := []string{"received//", "echoing//" + echoNonce, "converging//", "confirming//" + confirmNonce,
		"converged/CONVERGED/"}
	if strings.Join(states, " ") != strings.Join(wantStates, " ") {
		t.Fatalf("statuses %q, want %q", states, wantStates)
	}
	if final.RequestID != runRequestID || final.Sequence != h.intent.Sequence || final.SourceSHA != h.intent.SourceSHA ||
		final.Target == "" || final.Lockout != "" || final.RetryStreak != 0 {
		t.Fatalf("final status %s", raw)
	}
	if got := h.runner.confirmations(); len(got) != 1 || got[0] != ConfirmLine {
		t.Fatalf("converge read %q on fd 4", got)
	}
	if specs := h.runner.started(); len(specs) != 1 || !lockHeld {
		t.Fatalf("children %+v (converge had the host lock: %v)", specs, lockHeld)
	}
	checkConvergedRecords(t, h, final, raw)
	line := runLine{Code: CodeConverged, Event: RunEvent, RequestID: runRequestID, Sequence: h.intent.Sequence,
		Target: final.Target}
	if h.stdout.String() != string(Encode(line)) {
		t.Fatalf("journal %q", h.stdout.String())
	}
}

// checkConvergedRecords: after CONVERGED the floor is the request's point, seen holds it, the answer is stored byte
// for byte, the stage is kept as the converged one and no pending run or lockout is left.
func checkConvergedRecords(t *testing.T, h *runHost, final Status, raw []byte) {
	t.Helper()
	state := h.state()
	point := IntentPoint(h.intent)
	wantFloor := Floor{BundleSHA256: point.BundleSHA256, Epoch: point.Epoch, Sequence: point.Sequence,
		SourceSHA: point.SourceSHA, Target: final.Target}
	if state.Floor != wantFloor || state.Pending != nil || state.Lockout != "" {
		t.Fatalf("state %+v", state)
	}
	if len(state.Seen) != 1 || state.Seen[0] != point {
		t.Fatalf("seen %+v", state.Seen)
	}
	if stored, ok := state.Lookup(runRequestID, Audience(h.intentRaw)); !ok || !bytes.Equal(Encode(stored), raw) {
		t.Fatalf("replay record %+v", stored)
	}
	if state.Stages != (Stages{Converged: runRequestID, Current: runRequestID}) {
		t.Fatalf("stages %+v", state.Stages)
	}
	if _, err := os.Stat(filepath.Join(h.paths.Stage(runRequestID), "bundle", "installer", "converge.py")); err != nil {
		t.Fatalf("stage: %v", err)
	}
}

// sameFile reports whether file is the file at path.
func sameFile(t *testing.T, file *os.File, path string) bool {
	t.Helper()
	opened, err := file.Stat()
	if err != nil {
		t.Fatal(err)
	}
	named, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	return os.SameFile(opened, named)
}

// refusalCase is one answer before converge: how the host is set up, the answer and whether it is stored.
type refusalCase struct {
	name  string
	setup func(h *runHost)
	want  want
}

// refusalCases are the answers a run gives before converge starts, in the order of the steps.
func refusalCases(t *testing.T) []refusalCase {
	requestPath := func(h *runHost) string { return filepath.Join(h.paths.RequestDir, RequestFile) }
	bundlePath := func(h *runHost) string { return filepath.Join(h.paths.RequestDir, BundleFile) }
	return []refusalCase{
		{"request_missing", func(h *runHost) { _ = os.Remove(requestPath(h)) }, want{Code: CodeRequestMissing}},
		{"request_invalid", func(h *runHost) { h.write(requestPath(h), []byte("{}"), 0o600) },
			want{Code: CodeRequestInvalid}},
		{"request_symlink", func(h *runHost) {
			h.write(filepath.Join(h.paths.Root, "elsewhere.json"), Encode(h.request), 0o600)
			_ = os.Remove(requestPath(h))
			if err := os.Symlink(filepath.Join(h.paths.Root, "elsewhere.json"), requestPath(h)); err != nil {
				t.Fatal(err)
			}
		}, want{Code: CodeRequestUnsafe}},
		{"intent_not_canonical", func(h *runHost) {
			h.request.Intent = " " + h.request.Intent
			h.writeRequest(h.request)
		}, want{Code: CodeIntentInvalid, Detail: "intent"}},
		{"policy_missing", func(h *runHost) { _ = os.Remove(h.paths.AgentPolicy) },
			want{Code: CodeHostStateInvalid, Detail: "policy"}},
		{"policy_invalid", func(h *runHost) { h.write(h.paths.AgentPolicy, []byte("{}"), 0o644) },
			want{Code: CodeHostStateInvalid, Detail: "policy"}},
		{"token_for_another_intent", func(h *runHost) {
			request := h.request
			request.Token = signRunToken(t, []byte("{}"))
			h.writeRequest(request)
		}, want{Code: CodeIntentInvalid, Detail: "aud"}},
		{"keys_unavailable", func(h *runHost) { h.keys.err = refuse(CodeKeysUnavailable, "fetch") },
			want{Code: CodeKeysUnavailable}},
		{"key_unknown", func(h *runHost) { h.keys.body = []byte(`{"keys":[]}`) },
			want{Code: CodeIntentKeyUnknown, Detail: DetailKid}},
		{"bundle_missing", func(h *runHost) { _ = os.Remove(bundlePath(h)) }, want{Code: CodeBundleIncomplete}},
		{"bundle_digest", func(h *runHost) {
			changed := bytes.Clone(h.tar)
			changed[len(changed)-1] ^= 1
			h.write(bundlePath(h), changed, 0o600)
		}, want{Code: CodeBundleInvalid, Detail: DetailBundleDigest}},
		{"arm_marker_missing", func(h *runHost) { _ = os.Remove(h.paths.Armed) }, want{Code: CodeHostStateInvalid}},
		{"below_floor", func(h *runHost) {
			var armed ArmMarker
			fixtureJSON(t, "armed.json", &armed)
			armed.FloorEpoch, armed.FloorSequence = 1, 5000
			h.write(h.paths.Armed, Encode(armed), 0o600)
		}, want{Code: CodeBundleRollback, Detail: DetailBelowFloor}},
		{"target_exhausted", func(h *runHost) {
			state := NewAgentState()
			state.Budgets = []Budget{{Epoch: 1, Health: HealthBudget, Sequence: 4241, Target: runTarget(t)}}
			h.saveState(state)
		}, want{Code: CodeTargetExhausted}},
		{"no_echo", func(h *runHost) { h.config.EchoTimeout = 30 * time.Millisecond }, want{Code: CodeTransportUnconfirmed}},
	}
}

// runTarget is T of the base bundle (tar-cases.json "valid").
func runTarget(t *testing.T) string {
	t.Helper()
	var cases struct {
		Cases []struct {
			Name string `json:"name"`
			Want struct {
				Target string `json:"target"`
			} `json:"want"`
		} `json:"cases"`
	}
	fixtureJSON(t, "tar-cases.json", &cases)
	for _, tc := range cases.Cases {
		if tc.Name == "valid" {
			return tc.Want.Target
		}
	}
	t.Fatal("no valid tar case")
	return ""
}

// TestRunRefusals: each refusal before converge answers its code, runs nothing, leaves STATE, the floor and the
// pending run alone, and is stored for replay exactly when its class is.
func TestRunRefusals(t *testing.T) {
	for _, tc := range refusalCases(t) {
		t.Run(tc.name, func(t *testing.T) {
			h := newRunHost(t)
			tc.setup(h)
			before := h.state()
			status := h.agent().Run(context.Background())
			got := want{Code: status.Code, Detail: status.Detail}
			if got.Code != tc.want.Code || (tc.want.Detail != "" && got.Detail != tc.want.Detail) {
				t.Fatalf("got %+v, want %+v", got, tc.want)
			}
			if published, _ := h.status(); published != status {
				t.Fatalf("published %+v, returned %+v", published, status)
			}
			if len(h.runner.started()) != 0 {
				t.Fatal("converge ran")
			}
			if _, err := os.Lstat(h.paths.ConvergeState); !errors.Is(err, os.ErrNotExist) {
				t.Fatal("STATE appeared")
			}
			after := h.state()
			if after.Floor != before.Floor || after.Pending != nil {
				t.Fatalf("records changed: %+v", after)
			}
			_, stored := after.Lookup(status.RequestID, Audience([]byte(h.request.Intent)))
			if stored != (Stored(status.Code) && status.RequestID != "") {
				t.Fatalf("%s stored: %v", status.Code, stored)
			}
			if (after.Lockout != "") != (ClassOf(status.Code) == ClassLockout) {
				t.Fatalf("lockout %q after %s", after.Lockout, status.Code)
			}
		})
	}
}

// TestRunReplayAndLockout: a stored answer is published again byte for byte and nothing runs; a lockout answers
// HOST_REVIEW_REQUIRED naming it, as fixtures/status-locked.json shows.
func TestRunReplayAndLockout(t *testing.T) {
	h := newRunHost(t)
	h.runner.scripts = []convergeScript{{lines: []string{lineAlready}}}
	h.startDaemon()
	first := h.agent().Run(context.Background())
	if first.Code != CodeAlreadyConverged {
		t.Fatalf("first run %+v", first)
	}
	_, firstRaw := h.status()
	stateRaw := readIfPresent(t, h.paths.AgentState)
	h.clock.now = h.clock.now.Add(time.Hour)
	h.write(h.paths.Status, nil, 0o644)
	again := h.agent().Run(context.Background())
	if _, raw := h.status(); !bytes.Equal(raw, firstRaw) || again != first {
		t.Fatalf("replay published %s, want %s", raw, firstRaw)
	}
	if len(h.runner.started()) != 1 || !bytes.Equal(readIfPresent(t, h.paths.AgentState), stateRaw) {
		t.Fatal("the replay ran something or changed the records")
	}

	locked := newRunHost(t)
	state := NewAgentState()
	state.Lockout = CodeStageMissing
	locked.saveState(state)
	status := locked.agent().Run(context.Background())
	if _, raw := locked.status(); !bytes.Equal(raw, fixtureBytes(t, "status-locked.json")) {
		t.Fatalf("locked host published %s", raw)
	}
	if status.Code != CodeHostReviewRequired || len(locked.runner.started()) != 0 {
		t.Fatalf("locked host answered %+v", status)
	}
	if after := locked.state(); after.Lockout != CodeStageMissing || len(after.Replay) != 0 {
		t.Fatalf("locked host records %+v", after)
	}
}

// TestRunBusy: a held lock answers HOST_BUSY (fixtures/status-busy.json) without touching the state.
func TestRunBusy(t *testing.T) {
	h := newRunHost(t)
	state := NewAgentState()
	state.Lockout = CodeStageMissing
	h.saveState(state)
	before := readIfPresent(t, h.paths.AgentState)
	holder, err := os.Open(h.paths.HostLock)
	if err != nil {
		t.Fatal(err)
	}
	defer holder.Close()
	if err := unix.Flock(int(holder.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		t.Fatal(err)
	}
	if code := cmdRun(context.Background(), h.agent()); code != exitRetryable {
		t.Fatalf("exit %d", code)
	}
	if _, raw := h.status(); !bytes.Equal(raw, fixtureBytes(t, "status-busy.json")) {
		t.Fatalf("busy host published %s", raw)
	}
	if !bytes.Equal(readIfPresent(t, h.paths.AgentState), before) || len(h.runner.started()) != 0 {
		t.Fatal("a busy run touched the state or ran converge")
	}
	if h.systemd.dials != 0 {
		t.Fatal("a busy run tried the connector fallback")
	}
}

// A run whose converge fails and leaves STATE runs the one retained-stage rollback; a signal before converge starts
// answers TRANSPORT_UNCONFIRMED and changes nothing.
func TestRunRollbackAndInterrupt(t *testing.T) {
	h := newRunHost(t)
	h.runner.scripts = []convergeScript{
		{lines: []string{lineProgress, lineFailed}, stateAfter: true},
		{lines: []string{lineRolledBack}},
	}
	h.startDaemon()
	status := h.agent().Run(context.Background())
	if status.Code != CodeRolledBackHealth || status.Detail != "CONVERGE_SLOT_READY_NOT_200" {
		t.Fatalf("answer %+v", status)
	}
	specs := h.runner.started()
	if len(specs) != 2 || specs[1].EchoRead != nil || specs[1].Args[3] != "--rollback" {
		t.Fatalf("children %+v", specs)
	}
	state := h.state()
	if state.Pending != nil || len(state.Budgets) != 1 || state.Budgets[0].Health != 1 {
		t.Fatalf("state %+v", state)
	}

	signalled := newRunHost(t)
	signals := forwardSignals{ch: make(chan os.Signal, 1)}
	signals.ch <- unix.SIGTERM
	signalled.signals = signals
	status = signalled.agent().Run(context.Background())
	if status.Code != CodeTransportUnconfirmed || status.Detail != DetailInterrupted ||
		len(signalled.runner.started()) != 0 {
		t.Fatalf("interrupted answer %+v", status)
	}
}
