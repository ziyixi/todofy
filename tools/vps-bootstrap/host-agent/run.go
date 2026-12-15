package main

import (
	"context"
	"os"
)

// host-agent run: one request from start to answer (contract "Run" steps 1 to 15).

// runLine is the run's one journal line: codes and identifiers only.
type runLine struct {
	Code      string `json:"code"`
	Detail    string `json:"detail"`
	Event     string `json:"event"`
	RequestID string `json:"request_id"`
	Sequence  int64  `json:"sequence"`
	Target    string `json:"target"`
}

// RunEvent is the journal line's event name.
const RunEvent = "host_converge_run"

// cmdRun runs one request and exits 0 for success, 1 for any other final answer and 3 for a retryable one.
func cmdRun(ctx context.Context, agent Agent) int {
	// TODO(WP3): status := agent.Run(ctx); print runLine; exit from ClassOf(status.Code).
	return exitRefused
}

// Run is steps 1 to 15. Every answer is published before Run returns, and every return path releases the lock.
func (a Agent) Run(ctx context.Context) Status {
	// TODO(WP3): LockHost (HOST_LOCK_INVALID, HOST_BUSY: publish and return), publish received, then
	// a.finishInterrupted when STATE is there, then a.handle.
	return Status{Code: CodeHostStateInvalid, Detail: "not_implemented"}
}

// handle is steps 4 to 14 with the lock held and the state loaded; it returns the answer and the state to save.
func (a Agent) handle(ctx context.Context, lock *os.File, state *AgentState) Answer {
	// TODO(WP3): ReadRequest; ParseIntent; Audience; Lookup (replay: publish the stored status again, run nothing);
	// lockout (HOST_REVIEW_REQUIRED naming it); ReadInstalledPolicy; TokenVerifier.Verify; OpenBundle +
	// StageBundle; CheckManifestSource; LoadArmMarker + Admit; CheckBudget; AwaitEcho; pending run + converging;
	// a.converge; settle.
	return Answer{Code: CodeHostStateInvalid, Detail: "not_implemented"}
}

// settle is step 14: the floor, budgets, stages, replay record, retry streak and lockout follow from the answer;
// the pending run is cleared; the state is saved before the answer is published.
func (a Agent) settle(state *AgentState, answer Answer, bundle Bundle) Status {
	// TODO(WP3)
	return Status{}
}

// lockoutFor is the lockout an answer sets: its own code for the lockout class, else none.
func lockoutFor(code string) string {
	if ClassOf(code) == ClassLockout {
		return code
	}
	return ""
}
