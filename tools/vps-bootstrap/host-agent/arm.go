package main

import (
	"context"
	"io"
)

// host-agent arm: arming a host from the bootstrap image (contract "Arm"; fixtures/arm-cases.json).

// Arm modes.
const (
	ArmModeFirst  = "first"
	ArmModeRepair = "repair"
)

// The arm's write steps, named as fixtures/arm-cases.json names them.
const (
	StepDirectories  = "directories"
	StepLock         = "lock"
	StepAgent        = "agent"
	StepPolicy       = "policy"
	StepUnits        = "units"
	StepInstalled    = "installed"
	StepArmed        = "armed"
	StepAgentState   = "agent_state"
	StepStage        = "stage"
	StepReload       = "reload"
	StepEnable       = "enable"
	StepStartPath    = "start_path"
	StepStartRecover = "start_recover"
	StepReport       = "report"
	StepProtocol     = "protocol"
	StepRefusal      = "refusal"
)

// Armer arms one host from one image.
type Armer struct {
	Image   string // the bundle image's bundle/ directory (--bundle)
	Host    Paths  // the host's paths under --host-root
	IDs     IDs
	Clock   Clock
	Dial    SystemdDialer
	Socket  string // --systemd
	Scanner BundleScanner
}

// ArmOutcome is what an arm did: its code, the steps it ran in order, and the report or refusal it wrote.
type ArmOutcome struct {
	Code    string
	Steps   []string
	Report  *ArmReport
	Refusal *ArmRefusal
}

// cmdArm parses --bundle, --host-root and --systemd, runs the arm and prints its outcome as one line (code, mode,
// sequence, floor; no file content). Exit 0 armed, 1 refused, 2 usage, 3 retryable.
func cmdArm(ctx context.Context, args []string, stdout io.Writer, getenv func(string) string) int {
	// TODO(WP4)
	return exitUsage
}

// Arm runs the matrix: lock (taken before the checks when the lock file exists), mode from the marker, the first
// arm's checks, then the writes in order, each idempotent, never replacing what a higher (epoch, sequence) installed
// and never lowering the floor.
func (a Armer) Arm(ctx context.Context) ArmOutcome {
	// TODO(WP4)
	return ArmOutcome{Code: CodeArmHostStateInvalid}
}

// firstArmChecks are the first arm's checks in the contract's order; the first failing one is the refusal, with
// every unknown file of its category listed (ARM_BASELINE_UNKNOWN before ARM_NODE_ADDRESS_REVIEW_REQUIRED).
func (a Armer) firstArmChecks(facts HostFacts, image ArmImage) *ArmRefusal {
	// TODO(WP4)
	return nil
}

// ArmFloor is the floor an arm records: the largest of the image's, the agent's, the arm marker's and the converge
// marker's (epoch, sequence).
func ArmFloor(image Point, agent, armed, marker *Point) Point {
	// TODO(WP4)
	return image
}

// writeArm runs the write steps for mode and records each step's name; it stops at the first failure
// (ARM_WRITE_FAILED, or ARM_SYSTEMD_UNAVAILABLE for the systemd steps).
func (a Armer) writeArm(ctx context.Context, mode string, facts HostFacts, image ArmImage) ([]string, error) {
	// TODO(WP4)
	return nil, errNotImplemented
}
