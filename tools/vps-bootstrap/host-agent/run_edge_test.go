package main

import (
	"context"
	"io"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"testing"

	"golang.org/x/sys/unix"
)

// The run's edges: a stop the start-of-run recovery received, a converge that cannot start, a request naming a kept
// stage, STATE left after converge's own rollback, and a locked host that keeps the pending run for the arm.

// otherRequestID is a second request's id (a lowercase UUID v4).
const otherRequestID = "7a2d3b5f-9c4e-4d6f-8a81-2b3c4d5e6f70"

// stopChild is a converge --rollback that finishes only once it is signalled, as converge does on SIGTERM.
type stopChild struct {
	stdout *io.PipeReader
	output *io.PipeWriter
	state  string
	once   sync.Once
}

func newStopChild(state string) *stopChild {
	stdout, output := io.Pipe()
	return &stopChild{stdout: stdout, output: output, state: state}
}

func (c *stopChild) Stdout() io.Reader  { return c.stdout }
func (c *stopChild) Wait() (int, error) { return 0, nil }

func (c *stopChild) Signal(os.Signal) error {
	c.once.Do(func() {
		go func() {
			_ = os.RemoveAll(c.state)
			_, _ = io.WriteString(c.output, lineRolledBack+"\n")
			_ = c.output.Close()
		}()
	})
	return nil
}

// TestRunStopDuringRecovery: systemd's one SIGTERM, read by the start-of-run recovery's rollback, still stops the run:
// the new request is answered TRANSPORT_UNCONFIRMED (interrupted) and no forward converge starts.
func TestRunStopDuringRecovery(t *testing.T) {
	h := newRunHost(t)
	stagePending(t, h)
	request := h.request
	request.RequestID = otherRequestID
	h.writeRequest(request)
	signals := forwardSignals{ch: make(chan os.Signal)} // unbuffered: only a wait that reads it takes the signal
	h.signals = signals
	h.runner.start = func(spec ChildSpec) (Child, error) {
		if !slices.Contains(spec.Args, "--rollback") {
			t.Error("a forward converge started after the stop")
			return nil, refuse(CodeHostStateInvalid, "forward")
		}
		go func() { signals.ch <- unix.SIGTERM }() // the recovery's follow is the only reader now
		return newStopChild(h.paths.ConvergeState), nil
	}
	h.startDaemon()
	status := h.agent().Run(context.Background())
	if status.Code != CodeTransportUnconfirmed || status.Detail != DetailInterrupted || status.RequestID != otherRequestID {
		t.Fatalf("answer %+v", status)
	}
	if specs := h.runner.started(); len(specs) != 1 {
		t.Fatalf("children %+v", specs)
	}
	state := h.state()
	recovered, ok := state.Lookup(runRequestID, Audience(h.intentRaw))
	if !ok || recovered.Code != CodeRolledBackInterrupted || state.Pending != nil || state.Lockout != "" {
		t.Fatalf("state %+v, the interrupted run's answer %+v", state, recovered)
	}
}

// TestRunConvergeStartFails: a converge that cannot start ran nothing: its own answer (HOST_STATE_INVALID,
// converge_start), no budget spent, no pending run left.
func TestRunConvergeStartFails(t *testing.T) {
	h := newRunHost(t)
	h.runner.start = func(ChildSpec) (Child, error) { return nil, refuse(CodeHostStateInvalid, "converge_start") }
	h.startDaemon()
	status := h.agent().Run(context.Background())
	if status.Code != CodeHostStateInvalid || status.Detail != "converge_start" {
		t.Fatalf("answer %+v", status)
	}
	state := h.state()
	if len(state.Budgets) != 0 || state.Pending != nil || state.Lockout != CodeHostStateInvalid {
		t.Fatalf("state %+v", state)
	}
}

// TestRunKeptStageName: a request whose request_id names the last converged stage, for another intent, is
// REQUEST_INVALID (request_id) and leaves that stage as it was.
func TestRunKeptStageName(t *testing.T) {
	h := newRunHost(t)
	state := stagePending(t, h)
	state.Pending, state.Stages = nil, Stages{Converged: runRequestID, Current: runRequestID}
	h.saveState(state)
	if err := os.Remove(h.paths.ConvergeState); err != nil {
		t.Fatal(err)
	}
	script := filepath.Join(h.paths.Stage(runRequestID), "bundle", "installer", "converge.py")
	before := readIfPresent(t, script)
	status := h.agent().Run(context.Background())
	if status.Code != CodeRequestInvalid || status.Detail != "request_id" || len(h.runner.started()) != 0 {
		t.Fatalf("answer %+v", status)
	}
	if after := readIfPresent(t, script); len(before) == 0 || string(after) != string(before) {
		t.Fatal("the kept stage changed")
	}
	if saved := h.state(); saved.Stages.Converged != runRequestID {
		t.Fatalf("stages %+v", saved.Stages)
	}
}

// TestRunStateLeftAfterRolledBack: converge's own rollback that leaves STATE is finished from the retained stage in
// the same run: the answer is converge's (ROLLED_BACK_HEALTH), STATE is gone and the host is not locked out.
func TestRunStateLeftAfterRolledBack(t *testing.T) {
	h := newRunHost(t)
	rolledBack := `{"event":"vps_host_converge","status":"rolled_back","error_code":"CONVERGE_SLOT_READY_NOT_200"}`
	h.runner.scripts = []convergeScript{{lines: []string{rolledBack}, stateAfter: true}, {lines: []string{lineRolledBack}}}
	h.startDaemon()
	status := h.agent().Run(context.Background())
	if status.Code != CodeRolledBackHealth || status.Detail != "CONVERGE_SLOT_READY_NOT_200" {
		t.Fatalf("answer %+v", status)
	}
	if specs := h.runner.started(); len(specs) != 2 || !slices.Contains(specs[1].Args, "--rollback") {
		t.Fatalf("children %+v", specs)
	}
	state := h.state()
	if state.Pending != nil || state.Lockout != "" || len(state.Budgets) != 1 || state.Budgets[0].Health != 1 {
		t.Fatalf("state %+v", state)
	}
	if _, err := os.Lstat(h.paths.ConvergeState); !os.IsNotExist(err) {
		t.Fatalf("STATE: %v", err)
	}
}

// TestRunLockedKeepsPending: on a host locked CONVERGE_ROLLBACK_INCOMPLETE, a request is answered
// HOST_REVIEW_REQUIRED and the pending run the arm needs stays recorded.
func TestRunLockedKeepsPending(t *testing.T) {
	h := newRunHost(t)
	state := stagePending(t, h)
	state.Pending.RollbackTried, state.Lockout = true, CodeRollbackIncomplete
	h.saveState(state)
	request := h.request
	request.RequestID = otherRequestID
	h.writeRequest(request)
	status := h.agent().Run(context.Background())
	if status.Code != CodeHostReviewRequired || status.Lockout != CodeRollbackIncomplete || len(h.runner.started()) != 0 {
		t.Fatalf("answer %+v", status)
	}
	if saved := h.state(); saved.Pending == nil || *saved.Pending != *state.Pending {
		t.Fatalf("pending %+v", saved.Pending)
	}
}
