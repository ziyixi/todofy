package main

import "testing"

// WP2 (PLAN.md) replaces these placeholders with fuzz tests seeded from the fixtures.

// FuzzReadTar: readTar never panics, never writes outside the sink and never accepts a path checkEntryName refuses.
func FuzzReadTar(f *testing.F) { f.Skip("TODO(WP2)") }
