package main

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"golang.org/x/sys/unix"
)

// stagePending stages the harness's bundle as a forward run would and records its pending run, with STATE present.
func stagePending(t *testing.T, h *runHost) AgentState {
	t.Helper()
	source, err := os.Open(filepath.Join(h.paths.RequestDir, BundleFile))
	if err != nil {
		t.Fatal(err)
	}
	defer source.Close()
	policy, err := ParsePolicy(fixtureBytes(t, "policy-production-test.json"))
	if err != nil {
		t.Fatal(err)
	}
	bundle, err := StageBundle(h.paths, h.ids, StageRequest{
		Name: runRequestID, Source: source, IntentRaw: h.intentRaw, Intent: h.intent, Installed: policy,
		CheckPolicy: CheckBundlePolicy,
	})
	if err != nil {
		t.Fatalf("stage: %v", err)
	}
	state := NewAgentState()
	state.Pending = &PendingRun{
		Audience: Audience(h.intentRaw), Epoch: h.intent.Epoch, ManifestSHA256: bundle.ManifestSHA256,
		RequestID: runRequestID, Sequence: h.intent.Sequence, SourceSHA: h.intent.SourceSHA, Stage: runRequestID,
		Started: FormatUpdated(h.clock.now), Target: bundle.Target,
	}
	state.Stages.Current = runRequestID
	h.saveState(state)
	h.mkdir(h.paths.ConvergeState, 0o700)
	return state
}

// openLock opens the harness's host lock as the agent holds it.
func openLock(t *testing.T, h *runHost) *os.File {
	t.Helper()
	lock, err := os.Open(h.paths.HostLock)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { lock.Close() })
	return lock
}

// TestRecoverModeCases: fixtures/converge-results.json mode recover through finishInterrupted: one retained-stage
// rollback, its answer published and stored for the pending run's request, the pending run kept only while a
// rollback is still owed.
func TestRecoverModeCases(t *testing.T) {
	for _, tc := range convergeCases(t) {
		if tc.Mode != "recover" {
			continue
		}
		t.Run(tc.Name, func(t *testing.T) {
			h := newRunHost(t)
			state := stagePending(t, h)
			script := convergeScript{stateAfter: tc.RollbackStateAfter}
			if tc.Rollback != nil {
				script.lines = []string{*tc.Rollback}
			}
			h.runner.scripts = []convergeScript{script}
			answer, ok := h.agent().finishInterrupted(context.Background(), openLock(t, h), &state)
			if got := (want{Code: answer.Code, Detail: answer.Detail}); got != tc.Want {
				t.Fatalf("got %+v, want %+v", got, tc.Want)
			}
			specs := h.runner.started()
			if len(specs) != 1 || specs[0].EchoRead != nil ||
				!slices.Equal(specs[0].Args, ConvergeArgs(h.paths, runRequestID, true)) {
				t.Fatalf("children %+v", specs)
			}
			saved := h.state()
			locked := ClassOf(tc.Want.Code) == ClassLockout
			if ok == locked || (saved.Lockout != "") != locked {
				t.Fatalf("ok %v, lockout %q", ok, saved.Lockout)
			}
			keep := tc.Want.Code == CodeRollbackIncomplete && tc.RollbackStateAfter
			if (saved.Pending != nil) != keep || (keep && !saved.Pending.RollbackTried) {
				t.Fatalf("pending %+v", saved.Pending)
			}
			stored, found := saved.Lookup(runRequestID, Audience(h.intentRaw))
			if !found || stored.Code != tc.Want.Code {
				t.Fatalf("stored %+v %v", stored, found)
			}
			if published, _ := h.status(); published != stored {
				t.Fatalf("published %+v", published)
			}
		})
	}
}

// TestStageMissing: STATE without a pending run, or with a changed or missing stage, is STAGE_MISSING; a pending run
// whose rollback was already tried is CONVERGE_ROLLBACK_INCOMPLETE. None of them runs converge.
func TestStageMissing(t *testing.T) {
	cases := []struct {
		name  string
		setup func(h *runHost, state *AgentState)
		want  want
	}{
		{"no_pending_run", func(h *runHost, state *AgentState) { state.Pending = nil },
			want{Code: CodeStageMissing, Detail: DetailNoPending}},
		{"stage_changed", func(h *runHost, state *AgentState) {
			h.write(filepath.Join(h.paths.Stage(runRequestID), "bundle", "installer", "converge.py"), []byte("x"), 0o644)
		}, want{Code: CodeStageMissing, Detail: DetailStageChanged}},
		{"stage_gone", func(h *runHost, state *AgentState) {
			if err := os.RemoveAll(h.paths.Stage(runRequestID)); err != nil {
				t.Fatal(err)
			}
		}, want{Code: CodeStageMissing, Detail: DetailStageChanged}},
		{"rollback_tried", func(h *runHost, state *AgentState) { state.Pending.RollbackTried = true },
			want{Code: CodeRollbackIncomplete, Detail: DetailRollbackTried}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := newRunHost(t)
			state := stagePending(t, h)
			tc.setup(h, &state)
			h.saveState(state)
			answer, ok := h.agent().finishInterrupted(context.Background(), openLock(t, h), &state)
			if got := (want{Code: answer.Code, Detail: answer.Detail}); got != tc.want || ok {
				t.Fatalf("got %+v (ok %v), want %+v", got, ok, tc.want)
			}
			if len(h.runner.started()) != 0 {
				t.Fatal("converge ran")
			}
			saved := h.state()
			if saved.Lockout != tc.want.Code {
				t.Fatalf("lockout %q", saved.Lockout)
			}
			if (saved.Pending != nil) != (tc.want.Code == CodeRollbackIncomplete) {
				t.Fatalf("pending %+v", saved.Pending)
			}
			if published, _ := h.status(); published.Code != tc.want.Code || published.Lockout != tc.want.Code {
				t.Fatalf("published %+v", published)
			}
		})
	}
}

// cmdRecover exits 0 when nothing is left, 1 when a lockout or STATE is left for an arm, 3 while the lock is held;
// a busy recovery publishes nothing over the running request's status.
func TestCmdRecover(t *testing.T) {
	clean := newRunHost(t)
	if code := cmdRecover(context.Background(), clean.agent()); code != exitOK || len(clean.runner.started()) != 0 {
		t.Fatalf("clean host: exit %d", code)
	}

	interrupted := newRunHost(t)
	stagePending(t, interrupted)
	interrupted.runner.scripts = []convergeScript{{lines: []string{lineRolledBack}}}
	if code := cmdRecover(context.Background(), interrupted.agent()); code != exitOK {
		t.Fatalf("interrupted host: exit %d", code)
	}
	if status, _ := interrupted.status(); status.Code != CodeRolledBackInterrupted {
		t.Fatalf("interrupted host published %+v", status)
	}

	locked := newRunHost(t)
	state := stagePending(t, locked)
	state.Lockout = CodeRollbackIncomplete
	locked.saveState(state)
	if code := cmdRecover(context.Background(), locked.agent()); code != exitRefused || len(locked.runner.started()) != 0 {
		t.Fatalf("locked host: exit %d", code)
	}

	busy := newRunHost(t)
	holder := openLock(t, busy)
	if err := unix.Flock(int(holder.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		t.Fatal(err)
	}
	if code := cmdRecover(context.Background(), busy.agent()); code != exitRetryable {
		t.Fatalf("busy host: exit %d", code)
	}
	if _, err := os.Stat(busy.paths.Status); !os.IsNotExist(err) {
		t.Fatal("a busy recovery published a status")
	}
}
