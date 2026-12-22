package systemd

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"time"

	telemetry "github.com/ziyixi/todofy/proto/fleet/telemetry/v1"
	"github.com/ziyixi/todofy/proto/go/wirejson"
	"google.golang.org/protobuf/types/known/timestamppb"
)

const (
	// SnapshotFile is where the probe's container leaves its observation for the observer's, in the Pod's own volume.
	SnapshotFile = "/run/observer-systemd/snapshot.json"

	maxSnapshot = 4 << 10
	maxAge      = 120 * time.Second
	clockSkew   = 5 * time.Second
)

// ReadCode says how a snapshot was read.
type ReadCode string

// The codes of a snapshot. All but ReadOK leave every service unknown.
const (
	NotRead    ReadCode = "NOT_READ"
	ReadOK     ReadCode = "READ_OK"
	Unreadable ReadCode = "UNREADABLE"
	Invalid    ReadCode = "INVALID"
	Stale      ReadCode = "STALE"
	Future     ReadCode = "FUTURE"
)

// Expected reads FLEET_EXPECTED_DAEMONS, a JSON list of the services the host runs: k3s and ssh always, cloudflared
// where it runs on the host.
func Expected(text string) ([]string, error) {
	aliases := []string{"k3s", "cloudflared", "ssh"}
	if text == "" {
		return aliases, nil
	}
	aliases = nil
	if json.Unmarshal([]byte(text), &aliases) != nil || !validAliases(aliases) {
		return nil, errors.New("invalid_expected_daemons")
	}
	return aliases, nil
}

func validAliases(aliases []string) bool {
	seen := map[string]bool{}
	for _, alias := range aliases {
		if _, known := Units[alias]; !known || seen[alias] {
			return false
		}
		seen[alias] = true
	}
	return seen["k3s"] && seen["ssh"]
}

// Daemons are services by alias, each unknown unless states has it.
func Daemons(aliases []string, states map[string]string) map[string]*telemetry.Daemon {
	daemons := make(map[string]*telemetry.Daemon, len(aliases))
	for _, alias := range aliases {
		daemons[alias] = &telemetry.Daemon{State: "unknown"}
		if state := states[alias]; state != "" {
			daemons[alias].State = state
		}
	}
	return daemons
}

// AllDaemons is the report's older map, which names every service and leaves the ones not configured unknown.
func AllDaemons(configured map[string]*telemetry.Daemon) map[string]*telemetry.Daemon {
	all := Daemons([]string{"k3s", "cloudflared", "ssh"}, nil)
	for alias, daemon := range configured {
		all[alias] = daemon
	}
	return all
}

// Observe reads every expected service and writes the snapshot. The readings come back whatever happens, for the
// container's termination message.
func Observe(ctx context.Context, socket, file string, aliases []string, now time.Time) ([]Reading, error) {
	readings := make([]Reading, 0, len(aliases))
	states := map[string]string{}
	for _, alias := range aliases {
		reading, err := Read(ctx, socket, alias)
		readings = append(readings, reading)
		if err != nil {
			return readings, err
		}
		states[alias] = reading.State
	}
	configured := Daemons(aliases, states)
	raw, err := wirejson.Marshal(&telemetry.SystemDaemonSnapshot{
		ObservationTime:   timestamppb.New(now.Truncate(time.Second)),
		Daemons:           AllDaemons(configured),
		ConfiguredDaemons: configured,
	}, wirejson.WriteOptions{})
	if err != nil {
		return readings, err
	}
	return readings, replace(file, raw)
}

// replace swaps the whole file in, readable by the group the two containers share.
func replace(file string, raw []byte) error {
	const mode = 0o640
	temporary, err := os.CreateTemp(filepath.Dir(file), ".snapshot-")
	if err != nil {
		return err
	}
	defer func() { _ = os.Remove(temporary.Name()) }()
	_, err = temporary.Write(raw)
	err = errors.Join(err, temporary.Chmod(mode), temporary.Sync(), temporary.Close())
	if err != nil {
		return err
	}
	return os.Rename(temporary.Name(), file)
}

// ReadSnapshot reads what the probe left. A snapshot that is missing, malformed or not fresh leaves every service
// unknown.
func ReadSnapshot(file string, aliases []string, now time.Time) (map[string]*telemetry.Daemon, ReadCode) {
	none := Daemons(aliases, nil)
	source, err := os.Open(file)
	if err != nil {
		return none, Unreadable
	}
	defer func() { _ = source.Close() }()
	raw, err := io.ReadAll(io.LimitReader(source, maxSnapshot+1))
	if err != nil {
		return none, Unreadable
	}
	snapshot := new(telemetry.SystemDaemonSnapshot)
	if _, err := wirejson.Unmarshal(raw, snapshot, wirejson.ReadOptions{Strict: true}); err != nil || len(raw) > maxSnapshot {
		return none, Invalid
	}
	switch age := now.Sub(snapshot.GetObservationTime().AsTime()); {
	case age > maxAge:
		return none, Stale
	case age < -clockSkew:
		return none, Future
	}
	states := map[string]string{}
	for alias, daemon := range snapshot.GetConfiguredDaemons() {
		if none[alias] == nil || snapshot.GetDaemons()[alias].GetState() != daemon.GetState() {
			return none, Invalid
		}
		states[alias] = daemon.GetState()
	}
	if states["k3s"] == "" || states["ssh"] == "" {
		return none, Invalid
	}
	return Daemons(aliases, states), ReadOK
}
