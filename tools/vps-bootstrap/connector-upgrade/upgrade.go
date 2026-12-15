package main

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Config is where the helper works and how long each step may take.
type Config struct {
	Base           string // the connector directory: active-slot, the compatibility copy and slots/{a,b}
	Control        string // request/ (the daemon's), status/ (read by the daemon) and state/ (root's)
	RequestUID     int    // the release daemon's UID, the only owner a request file may have
	RequestLimit   int64
	ReadyTimeout   time.Duration // each health gate
	Poll           time.Duration
	MinConnections int
	ConfirmTimeout time.Duration // how long a switched connector waits for the daemon's confirmation
	Deadline       time.Duration // the whole run, below the unit's TimeoutStartSec
	MaxAttempts    int           // health-gate rollbacks of one build before its requests are refused
	HostLock       string        // the shared host lock: held for the whole run, or the run answers HOST_BUSY
	LockUID        int           // the host lock's owner (root)
	ConvergeState  string        // converge's working directory: while it is there the host is busy too
}

// Fetcher downloads a connector build's linux-amd64 binary.
type Fetcher interface {
	Fetch(version string) (io.ReadCloser, error)
}

// Upgrader runs one request: the candidate starts in the inactive slot beside the running one, must pass the health
// gate, then runs alone until the release daemon confirms it carries the release's own authenticated traffic (the
// root nonce handshake); only then is it committed. Every failure puts the previous build back.
type Upgrader struct {
	Config Config
	Units  Units
	Probe  Prober
	Fetch  Fetcher
	Clock  Clock
	Nonce  func() string
	paths  statePaths
	until  time.Time
}

// Run answers the request on disk once: the status it writes is also its result. It first takes the shared host lock
// for the whole run; a host another party holds (converge, the install, recovery) or one converge's working directory
// is on is answered HOST_BUSY before anything is read, so the request waits for a later run.
func (u *Upgrader) Run() Status {
	u.paths = pathsUnder(u.Config.Control)
	u.until = u.Clock.Now().Add(u.Config.Deadline)
	lock, err := lockHost(u.Config.HostLock, u.Config.LockUID)
	if err == nil && converging(u.Config.ConvergeState) {
		lock.Close()
		err = errHostBusy
	}
	if err != nil {
		return u.publish(unheld(err))
	}
	defer lock.Close()
	state, err := loadState(u.paths.run)
	if err != nil {
		return u.publish(Status{Protocol: Protocol, State: StateFailed, Code: "STATE_INVALID"})
	}
	if state.Pending != nil {
		u.recover(&state)
	}
	request, err := u.readRequest()
	if err != nil {
		status := u.describe(Request{})
		status.State, status.Code = StateRefused, err.Error()
		return u.publish(status)
	}
	if prior, ok := state.recent(request.RequestID); ok {
		// A request repeated (the daemon's confirmation after the run ended, or a restarted daemon) changes nothing.
		return u.publish(prior)
	}
	status := u.handle(&state, request)
	state.remember(status)
	if saveState(u.paths.run, state) != nil && status.State != StateFailed {
		status.State, status.Code = StateFailed, "STATE_WRITE_FAILED"
	}
	return u.publish(status)
}

func (u *Upgrader) readRequest() (Request, error) {
	raw, err := ReadRequestFile(u.paths.requestDir, "request.json", u.Config.RequestUID, u.Config.RequestLimit)
	if err != nil {
		return Request{}, err
	}
	return ParseRequest(raw)
}

// handle decides a new request: already running, refused, or an upgrade.
func (u *Upgrader) handle(state *runState, request Request) Status {
	status := u.describe(request)
	build := request.Build()
	status.Attempts = state.attempts(build)
	history, err := loadHistory(u.paths.history)
	if err != nil {
		status.State, status.Code = StateFailed, errHistory.Error()
		return status
	}
	if status.ActiveSlot == "" {
		status.State, status.Code = StateFailed, "ACTIVE_SLOT_INVALID"
		return status
	}
	if FileSHA256(u.slotBinary(status.ActiveSlot)) == build.SHA256 {
		if _, ok := history.Last(); !ok && saveHistory(u.paths.history, history.With(build)) == nil {
			status.CommittedVersion, status.CommittedSHA256 = build.Version, build.SHA256
		}
		status.State, status.Code = StateCommitted, "ALREADY_ACTIVE"
		return status
	}
	if code := u.admit(state, history, build); code != "" {
		status.State, status.Code = StateRefused, code
		return status
	}
	return u.upgrade(state, request, status)
}

// admit is the monotonic check against root's committed history and the build's attempt budget.
func (u *Upgrader) admit(state *runState, history History, build Build) string {
	if code := Monotonic(history, build); code != "" {
		return code
	}
	if state.attempts(build) >= u.Config.MaxAttempts {
		return "ATTEMPTS_EXHAUSTED"
	}
	return ""
}

func (u *Upgrader) upgrade(state *runState, request Request, status Status) Status {
	run := pendingRun{Phase: PhaseStaging, Previous: status.ActiveSlot, Request: request, Target: other(status.ActiveSlot)}
	if code := u.vacate(run); code != "" {
		return final(status, StateFailed, code)
	}
	if !u.progress(state, &run, status, "") {
		return final(status, StateFailed, "STATE_WRITE_FAILED")
	}
	if code := u.stage(run); code != "" {
		u.restoreTarget(run)
		state.Pending = nil
		return final(status, StateFailed, code)
	}
	run.Phase = PhaseGating
	u.progress(state, &run, status, "")
	// A restart, so only a process running the staged binary can answer the gate.
	_ = u.Units.Run("restart", SlotUnit(run.Target))
	if ok, reason := u.gate().Wait(run.Target); !ok {
		u.putBack(run)
		state.Pending = nil
		status.Attempts = state.countRollback(request.Build())
		return final(status, StateRolledBack, "HEALTH_"+reason)
	}
	// The candidate runs alone, so only it can carry the daemon's confirming request.
	_ = u.Units.Run("stop", SlotUnit(run.Previous))
	rootNonce := u.Nonce()
	run.Phase = PhaseConfirming
	u.progress(state, &run, status, rootNonce)
	if !u.confirmed(request, rootNonce) {
		code := "UNCONFIRMED"
		if !u.putBack(run) {
			code = "UNCONFIRMED_PREVIOUS_UNHEALTHY"
		}
		state.Pending = nil
		return final(status, StateRolledBack, code)
	}
	run.Phase = PhaseCommitting
	u.progress(state, &run, status, "")
	if u.commit(run) != nil {
		// The pending run stays: the next run finishes the commit before anything else.
		return final(status, StateFailed, "COMMIT_INCOMPLETE")
	}
	state.Pending = nil
	status.ActiveSlot = run.Target
	status.CommittedVersion, status.CommittedSHA256 = request.Version, request.SHA256
	return final(status, StateCommitted, "SWITCHED")
}

// vacate makes sure the target slot runs nothing before its binary is replaced: a unit left running there (a put-back
// whose stop failed, a reboot between a commit's steps, a hand start) would answer the health gate with the process
// it already ran, and the commit would record a build that does not serve. It is stopped only while the active slot
// passes one look of the health gate; otherwise (stopped, or restarting in a crash loop, which systemd also reports
// as running) the target may be the only connector that serves, and the run is refused (the owner's converge settles
// the host).
func (u *Upgrader) vacate(run pendingRun) string {
	target := SlotUnit(run.Target)
	if !u.Units.Active(target) {
		return ""
	}
	if u.gate().Check(run.Previous) != ReasonOK {
		return "TARGET_SLOT_RUNNING"
	}
	_ = u.Units.Run("stop", target)
	if u.Units.Active(target) {
		return "TARGET_SLOT_RUNNING"
	}
	return ""
}

// recover finishes or undoes a run that was cut off (a reboot, the unit's timeout): a confirmed one that was
// committing commits once its slot passes the health gate again; any other goes back to its previous slot.
func (u *Upgrader) recover(state *runState) {
	run := *state.Pending
	status := u.describe(run.Request)
	status.Attempts = state.attempts(run.Request.Build())
	if run.Phase == PhaseCommitting && u.resume(run) {
		status.ActiveSlot = run.Target
		status.CommittedVersion, status.CommittedSHA256 = run.Request.Version, run.Request.SHA256
		status = final(status, StateCommitted, "SWITCHED")
	} else {
		u.putBack(run)
		status = final(status, StateRolledBack, "INTERRUPTED")
	}
	state.Pending = nil
	state.remember(status)
	_ = saveState(u.paths.run, *state)
}

func (u *Upgrader) resume(run pendingRun) bool {
	_ = u.Units.Run("start", SlotUnit(run.Target))
	if ok, _ := u.gate().Wait(run.Target); !ok {
		return false
	}
	_ = u.Units.Run("stop", SlotUnit(run.Previous))
	return u.commit(run) == nil
}

// progress records the pending run before its next step and tells the daemon its phase.
func (u *Upgrader) progress(state *runState, run *pendingRun, status Status, rootNonce string) bool {
	state.Pending = run
	saved := saveState(u.paths.run, *state) == nil
	status.State, status.Phase, status.RootNonce = StatePending, run.Phase, rootNonce
	u.publish(status)
	return saved
}

// stage downloads the requested build beside the target slot's binary, checks its SHA-256, then keeps the slot's
// binary as cloudflared.previous and puts the candidate in its place.
func (u *Upgrader) stage(run pendingRun) string {
	dir := filepath.Dir(u.slotBinary(run.Target))
	_ = os.Remove(filepath.Join(dir, "cloudflared.previous"))
	download := filepath.Join(dir, ".cloudflared.download")
	_ = os.Remove(download)
	if code := u.download(run.Request, download); code != "" {
		return code
	}
	if exists(u.slotBinary(run.Target)) && os.Rename(u.slotBinary(run.Target), u.previousBinary(run.Target)) != nil {
		return "STAGE_FAILED"
	}
	if os.Rename(download, u.slotBinary(run.Target)) != nil || syncDir(dir) != nil {
		return "STAGE_FAILED"
	}
	return ""
}

func (u *Upgrader) download(request Request, path string) string {
	body, err := u.Fetch.Fetch(request.Version)
	if err != nil {
		return "DOWNLOAD_FAILED"
	}
	defer body.Close()
	out, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o755)
	if err != nil {
		return "STAGE_FAILED"
	}
	digest := sha256.New()
	size, err := io.Copy(io.MultiWriter(out, digest), io.LimitReader(body, maxBinaryBytes+1))
	if err == nil {
		err = out.Sync()
	}
	if closed := out.Close(); err == nil {
		err = closed
	}
	switch {
	case err != nil:
		return "DOWNLOAD_FAILED"
	case size > maxBinaryBytes:
		return "BINARY_TOO_LARGE"
	case size == 0 || hex.EncodeToString(digest.Sum(nil)) != request.SHA256:
		return "CHECKSUM_MISMATCH"
	}
	return ""
}

// confirmed waits for the daemon to write the same request back with the root nonce. A different request (a newer
// release's) ends the wait unconfirmed; it is answered by the run its own write starts.
func (u *Upgrader) confirmed(request Request, rootNonce string) bool {
	until := u.Clock.Now().Add(u.Config.ConfirmTimeout)
	if latest := u.until.Add(-u.Config.ReadyTimeout - 30*time.Second); latest.Before(until) {
		until = latest
	}
	for {
		if found, err := u.readRequest(); err == nil {
			if found.RequestID != request.RequestID || found.Nonce != request.Nonce || found.Build() != request.Build() {
				return false
			}
			if subtle.ConstantTimeCompare([]byte(found.Confirm), []byte(rootNonce)) == 1 {
				return true
			}
		}
		if !u.Clock.Now().Before(until) {
			return false
		}
		u.Clock.Sleep(u.Config.Poll)
	}
}

// commit makes the confirmed slot the one that runs at boot and the one the observer hashes, then records it.
func (u *Upgrader) commit(run pendingRun) error {
	steps := []func() error{
		func() error { return u.Units.Run("enable", SlotUnit(run.Target)) },
		func() error { return u.Units.Run("disable", SlotUnit(run.Previous)) },
		func() error { return WriteAtomic(u.activeFile(), []byte(run.Target+"\n"), 0o644) },
		func() error { return CopyAtomic(u.slotBinary(run.Target), u.compatBinary(), 0o755) },
		func() error {
			history, err := loadHistory(u.paths.history)
			if err != nil {
				return err
			}
			return saveHistory(u.paths.history, history.With(run.Request.Build()))
		},
		func() error { return removeIfPresent(u.previousBinary(run.Target)) },
	}
	for _, step := range steps {
		if err := step(); err != nil {
			return err
		}
	}
	return nil
}

// putBack returns to the previous slot, new connection first: it starts (and must pass the health gate) before the
// candidate stops, the units, marker and compatibility copy name it again, and the target slot gets its own previous
// binary back. It answers whether the previous slot passed.
func (u *Upgrader) putBack(run pendingRun) bool {
	_ = u.Units.Run("start", SlotUnit(run.Previous))
	healthy, _ := u.gate().Wait(run.Previous)
	_ = u.Units.Run("enable", SlotUnit(run.Previous))
	_ = u.Units.Run("stop", SlotUnit(run.Target))
	_ = u.Units.Run("disable", SlotUnit(run.Target))
	if slot, err := u.activeSlot(); err != nil || slot != run.Previous {
		_ = WriteAtomic(u.activeFile(), []byte(run.Previous+"\n"), 0o644)
	}
	if previous := FileSHA256(u.slotBinary(run.Previous)); previous != "" && FileSHA256(u.compatBinary()) != previous {
		_ = CopyAtomic(u.slotBinary(run.Previous), u.compatBinary(), 0o755)
	}
	u.restoreTarget(run)
	return healthy
}

// restoreTarget gives the target slot back the binary it had: its kept previous one, or none when it had none (the
// candidate goes; a binary that is not the candidate is never removed).
func (u *Upgrader) restoreTarget(run pendingRun) {
	dir := filepath.Dir(u.slotBinary(run.Target))
	_ = os.Remove(filepath.Join(dir, ".cloudflared.download"))
	if exists(u.previousBinary(run.Target)) {
		_ = os.Rename(u.previousBinary(run.Target), u.slotBinary(run.Target))
	} else if FileSHA256(u.slotBinary(run.Target)) == run.Request.SHA256 {
		_ = os.Remove(u.slotBinary(run.Target))
	}
	_ = syncDir(dir)
}

func (u *Upgrader) gate() Gate {
	return Gate{
		Units:          u.Units,
		Probe:          u.Probe,
		Clock:          u.Clock,
		Timeout:        u.Config.ReadyTimeout,
		Poll:           u.Config.Poll,
		MinConnections: u.Config.MinConnections,
	}
}

// describe is a status for request with what the host has: its active slot and last committed build.
func (u *Upgrader) describe(request Request) Status {
	status := Status{
		Protocol:  Protocol,
		RequestID: request.RequestID,
		Nonce:     request.Nonce,
		Version:   request.Version,
		SHA256:    request.SHA256,
	}
	if slot, err := u.activeSlot(); err == nil {
		status.ActiveSlot = slot
	}
	if history, err := loadHistory(u.paths.history); err == nil {
		if last, ok := history.Last(); ok {
			status.CommittedVersion, status.CommittedSHA256 = last.Version, last.SHA256
		}
	}
	return status
}

func (u *Upgrader) activeSlot() (string, error) {
	raw, err := readSmall(u.activeFile(), 8)
	if err != nil {
		return "", err
	}
	slot := strings.TrimSpace(string(raw))
	if _, ok := SlotPorts[slot]; !ok {
		return "", errors.New("active slot invalid")
	}
	return slot, nil
}

// publish writes the status for the daemon (status/status.json) and logs its codes, never its nonces.
func (u *Upgrader) publish(status Status) Status {
	if err := WriteAtomic(u.paths.status, Encode(status), 0o644); err != nil {
		status.Code = strings.TrimPrefix(status.Code+",STATUS_WRITE_FAILED", ",")
	}
	logLine(status)
	return status
}

func (u *Upgrader) activeFile() string   { return filepath.Join(u.Config.Base, "active-slot") }
func (u *Upgrader) compatBinary() string { return filepath.Join(u.Config.Base, "cloudflared") }
func (u *Upgrader) slotBinary(slot string) string {
	return filepath.Join(u.Config.Base, "slots", slot, "cloudflared")
}
func (u *Upgrader) previousBinary(slot string) string { return u.slotBinary(slot) + ".previous" }

func other(slot string) string {
	if slot == "a" {
		return "b"
	}
	return "a"
}

// unheld is the answer of a run that did not get the host: refused HOST_BUSY (retryable) or failed
// HOST_LOCK_INVALID. It names no request and the run read none of the helper's own state, so a later run answers the
// request.
func unheld(err error) Status {
	if errors.Is(err, errHostBusy) {
		return Status{Protocol: Protocol, State: StateRefused, Code: errHostBusy.Error()}
	}
	return Status{Protocol: Protocol, State: StateFailed, Code: errHostLock.Error()}
}

func final(status Status, state, code string) Status {
	status.State, status.Code, status.Phase, status.RootNonce = state, code, "", ""
	return status
}

func removeIfPresent(path string) error {
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}
