package main

import (
	"bufio"
	"context"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// convergeCase is one row of fixtures/converge-results.json.
type convergeCase struct {
	Name               string   `json:"name"`
	Mode               string   `json:"mode"`
	Lines              []string `json:"lines"`
	StateAfter         bool     `json:"state_after"`
	Rollback           *string  `json:"rollback"`
	RollbackStateAfter bool     `json:"rollback_state_after"`
	Want               want     `json:"want"`
}

// convergeCases reads the fixture.
func convergeCases(t *testing.T) []convergeCase {
	t.Helper()
	var fixture struct {
		Cases []convergeCase `json:"cases"`
	}
	fixtureJSON(t, "converge-results.json", &fixture)
	if len(fixture.Cases) == 0 {
		t.Fatal("no converge cases")
	}
	return fixture.Cases
}

// lastResult is the last result line of lines, as the agent reads them.
func lastResult(lines []string) *ConvergeResult {
	var last *ConvergeResult
	for _, line := range lines {
		if result, _ := ParseLine([]byte(line)); result != nil {
			last = result
		}
	}
	return last
}

// rollbackResult is the case's rollback line, parsed (nil: none ran or it printed no result).
func rollbackResult(tc convergeCase) *ConvergeResult {
	if tc.Rollback == nil {
		return nil
	}
	result, _ := ParseLine([]byte(*tc.Rollback))
	return result
}

// TestConvergeResults: fixtures/converge-results.json through ParseLine, NeedsRollback and MapRun (mode run) or
// MapRecover (mode recover).
func TestConvergeResults(t *testing.T) {
	modes := map[string]int{}
	for _, tc := range convergeCases(t) {
		t.Run(tc.Name, func(t *testing.T) {
			modes[tc.Mode]++
			var got want
			switch tc.Mode {
			case "run":
				forward := lastResult(tc.Lines)
				if !NeedsRollback(forward, tc.StateAfter) && tc.Rollback != nil {
					t.Fatal("the case runs a rollback NeedsRollback does not call for")
				}
				got.Code, got.Detail = MapRun(forward, tc.StateAfter, rollbackResult(tc), tc.RollbackStateAfter)
			case "recover":
				got.Code, got.Detail = MapRecover(rollbackResult(tc), tc.RollbackStateAfter)
			default:
				t.Fatalf("mode %q", tc.Mode)
			}
			if got != tc.Want {
				t.Fatalf("got %+v, want %+v", got, tc.Want)
			}
			if _, ok := Codes[got.Code]; !ok || Codes[got.Code].Side != "root" {
				t.Fatalf("%s is not one of root's codes", got.Code)
			}
		})
	}
	if modes["run"] == 0 || modes["recover"] == 0 {
		t.Fatalf("modes %v", modes)
	}
}

// ParseLine tells result lines from progress lines and refuses the rest.
func TestParseLine(t *testing.T) {
	long := `{"event":"vps_host_converge","status":"converged","pad":"` + strings.Repeat("x", MaxResultLine) + `"}`
	cases := []struct {
		line   string
		status string
		code   string
		phase  string
	}{
		{line: `{"event":"vps_host_converge","status":"converged"}`, status: ResultConverged},
		{line: `{"event":"vps_host_converge","status":"refused","error_code":"CONVERGE_X"}`, status: ResultRefused,
			code: "CONVERGE_X"},
		{line: `{"event":"vps_host_converge","phase":"confirming","status":"waiting"}`, phase: PhaseConfirming},
		{line: `{"event":"vps_host_converge","phase":"","status":"converged"}`},
		{line: `{"event":"vps_host_converge","phase":7,"status":"converged"}`},
		{line: `{"event":"vps_host_converge","status":"converged","error_code":7}`},
		{line: `{"event":"vps_host_converge","status":"converged","error_code":""}`},
		{line: `{"event":"vps_host_converge","status":["converged"]}`},
		{line: `{"event":"vps_host_converge"}`},
		{line: `{"status":"converged"}`},
		{line: `{"event":"vps_host_converge","status":"converged"} {}`},
		{line: `[{"event":"vps_host_converge","status":"converged"}]`},
		{line: `null`},
		{line: ``},
		{line: long},
	}
	for _, tc := range cases {
		result, phase := ParseLine([]byte(tc.line))
		got := struct{ status, code, phase string }{phase: phase}
		if result != nil {
			got.status, got.code = result.Status, result.ErrorCode
		}
		if wanted := (struct{ status, code, phase string }{tc.status, tc.code, tc.phase}); got != wanted {
			t.Errorf("%.60q: got %+v, want %+v", tc.line, got, wanted)
		}
	}
}

// A refusal passes through only converge's own codes: never a success or one of the agent's answers. A stop before
// any change is step 6's retryable answer, never a terminal one.
func TestRefusedCode(t *testing.T) {
	if got := refusedCode(CodeConvergeInterrupted); got != CodeTransportUnconfirmed || Stored(got) {
		t.Errorf("%s: %s", CodeConvergeInterrupted, got)
	}
	for code, info := range Codes {
		got := refusedCode(code)
		switch {
		case code == CodeConvergeHostBusy:
			if got != CodeHostBusy {
				t.Errorf("%s: %s", code, got)
			}
		case got == code:
			if info.Side != "root" || (!strings.HasPrefix(code, "CONVERGE_") && code != CodeDownloadFailed) {
				t.Errorf("%s passes through", code)
			}
			if info.Class == ClassSuccess || info.Class == ClassCounted {
				t.Errorf("%s (%s) passes through", code, info.Class)
			}
		case got != CodeConvergeRefused:
			t.Errorf("%s: %s", code, got)
		}
	}
}

// The child's argv: the forward run and the retained-stage rollback, under the stage.
func TestConvergeArgs(t *testing.T) {
	paths := PathsUnder("/")
	state := "/var/lib/personal-cloud/host-converge/state"
	stage := state + "/stage/s"
	forward := []string{
		"-E", "-s", stage + "/bundle/installer/converge.py", "--arm", state + "/armed.json",
		"--intent", stage + "/intent.json", "--bundle", stage + "/bundle", "--lock-fd", "3", "--echo-fd", "4",
	}
	if got := ConvergeArgs(paths, "s", false); !reflect.DeepEqual(got, forward) {
		t.Fatalf("forward %q", got)
	}
	rollback := []string{
		"-E", "-s", stage + "/bundle/installer/converge.py", "--rollback", "--arm", state + "/armed.json",
		"--lock-fd", "3",
	}
	if got := ConvergeArgs(paths, "s", true); !reflect.DeepEqual(got, rollback) {
		t.Fatalf("rollback %q", got)
	}
}

// runSpec runs one child with execRunner and gives its output and exit status.
func runSpec(t *testing.T, spec ChildSpec) (string, int) {
	t.Helper()
	child, err := execRunner{}.Start(context.Background(), spec)
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	output, err := io.ReadAll(child.Stdout())
	if err != nil {
		t.Fatal(err)
	}
	status, err := child.Wait()
	if err != nil {
		t.Fatal(err)
	}
	return string(output), status
}

// TestExecRunner: a fake converge, run for real: fd 3 is the lock, fd 4 the pipe, the environment exactly FixedPath,
// the working directory the spec's, the exit status converge's, and a signal reaches the child.
func TestExecRunner(t *testing.T) {
	dir := t.TempDir()
	lockPath := filepath.Join(dir, "host.lock")
	if err := os.WriteFile(lockPath, []byte("lock-marker\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	lock, err := os.Open(lockPath)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	t.Setenv("HOST_AGENT_TEST_LEAK", "1")

	if output, status := runSpec(t, ChildSpec{Path: "/usr/bin/env", Env: []string{FixedPath}, Dir: dir,
		LockFile: lock}); output != FixedPath+"\n" || status != 0 {
		t.Fatalf("environment %q (exit %d)", output, status)
	}

	read, write, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer read.Close()
	if _, err := write.WriteString(ConfirmLine); err != nil {
		t.Fatal(err)
	}
	write.Close()
	script := `pwd -P; cat <&3; IFS= read -r line <&4; echo "$line"; exit 7`
	output, status := runSpec(t, ChildSpec{Path: "/bin/sh", Args: []string{"-c", script}, Env: []string{FixedPath},
		Dir: dir, LockFile: lock, EchoRead: read})
	real, err := filepath.EvalSymlinks(dir)
	if err != nil {
		t.Fatal(err)
	}
	if output != real+"\nlock-marker\nconfirmed\n" || status != 7 {
		t.Fatalf("output %q (exit %d)", output, status)
	}

	trap := `trap 'echo term; exit 0' TERM; echo ready; while :; do sleep 0.05; done`
	child, err := execRunner{}.Start(context.Background(), ChildSpec{Path: "/bin/sh", Args: []string{"-c", trap},
		Env: []string{FixedPath}, Dir: dir, LockFile: lock})
	if err != nil {
		t.Fatal(err)
	}
	lines := bufio.NewScanner(child.Stdout())
	if !lines.Scan() || lines.Text() != "ready" {
		t.Fatalf("first line %q", lines.Text())
	}
	if err := child.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	if !lines.Scan() || lines.Text() != "term" {
		t.Fatalf("after the signal %q", lines.Text())
	}
	for lines.Scan() {
	}
	if status, err := child.Wait(); err != nil || status != 0 {
		t.Fatalf("exit %d %v", status, err)
	}

	if _, err := (execRunner{}).Start(context.Background(), ChildSpec{Path: filepath.Join(dir, "absent"),
		Env: []string{FixedPath}, Dir: dir, LockFile: lock}); err == nil {
		t.Fatal("a missing interpreter started")
	}
}

// forwardSignals is a Signals the test sends to.
type forwardSignals struct{ ch chan os.Signal }

func (s forwardSignals) C() <-chan os.Signal { return s.ch }
func (s forwardSignals) Stop()               {}

// scriptedChild is a converge the test writes the output of.
type scriptedChild struct {
	stdout  *io.PipeReader
	mu      sync.Mutex
	signals []os.Signal
	status  int
}

func (c *scriptedChild) Stdout() io.Reader { return c.stdout }

func (c *scriptedChild) Signal(sig os.Signal) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.signals = append(c.signals, sig)
	return nil
}

func (c *scriptedChild) Wait() (int, error) { return c.status, nil }

func (c *scriptedChild) received() []os.Signal {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]os.Signal{}, c.signals...)
}

// childRunner starts scriptedChild values (or runs a script of lines) and records each spec.
type childRunner struct {
	mu    sync.Mutex
	specs []ChildSpec
	start func(spec ChildSpec) (Child, error)
}

func (r *childRunner) Start(_ context.Context, spec ChildSpec) (Child, error) {
	r.mu.Lock()
	r.specs = append(r.specs, spec)
	r.mu.Unlock()
	return r.start(spec)
}

func (r *childRunner) started() []ChildSpec {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]ChildSpec{}, r.specs...)
}

// TestSignalForwarding: the first SIGTERM reaches the child once and later ones do not, the result line printed after
// the signal is still read, and a confirming phase line calls confirm once, with the pipe's write end.
func TestSignalForwarding(t *testing.T) {
	for _, rollback := range []bool{false, true} {
		stdout, output := io.Pipe()
		child := &scriptedChild{stdout: stdout}
		runner := &childRunner{start: func(ChildSpec) (Child, error) { return child, nil }}
		signals := forwardSignals{ch: make(chan os.Signal)}
		agent := Agent{Paths: PathsUnder(t.TempDir()), Runner: runner, Signals: signals}
		var confirms atomic.Int32
		confirm := func(echo *os.File) error {
			if echo == nil {
				t.Error("confirm without the pipe")
			}
			confirms.Add(1)
			return nil
		}
		type outcome struct {
			result *ConvergeResult
			err    error
		}
		done := make(chan outcome, 1)
		go func() {
			result, err := agent.converge(context.Background(), nil, "stage", rollback, confirm)
			done <- outcome{result, err}
		}()
		write := func(line string) {
			if _, err := io.WriteString(output, line+"\n"); err != nil {
				t.Error(err)
			}
		}
		write(`{"event":"vps_host_converge","phase":"originals","status":"kept"}`)
		signals.ch <- syscall.SIGTERM
		signals.ch <- syscall.SIGTERM
		signals.ch <- syscall.SIGINT
		write(`{"event":"vps_host_converge","phase":"confirming","status":"waiting"}`)
		write(`{"event":"vps_host_converge","phase":"confirming","status":"waiting"}`)
		write(`{"event":"vps_host_converge","status":"rolled_back","error_code":"CONVERGE_INTERRUPTED"}`)
		output.Close()
		var got outcome
		select {
		case got = <-done:
		case <-time.After(10 * time.Second):
			t.Fatal("converge did not return")
		}
		if got.err != nil || got.result == nil || got.result.Status != ResultRolledBack ||
			got.result.ErrorCode != CodeConvergeInterrupted {
			t.Fatalf("rollback %v: result %+v %v", rollback, got.result, got.err)
		}
		if received := child.received(); !reflect.DeepEqual(received, []os.Signal{syscall.SIGTERM}) {
			t.Fatalf("rollback %v: the child received %v", rollback, received)
		}
		wantConfirms := int32(1)
		if rollback {
			wantConfirms = 0
		}
		if confirms.Load() != wantConfirms {
			t.Fatalf("rollback %v: confirm ran %d times", rollback, confirms.Load())
		}
		checkChildSpec(t, agent.Paths, runner.started(), rollback)
	}
}

// checkChildSpec: one child, the fixed interpreter, environment and argv, from the stage, with the pipe only forward.
func checkChildSpec(t *testing.T, paths Paths, specs []ChildSpec, rollback bool) {
	t.Helper()
	if len(specs) != 1 {
		t.Fatalf("%d children", len(specs))
	}
	spec := specs[0]
	if spec.Path != PythonPath || !reflect.DeepEqual(spec.Env, []string{FixedPath}) || spec.Dir != paths.Stage("stage") ||
		!reflect.DeepEqual(spec.Args, ConvergeArgs(paths, "stage", rollback)) || (spec.EchoRead == nil) != rollback {
		t.Fatalf("spec %+v", spec)
	}
}

// A converge that cannot start has no result; a line over 4 KiB is dropped whole and the next line still counts.
func TestConvergeOutputEdges(t *testing.T) {
	failing := &childRunner{start: func(ChildSpec) (Child, error) { return nil, refuse(CodeHostStateInvalid, "x") }}
	agent := Agent{Paths: PathsUnder(t.TempDir()), Runner: failing}
	if result, err := agent.converge(context.Background(), nil, "stage", false, nil); result != nil || err == nil {
		t.Fatalf("start failure: %+v %v", result, err)
	}
	stdout, output := io.Pipe()
	agent.Runner = &childRunner{start: func(ChildSpec) (Child, error) { return &scriptedChild{stdout: stdout}, nil }}
	go func() {
		_, _ = io.WriteString(output, `{"event":"vps_host_converge","status":"converged","pad":"`+
			strings.Repeat("x", 3*MaxResultLine)+"\"}\n")
		_, _ = io.WriteString(output, `{"event":"vps_host_converge","status":"already_converged"}`) // no newline
		output.Close()
	}()
	result, err := agent.converge(context.Background(), nil, "stage", true, nil)
	if err != nil || result == nil || result.Status != ResultAlreadyConverged {
		t.Fatalf("result %+v %v", result, err)
	}
}
