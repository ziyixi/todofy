package main

import "testing"

// WP3 (PLAN.md) replaces these placeholders with the tests they name.

// TestRunConverged: a full run with fakes: received, echoing, converging, then CONVERGED; floor, seen, replay and
// stages updated.
func TestRunConverged(t *testing.T) { t.Skip("TODO(WP3)") }

// TestRunRefusals: each refusal before converge leaves the host unchanged and answers its code (an unreadable or
// invalid installed policy among them: HOST_STATE_INVALID).
func TestRunRefusals(t *testing.T) { t.Skip("TODO(WP3)") }

// TestRunReplayAndLockout: a stored answer is published again byte for byte; a lockout answers HOST_REVIEW_REQUIRED.
func TestRunReplayAndLockout(t *testing.T) { t.Skip("TODO(WP3)") }

// TestRunBusy: a held lock answers HOST_BUSY without touching the state.
func TestRunBusy(t *testing.T) { t.Skip("TODO(WP3)") }
