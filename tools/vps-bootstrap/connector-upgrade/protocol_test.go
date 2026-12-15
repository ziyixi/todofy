package main

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// contract is the contract's fixture directory: from Bazel's runfiles (CONNECTOR_UPGRADE_FIXTURES) or the checkout.
func contract(t *testing.T) string {
	t.Helper()
	path := os.Getenv("CONNECTOR_UPGRADE_FIXTURES")
	if path == "" {
		return filepath.Join("..", "..", "..", "contracts", "connector-upgrade-v1", "fixtures")
	}
	if !filepath.IsAbs(path) && os.Getenv("TEST_SRCDIR") != "" {
		path = filepath.Join(os.Getenv("TEST_SRCDIR"), os.Getenv("TEST_WORKSPACE"), path)
	}
	return filepath.Dir(path)
}

func fixture(t *testing.T, name string) []byte {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(contract(t), name))
	if err != nil {
		t.Fatalf("read fixture %s: %v", name, err)
	}
	return raw
}

func TestFixturesRoundTripByteForByte(t *testing.T) {
	for _, name := range []string{"request.json", "request-confirm.json"} {
		raw := fixture(t, name)
		request, err := ParseRequest(raw)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if got := Encode(request); !bytes.Equal(got, raw) {
			t.Errorf("%s: encoded %s", name, got)
		}
	}
	for _, name := range []string{
		"status-staging.json", "status-confirming.json", "status-committed.json",
		"status-rolled-back.json", "status-refused.json",
	} {
		raw := fixture(t, name)
		status, err := ParseStatus(raw)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if got := Encode(status); !bytes.Equal(got, raw) {
			t.Errorf("%s: encoded %s", name, got)
		}
	}
	raw := fixture(t, "committed.json")
	history, err := ParseHistory(raw)
	if err != nil {
		t.Fatalf("committed.json: %v", err)
	}
	if got := Encode(history); !bytes.Equal(got, raw) {
		t.Errorf("committed.json: encoded %s", got)
	}
	if got := string(fixture(t, "protocol")); got != Protocol+"\n" {
		t.Errorf("protocol marker %q", got)
	}
}

func TestRequestTakesOnlyItsSixValidStrings(t *testing.T) {
	valid := string(fixture(t, "request.json"))
	cases := map[string]string{
		"extra key":      strings.Replace(valid, `{"confirm"`, `{"extra":"x","confirm"`, 1),
		"missing key":    strings.Replace(valid, `"confirm":"",`, ``, 1),
		"number":         strings.Replace(valid, `"confirm":""`, `"confirm":0`, 1),
		"protocol":       strings.Replace(valid, `connector-upgrade-v1`, `connector-upgrade-v2`, 1),
		"version":        strings.Replace(valid, `"2026.9.1"`, `"2026.9.1-rc1"`, 1),
		"version prefix": strings.Replace(valid, `"2026.9.1"`, `"v2026.9.1"`, 1),
		"sha256":         strings.Replace(valid, `"60d6e528`, `"60D6E528`, 1),
		"nonce":          strings.Replace(valid, `"0f1e2d3c`, `"0f1e2d3`, 1),
		"confirm":        strings.Replace(valid, `"confirm":""`, `"confirm":"zz"`, 1),
		"request id":     strings.Replace(valid, `6f9a7c3e-`, `6f9a7c3e`, 1),
		"trailing data":  valid + "{}",
		"not an object":  `["confirm"]`,
		"empty":          ``,
	}
	for name, raw := range cases {
		if _, err := ParseRequest([]byte(raw)); err != errRequestInvalid {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestHistoryIsRisingAndBounded(t *testing.T) {
	history := History{Committed: []Build{}, Protocol: Protocol}
	for minor := 1; minor <= 12; minor++ {
		history = history.With(Build{SHA256: strings.Repeat("a", 64), Version: fmt.Sprintf("2026.%d.0", minor)})
	}
	if len(history.Committed) != maxHistory {
		t.Fatalf("kept %d", len(history.Committed))
	}
	if last, _ := history.Last(); last.Version != "2026.12.0" {
		t.Fatalf("last %s", last.Version)
	}
	// A build put in place below the newest (an owner converge to an earlier bundle) drops the newer ones.
	lower := history.With(Build{SHA256: strings.Repeat("b", 64), Version: "2026.10.0"})
	if last, _ := lower.Last(); last.Version != "2026.10.0" || len(lower.Committed) != 6 {
		t.Fatalf("lower %+v", lower.Committed)
	}
	if _, err := ParseHistory(Encode(History{
		Committed: []Build{{SHA256: strings.Repeat("a", 64), Version: "2026.9.1"}, {SHA256: strings.Repeat("a", 64), Version: "2026.8.2"}},
		Protocol:  Protocol,
	})); err == nil {
		t.Fatal("a falling history was taken")
	}
	if CompareVersions("2026.10.1", "2026.9.1") != 1 || CompareVersions("2026.9.1", "2026.9.1") != 0 {
		t.Fatal("versions compare by number")
	}
}
