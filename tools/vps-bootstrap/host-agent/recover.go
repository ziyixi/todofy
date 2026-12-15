package main

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
)

// Interrupted converges: at the start of a run and at boot (contract "Interruptions"; fixtures/converge-results.json
// mode recover).

// RecoverEvent is the recovery's journal line event name.
const RecoverEvent = "host_converge_recover"

// The details of an interrupted run's answers that converge did not give.
const (
	DetailNoPending     = "pending_run"
	DetailStageChanged  = "stage"
	DetailRollbackTried = "rollback_tried"
	DetailStateWrite    = "state_write"
	DetailConvergeState = "converge_state"
)

// cmdRecover is the boot oneshot: take the lock, finish an interrupted converge if STATE is there, then the
// connector fallback. It exits 0 when nothing is left to do.
func cmdRecover(ctx context.Context, agent Agent) int {
	if agent.Signals != nil {
		defer agent.Signals.Stop()
	}
	lock, err := LockHost(agent.Paths.HostLock, agent.IDs)
	if err != nil {
		// A run that holds the lock finishes STATE itself (Run step 3); nothing is published over its status.
		code, detail := codeOf(err)
		agent.journal(RecoverEvent, Status{Code: code, Detail: detail})
		return runExit(code)
	}
	defer lock.Close()
	status, left := agent.recover(ctx, lock)
	_, _ = agent.ConnectorFallback(ctx)
	agent.journal(RecoverEvent, status)
	if left {
		return exitRefused
	}
	return exitOK
}

// recover is the boot oneshot's work with the lock held: the answer it published (none when there was nothing to
// finish) and whether anything is left for an arm.
func (a Agent) recover(ctx context.Context, lock *os.File) (Status, bool) {
	state, err := LoadState(a.Paths, a.IDs)
	if err != nil {
		return a.publishUnsaved(Answer{Code: CodeHostStateInvalid, Detail: DetailAgentState, Lockout: CodeHostStateInvalid}),
			true
	}
	if state.Lockout != "" {
		return Status{}, true // a locked host waits for an arm: nothing runs on it
	}
	present, err := convergeStatePresent(a.Paths)
	if err != nil {
		return a.settle(&state, Answer{Code: CodeHostStateInvalid, Detail: DetailConvergeState}, Bundle{}), true
	}
	if !present {
		return Status{}, false
	}
	answer, ok := a.finishInterrupted(ctx, lock, &state)
	status := Status{Code: answer.Code, Detail: answer.Detail, RequestID: answer.RequestID, Target: answer.Target}
	if answer.Intent != nil {
		status.Sequence = answer.Intent.Sequence
	}
	return status, !ok || a.convergeStateLeft()
}

// finishInterrupted is step 3: with STATE present, a pending run of the agent's whose stage re-hashes is rolled back
// once (rollback_tried is saved before the child starts) and its request answered (MapRecover); a pending run
// already tried is CONVERGE_ROLLBACK_INCOMPLETE; anything else is STAGE_MISSING. The answer ends the pending run
// (endPending); it saves the state and publishes the answer for the pending run's request. ok is false when the host
// is now locked out.
func (a Agent) finishInterrupted(ctx context.Context, lock *os.File, state *AgentState) (Answer, bool) {
	pending := state.Pending
	if pending == nil {
		answer := Answer{Code: CodeStageMissing, Detail: DetailNoPending}
		a.settle(state, answer, Bundle{})
		return answer, state.Lockout == ""
	}
	answer := Answer{
		RequestID: pending.RequestID,
		Audience:  pending.Audience,
		Intent: &Intent{
			BundleSHA256: pending.BundleSHA256, Epoch: pending.Epoch, Sequence: pending.Sequence,
			SourceSHA: pending.SourceSHA,
		},
		Target: pending.Target,
	}
	staged := stagedBundle(a.Paths, pending.Stage, pending.Target)
	if pending.RollbackTried {
		answer.Code, answer.Detail = CodeRollbackIncomplete, DetailRollbackTried
	} else if rollback, left, err := a.rollbackRetained(ctx, lock, state); err != nil {
		answer = failed(answer, err)
		staged = Bundle{} // a stage that is gone or changed is not kept
	} else {
		answer.Code, answer.Detail = MapRecover(rollback, left)
	}
	a.endPending(state, answer.Code)
	a.settle(state, answer, staged)
	return answer, state.Lockout == ""
}

// convergeStatePresent reports whether converge's STATE directory exists (a link or a file there counts too).
func convergeStatePresent(paths Paths) (bool, error) {
	_, err := os.Lstat(paths.ConvergeState)
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, refuse(CodeHostStateInvalid, DetailConvergeState)
	}
	return true, nil
}

// convergeStateLeft is convergeStatePresent after a converge: anything but a clear absence counts as left.
func (a Agent) convergeStateLeft() bool {
	present, err := convergeStatePresent(a.Paths)
	return present || err != nil
}

// stagedBundle names the extracted bundle of a kept stage, for settle; an empty name is no stage.
func stagedBundle(paths Paths, stage, target string) Bundle {
	if stage == "" {
		return Bundle{}
	}
	return Bundle{Dir: filepath.Join(paths.Stage(stage), "bundle"), Target: target}
}
