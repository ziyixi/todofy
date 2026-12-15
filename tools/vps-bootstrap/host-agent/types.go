package main

// The contract's data. Every struct that root writes declares its fields in key order, so Encode gives the canonical
// bytes the fixtures hold.

// Intent is what the intent job signs (contract "Intent"). Its canonical bytes are json.Marshal of this struct.
type Intent struct {
	BundleBytes   int64  `json:"bundle_bytes"`
	BundleSHA256  string `json:"bundle_sha256"`
	Epoch         int64  `json:"epoch"`
	RepositoryID  string `json:"repository_id"`
	SchemaVersion int64  `json:"schema_version"`
	Sequence      int64  `json:"sequence"`
	SourceSHA     string `json:"source_sha"`
}

// Request is request/request.json: the intent's exact bytes as a string, the attempt's UUID and the token.
type Request struct {
	Intent    string `json:"intent"`
	Protocol  string `json:"protocol"`
	RequestID string `json:"request_id"`
	Token     string `json:"token"`
}

// Echo is request/echo.json: the daemon's echo of a root nonce for one request.
type Echo struct {
	Nonce     string `json:"nonce"`
	Protocol  string `json:"protocol"`
	RequestID string `json:"request_id"`
}

// Status is status/status.json, always all 13 fields.
type Status struct {
	Code        string `json:"code"`
	Detail      string `json:"detail"`
	Epoch       int64  `json:"epoch"`
	Lockout     string `json:"lockout"`
	Protocol    string `json:"protocol"`
	RequestID   string `json:"request_id"`
	RetryStreak int    `json:"retry_streak"`
	RootNonce   string `json:"root_nonce"`
	Sequence    int64  `json:"sequence"`
	SourceSHA   string `json:"source_sha"`
	State       string `json:"state"`
	Target      string `json:"target"`
	Updated     string `json:"updated"`
}

// Policy is the trust policy (the installed host-agent-policy.json, or a bundle's trust-policy.json).
type Policy struct {
	Environment        string   `json:"environment"`
	Epoch              int64    `json:"epoch"`
	EventNames         []string `json:"event_names"`
	Issuer             string   `json:"issuer"`
	JobWorkflowRef     string   `json:"job_workflow_ref"`
	JWKSURL            string   `json:"jwks_url"`
	Kind               string   `json:"kind"`
	MaxIATAheadSeconds int64    `json:"max_iat_ahead_seconds"`
	Protocol           string   `json:"protocol"`
	Ref                string   `json:"ref"`
	RefType            string   `json:"ref_type"`
	Repository         string   `json:"repository"`
	RepositoryID       string   `json:"repository_id"`
	RunnerEnvironment  string   `json:"runner_environment"`
	SchemaVersion      int64    `json:"schema_version"`
	WorkflowRef        string   `json:"workflow_ref"`
}

// Policy kinds.
const (
	KindProduction = "production"
	KindDrill      = "drill"
)

// Claims are the token claims the policy checks; a string claim the token lacks is "".
type Claims struct {
	Aud               string
	Environment       string
	EventName         string
	IAT               int64
	Iss               string
	JobWorkflowRef    string
	JobWorkflowSHA    string
	Ref               string
	RefType           string
	Repository        string
	RepositoryID      string
	RunnerEnvironment string
	SHA               string
	WorkflowRef       string
}

// JWTHeader is the token header's fields the agent reads.
type JWTHeader struct {
	Alg string
	Kid string
	Typ string
}

// JWT is a parsed compact token: its header, claims, the signing input as received and the signature bytes.
type JWT struct {
	Header       JWTHeader
	Claims       Claims
	SigningInput []byte
	Signature    []byte
}

// Manifest is the bundle's manifest.json as the agent reads it; other keys are left to the installer.
type Manifest struct {
	Files         map[string]string `json:"files"`
	Profile       ManifestProfile   `json:"profile"`
	SchemaVersion int64             `json:"schema_version"`
	SourceSHA     string            `json:"source_sha"`
}

// ManifestProfile is the part of the bundle's profile the arm compares with the host.
type ManifestProfile struct {
	Namespace       string `json:"namespace"`
	ObserverNodeKey string `json:"observer_node_key"`
	StateRoot       string `json:"state_root"`
}

// Sequence is the bundle's sequence.json.
type Sequence struct {
	Epoch     int64  `json:"epoch"`
	Protocol  string `json:"protocol"`
	Sequence  int64  `json:"sequence"`
	SourceSHA string `json:"source_sha"`
}

// Bundle is a staged (or, for verify, scanned) bundle: what step 9 and 10 need.
type Bundle struct {
	Manifest       Manifest
	ManifestSHA256 string // the SHA-256 of manifest.json, re-checked before a retained-stage rollback
	Sequence       Sequence
	Policy         Policy // the bundle's trust-policy.json
	Target         string // T
	Dir            string // the extracted bundle/ directory; "" for verify
}

// Point is an intent's place in the order, with what it names.
type Point struct {
	BundleSHA256 string `json:"bundle_sha256"`
	Epoch        int64  `json:"epoch"`
	Sequence     int64  `json:"sequence"`
	SourceSHA    string `json:"source_sha"`
}

// Floor is the last converged intent and its target.
type Floor struct {
	BundleSHA256 string `json:"bundle_sha256"`
	Epoch        int64  `json:"epoch"`
	Sequence     int64  `json:"sequence"`
	SourceSHA    string `json:"source_sha"`
	Target       string `json:"target"`
}

// Budget is one target's spent rollbacks and the highest (epoch, sequence) that spent them.
type Budget struct {
	Epoch       int64  `json:"epoch"`
	Health      int    `json:"health"`
	Sequence    int64  `json:"sequence"`
	Target      string `json:"target"`
	Unconfirmed int    `json:"unconfirmed"`
}

// ReplayEntry is a stored answer.
type ReplayEntry struct {
	Answer    Status `json:"answer"`
	Audience  string `json:"audience"`
	RequestID string `json:"request_id"`
}

// PendingRun is the converge run in progress (written before converge starts): what its request named, so an
// interrupted run is answered, and its floor raised, as the run itself would have.
type PendingRun struct {
	Audience       string `json:"audience"`
	BundleSHA256   string `json:"bundle_sha256"`
	Epoch          int64  `json:"epoch"`
	ManifestSHA256 string `json:"manifest_sha256"`
	RequestID      string `json:"request_id"`
	RollbackTried  bool   `json:"rollback_tried"`
	Sequence       int64  `json:"sequence"`
	SourceSHA      string `json:"source_sha"`
	Stage          string `json:"stage"`
	Started        string `json:"started"`
	Target         string `json:"target"`
}

// Stages names the stages kept besides a pending run's.
type Stages struct {
	Converged string `json:"converged"`
	Current   string `json:"current"`
}

// Streak counts one retryable code answering one audience in a row.
type Streak struct {
	Audience string `json:"audience"`
	Code     string `json:"code"`
	Count    int    `json:"count"`
}

// AgentState is state/agent.json, root's only.
type AgentState struct {
	Budgets  []Budget      `json:"budgets"`
	Floor    Floor         `json:"floor"`
	Lockout  string        `json:"lockout"`
	Pending  *PendingRun   `json:"pending"`
	Protocol string        `json:"protocol"`
	Replay   []ReplayEntry `json:"replay"`
	Seen     []Point       `json:"seen"`
	Stages   Stages        `json:"stages"`
	Streak   Streak        `json:"streak"`
}

// ArmConfig is the configuration the arm compares with what the host shows.
type ArmConfig struct {
	Namespace string `json:"namespace"`
	NodeKey   string `json:"node_key"`
	StateRoot string `json:"state_root"`
}

// ArmMarker is state/armed.json: the baseline the first arm saw and the floor every arm set.
type ArmMarker struct {
	Baseline               map[string]string `json:"baseline"`
	CompletionMarkerSHA256 string            `json:"completion_marker_sha256"`
	Config                 ArmConfig         `json:"config"`
	Epoch                  int64             `json:"epoch"`
	FloorEpoch             int64             `json:"floor_epoch"`
	FloorSequence          int64             `json:"floor_sequence"`
	InstallSourceSHA       string            `json:"install_source_sha"`
	Mode                   string            `json:"mode"`
	Protocol               string            `json:"protocol"`
	Sequence               int64             `json:"sequence"`
	SourceSHA              string            `json:"source_sha"`
	Unverified             []string          `json:"unverified"`
}

// Installed is state/installed.json: the agent's own components and the (epoch, sequence) that put them there.
type Installed struct {
	Epoch     int64             `json:"epoch"`
	Files     map[string]string `json:"files"` // agent, policy, path_unit, service_unit, recover_unit
	Protocol  string            `json:"protocol"`
	Sequence  int64             `json:"sequence"`
	SourceSHA string            `json:"source_sha"`
}

// ArmReport is status/arm.json.
type ArmReport struct {
	Cleared       []string `json:"cleared"`
	Epoch         int64    `json:"epoch"`
	FloorEpoch    int64    `json:"floor_epoch"`
	FloorSequence int64    `json:"floor_sequence"`
	Mode          string   `json:"mode"`
	Protocol      string   `json:"protocol"`
	Sequence      int64    `json:"sequence"`
	SourceSHA     string   `json:"source_sha"`
	Unverified    []string `json:"unverified"`
	Updated       string   `json:"updated"`
}

// RefusedFile is one file a refused arm names: its category and, for public renderings and pinned binaries, its
// SHA-256.
type RefusedFile struct {
	Category string `json:"category"`
	SHA256   string `json:"sha256"`
}

// ArmRefusal is status/arm-refusal.json.
type ArmRefusal struct {
	Code      string        `json:"code"`
	Protocol  string        `json:"protocol"`
	Refused   []RefusedFile `json:"refused"`
	Sequence  int64         `json:"sequence"`
	SourceSHA string        `json:"source_sha"`
	Updated   string        `json:"updated"`
}

// ArmBaseline is the bundle's arm-baseline.json: the digests a first arm accepts per category.
type ArmBaseline struct {
	Accepted      map[string][]string `json:"accepted"`
	Protocol      string              `json:"protocol"`
	SchemaVersion int64               `json:"schema_version"`
}

// The arm's file categories (fixtures/arm-cases.json "categories").
const (
	CategoryAgentBinary     = "agent_binary"
	CategoryConnectorCopy   = "connector_copy"
	CategoryK3sBinary       = "k3s_binary"
	CategoryK3sConfig       = "k3s_config"
	CategoryK3sUnit         = "k3s_unit"
	CategoryLegacyUnit      = "legacy_unit"
	CategoryObserverProfile = "observer_profile"
	CategorySlotUnit        = "slot_unit"
	CategoryUpgradePathUnit = "upgrade_path_unit"
	CategoryUpgradeService  = "upgrade_service_unit"
)

// Answer is one run's outcome before it becomes a status: the code, its detail and what the run knew.
type Answer struct {
	Code      string
	Detail    string
	RequestID string
	Audience  string
	Intent    *Intent
	Target    string
	Lockout   string
}

// ConvergeResult is converge's result line, parsed.
type ConvergeResult struct {
	Status    string // converged, already_converged, rolled_back, refused, failed
	ErrorCode string
}
