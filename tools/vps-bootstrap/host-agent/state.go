package main

// Root's records: state/agent.json, the order, replay, budgets, the retry streak and the arm's records (contract
// "Order", "Replay", "Budgets", "Retry streak"; fixtures/floor-cases.json, replay-cases.json, budget-cases.json).

// Order details (the detail of BUNDLE_ROLLBACK).
const (
	DetailBelowFloor       = "below_floor"
	DetailEpochBelowPolicy = "epoch_below_policy"
	DetailSequenceConflict = "sequence_conflict"
)

// NewAgentState is the record of a host the agent has not answered on yet.
func NewAgentState() AgentState {
	return AgentState{Budgets: []Budget{}, Protocol: Protocol, Replay: []ReplayEntry{}, Seen: []Point{}}
}

// LoadState reads state/agent.json (root's, at most MaxStateBytes). Missing is NewAgentState; anything that does not
// decode strictly, names another protocol or breaks the limits is HOST_STATE_INVALID.
func LoadState(paths Paths, ids IDs) (AgentState, error) {
	// TODO(WP2)
	return AgentState{}, errNotImplemented
}

// SaveState writes state/agent.json atomically, root 0600.
func SaveState(paths Paths, ids IDs, state AgentState) error {
	// TODO(WP2)
	return errNotImplemented
}

// LoadArmMarker reads state/armed.json (root's); missing or invalid is HOST_STATE_INVALID (an armed host has one).
func LoadArmMarker(paths Paths, ids IDs) (ArmMarker, error) {
	// TODO(WP2)
	return ArmMarker{}, errNotImplemented
}

// LoadInstalled reads state/installed.json (root's); missing is os.ErrNotExist, invalid HOST_STATE_INVALID.
func LoadInstalled(paths Paths, ids IDs) (Installed, error) {
	// TODO(WP2)
	return Installed{}, errNotImplemented
}

// Less orders two (epoch, sequence) pairs.
func Less(aEpoch, aSequence, bEpoch, bSequence int64) bool {
	return aEpoch < bEpoch || (aEpoch == bEpoch && aSequence < bSequence)
}

// EffectiveFloor is the larger of the agent's floor and the arm marker's (which records no bundle or target).
func EffectiveFloor(agent Floor, armed ArmMarker) Floor {
	// TODO(WP2)
	return agent
}

// Admit applies the order to an intent: BUNDLE_ROLLBACK with below_floor, epoch_below_policy or sequence_conflict,
// else nil and the intent is added to Seen (at most SeenLimit, newest last; an equal point is not added twice).
func (s *AgentState) Admit(intent Point, armed ArmMarker, policyEpoch int64) error {
	// TODO(WP2)
	return errNotImplemented
}

// RaiseFloor records a CONVERGED or ALREADY_CONVERGED intent as the floor (never lowering it) and drops budgets
// whose highest (epoch, sequence) is now below it.
func (s *AgentState) RaiseFloor(floor Floor) {
	// TODO(WP2)
}

// CheckBudget is TARGET_EXHAUSTED once either of target's budgets is spent.
func (s *AgentState) CheckBudget(target string) error {
	// TODO(WP2)
	return errNotImplemented
}

// Spend records a counted answer against target at intent's (epoch, sequence); other codes spend nothing. At most
// BudgetTargets budgets are kept, dropping the lowest (epoch, sequence).
func (s *AgentState) Spend(target, code string, intent Point) {
	// TODO(WP2)
}

// ResetBudgets is the arm's reset.
func (s *AgentState) ResetBudgets() {
	s.Budgets = []Budget{}
}

// Lookup is the answer stored for (requestID, audience), if any.
func (s *AgentState) Lookup(requestID, audience string) (Status, bool) {
	// TODO(WP2)
	return Status{}, false
}

// Store keeps answer for (requestID, audience) when its class is stored (Stored), replacing an earlier one for the
// same key, at most ReplayLimit, newest last.
func (s *AgentState) Store(requestID, audience string, answer Status) {
	// TODO(WP2)
}

// NextStreak counts code answering audience: one more than before when both are the same as last time and the code is
// retryable, else 1 for a retryable code and 0 for any other.
func (s *AgentState) NextStreak(audience, code string) int {
	// TODO(WP2)
	return 0
}
