package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"io"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"
)

// Every effect the agent has outside its own files goes through one of these, so tests replace each with a fake.

// IDs are the owners the agent expects: root's and the daemon's users, and their groups (on the host each group has its
// user's number). Tests use their own uid and gid.
type IDs struct {
	Root        int
	Daemon      int
	RootGroup   int
	DaemonGroup int
}

// HostIDs are the IDs on the host.
var HostIDs = IDs{Root: RootUID, Daemon: DaemonUID, RootGroup: RootGID, DaemonGroup: DaemonGID}

// Clock is wall time and waiting.
type Clock interface {
	Now() time.Time
	// After is time.After: one value once d has passed.
	After(d time.Duration) <-chan time.Time
}

// Random gives root's echo nonces.
type Random interface {
	// Nonce is 16 fresh random bytes as lowercase hex.
	Nonce() (string, error)
}

// KeyFetcher reads GitHub's key set: one GET of url with no proxy, at most MaxJWKSBytes+1 bytes, within timeout.
// A transport failure, a status other than 200 or a timeout is INTENT_KEYS_UNAVAILABLE.
type KeyFetcher interface {
	Fetch(ctx context.Context, url string, timeout time.Duration) ([]byte, error)
}

// BundleScanner checks a bundle tar without extracting it (verify, and the arm's own image check): every tar rule,
// the manifest, sequence.json, the bundle's trust policy and T, against intent and the installed policy.
type BundleScanner interface {
	Scan(tar io.Reader, intent Intent, installed Policy) (Bundle, error)
}

// BundlePolicyCheck checks a bundle's own trust-policy.json against the intent and the installed policy (policy.go
// CheckBundlePolicy): the bundle rules take it as a dependency, so they are tested with a fake.
type BundlePolicyCheck func(raw []byte, intent Intent, installed Policy) (Policy, error)

// Systemd is the slice of systemd the arm uses, over D-Bus (systemd.go): the arm Job reaches the host's manager
// through its private socket, never through systemctl.
type Systemd interface {
	// Reload is daemon-reload, waiting until the manager has read the unit files again.
	Reload(ctx context.Context) error
	// Enable enables the unit files by name ([Install] symlinks), not runtime, not forced.
	Enable(ctx context.Context, units []string) error
	// Start starts a unit in "replace" mode and waits for the job's result; any result but "done" is an error.
	Start(ctx context.Context, unit string) error
	// Queue starts a unit in "replace" mode without waiting for the job: a oneshot's job ends only when its run does.
	Queue(ctx context.Context, unit string) error
	// ActiveState is the unit's ActiveState property ("active", "inactive", "failed", ...).
	ActiveState(ctx context.Context, unit string) (string, error)
	// SubState is the unit's SubState property ("running", "start", "auto-restart", ...).
	SubState(ctx context.Context, unit string) (string, error)
	Close()
}

// SystemdDialer opens a Systemd session; the arm dials once per run.
type SystemdDialer func(ctx context.Context, socket string) (Systemd, error)

// ChildSpec is how a converge child starts: the fixed interpreter and argv, the fixed environment, the held host
// lock as fd 3 and, for a forward converge, the echo pipe's read end as fd 4.
type ChildSpec struct {
	Path     string   // PythonPath
	Args     []string // argv after Path
	Env      []string // exactly [FixedPath]
	Dir      string
	LockFile *os.File // becomes fd 3
	EchoRead *os.File // becomes fd 4; nil for --rollback
}

// Child is a running converge.
type Child interface {
	// Stdout is the child's standard output, read line by line until EOF.
	Stdout() io.Reader
	// Signal sends sig to the child alone (never to its process group).
	Signal(sig os.Signal) error
	// Wait waits for exit and gives the exit status; a child killed by a signal is -1.
	Wait() (int, error)
}

// ConvergeRunner starts converge children (converge.go execRunner on the host).
type ConvergeRunner interface {
	Start(ctx context.Context, spec ChildSpec) (Child, error)
}

// Signals delivers SIGTERM and SIGINT sent to the agent (systemd's stop), for forwarding to the child.
type Signals interface {
	C() <-chan os.Signal
	Stop()
}

// Config is the agent's tunables after bounds checks.
type Config struct {
	EchoTimeout time.Duration
	Poll        time.Duration
	JWKSTimeout time.Duration
}

// Agent bundles everything one run needs.
type Agent struct {
	Paths       Paths
	IDs         IDs
	Config      Config
	Clock       Clock
	Random      Random
	Keys        KeyFetcher
	CheckPolicy BundlePolicyCheck // the staged bundle's own trust policy; nil is CheckBundlePolicy
	Runner      ConvergeRunner
	Signals     Signals
	Dial        SystemdDialer // the connector fallback's systemd (the host's private socket)
	Stdout      io.Writer     // one JSON line per run, for the journal

	stop *stopFlag // a stop any wait of this run received; Run sets it
}

// SystemdSocket is the manager's private socket: root reaches it without a system bus.
const SystemdSocket = "/run/systemd/private"

// envBound is one bounded override: a decimal number of seconds within [Min, Max].
type envBound struct {
	Name     string
	Min, Max float64
	Default  time.Duration
}

// The overrides a root-only drop-in may set (the drill shortens the echo window).
var envBounds = []envBound{
	{Name: "HOST_AGENT_ECHO_TIMEOUT", Min: 5, Max: 300, Default: DefaultEchoTimeout},
	{Name: "HOST_AGENT_POLL_INTERVAL", Min: 0.1, Max: 10, Default: DefaultPoll},
	{Name: "HOST_AGENT_JWKS_TIMEOUT", Min: 1, Max: 60, Default: DefaultJWKSTimeout},
}

// ConfigFromEnv reads the bounded overrides; any value that is not a number within bounds is AGENT_CONFIG_INVALID.
func ConfigFromEnv(getenv func(string) string) (Config, error) {
	values := make([]time.Duration, len(envBounds))
	for index, bound := range envBounds {
		values[index] = bound.Default
		raw := getenv(bound.Name)
		if raw == "" {
			continue
		}
		seconds, err := strconv.ParseFloat(raw, 64)
		if err != nil || !(seconds >= bound.Min && seconds <= bound.Max) { // NaN fails both
			return Config{}, refuse(CodeAgentConfigInvalid, "environment")
		}
		values[index] = time.Duration(seconds * float64(time.Second))
	}
	return Config{EchoTimeout: values[0], Poll: values[1], JWKSTimeout: values[2]}, nil
}

// realClock is the host's clock.
type realClock struct{}

func (realClock) Now() time.Time                         { return time.Now().UTC() }
func (realClock) After(d time.Duration) <-chan time.Time { return time.After(d) }

// cryptoRandom draws nonces from the kernel.
type cryptoRandom struct{}

func (cryptoRandom) Nonce() (string, error) {
	raw := make([]byte, 16)
	if _, err := rand.Read(raw); err != nil {
		return "", refuse(CodeHostStateInvalid, "random")
	}
	return hex.EncodeToString(raw), nil
}

// osSignals is SIGTERM and SIGINT to this process.
type osSignals struct{ ch chan os.Signal }

func newOSSignals() Signals {
	ch := make(chan os.Signal, 4)
	signal.Notify(ch, syscall.SIGTERM, syscall.SIGINT)
	return osSignals{ch: ch}
}

func (s osSignals) C() <-chan os.Signal { return s.ch }
func (s osSignals) Stop()               { signal.Stop(s.ch) }
