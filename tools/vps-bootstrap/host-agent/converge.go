package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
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

// resultStatuses are the statuses a result line may carry.
var resultStatuses = map[string]bool{
	ResultConverged: true, ResultAlreadyConverged: true, ResultRolledBack: true, ResultRefused: true, ResultFailed: true,
}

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
	if len(line) > MaxResultLine {
		return nil, ""
	}
	var fields map[string]json.RawMessage
	if decodeOne(line, &fields, false) != nil || fields == nil {
		return nil, ""
	}
	if event, ok := lineString(fields, "event"); !ok || event != ConvergeEvent {
		return nil, ""
	}
	if _, present := fields["phase"]; present {
		if phase, ok := lineString(fields, "phase"); ok && phase != "" {
			return nil, phase
		}
		return nil, ""
	}
	status, ok := lineString(fields, "status")
	if !ok || !resultStatuses[status] {
		return nil, ""
	}
	parsed := &ConvergeResult{Status: status}
	if _, present := fields["error_code"]; present {
		code, ok := lineString(fields, "error_code")
		if !ok || !codePattern.MatchString(code) {
			return nil, ""
		}
		parsed.ErrorCode = code
	}
	return parsed, ""
}

// lineString is fields[key] when it is present and a JSON string.
func lineString(fields map[string]json.RawMessage, key string) (string, bool) {
	raw, ok := fields[key]
	if !ok || len(raw) == 0 || raw[0] != '"' {
		return "", false
	}
	var value string
	if json.Unmarshal(raw, &value) != nil {
		return "", false
	}
	return value, true
}

// NeedsRollback reports whether a forward run's end calls for the one retained-stage --rollback: STATE still there,
// whatever converge printed (or no result line at all). A STATE left behind stops every later converge until a
// --rollback, so the run that left it finishes it while its stage is at hand.
func NeedsRollback(_ *ConvergeResult, stateAfter bool) bool {
	return stateAfter
}

// MapRun is a forward run's answer (mode run): forward is its last result line (nil: none), rollback the rollback's
// (nil: none ran or it printed none). It returns the code and detail.
//
// The detail is the forward line's error_code (CONVERGE_RESULT_MISSING without one); when the retained-stage
// rollback leaves the run incomplete and the forward line named no code, it is the rollback's.
func MapRun(forward *ConvergeResult, stateAfter bool, rollback *ConvergeResult, rollbackStateAfter bool) (string,
	string,
) {
	detail := DetailConvergeNoResult
	if forward != nil {
		detail = forward.ErrorCode
	}
	if NeedsRollback(forward, stateAfter) {
		code := retainedRollback(forward, rollback, rollbackStateAfter)
		if code == CodeRollbackIncomplete && forward != nil && detail == "" && rollback != nil {
			detail = rollback.ErrorCode
		}
		return withDetail(code, detail)
	}
	if forward == nil {
		return CodeRolledBackInterrupted, detail // no result line and STATE gone: nothing was left half-done
	}
	if forward.Status == ResultFailed {
		return CodeRollbackIncomplete, detail // failed with STATE gone: nothing is left to roll back with
	}
	return withDetail(resultCode(forward), detail)
}

// withDetail is code with its detail: TRANSPORT_UNCONFIRMED, a stop that reached converge before it changed anything
// (refusedCode), carries step 6's detail for a stop, interrupted; any other code the one MapRun chose.
func withDetail(code, detail string) (string, string) {
	if code == CodeTransportUnconfirmed {
		return code, DetailInterrupted
	}
	return code, detail
}

// resultCode is the answer for converge's own result once nothing is left half-done.
func resultCode(forward *ConvergeResult) string {
	switch forward.Status {
	case ResultConverged:
		return CodeConverged
	case ResultAlreadyConverged:
		return CodeAlreadyConverged
	case ResultRolledBack:
		return rolledBackCode(forward.ErrorCode)
	case ResultRefused:
		return refusedCode(forward.ErrorCode)
	}
	return CodeRolledBackHealth // failed, then rolled back from the retained stage
}

// retainedRollback is the answer after the retained-stage rollback: it finished when it printed rolled_back or
// converged and STATE is gone. Then the forward line's own answer stands (failed: ROLLED_BACK_HEALTH; none:
// ROLLED_BACK_INTERRUPTED). A forward converged or already_converged had only its record left, so a rollback that
// clears STATE without reporting a failure keeps it a success (fixtures/converge-results.json
// converged_finish_incomplete). Anything else is CONVERGE_ROLLBACK_INCOMPLETE.
func retainedRollback(forward, rollback *ConvergeResult, rollbackStateAfter bool) string {
	finished := !rollbackStateAfter && rollback != nil &&
		(rollback.Status == ResultRolledBack || rollback.Status == ResultConverged)
	switch {
	case forward == nil && finished:
		return CodeRolledBackInterrupted
	case forward == nil:
	case forward.Status == ResultConverged || forward.Status == ResultAlreadyConverged:
		if finished || (!rollbackStateAfter && rollback == nil) {
			return resultCode(forward)
		}
	case finished:
		return resultCode(forward)
	}
	return CodeRollbackIncomplete
}

// rolledBackCode is the counted answer for converge's own rollback.
func rolledBackCode(errorCode string) string {
	switch errorCode {
	case CodeConvergeUnconfirmed:
		return CodeRolledBackUnconfirmed
	case CodeConvergeInterrupted:
		return CodeRolledBackInterrupted
	}
	return CodeRolledBackHealth
}

// refusedCode is converge's refusal: CONVERGE_HOST_BUSY is HOST_BUSY; CONVERGE_INTERRUPTED, a stop that reached
// converge before it changed anything (it answers rolled_back once it has), is TRANSPORT_UNCONFIRMED, step 6's answer
// for a stop, never stored; a code of converge's that the table holds is itself, anything else CONVERGE_REFUSED.
// Converge's codes are root's that name converge's own checks (CONVERGE_* and the download), so a refusal never passes
// for a success, and for none of the agent's own answers but those two retryable ones.
func refusedCode(errorCode string) string {
	switch errorCode {
	case CodeConvergeHostBusy:
		return CodeHostBusy
	case CodeConvergeInterrupted:
		return CodeTransportUnconfirmed
	}
	info, ok := Codes[errorCode]
	converges := strings.HasPrefix(errorCode, "CONVERGE_") || errorCode == CodeDownloadFailed
	if ok && converges && info.Side == "root" {
		switch info.Class {
		case ClassTerminal, ClassLockout, ClassRetryable:
			return errorCode
		}
	}
	return CodeConvergeRefused
}

// MapRecover is an interrupted run's answer (mode recover) from its rollback.
func MapRecover(rollback *ConvergeResult, rollbackStateAfter bool) (string, string) {
	if rollback == nil {
		return CodeRollbackIncomplete, DetailConvergeNoResult
	}
	if !rollbackStateAfter {
		switch rollback.Status {
		case ResultRolledBack:
			return CodeRolledBackInterrupted, rollback.ErrorCode
		case ResultConverged:
			return CodeConverged, rollback.ErrorCode // the run had converged and only its record was left
		}
	}
	return CodeRollbackIncomplete, rollback.ErrorCode
}

// converge runs the stage's converge (forward, or the rollback) with the lock as fd 3 and, forward, the echo pipe as
// fd 4. It reads lines until EOF; a confirming phase line calls confirm once (which writes ConfirmLine when the echo
// arrives); the first SIGTERM or SIGINT is forwarded to the child once, later ones are ignored. It returns the last
// result line, if any.
//
// confirm runs on its own goroutine with the pipe's write end. Once converge's output ends, converge closes that end
// and waits for confirm to return, so nothing confirm publishes can follow the run's answer: confirm returns once its
// file is closed.
func (a Agent) converge(ctx context.Context, lock *os.File, stage string, rollback bool,
	confirm func(echo *os.File) error,
) (*ConvergeResult, error) {
	spec := ChildSpec{
		Path: PythonPath, Args: ConvergeArgs(a.Paths, stage, rollback), Env: []string{FixedPath},
		Dir: a.Paths.Stage(stage), LockFile: lock,
	}
	var echoWrite *os.File
	if !rollback {
		read, write, err := os.Pipe()
		if err != nil {
			return nil, refuse(CodeHostStateInvalid, "pipe")
		}
		spec.EchoRead, echoWrite = read, write
		defer read.Close()
		defer write.Close()
	} else {
		confirm = nil
	}
	child, err := a.Runner.Start(ctx, spec)
	if err != nil {
		return nil, err
	}
	result := a.follow(child, echoWrite, confirm)
	_, _ = child.Wait() // the exit status adds nothing to the result line
	return result, nil
}

// follow reads the child's lines to EOF, forwarding the first signal and starting confirm on the first confirming
// phase line, and returns the last result line. It closes echo and waits for confirm before it returns.
func (a Agent) follow(child Child, echo *os.File, confirm func(echo *os.File) error) *ConvergeResult {
	lines := make(chan []byte)
	go readConvergeLines(child.Stdout(), lines)
	var (
		last       *ConvergeResult
		confirming sync.WaitGroup
		started    bool
		forwarded  bool
	)
	signals := a.signalChannel()
	for lines != nil {
		select {
		case line, ok := <-lines:
			if !ok {
				lines = nil
				continue
			}
			result, phase := ParseLine(line)
			if result != nil {
				last = result
			}
			if phase == PhaseConfirming && confirm != nil && !started {
				started = true
				confirming.Add(1)
				go func() {
					defer confirming.Done()
					_ = confirm(echo)
				}()
			}
		case sig := <-signals:
			a.stop.mark()
			if !forwarded {
				forwarded = true
				_ = child.Signal(sig)
			}
		}
	}
	if echo != nil {
		_ = echo.Close()
	}
	confirming.Wait()
	return last
}

// signalChannel is the agent's SIGTERM and SIGINT; nil (never ready) without a Signals.
func (a Agent) signalChannel() <-chan os.Signal {
	if a.Signals == nil {
		return nil
	}
	return a.Signals.C()
}

// readConvergeLines sends each line of r without its newline, at most MaxResultLine bytes; a longer line is read to
// its end and dropped. It closes lines at EOF or on a read error.
func readConvergeLines(r io.Reader, lines chan<- []byte) {
	defer close(lines)
	reader := bufio.NewReaderSize(r, MaxResultLine+1)
	overlong := false
	for {
		chunk, err := reader.ReadSlice('\n')
		if errors.Is(err, bufio.ErrBufferFull) {
			overlong = true
			continue
		}
		if len(chunk) > 0 && !overlong {
			lines <- bytes.Clone(bytes.TrimSuffix(chunk, []byte("\n")))
		}
		overlong = false
		if err != nil {
			return
		}
	}
}

// execRunner starts converge as a child process.
type execRunner struct{}

// Start execs spec with ExtraFiles [LockFile, EchoRead] so they are fds 3 and 4, stdout piped, stderr to the
// agent's, in a new process group so signals reach only it through Signal.
func (execRunner) Start(_ context.Context, spec ChildSpec) (Child, error) {
	// exec.Command, not CommandContext: a cancelled run still waits for converge's final line.
	cmd := exec.Command(spec.Path, spec.Args...)
	cmd.Env = append([]string{}, spec.Env...)
	cmd.Dir = spec.Dir
	cmd.Stderr = os.Stderr
	cmd.ExtraFiles = []*os.File{spec.LockFile}
	if spec.EchoRead != nil {
		cmd.ExtraFiles = append(cmd.ExtraFiles, spec.EchoRead)
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, refuse(CodeHostStateInvalid, "converge_start")
	}
	if err := cmd.Start(); err != nil {
		return nil, refuse(CodeHostStateInvalid, "converge_start")
	}
	return &execChild{cmd: cmd, stdout: stdout}, nil
}

// execChild is a running converge process.
type execChild struct {
	cmd    *exec.Cmd
	stdout io.Reader
}

func (c *execChild) Stdout() io.Reader { return c.stdout }

func (c *execChild) Signal(sig os.Signal) error { return c.cmd.Process.Signal(sig) }

// Wait gives the exit status; a child killed by a signal is -1.
func (c *execChild) Wait() (int, error) {
	err := c.cmd.Wait()
	var exit *exec.ExitError
	if err == nil || errors.As(err, &exit) {
		return c.cmd.ProcessState.ExitCode(), nil
	}
	return -1, err
}
