package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"
)

// parsedPolicyFixture is one of the policy fixtures, parsed.
func parsedPolicyFixture(t testing.TB, name string) Policy {
	t.Helper()
	policy, err := ParsePolicy(fixtureBytes(t, name))
	if err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	return policy
}

// policyCase is one row of fixtures/policy-cases.json; Policy keeps the fixture's bytes, indentation included.
type policyCase struct {
	Name   string          `json:"name"`
	Policy json.RawMessage `json:"policy"`
	Want   string          `json:"want"`
}

// policyCases reads fixtures/policy-cases.json.
func policyCases(t testing.TB) []policyCase {
	t.Helper()
	var file struct {
		Cases []policyCase `json:"cases"`
	}
	fixtureJSON(t, "policy-cases.json", &file)
	if len(file.Cases) == 0 {
		t.Fatal("no policy cases")
	}
	return file.Cases
}

// Every case of fixtures/policy-cases.json and both policy fixtures through ParsePolicy. An accepted policy is valid
// and parses again, compact, to itself.
func TestPolicyCases(t *testing.T) {
	cases := policyCases(t)
	for _, name := range []string{"policy-production-test.json", "policy-drill-test.json"} {
		cases = append(cases, policyCase{Name: name, Policy: fixtureBytes(t, name)})
	}
	for _, tc := range cases {
		t.Run(tc.Name, func(t *testing.T) {
			policy, err := ParsePolicy(tc.Policy)
			if got := errorCode(err); got.Code != tc.Want {
				t.Fatalf("answer %+v, want %q", got, tc.Want)
			}
			if err != nil {
				return
			}
			again, err := ParsePolicy(Encode(policy))
			if err != nil || !reflect.DeepEqual(again, policy) || policy.Validate() != nil {
				t.Fatalf("does not parse again: %v", err)
			}
		})
	}
}

// Strictness beyond the fixtures: one object, each key once (also through an escape), no null, nothing after it,
// at most MaxSmallFile bytes.
func TestParsePolicyStrict(t *testing.T) {
	raw := string(fixtureBytes(t, "policy-drill-test.json"))
	body := strings.TrimSuffix(strings.TrimSpace(raw), "}")
	for name, text := range map[string]string{
		"duplicate_key":   body + `,"epoch":1}`,
		"escaped_key":     body + `,"\u0065poch":1}`,
		"null_value":      strings.Replace(raw, `"environment":""`, `"environment":null`, 1),
		"trailing_object": raw + "{}",
		"array":           "[" + raw + "]",
		"empty":           "",
		"oversize":        raw + strings.Repeat(" ", MaxSmallFile),
	} {
		if _, err := ParsePolicy([]byte(text)); errorCode(err).Code != CodePolicyInvalid {
			t.Errorf("%s: %v", name, err)
		}
	}
	if _, err := ParsePolicy([]byte(raw + "\n\n")); err != nil {
		t.Fatalf("trailing whitespace: %v", err)
	}
}

// A bundle's own policy that is invalid, of the other kind or another epoch is BUNDLE_INVALID with policy_invalid,
// policy_kind or policy_epoch.
func TestCheckBundlePolicy(t *testing.T) {
	production := fixtureBytes(t, "policy-production-test.json")
	drill := fixtureBytes(t, "policy-drill-test.json")
	var epoch2 []byte
	for _, tc := range policyCases(t) {
		if tc.Name == "production_epoch_2" {
			epoch2 = tc.Policy
		}
	}
	installedProduction := parsedPolicyFixture(t, "policy-production-test.json")
	installedDrill := parsedPolicyFixture(t, "policy-drill-test.json")
	cases := []struct {
		name      string
		raw       []byte
		epoch     int64
		installed Policy
		want      string
	}{
		{"production", production, 1, installedProduction, ""},
		{"drill", drill, 1, installedDrill, ""},
		{"next_epoch", epoch2, 2, installedProduction, ""},
		{"invalid", []byte("{}"), 1, installedProduction, DetailPolicyInvalid},
		{"missing", nil, 1, installedProduction, DetailPolicyInvalid},
		{"drill_on_production", drill, 1, installedProduction, DetailPolicyKind},
		{"production_on_drill", production, 1, installedDrill, DetailPolicyKind},
		{"epoch_ahead_of_intent", epoch2, 1, installedProduction, DetailPolicyEpoch},
		{"epoch_behind_intent", production, 2, installedProduction, DetailPolicyEpoch},
	}
	for _, tc := range cases {
		policy, err := CheckBundlePolicy(tc.raw, Intent{Epoch: tc.epoch}, tc.installed)
		got := errorCode(err)
		switch {
		case tc.want == "" && (err != nil || policy.Epoch != tc.epoch || policy.Kind != tc.installed.Kind):
			t.Errorf("%s: %+v %v", tc.name, policy, err)
		case tc.want != "" && got != (want{Code: CodeBundleInvalid, Detail: tc.want}):
			t.Errorf("%s: %+v, want %s", tc.name, got, tc.want)
		}
	}
}

// validPolicies are the accepted policies of fixtures/policy-cases.json by kind.
func validPolicies(t *testing.T) map[string][]Policy {
	t.Helper()
	byKind := map[string][]Policy{}
	for _, tc := range policyCases(t) {
		if tc.Want == "" {
			policy, err := ParsePolicy(tc.Policy)
			if err != nil {
				t.Fatalf("%s: %v", tc.Name, err)
			}
			byKind[policy.Kind] = append(byKind[policy.Kind], policy)
		}
	}
	if len(byKind[KindProduction]) == 0 || len(byKind[KindDrill]) == 0 {
		t.Fatal("the cases hold no policy of each kind")
	}
	return byKind
}

// tokenStatement is what a token says and the intent it names.
type tokenStatement struct {
	claims   Claims
	intent   Intent
	audience string
}

// statementOf is a token case's statement, when its token and intent parse.
func statementOf(tc tokenCase) (tokenStatement, bool) {
	parsed, err := ParseJWT(tc.Token)
	intent, intentErr := ParseIntent([]byte(tc.Intent))
	if err != nil || intentErr != nil {
		return tokenStatement{}, false
	}
	return tokenStatement{claims: parsed.Claims, intent: intent, audience: Audience([]byte(tc.Intent))}, true
}

// kindPolicies are the valid policies by kind, checked at now.
type kindPolicies struct {
	byKind map[string][]Policy
	now    time.Time
}

// accepts reports whether policy accepts the statement through CheckClaims.
func (k kindPolicies) accepts(policy Policy, statement tokenStatement) bool {
	return CheckClaims(policy, statement.claims, statement.intent, statement.audience, k.now) == nil
}

// acceptingKinds are the kinds of the policies that accept the statement, once per accepting policy; it fails t when
// both kinds accept it.
func (k kindPolicies) acceptingKinds(t *testing.T, label string, statement tokenStatement) []string {
	t.Helper()
	var kinds []string
	for kind, policies := range k.byKind {
		for _, policy := range policies {
			if k.accepts(policy, statement) {
				kinds = append(kinds, kind)
			}
		}
	}
	for _, kind := range kinds {
		if kind != kinds[0] {
			t.Errorf("%s: accepted by a production and a drill policy", label)
		}
	}
	return kinds
}

// The two kinds share no token: no token case's claims are accepted by a policy of each kind, through CheckClaims.
// Claims built from each valid policy's own values (each of its events) show the same for every token such a policy
// can accept. The production policy refuses every drill token outright, and the drill policy every production one.
func TestPolicyKindsDisjoint(t *testing.T) {
	file := tokenFixture(t)
	policies := kindPolicies{byKind: validPolicies(t), now: time.Unix(file.Now, 0).UTC()}
	accepted := map[string]int{}
	for _, tc := range file.Cases {
		if statement, ok := statementOf(tc); ok {
			for _, kind := range policies.acceptingKinds(t, tc.Name, statement) {
				accepted[kind]++
			}
		}
	}
	if accepted[KindProduction] == 0 || accepted[KindDrill] == 0 {
		t.Fatalf("no token case was accepted by each kind: %v", accepted)
	}
	for kind, list := range policies.byKind {
		for _, policy := range list {
			for _, event := range policy.EventNames {
				kinds := policies.acceptingKinds(t, kind+"/"+event, claimsFor(policy, event, policies.now))
				if !slices.Contains(kinds, kind) {
					t.Fatalf("a %s policy refuses its own claims for %s", kind, event)
				}
			}
		}
	}
	production := parsedPolicyFixture(t, "policy-production-test.json")
	drill := parsedPolicyFixture(t, "policy-drill-test.json")
	for _, tc := range file.Cases {
		statement, ok := statementOf(tc)
		switch {
		case !ok:
		case strings.Contains(tc.Payload, "vps-drill.yml") && policies.accepts(production, statement):
			t.Errorf("%s: the production policy accepts a drill token", tc.Name)
		case strings.Contains(tc.Payload, "vps-host.yml") && policies.accepts(drill, statement):
			t.Errorf("%s: the drill policy accepts a production token", tc.Name)
		}
	}
}

// claimsFor is the statement of a token that policy accepts for event.
func claimsFor(policy Policy, event string, now time.Time) tokenStatement {
	intent := Intent{RepositoryID: policy.RepositoryID, SourceSHA: strings.Repeat("a", 40)}
	audience := AudiencePrefix + strings.Repeat("b", 64)
	claims := Claims{
		Aud: audience, Environment: policy.Environment, EventName: event, IAT: now.Unix(), Iss: policy.Issuer,
		JobWorkflowRef: policy.JobWorkflowRef, JobWorkflowSHA: intent.SourceSHA, Ref: policy.Ref,
		RefType: policy.RefType, Repository: policy.Repository, RepositoryID: policy.RepositoryID,
		RunnerEnvironment: policy.RunnerEnvironment, SHA: intent.SourceSHA, WorkflowRef: policy.WorkflowRef,
	}
	return tokenStatement{claims: claims, intent: intent, audience: audience}
}

// An intent that names another repository, an empty audience or an invalid policy accepts nothing.
func TestCheckClaimsGuards(t *testing.T) {
	policy := parsedPolicyFixture(t, "policy-production-test.json")
	now := time.Unix(1797292800, 0)
	statement := claimsFor(policy, "push", now)
	claims, intent, audience := statement.claims, statement.intent, statement.audience
	if err := CheckClaims(policy, claims, intent, audience, now); err != nil {
		t.Fatal(err)
	}
	other := intent
	other.RepositoryID = "987654321"
	if got := errorCode(CheckClaims(policy, claims, other, audience, now)); got.Detail != "repository_id" {
		t.Errorf("other repository: %+v", got)
	}
	empty := claims
	empty.Aud = ""
	if got := errorCode(CheckClaims(policy, empty, intent, "", now)); got.Detail != "aud" {
		t.Errorf("empty audience: %+v", got)
	}
	if got := errorCode(CheckClaims(Policy{}, Claims{}, Intent{}, "", now)); got.Code != CodeHostStateInvalid {
		t.Errorf("zero policy: %+v", got)
	}
}

// The installed policy is root's file: valid gives the policy; missing, unsafe or invalid is HOST_STATE_INVALID.
func TestReadInstalledPolicy(t *testing.T) {
	paths := PathsUnder(t.TempDir())
	ids := IDs{Root: os.Getuid(), Daemon: os.Getuid()}
	if err := os.MkdirAll(filepath.Dir(paths.AgentPolicy), 0o755); err != nil {
		t.Fatal(err)
	}
	_, probe := readRootFile(paths.AgentPolicy, ids, MaxSmallFile)
	needsWork(t, probe)
	hostState := want{Code: CodeHostStateInvalid, Detail: DetailPolicy}
	if _, err := ReadInstalledPolicy(paths, ids); errorCode(err) != hostState {
		t.Fatalf("missing: %v", err)
	}
	if err := os.WriteFile(paths.AgentPolicy, fixtureBytes(t, "policy-drill-test.json"), 0o644); err != nil {
		t.Fatal(err)
	}
	if policy, err := ReadInstalledPolicy(paths, ids); err != nil || policy.Kind != KindDrill {
		t.Fatalf("installed: %+v %v", policy, err)
	}
	if err := os.WriteFile(paths.AgentPolicy, []byte(`{"kind":"drill"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadInstalledPolicy(paths, ids); errorCode(err) != hostState {
		t.Fatalf("invalid: %v", err)
	}
	if err := os.Chmod(paths.AgentPolicy, 0o666); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadInstalledPolicy(paths, ids); errorCode(err) != hostState {
		t.Fatalf("writable by others: %v", err)
	}
}
