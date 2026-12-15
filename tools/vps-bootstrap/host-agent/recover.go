package main

import (
	"context"
	"os"
)

// Interrupted converges: at the start of a run and at boot (contract "Interruptions"; fixtures/converge-results.json
// mode recover).

// cmdRecover is the boot oneshot: take the lock, finish an interrupted converge if STATE is there, then the
// connector fallback. It exits 0 when nothing is left to do.
func cmdRecover(ctx context.Context, agent Agent) int {
	// TODO(WP3)
	return exitRefused
}

// finishInterrupted is step 3: with STATE present, a pending run of the agent's whose stage re-hashes is rolled back
// once (rollback_tried is saved before the child starts) and its request answered (MapRecover); a pending run
// already tried is CONVERGE_ROLLBACK_INCOMPLETE; anything else is STAGE_MISSING. It saves the state and publishes the
// answer for the pending run's request. ok is false when the host is now locked out.
func (a Agent) finishInterrupted(ctx context.Context, lock *os.File, state *AgentState) (Answer, bool) {
	// TODO(WP3)
	return Answer{Code: CodeStageMissing}, false
}

// convergeStatePresent reports whether converge's STATE directory exists (a link or a file there counts too).
func convergeStatePresent(paths Paths) (bool, error) {
	// TODO(WP3): os.Lstat(paths.ConvergeState); ErrNotExist → false.
	return false, errNotImplemented
}
