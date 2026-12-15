package main

import (
	"sort"
	"testing"
	"time"
)

// The code table is fixtures/codes.json, row for row.
func TestCodesMatchContract(t *testing.T) {
	var table struct {
		Classes []string `json:"classes"`
		States  []string `json:"states"`
		Codes   []struct {
			Code   string `json:"code"`
			Class  string `json:"class"`
			Side   string `json:"side"`
			State  string `json:"state"`
			Stored bool   `json:"stored"`
		} `json:"codes"`
	}
	fixtureJSON(t, "codes.json", &table)
	seen := map[string]bool{}
	for _, row := range table.Codes {
		info, ok := Codes[row.Code]
		switch {
		case !ok:
			t.Errorf("%s: not in the table", row.Code)
		case string(info.Class) != row.Class || info.Side != row.Side || info.State != row.State:
			t.Errorf("%s: %+v, contract %+v", row.Code, info, row)
		case row.Side == "root" && Stored(row.Code) != row.Stored:
			t.Errorf("%s: stored %v", row.Code, Stored(row.Code))
		case !codePattern.MatchString(row.Code):
			t.Errorf("%s: not a code", row.Code)
		}
		seen[row.Code] = true
	}
	for code := range Codes {
		if !seen[code] {
			t.Errorf("%s: not in the contract", code)
		}
	}
	classes := []string{}
	for _, class := range []Class{ClassSuccess, ClassCounted, ClassTerminal, ClassLockout, ClassRetryable, ClassRejected,
		ClassLocked, ClassHost, ClassStalled} {
		classes = append(classes, string(class))
	}
	sort.Strings(classes)
	if len(classes) != len(table.Classes) {
		t.Fatalf("classes %v, contract %v", classes, table.Classes)
	}
	for index := range classes {
		if classes[index] != table.Classes[index] {
			t.Fatalf("classes %v, contract %v", classes, table.Classes)
		}
	}
}

// Unknown codes are host errors, never stored and never retried.
func TestUnknownCode(t *testing.T) {
	if ClassOf("NOT_A_CODE") != ClassHost || Stored("NOT_A_CODE") || StateOf("NOT_A_CODE") != StateFailed {
		t.Fatal("an unknown code must be a host error")
	}
	for _, code := range LockoutsArmClears {
		if ClassOf(code) != ClassLockout || code == CodeK3sBinaryReview {
			t.Fatalf("arm clears %s", code)
		}
	}
}

func TestConfigFromEnv(t *testing.T) {
	cases := []struct {
		env  map[string]string
		want Config
		ok   bool
	}{
		{map[string]string{}, Config{DefaultEchoTimeout, DefaultPoll, DefaultJWKSTimeout}, true},
		{map[string]string{"HOST_AGENT_ECHO_TIMEOUT": "5"}, Config{5 * time.Second, DefaultPoll, DefaultJWKSTimeout}, true},
		{map[string]string{"HOST_AGENT_POLL_INTERVAL": "0.1"}, Config{DefaultEchoTimeout, 100 * time.Millisecond,
			DefaultJWKSTimeout}, true},
		{map[string]string{"HOST_AGENT_ECHO_TIMEOUT": "4"}, Config{}, false},
		{map[string]string{"HOST_AGENT_ECHO_TIMEOUT": "301"}, Config{}, false},
		{map[string]string{"HOST_AGENT_JWKS_TIMEOUT": "ten"}, Config{}, false},
		{map[string]string{"HOST_AGENT_POLL_INTERVAL": "NaN"}, Config{}, false},
	}
	for _, tc := range cases {
		got, err := ConfigFromEnv(func(name string) string { return tc.env[name] })
		if (err == nil) != tc.ok || got != tc.want {
			t.Errorf("%v: %+v %v", tc.env, got, err)
		}
		if err != nil && errorCode(err).Code != CodeAgentConfigInvalid {
			t.Errorf("%v: %v", tc.env, err)
		}
	}
}
