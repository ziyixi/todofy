package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"path/filepath"
	"regexp"
	"time"
)

// Protocol names host-converge-v1 (contracts/host-converge-v1): the marker status/protocol holds it alone, and every
// request, echo, status and record carries it.
const Protocol = "host-converge-v1"

// AudiencePrefix starts every token audience: the prefix, then the lowercase hex SHA-256 of the intent bytes.
const AudiencePrefix = Protocol + ":"

// AgentRevision is the agent's own revision within the protocol; selftest prints it.
const AgentRevision = 1

// The release daemon's UID (platform-runtime's runAsUser), owner of every file it writes; root owns the rest.
const (
	DaemonUID = 10001
	RootUID   = 0
)

// GitHub's issuer and key set: the only ones any policy of this contract names.
const (
	GitHubIssuer  = "https://token.actions.githubusercontent.com"
	GitHubJWKSURL = "https://token.actions.githubusercontent.com/.well-known/jwks"
)

// Every child the agent starts gets this environment alone; converge runs with this interpreter and flags.
const (
	FixedPath   = "PATH=/usr/sbin:/usr/bin:/sbin:/bin"
	PythonPath  = "/usr/bin/python3"
	LockFD      = 3 // the held host lock, inherited by converge (--lock-fd)
	EchoFD      = 4 // the read end of the confirmation pipe (--echo-fd)
	ConfirmLine = "confirmed\n"
)

// ConvergeEvent is converge's event name on every line it prints.
const ConvergeEvent = "vps_host_converge"

// Limits on everything the agent reads or keeps.
const (
	MaxRequestBytes  = 16 << 10
	MaxEchoBytes     = 512
	MaxIntentBytes   = 1 << 10
	MaxTokenBytes    = 8 << 10
	MaxBundleBytes   = 128 << 20
	MaxJWKSBytes     = 64 << 10
	MaxJWKSKeys      = 32
	MaxManifestBytes = 1 << 20
	MaxSmallFile     = 16 << 10 // sequence.json, a policy, armed.json, installed.json
	MaxStateBytes    = 256 << 10
	MaxResultLine    = 4 << 10
	MaxTarEntries    = 4096
	MaxTarFileBytes  = 128 << 20
	MaxPathBytes     = 255
	MaxPathParts     = 16
	MaxSafeInteger   = 1<<53 - 1
	ReplayLimit      = 32
	SeenLimit        = 32
	BudgetTargets    = 16
	HealthBudget     = 2
	UnconfirmedLimit = 3
	StreakAlarm      = 3
)

// Defaults a root-only drop-in may shorten for the drill, within bounds (deps.go ConfigFromEnv).
const (
	DefaultEchoTimeout  = 120 * time.Second
	DefaultPoll         = time.Second
	DefaultJWKSTimeout  = 20 * time.Second
	DefaultMaxIATAhead  = 300 * time.Second
	ConvergeConfirmWait = 600 * time.Second // converge's own window; the agent only answers it
)

var (
	sha256Pattern    = regexp.MustCompile(`^[0-9a-f]{64}$`)
	sourcePattern    = regexp.MustCompile(`^[0-9a-f]{40}$`)
	noncePattern     = regexp.MustCompile(`^[0-9a-f]{32}$`)
	requestIDPattern = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
	digitsPattern    = regexp.MustCompile(`^[1-9][0-9]{0,19}$`)
	tokenPattern     = regexp.MustCompile(`^[A-Za-z0-9_.-]*$`)
	codePattern      = regexp.MustCompile(`^[A-Z][A-Z0-9_]{0,63}$`)
	detailPattern    = regexp.MustCompile(`^[A-Za-z0-9_]{0,64}$`)
)

// codeError is a fixed, safe code (codes.go): the only error text a status, a log line or a refusal carries. Detail
// is a fixed check name or converge's own code, never file content.
type codeError struct {
	Code   string
	Detail string
}

func (e *codeError) Error() string {
	if e.Detail == "" {
		return e.Code
	}
	return e.Code + "/" + e.Detail
}

// refuse is the error for code with a detail.
func refuse(code, detail string) error { return &codeError{Code: code, Detail: detail} }

// codeOf splits an error into its code and detail; any error that is not a codeError is HOST_STATE_INVALID, so an
// unexpected failure never passes for a retryable one.
func codeOf(err error) (string, string) {
	var coded *codeError
	if errors.As(err, &coded) {
		return coded.Code, coded.Detail
	}
	return CodeHostStateInvalid, "unexpected"
}

// errNotImplemented marks the skeleton's bodies until each work package lands (PLAN.md).
var errNotImplemented = refuse(CodeHostStateInvalid, "not_implemented")

// Encode is the canonical form of root's files: compact JSON in key order (struct fields are declared in key
// order), no HTML escaping, and a final newline.
func Encode(value any) []byte {
	var out bytes.Buffer
	encoder := json.NewEncoder(&out)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		panic(err) // Only the protocol's own structs are encoded.
	}
	return out.Bytes()
}

// decodeOne reads exactly one JSON value and nothing after it; strict refuses unknown fields.
func decodeOne(raw []byte, value any, strict bool) error {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	if strict {
		decoder.DisallowUnknownFields()
	}
	if err := decoder.Decode(value); err != nil {
		return err
	}
	if _, err := decoder.Token(); !errors.Is(err, io.EOF) {
		return errors.New("trailing data")
	}
	return nil
}

// Paths are the host's files under one root: "/" on the host, the host's mount in the arm Job, a temporary
// directory in tests. Every path the agent touches comes from here.
type Paths struct {
	Root          string
	HostLock      string // the shared host lock (connector-upgrade-v1 rule 8)
	Control       string // /var/lib/personal-cloud/host-converge
	RequestDir    string
	StatusDir     string
	StateDir      string
	StageDir      string
	Marker        string // status/protocol
	Status        string // status/status.json
	ArmReport     string // status/arm.json
	ArmRefusal    string // status/arm-refusal.json
	AgentState    string // state/agent.json
	Armed         string // state/armed.json
	Installed     string // state/installed.json
	ConvergeState string // converge's working directory (STATE)
	ConvergeMark  string // the converge marker (recover.CONVERGE_MARKER)
	Completion    string // the install's completion marker
	ConnectorBase string // the connector slots, active-slot and the bridge's helper
	BridgeHistory string // the bridge's committed history (connector-upgrade-v1)
	AgentBinary   string
	AgentPolicy   string
	SystemdDir    string
	OSRelease     string
	K3sConfig     string
	AppArmorDir   string
}

// Unit names (units/ holds their templates).
const (
	PathUnit    = "host-converge.path"
	ServiceUnit = "host-converge.service"
	RecoverUnit = "host-converge-recover.service"
)

// PathsUnder lays the contract's paths under root.
func PathsUnder(root string) Paths {
	at := func(path string) string { return filepath.Join(root, path) }
	control := at("/var/lib/personal-cloud/host-converge")
	return Paths{
		Root:          root,
		HostLock:      at("/var/lib/personal-cloud/host.lock"),
		Control:       control,
		RequestDir:    filepath.Join(control, "request"),
		StatusDir:     filepath.Join(control, "status"),
		StateDir:      filepath.Join(control, "state"),
		StageDir:      filepath.Join(control, "state", "stage"),
		Marker:        filepath.Join(control, "status", "protocol"),
		Status:        filepath.Join(control, "status", "status.json"),
		ArmReport:     filepath.Join(control, "status", "arm.json"),
		ArmRefusal:    filepath.Join(control, "status", "arm-refusal.json"),
		AgentState:    filepath.Join(control, "state", "agent.json"),
		Armed:         filepath.Join(control, "state", "armed.json"),
		Installed:     filepath.Join(control, "state", "installed.json"),
		ConvergeState: at("/var/lib/personal-cloud/converge"),
		ConvergeMark:  at("/etc/rancher/k3s/personal-cloud-converge.json"),
		Completion:    at("/etc/rancher/k3s/personal-cloud-bootstrap.json"),
		ConnectorBase: at("/usr/local/libexec/personal-cloud"),
		BridgeHistory: at("/var/lib/personal-cloud/connector-upgrade/state/committed.json"),
		AgentBinary:   at("/usr/local/libexec/personal-cloud/host-agent"),
		AgentPolicy:   at("/usr/local/libexec/personal-cloud/host-agent-policy.json"),
		SystemdDir:    at("/etc/systemd/system"),
		OSRelease:     at("/etc/os-release"),
		K3sConfig:     at("/etc/rancher/k3s/config.yaml"),
		AppArmorDir:   at("/etc/apparmor.d"),
	}
}

// Stage is one staging directory under state/stage/: the request's UUID, or arm-<sequence> for the arm's.
func (p Paths) Stage(name string) string { return filepath.Join(p.StageDir, name) }

// dirSpec is one directory the arm creates and the agent and selftest check, with its owner and mode (contract
// "Files").
type dirSpec struct {
	Path     string
	UID, GID int
	Mode     uint32
}

// Layout is the host-converge directories in creation order, owned per ids.
func (p Paths) Layout(ids IDs) []dirSpec {
	return []dirSpec{
		{Path: p.Control, UID: ids.Root, GID: ids.Root, Mode: 0o755},
		{Path: p.StateDir, UID: ids.Root, GID: ids.Root, Mode: 0o700},
		{Path: p.RequestDir, UID: ids.Daemon, GID: ids.Daemon, Mode: 0o700},
		{Path: p.StatusDir, UID: ids.Root, GID: ids.Daemon, Mode: 0o750},
	}
}
