package systemd

import (
	"context"
	"encoding/json"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	telemetry "github.com/ziyixi/todofy/proto/fleet/telemetry/v1"
)

var (
	both = []string{"k3s", "ssh"}
	noon = time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
)

func states(daemons map[string]*telemetry.Daemon) map[string]string {
	found := map[string]string{}
	for alias, daemon := range daemons {
		found[alias] = daemon.GetState()
	}
	return found
}

func TestTheObserverReadsWhatTheProbeLeft(t *testing.T) {
	socket, _ := serveBus(t, host(), false)
	file := filepath.Join(t.TempDir(), "snapshot.json")
	readings, err := Observe(context.Background(), socket, file, both, noon)
	if err != nil || len(readings) != 2 {
		t.Fatal(readings, err)
	}
	info, err := os.Stat(file)
	if err != nil || info.Mode().Perm() != 0o640 {
		t.Errorf("mode %v, %v", info.Mode(), err)
	}
	daemons, code := ReadSnapshot(file, both, noon.Add(maxAge))
	if code != ReadOK || !maps.Equal(states(daemons), map[string]string{"k3s": "active", "ssh": "active"}) {
		t.Errorf("read %v, %s", daemons, code)
	}
	all := states(AllDaemons(daemons))
	if !maps.Equal(all, map[string]string{"k3s": "active", "ssh": "active", "cloudflared": "unknown"}) {
		t.Errorf("the older map is %v", all)
	}
	// A service the probe did not know of yet is unknown, not missing.
	if daemons, code = ReadSnapshot(file, []string{"k3s", "ssh", "cloudflared"}, noon); code != ReadOK || daemons["cloudflared"].GetState() != "unknown" {
		t.Errorf("a service more: %v, %s", daemons, code)
	}
}

func TestAnUnsafeHostLeavesNoSnapshot(t *testing.T) {
	answers := host()
	answers["CheckAuthorization"] = reply(verdict{Authorized: true})
	socket, _ := serveBus(t, answers, false)
	directory := t.TempDir()
	if _, err := Observe(context.Background(), socket, filepath.Join(directory, "snapshot.json"), both, noon); err != ErrUnsafe {
		t.Errorf("error %v", err)
	}
	if left, err := os.ReadDir(directory); err != nil || len(left) != 0 {
		t.Errorf("left %v, %v", left, err)
	}
}

func TestASnapshotThatCannotBeTrustedSaysNothing(t *testing.T) {
	const good = `{"observation_time":"2026-12-01T12:00:00Z","daemons":{"k3s":{"state":"active"},"ssh":{"state":"active"},` +
		`"cloudflared":{"state":"unknown"}},"configured_daemons":{"k3s":{"state":"active"},"ssh":{"state":"active"}}}`
	file := filepath.Join(t.TempDir(), "snapshot.json")
	for name, c := range map[string]struct {
		text string
		now  time.Time
		want ReadCode
	}{
		"good":              {good, noon, ReadOK},
		"old":               {good, noon.Add(maxAge + time.Second), Stale},
		"from later on":     {good, noon.Add(-clockSkew - time.Second), Future},
		"no JSON":           {"{", noon, Invalid},
		"a field more":      {strings.Replace(good, "{", `{"logs":"x",`, 1), noon, Invalid},
		"the maps disagree": {strings.Replace(good, `"active"`, `"failed"`, 1), noon, Invalid},
		"a service missing": {strings.Replace(good, `,"ssh":{"state":"active"}}}`, "}}", 1), noon, Invalid},
		"another service":   {strings.ReplaceAll(good, "ssh", "cron"), noon, Invalid},
		"longer than read":  {good + strings.Repeat(" ", maxSnapshot), noon, Invalid},
	} {
		if err := os.WriteFile(file, []byte(c.text), 0o600); err != nil {
			t.Fatal(err)
		}
		daemons, code := ReadSnapshot(file, both, c.now)
		if code != c.want || (code != ReadOK && !maps.Equal(states(daemons), map[string]string{"k3s": "unknown", "ssh": "unknown"})) {
			t.Errorf("%s: %v, %s", name, daemons, code)
		}
	}
	if _, code := ReadSnapshot(file+"x", both, noon); code != Unreadable {
		t.Errorf("no file: %s", code)
	}
}

func TestExpectsK3sAndSshAlways(t *testing.T) {
	if aliases, err := Expected(""); err != nil || len(aliases) != 3 {
		t.Errorf("without a list: %v, %v", aliases, err)
	}
	if aliases, err := Expected(`["ssh","k3s"]`); err != nil || !slices.Equal(aliases, []string{"ssh", "k3s"}) {
		t.Errorf("a list: %v, %v", aliases, err)
	}
	for _, text := range []string{`["k3s"]`, `["k3s","ssh","ssh"]`, `["k3s","ssh","cron"]`, `{}`, `null`, `k3s,ssh`} {
		if aliases, err := Expected(text); err == nil {
			t.Errorf("%s: %v", text, aliases)
		}
	}
	raw, err := json.Marshal(Reading{})
	if err != nil || strings.Contains(string(raw), "null") {
		t.Errorf("an empty reading is %s, %v", raw, err)
	}
}
