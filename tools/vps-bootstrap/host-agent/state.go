package main

import (
	"errors"
	"os"
)

// Root's records: state/agent.json, the order, replay, budgets, the retry streak and the arm's records (contract
// "Order", "Replay", "Budgets", "Retry streak"; fixtures/floor-cases.json, replay-cases.json, budget-cases.json).

// Order details (the detail of BUNDLE_ROLLBACK).
const (
	DetailBelowFloor       = "below_floor"
	DetailEpochBelowPolicy = "epoch_below_policy"
	DetailSequenceConflict = "sequence_conflict"
)

// The details of root's records and budgets.
const (
	stateDetailAgent        = "agent_state"
	stateDetailArmed        = "armed"
	stateDetailInstalled    = "installed"
	budgetDetailHealth      = "health"
	budgetDetailUnconfirmed = "unconfirmed"
)

// NewAgentState is the record of a host the agent has not answered on yet.
func NewAgentState() AgentState {
	return AgentState{Budgets: []Budget{}, Protocol: Protocol, Replay: []ReplayEntry{}, Seen: []Point{}}
}

// LoadState reads state/agent.json (root's, at most MaxStateBytes). Missing is NewAgentState; anything that does not
// decode strictly, names another protocol or breaks the limits is HOST_STATE_INVALID.
func LoadState(paths Paths, ids IDs) (AgentState, error) {
	raw, err := readRootFile(paths.AgentState, ids, MaxStateBytes)
	if errors.Is(err, os.ErrNotExist) {
		return NewAgentState(), nil
	}
	invalid := refuse(CodeHostStateInvalid, stateDetailAgent)
	if err != nil {
		return AgentState{}, invalid
	}
	var state AgentState
	if decodeOne(raw, &state, true) != nil || !state.withinLimits() {
		return AgentState{}, invalid
	}
	state.normalizeLists()
	return state, nil
}

// withinLimits is the record's own limits: its protocol, its list sizes and a lockout of the lockout class.
func (s AgentState) withinLimits() bool {
	return s.Protocol == Protocol && len(s.Budgets) <= BudgetTargets && len(s.Replay) <= ReplayLimit &&
		len(s.Seen) <= SeenLimit && (s.Lockout == "" || ClassOf(s.Lockout) == ClassLockout) && s.Streak.Count >= 0
}

// normalizeLists gives empty lists, never null, so the record always encodes the same way.
func (s *AgentState) normalizeLists() {
	if s.Budgets == nil {
		s.Budgets = []Budget{}
	}
	if s.Replay == nil {
		s.Replay = []ReplayEntry{}
	}
	if s.Seen == nil {
		s.Seen = []Point{}
	}
}

// SaveState writes state/agent.json atomically, root 0600.
func SaveState(paths Paths, ids IDs, state AgentState) error {
	state.normalizeLists()
	state.Protocol = Protocol
	return WriteAtomic(paths.AgentState, Encode(state), 0o600, ids.Root, -1)
}

// LoadArmMarker reads state/armed.json (root's); missing or invalid is HOST_STATE_INVALID (an armed host has one).
func LoadArmMarker(paths Paths, ids IDs) (ArmMarker, error) {
	invalid := refuse(CodeHostStateInvalid, stateDetailArmed)
	raw, err := readRootFile(paths.Armed, ids, MaxSmallFile)
	if err != nil {
		return ArmMarker{}, invalid
	}
	var marker ArmMarker
	if decodeOne(raw, &marker, true) != nil || marker.Protocol != Protocol || marker.FloorEpoch < 0 ||
		marker.FloorSequence < 0 || marker.Epoch < 0 || marker.Sequence < 0 {
		return ArmMarker{}, invalid
	}
	return marker, nil
}

// LoadInstalled reads state/installed.json (root's); missing is os.ErrNotExist, invalid HOST_STATE_INVALID.
func LoadInstalled(paths Paths, ids IDs) (Installed, error) {
	raw, err := readRootFile(paths.Installed, ids, MaxSmallFile)
	if errors.Is(err, os.ErrNotExist) {
		return Installed{}, os.ErrNotExist
	}
	invalid := refuse(CodeHostStateInvalid, stateDetailInstalled)
	if err != nil {
		return Installed{}, invalid
	}
	var installed Installed
	if decodeOne(raw, &installed, true) != nil || installed.Protocol != Protocol || installed.Epoch < 0 ||
		installed.Sequence < 0 {
		return Installed{}, invalid
	}
	return installed, nil
}

// Less orders two (epoch, sequence) pairs.
func Less(aEpoch, aSequence, bEpoch, bSequence int64) bool {
	return aEpoch < bEpoch || (aEpoch == bEpoch && aSequence < bSequence)
}

// armedFloor is the arm marker's floor as a Floor. It records no bundle or target, and names a commit only when the
// floor is the image's own (epoch, sequence); an empty field matches anything.
func armedFloor(armed ArmMarker) Floor {
	floor := Floor{Epoch: armed.FloorEpoch, Sequence: armed.FloorSequence}
	if armed.Epoch == armed.FloorEpoch && armed.Sequence == armed.FloorSequence {
		floor.SourceSHA = armed.SourceSHA
	}
	return floor
}

// EffectiveFloor is the larger of the agent's floor and the arm marker's (which records no bundle or target); at the
// same (epoch, sequence) the agent's, which records more.
func EffectiveFloor(agent Floor, armed ArmMarker) Floor {
	marker := armedFloor(armed)
	if Less(agent.Epoch, agent.Sequence, marker.Epoch, marker.Sequence) {
		return marker
	}
	return agent
}

// samePoint is one (epoch, sequence) naming the same commit and bundle; an empty field on either side matches.
func samePoint(sourceSHA, bundleSHA256 string, other Point) bool {
	return (sourceSHA == "" || other.SourceSHA == "" || sourceSHA == other.SourceSHA) &&
		(bundleSHA256 == "" || other.BundleSHA256 == "" || bundleSHA256 == other.BundleSHA256)
}

// Admit applies the order to an intent: BUNDLE_ROLLBACK with below_floor, epoch_below_policy or sequence_conflict,
// else nil and the intent is added to Seen (at most SeenLimit, newest last; an equal point is not added twice).
func (s *AgentState) Admit(intent Point, armed ArmMarker, policyEpoch int64) error {
	floor := EffectiveFloor(s.Floor, armed)
	if Less(intent.Epoch, intent.Sequence, floor.Epoch, floor.Sequence) {
		return refuse(CodeBundleRollback, DetailBelowFloor)
	}
	if intent.Epoch < policyEpoch {
		return refuse(CodeBundleRollback, DetailEpochBelowPolicy)
	}
	if intent.Epoch == floor.Epoch && intent.Sequence == floor.Sequence &&
		!samePoint(floor.SourceSHA, floor.BundleSHA256, intent) {
		return refuse(CodeBundleRollback, DetailSequenceConflict)
	}
	for _, seen := range s.Seen {
		if seen.Epoch == intent.Epoch && seen.Sequence == intent.Sequence &&
			!samePoint(seen.SourceSHA, seen.BundleSHA256, intent) {
			return refuse(CodeBundleRollback, DetailSequenceConflict)
		}
	}
	for _, seen := range s.Seen {
		if seen == intent {
			return nil
		}
	}
	s.Seen = append(s.Seen, intent)
	if extra := len(s.Seen) - SeenLimit; extra > 0 {
		s.Seen = append([]Point{}, s.Seen[extra:]...)
	}
	return nil
}

// RaiseFloor records a CONVERGED or ALREADY_CONVERGED intent as the floor (never lowering it) and drops budgets
// whose highest (epoch, sequence) is now below it.
func (s *AgentState) RaiseFloor(floor Floor) {
	if !Less(floor.Epoch, floor.Sequence, s.Floor.Epoch, s.Floor.Sequence) {
		s.Floor = floor
	}
	kept := []Budget{}
	for _, budget := range s.Budgets {
		if !Less(budget.Epoch, budget.Sequence, s.Floor.Epoch, s.Floor.Sequence) {
			kept = append(kept, budget)
		}
	}
	s.Budgets = kept
}

// CheckBudget is TARGET_EXHAUSTED once either of target's budgets is spent.
func (s *AgentState) CheckBudget(target string) error {
	for _, budget := range s.Budgets {
		if budget.Target != target {
			continue
		}
		if budget.Health >= HealthBudget {
			return refuse(CodeTargetExhausted, budgetDetailHealth)
		}
		if budget.Unconfirmed >= UnconfirmedLimit {
			return refuse(CodeTargetExhausted, budgetDetailUnconfirmed)
		}
	}
	return nil
}

// Spend records a counted answer against target at intent's (epoch, sequence); other codes spend nothing. At most
// BudgetTargets budgets are kept, dropping the lowest (epoch, sequence).
func (s *AgentState) Spend(target, code string, intent Point) {
	health, unconfirmed := 0, 0
	switch code {
	case CodeRolledBackHealth, CodeRolledBackInterrupted:
		health = 1
	case CodeRolledBackUnconfirmed:
		unconfirmed = 1
	default:
		return
	}
	for index := range s.Budgets {
		budget := &s.Budgets[index]
		if budget.Target != target {
			continue
		}
		budget.Health += health
		budget.Unconfirmed += unconfirmed
		if Less(budget.Epoch, budget.Sequence, intent.Epoch, intent.Sequence) {
			budget.Epoch, budget.Sequence = intent.Epoch, intent.Sequence
		}
		return
	}
	s.Budgets = append(s.Budgets, Budget{
		Epoch: intent.Epoch, Health: health, Sequence: intent.Sequence, Target: target, Unconfirmed: unconfirmed,
	})
	for len(s.Budgets) > BudgetTargets {
		s.dropLowestBudget()
	}
}

// dropLowestBudget removes the budget with the lowest (epoch, sequence), the earliest of equals.
func (s *AgentState) dropLowestBudget() {
	lowest := 0
	for index, budget := range s.Budgets {
		if Less(budget.Epoch, budget.Sequence, s.Budgets[lowest].Epoch, s.Budgets[lowest].Sequence) {
			lowest = index
		}
	}
	s.Budgets = append(append([]Budget{}, s.Budgets[:lowest]...), s.Budgets[lowest+1:]...)
}

// ResetBudgets is the arm's reset.
func (s *AgentState) ResetBudgets() {
	s.Budgets = []Budget{}
}

// Lookup is the answer stored for (requestID, audience), if any.
func (s *AgentState) Lookup(requestID, audience string) (Status, bool) {
	for _, entry := range s.Replay {
		if entry.RequestID == requestID && entry.Audience == audience {
			return entry.Answer, true
		}
	}
	return Status{}, false
}

// Store keeps answer for (requestID, audience) when its class is stored (Stored), replacing an earlier one for the
// same key, at most ReplayLimit, newest last.
func (s *AgentState) Store(requestID, audience string, answer Status) {
	if !Stored(answer.Code) {
		return
	}
	kept := []ReplayEntry{}
	for _, entry := range s.Replay {
		if entry.RequestID != requestID || entry.Audience != audience {
			kept = append(kept, entry)
		}
	}
	kept = append(kept, ReplayEntry{Answer: answer, Audience: audience, RequestID: requestID})
	if extra := len(kept) - ReplayLimit; extra > 0 {
		kept = kept[extra:]
	}
	s.Replay = kept
}

// NextStreak counts code answering audience: one more than before when both are the same as last time and the code is
// retryable, else 1 for a retryable code and 0 for any other. It records the new streak in the state.
func (s *AgentState) NextStreak(audience, code string) int {
	if ClassOf(code) != ClassRetryable {
		s.Streak = Streak{}
		return 0
	}
	if s.Streak.Audience == audience && s.Streak.Code == code && s.Streak.Count > 0 {
		s.Streak.Count++
	} else {
		s.Streak = Streak{Audience: audience, Code: code, Count: 1}
	}
	return s.Streak.Count
}
