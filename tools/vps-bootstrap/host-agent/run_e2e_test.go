package main

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"errors"
	"fmt"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// End to end: a host armed by the real arm under a temporary root, then requests answered by cmdRun as the .path unit
// starts it, and the boot recovery by cmdRecover. Everything below the agent is real (the request files, staging,
// state, status, the converge child with its descriptors and signals) except three things: GitHub's key set comes
// from a local TLS server that answers under GitHub's own name with a certificate only the test trusts; the bundle's
// converge.py is a shell script that /bin/sh runs in place of python3; and systemd's D-Bus API is faked below the
// client (dbusSystemd over fakeSystemdConn).

// e2eConverge is the bundle's converge.py: it does what <root>/e2e/mode says, and appends each run to <root>/e2e/calls
// with the descriptors it was given (lock: fd 3, echo: fd 4).
const e2eConverge = `# Synthetic converge for the host agent's end-to-end test; /bin/sh runs it in place of python3.
set -u
arm=""
kind=forward
while [ "$#" -gt 0 ]; do
	case "$1" in
	--rollback) kind=rollback; shift ;;
	--arm) arm=$2; shift 2 ;;
	--intent | --bundle | --lock-fd | --echo-fd) shift 2 ;;
	*) exit 64 ;;
	esac
done
root=${arm%/var/lib/personal-cloud/host-converge/state/armed.json}
state=$root/var/lib/personal-cloud/converge
e2e=$root/e2e
mode=$(cat "$e2e/mode")
fds=""
if (: <&3) 2>/dev/null; then fds="$fds lock"; fi
if (: <&4) 2>/dev/null; then fds="$fds echo"; fi
echo "$kind $mode$fds" >>"$e2e/calls"
say() { printf '{"event":"vps_host_converge",%s}\n' "$1"; }
interrupted() {
	rm -rf "$state"
	say '"status":"rolled_back","error_code":"CONVERGE_INTERRUPTED"'
	exit 0
}
stopped() {
	say '"status":"refused","error_code":"CONVERGE_INTERRUPTED"'
	exit 1
}
if [ "$kind" = rollback ]; then
	if [ "$mode" = stuck ]; then
		say '"status":"failed","error_code":"CONVERGE_ROLLBACK_INCOMPLETE"'
	else
		rm -rf "$state"
		say '"status":"rolled_back"'
	fi
	exit 0
fi
case "$mode" in
converged)
	mkdir -p "$state"
	say '"phase":"originals","status":"kept"'
	say '"phase":"confirming","status":"waiting"'
	line=""
	IFS= read -r line <&4 || true
	rm -rf "$state"
	if [ "$line" = confirmed ]; then
		say '"status":"converged"'
	else
		say '"status":"rolled_back","error_code":"CONVERGE_UNCONFIRMED"'
	fi
	;;
already)
	say '"status":"already_converged"'
	;;
health)
	mkdir -p "$state"
	rm -rf "$state"
	say '"status":"rolled_back","error_code":"CONVERGE_SLOT_READY_NOT_200"'
	;;
signal)
	mkdir -p "$state"
	trap interrupted TERM
	say '"phase":"k3s","status":"waiting"'
	: >"$e2e/waiting"
	n=0
	while [ "$n" -lt 600 ]; do
		sleep 0.05
		n=$((n + 1))
	done
	exit 1
	;;
early)
	trap stopped TERM
	: >"$e2e/waiting"
	n=0
	while [ "$n" -lt 600 ]; do
		sleep 0.05
		n=$((n + 1))
	done
	exit 1
	;;
stuck)
	mkdir -p "$state"
	say '"status":"failed","error_code":"CONVERGE_SLOT_READY_NOT_200"'
	;;
esac
`

// e2eRunner is execRunner with /bin/sh in place of python3, after checking the interpreter and its flags: the fake
// converge is a shell script. It keeps every spec it was given.
type e2eRunner struct {
	mu    sync.Mutex
	specs []ChildSpec
}

func (r *e2eRunner) Start(ctx context.Context, spec ChildSpec) (Child, error) {
	r.mu.Lock()
	r.specs = append(r.specs, spec)
	r.mu.Unlock()
	if spec.Path != PythonPath || len(spec.Args) < 3 || spec.Args[0] != "-E" || spec.Args[1] != "-s" ||
		!slices.Equal(spec.Env, []string{FixedPath}) {
		return nil, refuse(CodeHostStateInvalid, "e2e_spec")
	}
	shell := spec
	shell.Path, shell.Args = "/bin/sh", spec.Args[2:]
	return execRunner{}.Start(ctx, shell)
}

// e2eKeyServer serves the test-only key set at GitHub's key set URL over TLS; while failing it answers 503.
type e2eKeyServer struct {
	fetcher  httpKeyFetcher
	failing  atomic.Bool
	served   atomic.Int32
	strayed  atomic.Int32 // requests for another host or path
	listener string
}

// newE2EKeyServer starts the server with a certificate for GitHub's host name that only its fetcher trusts; the
// fetcher's dialer reaches the server whatever host it asks for, so the URL, TLS name check and body are the real
// ones.
func newE2EKeyServer(t *testing.T) *e2eKeyServer {
	t.Helper()
	jwksURL, err := url.Parse(GitHubJWKSURL)
	if err != nil {
		t.Fatal(err)
	}
	jwks := fixtureBytes(t, "test-only-jwks.json")
	keys := &e2eKeyServer{}
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != jwksURL.Host || r.URL.Path != jwksURL.Path || r.Method != http.MethodGet {
			keys.strayed.Add(1)
			http.NotFound(w, r)
			return
		}
		if keys.failing.Load() {
			http.Error(w, "unavailable", http.StatusServiceUnavailable)
			return
		}
		keys.served.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(jwks)
	}))
	certificate, pool := e2eCertificate(t, jwksURL.Hostname())
	server.TLS = &tls.Config{Certificates: []tls.Certificate{certificate}, MinVersion: tls.VersionTLS12}
	server.StartTLS()
	t.Cleanup(server.Close)
	keys.listener = server.Listener.Addr().String()
	keys.fetcher = newHTTPKeyFetcher(pool)
	transport, ok := keys.fetcher.client.Transport.(*http.Transport)
	if !ok {
		t.Fatal("the key fetcher has no http.Transport")
	}
	dialer := &net.Dialer{Timeout: time.Second}
	transport.DialContext = func(ctx context.Context, network, _ string) (net.Conn, error) {
		return dialer.DialContext(ctx, network, keys.listener)
	}
	return keys
}

// e2eCertificate is a self-signed certificate for host and a pool that trusts only it.
func e2eCertificate(t *testing.T, host string) (tls.Certificate, *x509.CertPool) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	template := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: host}, DNSNames: []string{host},
		NotBefore: now.Add(-time.Hour), NotAfter: now.Add(time.Hour), IsCA: true, BasicConstraintsValid: true,
		KeyUsage:    x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign,
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	pool := x509.NewCertPool()
	pool.AddCert(parsed)
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key, Leaf: parsed}, pool
}

// e2eHost is an armed host under a temporary root, its daemon echoing, with the end-to-end dependencies.
type e2eHost struct {
	*runHost
	keys     *e2eKeyServer
	child    *e2eRunner
	conn     *fakeSystemdConn // under dbusSystemd: the arm's and the connector fallback's systemd
	signals  forwardSignals
	image    testImage
	armer    Armer
	first    ArmOutcome        // the first arm's outcome
	baseline map[string]string // the baseline the first arm recorded
	requests int
	calls    int // converge runs already read from <root>/e2e/calls
}

// newE2EHost writes arm-cases.json's base host, arms it from an image built from tar-cases.json's base entries (with
// the fake converge), lays out the upgrade bridge's slots (slot a active, slot b a committed build) and starts the daemon's echo.
func newE2EHost(t *testing.T) *e2eHost {
	t.Helper()
	var fixture armFixture
	fixtureJSON(t, "arm-cases.json", &fixture)
	spec := armHostSpecOf(t, fixture, nil)
	contents, accepted, _ := hostFiles(spec, armMarkerFixture(t).Config)
	// the image carries the fake converge too, for a recovery from the image's bundle the arm stages
	image := buildTestImage(t, accepted, imageEdit{files: map[string][]byte{"installer/converge.py": []byte(e2eConverge)}})
	host := writeTestHost(t, spec, contents, image)
	h := &e2eHost{
		runHost: runHostOn(t, host.Paths), keys: newE2EKeyServer(t), child: &e2eRunner{},
		conn:    &fakeSystemdConn{rest: "done", state: "active"},
		signals: forwardSignals{ch: make(chan os.Signal)}, image: image,
	}
	h.config.EchoTimeout = 10 * time.Second
	h.armer = Armer{
		Image: image.Dir, Host: host.Paths, IDs: h.ids, Clock: h.clock, Dial: h.dial, Socket: SystemdSocket,
		Scanner: tarScanner{CheckPolicy: CheckBundlePolicy},
	}
	h.first = h.armer.Arm(context.Background())
	if h.first.Code != CodeArmed {
		t.Fatalf("first arm %s/%s", h.first.Code, h.first.Detail)
	}
	writeArmFile(t, filepath.Join(h.paths.ConnectorBase, "active-slot"), []byte("a\n"), 0o644)
	writeArmFile(t, filepath.Join(h.paths.ConnectorBase, "slots", "b", "cloudflared"), slotBuildB, 0o755)
	writeArmFile(t, h.paths.BridgeHistory, bridgeHistory(slotBuildA, slotBuildB), 0o644)
	mkdirArm(t, h.e2eDir())
	h.startDaemon()
	return h
}

// dial is the host's systemd: the real D-Bus client over the fake connection, at the manager's private socket only.
func (h *e2eHost) dial(_ context.Context, socket string) (Systemd, error) {
	if socket != SystemdSocket {
		return nil, refuse(CodeArmSystemd, "dial")
	}
	return dbusSystemd{conn: h.conn}, nil
}

func (h *e2eHost) e2eDir() string { return filepath.Join(h.paths.Root, "e2e") }

// agent is the agent as the host runs it, with the end-to-end dependencies.
func (h *e2eHost) agent() Agent {
	return Agent{
		Paths: h.paths, IDs: h.ids, Config: h.config, Clock: h.clock, Random: cryptoRandom{}, Keys: h.keys.fetcher,
		CheckPolicy: CheckBundlePolicy, Runner: h.child, Signals: h.signals, Dial: h.dial, Stdout: &h.stdout,
	}
}

// e2eBundle is the base bundle with the fake converge, at sequence, with versions.json's body (another body is
// another T); the intent names it.
func e2eBundle(t *testing.T, sequence int64, versions string) ([]byte, Intent, []byte) {
	t.Helper()
	fixture := loadTarCases(t)
	order := Sequence{
		Epoch: fixture.Intent.Epoch, Protocol: Protocol, Sequence: sequence, SourceSHA: fixture.Intent.SourceSHA,
	}
	edit := tarCase{Replace: []tarCaseEntry{
		{Name: BundlePrefix + "installer/converge.py", Type: "file", Body: e2eConverge},
		{Name: BundlePrefix + "sequence.json", Type: "file", Body: string(Encode(order))},
	}}
	if versions != "" {
		edit.Replace = append(edit.Replace, tarCaseEntry{Name: BundlePrefix + "versions.json", Type: "file", Body: versions})
	}
	raw := buildTarCase(t, fixture, edit)
	intent := tarCaseIntent(fixture.Intent, raw)
	intent.Sequence = sequence
	return raw, intent, CanonicalIntent(intent)
}

// send writes a new request as the daemon does (bundle.tar, then request.json) for the bundle at sequence, with a
// new request_id.
func (h *e2eHost) send(sequence int64, versions string) {
	h.t.Helper()
	h.requests++
	h.tar, h.intent, h.intentRaw = e2eBundle(h.t, sequence, versions)
	h.request = Request{
		Intent: string(h.intentRaw), Protocol: Protocol, RequestID: fmt.Sprintf("%08x-0000-4000-8000-000000000000",
			h.requests), Token: signRunToken(h.t, h.intentRaw),
	}
	h.write(filepath.Join(h.paths.RequestDir, BundleFile), h.tar, 0o600)
	h.writeRequest(h.request)
}

// setMode is what the fake converge does next.
func (h *e2eHost) setMode(mode string) {
	h.t.Helper()
	writeArmFile(h.t, filepath.Join(h.e2eDir(), "mode"), []byte(mode+"\n"), 0o644)
}

// newCalls are the converge runs since the last call.
func (h *e2eHost) newCalls() []string {
	h.t.Helper()
	raw := readIfPresent(h.t, filepath.Join(h.e2eDir(), "calls"))
	lines := strings.Split(strings.TrimSuffix(string(raw), "\n"), "\n")
	if len(raw) == 0 {
		lines = nil
	}
	calls := lines[h.calls:]
	h.calls = len(lines)
	return calls
}

// target is T of the bundle last sent.
func (h *e2eHost) target() string {
	h.t.Helper()
	bundle, err := tarScanner{CheckPolicy: CheckBundlePolicy}.Scan(bytes.NewReader(h.tar), h.intent,
		installedTestPolicy(h.t))
	if err != nil {
		h.t.Fatalf("scan: %v", err)
	}
	return bundle.Target
}

// budget is T's budget in the saved state.
func (h *e2eHost) budget(target string) Budget {
	h.t.Helper()
	for _, budget := range h.state().Budgets {
		if budget.Target == target {
			return budget
		}
	}
	return Budget{}
}

// e2eStep is one request on the run's host: what is sent (again: the last request once more), what converge does,
// what the host is like, and the answer, exit status and converge runs it must give.
type e2eStep struct {
	name     string
	again    bool
	sequence int64
	versions string
	mode     string
	setup    func(h *e2eHost) func()
	want     want
	exit     int
	calls    []string
	check    func(h *e2eHost, status Status, raw []byte)
}

// run sends the step's request, runs the agent as the .path unit does and checks the answer.
func (h *e2eHost) run(step e2eStep) (Status, []byte) {
	h.t.Helper()
	if !step.again {
		h.send(step.sequence, step.versions)
	}
	h.setMode(step.mode)
	if step.setup != nil {
		defer step.setup(h)()
	}
	exit := cmdRun(context.Background(), h.agent())
	status, raw := h.status()
	if got := (want{Code: status.Code, Detail: status.Detail}); got != step.want || exit != step.exit {
		h.t.Fatalf("%s: %+v exit %d, want %+v exit %d (%s)", step.name, got, exit, step.want, step.exit, raw)
	}
	if calls := h.newCalls(); !slices.Equal(calls, step.calls) {
		h.t.Fatalf("%s: converge ran %q, want %q", step.name, calls, step.calls)
	}
	if step.check != nil {
		step.check(h, status, raw)
	}
	return status, raw
}

// holdLock holds the host lock as another run would, until undone.
func holdLock(h *e2eHost) func() {
	h.t.Helper()
	lock, err := LockHost(h.paths.HostLock, h.ids)
	if err != nil {
		h.t.Fatal(err)
	}
	return func() { lock.Close() }
}

// signalWhenWaiting sends SIGTERM to the agent once converge says it is waiting, after checking that converge holds
// the host lock; held reports what it saw.
func signalWhenWaiting(h *e2eHost, held *atomic.Bool) func() {
	waiting := filepath.Join(h.e2eDir(), "waiting")
	_ = os.Remove(waiting)
	done := make(chan struct{})
	go func() {
		defer close(done)
		for deadline := time.Now().Add(20 * time.Second); time.Now().Before(deadline); {
			if _, err := os.Stat(waiting); err == nil {
				_, busy := LockHost(h.paths.HostLock, h.ids)
				held.Store(errorCode(busy).Code == CodeHostBusy)
				select {
				case h.signals.ch <- syscall.SIGTERM:
				case <-time.After(20 * time.Second):
				}
				return
			}
			time.Sleep(5 * time.Millisecond)
		}
	}()
	return func() { <-done }
}

// TestE2ERun answers a sequence of requests on one armed host: a converge confirmed through the daemon's echo (and the
// connector fallback after it), its replay, ALREADY_CONVERGED, an old sequence, a busy host, a key set that does not
// answer, a daemon that does not echo, a SIGTERM forwarded to converge before it changed anything (retryable, never
// stored), two health rollbacks (one a SIGTERM forwarded to converge) and the T they exhaust, then a rollback that
// leaves STATE and locks the host out.
func TestE2ERun(t *testing.T) {
	h := newE2EHost(t)
	var convergedRaw []byte
	var lockHeld atomic.Bool
	steps := []e2eStep{
		{name: "converged", sequence: 4242, mode: "converged", want: want{Code: CodeConverged}, exit: exitOK,
			calls: []string{"forward converged lock echo"},
			setup: func(h *e2eHost) func() {
				h.conn.state = "failed" // slot a's connector is down
				return func() { h.conn.state = "active" }
			},
			check: func(h *e2eHost, status Status, raw []byte) {
				convergedRaw = raw
				checkE2EConverged(h, status)
			}},
		{name: "replay", again: true, mode: "converged", want: want{Code: CodeConverged}, exit: exitOK,
			check: func(h *e2eHost, _ Status, raw []byte) {
				if !bytes.Equal(raw, convergedRaw) {
					h.t.Fatalf("replay published %s, want %s", raw, convergedRaw)
				}
			}},
		{name: "already_converged", sequence: 4242, mode: "already", want: want{Code: CodeAlreadyConverged},
			exit: exitOK, calls: []string{"forward already lock echo"}},
		{name: "old_sequence", sequence: 4241, mode: "already",
			want: want{Code: CodeBundleRollback, Detail: DetailBelowFloor}, exit: exitRefused},
		{name: "host_busy", sequence: 4243, mode: "already", setup: holdLock, want: want{Code: CodeHostBusy},
			exit: exitRetryable},
		{name: "keys_unavailable", again: true, mode: "already", want: want{Code: CodeKeysUnavailable, Detail: DetailFetch},
			exit: exitRetryable, setup: func(h *e2eHost) func() {
				h.keys.failing.Store(true)
				return func() { h.keys.failing.Store(false) }
			}},
		{name: "transport_unconfirmed", again: true, mode: "already", want: want{Code: CodeTransportUnconfirmed},
			exit: exitRetryable, setup: func(h *e2eHost) func() {
				h.deaf.Store(true)
				h.config.EchoTimeout = 200 * time.Millisecond
				return func() { h.deaf.Store(false); h.config.EchoTimeout = 10 * time.Second }
			}},
		{name: "sigterm_before_change", sequence: 4243, mode: "early",
			want: want{Code: CodeTransportUnconfirmed, Detail: DetailInterrupted}, exit: exitRetryable,
			calls: []string{"forward early lock echo"},
			setup: func(h *e2eHost) func() { return signalWhenWaiting(h, &lockHeld) },
			check: func(h *e2eHost, _ Status, _ []byte) {
				state := h.state()
				_, stored := state.Lookup(h.request.RequestID, Audience(h.intentRaw))
				if budget := h.budget(h.target()); stored || state.Pending != nil || budget.Health != 0 ||
					!lockHeld.Load() {
					h.t.Fatalf("stored %v, pending %+v, budget %+v, converge held the lock: %v", stored,
						state.Pending, budget, lockHeld.Load())
				}
			}},
		{name: "health_rollback", sequence: 4243, mode: "health",
			want: want{Code: CodeRolledBackHealth, Detail: "CONVERGE_SLOT_READY_NOT_200"}, exit: exitRefused,
			calls: []string{"forward health lock echo"}, check: func(h *e2eHost, _ Status, _ []byte) {
				if budget := h.budget(h.target()); budget.Health != 1 {
					h.t.Fatalf("budget %+v", budget)
				}
			}},
		{name: "sigterm_rollback", sequence: 4243, mode: "signal",
			want: want{Code: CodeRolledBackInterrupted, Detail: CodeConvergeInterrupted}, exit: exitRefused,
			calls: []string{"forward signal lock echo"},
			setup: func(h *e2eHost) func() { return signalWhenWaiting(h, &lockHeld) },
			check: func(h *e2eHost, _ Status, _ []byte) {
				if budget := h.budget(h.target()); budget.Health != HealthBudget || !lockHeld.Load() {
					h.t.Fatalf("budget %+v, converge held the lock: %v", budget, lockHeld.Load())
				}
			}},
		{name: "target_exhausted", sequence: 4243, mode: "already",
			want: want{Code: CodeTargetExhausted, Detail: budgetDetailHealth}, exit: exitRefused},
		{name: "rollback_incomplete", sequence: 4244, versions: "synthetic versions.json v2\n", mode: "stuck",
			want: want{Code: CodeRollbackIncomplete, Detail: "CONVERGE_SLOT_READY_NOT_200"}, exit: exitRefused,
			calls: []string{"forward stuck lock echo", "rollback stuck lock"}, check: checkE2ELockedOut},
		{name: "locked", sequence: 4244, versions: "synthetic versions.json v2\n", mode: "already",
			want: want{Code: CodeHostReviewRequired}, exit: exitRefused, check: func(h *e2eHost, status Status, _ []byte) {
				if status.Lockout != CodeRollbackIncomplete {
					h.t.Fatalf("locked answer %+v", status)
				}
			}},
	}
	for _, step := range steps {
		h.run(step)
	}
	if h.keys.served.Load() == 0 || h.keys.strayed.Load() != 0 {
		t.Fatalf("key set served %d, strayed %d", h.keys.served.Load(), h.keys.strayed.Load())
	}
}

// checkE2EConverged: the floor is the request's, the daemon saw the pre-change and the confirming nonce for it, and
// the connector fallback started slot b over D-Bus once slot a's unit read failed.
func checkE2EConverged(h *e2eHost, status Status) {
	h.t.Helper()
	point := IntentPoint(h.intent)
	floor := Floor{BundleSHA256: point.BundleSHA256, Epoch: point.Epoch, Sequence: point.Sequence,
		SourceSHA: point.SourceSHA, Target: h.target()}
	if state := h.state(); state.Floor != floor || status.Target != floor.Target {
		h.t.Fatalf("floor %+v, want %+v", state.Floor, floor)
	}
	var echoed []string
	for _, seen := range h.observed() {
		if seen.RequestID == h.request.RequestID {
			echoed = append(echoed, seen.State)
		}
	}
	if !slices.Equal(echoed, []string{StateEchoing, StateConfirming}) {
		h.t.Fatalf("the daemon echoed %q", echoed)
	}
	start := "start " + SlotUnit("b") + " replace"
	if !slices.Contains(h.conn.calls, "property "+SlotUnit("a")+" ActiveState") ||
		!slices.Contains(h.conn.calls, start) {
		h.t.Fatalf("systemd calls %q", h.conn.calls)
	}
}

// checkE2ELockedOut: CONVERGE_ROLLBACK_INCOMPLETE locks the host out with the pending run kept for an arm's one more
// rollback, and STATE left.
func checkE2ELockedOut(h *e2eHost, status Status, _ []byte) {
	h.t.Helper()
	state := h.state()
	if state.Lockout != CodeRollbackIncomplete || status.Lockout != CodeRollbackIncomplete || state.Pending == nil ||
		!state.Pending.RollbackTried || state.Pending.RequestID != h.request.RequestID {
		h.t.Fatalf("state %+v", state)
	}
	if _, err := os.Stat(h.paths.ConvergeState); err != nil {
		h.t.Fatalf("STATE: %v", err)
	}
}

// The child specs the runs gave: converge.py in the request's stage, the fixed environment, the lock as fd 3 and,
// forward, the echo pipe as fd 4.
func TestE2EChildSpecs(t *testing.T) {
	h := newE2EHost(t)
	h.run(e2eStep{name: "already", sequence: 4242, mode: "already", want: want{Code: CodeAlreadyConverged},
		exit: exitOK, calls: []string{"forward already lock echo"}})
	specs := h.child.specs
	if len(specs) != 1 {
		t.Fatalf("specs %+v", specs)
	}
	spec := specs[0]
	stage := h.paths.Stage(h.request.RequestID)
	if spec.Dir != stage || spec.EchoRead == nil || spec.LockFile == nil ||
		!slices.Equal(spec.Args, ConvergeArgs(h.paths, h.request.RequestID, false)) {
		t.Fatalf("spec %+v", spec)
	}
	if _, err := os.Stat(filepath.Join(stage, "intent.json")); err != nil {
		t.Fatalf("intent.json: %v", err)
	}
	if !errors.Is(spec.EchoRead.Close(), os.ErrClosed) {
		t.Fatal("the agent left the echo pipe open")
	}
}
