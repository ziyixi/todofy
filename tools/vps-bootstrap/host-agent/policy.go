package main

import (
	"bytes"
	"regexp"
	"slices"
	"strings"
	"time"
)

// The trust policy (contract "Trust policy"; fixtures/policy-*.json).

// Allowed events per kind.
var (
	productionEvents = []string{"push", "workflow_dispatch"}
	drillEvents      = []string{"push", "schedule", "workflow_dispatch"}
)

// policyKeys are the policy's keys, exactly.
var policyKeys = []string{
	"environment", "epoch", "event_names", "issuer", "job_workflow_ref", "jwks_url", "kind", "max_iat_ahead_seconds",
	"protocol", "ref", "ref_type", "repository", "repository_id", "runner_environment", "schema_version",
	"workflow_ref",
}

// The fixed values every policy names.
const (
	mainBranchRef     = "refs/heads/main"
	branchRefType     = "branch"
	githubHosted      = "github-hosted"
	productionEnv     = "production"
	productionJob     = "vps-host.yml"
	productionCaller  = "ci.yml"
	drillWorkflow     = "vps-drill.yml"
	maxRepositoryLen  = 140
	maxIATAheadPolicy = int64(DefaultMaxIATAhead / time.Second)
)

var (
	// repositoryPattern is owner/name as GitHub spells them; a name is never only dots.
	repositoryPattern = regexp.MustCompile(
		`^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]*[A-Za-z0-9_-][A-Za-z0-9._-]*$`,
	)
	// drillRefPattern is one branch (the drill's own), checked further in validDrillRef.
	drillRefPattern = regexp.MustCompile(`^refs/heads/[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$`)
)

// DetailPolicy is the detail of a policy that is not one JSON object with exactly policyKeys, or of an installed
// policy that cannot be read or used.
const DetailPolicy = "policy"

// policyCheck is one rule and the detail its failure answers with.
type policyCheck struct {
	ok     bool
	detail string
}

// firstFailure is code with the detail of the first rule that does not hold, or nil.
func firstFailure(code string, checks []policyCheck) error {
	for _, check := range checks {
		if !check.ok {
			return refuse(code, check.detail)
		}
	}
	return nil
}

// ParsePolicy decodes a policy file strictly (every key, no other) and validates it; anything else is
// POLICY_INVALID.
func ParsePolicy(raw []byte) (Policy, error) {
	invalid := refuse(CodePolicyInvalid, DetailPolicy)
	if len(raw) == 0 || len(raw) > MaxSmallFile {
		return Policy{}, invalid
	}
	fields, err := decodeObject(raw)
	if err != nil || len(fields) != len(policyKeys) {
		return Policy{}, invalid
	}
	for _, key := range policyKeys {
		value, ok := fields[key]
		if !ok || bytes.Equal(bytes.TrimSpace(value), []byte("null")) {
			return Policy{}, invalid
		}
	}
	var policy Policy
	if decodeOne(raw, &policy, true) != nil {
		return Policy{}, invalid
	}
	if err := policy.Validate(); err != nil {
		return Policy{}, err
	}
	return policy, nil
}

// Validate checks the fixed values and the kind's shape: production pins vps-host.yml and ci.yml on refs/heads/main,
// environment production and exactly productionEvents; drill pins vps-drill.yml at its own refs/heads/ branch for
// both refs, no environment and a non-empty sorted subset of drillEvents. A failure is POLICY_INVALID naming the
// key.
func (p Policy) Validate() error {
	err := firstFailure(CodePolicyInvalid, []policyCheck{
		{p.SchemaVersion == 1, "schema_version"},
		{p.Protocol == Protocol, "protocol"},
		{p.Epoch >= 1 && p.Epoch <= MaxSafeInteger, "epoch"},
		{p.Issuer == GitHubIssuer, "issuer"},
		{p.JWKSURL == GitHubJWKSURL, "jwks_url"},
		{len(p.Repository) <= maxRepositoryLen && repositoryPattern.MatchString(p.Repository), "repository"},
		{digitsPattern.MatchString(p.RepositoryID), "repository_id"},
		{p.RefType == branchRefType, "ref_type"},
		{p.RunnerEnvironment == githubHosted, "runner_environment"},
		{p.MaxIATAheadSeconds >= 1 && p.MaxIATAheadSeconds <= maxIATAheadPolicy, "max_iat_ahead_seconds"},
		{strictlySorted(p.EventNames), "event_names"},
	})
	if err != nil {
		return err
	}
	switch p.Kind {
	case KindProduction:
		return firstFailure(CodePolicyInvalid, []policyCheck{
			{p.Ref == mainBranchRef, "ref"},
			{p.JobWorkflowRef == workflowFileRef(p.Repository, productionJob, mainBranchRef), "job_workflow_ref"},
			{p.WorkflowRef == workflowFileRef(p.Repository, productionCaller, mainBranchRef), "workflow_ref"},
			{p.Environment == productionEnv, "environment"},
			{slices.Equal(p.EventNames, productionEvents), "event_names"},
		})
	case KindDrill:
		return firstFailure(CodePolicyInvalid, []policyCheck{
			{validDrillRef(p.Ref), "ref"},
			{p.JobWorkflowRef == workflowFileRef(p.Repository, drillWorkflow, p.Ref), "job_workflow_ref"},
			{p.WorkflowRef == p.JobWorkflowRef, "workflow_ref"},
			{p.Environment == "", "environment"},
			{len(p.EventNames) > 0 && eventsWithin(p.EventNames, drillEvents), "event_names"},
		})
	}
	return refuse(CodePolicyInvalid, "kind")
}

// workflowRef is the ref GitHub gives a workflow file of repository at ref.
func workflowFileRef(repository, file, ref string) string {
	return repository + "/.github/workflows/" + file + "@" + ref
}

// validDrillRef is one plain branch: no empty, "." or ".." component and no trailing slash or dot.
func validDrillRef(ref string) bool {
	return drillRefPattern.MatchString(ref) && !strings.Contains(ref, "..") && !strings.Contains(ref, "//") &&
		!strings.Contains(ref, "/.") && !strings.HasSuffix(ref, "/") && !strings.HasSuffix(ref, ".")
}

// strictlySorted reports whether values are in strictly increasing byte order.
func strictlySorted(values []string) bool {
	for index := 1; index < len(values); index++ {
		if values[index-1] >= values[index] {
			return false
		}
	}
	return true
}

// eventsWithin reports whether every value is one of allowed.
func eventsWithin(values, allowed []string) bool {
	for _, value := range values {
		if !slices.Contains(allowed, value) {
			return false
		}
	}
	return true
}

// CheckClaims is check 5: each claim equals the policy's value in the contract's order (iss, aud, repository_id,
// repository, job_workflow_ref, workflow_ref, ref, ref_type, environment, event_name, runner_environment), then sha
// and job_workflow_sha equal the intent's source_sha (source_sha), then iat is at most MaxIATAheadSeconds after now
// (iat). Every failure is INTENT_INVALID with that name as detail. The intent must name the policy's repository too
// (repository_id). A policy that is not valid accepts nothing (HOST_STATE_INVALID, policy).
func CheckClaims(policy Policy, claims Claims, intent Intent, audience string, now time.Time) error {
	if policy.Validate() != nil {
		return refuse(CodeHostStateInvalid, DetailPolicy)
	}
	return firstFailure(CodeIntentInvalid, []policyCheck{
		{claims.Iss == policy.Issuer, "iss"},
		{audience != "" && claims.Aud == audience, "aud"},
		{claims.RepositoryID == policy.RepositoryID && intent.RepositoryID == policy.RepositoryID, "repository_id"},
		{claims.Repository == policy.Repository, "repository"},
		{claims.JobWorkflowRef == policy.JobWorkflowRef, "job_workflow_ref"},
		{claims.WorkflowRef == policy.WorkflowRef, "workflow_ref"},
		{claims.Ref == policy.Ref, "ref"},
		{claims.RefType == policy.RefType, "ref_type"},
		{claims.Environment == policy.Environment, "environment"},
		{slices.Contains(policy.EventNames, claims.EventName), "event_name"},
		{claims.RunnerEnvironment == policy.RunnerEnvironment, "runner_environment"},
		{claims.SHA == intent.SourceSHA && claims.JobWorkflowSHA == intent.SourceSHA, DetailSourceSHA},
		{claims.IAT <= now.Unix()+policy.MaxIATAheadSeconds, DetailIAT},
	})
}

// CheckBundlePolicy is bundle rule 5's policy part: raw is a valid policy (else BUNDLE_INVALID, policy_invalid) of the
// installed policy's kind (policy_kind) and the intent's epoch (policy_epoch).
func CheckBundlePolicy(raw []byte, intent Intent, installed Policy) (Policy, error) {
	policy, err := ParsePolicy(raw)
	if err != nil {
		return Policy{}, refuse(CodeBundleInvalid, DetailPolicyInvalid)
	}
	if policy.Kind != installed.Kind {
		return Policy{}, refuse(CodeBundleInvalid, DetailPolicyKind)
	}
	if policy.Epoch != intent.Epoch {
		return Policy{}, refuse(CodeBundleInvalid, DetailPolicyEpoch)
	}
	return policy, nil
}

// ReadInstalledPolicy reads the installed policy, root's file; unreadable or invalid is HOST_STATE_INVALID.
func ReadInstalledPolicy(paths Paths, ids IDs) (Policy, error) {
	raw, err := readRootFile(paths.AgentPolicy, ids, MaxSmallFile)
	if err != nil {
		return Policy{}, refuse(CodeHostStateInvalid, DetailPolicy)
	}
	policy, err := ParsePolicy(raw)
	if err != nil {
		return Policy{}, refuse(CodeHostStateInvalid, DetailPolicy)
	}
	return policy, nil
}
