package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// productionPolicyPath is the committed production trust policy beside the fixtures
// (contracts/host-converge-v1/trust-policy-production.json), which the bootstrap bundle carries as trust-policy.json.
// tools/vps-bootstrap/bundle_agent.py writes it for config/cloud.toml's repository, and
// tools/vps-bootstrap/tests/test_bundle_agent.py checks the committed bytes are that rendering.
func productionPolicyPath() string {
	return filepath.Join(filepath.Dir(fixturePath()), "trust-policy-production.json")
}

// The committed production policy is one this agent installs and verifies with: a valid production policy in root's
// canonical bytes, which a bundle's policy check accepts on a production host and refuses on a drill host, and which
// accepts the claims of the `intent` job of vps-host.yml called by ci.yml on main and no drill's.
func TestProductionPolicy(t *testing.T) {
	raw, err := os.ReadFile(productionPolicyPath())
	if err != nil {
		t.Fatal(err)
	}
	policy, err := ParsePolicy(raw)
	if err != nil {
		t.Fatalf("production policy: %v", err)
	}
	if policy.Kind != KindProduction || policy.Epoch < 1 {
		t.Fatalf("kind %q, epoch %d", policy.Kind, policy.Epoch)
	}
	if !bytes.Equal(Encode(policy), raw) {
		t.Fatal("the production policy is not in canonical form")
	}

	intent := Intent{
		Epoch: policy.Epoch, RepositoryID: policy.RepositoryID, SchemaVersion: 1, Sequence: 1,
		SourceSHA: strings.Repeat("a", 40),
	}
	if _, err := CheckBundlePolicy(raw, intent, policy); err != nil {
		t.Fatalf("bundle policy on a production host: %v", err)
	}
	drill := parsedPolicyFixture(t, "policy-drill-test.json")
	if got := errorCode(firstError(CheckBundlePolicy(raw, intent, drill))); got.Detail != DetailPolicyKind {
		t.Fatalf("bundle policy on a drill host: %+v", got)
	}

	now := time.Unix(1_800_000_000, 0)
	claims := Claims{
		Aud: "host-converge-v1:" + strings.Repeat("b", 64), Environment: "production", EventName: "push",
		IAT: now.Unix(), Iss: policy.Issuer,
		JobWorkflowRef: policy.Repository + "/.github/workflows/vps-host.yml@refs/heads/main",
		JobWorkflowSHA: intent.SourceSHA, Ref: "refs/heads/main", RefType: "branch", Repository: policy.Repository,
		RepositoryID: policy.RepositoryID, RunnerEnvironment: "github-hosted", SHA: intent.SourceSHA,
		WorkflowRef: policy.Repository + "/.github/workflows/ci.yml@refs/heads/main",
	}
	if err := CheckClaims(policy, claims, intent, claims.Aud, now); err != nil {
		t.Fatalf("the intent job's claims: %v", err)
	}
	drillClaims := claims
	drillClaims.JobWorkflowRef = policy.Repository + "/.github/workflows/vps-drill.yml@refs/heads/main"
	drillClaims.WorkflowRef, drillClaims.Environment = drillClaims.JobWorkflowRef, ""
	if got := errorCode(CheckClaims(policy, drillClaims, intent, claims.Aud, now)); got.Detail != "job_workflow_ref" {
		t.Fatalf("a drill's claims: %+v", got)
	}
}

// firstError drops a result's value.
func firstError[T any](_ T, err error) error { return err }
