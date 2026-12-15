package main

import "context"

// The local connector fallback (contract "Run" step 15): after a run or at boot, when the active slot's connector
// unit does not run and the other slot's binary is a build the bridge's committed history names, start the other
// slot, once. It changes no record: the next converge or upgrade settles which slot is active.

// SlotUnit is the connector unit of one slot.
func SlotUnit(slot string) string { return "cloudflared-platform@" + slot + ".service" }

// ConnectorFallback starts the other slot when the rule above holds; it reports whether it started one. Any
// unexpected state leaves the host alone.
func (a Agent) ConnectorFallback(ctx context.Context) (bool, error) {
	// TODO(WP3): active-slot file under Paths.ConnectorBase; a.Dial(ctx, SystemdSocket); ActiveState of the active
	// slot's unit; FileSHA256 of the other slot's binary in BridgeHistory's committed builds; Start the other unit.
	return false, errNotImplemented
}

// committedBuilds reads the bridge's committed history (connector-upgrade-v1) and gives the SHA-256 of every build it
// names; an unreadable history names none.
func committedBuilds(paths Paths, ids IDs) []string {
	// TODO(WP3)
	return nil
}
