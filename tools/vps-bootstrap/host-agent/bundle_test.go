package main

import "testing"

// WP2 (PLAN.md) replaces these placeholders with the tests they name.

// TestTarCases: every case of fixtures/tar-cases.json, built as the description says, through tarScanner.Scan and
// StageBundle.
func TestTarCases(t *testing.T) { t.Skip("TODO(WP2)") }

// TestTargetCases: every case of fixtures/target-cases.json through ComputeTarget.
func TestTargetCases(t *testing.T) { t.Skip("TODO(WP2)") }

// TestStageBundleCleansUp: a refused bundle leaves no stage; an accepted one keeps only bundle/ and intent.json.
func TestStageBundleCleansUp(t *testing.T) { t.Skip("TODO(WP2)") }

// TestRehashStage: a changed, missing or extra file in a kept stage is STAGE_MISSING.
func TestRehashStage(t *testing.T) { t.Skip("TODO(WP2)") }
