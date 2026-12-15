package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

// The local connector fallback (contract "Run" step 15): after a run or at boot, when the active slot's connector
// unit does not run and the other slot's binary is a build the bridge's committed history names, start the other
// slot, once. It changes no record: the next converge or upgrade settles which slot is active.

// The bridge's files the fallback reads (connector-upgrade-v1 "Files").
const (
	bridgeProtocol     = "connector-upgrade-v1"
	bridgeHistoryLimit = 64 << 10
	bridgeHistoryMax   = 8
	activeSlotLimit    = 8
)

// SlotUnit is the connector unit of one slot.
func SlotUnit(slot string) string { return "cloudflared-platform@" + slot + ".service" }

// fallbackSlot is the slot that is not slot, or "" when slot is neither a nor b.
func fallbackSlot(slot string) string {
	switch slot {
	case "a":
		return "b"
	case "b":
		return "a"
	}
	return ""
}

// ConnectorFallback starts the other slot when the rule above holds; it reports whether it started one. Any
// unexpected state leaves the host alone.
func (a Agent) ConnectorFallback(ctx context.Context) (bool, error) {
	raw, err := readRootFile(filepath.Join(a.Paths.ConnectorBase, "active-slot"), a.IDs, activeSlotLimit)
	if errors.Is(err, os.ErrNotExist) { // no bridge on this host yet: no slots to fall back between
		return false, nil
	}
	if err != nil {
		return false, err
	}
	active := strings.TrimSpace(string(raw))
	other := fallbackSlot(active)
	if other == "" {
		return false, refuse(CodeHostStateInvalid, "active_slot")
	}
	if a.Dial == nil {
		return false, refuse(CodeHostStateInvalid, "systemd")
	}
	systemd, err := a.Dial(ctx, SystemdSocket)
	if err != nil {
		return false, err
	}
	defer systemd.Close()
	down, err := unitDown(ctx, systemd, SlotUnit(active))
	if err != nil || !down {
		return false, err
	}
	digest, err := FileSHA256(filepath.Join(a.Paths.ConnectorBase, "slots", other, "cloudflared"))
	if err != nil || !slices.Contains(committedBuilds(a.Paths, a.IDs), digest) {
		return false, nil
	}
	if err := systemd.Start(ctx, SlotUnit(other)); err != nil {
		return false, err
	}
	return true, nil
}

// unitDown reports whether a unit does not run: inactive, failed, or waiting between automatic restarts (activating
// with SubState auto-restart or auto-restart-queued). A connector that exits during its start is restarted every few
// seconds by Restart=on-failure and so never reaches failed; anything else (running, starting, stopping, reloading)
// is left alone.
func unitDown(ctx context.Context, systemd Systemd, unit string) (bool, error) {
	state, err := systemd.ActiveState(ctx, unit)
	if err != nil {
		return false, err
	}
	switch state {
	case "inactive", "failed":
		return true, nil
	case "activating":
		sub, err := systemd.SubState(ctx, unit)
		if err != nil {
			return false, err
		}
		return sub == "auto-restart" || sub == "auto-restart-queued", nil
	}
	return false, nil
}

// committedBuilds reads the bridge's committed history (connector-upgrade-v1) and gives the SHA-256 of every build it
// names; an unreadable history names none.
func committedBuilds(paths Paths, ids IDs) []string {
	raw, err := readRootFile(paths.BridgeHistory, ids, bridgeHistoryLimit)
	if err != nil {
		return nil
	}
	var history struct {
		Committed []struct {
			SHA256  string `json:"sha256"`
			Version string `json:"version"`
		} `json:"committed"`
		Protocol string `json:"protocol"`
	}
	if decodeOne(raw, &history, true) != nil || history.Protocol != bridgeProtocol ||
		len(history.Committed) > bridgeHistoryMax {
		return nil
	}
	builds := make([]string, 0, len(history.Committed))
	for _, build := range history.Committed {
		if !sha256Pattern.MatchString(build.SHA256) || build.Version == "" {
			return nil
		}
		builds = append(builds, build.SHA256)
	}
	return builds
}
