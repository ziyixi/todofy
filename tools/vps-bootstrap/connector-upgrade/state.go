package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
)

// The helper's own state, root's only (state/run.json): health-gate rollbacks by build, the final status of recent
// requests (a request repeated answers the same) and the run in progress, so an interrupted run is undone first.
const (
	maxRecent       = 16
	maxAttemptBuild = 16
	maxStateBytes   = 64 << 10
)

// The phases of a pending run, in order.
const (
	PhaseStaging    = "staging"
	PhaseGating     = "gating"
	PhaseConfirming = "confirming"
	PhaseCommitting = "committing"
)

type attemptCount struct {
	Count   int    `json:"count"`
	SHA256  string `json:"sha256"`
	Version string `json:"version"`
}

type pendingRun struct {
	Phase    string  `json:"phase"`
	Previous string  `json:"previous"`
	Request  Request `json:"request"`
	Target   string  `json:"target"`
}

type runState struct {
	Attempts []attemptCount `json:"attempts"`
	Pending  *pendingRun    `json:"pending"`
	Recent   []Status       `json:"recent"`
}

func loadState(path string) (runState, error) {
	raw, err := readSmall(path, maxStateBytes)
	if errors.Is(err, os.ErrNotExist) {
		return runState{}, nil
	}
	if err != nil {
		return runState{}, err
	}
	var state runState
	if err := decodeOne(raw, &state, true); err != nil {
		return runState{}, err
	}
	if state.Pending != nil && (!state.Pending.Request.valid() || !otherSlots(state.Pending.Previous, state.Pending.Target)) {
		return runState{}, errors.New("pending run invalid")
	}
	return state, nil
}

func otherSlots(previous, target string) bool {
	_, a := SlotPorts[previous]
	_, b := SlotPorts[target]
	return a && b && previous != target
}

func saveState(path string, state runState) error {
	raw, err := json.Marshal(state)
	if err != nil {
		return err
	}
	return WriteAtomic(path, append(raw, '\n'), 0o600)
}

func (s *runState) attempts(build Build) int {
	for _, entry := range s.Attempts {
		if entry.Version == build.Version && entry.SHA256 == build.SHA256 {
			return entry.Count
		}
	}
	return 0
}

// countRollback counts one health-gate rollback of build; only those spend its attempts.
func (s *runState) countRollback(build Build) int {
	for index, entry := range s.Attempts {
		if entry.Version == build.Version && entry.SHA256 == build.SHA256 {
			s.Attempts[index].Count++
			return s.Attempts[index].Count
		}
	}
	s.Attempts = append(s.Attempts, attemptCount{Count: 1, SHA256: build.SHA256, Version: build.Version})
	if len(s.Attempts) > maxAttemptBuild {
		s.Attempts = s.Attempts[len(s.Attempts)-maxAttemptBuild:]
	}
	return 1
}

func (s *runState) recent(requestID string) (Status, bool) {
	for _, status := range s.Recent {
		if status.RequestID == requestID {
			return status, true
		}
	}
	return Status{}, false
}

// remember keeps a request's final status for its repeats.
func (s *runState) remember(status Status) {
	if status.RequestID == "" || status.State == StatePending {
		return
	}
	kept := s.Recent[:0:0]
	for _, entry := range s.Recent {
		if entry.RequestID != status.RequestID {
			kept = append(kept, entry)
		}
	}
	s.Recent = append(kept, status)
	if len(s.Recent) > maxRecent {
		s.Recent = s.Recent[len(s.Recent)-maxRecent:]
	}
}

func loadHistory(path string) (History, error) {
	raw, err := readSmall(path, maxStateBytes)
	if errors.Is(err, os.ErrNotExist) {
		return History{Committed: []Build{}, Protocol: Protocol}, nil
	}
	if err != nil {
		return History{}, errHistory
	}
	return ParseHistory(raw)
}

func saveHistory(path string, history History) error {
	return WriteAtomic(path, Encode(history), 0o600)
}

// statePaths are the helper's files under the control directory.
type statePaths struct {
	requestDir string
	status     string
	run        string
	history    string
}

func pathsUnder(control string) statePaths {
	return statePaths{
		requestDir: filepath.Join(control, "request"),
		status:     filepath.Join(control, "status", "status.json"),
		run:        filepath.Join(control, "state", "run.json"),
		history:    filepath.Join(control, "state", "committed.json"),
	}
}
