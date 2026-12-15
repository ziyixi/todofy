package main

import "testing"

// WP1 (PLAN.md) replaces these placeholders with fuzz tests seeded from the fixtures.

// FuzzParseIntent: ParseIntent never panics and accepts only canonical bytes.
func FuzzParseIntent(f *testing.F) { f.Skip("TODO(WP1)") }

// FuzzParseJWT: ParseJWT never panics on any string.
func FuzzParseJWT(f *testing.F) { f.Skip("TODO(WP1)") }

// FuzzParsePolicy: ParsePolicy never panics.
func FuzzParsePolicy(f *testing.F) { f.Skip("TODO(WP1)") }

// FuzzParseJWKS: ParseJWKS never panics and never returns an unusable key.
func FuzzParseJWKS(f *testing.F) { f.Skip("TODO(WP1)") }
