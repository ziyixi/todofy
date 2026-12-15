package main

import (
	"bytes"
	"context"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

// The arm end to end, both modes, on the host newE2EHost armed (run_e2e_test.go): the first arm's writes and systemd
// calls, a converge on the host it armed, a lockout and a request answered on the locked host, the repair arm that
// clears it and queues the recovery, the recovery, another converge, and repair arms that never lower the floor and
// change nothing when repeated.

// e2eVersions2 is versions.json for a second T.
const e2eVersions2 = "synthetic versions.json v2\n"

// The D-Bus calls the arm makes, as fakeSystemdConn records them.
var (
	e2eArmCalls     = []string{"reload", "enable " + PathUnit + " " + RecoverUnit, "start " + PathUnit + " replace"}
	e2eRecoverCalls = append(slices.Clone(e2eArmCalls), "start "+RecoverUnit+" replace")
)

// arm arms the host again from the same image and gives the outcome and the D-Bus calls it made.
func (h *e2eHost) arm() (ArmOutcome, []string) {
	h.t.Helper()
	before := len(h.conn.calls)
	outcome := h.armer.Arm(context.Background())
	return outcome, slices.Clone(h.conn.calls[before:])
}

// repairSteps are a repair arm's writes; recover adds the recovery's start.
func repairSteps(recover bool) []string {
	steps := []string{StepDirectories, StepLock, StepAgent, StepPolicy, StepUnits, StepInstalled, StepArmed,
		StepAgentState, StepReload, StepEnable, StepStartPath}
	if recover {
		steps = append(steps, StepStartRecover)
	}
	return append(steps, StepReport, StepProtocol)
}

func TestE2EArm(t *testing.T) {
	h := newE2EHost(t)
	checkE2EFirstArm(h)
	h.run(e2eStep{name: "converged", sequence: 4243, mode: "converged", want: want{Code: CodeConverged}, exit: exitOK,
		calls: []string{"forward converged lock echo"}})
	h.run(e2eStep{name: "rollback_incomplete", sequence: 4244, versions: e2eVersions2, mode: "stuck",
		want: want{Code: CodeRollbackIncomplete, Detail: "CONVERGE_SLOT_READY_NOT_200"}, exit: exitRefused,
		calls: []string{"forward stuck lock echo", "rollback stuck lock"}, check: checkE2ELockedOut})
	pending := *h.state().Pending
	// the workflow's retry reaches the locked host before the arm: its answer leaves the pending run alone
	h.run(e2eStep{name: "locked", sequence: 4244, versions: e2eVersions2, mode: "already",
		want: want{Code: CodeHostReviewRequired}, exit: exitRefused})
	if kept := h.state().Pending; kept == nil || *kept != pending {
		t.Fatalf("the locked answer changed the pending run: %+v", kept)
	}

	outcome, calls := h.arm()
	checkE2ERepair(h, outcome, calls, e2eRepair{
		recover: true, cleared: []string{CodeRollbackIncomplete}, floor: 4243, calls: e2eRecoverCalls,
	})
	if state := h.state(); state.Lockout != "" || state.Pending == nil || state.Pending.RollbackTried ||
		state.Pending.RequestID != pending.RequestID || len(state.Budgets) != 0 {
		t.Fatalf("repaired state %+v", state)
	}

	checkE2ERecover(h, pending)
	h.run(e2eStep{name: "converged_again", sequence: 4245, versions: e2eVersions2, mode: "converged",
		want: want{Code: CodeConverged}, exit: exitOK, calls: []string{"forward converged lock echo"}})

	outcome, calls = h.arm()
	checkE2ERepair(h, outcome, calls, e2eRepair{cleared: []string{}, floor: 4245, calls: e2eArmCalls})
	before := snapshotTree(t, h.paths.Root)
	outcome, calls = h.arm()
	checkE2ERepair(h, outcome, calls, e2eRepair{cleared: []string{}, floor: 4245, calls: e2eArmCalls})
	if changed := changedPaths(before, snapshotTree(t, h.paths.Root)); len(changed) > 0 {
		t.Fatalf("a repeated repair changed %v", changed)
	}
}

// checkE2EFirstArm: the first arm wrote in the contract's order, installed the image's agent, policy and units,
// started the path unit over D-Bus, left a layout that selftest accepts, and armed at the image's (epoch, sequence).
func checkE2EFirstArm(h *e2eHost) {
	h.t.Helper()
	firstSteps := []string{StepDirectories, StepLock, StepAgent, StepPolicy, StepUnits, StepInstalled, StepArmed,
		StepReload, StepEnable, StepStartPath, StepReport, StepProtocol}
	if !slices.Equal(h.first.Steps, firstSteps) || h.first.Mode != ArmModeFirst {
		h.t.Fatalf("first arm %s %q", h.first.Mode, h.first.Steps)
	}
	if calls := h.conn.calls; !slices.Equal(calls, e2eArmCalls) {
		h.t.Fatalf("first arm's systemd calls %q", calls)
	}
	installed := map[string]string{
		h.paths.AgentBinary: imageAgent, h.paths.AgentPolicy: imagePolicy,
		filepath.Join(h.paths.SystemdDir, PathUnit):    imageUnits[PathUnit],
		filepath.Join(h.paths.SystemdDir, ServiceUnit): imageUnits[ServiceUnit],
		filepath.Join(h.paths.SystemdDir, RecoverUnit): imageUnits[RecoverUnit],
	}
	for path, rel := range installed {
		if got := readIfPresent(h.t, path); !bytes.Equal(got, h.image.Bodies[rel]) {
			h.t.Errorf("%s is not the image's %s", filepath.Base(path), rel)
		}
	}
	if got := Selftest(readIfPresent(h.t, h.paths.AgentPolicy), h.paths, h.ids); got.Code != CodeSelftestOK {
		h.t.Fatalf("selftest on the armed host %+v", got)
	}
	if marker := readIfPresent(h.t, h.paths.Marker); !bytes.Equal(marker, fixtureBytes(h.t, "protocol")) {
		h.t.Fatalf("marker %q", marker)
	}
	armed, err := LoadArmMarker(h.paths, h.ids)
	if err != nil || armed.Mode != ArmModeFirst || armed.FloorEpoch != 1 || armed.FloorSequence != 4242 {
		h.t.Fatalf("armed.json %+v (%v)", armed, err)
	}
	h.baseline = armed.Baseline // a repair keeps the first arm's baseline
}

// e2eRepair is what one repair arm must give.
type e2eRepair struct {
	recover bool
	cleared []string
	floor   int64
	calls   []string
}

// checkE2ERepair: a repair arm's code, writes, lockouts cleared, floor and D-Bus calls; its report and armed.json
// carry the floor, and status/arm-refusal.json is not there.
func checkE2ERepair(h *e2eHost, outcome ArmOutcome, calls []string, want e2eRepair) {
	h.t.Helper()
	if outcome.Code != CodeRearmed || outcome.Mode != ArmModeRepair || !slices.Equal(outcome.Steps,
		repairSteps(want.recover)) {
		h.t.Fatalf("repair %s/%s %s %q", outcome.Code, outcome.Detail, outcome.Mode, outcome.Steps)
	}
	report := outcome.Report
	if !slices.Equal(report.Cleared, want.cleared) || report.FloorEpoch != 1 || report.FloorSequence != want.floor {
		h.t.Fatalf("report %+v", report)
	}
	if !slices.Equal(calls, want.calls) {
		h.t.Fatalf("repair's systemd calls %q, want %q", calls, want.calls)
	}
	var written ArmReport
	raw := readIfPresent(h.t, h.paths.ArmReport)
	checkSchema(h.t, "arm.schema.json", raw)
	if err := decodeOne(raw, &written, true); err != nil || written.Mode != ArmModeRepair ||
		written.FloorSequence != want.floor {
		h.t.Fatalf("arm.json %+v (%v)", written, err)
	}
	if armed, err := LoadArmMarker(h.paths, h.ids); err != nil || armed.FloorSequence != want.floor ||
		armed.Mode != ArmModeRepair || !maps.Equal(armed.Baseline, h.baseline) || len(h.baseline) == 0 {
		h.t.Fatalf("armed.json %+v (%v)", armed, err)
	}
	if _, err := os.Lstat(h.paths.ArmRefusal); !os.IsNotExist(err) {
		h.t.Fatalf("arm-refusal.json: %v", err)
	}
}

// checkE2ERecover runs the boot recovery the repair queued: the pending run's retained stage rolls back once, its
// request is answered ROLLED_BACK_INTERRUPTED, T's health budget is spent once and STATE is gone.
func checkE2ERecover(h *e2eHost, pending PendingRun) {
	h.t.Helper()
	h.setMode("converged") // its --rollback clears STATE and prints rolled_back
	if exit := cmdRecover(context.Background(), h.agent()); exit != exitOK {
		h.t.Fatalf("recover exit %d", exit)
	}
	status, raw := h.status()
	if status.Code != CodeRolledBackInterrupted || status.RequestID != pending.RequestID ||
		status.Target != pending.Target || status.Sequence != pending.Sequence {
		h.t.Fatalf("recover published %s", raw)
	}
	if calls := h.newCalls(); !slices.Equal(calls, []string{"rollback converged lock"}) {
		h.t.Fatalf("recover ran %q", calls)
	}
	state := h.state()
	if state.Pending != nil || state.Lockout != "" || h.budget(pending.Target).Health != 1 {
		h.t.Fatalf("state after recover %+v", state)
	}
	if _, err := os.Lstat(h.paths.ConvergeState); !os.IsNotExist(err) {
		h.t.Fatalf("STATE after recover: %v", err)
	}
}

// TestE2EArmRebuild: a repair arm on a host whose agent.json does not parse while STATE is there rebuilds the state
// and stages the image's bundle, so the recovery it queues rolls STATE back once instead of locking the host again.
func TestE2EArmRebuild(t *testing.T) {
	h := newE2EHost(t)
	mkdirArm(t, h.paths.ConvergeState)
	writeArmFile(t, h.paths.AgentState, []byte("{"), 0o600)
	outcome, calls := h.arm()
	steps := repairSteps(true)
	steps = slices.Insert(steps, slices.Index(steps, StepAgentState)+1, StepStage)
	if outcome.Code != CodeRearmed || !slices.Equal(outcome.Steps, steps) ||
		!slices.Equal(outcome.Report.Cleared, []string{CodeHostStateInvalid}) || !slices.Equal(calls, e2eRecoverCalls) {
		t.Fatalf("repair %s/%s %q %+v %q", outcome.Code, outcome.Detail, outcome.Steps, outcome.Report, calls)
	}
	h.setMode("converged") // its --rollback clears STATE and prints rolled_back
	if exit := cmdRecover(context.Background(), h.agent()); exit != exitOK {
		t.Fatalf("recover exit %d", exit)
	}
	if status, raw := h.status(); status.Code != CodeRolledBackInterrupted || status.Lockout != "" {
		t.Fatalf("recover published %s", raw)
	}
	if calls := h.newCalls(); !slices.Equal(calls, []string{"rollback converged lock"}) {
		t.Fatalf("recover ran %q", calls)
	}
	if state := h.state(); state.Pending != nil || state.Lockout != "" {
		t.Fatalf("state after recover %+v", state)
	}
	if _, err := os.Lstat(h.paths.ConvergeState); !os.IsNotExist(err) {
		t.Fatalf("STATE after recover: %v", err)
	}
}
