package main

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

type healthCases struct {
	Protocol    string `json:"protocol"`
	Connections []struct {
		Name    string `json:"name"`
		Metrics string `json:"metrics"`
		Count   int    `json:"count"`
	} `json:"connections"`
	Gate []struct {
		Name          string `json:"name"`
		UnitActive    bool   `json:"unit_active"`
		ReadyStatus   int    `json:"ready_status"`
		MetricsStatus int    `json:"metrics_status"`
		Metrics       string `json:"metrics"`
		Expect        string `json:"expect"`
	} `json:"gate"`
}

// stubUnits and stubProbe answer one fixed look.
type stubUnits struct{ active bool }

func (s stubUnits) Run(verb, unit string) error { return nil }
func (s stubUnits) Active(unit string) bool     { return s.active }

type stubProbe struct {
	ready, metrics int
	body           string
}

func (s stubProbe) Get(url string) (int, string) {
	if strings.HasSuffix(url, "/ready") {
		return s.ready, ""
	}
	return s.metrics, s.body
}

func TestHealthGateReplaysTheContractCases(t *testing.T) {
	var cases healthCases
	if err := json.Unmarshal(fixture(t, "health-cases.json"), &cases); err != nil {
		t.Fatal(err)
	}
	if cases.Protocol != Protocol || len(cases.Connections) == 0 || len(cases.Gate) == 0 {
		t.Fatalf("cases %+v", cases)
	}
	for _, item := range cases.Connections {
		if got := ParseHAConnections(item.Metrics); got != item.Count {
			t.Errorf("%s: %d connections, want %d", item.Name, got, item.Count)
		}
	}
	for _, item := range cases.Gate {
		gate := Gate{
			Units:          stubUnits{active: item.UnitActive},
			Probe:          stubProbe{ready: item.ReadyStatus, metrics: item.MetricsStatus, body: item.Metrics},
			Clock:          &testClock{},
			MinConnections: defaultMinConnections,
		}
		ok, reason := gate.Wait("a")
		if reason != item.Expect || ok != (item.Expect == ReasonOK) {
			t.Errorf("%s: %v %s, want %s", item.Name, ok, reason, item.Expect)
		}
	}
}

func TestHealthGateWaitsItsTimeAndNoLongerForAStoppedUnit(t *testing.T) {
	clock := &testClock{}
	gate := Gate{
		Units:          stubUnits{active: true},
		Probe:          stubProbe{ready: 503},
		Clock:          clock,
		Timeout:        5 * time.Second,
		Poll:           time.Second,
		MinConnections: 2,
	}
	if ok, reason := gate.Wait("b"); ok || reason != ReasonReadyNot200 || clock.slept != 5*time.Second {
		t.Fatalf("%v %s after %v", ok, reason, clock.slept)
	}
	clock.slept = 0
	gate.Units = stubUnits{active: false}
	if ok, reason := gate.Wait("b"); ok || reason != ReasonUnitNotActive || clock.slept != 0 {
		t.Fatalf("%v %s after %v", ok, reason, clock.slept)
	}
}
