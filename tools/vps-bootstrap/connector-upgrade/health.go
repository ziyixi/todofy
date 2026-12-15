package main

import (
	"fmt"
	"regexp"
	"strconv"
	"time"
)

// The health gate's reasons, as converge.py's gate (connector_health.py) gives them too.
const (
	ReasonOK              = "OK"
	ReasonUnitNotActive   = "UNIT_NOT_ACTIVE"
	ReasonReadyNot200     = "READY_NOT_200"
	ReasonFewConnections  = "INSUFFICIENT_CONNECTIONS"
	defaultMinConnections = 2
)

// SlotPorts are the slots' metrics ports (each slot's slot.env).
var SlotPorts = map[string]int{"a": 2001, "b": 2002}

var haConnections = regexp.MustCompile(
	`(?m)^cloudflared_tunnel_ha_connections(?:\{[^}]*\})?\s+([0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)\s*$`,
)

// ParseHAConnections is the registered HA tunnel connections a cloudflared /metrics body reports, every series added.
func ParseHAConnections(metrics string) int {
	total := 0.0
	for _, match := range haConnections.FindAllStringSubmatch(metrics, -1) {
		if value, err := strconv.ParseFloat(match[1], 64); err == nil {
			total += value
		}
	}
	return int(total)
}

// Units is systemd as the helper uses it.
type Units interface {
	// Run runs one `systemctl` verb (start, restart, stop, enable, disable) on a unit.
	Run(verb, unit string) error
	// Active reports a unit `active`, `activating` or `reloading`.
	Active(unit string) bool
}

// Prober answers a loopback HTTP GET: its status (0 when nothing answered) and up to 256 KiB of body.
type Prober interface {
	Get(url string) (int, string)
}

// Clock is the helper's time.
type Clock interface {
	Now() time.Time
	Sleep(time.Duration)
}

// Gate is the health gate: the slot's unit runs, /ready answers 200 and /metrics reports at least MinConnections
// registered HA connections. The converge's gate (connector_health.py) is the same; both replay the contract's
// health-cases.json.
type Gate struct {
	Units          Units
	Probe          Prober
	Clock          Clock
	Timeout        time.Duration
	Poll           time.Duration
	MinConnections int
}

// SlotUnit is a slot's systemd unit.
func SlotUnit(slot string) string { return "cloudflared-platform@" + slot + ".service" }

// Check is one look at the slot: OK or why not.
func (g Gate) Check(slot string) string {
	if !g.Units.Active(SlotUnit(slot)) {
		return ReasonUnitNotActive
	}
	base := fmt.Sprintf("http://127.0.0.1:%d", SlotPorts[slot])
	if code, _ := g.Probe.Get(base + "/ready"); code != 200 {
		return ReasonReadyNot200
	}
	if code, body := g.Probe.Get(base + "/metrics"); code == 200 && ParseHAConnections(body) >= g.MinConnections {
		return ReasonOK
	}
	return ReasonFewConnections
}

// Wait looks until the slot passes or the timeout ends, at least once; a stopped unit fails at once.
func (g Gate) Wait(slot string) (bool, string) {
	deadline := g.Clock.Now().Add(g.Timeout)
	for {
		reason := g.Check(slot)
		if reason == ReasonOK {
			return true, reason
		}
		if reason == ReasonUnitNotActive || !g.Clock.Now().Before(deadline) {
			return false, reason
		}
		g.Clock.Sleep(g.Poll)
	}
}
