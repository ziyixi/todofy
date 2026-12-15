package main

import (
	"bytes"
	"errors"
	"os"
	"strings"
	"testing"
)

// floorArmMarker is an arm marker whose floor is the fixture's armed_floor: the marker's own (epoch, sequence) is
// the floor, so its commit is the floor's.
func floorArmMarker(floor Floor) ArmMarker {
	return ArmMarker{
		Epoch: floor.Epoch, FloorEpoch: floor.Epoch, FloorSequence: floor.Sequence, Protocol: Protocol,
		Sequence: floor.Sequence, SourceSHA: floor.SourceSHA,
	}
}

// floorFixture is fixtures/floor-cases.json.
type floorFixture struct {
	SeenLimit int `json:"seen_limit"`
	Cases     []struct {
		Name        string  `json:"name"`
		PolicyEpoch int64   `json:"policy_epoch"`
		ArmedFloor  Floor   `json:"armed_floor"`
		Floor       Floor   `json:"floor"`
		Seen        []Point `json:"seen"`
		Intent      Point   `json:"intent"`
		Want        want    `json:"want"`
	} `json:"cases"`
	Updates []struct {
		Name   string `json:"name"`
		Floor  Floor  `json:"floor"`
		Intent Point  `json:"intent"`
		Target string `json:"target"`
		Code   string `json:"code"`
		Want   Floor  `json:"want"`
	} `json:"updates"`
}

func TestFloorCases(t *testing.T) {
	var fixture floorFixture
	fixtureJSON(t, "floor-cases.json", &fixture)
	if fixture.SeenLimit != SeenLimit || len(fixture.Cases) == 0 || len(fixture.Updates) == 0 {
		t.Fatalf("fixture %d %d %d", fixture.SeenLimit, len(fixture.Cases), len(fixture.Updates))
	}
	for _, c := range fixture.Cases {
		t.Run(c.Name, func(t *testing.T) {
			state := NewAgentState()
			state.Floor = c.Floor
			state.Seen = append(state.Seen, c.Seen...)
			err := state.Admit(c.Intent, floorArmMarker(c.ArmedFloor), c.PolicyEpoch)
			if got := errorCode(err); got != c.Want {
				t.Fatalf("got %+v, want %+v", got, c.Want)
			}
			admitted := len(state.Seen) > 0 && state.Seen[len(state.Seen)-1] == c.Intent
			if (err == nil) != admitted {
				t.Fatalf("seen %v after %v", state.Seen, err)
			}
		})
	}
	for _, u := range fixture.Updates {
		t.Run("update/"+u.Name, func(t *testing.T) {
			state := NewAgentState()
			state.Floor = u.Floor
			recordAnswer(&state, u.Code, u.Target, u.Intent)
			if state.Floor != u.Want {
				t.Fatalf("floor %+v, want %+v", state.Floor, u.Want)
			}
		})
	}
}

// recordAnswer is what the run does with a final answer's order and budgets: a success raises the floor, a counted
// answer spends its target's budget.
func recordAnswer(state *AgentState, code, target string, point Point) {
	switch ClassOf(code) {
	case ClassSuccess:
		state.RaiseFloor(Floor{
			BundleSHA256: point.BundleSHA256, Epoch: point.Epoch, Sequence: point.Sequence, SourceSHA: point.SourceSHA,
			Target: target,
		})
	case ClassCounted:
		state.Spend(target, code, point)
	}
}

// The floor never goes down, and the arm marker's floor only counts while it is the larger.
func TestRaiseFloorNeverLowers(t *testing.T) {
	state := NewAgentState()
	state.RaiseFloor(Floor{Epoch: 2, Sequence: 10, Target: "b"})
	state.RaiseFloor(Floor{Epoch: 1, Sequence: 9000, Target: "a"})
	if state.Floor.Epoch != 2 || state.Floor.Target != "b" {
		t.Fatalf("floor %+v", state.Floor)
	}
	marker := floorArmMarker(Floor{Epoch: 1, Sequence: 5, SourceSHA: strings.Repeat("a", 40)})
	if got := EffectiveFloor(state.Floor, marker); got != state.Floor {
		t.Fatalf("lower marker won: %+v", got)
	}
	marker.FloorEpoch = 3 // the image is past its floor: the floor names no commit
	if got := EffectiveFloor(state.Floor, marker); got != (Floor{Epoch: 3, Sequence: 5}) {
		t.Fatalf("marker floor %+v", got)
	}
}

// Seen keeps the last SeenLimit admitted intents and adds an intent admitted again once.
func TestAdmitKeepsTheLastSeen(t *testing.T) {
	state := NewAgentState()
	for sequence := int64(1); sequence <= SeenLimit+5; sequence++ {
		if err := state.Admit(Point{Epoch: 1, Sequence: sequence}, ArmMarker{}, 1); err != nil {
			t.Fatal(err)
		}
	}
	if err := state.Admit(Point{Epoch: 1, Sequence: SeenLimit + 5}, ArmMarker{}, 1); err != nil {
		t.Fatal(err)
	}
	if len(state.Seen) != SeenLimit || state.Seen[0].Sequence != 6 || state.Seen[SeenLimit-1].Sequence != SeenLimit+5 {
		t.Fatalf("seen %d from %d", len(state.Seen), state.Seen[0].Sequence)
	}
}

// replayFixture is fixtures/replay-cases.json.
type replayFixture struct {
	Limit int `json:"limit"`
	Cases []struct {
		Name  string `json:"name"`
		Steps []struct {
			Op        string  `json:"op"`
			RequestID string  `json:"request_id"`
			Audience  string  `json:"audience"`
			Code      string  `json:"code"`
			Want      *string `json:"want"`
		} `json:"steps"`
	} `json:"cases"`
}

func TestReplayCases(t *testing.T) {
	var fixture replayFixture
	fixtureJSON(t, "replay-cases.json", &fixture)
	if fixture.Limit != ReplayLimit {
		t.Fatalf("limit %d", fixture.Limit)
	}
	for _, c := range fixture.Cases {
		t.Run(c.Name, func(t *testing.T) {
			state := NewAgentState()
			for index, step := range c.Steps {
				switch step.Op {
				case "store":
					answer := Answer{Code: step.Code, RequestID: step.RequestID, Audience: step.Audience}
					state.Store(step.RequestID, step.Audience, StatusFor(answer, 0))
				case "lookup":
					stored, ok := state.Lookup(step.RequestID, step.Audience)
					if ok != (step.Want != nil) || (ok && stored.Code != *step.Want) {
						t.Fatalf("step %d: %v %q", index, ok, stored.Code)
					}
				default:
					t.Fatalf("unknown op %q", step.Op)
				}
				if len(state.Replay) > ReplayLimit {
					t.Fatalf("step %d: %d stored", index, len(state.Replay))
				}
			}
		})
	}
}

// budgetFixture is fixtures/budget-cases.json.
type budgetFixture struct {
	Limits struct {
		Health      int `json:"health"`
		Unconfirmed int `json:"unconfirmed"`
		Targets     int `json:"targets"`
	} `json:"limits"`
	Cases []struct {
		Name  string `json:"name"`
		Steps []struct {
			Op       string `json:"op"`
			Target   string `json:"target"`
			Epoch    int64  `json:"epoch"`
			Sequence int64  `json:"sequence"`
			Code     string `json:"code"`
			Want     string `json:"want"`
		} `json:"steps"`
	} `json:"cases"`
}

func TestBudgetCases(t *testing.T) {
	var fixture budgetFixture
	fixtureJSON(t, "budget-cases.json", &fixture)
	if fixture.Limits.Health != HealthBudget || fixture.Limits.Unconfirmed != UnconfirmedLimit ||
		fixture.Limits.Targets != BudgetTargets {
		t.Fatalf("limits %+v", fixture.Limits)
	}
	for _, c := range fixture.Cases {
		t.Run(c.Name, func(t *testing.T) {
			state := NewAgentState()
			for index, step := range c.Steps {
				switch step.Op {
				case "record":
					recordAnswer(&state, step.Code, step.Target, Point{Epoch: step.Epoch, Sequence: step.Sequence})
				case "admit":
					if got := errorCode(state.CheckBudget(step.Target)); got.Code != step.Want {
						t.Fatalf("step %d: %+v, want %q", index, got, step.Want)
					}
				case "arm_reset":
					state.ResetBudgets()
				case "raise_floor":
					state.RaiseFloor(Floor{Epoch: step.Epoch, Sequence: step.Sequence})
				default:
					t.Fatalf("unknown op %q", step.Op)
				}
			}
		})
	}
}

// A seventeenth target drops the budget with the lowest (epoch, sequence); a budget notes its highest point; the
// details name the spent budget.
func TestBudgetTargetsAndDetails(t *testing.T) {
	state := NewAgentState()
	for index := range BudgetTargets + 1 {
		sequence := int64(100 - index)
		if index == BudgetTargets {
			sequence = 200
		}
		target := strings.Repeat(string(rune('a'+index)), 64)
		state.Spend(target, CodeRolledBackHealth, Point{Epoch: 1, Sequence: sequence})
	}
	if len(state.Budgets) != BudgetTargets {
		t.Fatalf("%d budgets", len(state.Budgets))
	}
	for _, budget := range state.Budgets {
		if budget.Sequence == 100-BudgetTargets+1 {
			t.Fatal("kept the lowest budget")
		}
	}
	target := strings.Repeat("z", 64)
	state.Spend(target, CodeRolledBackHealth, Point{Epoch: 2, Sequence: 1})
	state.Spend(target, CodeRolledBackInterrupted, Point{Epoch: 1, Sequence: 1})
	if got := errorCode(state.CheckBudget(target)); got != (want{CodeTargetExhausted, "health"}) {
		t.Fatalf("health: %+v", got)
	}
	for _, budget := range state.Budgets {
		if budget.Target == target && (budget.Epoch != 2 || budget.Sequence != 1) {
			t.Fatalf("highest point %+v", budget)
		}
	}
	other := strings.Repeat("y", 64)
	for range UnconfirmedLimit {
		state.Spend(other, CodeRolledBackUnconfirmed, Point{Epoch: 3, Sequence: 1})
	}
	if got := errorCode(state.CheckBudget(other)); got != (want{CodeTargetExhausted, "unconfirmed"}) {
		t.Fatalf("unconfirmed: %+v", got)
	}
}

func TestRetryStreak(t *testing.T) {
	state := NewAgentState()
	steps := []struct {
		audience, code string
		want           int
	}{
		{"a", CodeHostBusy, 1},
		{"a", CodeHostBusy, 2},
		{"a", CodeHostBusy, 3},
		{"b", CodeHostBusy, 1},
		{"b", CodeTransportUnconfirmed, 1},
		{"b", CodeTransportUnconfirmed, 2},
		{"b", CodeConverged, 0},
		{"b", CodeTransportUnconfirmed, 1},
		{"b", CodeIntentInvalid, 0},
		{"b", CodeIntentInvalid, 0},
		{"b", CodeTransportUnconfirmed, 1},
	}
	for index, step := range steps {
		if got := state.NextStreak(step.audience, step.code); got != step.want || state.Streak.Count != step.want {
			t.Fatalf("step %d: %d (%+v), want %d", index, got, state.Streak, step.want)
		}
	}
}

// stateTestPaths is a temporary host with state/ in place.
func stateTestPaths(t *testing.T) Paths {
	t.Helper()
	paths := PathsUnder(t.TempDir())
	if err := os.MkdirAll(paths.StateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	return paths
}

func TestStateRoundTrip(t *testing.T) {
	paths := stateTestPaths(t)
	state, err := LoadState(paths, testIDs())
	if err != nil || !bytes.Equal(Encode(state), Encode(NewAgentState())) {
		t.Fatalf("missing: %s %v", Encode(state), err)
	}
	target := strings.Repeat("c", 64)
	state.Floor = Floor{Epoch: 1, Sequence: 4242, Target: target}
	state.Spend(target, CodeRolledBackHealth, Point{Epoch: 1, Sequence: 4242})
	state.Store("6f1c2a4e-8b3d-4c5e-9f70-1a2b3c4d5e6f", "aud", StatusFor(Answer{Code: CodeConverged}, 0))
	state.Lockout = CodeStageMissing
	state.Pending = &PendingRun{RequestID: "r", Stage: "s"}
	if err := SaveState(paths, testIDs(), state); err != nil {
		t.Fatal(err)
	}
	raw, _ := os.ReadFile(paths.AgentState)
	if !bytes.Equal(raw, Encode(state)) {
		t.Fatalf("saved %s", raw)
	}
	if info, err := os.Stat(paths.AgentState); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("mode %v %v", info, err)
	}
	loaded, err := LoadState(paths, testIDs())
	if err != nil || !bytes.Equal(Encode(loaded), raw) {
		t.Fatalf("round trip: %s %v", Encode(loaded), err)
	}
	if err := SaveState(paths, testIDs(), AgentState{}); err != nil {
		t.Fatal(err)
	}
	if raw, _ := os.ReadFile(paths.AgentState); !bytes.Equal(raw, Encode(NewAgentState())) {
		t.Fatalf("zero state saved as %s", raw)
	}
}

func TestStateRefused(t *testing.T) {
	base := string(Encode(NewAgentState()))
	seen := strings.Repeat(`{"bundle_sha256":"","epoch":1,"sequence":1,"source_sha":""},`, SeenLimit+1)
	cases := map[string]string{
		"unknown_key":      strings.Replace(base, `{"budgets"`, `{"extra":1,"budgets"`, 1),
		"other_protocol":   strings.Replace(base, Protocol, "host-converge-v2", 1),
		"no_protocol":      strings.Replace(base, `"protocol":"host-converge-v1",`, "", 1),
		"oversize":         base + strings.Repeat(" ", MaxStateBytes),
		"not_json":         "{",
		"trailing":         base + "{}",
		"lockout_not_lock": strings.Replace(base, `"lockout":""`, `"lockout":"HOST_BUSY"`, 1),
		"too_many_seen":    strings.Replace(base, `"seen":[]`, `"seen":[`+strings.TrimSuffix(seen, ",")+`]`, 1),
	}
	for name, raw := range cases {
		t.Run(name, func(t *testing.T) {
			paths := stateTestPaths(t)
			writeTestFile(t, paths.AgentState, []byte(raw), 0o600)
			if _, err := LoadState(paths, testIDs()); errorCode(err).Code != CodeHostStateInvalid {
				t.Fatalf("got %v", err)
			}
		})
	}
	paths := stateTestPaths(t)
	writeTestFile(t, paths.AgentState, []byte(base), 0o600)
	other := testIDs()
	other.Root++
	if _, err := LoadState(paths, other); errorCode(err).Code != CodeHostStateInvalid {
		t.Fatalf("not root's: %v", err)
	}
}

func TestLoadArmMarkerAndInstalled(t *testing.T) {
	paths := stateTestPaths(t)
	if _, err := LoadArmMarker(paths, testIDs()); errorCode(err).Code != CodeHostStateInvalid {
		t.Fatalf("missing marker: %v", err)
	}
	if _, err := LoadInstalled(paths, testIDs()); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("missing installed: %v", err)
	}
	writeTestFile(t, paths.Armed, fixtureBytes(t, "armed.json"), 0o600)
	writeTestFile(t, paths.Installed, fixtureBytes(t, "installed.json"), 0o600)
	marker, err := LoadArmMarker(paths, testIDs())
	if err != nil || marker.FloorSequence != 4242 || !bytes.Equal(Encode(marker), fixtureBytes(t, "armed.json")) {
		t.Fatalf("marker %+v %v", marker, err)
	}
	installed, err := LoadInstalled(paths, testIDs())
	if err != nil || !bytes.Equal(Encode(installed), fixtureBytes(t, "installed.json")) {
		t.Fatalf("installed %+v %v", installed, err)
	}
	otherProtocol := func(name string) []byte {
		return bytes.Replace(fixtureBytes(t, name), []byte(Protocol), []byte("other"), 1)
	}
	writeTestFile(t, paths.Armed, otherProtocol("armed.json"), 0o600)
	writeTestFile(t, paths.Installed, otherProtocol("installed.json"), 0o600)
	if _, err := LoadArmMarker(paths, testIDs()); errorCode(err).Code != CodeHostStateInvalid {
		t.Errorf("marker of another protocol: %v", err)
	}
	if _, err := LoadInstalled(paths, testIDs()); errorCode(err).Code != CodeHostStateInvalid {
		t.Errorf("installed of another protocol: %v", err)
	}
}
