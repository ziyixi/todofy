package main

import (
	"context"
	"os"
	"path/filepath"
)

// Running the bundle's converge and reading its answer (contract "Converge"; fixtures/converge-results.json).

// Converge's result statuses.
const (
	ResultConverged        = "converged"
	ResultAlreadyConverged = "already_converged"
	ResultRolledBack       = "rolled_back"
	ResultRefused          = "refused"
	ResultFailed           = "failed"
)

// PhaseConfirming is the progress phase in which converge waits for the post-change confirmation.
const PhaseConfirming = "confirming"

// ConvergeArgs is converge's argv after the interpreter: the forward run or the retained-stage rollback.
func ConvergeArgs(paths Paths, stage string, rollback bool) []string {
	dir := paths.Stage(stage)
	script := filepath.Join(dir, "bundle", "installer", "converge.py")
	if rollback {
		return []string{"-E", "-s", script, "--rollback", "--arm", paths.Armed, "--lock-fd", "3"}
	}
	return []string{
		"-E", "-s", script, "--arm", paths.Armed, "--intent", filepath.Join(dir, "intent.json"),
		"--bundle", filepath.Join(dir, "bundle"), "--lock-fd", "3", "--echo-fd", "4",
	}
}

// ParseLine reads one line of converge's output: a result line (at most MaxResultLine bytes, event ConvergeEvent, a
// known status, no phase, error_code matching codePattern when present) or a progress line naming a phase. Anything
// else is neither.
func ParseLine(line []byte) (result *ConvergeResult, phase string) {
	// TODO(WP3)
	return nil, ""
}

// NeedsRollback reports whether a forward run's end calls for the one retained-stage --rollback: STATE still there
// after converged, failed, or no result line.
func NeedsRollback(forward *ConvergeResult, stateAfter bool) bool {
	// TODO(WP3)
	return false
}

// MapRun is a forward run's answer (mode run): forward is its last result line (nil: none), rollback the rollback's
// (nil: none ran or it printed none). It returns the code and detail.
func MapRun(forward *ConvergeResult, stateAfter bool, rollback *ConvergeResult, rollbackStateAfter bool) (string,
	string,
) {
	// TODO(WP3)
	return CodeRollbackIncomplete, DetailConvergeNoResult
}

// MapRecover is an interrupted run's answer (mode recover) from its rollback.
func MapRecover(rollback *ConvergeResult, rollbackStateAfter bool) (string, string) {
	// TODO(WP3)
	return CodeRollbackIncomplete, DetailConvergeNoResult
}

// converge runs the stage's converge (forward, or the rollback) with the lock as fd 3 and, forward, the echo pipe as
// fd 4. It reads lines until EOF; a confirming phase line calls confirm once (which writes ConfirmLine when the echo
// arrives); the first SIGTERM or SIGINT is forwarded to the child once, later ones are ignored. It returns the last
// result line, if any.
func (a Agent) converge(ctx context.Context, lock *os.File, stage string, rollback bool,
	confirm func(echo *os.File) error,
) (*ConvergeResult, error) {
	// TODO(WP3): os.Pipe for fd 4; ChildSpec{Path: PythonPath, Args: ConvergeArgs(...), Env: []string{FixedPath},
	// Dir: a.Paths.Stage(stage), LockFile: lock, EchoRead: r}; bufio.Reader lines capped at MaxResultLine (longer
	// lines are drained and ignored).
	return nil, errNotImplemented
}

// execRunner starts converge as a child process.
type execRunner struct{}

// Start execs spec with ExtraFiles [LockFile, EchoRead] so they are fds 3 and 4, stdout piped, stderr to the
// agent's, in a new process group so signals reach only it through Signal.
func (execRunner) Start(ctx context.Context, spec ChildSpec) (Child, error) {
	// TODO(WP3)
	return nil, errNotImplemented
}
