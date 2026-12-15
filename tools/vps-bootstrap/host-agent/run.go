package main

import (
	"context"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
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

// DetailAgentState is HOST_STATE_INVALID's detail when state/agent.json cannot be read.
const DetailAgentState = "state"

// cmdRun runs one request and exits 0 for success, 1 for any other final answer and 3 for a retryable one.
func cmdRun(ctx context.Context, agent Agent) int {
	if agent.Signals != nil {
		defer agent.Signals.Stop()
	}
	status := agent.Run(ctx)
	agent.journal(RunEvent, status)
	return runExit(status.Code)
}

// runExit is the exit status for a final code.
func runExit(code string) int {
	switch ClassOf(code) {
	case ClassSuccess:
		return exitOK
	case ClassRetryable:
		return exitRetryable
	}
	return exitRefused
}

// journal prints the run's line for the journal: codes and identifiers only.
func (a Agent) journal(event string, st Status) {
	if a.Stdout == nil {
		return
	}
	line := runLine{
		Code: st.Code, Detail: st.Detail, Event: event, RequestID: st.RequestID, Sequence: st.Sequence, Target: st.Target,
	}
	_, _ = a.Stdout.Write(Encode(line))
}

// Run is steps 1 to 15. Every answer is published before Run returns, and every return path releases the lock.
func (a Agent) Run(ctx context.Context) Status {
	if a.stop == nil {
		a.stop = &stopFlag{}
	}
	lock, err := LockHost(a.Paths.HostLock, a.IDs)
	if err != nil {
		code, detail := codeOf(err) // HOST_BUSY or HOST_LOCK_INVALID: root's records are not touched
		return a.publishUnsaved(Answer{Code: code, Detail: detail})
	}
	defer lock.Close()
	a.publishBestEffort(Progress(StateReceived, Answer{}, ""))
	status := a.answerRequest(ctx, lock)
	_, _ = a.ConnectorFallback(ctx) // step 15; it changes no record, so its outcome is not the answer
	return status
}

// answerRequest is steps 3 to 14 with the lock held.
func (a Agent) answerRequest(ctx context.Context, lock *os.File) Status {
	state, err := LoadState(a.Paths, a.IDs)
	if err != nil {
		return a.publishUnsaved(Answer{Code: CodeHostStateInvalid, Detail: DetailAgentState, Lockout: CodeHostStateInvalid})
	}
	if state.Lockout == "" { // a locked host waits for an arm: nothing runs on it, not even a rollback
		present, err := convergeStatePresent(a.Paths)
		if err != nil {
			return a.settle(&state, Answer{Code: CodeHostStateInvalid, Detail: DetailConvergeState}, Bundle{})
		}
		if present {
			a.finishInterrupted(ctx, lock, &state)
		} else {
			state.Pending = nil // STATE is gone: the run a pending record names left nothing to finish
		}
	}
	answer := a.handle(ctx, lock, &state)
	if stored, ok := state.Lookup(answer.RequestID, answer.Audience); ok && answer.RequestID != "" {
		// handle stores nothing, so a pair already stored is a replay: its answer again, byte for byte.
		_ = a.writeStatus(stored)
		return stored
	}
	stage := ""
	if answer.Target != "" {
		stage = answer.RequestID
	}
	return a.settle(&state, answer, stagedBundle(a.Paths, stage, answer.Target))
}

// handle is steps 4 to 14 with the lock held and the state loaded; it returns the answer and the state to save.
//
// It stores and publishes no answer (answerRequest settles it): an answer whose (request_id, audience) is already
// stored is the replay. Before converge starts, a SIGTERM or SIGINT ends the wait it interrupts and, unless a check
// already refused the request, answers TRANSPORT_UNCONFIRMED (interrupted): nothing changed. A stop the start-of-run
// recovery received counts too, so a stopped agent never starts a new converge.
func (a Agent) handle(ctx context.Context, lock *os.File, state *AgentState) Answer {
	request, intentRaw, err := ReadRequest(a.Paths, a.IDs)
	if err != nil {
		return failed(Answer{}, err)
	}
	answer := Answer{RequestID: request.RequestID, Audience: Audience(intentRaw)}
	intent, err := ParseIntent(intentRaw)
	if err != nil {
		return failed(answer, err)
	}
	if stored, ok := state.Lookup(answer.RequestID, answer.Audience); ok {
		return Answer{Code: stored.Code, Detail: stored.Detail, RequestID: answer.RequestID, Audience: answer.Audience}
	}
	if state.Lockout != "" {
		answer.Code, answer.Lockout = CodeHostReviewRequired, state.Lockout
		return answer
	}
	if a.stopRequested() {
		return failed(answer, refuse(CodeTransportUnconfirmed, DetailInterrupted))
	}
	if keepsStage(*state, request.RequestID) { // a kept stage is never refilled for another intent
		return failed(answer, refuse(CodeRequestInvalid, requestDetailID))
	}
	answer.Intent = &intent
	watched, stopWatch := a.watchSignals(ctx)
	answer, bundle, err := a.prepare(watched, request, intentRaw, answer, state)
	if interrupted := stopWatch(); interrupted && (err == nil || ClassOf(errorClassCode(err)) == ClassRetryable) {
		err = refuse(CodeTransportUnconfirmed, DetailInterrupted)
	}
	if err != nil {
		return failed(answer, err)
	}
	return a.runConverge(ctx, lock, state, answer, bundle)
}

// prepare is steps 7 to 11: the token with the installed policy, the stage, the order, T's budget and the
// pre-change echo. Nothing on the host changes but the stage and, once the order admits the intent, seen.
func (a Agent) prepare(ctx context.Context, request Request, intentRaw []byte, answer Answer, state *AgentState) (
	Answer, Bundle, error,
) {
	intent := *answer.Intent
	policy, err := ReadInstalledPolicy(a.Paths, a.IDs)
	if err != nil {
		return answer, Bundle{}, err
	}
	verifier := TokenVerifier{Policy: policy, Keys: a.Keys, Timeout: a.Config.JWKSTimeout, Now: a.Clock.Now}
	if err := verifier.Verify(ctx, request.Token, intentRaw, intent); err != nil {
		return answer, Bundle{}, err
	}
	bundle, err := a.stage(request.RequestID, intentRaw, intent, policy, state)
	if err != nil {
		return answer, Bundle{}, err
	}
	answer.Target = bundle.Target
	if err := CheckManifestSource(bundle.Manifest, intent); err != nil {
		return answer, bundle, err
	}
	armed, err := LoadArmMarker(a.Paths, a.IDs)
	if err != nil {
		return answer, bundle, err
	}
	if err := state.Admit(IntentPoint(intent), armed, policy.Epoch); err != nil {
		return answer, bundle, err
	}
	if err := state.CheckBudget(bundle.Target); err != nil {
		return answer, bundle, err
	}
	return answer, bundle, a.AwaitEcho(ctx, StateEchoing, answer, a.Config.EchoTimeout)
}

// stage is step 8: the old current stage goes, then bundle.tar is copied, checked and extracted into a new stage
// named for the request.
func (a Agent) stage(name string, intentRaw []byte, intent Intent, policy Policy, state *AgentState) (Bundle, error) {
	source, err := OpenBundle(a.Paths, a.IDs, intent.BundleBytes)
	if err != nil {
		return Bundle{}, err
	}
	defer source.Close()
	_ = PruneStages(a.Paths, keptStages(*state, false)...) // a stage left behind costs only space
	return StageBundle(a.Paths, a.IDs, StageRequest{
		Name: name, Source: source, IntentRaw: intentRaw, Intent: intent, Installed: policy,
		CheckPolicy: a.bundlePolicyCheck(),
	})
}

// bundlePolicyCheck is the check for a staged bundle's own policy: CheckBundlePolicy unless the agent names another.
func (a Agent) bundlePolicyCheck() BundlePolicyCheck {
	if a.CheckPolicy != nil {
		return a.CheckPolicy
	}
	return CheckBundlePolicy
}

// runConverge is steps 12 and 13: record the pending run, publish converging, run the stage's converge and, when its
// end calls for it, the one retained-stage rollback; the answer is MapRun's. A converge that cannot start ran
// nothing: its own answer, not counted. The pending run ends here (endPending).
func (a Agent) runConverge(ctx context.Context, lock *os.File, state *AgentState, answer Answer, bundle Bundle) Answer {
	if a.stopRequested() { // a stop that came after the checks and before the child starts
		return failed(answer, refuse(CodeTransportUnconfirmed, DetailInterrupted))
	}
	intent := *answer.Intent
	state.Pending = &PendingRun{
		Audience: answer.Audience, BundleSHA256: intent.BundleSHA256, Epoch: intent.Epoch,
		ManifestSHA256: bundle.ManifestSHA256,
		RequestID:      answer.RequestID, Sequence: intent.Sequence, SourceSHA: intent.SourceSHA, Stage: answer.RequestID,
		Started: FormatUpdated(a.Clock.Now()), Target: answer.Target,
	}
	state.Stages.Current = answer.RequestID
	if err := SaveState(a.Paths, a.IDs, *state); err != nil {
		state.Pending = nil
		return failed(answer, refuse(CodeHostStateInvalid, DetailStateWrite))
	}
	a.publishBestEffort(Progress(StateConverging, answer, ""))
	confirmCtx, stopConfirm := context.WithCancel(ctx)
	forward, err := a.converge(ctx, lock, answer.RequestID, false, a.confirmer(confirmCtx, answer))
	stopConfirm()
	if err != nil { // the pipe or the child could not be made: nothing ran
		state.Pending = nil
		return failed(answer, err)
	}
	stateAfter := a.convergeStateLeft()
	var rollback *ConvergeResult
	rollbackAfter := stateAfter
	if NeedsRollback(forward, stateAfter) {
		if rollback, rollbackAfter, err = a.rollbackRetained(ctx, lock, state); err != nil {
			answer = failed(answer, err)
			a.endPending(state, answer.Code)
			return answer
		}
	}
	answer.Code, answer.Detail = MapRun(forward, stateAfter, rollback, rollbackAfter)
	a.endPending(state, answer.Code)
	return answer
}

// endPending ends the pending run once its answer is known. A run that ends CONVERGE_ROLLBACK_INCOMPLETE with STATE
// still there stays recorded, with rollback_tried, for the arm's one more retained-stage rollback; no later answer
// touches it (settle never does).
func (a Agent) endPending(state *AgentState, code string) {
	if code == CodeRollbackIncomplete && state.Pending != nil && a.convergeStateLeft() {
		return
	}
	state.Pending = nil
}

// keepsStage reports whether name is a stage root keeps for later: the last converged one or a pending run's.
func keepsStage(state AgentState, name string) bool {
	return name == state.Stages.Converged || (state.Pending != nil && name == state.Pending.Stage)
}

// rollbackRetained is the pending run's one retained-stage --rollback: the stage re-hashed (else STAGE_MISSING),
// rollback_tried saved before the child starts, then the rollback's last result line and whether STATE is left.
func (a Agent) rollbackRetained(ctx context.Context, lock *os.File, state *AgentState) (*ConvergeResult, bool,
	error,
) {
	pending := state.Pending
	if RehashStage(a.Paths, pending.Stage, pending.ManifestSHA256) != nil {
		return nil, true, refuse(CodeStageMissing, DetailStageChanged)
	}
	pending.RollbackTried = true
	if err := SaveState(a.Paths, a.IDs, *state); err != nil {
		return nil, true, refuse(CodeHostStateInvalid, DetailStateWrite)
	}
	rollback, _ := a.converge(ctx, lock, pending.Stage, true, nil)
	return rollback, a.convergeStateLeft(), nil
}

// settle is step 14: the floor, budgets, stages, replay record, retry streak and lockout follow from the answer; the
// state is saved before the answer is published.
//
// bundle is the staged bundle the answer came from (Dir empty: none); its stage becomes the current one. settle leaves
// the pending run alone: only the answer that finishes it ends it (runConverge, finishInterrupted), so an answer to
// another request on a locked host never drops the run an arm still has to roll back.
func (a Agent) settle(state *AgentState, answer Answer, bundle Bundle) Status {
	stage := ""
	if bundle.Dir != "" {
		stage = filepath.Base(filepath.Dir(bundle.Dir))
		state.Stages.Current = stage
	}
	recordOutcome(state, answer, stage)
	if lockout := lockoutFor(answer.Code); lockout != "" {
		state.Lockout = lockout
	}
	answer.Lockout = state.Lockout
	streak := state.NextStreak(answer.Audience, answer.Code)
	state.Streak = Streak{Audience: answer.Audience, Code: answer.Code, Count: streak}
	status := a.finalStatus(StatusFor(answer, streak))
	if answer.RequestID != "" {
		state.Store(answer.RequestID, answer.Audience, status)
	}
	if err := SaveState(a.Paths, a.IDs, *state); err != nil {
		unsaved := Answer{Code: CodeHostStateInvalid, Detail: DetailStateWrite, RequestID: answer.RequestID,
			Audience: answer.Audience, Intent: answer.Intent, Target: answer.Target, Lockout: CodeHostStateInvalid}
		status = a.finalStatus(StatusFor(unsaved, 0))
	}
	_ = a.writeStatus(status)
	_ = PruneStages(a.Paths, keptStages(*state, true)...)
	return status
}

// recordOutcome raises the floor for a success and spends T's budget for a counted answer.
func recordOutcome(state *AgentState, answer Answer, stage string) {
	if answer.Intent == nil || answer.Target == "" {
		return
	}
	point := IntentPoint(*answer.Intent)
	switch ClassOf(answer.Code) {
	case ClassSuccess:
		state.RaiseFloor(Floor{
			BundleSHA256: point.BundleSHA256, Epoch: point.Epoch, Sequence: point.Sequence,
			SourceSHA: point.SourceSHA, Target: answer.Target,
		})
		if stage != "" {
			state.Stages.Converged = stage
		}
	case ClassCounted:
		state.Spend(answer.Target, answer.Code, point)
	}
}

// keptStages are the stages kept: the last converged one, a pending run's and, with current, the current one.
func keptStages(state AgentState, current bool) []string {
	var keep []string
	if current && state.Stages.Current != "" {
		keep = append(keep, state.Stages.Current)
	}
	if state.Stages.Converged != "" {
		keep = append(keep, state.Stages.Converged)
	}
	if state.Pending != nil && state.Pending.Stage != "" {
		keep = append(keep, state.Pending.Stage)
	}
	return keep
}

// lockoutFor is the lockout an answer sets: its own code for the lockout class, else none.
func lockoutFor(code string) string {
	if ClassOf(code) == ClassLockout {
		return code
	}
	return ""
}

// errorClassCode is err's code.
func errorClassCode(err error) string {
	code, _ := codeOf(err)
	return code
}

// failed is answer with err's code and detail.
func failed(answer Answer, err error) Answer {
	answer.Code, answer.Detail = codeOf(err)
	return answer
}

// finalStatus completes a final status as Publisher.Publish does: the protocol, the time and the code's state.
func (a Agent) finalStatus(st Status) Status {
	st.Protocol = Protocol
	st.Updated = FormatUpdated(a.Clock.Now())
	if st.Code != "" {
		st.State = StateOf(st.Code)
	}
	return st
}

// writeStatus writes a completed status exactly as given (a replay is the stored bytes again), root 0644 in the
// daemon's group.
func (a Agent) writeStatus(st Status) error {
	return WriteAtomic(a.Paths.Status, Encode(st), 0o644, a.IDs.Root, a.IDs.DaemonGroup)
}

// publishUnsaved publishes an answer that changes no record: the lock was not taken, or root's records are unusable.
func (a Agent) publishUnsaved(answer Answer) Status {
	status := a.finalStatus(StatusFor(answer, 0))
	_ = a.writeStatus(status)
	return status
}

// watchSignals is ctx, cancelled by the first SIGTERM or SIGINT until stop is called; stop reports whether one came.
// After stop, converge reads the signals itself.
func (a Agent) watchSignals(ctx context.Context) (context.Context, func() bool) {
	watched, cancel := context.WithCancel(ctx)
	signals := a.signalChannel()
	quit, done := make(chan struct{}), make(chan struct{})
	interrupted := false
	go func() {
		defer close(done)
		select {
		case <-signals:
			interrupted = true
			a.stop.mark()
			cancel()
		case <-quit:
		}
	}()
	var once sync.Once
	return watched, func() bool {
		once.Do(func() {
			close(quit)
			<-done
			cancel()
		})
		return interrupted
	}
}

// stopFlag records that the agent was asked to stop, whichever wait read the signal: systemd sends one SIGTERM, so a
// stop the start-of-run recovery forwarded to its rollback still holds for the request that follows.
type stopFlag struct{ set atomic.Bool }

// mark records the stop; a nil flag records nothing.
func (f *stopFlag) mark() {
	if f != nil {
		f.set.Store(true)
	}
}

func (f *stopFlag) requested() bool { return f != nil && f.set.Load() }

// stopRequested reports whether the agent was asked to stop: a signal one of its waits already read, or one waiting
// to be read now (which it takes).
func (a Agent) stopRequested() bool {
	select {
	case <-a.signalChannel():
		a.stop.mark()
		return true
	default:
	}
	return a.stop.requested()
}
