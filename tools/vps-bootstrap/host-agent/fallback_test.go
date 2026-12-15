package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// Synthetic connector builds: the fallback reads only their bytes' digests.
var (
	slotBuildA = []byte("synthetic connector build a\n")
	slotBuildB = []byte("synthetic connector build b\n")
)

// bridgeHistory is a connector-upgrade-v1 committed history naming builds.
func bridgeHistory(builds ...[]byte) []byte {
	entries := make([]string, 0, len(builds))
	for index, build := range builds {
		digest := sha256.Sum256(build)
		entries = append(entries, fmt.Sprintf(`{"sha256":%q,"version":"2026.%d.0"}`, hex.EncodeToString(digest[:]),
			index+1))
	}
	return []byte(`{"committed":[` + strings.Join(entries, ",") + `],"protocol":"connector-upgrade-v1"}` + "\n")
}

// fallbackCase is one host: its active slot, the slots' builds, the bridge's history and systemd.
type fallbackCase struct {
	name      string
	active    string // active-slot's bytes; "-" leaves it out
	slotA     []byte
	slotB     []byte
	history   []byte
	states    map[string]string
	dialErr   error
	noDial    bool
	setup     func(t *testing.T, paths Paths)
	wantStart string
	want      want
}

func fallbackCases() []fallbackCase {
	stopped := map[string]string{SlotUnit("a"): "inactive", SlotUnit("b"): "inactive"}
	committed := bridgeHistory(slotBuildA, slotBuildB)
	nine := bridgeHistory(slotBuildA, slotBuildA, slotBuildA, slotBuildA, slotBuildA, slotBuildA, slotBuildA, slotBuildA,
		slotBuildB)
	return []fallbackCase{
		{name: "a_inactive", active: "a\n", slotB: slotBuildB, history: committed, states: stopped, wantStart: "b"},
		{name: "a_failed", active: "a", slotB: slotBuildB, history: committed,
			states: map[string]string{SlotUnit("a"): "failed"}, wantStart: "b"},
		{name: "b_inactive", active: "b\n", slotA: slotBuildA, history: bridgeHistory(slotBuildA), states: stopped,
			wantStart: "a"},
		{name: "a_active", active: "a\n", slotB: slotBuildB, history: committed,
			states: map[string]string{SlotUnit("a"): "active"}},
		{name: "a_activating", active: "a\n", slotB: slotBuildB, history: committed,
			states: map[string]string{SlotUnit("a"): "activating/start"}},
		{name: "a_auto_restart", active: "a\n", slotB: slotBuildB, history: committed,
			states: map[string]string{SlotUnit("a"): "activating/auto-restart"}, wantStart: "b"},
		{name: "a_auto_restart_queued", active: "a\n", slotB: slotBuildB, history: committed,
			states: map[string]string{SlotUnit("a"): "activating/auto-restart-queued"}, wantStart: "b"},
		{name: "a_deactivating", active: "a\n", slotB: slotBuildB, history: committed,
			states: map[string]string{SlotUnit("a"): "deactivating/stop-sigterm"}},
		{name: "build_not_committed", active: "a\n", slotB: slotBuildB, history: bridgeHistory(slotBuildA), states: stopped},
		{name: "slot_missing", active: "a\n", history: committed, states: stopped},
		{name: "history_missing", active: "a\n", slotB: slotBuildB, states: stopped},
		{name: "history_other_protocol", active: "a\n", slotB: slotBuildB, states: stopped,
			history: []byte(strings.Replace(string(committed), "connector-upgrade-v1", "connector-upgrade-v2", 1))},
		{name: "history_too_long", active: "a\n", slotB: slotBuildB, history: nine, states: stopped},
		{name: "history_extra_key", active: "a\n", slotB: slotBuildB, states: stopped,
			history: []byte(strings.Replace(string(committed), `"protocol"`, `"extra":1,"protocol"`, 1))},
		{name: "history_writable", active: "a\n", slotB: slotBuildB, history: committed, states: stopped,
			setup: func(t *testing.T, paths Paths) { setMode(t, paths.BridgeHistory, 0o666) }},
		{name: "slot_is_a_link", active: "a\n", slotA: slotBuildB, history: committed, states: stopped,
			setup: func(t *testing.T, paths Paths) {
				link := filepath.Join(paths.ConnectorBase, "slots", "b", "cloudflared")
				if err := os.MkdirAll(filepath.Dir(link), 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(filepath.Join(paths.ConnectorBase, "slots", "a", "cloudflared"), link); err != nil {
					t.Fatal(err)
				}
			}},
		{name: "no_bridge", active: "-", slotB: slotBuildB, history: committed, states: stopped},
		{name: "active_slot_unknown", active: "c\n", slotB: slotBuildB, history: committed, states: stopped,
			want: want{Code: CodeHostStateInvalid, Detail: "active_slot"}},
		{name: "active_slot_writable", active: "a\n", slotB: slotBuildB, history: committed, states: stopped,
			setup: func(t *testing.T, paths Paths) { setMode(t, filepath.Join(paths.ConnectorBase, "active-slot"), 0o666) },
			want:  want{Code: CodeHostStateInvalid}},
		{name: "systemd_unreachable", active: "a\n", slotB: slotBuildB, history: committed, states: stopped,
			dialErr: refuse(CodeHostStateInvalid, "systemd_dial"), want: want{Code: CodeHostStateInvalid}},
		{name: "no_dialer", active: "a\n", slotB: slotBuildB, history: committed, states: stopped, noDial: true,
			want: want{Code: CodeHostStateInvalid, Detail: "systemd"}},
	}
}

// setMode sets a test file's mode.
func setMode(t *testing.T, path string, mode os.FileMode) {
	t.Helper()
	if err := os.Chmod(path, mode); err != nil {
		t.Fatal(err)
	}
}

// layFallback writes one case's files under a temporary root.
func layFallback(t *testing.T, tc fallbackCase) Paths {
	t.Helper()
	paths := PathsUnder(t.TempDir())
	put := func(path string, data []byte) {
		if data == nil {
			return
		}
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, data, 0o644); err != nil {
			t.Fatal(err)
		}
		setMode(t, path, 0o644)
	}
	if err := os.MkdirAll(paths.ConnectorBase, 0o755); err != nil {
		t.Fatal(err)
	}
	if tc.active != "-" {
		put(filepath.Join(paths.ConnectorBase, "active-slot"), []byte(tc.active))
	}
	put(filepath.Join(paths.ConnectorBase, "slots", "a", "cloudflared"), tc.slotA)
	put(filepath.Join(paths.ConnectorBase, "slots", "b", "cloudflared"), tc.slotB)
	put(paths.BridgeHistory, tc.history)
	if tc.setup != nil {
		tc.setup(t, paths)
	}
	return paths
}

// TestConnectorFallback: the other slot starts only when the active one does not run and its build is committed.
func TestConnectorFallback(t *testing.T) {
	ids := testIDs()
	for _, tc := range fallbackCases() {
		t.Run(tc.name, func(t *testing.T) {
			systemd := &fallbackSystemd{states: tc.states, dialErr: tc.dialErr}
			agent := Agent{Paths: layFallback(t, tc), IDs: ids, Dial: systemd.dial}
			if tc.noDial {
				agent.Dial = nil
			}
			started, err := agent.ConnectorFallback(context.Background())
			got := errorCode(err)
			if got.Code != tc.want.Code || (tc.want.Detail != "" && got.Detail != tc.want.Detail) {
				t.Fatalf("got %+v, want %+v", got, tc.want)
			}
			var wantUnits []string
			if tc.wantStart != "" {
				wantUnits = []string{SlotUnit(tc.wantStart)}
			}
			if units := systemd.units(); started != (tc.wantStart != "") || !slices.Equal(units, wantUnits) {
				t.Fatalf("started %v %q, want %q", started, units, wantUnits)
			}
		})
	}
}
