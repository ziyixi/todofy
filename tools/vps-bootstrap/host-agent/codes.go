package main

// The closed code set of contracts/host-converge-v1 (fixtures/codes.json; codes_test.go compares the two).

// Class is what a code means for storage, budgets and retries.
type Class string

const (
	ClassSuccess   Class = "success"   // stored; raises the floor
	ClassCounted   Class = "counted"   // stored; spends the target's budget
	ClassTerminal  Class = "terminal"  // stored; final for this intent
	ClassLockout   Class = "lockout"   // stored; every later request answers HOST_REVIEW_REQUIRED
	ClassRetryable Class = "retryable" // never stored; the host is unchanged, send again
	ClassRejected  Class = "rejected"  // never stored; the daemon's file is unusable and names nothing
	ClassLocked    Class = "locked"    // never stored; the lockout stays until an arm
	ClassHost      Class = "host"      // never stored; root cannot run until an install, converge or arm
	ClassStalled   Class = "stalled"   // the daemon's: sent again only for a new intent or sign of life
)

// The states a status reports.
const (
	StateReceived         = "received"
	StateEchoing          = "echoing"
	StateConverging       = "converging"
	StateConfirming       = "confirming"
	StateConverged        = "converged"
	StateAlreadyConverged = "already_converged"
	StateRolledBack       = "rolled_back"
	StateRefused          = "refused"
	StateFailed           = "failed"
)

// Root's codes (the agent's status.json).
const (
	CodeConverged             = "CONVERGED"
	CodeAlreadyConverged      = "ALREADY_CONVERGED"
	CodeRolledBackHealth      = "ROLLED_BACK_HEALTH"
	CodeRolledBackInterrupted = "ROLLED_BACK_INTERRUPTED"
	CodeRolledBackUnconfirmed = "ROLLED_BACK_UNCONFIRMED"
	CodeIntentInvalid         = "INTENT_INVALID"
	CodeIntentKeyUnknown      = "INTENT_KEY_UNKNOWN"
	CodeBundleInvalid         = "BUNDLE_INVALID"
	CodeBundleRollback        = "BUNDLE_ROLLBACK"
	CodeTargetExhausted       = "TARGET_EXHAUSTED"
	CodeConvergeRefused       = "CONVERGE_REFUSED"
	CodeRollbackIncomplete    = "CONVERGE_ROLLBACK_INCOMPLETE"
	CodeK3sBinaryReview       = "CONVERGE_K3S_BINARY_REVIEW_REQUIRED"
	CodeStageMissing          = "STAGE_MISSING"
	CodeHostStateInvalid      = "HOST_STATE_INVALID"
	CodeHostBusy              = "HOST_BUSY"
	CodeRequestMissing        = "REQUEST_MISSING"
	CodeKeysUnavailable       = "INTENT_KEYS_UNAVAILABLE"
	CodeBundleIncomplete      = "BUNDLE_INCOMPLETE"
	CodeTransportUnconfirmed  = "TRANSPORT_UNCONFIRMED"
	CodeHelperRunning         = "CONVERGE_UPGRADE_HELPER_RUNNING"
	CodeClusterUnavailable    = "CONVERGE_CLUSTER_UNAVAILABLE"
	CodeDownloadFailed        = "BINARY_DOWNLOAD_FAILED"
	CodeRequestUnsafe         = "REQUEST_UNSAFE"
	CodeRequestTooLarge       = "REQUEST_TOO_LARGE"
	CodeRequestInvalid        = "REQUEST_INVALID"
	CodeHostReviewRequired    = "HOST_REVIEW_REQUIRED"
	CodeHostLockInvalid       = "HOST_LOCK_INVALID"
	CodeAgentConfigInvalid    = "AGENT_CONFIG_INVALID"
)

// The arm's, selftest's and verify's own codes.
const (
	CodeArmed                = "ARMED"
	CodeRearmed              = "REARMED"
	CodeArmHostBusy          = "ARM_HOST_BUSY"
	CodeArmSystemd           = "ARM_SYSTEMD_UNAVAILABLE"
	CodeArmOS                = "ARM_OS_UNSUPPORTED"
	CodeArmNode              = "ARM_NODE_MISMATCH"
	CodeArmCompletion        = "ARM_COMPLETION_MARKER_INVALID"
	CodeArmBootstrapState    = "ARM_BOOTSTRAP_STATE_INVALID"
	CodeArmConvergeState     = "ARM_CONVERGE_STATE_PRESENT"
	CodeArmConfig            = "ARM_CONFIG_MISMATCH"
	CodeArmBaselineUnknown   = "ARM_BASELINE_UNKNOWN"
	CodeArmNodeAddress       = "ARM_NODE_ADDRESS_REVIEW_REQUIRED"
	CodeArmBundleInvalid     = "ARM_BUNDLE_INVALID"
	CodeArmHostLockInvalid   = "ARM_HOST_LOCK_INVALID"
	CodeArmHostStateInvalid  = "ARM_HOST_STATE_INVALID"
	CodeArmWriteFailed       = "ARM_WRITE_FAILED"
	CodeSelftestOK           = "SELFTEST_OK"
	CodeSelftestPolicy       = "SELFTEST_POLICY_INVALID"
	CodeSelftestLayout       = "SELFTEST_LAYOUT_INVALID"
	CodeVerified             = "VERIFIED"
	CodePolicyInvalid        = "POLICY_INVALID"
	CodeConvergeHostBusy     = "CONVERGE_HOST_BUSY"      // converge's, answered as HOST_BUSY
	CodeConvergeUnconfirmed  = "CONVERGE_UNCONFIRMED"    // converge v2's post-change rollback
	CodeConvergeInterrupted  = "CONVERGE_INTERRUPTED"    // converge stopped: rolled back, or refused before any change
	DetailConvergeNoResult   = "CONVERGE_RESULT_MISSING" // detail when converge printed no valid result line
	CodeConvergeSelftestFail = "CONVERGE_AGENT_SELFTEST_FAILED"
)

// codeInfo is one row of the table.
type codeInfo struct {
	Class Class
	Side  string // root, daemon, github, arm, selftest, verify
	State string // the status state root publishes it with; "" for the other sides
}

// Codes is the closed table, the same as fixtures/codes.json.
var Codes = map[string]codeInfo{
	CodeConverged:        {ClassSuccess, "root", StateConverged},
	CodeAlreadyConverged: {ClassSuccess, "root", StateAlreadyConverged},

	CodeRolledBackHealth:      {ClassCounted, "root", StateRolledBack},
	CodeRolledBackInterrupted: {ClassCounted, "root", StateRolledBack},
	CodeRolledBackUnconfirmed: {ClassCounted, "root", StateRolledBack},

	CodeIntentInvalid:    {ClassTerminal, "root", StateRefused},
	CodeIntentKeyUnknown: {ClassTerminal, "root", StateRefused},
	CodeBundleInvalid:    {ClassTerminal, "root", StateRefused},
	CodeBundleRollback:   {ClassTerminal, "root", StateRefused},
	CodeTargetExhausted:  {ClassTerminal, "root", StateRefused},
	CodeConvergeRefused:  {ClassTerminal, "root", StateRefused},
	"CONVERGE_CONNECTOR_DOWNGRADE_REVIEW_REQUIRED":    {ClassTerminal, "root", StateRefused},
	"CONVERGE_CONNECTOR_HISTORY_INVALID":              {ClassTerminal, "root", StateRefused},
	"CONVERGE_CONNECTOR_SHA_CONFLICT_REVIEW_REQUIRED": {ClassTerminal, "root", StateRefused},
	"CONVERGE_CONNECTOR_UNIT_REVIEW_REQUIRED":         {ClassTerminal, "root", StateRefused},
	"CONVERGE_HOST_CONFIGURATION_REVIEW_REQUIRED":     {ClassTerminal, "root", StateRefused},
	"CONVERGE_K3S_CONFIGURATION_REVIEW_REQUIRED":      {ClassTerminal, "root", StateRefused},
	"CONVERGE_K3S_VERSION_SKEW_REVIEW_REQUIRED":       {ClassTerminal, "root", StateRefused},

	CodeRollbackIncomplete: {ClassLockout, "root", StateFailed},
	CodeK3sBinaryReview:    {ClassLockout, "root", StateRefused},
	CodeStageMissing:       {ClassLockout, "root", StateFailed},
	CodeHostStateInvalid:   {ClassLockout, "root", StateFailed},

	CodeHostBusy:             {ClassRetryable, "root", StateRefused},
	CodeRequestMissing:       {ClassRetryable, "root", StateRefused},
	CodeKeysUnavailable:      {ClassRetryable, "root", StateRefused},
	CodeBundleIncomplete:     {ClassRetryable, "root", StateRefused},
	CodeTransportUnconfirmed: {ClassRetryable, "root", StateRefused},
	CodeHelperRunning:        {ClassRetryable, "root", StateRefused},
	CodeClusterUnavailable:   {ClassRetryable, "root", StateRefused},
	CodeDownloadFailed:       {ClassRetryable, "root", StateRefused},

	CodeRequestUnsafe:   {ClassRejected, "root", StateRefused},
	CodeRequestTooLarge: {ClassRejected, "root", StateRefused},
	CodeRequestInvalid:  {ClassRejected, "root", StateRefused},

	CodeHostReviewRequired: {ClassLocked, "root", StateRefused},
	CodeHostLockInvalid:    {ClassHost, "root", StateFailed},
	CodeAgentConfigInvalid: {ClassHost, "root", StateFailed},

	"NEWSLETTER_ACTIVE":         {ClassRetryable, "daemon", ""},
	"RELEASE_ACTIVE":            {ClassRetryable, "daemon", ""},
	"UNARMED":                   {ClassRetryable, "daemon", ""},
	"HOST_CONVERGE_IN_PROGRESS": {ClassRetryable, "daemon", ""},
	"INTENT_NOT_CURRENT":        {ClassTerminal, "daemon", ""},
	"HOST_AGENT_UNRESPONSIVE":   {ClassStalled, "daemon", ""},
	"HOST_CONVERGE_STALLED":     {ClassStalled, "daemon", ""},
	"PRIVATE_LANE_BUSY":         {ClassRetryable, "github", ""},
	"HOST_INTENT_UNSUPPORTED":   {ClassTerminal, "github", ""},

	CodeArmed:               {ClassSuccess, "arm", ""},
	CodeRearmed:             {ClassSuccess, "arm", ""},
	CodeArmHostBusy:         {ClassRetryable, "arm", ""},
	CodeArmSystemd:          {ClassRetryable, "arm", ""},
	CodeArmOS:               {ClassTerminal, "arm", ""},
	CodeArmNode:             {ClassTerminal, "arm", ""},
	CodeArmCompletion:       {ClassTerminal, "arm", ""},
	CodeArmBootstrapState:   {ClassTerminal, "arm", ""},
	CodeArmConvergeState:    {ClassTerminal, "arm", ""},
	CodeArmConfig:           {ClassTerminal, "arm", ""},
	CodeArmBaselineUnknown:  {ClassTerminal, "arm", ""},
	CodeArmNodeAddress:      {ClassTerminal, "arm", ""},
	CodeArmBundleInvalid:    {ClassHost, "arm", ""},
	CodeArmHostLockInvalid:  {ClassHost, "arm", ""},
	CodeArmHostStateInvalid: {ClassHost, "arm", ""},
	CodeArmWriteFailed:      {ClassHost, "arm", ""},

	CodeSelftestOK:     {ClassSuccess, "selftest", ""},
	CodeSelftestPolicy: {ClassTerminal, "selftest", ""},
	CodeSelftestLayout: {ClassTerminal, "selftest", ""},
	CodeVerified:       {ClassSuccess, "verify", ""},
	CodePolicyInvalid:  {ClassTerminal, "verify", ""},
}

// ClassOf is a code's class; a code outside the table is a host error, never something to retry or store.
func ClassOf(code string) Class {
	if info, ok := Codes[code]; ok {
		return info.Class
	}
	return ClassHost
}

// Stored reports whether an answer with code is kept for replay.
func Stored(code string) bool {
	switch ClassOf(code) {
	case ClassSuccess, ClassCounted, ClassTerminal, ClassLockout:
		return true
	}
	return false
}

// StateOf is the status state root publishes code with.
func StateOf(code string) string {
	if info, ok := Codes[code]; ok && info.Side == "root" {
		return info.State
	}
	return StateFailed
}

// LockoutsArmClears are the lockouts an arm clears; CONVERGE_K3S_BINARY_REVIEW_REQUIRED is never among them.
var LockoutsArmClears = []string{CodeRollbackIncomplete, CodeHostStateInvalid, CodeStageMissing}
